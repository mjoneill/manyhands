/**
 * #2395 — the service entry, scripts/extract-once.mjs, on a model record for OpenCode Go. Spawned as launchd runs it,
 * against a real REST, a scratch executor, a fake provider that answers like Go (400 MissingSessionID without an
 * x-opencode-session header) and a fake article server; nothing here reaches the network.
 *
 *   GE1  the key in the variable SCRUM_EXTRACT_API_KEY_ENV names, a Go record: the job completes, Go saw the session
 *        header and the bearer, and the model-call row says opencode-go
 *   GE2  the key in a variable the record does NOT name: exit non-zero naming both variables, no value, and no request
 *        reached the provider
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startRestServer, TEST_MODEL_ADDRESSES } from './helpers/harness.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { readable } from './helpers/readable-article.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY = path.join(ROOT, 'scripts', 'extract-once.mjs');
const ARTICLE = readable(['What is a session?', 'A session groups the calls of one task.', 'The provider counts them together.']);
const KEY = 'go-test-not-a-real-key';

async function fakeGo() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ session: req.headers['x-opencode-session'] ?? null, auth: req.headers.authorization ?? null, body: JSON.parse(raw || '{}') });
      res.setHeader('content-type', 'application/json');
      if (!req.headers['x-opencode-session']) { res.statusCode = 400; res.end(JSON.stringify({ error: { message: 'Request is missing x-opencode-session' } })); return; }
      const content = JSON.stringify({ title: 'What is a session?', synopsis: 'A note on sessions.', items: [{ block: 1, type: 'definition', span: 'A session groups the calls of one task.', subject: 'session', predicate: 'scrum:relatedTo', object: 'task' }] });
      res.end(JSON.stringify({ id: 'gen-1', choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 20 } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}/v1`, seen, stop: () => new Promise((r) => srv.close(r)) };
}
async function fakeSite() {
  let hits = 0;
  const srv = http.createServer((req, res) => { hits += 1; if (req.url.startsWith('/articles/')) { res.setHeader('content-type', 'text/plain'); res.end(ARTICLE); } else { res.statusCode = 404; res.end('no'); } });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}/articles`, hits: () => hits, stop: () => new Promise((r) => srv.close(r)) };
}

const TOK = mintToken();
let exec, SRV, go, site, DIR, STORE;
before(async () => {
  if (SKIP) return;
  DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-go-2395-'));
  STORE = tmpStore('kx-go-');
  exec = await startExecutor({ store: STORE, datasetId: 'kx-go', create: true });
  const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  const tokens = path.join(DIR, 'seat-tokens.json');
  fs.writeFileSync(tokens, JSON.stringify({ seats: { extractor: { credentials: [{ tokenHash: hashToken(TOK), scope: 'act', issuedAt: at(-1), expiresAt: at(24), issuedBy: 'test', revokedAt: null, note: null }] } } }));
  fs.writeFileSync(path.join(DIR, 'seat-token'), TOK);
  SRV = await startRestServer({ env: { SCRUM_SEAT_TOKENS: tokens } });
  go = await fakeGo(); site = await fakeSite();
  const post = (p, body) => fetch(`${SRV.baseUrl}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${TOK}` }, body: JSON.stringify({ ...body, by: 'extractor' }) });
  const reg = await post('/api/models', { key: 'go-flash', name: 'Go Flash', model: 'fake-go-flash', provider: 'opencode-go', baseUrl: go.base, protocol: 'openai-completions' });   // #2530: a stand-in on this machine is never given a key
  assert.ok(reg.ok, `Go record created (${reg.status} ${await reg.text()})`);
  // GE2's record names its key, so the record-vs-run check can refuse; it is refused before any call either way
  const keyed = await post('/api/models', { key: 'go-flash-keyed', name: 'Go Flash (keyed)', model: 'fake-go-flash', provider: 'opencode-go', baseUrl: go.base, protocol: 'openai-completions', apiKeyRef: 'OPENCODE_GO_API_KEY' });
  assert.ok(keyed.ok, `keyed Go record created (${keyed.status})`);
  const pred = await post('/api/predicates', { name: 'scrum:relatedTo', definition: 'SEE ALSO (test registration for #2395)' });
  assert.ok(pred.ok, `predicate registered (${pred.status})`);
});
after(async () => { await SRV?.stop(); await go?.stop(); await site?.stop(); await killExecutor(exec); if (DIR) fs.rmSync(DIR, { recursive: true, force: true }); if (STORE) fs.rmSync(STORE, { recursive: true, force: true }); });

const baseEnv = () => ({
  PATH: process.env.PATH, HOME: process.env.HOME, SCRUM_MODEL_ADDRESSES_FILE: TEST_MODEL_ADDRESSES,   // #2530
  SCRUM_BOARD_URL: SRV.baseUrl, SCRUM_SEAT_TOKEN_FILE: path.join(DIR, 'seat-token'),
  SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_DATASET_ID: 'kx-go',
  SCRUM_EXTRACT_STATE_FILE: path.join(DIR, 'extract-state.json'), SCRUM_EXTRACT_SOURCES_DIR: path.join(DIR, 'sources'),
  SCRUM_EXTRACT_MODEL_KEY: 'go-flash', SCRUM_EXTRACT_SHARERS: 'person-a',
  SCRUM_EXTRACT_ALLOW_HTTP_SOURCES: '1', SCRUM_EXTRACT_ALLOW_PRIVATE_SOURCES: '1',
});
const run = (env) => new Promise((resolve) => {
  const child = spawn(process.execPath, [ENTRY], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (c) => { stdout += c; }); child.stderr.on('data', (c) => { stderr += c; });
  const killer = setTimeout(() => child.kill('SIGKILL'), 120_000);
  child.on('close', (status) => { clearTimeout(killer); resolve({ status, stdout, stderr }); });
});
const share = (url) => fetch(`${SRV.baseUrl}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: 'person-a', body: `/extract worth a read: ${url}` }) }).then((r) => r.json());

test('#2395 GE1 — a Go record, the key in the variable SCRUM_EXTRACT_API_KEY_ENV names: the job completes through the session header, and the row says opencode-go', { skip: SKIP }, async () => {
  const env = { ...baseEnv(), SCRUM_EXTRACT_API_KEY_ENV: 'OPENCODE_GO_API_KEY', OPENCODE_GO_API_KEY: KEY };
  const r0 = await run(env);   // first launch sets the head cursor (#1837)
  assert.equal(r0.status, 0, `head launch (stderr: ${r0.stderr.slice(0, 600)})`);
  await share(`${site.base}/one`);
  const r = await run(env);
  assert.equal(r.status, 0, `exit 0 (stderr: ${r.stderr.slice(0, 800)})`);
  const summary = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(summary.started.length, 1, r.stdout.slice(0, 400));
  assert.equal(summary.started[0].outcome, 'complete', JSON.stringify(summary.started[0]));
  assert.equal(go.seen.length, 1, 'Go was asked once');
  assert.match(go.seen[0].session ?? '', /^manyhands-[0-9a-f]{32}$/, 'with the session header');
  assert.equal(go.seen[0].auth, null, '#2530: no key to a model on this machine (the key header is tested in-process, knowledge-extraction-go-2395)');
  assert.equal(go.seen[0].body.model, 'fake-go-flash');
  assert.ok(!r.stdout.includes(KEY) && !r.stderr.includes(KEY), 'the key is never printed');
  const calls = (await (await fetch(`${SRV.baseUrl}/api/model-calls`)).json()).calls.filter((c) => c.agent === 'extractor');
  assert.equal(calls.length, 1, 'one model-call row');
  assert.equal(calls[0].provider, 'opencode-go', 'the row names the provider from the record');
});

test('#2395 GE2 — the key in a variable the record does not name: refused before any provider call, naming both variables and no value', { skip: SKIP }, async () => {
  const before = go.seen.length;
  await share(`${site.base}/two`);
  const r = await run({ ...baseEnv(), SCRUM_EXTRACT_MODEL_KEY: 'go-flash-keyed', OPENROUTER_API_KEY: 'sk-or-test-not-a-real-key' });
  assert.notEqual(r.status, 0, 'non-zero exit');
  assert.match(r.stderr, /OPENCODE_GO_API_KEY/);
  assert.match(r.stderr, /OPENROUTER_API_KEY/);
  assert.ok(!r.stderr.includes('sk-or-test'), 'no value printed');
  assert.equal(go.seen.length, before, 'no request reached the provider');
});
