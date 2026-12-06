/**
 * #2243 — the graph executor refuses a request whose Host does not name it (#1338's rule, applied to :3143).
 *
 * The executor binds 127.0.0.1 and asks no credential, so a page that DNS-rebinds its own name to 127.0.0.1 is
 * same-origin with it: it could read the whole graph through /query and write through /update. The one thing that
 * differs from a real client is the Host header. REST and MCP refuse a foreign Host with 421 (core/host-guard.mjs);
 * the executor did not (measured 12-05 23:34Z: `Host: attacker.example` → 200 on /query).
 *
 * ROWS (a real executor process on a temp store)
 *   H1  a foreign Host is refused 421 on GET /health, POST /query and POST /update
 *   H2  a refused /update writes NOTHING (CONTROL: the same update with a loopback Host does write)
 *   H3  an absent Host and a loopback name on a FOREIGN port are refused too
 *   H4  every loopback form the board's clients use is served: 127.0.0.1:<port>, localhost:<port>, bare localhost, [::1]:<port>
 *   H5  SCRUM_ALLOWED_HOSTS admits an operator's extra local name, and only that name
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { HAVE_PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const T = { skip: SKIP, timeout: 60000 };
const DSID = 'host-guard-2243';
const SUBJ = 'urn:test:host-guard-2243:s';

let exec, store, execExtra, storeExtra;
before(async () => {
  if (SKIP) return;
  store = tmpStore('host-guard-2243-');
  exec = await startExecutor({ store, datasetId: DSID, create: true });
  const prev = process.env.SCRUM_ALLOWED_HOSTS;
  process.env.SCRUM_ALLOWED_HOSTS = 'board.example.test';   // the spawned executor inherits it
  try {
    storeExtra = tmpStore('host-guard-2243-extra-');
    execExtra = await startExecutor({ store: storeExtra, datasetId: `${DSID}-extra`, create: true });
  } finally {
    if (prev === undefined) delete process.env.SCRUM_ALLOWED_HOSTS; else process.env.SCRUM_ALLOWED_HOSTS = prev;
  }
});
after(async () => {
  for (const e of [exec, execExtra]) if (e) await killExecutor(e);
  for (const d of [store, storeExtra]) if (d) fs.rmSync(d, { recursive: true, force: true });
});

/** one request to the executor with an explicit Host header (fetch will not let a caller choose Host) */
function call(port, { method = 'GET', path = '/health', host, body, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, setHost: false,
      headers: { ...(host !== undefined ? { Host: host } : {}), ...(body !== undefined ? { 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
/** a raw HTTP/1.0 request with NO Host line at all (http.request always sends one) */
function callNoHost(port, path = '/health') {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`GET ${path} HTTP/1.0\r\n\r\n`));
    let text = '';
    s.on('data', (c) => { text += c; });
    s.on('end', () => resolve({ status: Number(text.split(' ')[1]), text }));
    s.on('error', reject);
  });
}
const ask = async (port) => {
  const r = await call(port, { method: 'POST', path: '/query', host: `127.0.0.1:${port}`, body: `ASK { <${SUBJ}> ?p ?o }`,
    headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' } });
  assert.equal(r.status, 200, r.text);
  return JSON.parse(r.text).boolean;
};
const update = (port, host, n) => call(port, { method: 'POST', path: '/update', host, body: `INSERT DATA { <${SUBJ}> <urn:test:host-guard-2243:p> "${n}" }`,
  headers: { 'content-type': 'application/sparql-update', 'x-op-id': `urn:test:host-guard-2243:op-${n}` } });

test('#2243 H1 a foreign Host is refused 421 on /health, /query and /update', T, async () => {
  const foreign = `attacker.example:${exec.port}`;
  assert.equal((await call(exec.port, { host: foreign })).status, 421, 'GET /health');
  const q = await call(exec.port, { method: 'POST', path: '/query', host: foreign, body: 'ASK { ?s ?p ?o }', headers: { 'content-type': 'application/sparql-query' } });
  assert.equal(q.status, 421, `POST /query: ${q.text}`);
  assert.doesNotMatch(q.text, /boolean|bindings/, 'the refusal carries nothing from the graph');
  assert.equal((await update(exec.port, foreign, 'h1')).status, 421, 'POST /update');
});

test('#2243 H2 a refused /update writes nothing; the same update under a loopback Host does', T, async () => {
  assert.equal(await ask(exec.port), false, 'nothing there to start');
  assert.equal((await update(exec.port, 'attacker.example', 'h2')).status, 421);
  assert.equal(await ask(exec.port), false, 'the refused update wrote nothing');
  const ok = await update(exec.port, `127.0.0.1:${exec.port}`, 'h2-control');
  assert.equal(ok.status, 200, `CONTROL: the loopback update is served: ${ok.text}`);
  assert.equal(await ask(exec.port), true, 'CONTROL: and it wrote, so the refusal above was the guard, not a broken update');
});

test('#2243 H3 an absent Host and a loopback name on a foreign port are refused', T, async () => {
  assert.equal((await callNoHost(exec.port)).status, 421, 'no Host line');
  assert.equal((await call(exec.port, { host: '127.0.0.1:1' })).status, 421, 'loopback name, foreign port');
  assert.equal((await call(exec.port, { host: 'localhost.attacker.example' })).status, 421, 'a name that merely starts with localhost');
});

test('#2243 H4 every loopback form the board\'s clients use is served', T, async () => {
  for (const host of [`127.0.0.1:${exec.port}`, `localhost:${exec.port}`, 'localhost', '127.0.0.1', `[::1]:${exec.port}`, `LOCALHOST:${exec.port}`]) {
    const r = await call(exec.port, { host });
    assert.equal(r.status, 200, `${host} → ${r.status} ${r.text.slice(0, 120)}`);
  }
});

test('#2243 H5 SCRUM_ALLOWED_HOSTS admits the operator\'s extra name, and only that one', T, async () => {
  assert.equal((await call(execExtra.port, { host: `board.example.test:${execExtra.port}` })).status, 200, 'the listed name');
  assert.equal((await call(execExtra.port, { host: `other.example.test:${execExtra.port}` })).status, 421, 'an unlisted name');
  assert.equal((await call(exec.port, { host: `board.example.test:${exec.port}` })).status, 421, 'CONTROL: the executor without the setting refuses it');
});
