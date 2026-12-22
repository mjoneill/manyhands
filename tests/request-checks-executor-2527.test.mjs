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
 *   X8  generated requests: the copies agree, nothing the scanner passes calls out; CONTROL: a bare engine does call out
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { HAVE_PY, PY, ROOT, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { scanSparql, sparqlRefusal } from '../core/sparql-scan.mjs';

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
    update: CASES.update.map(([q]) => { const r = scanSparql(q, { update: true }); return [r.service, r.load]; }), chain: CASES.chain.map(([q]) => scanSparql(q).chain),
    refusal: CASES.refusal.map(([q, u]) => sparqlRefusal(q, { update: u })?.code ?? null) };
  assert.deepEqual(js.service, CASES.service.map(([, w]) => w), 'the JS scanner matches the corpus');
  assert.deepEqual(js.depth, CASES.depth.map(([, w]) => w));
  assert.deepEqual(js.update, CASES.update.map(([, a, b]) => [a, b]));
  assert.deepEqual(js.chain, CASES.chain.map(([, c]) => c));
  assert.deepEqual(js.refusal, CASES.refusal.map(([, , c]) => c), 'escapes, unclosed strings and odd spaces get the expected code');
  const py = spawnSync(PY, ['-c', `import json,sys; sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'graph-executor'))}); import sparql_scan as s
d=json.load(open(${JSON.stringify(path.join(ROOT, 'tests', 'fixtures', 'sparql-scan-cases.json'))}))
print(json.dumps({'service':[s.scan(q)['service'] for q,_ in d['service']],'depth':[s.scan(q)['maxDepth'] for q,_ in d['depth']],'update':[[s.scan(q,update=True)['service'],s.scan(q,update=True)['load']] for q,_,_ in d['update']],'chain':[s.scan(q)['chain'] for q,_ in d['chain']],'refusal':[(lambda r: r[0] if r else None)(s.refusal(q, update=u)) for q,u,_ in d['refusal']]}))`], { encoding: 'utf8' });
  assert.equal(py.status, 0, py.stderr);
  assert.deepEqual(JSON.parse(py.stdout), js, 'the Python scanner reads every case the same way');
});

/**
 * X8 — GENERATED requests, not a list someone thought of (audit round 2: a gap was found in each of three rounds by
 * thinking of spellings). Requests are built from small pieces — names, escapes, quotes, comments, addresses, dots, tags,
 * SERVICE and LOAD — with a fixed seed, so a failure repeats. Every piece is short and nothing repeats a bracket, so no
 * request can come near a depth the parser cannot survive.
 *   1. the two copies of the scanner give every generated request the same verdict;
 *   2. every request the scanner PASSES is sent to the running executor (/query, or /update for the update kind), and the
 *      local listener must never be called;
 *   3. CONTROL: the generator does make requests that call out. The refused requests are run on a bare engine in a child
 *      process (no scanner), and the listener must be called — otherwise step 2 proves nothing.
 */
function mulberry32(seed) { return () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
function generate(n, seed, target) {
  // Mostly VALID requests, varied exactly where a pre-parse scan can be misled: escapes in names and addresses, quotes,
  // language tags, numbers with dots, comments, and the glue between the last term and a SERVICE or LOAD. Random junk
  // would be syntax errors the engine never runs, and would prove nothing.
  const rnd = mulberry32(seed); const pick = (a) => a[Math.floor(rnd() * a.length)];
  const TERM = ['?s', '?o', '$v', 'ex:s', 'ex:s.t', '<http://e/x>', '<http://e/\\u0070>', '<http://#e/o\\u0027>', '<http://e/#\\u0070x>', '<http://e/p\u00a0q>', 'ex:p\\#b', "ex:p\\'b", 'ex:p\\.b',
    '"a"', "'b'", '"a"@en', '"a"@en-gb', '"x\\"y"', '"""c"""', "'''d'''", '1', '1.5', '1e0', '-2', 'true', 'false', '"a"^^ex:t', '"a"^^<http://e/t>'];
  const PRED = ['ex:p', 'a', '<http://e/p>', 'ex:p\\#b', 'ex:p/ex:q', '^ex:p', 'ex:p|ex:q', 'ex:serviceType'];
  const VARP = ['?p', ...PRED];
  const SEP = [' . ', '.', ' .\n', ' . #c\n', ' .#c\n', ' ; ex:p ?o . '];
  const GLUE = ['', ' ', '\n', ' . ', '.', ' #c\n', '#c\n', '\t'];
  const SVC = [`SERVICE <${target}> { ?a ?b ?c }`, `SERVICE SILENT <${target}> { ?a ?b ?c }`, `service <${target}> { ?a ?b ?c }`];
  const CONST = TERM.filter((t) => !t.startsWith('?') && !t.startsWith('$'));
  const triples = (k) => Array.from({ length: k }, () => `${pick(TERM)} ${pick(VARP)} ${pick(TERM)}`).join(pick(SEP));
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const body = triples(1 + Math.floor(rnd() * 3));
    const tail = rnd() < 0.7 ? pick(GLUE) + pick(SVC) : '';
    const r = rnd();
    if (r < 0.55) out.push({ kind: 'query', text: `PREFIX ex: <http://e/> SELECT * WHERE { ${body}${tail} }` });
    else if (r < 0.7) out.push({ kind: 'query', text: `PREFIX ex: <http://e/> ASK { ${body}${tail} }` });
    else if (r < 0.85) out.push({ kind: 'update', text: `PREFIX ex: <http://e/> INSERT { ?s ex:p 1 } WHERE { ${body}${tail} }` });
    else {
      const load = rnd() < 0.7 ? `${pick([';', ' ;', ';\n', ' ; #c\n'])} ${pick(['LOAD', 'load', 'LOAD SILENT'])} <${target}>` : '';
      out.push({ kind: 'update', text: `PREFIX ex: <http://e/> INSERT DATA { ex:s ex:p ${pick(CONST)} }${load}` });
    }
  }
  return out;
}

test('#2527 X8 — generated requests: the copies agree, nothing the scanner passes calls out, and (CONTROL) the generator does make requests that call out', { skip: SKIP, timeout: 600000 }, async () => {
  const SEED = Number(process.env.X8_SEED || 2527);   // a failure names its seed and its request: replay with X8_SEED=<seed>
  const reqs = generate(3000, SEED, target);
  const js = reqs.map((r) => sparqlRefusal(r.text, { update: r.kind === 'update' })?.code ?? null);
  // 1. both copies, the same verdict on every request
  const py = spawnSync(PY, ['-c', `import json,sys; sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'graph-executor'))}); import sparql_scan as s
reqs=json.load(sys.stdin)
print(json.dumps([(lambda r: r[0] if r else None)(s.refusal(x['text'], update=x['kind']=='update')) for x in reqs]))`], { input: JSON.stringify(reqs), encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.equal(py.status, 0, py.stderr);
  const pyCodes = JSON.parse(py.stdout);
  const differ = reqs.map((r, i) => ({ r, js: js[i], py: pyCodes[i] })).filter((x) => x.js !== x.py);
  assert.deepEqual(differ.slice(0, 3), [], `seed ${SEED}: ${differ.length} generated requests read differently by the two copies`);
  // 2. everything the scanner passes goes to the running executor; the listener must stay silent
  const before0 = hits; const passed = reqs.filter((_, i) => js[i] === null); let n = 0;
  for (const r of passed) {
    const res = r.kind === 'update' ? await sendUpdate(r.text, `x8-${n += 1}`) : await call({ body: r.text });
    assert.ok(Number.isInteger(res.status), `the executor answered a passed request: ${JSON.stringify(r.text)}`);   // most are syntax errors; the claim is about calls out
    assert.equal(hits, before0, `seed ${SEED}: a passed request called out: ${JSON.stringify(r.text)}`);
  }
  assert.ok(passed.length > 300, `enough requests passed to mean something (${passed.length})`);
  assert.equal(await alive(), true, 'the executor is still up');
  // 3. CONTROL: the refused ones, on a bare engine with no scanner, DO call the listener
  const refused = reqs.filter((_, i) => js[i] !== null);
  const ctl0 = hits;
  // async, not spawnSync: the listener lives in THIS process, and a blocked event loop could not answer the call
  const { spawn } = await import('node:child_process');
  const bare = await new Promise((resolve) => { const ch = spawn(PY, ['-c', `import json,sys,pyoxigraph as px
st=px.Store()
for x in json.load(sys.stdin):
    try:
        if x['kind']=='update': st.update(x['text'])
        else:
            r=st.query(x['text'])
            bool(r) if type(r).__name__ == 'QueryBoolean' else list(r)   # a query runs lazily: SERVICE is called only when its answer is read
    except Exception:
        pass`], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = ''; ch.stderr.on('data', (d) => { err += d; }); ch.on('close', (status) => resolve({ status, stderr: err })); ch.stdin.end(JSON.stringify(refused.slice(0, 400))); });
  assert.equal(bare.status, 0, bare.stderr);
  assert.ok(hits > ctl0, `CONTROL: the bare engine called the listener for some refused request (${hits - ctl0} calls), so step 2 could have failed`);
});
