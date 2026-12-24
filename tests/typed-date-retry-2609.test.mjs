/**
 * #2609 — dates are stored as plain text (schema:dateCreated is an xsd:string on every one of 131,880 live values,
 * 2026-12-24, in seven shapes: no fraction, 1 to 6 fraction digits, and `+00:00` instead of `Z`). A query that
 * compares one with a typed date, `?d > "…"^^xsd:dateTime`, matches nothing, and the answer looks like a quiet room.
 *
 * The fix answers the question, then explains: on a zero answer, a simple typed comparison (`?v op "…"^^xsd:dateTime`
 * in either order) is run once more with the STORED side cast, `xsd:dateTime(?v)`. Not as plain text: text orders
 * wrongly inside the boundary second (`…:00.5Z` sorts before `…:00Z`), measured live as 66 posts against the right 67.
 *
 * D1  the stored shapes survive into the graph (or every row below proves nothing about them)
 * D2  a typed lower bound gets the right rows, the one half a second after the bound included, plus a note that
 *     shows the form that works; CONTROL: plain text on the same bound drops that post
 * D3  both bounds in one FILTER (?d > … && ?d < …)
 * D4  the literal first ("…"^^xsd:dateTime < ?d), and the full-IRI datatype
 * D5  a COUNT of 0 is a zero too: the retried count comes back
 * D6  a bound written in another time zone is read as the same instant
 * D7  nothing after the bound either way: still empty, and the note says both were tried
 * D8  a typed comparison this cannot rewrite (STR(?d) > …) gets the note only, never guessed rows
 * D8b two typed dates, only one of them plain: the note only, since a half-rewritten zero proves nothing
 * D9  the plain-text query and a typed query that already has rows are untouched: no note, same rows
 * D10 the graph tool's description carries a date example, and that example finds the rows
 * D12 the second try fails (the graph service busy or timing out): the zero still says why, as retry-failed
 * D14 a zero that both tries agree on never claims the field is text: it may really hold typed dates (done-when 4)
 * D13 the answer says what the second query cost, beside the first
 * D11 on the store production answers from (the graph service), the retry runs there and its rows come back
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY } from './helpers/graph-executor-proc.mjs';
import { wholeBoardWorld } from './helpers/whole-board-1645.mjs';
import { BOARD_TOOLS } from '../core/board-tools.mjs';
import { DATE_FILTER_EXAMPLE, retryTypedDate } from '../core/typed-date-retry.mjs';

const ts = '2026-11-29T00:00:00.000Z';
const cards = [{
  id: 'c1', shortId: 1, title: 'Card 1', description: '', type: 'task', labels: [], assignees: [], column: 'backlog',
  order: 1, createdAt: ts, updatedAt: ts, relationships: { relatedTo: [], blockedBy: [] }, claimedBy: null, claimedAt: null,
}];
// One post per stored shape. B is half a second after the 12:00:00Z bound: the post plain text drops.
const DATES = {
  A: '2026-12-24T12:00:00Z',
  B: '2026-12-24T12:00:00.5Z',
  C: '2026-12-24T11:59:59.999Z',
  D: '2026-12-24T13:00:00.123456Z',
  E: '2026-12-24T14:00:00.000+00:00',
  F: '2026-12-24T15:00:00.000Z',
};
const conversations = Object.entries(DATES).map(([k, createdAt]) => ({ id: `p${k}`, author: 'ada', body: `post ${k}`, attachedTo: 'c1', createdAt }));

const sel = (filter) => 'SELECT ?b WHERE { ?p a schema:Comment ; schema:text ?b ; schema:dateCreated ?d . '
  + `FILTER(STRSTARTS(?b, "post ")) ${filter} }`;
const graph = async (s, query) => {
  const r = await fetch(`${s.baseUrl}/api/graph`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body).slice(0, 300));
  return body;
};
const letters = (body) => body.rows.map((r) => String(r.b ?? '').replace('post ', '')).sort().join('');

let s;
test.before(async () => { s = await startRestServer({ board: makeBoardFixture({ cards, conversations, nextShortId: 2 }) }); });
test.after(async () => { await s?.stop(); });

test('#2609 D1 the stored date shapes survive into the graph as text', async () => {
  const body = await graph(s, 'SELECT ?d (DATATYPE(?d) AS ?t) WHERE { ?p a schema:Comment ; schema:text ?b ; schema:dateCreated ?d . FILTER(STRSTARTS(?b, "post ")) }');
  assert.deepEqual(body.rows.map((r) => String(r.d)).sort(), Object.values(DATES).sort(), 'every shape is stored as written');
  assert.ok(body.rows.every((r) => /string/.test(String(r.t))), `all plain strings: ${JSON.stringify(body.rows.map((r) => r.t))}`);
});

test('#2609 D2 a typed lower bound gets the right rows and a note with the form that works; plain text drops the half-second post', async () => {
  const body = await graph(s, sel('FILTER(?d > "2026-12-24T12:00:00Z"^^xsd:dateTime)'));
  assert.equal(letters(body), 'BDEF', 'B is after the bound by half a second, E is stored with +00:00');
  assert.equal(body.typedDate?.status, 'answered');
  assert.match(body.typedDate.note, /stored as (plain )?text/);
  assert.match(body.typedDate.note, /xsd:dateTime\(\?d\)/, 'the note shows the working form on the seat\'s own variable');
  assert.match(body.typedDate.ranAs, /<http:\/\/www\.w3\.org\/2001\/XMLSchema#dateTime>\(\?d\) > "2026-12-24T12:00:00Z"/);
  const plain = await graph(s, sel('FILTER(?d > "2026-12-24T12:00:00Z")'));
  assert.equal(letters(plain), 'DEF', 'CONTROL: plain text orders .5Z before Z, so it loses B — why the retry casts instead');
});

test('#2609 D3 a lower and an upper bound in one FILTER', async () => {
  const body = await graph(s, sel('FILTER(?d > "2026-12-24T12:00:00Z"^^xsd:dateTime && ?d < "2026-12-24T14:30:00Z"^^xsd:dateTime)'));
  assert.equal(letters(body), 'BDE');
  assert.equal(body.typedDate?.status, 'answered');
});

test('#2609 D4 the literal written first, and the full-IRI datatype', async () => {
  const a = await graph(s, sel('FILTER("2026-12-24T13:30:00Z"^^xsd:dateTime < ?d)'));
  assert.equal(letters(a), 'EF');
  assert.equal(a.typedDate?.status, 'answered');
  const b = await graph(s, sel('FILTER(?d <= "2026-12-24T12:00:00Z"^^<http://www.w3.org/2001/XMLSchema#dateTime>)'));
  assert.equal(letters(b), 'AC', 'A is exactly on the bound');
  assert.equal(b.typedDate?.status, 'answered');
});

test('#2609 D5 a COUNT of 0 is retried too, and the real count comes back', async () => {
  const body = await graph(s, 'SELECT (COUNT(?p) AS ?n) WHERE { ?p a schema:Comment ; schema:text ?b ; schema:dateCreated ?d . '
    + 'FILTER(STRSTARTS(?b, "post ")) FILTER(?d >= "2026-12-24T12:00:00Z"^^xsd:dateTime) }');
  assert.equal(String(body.rows[0].n), '5');
  assert.equal(body.typedDate?.status, 'answered');
});

test('#2609 D6 a bound written in another time zone is the same instant', async () => {
  const body = await graph(s, sel('FILTER(?d > "2026-12-24T07:30:00-05:00"^^xsd:dateTime)'));
  assert.equal(letters(body), 'DEF', '07:30 at -05:00 is 12:30Z');
});

test('#2609 D7 nothing after the bound either way: empty, and the note says both were tried', async () => {
  const body = await graph(s, sel('FILTER(?d > "2027-01-01T00:00:00Z"^^xsd:dateTime)'));
  assert.equal(body.rows.length, 0);
  assert.equal(body.typedDate?.status, 'both-empty');
  assert.match(body.typedDate.note, /both/);
});

test('#2609 D8 a typed comparison it cannot rewrite gets the note only, never guessed rows', async () => {
  const body = await graph(s, sel('FILTER(STR(?d) > "2026-12-24T12:00:00Z"^^xsd:dateTime)'));
  assert.equal(body.rows.length, 0);
  assert.equal(body.typedDate?.status, 'not-retried');
  assert.match(body.typedDate.note, /xsd:dateTime\(/);
});

test('#2609 D8b two typed dates where only one is plain: no partial retry, the note only', async () => {
  const body = await graph(s, sel('FILTER(?d > "2026-12-24T12:00:00Z"^^xsd:dateTime && STR(?d) < "2026-12-24T14:30:00Z"^^xsd:dateTime)'));
  assert.equal(body.rows.length, 0);
  assert.equal(body.typedDate?.status, 'not-retried', 'a half-rewritten query would still be zero, and "both tried" would be false');
});

test('#2609 D9 the plain-text form and a typed query that already has rows get no note', async () => {
  const plain = await graph(s, sel('FILTER(?d > "2026-12-24T12:00:00Z")'));
  assert.equal(plain.typedDate, undefined);
  const cast = await graph(s, sel('FILTER(xsd:dateTime(?d) > "2026-12-24T12:00:00Z"^^xsd:dateTime)'));
  assert.equal(letters(cast), 'BDEF');
  assert.equal(cast.typedDate, undefined, 'a typed comparison that finds rows is left alone');
});

test('#2609 D10 the graph tool tells a seat how to compare a date, and the example it gives works', async () => {
  const guest = BOARD_TOOLS.find((t) => t.function?.name === 'graph_query');
  assert.ok(guest.function.description.includes(DATE_FILTER_EXAMPLE), 'the guest tool\'s description carries it');
  const mcp = fs.readFileSync(new URL('../mcp-server.mjs', import.meta.url), 'utf8');
  const reg = mcp.slice(mcp.indexOf("mcp.registerTool('graph_query'"), mcp.indexOf("mcp.registerTool('graph_query'") + 6000);
  assert.match(reg, /DATE_FILTER_EXAMPLE/, 'the MCP tool\'s description carries it');
  const body = await graph(s, sel(DATE_FILTER_EXAMPLE));
  assert.equal(letters(body), 'BDEF', 'the example, as given, finds the posts after its bound');
  assert.equal(body.typedDate, undefined, 'and needs no retry');
});

test('#2609 D11 on the graph service production uses, a typed date is retried there and answers', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)', timeout: 300000 }, async () => {
  const w = await wholeBoardWorld();
  try {
    const before = new Date(Date.now() - 2000).toISOString().replace(/\.\d+Z$/, 'Z');
    const r = await fetch(`${w.rest.baseUrl}/api/conversations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ author: 'ada', body: 'typed-date probe 2609' }) });
    assert.equal(r.status, 201);
    const q = 'SELECT ?b WHERE { ?p a schema:Comment ; schema:text ?b ; schema:dateCreated ?d . FILTER(?b = "typed-date probe 2609") '
      + `FILTER(?d > "${before}"^^xsd:dateTime) }`;
    let body;
    for (let i = 0; i < 40; i += 1) {
      const res = await fetch(`${w.rest.baseUrl}/api/graph`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: q, source: 'executor' }) });
      body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body).slice(0, 300));
      if (body.rows.length) break;
      await new Promise((ok) => setTimeout(ok, 250));
    }
    assert.equal(body.source, 'executor');
    assert.deepEqual(body.rows.map((x) => x.b), ['typed-date probe 2609'], 'the post, found through the retry on the graph service');
    assert.equal(body.typedDate?.status, 'answered');
  } finally { await w.stop(); }
});

const TYPED = sel('FILTER(?d > "2026-12-24T12:00:00Z"^^xsd:dateTime)');
const ZERO = () => ({ rows: [], returned: 0, truncated: false, ms: 3 });

test('#2609 D12 when the second try fails, the zero still says why', async () => {
  const busy = async () => { throw new Error('the graph service answered 503'); };
  const out = await retryTypedDate(TYPED, ZERO(), busy);
  assert.equal(out.returned, 0, 'the first answer stands');
  assert.equal(out.typedDate?.status, 'retry-failed');
  assert.match(out.typedDate.note, /did not complete/);
  assert.match(out.typedDate.note, /xsd:dateTime\(\?d\)/, 'and it still shows the form that works');
  const refused = await retryTypedDate(TYPED, ZERO(), async () => ({ error: 'timeout', rows: [], returned: 0 }));
  assert.equal(refused.typedDate?.status, 'retry-failed', 'an answer that carries an error is a failed try too, not "both empty"');
});

test('#2609 D13 the answer says what the second query cost', async () => {
  const out = await retryTypedDate(TYPED, ZERO(), async () => ({ rows: [{ b: 'post B' }], returned: 1, truncated: false, ms: 7 }));
  assert.equal(out.typedDate?.status, 'answered');
  assert.equal(out.typedDate.retryMs, 7, 'the engine time of the retry, beside ms (the first query\'s)');
  assert.equal(out.ms, 3, 'ms keeps meaning the first query');
});

test('#2609 D14 when both tries find nothing, the note does not claim the field is stored as text', async () => {
  // A field that really holds typed dates, empty past the bound: the typed query and the cast agree on zero. Only an
  // answered retry proves the stored values are text (the cast found what the typed form could not).
  const out = await retryTypedDate(TYPED, ZERO(), async () => ({ rows: [], returned: 0, truncated: false, ms: 2 }));
  assert.equal(out.typedDate?.status, 'both-empty');
  assert.doesNotMatch(out.typedDate.note, /field it compares is stored as/, 'it cannot know that: nothing matched either way');
  assert.match(out.typedDate.note, /read as a date/);
  const failed = await retryTypedDate(TYPED, ZERO(), async () => { throw new Error('busy'); });
  assert.doesNotMatch(failed.typedDate.note, /field it compares is stored as/, 'nor a retry that never finished');
  assert.match(failed.typedDate.note, /if this field is one of them/, 'it says what is true of most dates, conditionally');
  const answered = await retryTypedDate(TYPED, ZERO(), async () => ({ rows: [{ b: 'post B' }], returned: 1, ms: 1 }));
  assert.match(answered.typedDate.note, /field it compares is stored as plain text/, 'an answered retry is the proof, so it says so');
});
