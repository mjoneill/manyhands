/**
 * #1561 — the change-feed rows for the log-born unit's writes, read from the
 * graph EXECUTOR (the unit no longer appends them to the event log).
 *
 * A receipt is NOT automatically a change (reviewer a reviewer). A row is emitted only
 * for a receipt that is
 *   • APPLIED            — a PRECONDITION_FAILED receipt changed no domain triple;
 *   • a LIVE unit write  — opId under `urn:ex:op/logborn/` (core/logborn-unit.mjs
 *                          opIri). The migration's receipts (`urn:ex:op/migrate-1561/`)
 *                          import history whose events are still in the event log,
 *                          so counting them would serve every migrated record twice.
 * A refused write never reaches the executor (no receipt), and a replayed opId writes
 * nothing (the compiler's duplicate guard), so one op is at most one row.
 *
 * The receipt itself carries outcome, digest, actor, at, commitSeq and (for writes
 * that name an existing node) target. It does NOT carry the kind or the new entity,
 * so those are read from the DOMAIN nodes the op wrote (`urn:ex:recordedBy <op>`):
 *
 *   memory   create  versions recordedBy op → ofMemory   (no target)
 *            revise  target = the memory                  (versions optional)
 *   decision create  the decision recordedBy op           (no target)
 *            relate  target = the decision                (no node recorded)
 *   seat     declare the declaration recordedBy op → declaredSeat; target = the one it ended
 *            clear   no node recorded; target = the declaration ended → declaredSeat
 *
 * Each row has EXACTLY the event-log row's fields (core/changes-log-query.mjs toRow),
 * with the flag-OFF values for kind / op / id, plus one `graph` object saying where it
 * came from: { opId, commitSeq, version }. `seq` is null: a receipt has no log seq,
 * and inventing one would be a second, colliding sequence.
 */
import { LOGBORN_TERMS as TM } from './graph-compiler.mjs';
import { NS, BK } from './graph-vocab.mjs';
import { PERSON_BASE } from './logborn-unit.mjs';
import { incarnationTag, INCARNATION_TAG } from './changes-log-query.mjs';   // #1577

export const LIVE_OP_PREFIX = `${NS}op/logborn/`;

/**
 * #2184 — a LOOSE time floor for a `since=` read. Without it a windowed read fetched every receipt ever committed (live:
 * 23,270 post rows, 33 MB, ~3 s, for a window of 23) and kept the window in JS. The floor only has to return a SUPERSET of
 * the in-window ops: the caller still applies the exact window at full precision. So an `at` that is not an xsd:dateTime
 * is KEPT (DATATYPE is not dateTime), and a comparison that errors is KEPT (COALESCE ... true): neither is guessed away.
 * The marker row (the commit high-water) is a separate UNION branch and never sees this filter.
 */
const XSD_DATETIME = 'http://www.w3.org/2001/XMLSchema#dateTime';
export const WINDOW_FLOOR_MARGIN_MS = 60 * 60 * 1000;
function atFloorFilter(notBefore, fn) {
  if (notBefore == null) return '';
  if (typeof notBefore !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(notBefore) || !Number.isFinite(Date.parse(notBefore))) {
    throw new Error(`${fn}: notBefore must be an ISO instant (got ${JSON.stringify(notBefore)})`);
  }
  const iso = new Date(Date.parse(notBefore)).toISOString();   // re-serialized: only digits reach the SPARQL text
  return `\n    FILTER(COALESCE(DATATYPE(?at) != <${XSD_DATETIME}> || ?at >= "${iso}"^^<${XSD_DATETIME}>, true))`;
}

/**
 * The floor a `since=<ISO>` read passes as notBefore: `since` minus WINDOW_FLOOR_MARGIN_MS, or null when `since` is not an
 * instant (the caller's own validation answers that). The margin is not slack for clocks: in handleChangesFromGraph a post's
 * feed row and its native twin are FOLDED before the window is applied, so a floor exactly at `since` could drop the feed
 * row while the twin stays, and serve a content-free native row the unbounded path never served. Both rows of one op share
 * one commit, so an hour is far past any gap between their times.
 */
export function windowFloor(since) {
  if (typeof since !== 'string') return null;
  const t = Date.parse(since);
  return Number.isFinite(t) ? new Date(t - WINDOW_FLOOR_MARGIN_MS).toISOString() : null;
}
const I = (x) => `<${x}>`;
const RX = (local) => `<${NS}${local}>`;

/**
 * ONE query, so one snapshot: every APPLIED live receipt past `afterCommitSeq`, the
 * domain facts its op recorded, the target's seat / owner, and the store's commit
 * high-water (the marker row) — the receipts returned are exactly those ≤ that mark.
 */
export function feedQuery(afterCommitSeq = 0, { notBefore = null } = {}) {
  const n = Number(afterCommitSeq);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`feedQuery: afterCommitSeq must be a non-negative integer (got ${afterCommitSeq})`);
  const floor = atFloorFilter(notBefore, 'feedQuery');
  return `SELECT ${FEED_VARS} WHERE {
  { ${MARKER_PATTERN} }
  UNION
  { ${receiptsBranch('', ` && ?seq > ${n}`, floor)} }
}`;
}

const FEED_VARS = '?hw ?ep ?eb ?inc ?incf ?op ?seq ?at ?actor ?target ?tseat ?towner ?rec ?rp ?ro';
const MARKER_PATTERN = `GRAPH ${BK} { ${RX('dataset')} ${RX('commitSeq')} ?hw ; ${RX('epoch')} ?ep . OPTIONAL { ${RX('dataset')} ${RX('epochBase')} ?eb }
      OPTIONAL { ${RX('dataset')} ${RX('incarnation')} ?inc } OPTIONAL { ${RX('dataset')} ${RX('incarnationFrom')} ?incf } }`;
/** The receipt half of feedQuery. `head` comes before the pattern (a VALUES list of commits), `seqTest` joins the op filter. */
function receiptsBranch(head, seqTest, floor) {
  const keep = [TM.type, TM.ofMemory, TM.version, TM.author, TM.decidedBy, TM.declaredSeat].map(I).join(', ');
  return `${head}GRAPH ${BK} { ?op ${RX('outcome')} ${RX('APPLIED')} ; ${RX('commitSeq')} ?seq ; ${RX('at')} ?at ; ${RX('actor')} ?actor }
    FILTER(STRSTARTS(STR(?op), ${JSON.stringify(LIVE_OP_PREFIX)})${seqTest})${floor}
    OPTIONAL { GRAPH ${BK} { ?op ${RX('target')} ?target }
      OPTIONAL { ?target ${I(TM.declaredSeat)} ?tseat }
      OPTIONAL { ?target ${I(TM.owner)} ?towner } }
    OPTIONAL { GRAPH ${BK} { ?rec ${I(TM.recordedBy)} ?op } ?rec ?rp ?ro . FILTER(?rp IN (${keep})) }`;
}

const local = (iri) => String(iri).replace(/^.*[#/:]/, '');
const seatOf = (iri) => (String(iri).startsWith(PERSON_BASE) ? decodeURIComponent(String(iri).slice(PERSON_BASE.length)) : local(iri));
const actorSeat = (iri) => (String(iri).startsWith(`${NS}seat/`) ? String(iri).slice(`${NS}seat/`.length) : null);
/** The executor's xsd:dateTime (µs) → the log's ISO form (ms), so `since` and the merge compare like with like. */
export const isoAt = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : String(v); };

/**
 * Executor bindings (raw SPARQL JSON terms) → { rows, through }.
 * `through` is the commit high-water of the snapshot (the forward cursor's graph half).
 * An op whose kind cannot be read from the store is an ERROR, never a dropped row:
 * a feed that silently loses a write is the defect this module exists to fix.
 */
export function feedRowsFromBindings(bindings) {
  let through = null, epoch = null, epochBase = null, incarnation = null, incarnationFrom = null, markers = 0;
  const ops = new Map();
  for (const b of bindings) {
    if (b.hw) {
      markers++;
      through = Number(b.hw.value); epoch = Number(b.ep.value); epochBase = b.eb ? Number(b.eb.value) : null;
      incarnation = b.inc ? incarnationTag(b.inc.value) : null;            // #1577
      incarnationFrom = b.incf ? incarnationTag(b.incf.value) : null;
      continue;
    }
    const op = b.op.value;
    const o = ops.get(op) || { op, seq: Number(b.seq.value), at: b.at.value, actor: b.actor.value, target: null, tseat: null, towner: null, recs: new Map() };
    ops.set(op, o);
    if (b.target) o.target = b.target.value;
    if (b.tseat) o.tseat = b.tseat.value;
    if (b.towner) o.towner = b.towner.value;
    if (b.rec) {
      const r = o.recs.get(b.rec.value) || { iri: b.rec.value, types: new Set(), props: {} };
      o.recs.set(b.rec.value, r);
      if (b.rp.value === TM.type) r.types.add(b.ro.value);
      else (r.props[b.rp.value] ??= []).push(b.ro.value);
    }
  }
  if (through == null) throw Object.assign(new Error('graph feed: the store has no commit marker'), { code: 'GRAPH_EXECUTOR_UNAVAILABLE' });
  // #1575 — a cursor is only as good as the epoch it names: an unreadable or contradictory
  // epoch must not be guessed (a guessed epoch is the silent skip this card closes).
  if (markers !== 1 || !Number.isSafeInteger(epoch) || epoch < 1) {
    throw Object.assign(new Error(`graph feed: the commit marker is not one readable epoch (${markers} marker rows, epoch ${epoch})`), { code: 'GRAPH_EXECUTOR_UNAVAILABLE' });
  }
  // #1577 — nor an unreadable incarnation: two promoted restores share an epoch, and only the
  // incarnation tells them apart. (Two values multiply the marker rows: caught above.) The
  // executor mints one at every start that finds none, so its absence is a fault, not a legacy.
  if (!INCARNATION_TAG.test(incarnation ?? '') || (incarnationFrom != null && !INCARNATION_TAG.test(incarnationFrom))) {
    throw Object.assign(new Error(`graph feed: the commit marker has no readable incarnation (${incarnation})`), { code: 'GRAPH_EXECUTOR_UNAVAILABLE' });
  }
  const rows = [];
  for (const o of [...ops.values()].sort((a, b) => a.seq - b.seq)) rows.push(rowOf(o));
  return { rows, through, epoch, epochBase, incarnation, incarnationFrom };
}

function rowOf(o) {
  const tag = o.op.slice(LIVE_OP_PREFIX.length).split('/')[0];
  const recs = [...o.recs.values()];
  const ofType = (t) => recs.filter((r) => r.types.has(t));
  const one = (r, p) => r?.props[p]?.[0] ?? null;
  const fail = (why) => { throw Object.assign(new Error(`graph feed: op ${o.op} (commitSeq ${o.seq}): ${why}`), { code: 'GRAPH_FEED_UNREADABLE' }); };
  let kind, op, id, by, version = null;
  if (tag === 'memory') {
    kind = 'memory';
    const vers = ofType(TM.MemoryVersion).sort((a, b) => Number(one(a, TM.version)) - Number(one(b, TM.version)));
    const newest = vers.at(-1) ?? null;
    if (o.target) { op = 'update'; id = o.target; } else { op = 'create'; id = one(newest, TM.ofMemory) ?? fail('a create with no version node'); }
    version = newest ? Number(one(newest, TM.version)) : null;
    // `by` is the seat that MADE the change: the receipt's actor. Under enforced auth
    // the server fills `by` with that seat (#1343), so flag OFF credits it too; the
    // owner is a different fact (reviewers 14:48Z: a retag by bob of ada's memory
    // credited ada, and fanout-decide #717 would have hidden bob's write). Only a
    // non-seat actor (the trial bypass) falls back to the version's author / owner.
    by = actorSeat(o.actor)
      ?? (newest && one(newest, TM.author) ? local(one(newest, TM.author)) : (o.towner ? local(o.towner) : null));
  } else if (tag === 'decision') {
    kind = 'decision';
    if (o.target) {
      op = 'update'; id = o.target;
      // flag-OFF `by` is the body's `by`, which the relate intention does not carry:
      // the authenticated seat that made the write is the closest recorded fact.
      by = actorSeat(o.actor);
    } else {
      const d = ofType(TM.Decision)[0] ?? fail('a create with no decision node');
      op = 'create'; id = d.iri; by = one(d, TM.decidedBy) ? local(one(d, TM.decidedBy)) : null;
    }
  } else if (tag === 'seat') {
    kind = 'seat-state';
    const decl = ofType(TM.SeatDeclaration)[0] ?? null;
    if (decl) { op = o.target ? 'update' : 'create'; id = seatOf(one(decl, TM.declaredSeat) ?? fail('a declaration with no seat')); }
    else { op = 'delete'; id = seatOf(o.tseat ?? fail('a clear whose ended declaration names no seat')); }
    by = id;   // flag-OFF: seatStateEvent's actor is the declaring seat
  } else {
    fail(`unknown op family ${JSON.stringify(tag)}`);
  }
  return {
    kind, op, seq: null, id, shortId: null, title: null, column: null, by, at: isoAt(o.at),
    graph: { opId: o.op, commitSeq: o.seq, version },
  };
}

// ── #1574 C1–C6 — POSTS IN THE CHANGES FEED (the graph conversations unit ON) ──────────────────────────────────────────
// With the unit on a post lives in the graph, so the changes feed reads its receipts here: ordinary writes (`op/post/`),
// publisher announcements (`op/announce/`) and redactions (`op/redact/`). Not `op/backfill/`: an import is history, not a
// change. Each row's projection is the post node AS IT IS NOW, so a post redacted since its write replays as a content-free
// tombstone, never its text. The rows are cut to the commit high-water of the feed's own snapshot (`through`), so the one
// graph position of the cursor covers them exactly.
export const POST_OP_PREFIXES = Object.freeze([`${NS}op/post/`, `${NS}op/announce/`, `${NS}op/redact/`]);
const S_TEXT = 'https://schema.org/text', S_AUTHOR = 'https://schema.org/author', RDF_T = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const T_REDACTED = 'https://scrumboard.local/ns#RedactedPost', T_POSTSEQ = 'https://scrumboard.local/ns#postSeq';
const T_RECBY = 'urn:ex:recordedBy', T_REDBY = 'https://scrumboard.local/ns#redactedBy';
const ENTITY_IRI = 'https://scrumboard.local/entity/', PERSON_IRI = 'https://scrumboard.local/person/';

export function postFeedQuery(afterCommitSeq = 0, { notBefore = null } = {}) {
  const n = Number(afterCommitSeq);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`postFeedQuery: afterCommitSeq must be a non-negative integer (got ${afterCommitSeq})`);
  const floor = atFloorFilter(notBefore, 'postFeedQuery');
  return postFeedText('', ` && ?seq > ${n}`, floor);
}

function postFeedText(head, seqTest, floor) {
  const pre = POST_OP_PREFIXES.map((p) => `STRSTARTS(STR(?op), ${JSON.stringify(p)})`).join(' || ');
  return `SELECT ?op ?seq ?at ?actor ?p ?t ?text ?author WHERE {
  ${head}GRAPH ${BK} { ?op ${RX('outcome')} ${RX('APPLIED')} ; ${RX('commitSeq')} ?seq ; ${RX('at')} ?at ; ${RX('actor')} ?actor }
  FILTER((${pre})${seqTest})${floor}
  { GRAPH ${BK} { ?p <${T_RECBY}> ?op } } UNION { ?p <${T_REDBY}> ?op }
  ?p <${T_POSTSEQ}> ?ps .
  OPTIONAL { ?p <${RDF_T}> ?t } OPTIONAL { ?p <${S_TEXT}> ?text } OPTIONAL { ?p <${S_AUTHOR}> ?author }
}`;
}

/** Bindings → changes rows (the log's conversation row shape), cut to `through`. */
export function postFeedRows(bindings, through) {
  const ops = new Map();
  for (const b of bindings || []) {
    const op = b.op.value, seq = Number(b.seq.value);
    if (!Number.isSafeInteger(seq) || (Number.isSafeInteger(through) && seq > through)) continue;
    const o = ops.get(op) || { op, seq, at: b.at.value, actor: b.actor?.value ?? null, p: b.p.value, types: new Set(), text: null, author: null };
    if (b.t) o.types.add(b.t.value);
    if (b.text) o.text = b.text.value;
    if (b.author) o.author = b.author.value;
    ops.set(op, o);
  }
  return [...ops.values()].sort((a, b) => a.seq - b.seq).map((o) => {
    const redactOp = o.op.startsWith(`${NS}op/redact/`);
    const gone = redactOp || o.types.has(T_REDACTED);
    const id = o.p.startsWith(ENTITY_IRI) ? o.p.slice(ENTITY_IRI.length) : local(o.p);
    const by = !gone && o.author ? (o.author.startsWith(PERSON_IRI) ? o.author.slice(PERSON_IRI.length) : local(o.author)) : actorSeat(o.actor);
    return {
      kind: 'conversation', op: redactOp ? 'redact' : 'post', seq: null, id, shortId: null,
      title: gone ? null : (typeof o.text === 'string' ? o.text.slice(0, 120) : null),
      column: null, by, at: isoAt(o.at),
      ...(gone ? { redacted: true } : {}),
      graph: { opId: o.op, commitSeq: o.seq, version: null },
    };
  });
}

/** Every post the graph holds as a tombstone: a log row naming one is served without its text. */
export const REDACTED_IDS_QUERY = `SELECT ?p WHERE { ?p <${RDF_T}> <${T_REDACTED}> }`;
export const redactedIdsFrom = (bindings) => new Set((bindings || []).map((b) => String(b.p.value)).filter((v) => v.startsWith(ENTITY_IRI)).map((v) => v.slice(ENTITY_IRI.length)));

// ── #2681 — READ A WINDOW BY INDEX ─────────────────────────────────────────────────────────────────────────────────────────
// feedQuery and postFeedQuery match every APPLIED receipt the store has ever recorded and only then filter `?seq > n` and the
// time floor: no index serves either filter, so the cost grows with the whole history (live 12-26: 453,415 receipts, ~780 ms
// and ~1,600 ms for a window of a few minutes). An exact `commitSeq` lookup IS indexed. So a window is read as:
//   1. the commit high-water and the store's identity, once (MARKER_QUERY);
//   2. the window's first commit, by a binary search over exact lookups (firstSeqAtOrAfter);
//   3. the commits from there to the high-water, listed in pieces (`VALUES ?seq { … }`), with the same op filter and time
//      floor as the scan, so a piece returns exactly the scan's bindings for its commits;
//   4. the identity again: a store that changed epoch or incarnation while it was read is refused, never mixed.
// The search trusts `at` to rise with the commit number to within WINDOW_FLOOR_MARGIN_MS, the margin the time floor already
// leaves below `since`: a receipt timed less than that ahead of a LATER commit is still found (tests W3).

export const SEQ_PIECE = 2000;                   // commits per query: the executor refuses a query past 20,000 tokens (#2527)
export const WINDOW_MAX_COMMITS = 36000;         // ~3 days of the live board, ~0.8 s; a wider window is cut to its newest part
const PROBE_WIDTHS = [32, 256, 2048];            // how far a search step looks for an existing commit before giving up on it

export const MARKER_QUERY = `SELECT ?hw ?ep ?eb ?inc ?incf WHERE { ${MARKER_PATTERN} }`;
const seqList = (from, to) => `VALUES ?seq { ${Array.from({ length: to - from + 1 }, (_, i) => from + i).join(' ')} }\n    `;
const checkSpan = (from, to, fn) => {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from || to - from + 1 > SEQ_PIECE) {
    throw new Error(`${fn}: commits must be 1 ≤ from ≤ to, at most ${SEQ_PIECE} of them (got ${from}..${to})`);
  }
};
/** feedQuery's receipt half for commits from..to (no marker row). */
export function feedPieceQuery(from, to, { notBefore = null } = {}) {
  checkSpan(from, to, 'feedPieceQuery');
  return `SELECT ${FEED_VARS} WHERE {
  { ${receiptsBranch(seqList(from, to), '', atFloorFilter(notBefore, 'feedPieceQuery'))} }
}`;
}
/** postFeedQuery for commits from..to. */
export function postFeedPieceQuery(from, to, { notBefore = null } = {}) {
  checkSpan(from, to, 'postFeedPieceQuery');
  return postFeedText(seqList(from, to), '', atFloorFilter(notBefore, 'postFeedPieceQuery'));
}

const unreadable = (why) => Object.assign(new Error(`graph feed: ${why}`), { code: 'GRAPH_EXECUTOR_UNAVAILABLE' });
function markerOfBindings(bindings) {
  const m = (bindings || []).filter((b) => b.hw);
  if (m.length !== 1) throw unreadable(`the commit marker is not one row (${m.length} rows)`);
  return m[0];
}
const identity = (b) => JSON.stringify([b.ep?.value ?? null, b.eb?.value ?? null, b.inc?.value ?? null, b.incf?.value ?? null]);

/**
 * The smallest commit k in [lo, hi + 1] such that no commit below k is timed at or after `notBefore` (within the margin
 * above). Each step reads the first existing commit at or after its midpoint; a step that finds none, or a time it cannot
 * read, moves the answer DOWN — the window is then read wider than it needs, never narrower.
 */
export async function firstSeqAtOrAfter(query, notBefore, lo, hi) {
  const t = Date.parse(notBefore);
  if (!Number.isFinite(t)) throw new Error(`firstSeqAtOrAfter: notBefore must be an ISO instant (got ${JSON.stringify(notBefore)})`);
  const atFrom = async (k) => {
    for (const w of PROBE_WIDTHS) {
      const to = Math.min(k + w - 1, hi);
      const b = await query(`SELECT ?seq ?at WHERE { ${seqList(k, to)}GRAPH ${BK} { ?op ${RX('commitSeq')} ?seq ; ${RX('at')} ?at } } ORDER BY ?seq LIMIT 1`);
      if (b.length) return Date.parse(b[0].at.value);
      if (to === hi) break;
    }
    return NaN;
  };
  let L = lo, H = hi + 1;
  while (L < H) {
    const mid = Math.floor((L + H) / 2);
    const at = await atFrom(mid);
    if (Number.isFinite(at) && at < t) L = mid + 1; else H = mid;
  }
  return L;
}

/**
 * One window of the feed, read by index. Returns what feedQuery + postFeedQuery returned, in the same shapes:
 *   feed          feedRowsFromBindings(...) — rows, through (the high-water read FIRST), epoch, incarnation
 *   postBindings  postFeedQuery's bindings (for postFeedRows), or null when no postQ is given
 *   cut           null, or { fromCommit } when the window was wider than maxCommits and only its newest part was read
 *   method        'index' | 'scan'
 * `after` is a forward cursor's graph position (rows strictly after it); `notBefore` a since= read's time floor; `upTo` a
 * page token's upper bound (rows at or below it). A since= window wider than maxCommits is cut to its newest commits; a
 * cursor read is never cut, because the commits it skipped would never be served: wider than maxCommits it keeps the scan.
 */
export async function readFeedWindow({ feedQ, postQ = null, after = 0, notBefore = null, upTo = null, maxCommits = WINDOW_MAX_COMMITS }) {
  const n = Number(after);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`readFeedWindow: after must be a non-negative integer (got ${after})`);
  const marker = markerOfBindings(await feedQ(MARKER_QUERY));
  const hw = Number(marker.hw.value);
  if (!Number.isSafeInteger(hw) || hw < 0) throw unreadable(`the commit high-water is not an integer (${marker.hw.value})`);
  const hi = upTo == null ? hw : Math.min(hw, Math.max(0, Math.floor(Number(upTo))));
  let lo = n + 1;
  if (notBefore != null && hi >= lo) lo = await firstSeqAtOrAfter(feedQ, notBefore, lo, hi);
  let cut = null;
  if (hi - lo + 1 > maxCommits) {
    if (notBefore == null) {   // a cursor: never cut
      const feed = feedRowsFromBindings(await feedQ(feedQuery(n)));
      const postBindings = postQ ? await postQ(postFeedQuery(n)) : null;
      return { feed, postBindings, cut: null, method: 'scan' };
    }
    lo = hi - maxCommits + 1;
    cut = { fromCommit: lo };
  }
  const feedB = [marker];
  const postB = postQ ? [] : null;
  for (let a = lo; a <= hi; a += SEQ_PIECE) {
    const b = Math.min(a + SEQ_PIECE - 1, hi);
    feedB.push(...await feedQ(feedPieceQuery(a, b, { notBefore })));
    if (postQ) postB.push(...await postQ(postFeedPieceQuery(a, b, { notBefore })));
  }
  const again = markerOfBindings(await feedQ(MARKER_QUERY));
  if (identity(again) !== identity(marker)) throw unreadable('the store changed epoch or incarnation while this window was read; ask again');
  return { feed: feedRowsFromBindings(feedB), postBindings: postB, cut, method: 'index' };
}
