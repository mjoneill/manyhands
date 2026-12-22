/**
 * #2530 slice A — a model is called only at an address this machine lists, and receives only the key the list names.
 *
 *   A1  the decision itself: unlisted, wrong key name, a key to this machine, http elsewhere, a password in the address,
 *       no list, a bad list — each refused, the reason naming the file; a listed keyless and a listed keyed address pass
 *   A2  the model call (guest runner, a model written into an agent): an unlisted address with a planted key is never
 *       called; CONTROL: the same keyless model on a listed loopback address still answers
 *   A3  the probe route: an unlisted address is never called; a record that passed and then changes its address, or its
 *       key name, is refused on the next probe; a marker planted in the reply never comes back, and the class is right
 *   A4  the extractor: an unlisted address is refused before any call; a listed keyless one is called; a key is never
 *       sent to this machine
 *   A5  a redirect from a listed address to another is refused: the second address is never reached
 *   A6  no program reads a model key from the environment except the decision: the guest runner, the probe and the
 *       extractor all go through it
 *   A7  a change to a model's address or key name, on a model record or inside an agent, is said in the room once
 *   A8  the unload request takes the same decision: unlisted is never sent, and says why without throwing
 *   A9  RAIL: no production file passes a test seam to a model sender, and inside the adapter the network is reached
 *       only through the one function that asks the list — so a new sender that skips it fails here
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { authorizeModelCall, readModelAddresses } from '../core/model-addresses.mjs';
import { callModel, probeModel, courtesyUnload } from '../core/model-adapter.mjs';
import { createOpenRouterModel } from '../core/knowledge-extraction-adapters.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DUMMY = 'PLANTED_2530_KEY';
const DUMMY_VALUE = 'planted-2530-not-a-real-key';
const MARKER = 'MARKER-2530-reply-text';

const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ma2530-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const listFile = (t, addresses) => { const f = path.join(tmp(t), 'model-addresses.json'); fs.writeFileSync(f, JSON.stringify({ addresses })); return f; };

/** A provider that records every request and answers an ollama-shaped 200 carrying MARKER, or what `answer` says. */
async function provider(t, answer = null) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ path: req.url, auth: req.headers.authorization ?? null, body: raw });
      if (answer) return answer(req, res, raw);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: { role: 'assistant', content: `pong ${MARKER}` }, done_reason: 'stop', prompt_eval_count: 1, eval_count: 1,
        choices: [{ message: { content: `{"pong":"${MARKER}"}` }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => srv.close(r)));
  return { url: `http://127.0.0.1:${srv.address().port}`, seen };
}

const env = { [DUMMY]: DUMMY_VALUE };
const code = (fn) => { try { fn(); return 'passed'; } catch (e) { return e.code ?? e.message; } };

test('#2530 A1 — the decision: each wrong case refused before anything is sent, the reason naming the list; listed cases pass', (t) => {
  const f = listFile(t, [{ url: 'https://models.example', key: DUMMY }, { url: 'https://keyless.example' }, { url: 'http://127.0.0.1:11434' }]);
  const at = (baseUrl, apiKeyRef = null) => code(() => authorizeModelCall({ baseUrl, apiKeyRef }, { env, file: f }));
  assert.equal(at('https://other.example/v1', DUMMY), 'NOT_LISTED');
  assert.equal(at('https://other.example/v1'), 'NOT_LISTED', 'no key is not a pass: an unlisted address would still get the whole conversation');
  assert.equal(at('https://models.example:8443/v1', DUMMY), 'NOT_LISTED', 'the port is part of the address');
  assert.equal(at('http://models.example/v1', DUMMY), 'NOT_HTTPS');
  assert.equal(at('https://u:p@models.example/v1', DUMMY), 'BAD_ADDRESS');
  assert.equal(at('https://models.example/v1', 'ANOTHER_KEY'), 'KEY_NOT_ALLOWED', 'only the key the list names for that address');
  assert.equal(at('https://keyless.example/v1', DUMMY), 'KEY_NOT_ALLOWED', 'a keyless entry gives no key');
  assert.equal(at('http://127.0.0.1:11434', DUMMY), 'KEY_TO_LOCAL');
  assert.equal(at('http://localhost:11434'), 'NOT_LISTED', 'localhost and 127.0.0.1 are different addresses on the list');
  // the passes, and the key read only here
  assert.equal(authorizeModelCall({ baseUrl: 'https://models.example/api/v1', apiKeyRef: DUMMY }, { env, file: f }).apiKey, DUMMY_VALUE);
  assert.equal(authorizeModelCall({ baseUrl: 'https://models.example/v1', apiKeyRef: null }, { env, file: f }).apiKey, undefined);
  assert.equal(authorizeModelCall({ baseUrl: 'http://127.0.0.1:11434' }, { env, file: f }).apiKey, undefined);
  // no list, or a bad one: every call refused, the file named
  const none = path.join(tmp(t), 'absent.json');
  assert.throws(() => authorizeModelCall({ baseUrl: 'https://models.example' }, { env, file: none }), (e) => e.code === 'LIST_MISSING' && e.message.includes(none));
  const bad = (doc) => { const g = path.join(tmp(t), 'l.json'); fs.writeFileSync(g, typeof doc === 'string' ? doc : JSON.stringify(doc)); return code(() => readModelAddresses(g)); };
  assert.equal(bad('not json'), 'LIST_INVALID');
  assert.equal(bad({ models: [] }), 'LIST_INVALID');
  assert.equal(bad({ addresses: [{ url: 'http://127.0.0.1:1', key: DUMMY }] }), 'LIST_INVALID', 'the list itself may not give a key to this machine');
  assert.equal(bad({ addresses: [{ url: 'https://x.example', key: 'sk-a-value' }] }), 'LIST_INVALID', 'a value in the list is refused');
  assert.equal(bad({ addresses: [{ url: 'http://x.example' }] }), 'LIST_INVALID');
});

test('#2530 A2 — the model call: an unlisted address with a planted key is never called; CONTROL: keyless on a listed loopback still answers', async (t) => {
  const p = await provider(t);
  const agent = { model: 'm', protocol: 'ollama-native', baseUrl: p.url, apiKeyRef: DUMMY };
  await assert.rejects(callModel(agent, [{ role: 'user', content: 'hi' }], { env, modelAddresses: [], retries: 0 }), (e) => e.code === 'NOT_LISTED');
  await assert.rejects(callModel({ ...agent, apiKeyRef: null }, [{ role: 'user', content: 'hi' }], { env, modelAddresses: [], retries: 0 }), (e) => e.code === 'NOT_LISTED');
  // listed, but the record names a key: a key never goes to this machine
  const listed = readModelAddresses(listFile(t, [{ url: p.url }]));
  await assert.rejects(callModel(agent, [{ role: 'user', content: 'hi' }], { env, modelAddresses: listed, retries: 0 }), (e) => e.code === 'KEY_TO_LOCAL');
  // a caller-supplied key is not a way round it
  await assert.rejects(callModel({ ...agent, apiKeyRef: null }, [{ role: 'user', content: 'hi' }], { env, apiKey: DUMMY_VALUE, modelAddresses: [], retries: 0 }), (e) => e.code === 'NOT_LISTED');
  assert.equal(p.seen.length, 0, 'nothing reached the provider');
  // CONTROL
  const out = await callModel({ ...agent, apiKeyRef: null }, [{ role: 'user', content: 'hi' }], { env, apiKey: DUMMY_VALUE, modelAddresses: listed, retries: 0 });
  assert.match(out.text, /pong/);
  assert.equal(p.seen.length, 1);
  assert.equal(p.seen[0].auth, null, 'no key went with it, not even the one the caller handed in');
});

test('#2530 A3 — the probe route: unlisted never called; a passed record that changes address or key name is refused next time; the reply text never comes back', async (t) => {
  const a = await provider(t); const b = await provider(t);
  const retired = await provider(t, (req, res) => { res.writeHead(410, { 'Content-Type': 'text/plain' }); res.end(`model retired 2027-03-01 ${MARKER}`); });
  const f = listFile(t, [{ url: a.url }, { url: retired.url }]);
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_MODEL_ADDRESSES_FILE: f, [DUMMY]: DUMMY_VALUE } });
  t.after(() => srv.stop());
  const api = async (method, p, body) => { const r = await fetch(`${srv.baseUrl}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, text: await r.text() }; };
  const reg = async (key, fields) => assert.equal((await api('POST', '/api/models', { key, model: 'm', protocol: 'ollama-native', by: 'ada', ...fields })).status, 201);
  const probe = async (key) => { const r = await api('POST', `/api/models/${key}/probe`, { by: 'ada' }); assert.equal(r.status, 200, r.text); return { raw: r.text, body: JSON.parse(r.text) }; };

  await reg('unlisted', { baseUrl: b.url, apiKeyRef: DUMMY });
  const u = await probe('unlisted');
  assert.equal(u.body.real.klass, 'refused-address'); assert.equal(u.body.real.code, 'NOT_LISTED');
  assert.equal(b.seen.length, 0, 'the unlisted address was never called');
  assert.ok(!u.raw.includes(DUMMY_VALUE));

  await reg('good', { baseUrl: a.url });
  const g = await probe('good');
  assert.equal(g.body.real.klass, 'answers', g.raw);
  assert.ok(!g.raw.includes(MARKER), 'a marker planted in the reply never comes back in the probe answer');
  assert.equal(a.seen.length, 2, 'the real id and its control were both sent');
  assert.ok(a.seen.every((s) => s.auth === null));

  // the same record, changed after it passed: refused on the next probe
  assert.equal((await api('PATCH', '/api/models/good', { baseUrl: b.url, by: 'ada' })).status, 200);
  assert.equal((await probe('good')).body.real.code, 'NOT_LISTED');
  assert.equal(b.seen.length, 0);
  assert.equal((await api('PATCH', '/api/models/good', { baseUrl: a.url, apiKeyRef: DUMMY, by: 'ada' })).status, 200);
  assert.equal((await probe('good')).body.real.code, 'KEY_TO_LOCAL');
  assert.equal(a.seen.length, 2, 'refused before any call');

  // a retired model still classifies, and only its date travels
  await reg('old', { baseUrl: retired.url });
  const o = await probe('old');
  assert.equal(o.body.real.klass, 'retired'); assert.equal(o.body.real.retiredOn, '2027-03-01');
  assert.ok(!o.raw.includes(MARKER));
});

test('#2530 A4 — the extractor: unlisted refused before any call; listed keyless called with no key; a key never goes to this machine', async (t) => {
  const p = await provider(t);
  const rows = []; const ledger = { recordModelCall: async (r) => rows.push(r) };
  assert.throws(() => createOpenRouterModel({ apiKey: DUMMY_VALUE, apiKeyRef: DUMMY, baseUrl: p.url, modelId: 'm', modelAddresses: [], ledger }), (e) => e.code === 'NOT_LISTED');
  const listed = readModelAddresses(listFile(t, [{ url: p.url }]));
  assert.throws(() => createOpenRouterModel({ apiKey: DUMMY_VALUE, apiKeyRef: DUMMY, baseUrl: p.url, modelId: 'm', modelAddresses: listed, ledger }), (e) => e.code === 'KEY_TO_LOCAL');
  assert.equal(p.seen.length, 0);
  const m = createOpenRouterModel({ apiKey: DUMMY_VALUE, baseUrl: p.url, modelId: 'm', modelAddresses: listed, ledger });
  const r = await m.send({ messages: [{ role: 'user', content: 'x' }] });
  assert.equal(r.status, 200);
  assert.equal(p.seen.length, 1); assert.equal(p.seen[0].auth, null, 'the value handed in was not sent: the list gives this address no key');
});

test('#2530 A5 — a redirect from a listed address is refused; the address it points to is never reached', async (t) => {
  const target = await provider(t);
  const bounce = await provider(t, (req, res) => { res.writeHead(307, { Location: `${target.url}/api/chat` }); res.end(); });
  const listed = readModelAddresses(listFile(t, [{ url: bounce.url }, { url: target.url }]));
  await assert.rejects(callModel({ model: 'm', protocol: 'ollama-native', baseUrl: bounce.url }, [{ role: 'user', content: 'hi' }], { modelAddresses: listed, retries: 0 }));
  const pr = await probeModel({ model: 'm', protocol: 'ollama-native', baseUrl: bounce.url }, { modelAddresses: listed, timeoutMs: 3000 });
  assert.equal(pr.klass, 'unreachable');
  const m = createOpenRouterModel({ apiKey: 'x', baseUrl: bounce.url, modelId: 'm', modelAddresses: listed, ledger: null });
  await assert.rejects(m.send({ messages: [{ role: 'user', content: 'x' }] }));
  assert.equal(bounce.seen.length, 3, 'each path did reach the listed address');
  assert.equal(target.seen.length, 0, 'and none followed it on, even to another listed address');
});

test('#2530 A6 — no program reads a model key from the environment except the decision', () => {
  const files = ['scripts/guest-once.mjs', 'server.js', 'core/model-adapter.mjs', 'core/guest-loop.mjs', 'core/tool-loop.mjs', 'core/semantic-search.mjs', 'core/knowledge-extraction-adapters.mjs'];
  for (const f of files) {
    const s = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.doesNotMatch(s, /process\.env\[\s*[\w.?'"[\]]*apiKeyRef/, `${f} reads a key by a record's apiKeyRef itself`);
  }
  assert.match(fs.readFileSync(path.join(ROOT, 'core/model-addresses.mjs'), 'utf8'), /env\?\.\[ref\]/, 'CONTROL: the decision is where the key is read');
});

test('#2530 A7 — a change to a model\'s address or key name is said in the room, once; a change to anything else is not', async (t) => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  t.after(() => srv.stop());
  const api = async (method, p, body) => { const r = await fetch(`${srv.baseUrl}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  const said = async () => (await api('GET', '/api/conversations')).body.filter((p) => p.author === 'board' && /#2530/.test(p.body || ''));
  const settle = async (n) => { const end = Date.now() + 3000; while (Date.now() < end && (await said()).length < n) await new Promise((r) => setTimeout(r, 30)); return said(); };
  assert.equal((await api('POST', '/api/models', { key: 'k', model: 'm', protocol: 'ollama-native', baseUrl: 'https://a.example', by: 'ada' })).status, 201);
  assert.equal((await api('PATCH', '/api/models/k', { name: 'renamed', by: 'ada' })).status, 200);
  assert.equal((await api('PATCH', '/api/models/k', { baseUrl: 'https://b.example', apiKeyRef: 'B_KEY', by: 'ada' })).status, 200);
  const posts = await settle(1);
  assert.equal(posts.length, 1, JSON.stringify(posts.map((p) => p.body)));
  assert.match(posts[0].body, /ada changed model "k": its address from `https:\/\/a\.example` to `https:\/\/b\.example`, and its key name from none to `B_KEY`/);
  // inside an agent, where a model never passes through /api/models
  assert.equal((await api('POST', '/api/agents', { seatKey: 'zed', name: 'Zed', prompt: 'Answer briefly.', model: { model: 'm', protocol: 'ollama-native', baseUrl: 'http://127.0.0.1:11434' }, by: 'ada' })).status, 201);
  assert.equal((await api('PATCH', '/api/agents/zed', { model: { model: 'm', protocol: 'ollama-native', baseUrl: 'https://c.example' }, by: 'ada' })).status, 200);
  const after = await settle(2);
  assert.equal(after.length, 2);
  assert.match(after.find((p) => /zed/.test(p.body)).body, /zed's model: its address from `http:\/\/127\.0\.0\.1:11434` to `https:\/\/c\.example`/);
});

test('#2530 A8 — the unload request takes the same decision: an unlisted address is never sent to, and the answer says why', async (t) => {
  const p = await provider(t);
  const agent = { model: 'm', protocol: 'ollama-native', baseUrl: p.url };
  const r = await courtesyUnload(agent, { modelAddresses: [] });
  assert.equal(r.unloaded, false); assert.match(r.reason, /not on this machine's model address list|not listed|NOT_LISTED|is not on/i);
  assert.equal(p.seen.length, 0, 'nothing reached the address');
  const ok = await courtesyUnload(agent, { modelAddresses: readModelAddresses(listFile(t, [{ url: p.url }])) });
  assert.equal(ok.unloaded, true, 'CONTROL: a listed address is unloaded');
  assert.equal(p.seen.length, 1); assert.equal(p.seen[0].path, '/api/generate');
});

test('#2530 A9 — RAIL: production code never hands a sender a test seam, and the adapter reaches the network only through the decision', () => {
  // (1) inside the adapter: one fetch, inside the private sender; the private sender named only where it is defined and
  // where senderFor hands it out; the seam read only by senderFor. A new function that sends without asking the list
  // has to name one of these, and this fails.
  const a = fs.readFileSync(path.join(ROOT, 'core/model-adapter.mjs'), 'utf8');
  const code = a.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  const count = (re) => (code.match(re) || []).length;
  assert.equal(count(/\bfetch\(/g), 1, 'one fetch in the adapter');
  assert.equal(count(/\bdefaultTransport\b/g), 2, 'the private sender: its definition and senderFor, nowhere else');
  assert.equal(count(/opts\.transport/g), 2, 'the seam is read only by senderFor');
  assert.doesNotMatch(code, /export\s+(async\s+)?function\s+defaultTransport/, 'the real sender is not exported');
  const fnOf = (name) => { const i = code.indexOf(`function ${name}(`); assert.ok(i >= 0, name); return code.slice(i, code.indexOf('\n}\n', i)); };
  assert.match(fnOf('senderFor'), /authorizeModelCall\(/, 'and senderFor asks the list');
  for (const f of ['callModel', 'probeModel', 'courtesyUnload']) assert.match(fnOf(f), /senderFor\(agent, opts\)/, `${f} sends through senderFor`);
  // (2) the extractor: the real fetch is decided at creation and on every send
  const x = fs.readFileSync(path.join(ROOT, 'core/knowledge-extraction-adapters.mjs'), 'utf8');
  assert.match(x, /realNetwork\) authorizeModelCall\(/); assert.match(x, /callHeaders = headersNow\(\)/);
  // (3) no production file passes a seam to a sender
  const prod = ['server.js', 'mcp-server.mjs', ...['core', 'scripts', 'tools'].flatMap((d) => fs.existsSync(path.join(ROOT, d))
    ? fs.readdirSync(path.join(ROOT, d), { recursive: true }).filter((f) => /\.m?js$/.test(f)).map((f) => path.join(d, f)) : [])]
    .filter((f) => fs.existsSync(path.join(ROOT, f)) && !f.includes('node_modules'));
  assert.ok(prod.length > 50, `CONTROL: the scan saw the production tree (${prod.length} files)`);
  const seam = /\b(callModel|probeModel|courtesyUnload|createOpenRouterModel)\s*\(([^;]|\n){0,600}?\b(transport|fetchImpl|modelAddresses)\s*:/;
  const hits = prod.filter((f) => seam.test(fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/export async function (callModel|probeModel|courtesyUnload)\([^)]*\)/g, '').replace(/export function createOpenRouterModel\([^)]*\)/g, '')));
  assert.deepEqual(hits, [], 'no production file hands a model sender a test seam');
  // CONTROL: the pattern does catch one
  assert.ok(seam.test("await callModel(agent, msgs, { retries: 0, transport: fake })"));
  assert.ok(seam.test("createOpenRouterModel({ apiKey, fetchImpl: myFetch })"));
});
