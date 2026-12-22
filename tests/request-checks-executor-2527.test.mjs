/**
 * #2527 — the graph executor answers this machine's programs, never a web page, and refuses a query it should not parse.
 *
 * ROWS (a real executor process on a temp store; a local listener stands in for "somewhere outside")
 *   X1  a request carrying Origin or Sec-Fetch-Site (a browser, any site) is refused 403 on /query, /checkpoint and
 *       /health, before its body is read: the SERVICE target is never called, and no checkpoint is written
 *   X2  SERVICE from a local program (no browser headers) is refused 400 before parsing, in every spelling the review
 *       found (plain, after `1 < 2`, after a quote in a comment, LATERAL over a computed IRI): the listener is never called
 *   X3  a query nested past the limit (2,000 deep: far below what kills the parser, so this row can never crash it) is
 *       refused 400 QUERY_TOO_DEEP; a query past the size limit is refused 413 before it is read; the executor stays up
 *   X4  CONTROL: Node's own fetch (which sends sec-fetch-mode, never Origin or Sec-Fetch-Site) is served; so is a query
 *       that only MENTIONS service (a variable, a prefixed name, a string)
 *   X5  the two scanners agree: core/sparql-scan.mjs and graph-executor/sparql_scan.py on the shared corpus
 *   X6  /update refuses SERVICE, LOAD, too deep and too chained before parsing; nothing is called and it stays up
 *   X7  CONTROL: a large ordinary write still goes through /update
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HAVE_PY, PY, ROOT, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { scanSparql } from '../core/sparql-scan.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const T = { skip: SKIP, timeout: 60000 };
const CASES = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'sparql-scan-cases.json'), 'utf8'));

let exec, store, listener, hits = 0, target;
before(async () => {
  if (SKIP) return;
  listener = http.createServer((req, res) => { hits += 1; req.resume(); res.end(''); });
  await new Promise((r) => listener.listen(0, '127.0.0.1', r));
  target = `http://127.0.0.1:${listener.address().port}/sparql`;
  store = tmpStore('request-checks-2527-');
  exec = await startExecutor({ store, datasetId: 'request-checks-2527', create: true });
});
after(async () => {
  if (exec) await killExecutor(exec);
  if (store) { fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(`${store.replace(/\/$/, '')}.checkpoints`, { recursive: true, force: true }); }
  listener?.close();
});

function call({ method = 'POST', path: p = '/query', body, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: exec.port, method, path: p,
      headers: { ...(body !== undefined ? { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => {
      let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const alive = async () => (await call({ method: 'GET', path: '/health' })).status === 200;

test('#2527 X1 — a browser\'s request (Origin or Sec-Fetch-Site, any site) is refused 403 before its body is read: no call out, no checkpoint', T, async () => {
  const q = `SELECT * WHERE { SERVICE <${target}> { ?s ?p ?o } }`;
  const before0 = hits;
  for (const headers of [{ origin: 'https://pages.example' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-origin' }]) {
    const r = await call({ body: q, headers });
    assert.equal(r.status, 403, `${JSON.stringify(headers)} → ${r.status} ${r.text}`);
    assert.match(r.text, /BROWSER_REFUSED/);
  }
  assert.equal(hits, before0, 'the SERVICE target was never called');
  const cp = await call({ path: '/checkpoint', body: '', headers: { origin: 'https://pages.example' } });
  assert.equal(cp.status, 403);
  assert.equal(fs.existsSync(`${store.replace(/\/$/, '')}.checkpoints`), false, 'no checkpoint was written');
  assert.equal((await call({ method: 'GET', path: '/health', headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
});

test('#2527 X2 — SERVICE from a local program is refused before parsing, in every spelling found; nothing is called', T, async () => {
  const before0 = hits;
  const spellings = [
    `SELECT * WHERE { SERVICE <${target}> { ?s ?p ?o } }`,
    `SELECT * WHERE { FILTER(1 < 2) SERVICE <${target}> { ?s ?p ?o } }`,
    `SELECT * WHERE { # it's a comment\n SERVICE <${target}> { ?s ?p ?o } }`,
    `SELECT * WHERE { BIND(IRI(CONCAT("${target}", "")) AS ?u) LATERAL { SERVICE ?u { ?s ?p ?o } } }`,
    `select * where { service silent <${target}> { ?s ?p ?o } }`,
    // the audit's spellings (e0d61d38): each reached the engine as the keyword while a word-matching scan read a name
    ...['?o.', '$o.', '1.', '1.5.', 'true.', '"a"@en.', 'ex:.'].map((lead) => `PREFIX ex: <urn:x:> SELECT * WHERE { ?s ?p ${lead}SERVICE <${target}> { ?s ?p ?o } }`),
    ...['1', '1.5', '1e0', 'true', 'false'].map((glue) => `SELECT * WHERE { ${glue}SERVICE <${target}> { ?s ?p ?o } }`),
    `SELECT * WHERE { SERVICESILENT <${target}> { ?s ?p ?o } }`,
  ];
  for (const q of spellings) {
    for (const p of ['/query', '/query?dataset=public']) {
      const r = await call({ path: p, body: q });
      assert.equal(r.status, 400, `${p} ${q} → ${r.status} ${r.text}`);
      assert.match(r.text, /SERVICE_REFUSED/);
    }
  }
  assert.equal(hits, before0, `the listener was called ${hits - before0} times`);
});

test('#2527 X3 — too deep is refused 400 before parsing, too large 413 before reading; the executor stays up', T, async () => {
  const deep = `ASK { ${'{'.repeat(2000)}${'}'.repeat(2000)} }`;
  const r = await call({ body: deep });
  assert.equal(r.status, 400, r.text); assert.match(r.text, /QUERY_TOO_DEEP/);
  const big = `ASK { ?s ?p "${'x'.repeat(1024 * 1024)}" }`;
  const b = await call({ body: big });
  assert.equal(b.status, 413, b.text.slice(0, 200)); assert.match(b.text, /QUERY_TOO_LARGE/);
  assert.equal(await alive(), true);
});

test('#2527 X4 — CONTROL: Node\'s fetch is served, and so are queries that only mention service', T, async () => {
  const res = await fetch(`http://127.0.0.1:${exec.port}/query`, { method: 'POST', body: 'ASK { }' });
  assert.equal(res.status, 200, await res.text());
  for (const q of ['SELECT ?service WHERE { ?service ?p ?o }', 'PREFIX schema: <urn:x:> SELECT * WHERE { ?s schema:serviceType ?o }',
    'SELECT * WHERE { ?s ?p "SERVICE <urn:x> {}" }', `ASK { ${'{'.repeat(50)}${'}'.repeat(50)} }`]) {
    const r = await call({ body: q });
    assert.equal(r.status, 200, `${q} → ${r.status} ${r.text}`);
  }
});

const sendUpdate = (body, n) => call({ path: '/update', body, headers: { 'content-type': 'application/sparql-update', 'x-op-id': `urn:test:request-checks-2527:op-${n}` } });

test('#2527 X6 — /update refuses SERVICE, LOAD, and a request too deep or too chained, before parsing; nothing is called', T, async () => {
  const before0 = hits;
  const refused = [
    [`INSERT { <urn:a> <urn:b> 1 } WHERE { SERVICE <${target}> {} }`, 'SERVICE_REFUSED'],
    [`DELETE WHERE { ?s ?p ?o.SERVICE <${target}> {} }`, 'SERVICE_REFUSED'],
    [`LOAD <${target}>`, 'LOAD_REFUSED'],
    [`load silent <${target}> INTO GRAPH <urn:g>`, 'LOAD_REFUSED'],
    [`INSERT DATA { ${'{'.repeat(2000)}${'}'.repeat(2000)} }`, 'QUERY_TOO_DEEP'],
    [`DELETE WHERE { ?s ?p ?o FILTER(1${'+1'.repeat(15000)}) }`, 'QUERY_TOO_LONG'],
  ];
  let n = 0;
  for (const [u, code] of refused) {
    const r = await sendUpdate(u, `x6-${n += 1}`);
    assert.equal(r.status, 400, `${u.slice(0, 80)} → ${r.status} ${r.text.slice(0, 200)}`);
    assert.match(r.text, new RegExp(code));
  }
  assert.equal(hits, before0, `the listener was called ${hits - before0} times`);
  assert.equal(await alive(), true);
});

test('#2527 X7 — CONTROL: a large ordinary write still goes through /update (typed literals, negative numbers, words holding "load")', T, async () => {
  const rows = Array.from({ length: 3000 }, (_, i) => `<urn:x7:s${i}> <urn:x7:payload> "LOAD and SERVICE in a string"^^<http://www.w3.org/2001/XMLSchema#string> ; <urn:x7:n> -${i} .`).join(' ');
  const r = await sendUpdate(`PREFIX scrum: <urn:s:> INSERT DATA { ${rows} <urn:x7:last> scrum:download "x" }`, 'x7');
  assert.equal(r.status, 200, r.text.slice(0, 300));
  const q = await call({ body: 'ASK { <urn:x7:s2999> <urn:x7:n> -2999 }' });
  assert.match(q.text, /true/, 'the write landed');
});

test('#2527 X5 — the two scanners agree on the shared corpus', T, () => {
  const js = { service: CASES.service.map(([q]) => scanSparql(q).service), depth: CASES.depth.map(([q]) => scanSparql(q).maxDepth),
    update: CASES.update.map(([q]) => { const r = scanSparql(q, { update: true }); return [r.service, r.load]; }), chain: CASES.chain.map(([q]) => scanSparql(q).chain) };
  assert.deepEqual(js.service, CASES.service.map(([, w]) => w), 'the JS scanner matches the corpus');
  assert.deepEqual(js.depth, CASES.depth.map(([, w]) => w));
  assert.deepEqual(js.update, CASES.update.map(([, a, b]) => [a, b]));
  assert.deepEqual(js.chain, CASES.chain.map(([, c]) => c));
  const py = spawnSync(PY, ['-c', `import json,sys; sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'graph-executor'))}); import sparql_scan as s
d=json.load(open(${JSON.stringify(path.join(ROOT, 'tests', 'fixtures', 'sparql-scan-cases.json'))}))
print(json.dumps({'service':[s.scan(q)['service'] for q,_ in d['service']],'depth':[s.scan(q)['maxDepth'] for q,_ in d['depth']],'update':[[s.scan(q,update=True)['service'],s.scan(q,update=True)['load']] for q,_,_ in d['update']],'chain':[s.scan(q)['chain'] for q,_ in d['chain']]}))`], { encoding: 'utf8' });
  assert.equal(py.status, 0, py.stderr);
  assert.deepEqual(JSON.parse(py.stdout), js, 'the Python scanner reads every case the same way');
});
