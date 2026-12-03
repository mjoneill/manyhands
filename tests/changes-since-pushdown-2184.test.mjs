/**
 * #2184 — a `since=` read of /api/changes must not fetch the whole post history to keep a window of it.
 *
 * Measured on the live board (2026-12-02): with no cursor, `postFeedQuery(0)` returned 23,270 rows / 33.4 MB in ~3 s to serve
 * a 25-minute window of 23 rows, on a 3 s read budget, so the fanout watch's read was refused 503 several times a day. The fix
 * pushes a LOOSE lower bound (`notBefore`) into the two feed queries. The exact window is still applied in JS at full precision
 * (server.js handleChangesFromGraph `inWindow`), so the bound only has to return a SUPERSET of the in-window ops.
 *
 * These rows run the REAL query text on a REAL executor (fabricated data only):
 *   P1  CONTROL — the fixture's old op IS returned by the unbounded query (else P2's absence would prove nothing)
 *   P2  the bounded post feed drops the old op and keeps the recent one
 *   P3  an op whose `at` is not an xsd:dateTime is KEPT by the bound (a superset never guesses an unreadable time away)
 *   P4  EQUIVALENCE — after the exact JS window, the bounded post feed serves the same rows as the unbounded one
 *   P5  the receipt feed (feedQuery) bounded to an EMPTY window still answers the store's commit high-water, the same one the
 *       unbounded query answers — the page's single-snapshot check (contract v2 §1) compares exactly this value
 *   P6  notBefore is validated: a non-instant is refused, never interpolated into SPARQL
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { WRITE_PROTOCOL, WRITE_PROTOCOL_HEADER } from '../core/graph-client.mjs';
import { postFeedQuery, postFeedRows, feedQuery, feedRowsFromBindings } from '../core/logborn-feed.mjs';

const T = { skip: HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY} (a skip is not a pass)`, timeout: 60000 };
const BK = 'urn:scrum:bookkeeping:executor';
const X = 'urn:ex:', XSD = 'http://www.w3.org/2001/XMLSchema#dateTime';
const ENTITY = 'https://scrumboard.local/entity/';
const RECBY = 'urn:ex:recordedBy', POSTSEQ = 'https://scrumboard.local/ns#postSeq', TEXT = 'https://schema.org/text';
const LIVE = `${X}op/logborn/`;

const OLD_AT = '2026-10-01T09:00:00.000Z';
const NEW_AT = '2026-10-20T10:30:00.000Z';
const SINCE = '2026-10-20T10:00:00.000Z';
const FLOOR = '2026-10-20T09:00:00.000Z';   // SINCE minus the caller's margin

let ex = null;
let store = null;
const q = async (sparql) => {
  const r = await fetch(`${ex.baseUrl}/query`, { method: 'POST', headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: sparql });
  assert.equal(r.status, 200, `the executor answered (${r.status}: ${(await r.clone().text()).slice(0, 200)})`);
  return (await r.json()).results.bindings;
};
const update = async (sparql) => {
  const health = await (await fetch(`${ex.baseUrl}/health`)).json();
  const r = await fetch(`${ex.baseUrl}/update`, { method: 'POST', headers: { 'content-type': 'application/sparql-update', 'x-op-id': `${X}op/test/2184/${crypto.randomUUID()}`, 'x-epoch': String(health.epoch), [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL }, body: sparql });
  assert.equal(r.status, 200, `a planted update applied (${r.status} ${(await r.text()).slice(0, 300)})`);
};

/** One post receipt + its post node, with a chosen `at` (typed unless `rawAt` is given verbatim). */
const post = (name, seq, at, { rawAt } = {}) => {
  const op = `<${X}op/post/${name}>`, p = `<${ENTITY}${name}>`;
  const atLit = rawAt ?? `"${at}"^^<${XSD}>`;
  return {
    bk: `${op} <${X}outcome> <${X}APPLIED> ; <${X}commitSeq> ${seq} ; <${X}at> ${atLit} ; <${X}actor> <https://scrumboard.local/person/ada> .
         ${p} <${RECBY}> ${op} .`,
    dflt: `${p} <${POSTSEQ}> ${seq} ; <${TEXT}> "text of ${name}" .`,
  };
};
/** One LIVE log-born receipt (feedQuery's population), old: a decision relate, which needs only a target to be a readable row. */
const liveOld = `<${LIVE}decision/old-1> <${X}outcome> <${X}APPLIED> ; <${X}commitSeq> 1 ; <${X}at> "${OLD_AT}"^^<${XSD}> ; <${X}actor> <https://scrumboard.local/person/ada> ; <${X}target> <https://scrumboard.local/decision/d-2184> .`;

before(async () => {
  if (!HAVE_PY) return;
  store = tmpStore('chg2184-');
  ex = await startExecutor({ store, datasetId: 'ds-2184', create: true });
  const P = [post('old-post', 2, OLD_AT), post('new-post', 3, NEW_AT), post('untyped-post', 4, null, { rawAt: '"not an instant"' })];
  await update(`INSERT DATA { GRAPH <${BK}> { ${P.map((x) => x.bk).join('\n')}\n${liveOld} } ${P.map((x) => x.dflt).join('\n')} }`);
});
after(async () => { await killExecutor(ex); if (store) fs.rmSync(store, { recursive: true, force: true }); });

const opsOf = (bindings) => new Set(bindings.map((b) => b.op.value.slice(`${X}op/post/`.length)));

test('#2184 P1 CONTROL — the unbounded post feed returns the fixture\'s OLD op (else a bounded absence proves nothing)', T, async () => {
  const ops = opsOf(await q(postFeedQuery(0)));
  assert.ok(ops.has('old-post') && ops.has('new-post') && ops.has('untyped-post'), `all three planted posts are read unbounded (got ${[...ops]})`);
});

test('#2184 P2 — the post feed bounded by notBefore drops an op older than the floor and keeps one inside it', T, async () => {
  const ops = opsOf(await q(postFeedQuery(0, { notBefore: FLOOR })));
  assert.equal(ops.has('old-post'), false, 'the op from 2026-10-01 is not fetched for a 2026-10-20 window');
  assert.equal(ops.has('new-post'), true, 'the op inside the window is fetched');
});

test('#2184 P3 — an op whose `at` is not an xsd:dateTime is KEPT by the bound: a superset never drops what it cannot date', T, async () => {
  const ops = opsOf(await q(postFeedQuery(0, { notBefore: FLOOR })));
  assert.equal(ops.has('untyped-post'), true);
});

test('#2184 P4 EQUIVALENCE — after the exact window, the bounded post feed serves the SAME rows as the unbounded one', T, async () => {
  const inWindow = (r) => typeof r.at === 'string' && Date.parse(r.at) >= Date.parse(SINCE);
  const through = 1e9;
  const oldRows = postFeedRows(await q(postFeedQuery(0)), through).filter(inWindow);
  const newRows = postFeedRows(await q(postFeedQuery(0, { notBefore: FLOOR })), through).filter(inWindow);
  assert.ok(oldRows.length >= 1, 'PRECONDITION: the window holds at least one row');
  assert.deepEqual(newRows, oldRows);
});

test('#2184 P5 — the receipt feed bounded to an EMPTY window still answers the commit high-water, equal to the unbounded read\'s', T, async () => {
  const unb = feedRowsFromBindings(await q(feedQuery(0)));
  const bnd = feedRowsFromBindings(await q(feedQuery(0, { notBefore: '2030-01-01T00:00:00.000Z' })));
  assert.ok(unb.rows.length >= 1, 'PRECONDITION: the unbounded receipt feed holds the old live receipt');
  assert.equal(bnd.rows.length, 0, 'no receipt is at or after 2030');
  // the marker row is present (an integer, never null); its value is whatever this store's counter says — 0 here, since the plant was raw
  assert.ok(unb.through !== null && Number.isSafeInteger(unb.through), `PRECONDITION: the unbounded read names a high-water (got ${unb.through})`);
  assert.equal(bnd.through, unb.through, 'the bounded read names the SAME high-water: the snapshot check still has its value');
});

test('#2184 P6 — notBefore must be an instant; anything else is refused before any SPARQL is built', () => {
  for (const bad of ['yesterday', '2026-13-45T00:00:00Z', '"} DROP ALL {"', 42]) {
    assert.throws(() => postFeedQuery(0, { notBefore: bad }), /notBefore/, `postFeedQuery refuses ${JSON.stringify(bad)}`);
    assert.throws(() => feedQuery(0, { notBefore: bad }), /notBefore/, `feedQuery refuses ${JSON.stringify(bad)}`);
  }
});
