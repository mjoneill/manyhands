/**
 * #2770 (first slice) — THE RUNNER'S DAILY BUDGET READ ASKS FOR TOTALS.
 *
 * scripts/guest-once.mjs spentToday requests `totals=1`. A board that knows the flag answers the compact totals, an
 * older board ignores the unknown param and still answers its full list (the runner only needs `.spent`/`.count`), and
 * an unreadable answer still stops the guest before any model call.
 *
 * These rows spawn the REST server and a fake model provider on loopback, so they need a working local network (not the
 * graph executor). Synthetic seats only: zzprobe and sender are made up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, {
    method, headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
function fakeProvider() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push(raw);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'REPLY: ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({
    calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)),
  })));
}
/** A proxy in front of a board. It records URLs and can rewrite (strip totals) or answer a model-calls read itself. */
function boardProxy(target, handle) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (handle) {
      const handled = handle(req, res);
      if (handled) return;
    }
    const up = http.request(new URL(req.url, target), { method: req.method, headers: { ...req.headers, host: new URL(target).host } }, (r) => {
      res.writeHead(r.statusCode, r.headers); r.pipe(res);
    });
    up.on('error', (e) => { res.writeHead(502); res.end(String(e)); });
    req.pipe(up);
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({
    seen, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)),
  })));
}
function runOnce(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'zzprobe'], {
      env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { out += c; });
    p.on('close', (code) => resolve({ code, out }));
  });
}
async function seed(baseUrl, providerUrl) {
  const a = await api(baseUrl, 'POST', '/api/agents', {
    by: 'sender', seatKey: 'zzprobe', prompt: 'Be brief.',
    model: { model: 'fake', protocol: 'openai-completions', baseUrl: providerUrl },
    residency: 'guest', budgetPerDay: 5,
  });
  assert.equal(a.status, 201, a.text);
  const m = await api(baseUrl, 'POST', '/api/conversations', { author: 'sender', body: '@zzprobe hello?' });
  assert.equal(m.status, 201, m.text);
}

for (const mode of ['new-board', 'older-board', 'unreadable']) {
  test(`#2770 R1 the runner's budget read (${mode}): asks totals=1; new and older boards run, an unreadable answer stops the guest`, { timeout: mode === 'unreadable' ? 60000 : 120000 }, async () => {
    const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
    const provider = await fakeProvider();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `t2770-run-${mode}-`));
    let proxy = null;
    try {
      let rewrite = null;
      if (mode === 'older-board') {
        // emulate a board that does not know `totals`: it ignores the param and answers the full list
        rewrite = (req) => {
          const u = new URL(req.url, 'http://127.0.0.1');
          if (req.method === 'GET' && u.pathname === '/api/model-calls' && u.searchParams.has('totals')) {
            u.searchParams.delete('totals');
            req.url = `${u.pathname}${u.search}`;
          }
          return false;
        };
      }
      proxy = await boardProxy(srv.baseUrl, (req, res) => {
        if (rewrite) return rewrite(req, res);
        if (mode === 'unreadable' && req.method === 'GET' && req.url.startsWith('/api/model-calls?')) {
          // the budget read comes back unreadable: 503 from the ledger, never a silent zero
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'graph unavailable', code: 'GRAPH_UNAVAILABLE' }));
          return true;
        }
        return false;
      });
      await seed(srv.baseUrl, provider.baseUrl);
      const env = { SCRUM_BOARD_URL: proxy.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'zzprobe.state.json') };
      const run = await runOnce(env);
      assert.equal(run.code, 0, run.out.slice(-2000));
      const budgetReads = proxy.seen.filter((u) => u.startsWith('GET /api/model-calls?'));
      assert.ok(budgetReads.some((u) => /[?&]totals=1(&|$)/.test(u)), `the runner did not ask for totals: ${proxy.seen.join(' | ')}`);
      if (mode === 'unreadable') {
        assert.equal(provider.calls.length, 0, 'a seat that cannot read its spend makes no model call');
        const st = JSON.parse(fs.readFileSync(env.SCRUM_GUEST_STATE_FILE, 'utf8'));
        assert.equal(st.budgetStop?.reason, 'unreadable', 'the stop is recorded as an unreadable ledger');
        assert.match(run.out, /stopped since .*budget-unreadable/);
      } else {
        assert.equal(provider.calls.length, 1, `the waiting ask is answered: ${run.out.slice(-1500)}`);
        if (mode === 'new-board') {
          assert.ok(budgetReads.some((u) => /[?&]totals=1(&|$)/.test(u)), 'the new board was asked for totals');
          const full = await api(srv.baseUrl, 'GET', '/api/model-calls?agent=zzprobe');
          const compact = await api(srv.baseUrl, 'GET', '/api/model-calls?agent=zzprobe&totals=1');
          assert.equal(compact.status, 200, compact.text.slice(0, 300));
          assert.deepEqual(compact.body.calls, []);
          assert.equal(compact.body.totals, true);
          assert.equal(compact.body.count, full.body.count);
          assert.equal(compact.body.spent, full.body.spent);
        } else {
          // the board's full list (with the param stripped) was still enough for the budget check
          const ledger = await api(srv.baseUrl, 'GET', '/api/model-calls?agent=zzprobe');
          assert.equal(ledger.status, 200);
          assert.ok(Array.isArray(ledger.body.calls) && ledger.body.calls.length >= 1, 'the older board answered its full list');
          assert.equal(typeof ledger.body.spent, 'number');
        }
      }
    } finally {
      if (proxy) await proxy.stop();
      await provider.stop();
      await srv.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
