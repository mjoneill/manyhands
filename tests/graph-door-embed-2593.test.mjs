/**
 * #2593 — one board search embeds its question once, not twice at the same moment.
 *
 * Real executor with reified claims, log-born on, and a FAKE embedder that counts every input text it is sent. A
 * board search starts the graph answer beside the card search; before #2593 each embedded the same question (two
 * requests for one question), and the embedder answers one at a time.
 *
 *   E1  one board search (graph on) sends the question to the embedder ONCE; the answer still carries the graph
 *   E2  a second identical search is answered from the stored vector (no new request for the question)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { HAVE_PY } from './helpers/graph-executor-proc.mjs';
import { wholeBoardWorld } from './helpers/whole-board-1645.mjs';
import { WRITE_PROTOCOL, WRITE_PROTOCOL_HEADER } from '../core/graph-client.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const T = { skip: SKIP, timeout: 300000 };
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const RS = 'https://scrumboard.local/ns#';
const SK = 'http://www.w3.org/2004/02/skos/core#';
const C = (n) => `https://scrumboard.local/concept/${n}`;
const SRC = `https://scrumboard.local/source/${crypto.createHash('sha256').update('door-embed-2593').digest('hex')}`;
const L = (s) => JSON.stringify(String(s));
async function update(body) {
  const ep = (await (await fetch(`${w.exec.baseUrl}/health`)).json()).epoch;
  const r = await fetch(`${w.exec.baseUrl}/update`, { method: 'POST', headers: { 'x-op-id': `urn:ex:op/t-${crypto.randomUUID()}`, 'x-epoch': String(ep), 'content-type': 'application/sparql-update', [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL }, body });
  assert.equal(r.status, 200, `update applied (${await r.text()})`);
}
const vec = (t) => { const s = String(t).toLowerCase(); return [/(cancel|halt|stop)/.test(s) ? 1 : 0, /(daily|15-minute|scrum)/.test(s) ? 1 : 0, 0.05]; };
const emb = http.createServer((req, res) => {
  let raw = ''; req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw);
    st.inputs.push(body.input.slice());
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ model: body.model, embeddings: body.input.map(vec) }));
  });
});
const st = { inputs: [] };
let w;
before(async () => {
  if (SKIP) return;
  await new Promise((r) => emb.listen(0, '127.0.0.1', r));
  w = await wholeBoardWorld({ logborn: true, env: { SEARCH_EMBED_URL: `http://127.0.0.1:${emb.address().port}/api/embed`, SEARCH_EMBED_MODEL: 'fake-embed' } });
  const claim = (s, p, o, x) => {
    const a = `https://scrumboard.local/assertion/${crypto.randomUUID()}`;
    return `<${a}> <${RDF}type> <${RS}Assertion> ; <${RDF}reifies> <<( <${C(s)}> <${p}> ${L(o)} )>> ; <${RS}status> "machine-consolidated" ; <${RS}anchorText> ${L(x)} ; <${RS}expressedIn> <${SRC}/block/3> .`;
  };
  const triples = [
    `<${SRC}> <https://schema.org/name> "The Scrum Guide" .`,
    claim('sprint-cancellation', `${SK}definition`, 'Only the Product Owner has the authority to cancel the Sprint.', 'Only the Product Owner has the authority to cancel the Sprint.'),
    claim('daily-scrum', `${SK}definition`, 'The Daily Scrum is a 15-minute event for the Developers.', 'The Daily Scrum is a 15-minute event for the Developers.'),
  ].join('\n');
  await update(`INSERT DATA { ${triples} }`);
});
after(async () => { if (w) await w.stop(); emb.closeAllConnections?.(); await new Promise((r) => emb.close(() => r())); });
const post = async (route, body) => { const r = await fetch(`${w.rest.baseUrl}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) }); return { status: r.status, json: await r.json() }; };
const askCount = (q) => st.inputs.filter((input) => input.includes(q)).length;

test('E1 one board search sends its question to the embedder once (graph on)', T, async () => {
  // warm the door's claims read + index fills so this measures the search itself, not the first cold read
  await post('/api/search', { q: 'the daily scrum is an event', by: 'seat-a' });
  st.inputs.length = 0;
  const q = 'who can cancel a sprint';
  const { status, json } = await post('/api/search', { q, by: 'seat-a' });
  assert.equal(status, 200, JSON.stringify(json));
  assert.ok(json.graph, 'the graph section is in the answer');
  assert.equal(json.graph.by_document?.[0]?.sentences?.[0]?.idea, 'sprint cancellation', JSON.stringify(json.graph));
  assert.equal(askCount(q), 1, `the question went to the embedder once, not twice: ${JSON.stringify(st.inputs)}`);
});

test('E2 a second identical search is served from the stored question vector', T, async () => {
  const q = 'how long is the daily scrum';
  const first = await post('/api/search', { q, by: 'seat-a' });
  assert.equal(first.status, 200);
  const before = askCount(q);
  assert.equal(before, 1, `first search: one embedding for the question (${JSON.stringify(st.inputs)})`);
  const second = await post('/api/search', { q, by: 'seat-a' });
  assert.equal(second.status, 200);
  assert.equal(second.json.graph?.by_document?.[0]?.sentences?.[0]?.idea, 'daily scrum');
  assert.equal(askCount(q), 1, 'the repeat did not embed the question again');
});
