/**
 * #804 F3 — the enablement flag is FAIL-CLOSED, proven by a test that could
 * actually fail.
 *
 * ⚠️ WHY THIS EXISTS: the full suite was 1137 green and `grep -rn
 * WHISPER_ENABLED tests/` returned ZERO. Not one of those tests would have
 * noticed the flag ceasing to work: no input existed that would have made the
 * check fail. Surfaced by independent review.
 *
 * ⛔ AND IT MUST SHELL OUT. The flag is read at module scope, so importing the
 * module in-process captures whatever the environment was at first import and
 * caches it — a test that flipped process.env and re-imported would be
 * measuring the module cache, not the behaviour. Each case below boots a real
 * server on a scratch port with a real environment and asks the real
 * tools/list, which is the only thing that answers the actual question:
 * "what does a seat see?"
 *
 * The suite already knows this lesson as: the thing that EXISTS is not the
 * thing that gets USED — test by shelling out.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url)).replace(/\/tests$/, '');

// ⚠️ Ports are picked at random from a wide range and the boot is RETRIED on
// collision. A fixed base+counter was the first version, and it is fragile in
// exactly the way that bit on 2026-08-14: a run killed mid-flight left an
// orphaned server holding its port, and the next run's POSITIVE control failed
// with "server exited early" — which reads identically to the feature
// correctly refusing to expose its tools. A collision must never be
// indistinguishable from a fail-closed result.
const usedPorts = new Set();
function nextPort() {
  for (;;) {
    const p = 3800 + Math.floor(Math.random() * 900);
    if (!usedPorts.has(p)) { usedPorts.add(p); return p; }
  }
}

/** Boot mcp-server with a given env, ask tools/list, kill it, return the names. */
async function toolNamesWithEnv(extraEnv, configContents = undefined, attempt = 0, opts = {}) {
  const port = nextPort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flag-'));
  // #1785 — the switch is graph state the adapter reads from REST's /api/tending-config, no longer a file. With no
  // contents, REST is deliberately dead (as before); with contents, a stub REST answers that route with them VERBATIM,
  // so a malformed body reaches the adapter exactly as a malformed file once did.
  let rest = null;
  if (configContents !== undefined) {
    rest = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(req.url.startsWith('/api/tending-config') ? configContents : req.url.startsWith('/api/conversations') ? '[]' : '{}');
    });
    await new Promise((r) => rest.listen(0, '127.0.0.1', r));
  }
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp-server.mjs')], {
    cwd: ROOT,
    env: {
      ...process.env,
      MCP_PORT: String(port),
      SCRUM_BOARD_API: rest ? `http://127.0.0.1:${rest.address().port}` : `http://127.0.0.1:${port + 500}`, // dead unless stubbed
      SCRUM_WHISPER_POOL_FILE: path.join(dir, 'pool.json'),
      SCRUM_WHISPER_STATE_FILE: path.join(dir, 'state.json'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let request = 'boot';   // #1463 — which request a failed attempt died on (initialize / notifications/initialized / tools/list)
  try {
    await waitForListening(child);
    request = 'initialize';
    if (opts.onListening) await opts.onListening(child, port, attempt);   // test hook: simulate a first-fetch collision
    const base = `http://127.0.0.1:${port}/mcp`;
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    const init = await fetch(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'flag-test', version: '1' } },
      }),
    });
    const sid = init.headers.get('mcp-session-id');
    request = 'notifications/initialized';
    await fetch(base, { method: 'POST', headers: { ...headers, 'mcp-session-id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
    request = 'tools/list';
    const res = await fetch(base, { method: 'POST', headers: { ...headers, 'mcp-session-id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) });
    const text = await res.text();
    const payload = text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).pop() ?? text;
    return JSON.parse(payload).result.tools.map((t) => t.name);
  } catch (e) {
    // #1463 — read the child's state BEFORE killing it: an exited child is a different story from a connection
    // problem on a still-live server. The retry line below is the evidence the next CI failure leaves behind.
    const exitCode = child.exitCode; const signalCode = child.signalCode;
    // A port collision can also present as waitForListening succeeding and the FIRST fetch dying
    // (`TypeError: fetch failed`, ECONNREFUSED, ECONNRESET, socket hang up), not only as an immediate exit.
    // Retry both shapes on a fresh port rather than reporting either as a feature result.
    const why = `${e?.message ?? e} ${e?.cause?.code ?? ''} ${e?.cause?.message ?? ''}`;
    const retry = attempt < 4 && /server exited early|fetch failed|ECONNREFUSED|ECONNRESET|socket hang up/i.test(why);
    if (retry) {
      console.error(`#1463 retry ${attempt + 1} on port ${port} during ${request}: ${e?.message ?? e}`
        + `${e?.cause?.code ? ` (${e.cause.code})` : ''}; child exitCode=${exitCode} signalCode=${signalCode}`);
    }
    child.kill('SIGKILL');
    if (retry) return toolNamesWithEnv(extraEnv, configContents, attempt + 1, opts);
    throw e;
  } finally {
    child.kill('SIGKILL');
    if (rest) { rest.closeAllConnections?.(); await new Promise((r) => rest.close(r)); }
  }
}

function waitForListening(child) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start in time')), 20000);
    const onData = (buf) => {
      if (/MCP server running/.test(String(buf))) { clearTimeout(timer); resolve(); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`server exited early: ${code}`)); });
  });
}

test('⛔ F3 — with NO config file the whisper surface does not exist', async () => {
  const names = await toolNamesWithEnv({});
  assert.equal(names.includes('whisper_claim'), false);
  assert.equal(names.includes('whisper_pool'), false);
  assert.equal(names.includes('board_status'), true, 'positive control: the server really is serving tools');
});

test('⛔ F3 — a malformed or non-boolean config is CLOSED, never enabled by accident', async () => {
  // `enabled: "true"` is the trap: a loose Boolean() would open on the string.
  for (const body of ['{not json', '{}', '{"enabled":"true"}', '{"enabled":"1"}', '{"enabled":null}']) {
    const names = await toolNamesWithEnv({}, body);
    assert.equal(names.includes('whisper_claim'), false, `config ${body} must not enable`);
  }
});

test('✅ F3 POSITIVE CONTROL — enabled:true makes the surface present', async () => {
  // Without this, the negatives would pass against a server whose tools were
  // simply deleted, and the switch would be proven to do nothing.
  const names = await toolNamesWithEnv({}, '{"enabled":true}');
  assert.equal(names.includes('whisper_claim'), true);
  assert.equal(names.includes('whisper_pool'), true);
});


test('#1463 F3 — a first-fetch port collision retries on a fresh port, not a feature failure', async () => {
  let reset = null; let hit = false; const logged = [];
  const say = console.error;
  console.error = (...args) => { logged.push(args.join(' ')); };
  try {
    const names = await toolNamesWithEnv({}, undefined, 0, {
      onListening: async (child, port, attempt) => {
        if (attempt !== 0 || hit) return;
        hit = true;
        child.kill('SIGKILL');
        await once(child, 'exit');
        reset = net.createServer((socket) => socket.destroy());   // listens, then resets the first fetch
        await new Promise((resolve, reject) => { reset.once('error', reject); reset.listen(port, '127.0.0.1', resolve); });
      },
    });
    assert.equal(hit, true, 'the collision hook ran on the first attempt');
    assert.ok(logged.some((l) => /^#1463 retry 1 on port \d+ during initialize:/.test(l)), `a retry line says why: ${JSON.stringify(logged)}`);
    assert.ok(logged.some((l) => /exitCode=\d+|exitCode=null/.test(l) && /signalCode=/.test(l)), 'the retry line names the child state');
    assert.equal(names.includes('board_status'), true, 'the retry reached a live server');
    assert.equal(names.includes('whisper_claim'), false, 'and the no-config answer is still the real feature result');
  } finally {
    console.error = say;
    if (reset) { reset.closeAllConnections?.(); await new Promise((r) => reset.close(r)); }
  }
});
