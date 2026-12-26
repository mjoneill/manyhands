/**
 * #2681 — a `since=` read of /api/changes must not cost more as the store grows.
 *
 * Measured on the live executor 2026-12-26 07:10–07:13Z (453,415 APPLIED receipts): both feed queries matched
 * `?op outcome APPLIED ; commitSeq ?seq ; at ?at` over the WHOLE history and only then filtered `?seq > n` and the time
 * floor, neither of which an index serves. feedQuery took ~780 ms and postFeedQuery ~1,600 ms whatever the window held,
 * so a guest's page read sat at ~2.4 s of a 3 s budget and failed more often every week. Listing the window's commit
 * numbers (`VALUES ?seq { … }`) found the same 200 receipts in 7 ms.
 *
 * The fix (core/logborn-feed.mjs readFeedWindow): read the commit high-water once, find the window's first commit by a
 * binary search over exact `commitSeq` lookups, list the commits in pieces, and check the store's identity did not change
 * while it read. These rows run the REAL query text on a REAL executor (fabricated data only):
 *
 *   W1  EQUIVALENCE — for windows of several sizes, the index read serves exactly the rows the scan served
 *   W2  GAPS — commit numbers that do not exist (one, a run longer than a probe, a run longer than a piece) never lose a row
 *   W3  ORDER — a receipt whose time runs up to an hour ahead of a later commit's is still in the window
 *   W4  COST — the number of queries a short window costs does not depend on how many commits the store holds, and no
 *       query sent is the whole-history scan
 *   W5  CUT — a window wider than one read takes serves its NEWEST commits, says where it starts, and never runs the scan
 *   W6  CURSOR — a forward cursor wider than that is never cut (a cut would skip rows for good): it keeps today's query
 *   W7  IDENTITY — a store whose epoch or incarnation changes during the read is refused, never mixed
 *   W8  BEFORE — a page token bounds the read from above, so a walk back through a cut window reaches every row
 *   W9  SEARCH — a step that finds no commit at all (a run of missing numbers wider than its widest look) moves the answer
 *       DOWN, so the window is read wider, never narrower (a stand-in store: the run sits directly above the answer)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { WRITE_PROTOCOL, WRITE_PROTOCOL_HEADER } from '../core/graph-client.mjs';
import {
  feedQuery, postFeedQuery, feedRowsFromBindings, postFeedRows, windowFloor, readFeedWindow, WINDOW_FLOOR_MARGIN_MS, firstSeqAtOrAfter,
} from '../core/logborn-feed.mjs';

const T = { skip: HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY} (a skip is not a pass)`, timeout: 120000 };
const BK = 'urn:scrum:bookkeeping:executor';
const X = 'urn:ex:', XSD = 'http://www.w3.org/2001/XMLSchema#dateTime';
const ENTITY = 'https://scrumboard.local/entity/';
const RECBY = 'urn:ex:recordedBy', POSTSEQ = 'https://scrumboard.local/ns#postSeq', TEXT = 'https://schema.org/text';
const LIVE = `${X}op/logborn/`;
const ADA = 'https://scrumboard.local/person/ada';

const T0 = Date.parse('2026-10-01T00:00:00.000Z');
const STEP_MS = 10_000;                        // one commit every 10 s
const N = 6000;                                // commits planted
const atOf = (seq) => new Date(T0 + seq * STEP_MS).toISOString();
// commit numbers that do not exist: a single one, a run longer than a probe (32), and a run longer than a piece
const GAPS = new Set([17, ...range(400, 460), ...range(1200, 3300)]);
const LATE_SEQ = 5600;                         // W3: this commit's time is 59 minutes AHEAD of its neighbours'
const LATE_AT = new Date(T0 + (LATE_SEQ + 354) * STEP_MS).toISOString();   // 354 commits × 10 s = 59 min
function range(a, b) { return Array.from({ length: Math.max(0, b - a) }, (_, i) => a + i); }

let ex = null;
let store = null;
const sent = [];
const q = async (sparql) => {
  sent.push(sparql);
  const r = await fetch(`${ex.baseUrl}/query`, { method: 'POST', headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: sparql });
  if (r.status !== 200) throw new Error(`the executor answered ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return (await r.json()).results.bindings;
};
const update = async (sparql) => {
  const health = await (await fetch(`${ex.baseUrl}/health`)).json();
  const r = await fetch(`${ex.baseUrl}/update`, { method: 'POST', headers: { 'content-type': 'application/sparql-update', 'x-op-id': `${X}op/test/2681/${crypto.randomUUID()}`, 'x-epoch': String(health.epoch), [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL }, body: sparql });
  assert.equal(r.status, 200, `a planted update applied (${r.status} ${(await r.text()).slice(0, 300)})`);
};
/** a planted commit: even seqs are posts, odd seqs are live log-born receipts (a decision relate) */
const plant = (seq, at = atOf(seq)) => {
  const atLit = `"${at}"^^<${XSD}>`;
  if (seq % 2 === 0) {
    const op = `<${X}op/post/p${seq}>`, p = `<${ENTITY}p${seq}>`;
    return { bk: `${op} <${X}outcome> <${X}APPLIED> ; <${X}commitSeq> ${seq} ; <${X}at> ${atLit} ; <${X}actor> <${ADA}> . ${p} <${RECBY}> ${op} .`,
      dflt: `${p} <${POSTSEQ}> ${seq} ; <${TEXT}> "synthetic post ${seq}" .` };
  }
  return { bk: `<${LIVE}decision/r${seq}> <${X}outcome> <${X}APPLIED> ; <${X}commitSeq> ${seq} ; <${X}at> ${atLit} ; <${X}actor> <${ADA}> ; <${X}target> <https://scrumboard.local/decision/d${seq}> .`, dflt: '' };
};
const setHighWater = (n) => update(`DELETE { GRAPH <${BK}> { <${X}dataset> <${X}commitSeq> ?s } } INSERT { GRAPH <${BK}> { <${X}dataset> <${X}commitSeq> ${n} } } WHERE { GRAPH <${BK}> { <${X}dataset> <${X}commitSeq> ?s } }`);
const plantRange = async (seqs) => {
  for (let i = 0; i < seqs.length; i += 400) {
    const P = seqs.slice(i, i + 400).map((s) => plant(s, s === LATE_SEQ ? LATE_AT : atOf(s)));
    await update(`INSERT DATA { GRAPH <${BK}> { ${P.map((x) => x.bk).join('\n')} } ${P.map((x) => x.dflt).join('\n')} }`);
  }
};

before(async () => {
  if (!HAVE_PY) return;
  store = tmpStore('chg2681-');
  ex = await startExecutor({ store, datasetId: 'ds-2681', create: true });
  await plantRange(range(1, N + 1).filter((s) => !GAPS.has(s)));
  await setHighWater(N);
});
after(async () => { if (ex) await killExecutor(ex); if (store) fs.rmSync(store, { recursive: true, force: true }); });

/** what /api/changes builds from a read, before its exact window: receipt rows + post rows, and the snapshot it names */
const viaScan = async ({ after = 0, notBefore = null } = {}) => {
  const feed = feedRowsFromBindings(await q(feedQuery(after, { notBefore })));
  const posts = postFeedRows(await q(postFeedQuery(after, { notBefore })), feed.through);
  return { feed, posts };
};
const viaIndex = async (opts) => {
  const r = await readFeedWindow({ feedQ: q, postQ: q, ...opts });
  return { feed: r.feed, posts: postFeedRows(r.postBindings, r.feed.through), cut: r.cut };
};
const inWindow = (since) => (row) => Date.parse(row.at) >= Date.parse(since);
const shape = (x, since) => ({
  through: x.feed.through, epoch: x.feed.epoch, incarnation: x.feed.incarnation,
  rows: x.feed.rows.filter(inWindow(since)), posts: x.posts.filter(inWindow(since)),
});

test('#2681 W1 EQUIVALENCE — for windows of several sizes the index read serves exactly the scan\'s rows', T, async () => {
  for (const back of [5, 60, 1000, 5950]) {                 // commits back from the top
    const since = atOf(N - back);
    const notBefore = windowFloor(since);
    const old = shape(await viaScan({ notBefore }), since);
    const now = shape(await viaIndex({ notBefore }), since);
    assert.ok(old.rows.length + old.posts.length > 0, `PRECONDITION: the ${back}-commit window holds rows`);
    assert.deepEqual(now, old, `window of ${back} commits`);
  }
});

test('#2681 W2 GAPS — a search that lands in missing commit numbers loses no row', T, async () => {
  // windows whose floor falls inside each gap: the search's probes there find nothing at their own number. 1150 sits just
  // below the run longer than the widest probe, so a step inside that run finds nothing at all and must move the answer DOWN
  for (const s of [17, 430, 2000, 1150]) {
    const since = new Date(Date.parse(atOf(s)) + WINDOW_FLOOR_MARGIN_MS).toISOString();   // floor = atOf(s): inside the gap
    const notBefore = windowFloor(since);
    assert.equal(notBefore, atOf(s), 'PRECONDITION: the floor sits exactly at that commit\'s time');
    const old = shape(await viaScan({ notBefore }), since);
    const now = shape(await viaIndex({ notBefore }), since);
    assert.deepEqual(now, old, `floor inside the gap at ${s}`);
  }
});

test('#2681 W3 ORDER — a receipt timed 59 minutes ahead of the commits after it is still in its window', T, async () => {
  const since = new Date(Date.parse(LATE_AT) - 1000).toISOString();   // the window starts just before the late receipt
  const now = shape(await viaIndex({ notBefore: windowFloor(since) }), since);
  const ids = now.posts.map((r) => r.id);
  assert.ok(ids.includes(`p${LATE_SEQ}`), `post p${LATE_SEQ} (at ${LATE_AT}) is in a window from ${since}; got ${ids.slice(0, 8)}`);
  const old = shape(await viaScan({ notBefore: windowFloor(since) }), since);
  assert.deepEqual(now, old);
});

test('#2681 W4 COST — a short window costs the same queries on a store 4× larger, and never the scan', T, async () => {
  const since = atOf(N - 30);
  sent.length = 0;
  await readFeedWindow({ feedQ: q, postQ: q, notBefore: windowFloor(since) });
  const small = sent.length;
  const scanTexts = [feedQuery(0, { notBefore: windowFloor(since) }), postFeedQuery(0, { notBefore: windowFloor(since) })];
  assert.ok(!sent.some((s) => scanTexts.includes(s)), 'the whole-history scan was sent');
  assert.ok(!sent.some((s) => /\?seq\s*>/.test(s)), 'a query filters ?seq by range (no index serves that)');
  // a store 4× larger: the same N commits on top (same times), 3N older commits under them
  const store2 = tmpStore('chg2681-big-');
  const ex2 = await startExecutor({ store: store2, datasetId: 'ds-2681-big', create: true });
  const ex1 = ex; ex = ex2;
  try {
    const shift = 3 * N;
    for (let i = 0; i < 4 * N; i += 400) {
      const seqs = range(1 + i, Math.min(1 + i + 400, 1 + 4 * N));
      const P = seqs.map((s) => plant(s, atOf(s - shift)));
      await update(`INSERT DATA { GRAPH <${BK}> { ${P.map((x) => x.bk).join('\n')} } ${P.map((x) => x.dflt).join('\n')} }`);
    }
    await setHighWater(4 * N);
    sent.length = 0;
    await readFeedWindow({ feedQ: q, postQ: q, notBefore: windowFloor(since) });
    const large = sent.length;
    assert.ok(large <= small + 2, `queries for a 30-commit window: ${small} on ${N} commits, ${large} on ${4 * N} (a binary search adds ~2 for 4×)`);
  } finally {
    ex = ex1;
    await killExecutor(ex2);
    fs.rmSync(store2, { recursive: true, force: true });
  }
});

test('#2681 W5 CUT — a window wider than one read serves its newest commits, says where it starts, and never scans', T, async () => {
  const since = atOf(10);
  const notBefore = windowFloor(since);
  sent.length = 0;
  const now = await viaIndex({ notBefore, maxCommits: 500 });
  assert.ok(now.cut, 'the read says it was cut');
  assert.equal(now.cut.fromCommit, N - 500 + 1, 'it starts 500 commits below the top');
  assert.ok(!sent.some((s) => /\?seq\s*>/.test(s)), 'the scan was not used for a wide since= window');
  const old = shape(await viaScan({ notBefore }), since);
  const keep = (r) => r.graph.commitSeq >= now.cut.fromCommit;
  assert.deepEqual(shape(now, since), { ...old, rows: old.rows.filter(keep), posts: old.posts.filter(keep) }, 'exactly the scan\'s rows from that commit up');
});

test('#2681 W6 CURSOR — a forward cursor wider than one read is never cut: it keeps the scan, every row served', T, async () => {
  const now = await viaIndex({ after: 100, maxCommits: 500 });
  assert.equal(now.cut, null, 'a cursor read is not cut');
  const old = await viaScan({ after: 100 });
  assert.deepEqual({ rows: now.feed.rows, posts: now.posts, through: now.feed.through }, { rows: old.feed.rows, posts: old.posts, through: old.feed.through });
  const narrow = await viaIndex({ after: N - 50, maxCommits: 500 });
  const oldNarrow = await viaScan({ after: N - 50 });
  assert.deepEqual({ rows: narrow.feed.rows, posts: narrow.posts }, { rows: oldNarrow.feed.rows, posts: oldNarrow.posts }, 'a cursor read inside the limit is read by index, same rows');
  // 2,001 commits: the last piece holds the top commit alone
  const edge = await viaIndex({ after: N - 2001, maxCommits: 5000 });
  const oldEdge = await viaScan({ after: N - 2001 });
  assert.ok(edge.posts.some((r) => r.graph.commitSeq === N), 'PRECONDITION: the top commit is a post' );
  assert.deepEqual({ rows: edge.feed.rows, posts: edge.posts }, { rows: oldEdge.feed.rows, posts: oldEdge.posts }, 'a window one commit past a whole number of pieces');
});

test('#2681 W7 IDENTITY — the store\'s epoch changing during the read is refused, never mixed', T, async () => {
  let markers = 0;
  const flaky = async (sparql) => {
    const b = await q(sparql);
    if (b.length && b[0].hw && b[0].ep && ++markers === 2) return b.map((x) => ({ ...x, ep: { ...x.ep, value: String(Number(x.ep.value) + 1) } }));
    return b;
  };
  await assert.rejects(readFeedWindow({ feedQ: flaky, postQ: flaky, notBefore: windowFloor(atOf(N - 20)) }), (e) => e.code === 'GRAPH_EXECUTOR_UNAVAILABLE');
  assert.equal(markers, 2, 'PRECONDITION: the marker was read twice (before and after the pieces)');
});

test('#2681 W8 BEFORE — a page token bounds the read from above: the walk back reaches rows below the first cut', T, async () => {
  const since = atOf(10);
  const notBefore = windowFloor(since);
  const top = await viaIndex({ notBefore, maxCommits: 500 });
  const next = await viaIndex({ notBefore, maxCommits: 500, upTo: top.cut.fromCommit - 1 });
  assert.ok(next.cut, 'the next page is cut too');
  assert.equal(next.cut.fromCommit, top.cut.fromCommit - 500, 'it reads the 500 commits below the first page');
  const seqs = next.posts.map((r) => r.graph.commitSeq);
  assert.ok(seqs.length > 0 && Math.max(...seqs) < top.cut.fromCommit && Math.min(...seqs) >= next.cut.fromCommit, `rows from the band below (${Math.min(...seqs)}..${Math.max(...seqs)})`);
  assert.equal(next.feed.through, top.feed.through, 'the page still names the store\'s high-water, not its own bound');
});

test('#2681 W9 SEARCH — a step that finds nothing at all moves the answer down, never past a commit in the window', async () => {
  // commits 1..100 timed at their own number (seconds), then nothing until 5001
  const at = (k) => new Date(k * 1000).toISOString();
  const exists = (k) => k <= 100 || k === 5001;
  const fake = async (sparql) => {
    const m = /VALUES \?seq \{ ([0-9 ]+) \}/.exec(sparql);
    const first = m[1].trim().split(' ').map(Number).find(exists);
    return first == null ? [] : [{ seq: { value: String(first) }, at: { value: at(first) } }];
  };
  const k = await firstSeqAtOrAfter(fake, at(50), 1, 5001);
  assert.ok(k <= 50, `the first commit at or after second 50 is 50; the search answered ${k}`);
});
