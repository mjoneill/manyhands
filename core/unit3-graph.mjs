/**
 * #1582 unit 3 — deliveries and model calls with the graph as the store of record.
 *
 * Pure helpers only: identities, opIds, the SPARQL reads, and rebuilding a DOCUMENT-SHAPED entity from graph rows,
 * so the server's existing wire builders (deliveryToWire, modelCallToWire) and transition rules run unchanged on
 * either store. The writes go through core/graph-compiler.mjs's record kinds (delivery.create, delivery.step,
 * modelcall.create); nothing here builds update text.
 *
 * Identities (agreed on #1582 C1/C4):
 *   - a delivery is ONE per (deliveredTo, ofConversation): its id is a v5 uuid of that pair, so a retried create, or two
 *     producers offering the same post to the same seat, are the same node;
 *   - a model call is ONE per (agent, requestId): its id is a v5 uuid of that pair;
 *   - every opId is an IRI under `urn:ex:op/` built only from derived uuids and the validated requestId, so no raw caller
 *     text can make it a non-IRI (#1622).
 */
import { createHash } from 'node:crypto';
import { LOGBORN_TERMS as TM } from './graph-compiler.mjs';
import { BK } from './graph-vocab.mjs';

// Chosen once, NEVER changed: a different namespace derives a different id for the same pair.
export const DELIVERY_NAMESPACE = 'd301e56c-6e8a-45e0-a348-a63ab5295c8e';
export const MODEL_CALL_NAMESPACE = '1ba81e20-0201-4d31-8795-b18c07925476';

export const DELIVERY_PREFIX = 'https://scrumboard.local/delivery/';
export const MODEL_CALL_PREFIX = 'https://scrumboard.local/model-call/';
export const ENTITY_PREFIX = 'https://scrumboard.local/entity/';
const RS = 'https://scrumboard.local/ns#';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

/** An RFC 4122 version-5 uuid of `name` under `namespace` (same construction as announcePostId). */
export function uuidV5(namespace, name) {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const h = createHash('sha1').update(ns).update(Buffer.from(name, 'utf8')).digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** The requestId rule shared with POST /api/conversations: 8–64 of [A-Za-z0-9-]. */
export const REQUEST_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
/** A seat key / agent as it may appear in a derived identity (the server's ASSIGNEE_KEY_RE shape). */
export const SEAT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** A conversation (post) id as REST accepts it today: safe to put inside an IRI. */
export const POST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export const deliveryIdOf = (to, conversation) => uuidV5(DELIVERY_NAMESPACE, `${to}\u0000${conversation}`);
export const deliveryIriOf = (to, conversation) => `${DELIVERY_PREFIX}${deliveryIdOf(to, conversation)}`;
const DELIVERY_IRI_RE = /^https:\/\/scrumboard\.local\/delivery\/[A-Za-z0-9-]{1,64}$/;
/** The uuid of a delivery IRI REST may put inside `<…>`, or null for anything else (an unknown id is a 404, never SPARQL). */
export const deliverySuffix = (iri) => (typeof iri === 'string' && DELIVERY_IRI_RE.test(iri) ? iri.slice(DELIVERY_PREFIX.length) : null);
export const deliveryCreateOp = (iri) => `urn:ex:op/delivery/${deliverySuffix(iri)}/create`;
export const deliveryStepOp = (iri, requestId) => `urn:ex:op/delivery/${deliverySuffix(iri)}/req/${requestId}`;

// ── #1902 — what a seat's own credential retrieved ─────────────────────────────────────────────────────────────────────
/** The opId of a row's read mark: derived from the row alone, so a second mark is the same intention (once per row). */
export const deliveryRetrievedOp = (iri) => `urn:ex:op/delivery/${deliverySuffix(iri)}/retrieved`;
/** `delivery.retrieved`: the seat whose row it is, as its credential's actor, retrieved the row's post at `at`. */
export const retrievedIntention = ({ delivery, seat, actor, at }) => ({ kind: 'delivery.retrieved', opId: deliveryRetrievedOp(delivery), actor, target: delivery, seat, at });
export const LATEST_FETCHED_PREFIX = 'https://scrumboard.local/latest-fetched/';
export const latestFetchedIri = (seat) => `${LATEST_FETCHED_PREFIX}${seat}`;
/** `seat.latestFetched`: one write per move. The opId names the seat and the sequence, so a retry of the same move is one op. */
export const latestFetchedIntention = ({ seat, actor, post, seq, postAt = null, at }) => ({
  kind: 'seat.latestFetched', opId: `urn:ex:op/latest-fetched/${seat}/${seq}`, actor, node: latestFetchedIri(seat), seat, post, seq, postAt, at,
});
export const stepIri = (iri, index) => `${iri}/step/${index}`;
/**
 * #1902 — the row's own seat's receipt (`delivery.received`). Its opId names the caller's requestId, as a step's does, under its
 * own path so the same requestId sent as a step can never read the receipt's outcome as its own.
 */
export const deliveryReceivedOp = (iri, requestId) => `urn:ex:op/delivery/${deliverySuffix(iri)}/received/${requestId}`;
export const receivedIntention = ({ delivery, seat, actor, at, requestId }) => ({ kind: 'delivery.received', opId: deliveryReceivedOp(delivery, requestId), actor, target: delivery, seat, at });

export const modelCallIdOf = (agent, requestId) => uuidV5(MODEL_CALL_NAMESPACE, `${agent}\u0000${requestId}`);
export const modelCallIriOf = (agent, requestId) => `${MODEL_CALL_PREFIX}${modelCallIdOf(agent, requestId)}`;
export const modelCallOp = (agent, requestId) => `urn:ex:op/model-call/${modelCallIdOf(agent, requestId)}`;

// ---------------------------------------------------------------- reads (SELECT text; the caller runs them through the read gate)

const lit = (s) => JSON.stringify(String(s));   // only ever called on values already checked against SEAT_RE / POST_ID_RE
const t = (local) => `<${RS}${local}>`;

/**
 * One delivery's own triples AND its steps' triples in ONE query, so the version and the step list come from one snapshot
 * (two reads could see a step whose version bump the first read missed). Rows: ?s ?p ?o, where ?s is the node or a step.
 */
// #1638 — `ver` is bookkeeping (named graph), so the node's version is read from GRAPH <bk> explicitly and surfaces as a
// `<iri> urn:ex:ver ?o` row, exactly the shape the default-graph `<iri> ?p ?o` branch used to give it.
export const deliveryQuery = (iri) => `SELECT ?s ?p ?o WHERE { { BIND(<${iri}> AS ?s) <${iri}> ?p ?o } UNION { BIND(<${iri}> AS ?s) BIND(<${TM.ver}> AS ?p) GRAPH ${BK} { <${iri}> <${TM.ver}> ?o } } UNION { ?s ${t('stepOf')} <${iri}> . ?s ?p ?o } }`;
/** Split one deliveryQuery result into its node rows and its step rows. */
export const splitDeliveryRows = (iri, rows) => ({ nodeRows: rows.filter((r) => r.s?.value === iri), stepRows: rows.filter((r) => r.s?.value !== iri) });

/**
 * Every delivery for a seat (optionally one conversation, optionally only OPEN ones): node triples and step triples in ONE
 * query. Rows: ?d ?s ?p ?o.
 *
 * #1582 hotfix (measured live, 2026-10-06 22:3xZ): the selector is repeated INSIDE each UNION branch. With it outside, the
 * first branch (`?d ?p ?o`) was evaluated unbound and joined afterwards, and one seat's list took 203 s and ~4 GB on the
 * executor (the same rows now take 5 s). `open` keeps only deliveries whose LATEST step (stepIndex = the node's version) is
 * offered, queued or failed; the caller still applies isOpenDelivery for the failed-attempt rule. `recentSince` (an ISO
 * instant) keeps active deliveries plus those offered at/after it.
 */
function deliverySelector({ to, conversation, open, inTurn, recentSince, ids } = {}) {
  // #1826 — `ids` (the delivery IRIs a page query chose) pins ?d first; any id that is not a delivery IRI is dropped, never
  // spliced into SPARQL.
  const pin = Array.isArray(ids) ? `VALUES ?d { ${ids.filter((i) => deliverySuffix(i)).map((i) => `<${i}>`).join(' ')} } ` : '';
  // #1776 — the most selective triple first. The engine joins in the written order, so leading with `?d a Delivery` scanned
  // every delivery on the board before narrowing (measured on a copy of the live store, 2026-12-01: a one-post lookup took
  // 351–488 ms type-first and 0–2 ms post-first; a seat's 24 h read took 374–1,251 ms type-first and ~375 ms seat-first).
  // #2380 stage B — `open` reads the marker stage A writes with every step (`scrum:openFor "<seat>"`, present exactly while
  // isOpenDelivery holds), in place of joining every delivery of the seat to its latest step: that join's cost grew with
  // the seat's whole history (~7 s at the executor for a seat with ~36,000 deliveries, measured 2026-12-15). With a seat
  // the marker IS the narrowing (its value is the seat); without one, any marker will do.
  // #1776 stage B — `inTurn` reads the same way: `scrum:inTurnFor "<seat>"`, the marker stage A writes with every step
  // (present exactly while the latest step is in a turn), in place of the latest-step join, which cost 1.5–1.6 s a call
  // on the live board (2026-12-27 07:58Z) for MCP's resident counts and the runner's stale sweep.
  const seat = to
    ? [...(open ? [`${t('openFor')} ${lit(to)}`] : []), ...(inTurn ? [`${t('inTurnFor')} ${lit(to)}`] : []), ...(open || inTurn ? [] : [`${t('deliveredTo')} ${lit(to)}`])]
    : [...(open ? [`${t('openFor')} ?xof`] : []), ...(inTurn ? [`${t('inTurnFor')} ?xitf`] : [])];
  const narrowing = [
    ...(conversation ? [`${t('ofConversation')} <${ENTITY_PREFIX}${conversation}>`] : []),
    ...seat,
    `<${RDF_TYPE}> ${t('Delivery')}`,
  ];
  return `${pin}?d ${narrowing.join(' ; ')} .`
    // #1582 hotfix 2: `recentSince` keeps deliveries that are still ACTIVE (latest step not published or declined) OR were
    // offered at/after that instant. A seat's whole history is ~9,600 deliveries / 435k rows; the callers that list without
    // `open` (MCP inbox counts, the direct tick, the runner) only ever use active or recent ones.
    + (recentSince ? ` GRAPH ${BK} { ?d <urn:ex:ver> ?xrv } ?d ${t('offeredAt')} ?xro . ?xrs ${t('stepOf')} ?d ; ${t('stepIndex')} ?xrv ; ${t('state')} ?xrst . FILTER(!(?xrst IN ("published", "declined")) || ?xro >= ${lit(recentSince)})` : '');
}

export function deliveriesForQuery(opts = {}) {
  const sel = deliverySelector(opts);
  // #1638 — the third branch re-reads the node's `ver` from the bookkeeping graph (it no longer sits beside `?d ?p ?o`)
  return `SELECT ?d ?s ?p ?o WHERE { { ${sel} ?d ?p ?o . BIND(?d AS ?s) } UNION { ${sel} GRAPH ${BK} { ?d <${TM.ver}> ?o } BIND(<${TM.ver}> AS ?p) BIND(?d AS ?s) } UNION { ${sel} ?s ${t('stepOf')} ?d . ?s ?p ?o } }`;
}

/**
 * #2380 (2) — the ids the selector picks, the selector evaluated ONCE. deliveriesForQuery repeats the selector inside each of
 * its three UNION branches (#1582's fix for an unbound first branch), so a selector that costs ~1.1 s and finds nothing
 * still costs ~5.7 s there (live, 2026-12-16T14:45Z, the `inTurn` selector for a seat with 36,236 deliveries). Reading the
 * ids first and then deliveriesForQuery({ ids }) pays it once. Rows: ?d.
 */
export const deliveryIdsQuery = (filters = {}) => `SELECT DISTINCT ?d WHERE { ${deliverySelector(filters)} }`;

/**
 * #1826 — a delivery list page is TWO reads. This one chooses the page's deliveries, bounded IN THE QUERY (ORDER BY offeredAt,
 * then the IRI as a tie-breaker; LIMIT n+1, so the caller knows whether a next page exists). deliveriesForQuery({ ids }) then
 * reads only those. The filters are the unpaged list's own selector, so a page holds what the unpaged list would, in its
 * order. `after` is a decoded cursor { offeredAt, iri }: strictly after it in (offeredAt, iri) order, so deliveries sharing
 * an offeredAt across a page boundary are neither skipped nor repeated. Rows: ?d ?oa.
 */
export function deliveryPageQuery({ after, limit, ...filters } = {}) {
  const cur = after ? ` FILTER(?oa > ${lit(after.offeredAt)} || (?oa = ${lit(after.offeredAt)} && STR(?d) > ${lit(after.iri)}))` : '';
  return `SELECT ?d ?oa WHERE { ${deliverySelector(filters)} ?d ${t('offeredAt')} ?oa .${cur} } ORDER BY ?oa STR(?d) LIMIT ${Math.floor(Number(limit)) + 1}`;
}

/** The opaque cursor a page answers as `next`: base64url of [offeredAt, delivery uuid]. */
export const encodeDeliveryCursor = ({ offeredAt, iri }) => Buffer.from(JSON.stringify([offeredAt, deliverySuffix(iri)])).toString('base64url');
/** A cursor back to { offeredAt, iri }, or null for anything REST did not mint (its parts never reach SPARQL unchecked). */
export function decodeDeliveryCursor(s) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]{1,400}$/.test(s)) return null;
  let v; try { v = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')); } catch { return null; }
  if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== 'string' || typeof v[1] !== 'string') return null;
  const iri = `${DELIVERY_PREFIX}${v[1]}`;
  if (!SINCE_RE.test(v[0]) || !deliverySuffix(iri)) return null;
  return { offeredAt: v[0], iri };
}

/** Does an opId hold an APPLIED receipt? (Y4/Y10: a caller's own retry gets its own outcome back, not a conflict.) */
export const receiptQuery = (opId) => `SELECT ?o WHERE { GRAPH ${BK} { <${opId}> <urn:ex:outcome> ?o } }`;
export const isApplied = (rows) => rows.some((r) => r.o?.value === 'urn:ex:APPLIED');

/** Is this post node live (a Comment) or redacted? */
export const postStateQuery = (postId) => `SELECT ?t WHERE { <${ENTITY_PREFIX}${postId}> <${RDF_TYPE}> ?t }`;
export const modelCallExistsQuery = (iri) => `SELECT ?t WHERE { <${iri}> <${RDF_TYPE}> ${t('ModelCall')} }`;

// ---------------------------------------------------------------- rows → a document-shaped entity

const val = (b) => b?.value;
// A step's fields keyed by the predicate the COMPILER writes (a step's note is schema.org's `text`, not this namespace's):
// read through the same table, so the writer and this reader cannot drift apart.
const STEP_FIELD = new Map(['stepIndex', 'state', 'at', 'source', 'creator', 'attempt', 'reason', 'text', 'traceId', 'ofModelCall'].map((k) => [TM[k], k]));

/**
 * Rebuild the document's delivery shape from graph rows, so deliveryToWire / deliveryState / the transition rules run
 * unchanged: `{'@id', 'scrum:deliveredTo', 'scrum:ofConversation', 'scrum:offeredAt', 'scrum:hasEvent': [...]}` plus
 * `ver` (the expected version for the next step). Steps are ordered by stepIndex, which IS the delivery version each
 * step made, so the order has no ties.
 */
export function deliveryFromRows(iri, nodeRows, stepRows) {
  const e = { '@id': iri, '@type': 'scrum:Delivery' };
  let ver = null;
  for (const r of nodeRows) {
    const p = val(r.p), o = val(r.o);
    if (p === TM.ver) ver = Number(o);
    else if (p === TM.deliveredTo) e['scrum:deliveredTo'] = o;
    else if (p === TM.ofConversation) e['scrum:ofConversation'] = o.startsWith(ENTITY_PREFIX) ? o.slice(ENTITY_PREFIX.length) : o;
    else if (p === TM.offeredAt) e['scrum:offeredAt'] = o;
    else if (p === TM.source) e['scrum:source'] = o;
    else if (p === TM.retrievedAt) e['scrum:retrievedAt'] = o;   // #1902 — a mark beside the steps, never one of them
    else if (p === TM.retrievedBy) e['scrum:retrievedBy'] = o;
    else if (p === TM.receivedAt) e['scrum:receivedAt'] = o;   // #1902 — a receipt beside the steps, never one of them
    else if (p === TM.receivedBy) e['scrum:receivedBy'] = o;
  }
  if (ver == null || !e['scrum:deliveredTo']) return null;   // not a delivery node
  const steps = new Map();
  for (const r of stepRows) {
    const s = val(r.s); if (!steps.has(s)) steps.set(s, {});
    const k = STEP_FIELD.get(val(r.p));
    if (k) steps.get(s)[k] = val(r.o);
  }
  e['scrum:hasEvent'] = [...steps.values()]
    .filter((s) => s.stepIndex != null && s.state != null)
    .sort((a, b) => Number(a.stepIndex) - Number(b.stepIndex))
    .map((s) => ({
      'scrum:state': s.state, 'scrum:at': s.at, 'scrum:source': s.source, ...(s.creator != null ? { creator: s.creator } : {}),
      ...(s.attempt != null ? { 'scrum:attempt': Number(s.attempt) } : {}), ...(s.reason != null ? { 'scrum:reason': s.reason } : {}),
      ...(s.text != null ? { text: s.text } : {}), ...(s.traceId != null ? { 'scrum:traceId': s.traceId } : {}),
      ...(s.ofModelCall != null ? { 'scrum:ofModelCall': s.ofModelCall } : {}),
    }));
  return { entity: e, ver };
}

/** Group a multi-delivery read (deliveriesForQuery) into rebuilt deliveries. */
export function groupByDelivery(rows) {
  const by = new Map();
  for (const r of rows) {
    const d = val(r.d); if (!by.has(d)) by.set(d, { nodeRows: [], stepRows: [] });
    (val(r.s) === d ? by.get(d).nodeRows : by.get(d).stepRows).push(r);
  }
  return [...by.entries()].map(([d, g]) => deliveryFromRows(d, g.nodeRows, g.stepRows)).filter(Boolean);
}

// ---------------------------------------------------------------- model calls

/** A ledger timestamp bound REST may put inside a SPARQL string (an ISO-8601 instant or a prefix of one). */
export const SINCE_RE = /^[0-9][0-9A-Za-z:.+-]{0,39}$/;

/**
 * Model-call rows: the entity as JSON, plus `postedText` from its own triple (kept apart so a redaction can remove it, and
 * a call recorded after one never stores it). One row per call. `iri` reads one call; `agent` and `since` filter, and are
 * only ever passed already checked against SEAT_RE and SINCE_RE.
 */
export function modelCallsQuery({ iri, agent, since, before, limit } = {}) {
  // #2656 — a page of one seat's chat: newest first, before a time, a few at a time, without reading every row (one seat's
  // full list was 281 MB on 12-25). `before` is checked against SINCE_RE by the caller, `limit` is a whole number here.
  const lim = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 500) : null;
  // #2693 — a page sorts on ?c ?at alone, then joins the JSON for its own rows: sorting every one of a seat's rows with
  // its entity JSON joined took 1.0 s for 13,545 rows on the live store (12-26), the sort alone 0.45 s. The pattern starts
  // from the seat and the time window (newestModelCalls), and checks the type after them: written type-first the same
  // query took 220-260 ms, seat-first 150-185 ms (live, 12-26). Only rows that have their JSON are picked (a join, which
  // cost nothing measurable; FILTER EXISTS cost 60 ms), so a row that would drop out cannot make a page come back short;
  // two calls at the same instant are ordered by the call.
  if (lim && !iri) {
    const inner = `SELECT ?c ?at WHERE { ?c ${agent ? `${t('agent')} ${lit(agent)} ; ` : ''}${t('calledAt')} ?at .`
      + `${since ? ` FILTER(?at >= ${lit(since)})` : ''}${before ? ` FILTER(?at < ${lit(before)})` : ''}`
      + ` ?c <${RDF_TYPE}> ${t('ModelCall')} ; ${t('agent')} ?ag . GRAPH ${BK} { ?c ${t('entityJson')} ?ej } }`
      + ` ORDER BY DESC(?at) DESC(?c) LIMIT ${lim}`;
    return `SELECT ?c ?j ?t ?r WHERE { { ${inner} } GRAPH ${BK} { ?c ${t('entityJson')} ?j } OPTIONAL { ?c ${t('postedText')} ?t } OPTIONAL { ?c ${t('requestId')} ?r } } ORDER BY DESC(?at) DESC(?c)`;
  }
  // #2287: ?r is the row's own requestId triple (#1582), which a row written before the field rode entityJson has only there
  return `SELECT ?c ?j ?t ?r WHERE { ${iri ? `VALUES ?c { <${iri}> } ` : ''}?c <${RDF_TYPE}> ${t('ModelCall')} ; ${t('calledAt')} ?at ; ${t('agent')} ?ag . GRAPH ${BK} { ?c ${t('entityJson')} ?j } `
    + `OPTIONAL { ?c ${t('postedText')} ?t } OPTIONAL { ?c ${t('requestId')} ?r }${agent ? ` FILTER(?ag = ${lit(agent)})` : ''}${since ? ` FILTER(?at >= ${lit(since)})` : ''}${before ? ` FILTER(?at < ${lit(before)})` : ''} }${lim ? ` ORDER BY DESC(?at) LIMIT ${lim}` : ''}`;
}

/** #2779 — the turns that produced these posts (IRIs the caller has checked), by the link itself: ?p the post, ?j the turn. */
export function modelCallsByPostQuery(postIris) {
  return `SELECT ?p ?j WHERE { VALUES ?p { ${postIris.map((i) => `<${i}>`).join(' ')} } ?c ${t('producedPost')} ?p ; <${RDF_TYPE}> ${t('ModelCall')} . GRAPH ${BK} { ?c ${t('entityJson')} ?j } }`;
}

/**
 * #2693 — the windows a page of a seat's newest calls tries: seven days back from `before` (or now), then `since` itself
 * or everything. A window at or past `since` is `since`, and ends the list. ONE recent window, not a widening ladder:
 * every window scans the time of each of the seat's calls, empty or not (160-290 ms on a 13,545-call history, 12-26), so
 * a ladder's steps add up (1/7/30/365 days summed to ~2 s after a year away, slower than reading everything). A week
 * costs an ordinary wake ~30-40 ms over a day, and no page takes more than two reads.
 */
const WINDOW_DAYS = [7];
export function modelCallWindows({ since = null, before = null, now = Date.now } = {}) {
  const anchor = before ? Date.parse(before) : now();
  const out = [];
  for (const d of WINDOW_DAYS) {
    if (!Number.isFinite(anchor)) break;
    const lo = new Date(anchor - d * 86_400_000).toISOString();
    if (since && lo <= since) break;
    out.push(lo);
  }
  out.push(since || null);
  return out;
}

/**
 * #2693 — a seat's newest `limit` calls (after `since`, before `before`), the same rows in the same order as one read of
 * everything, without reading everything: each window is one limited query; it widens only while a window finds fewer
 * than `limit` rows. `query({agent, since, before, limit})` → {calls} | {unavailable}; an unreadable window is unreadable.
 */
export async function newestModelCalls(query, { agent, since = null, before = null, limit, now = Date.now } = {}) {
  let last = { calls: [] };
  for (const lo of modelCallWindows({ since, before, now })) {
    last = await query({ agent, since: lo ?? undefined, before: before ?? undefined, limit });
    if (last.unavailable || last.calls.length >= limit) return last;
  }
  return last;
}

/** One row → the document-shaped entity the existing wire builder reads (modelCallToWire). Null for a row that does not parse. */
export function modelCallFromRow(r) {
  let e; try { e = JSON.parse(val(r.j)); } catch { return null; }
  if (!e || typeof e !== 'object') return null;
  return { ...e, '@id': val(r.c), 'scrum:postedText': r.t ? val(r.t) : null, 'scrum:requestId': e['scrum:requestId'] ?? (r.r ? val(r.r) : null) };
}

/**
 * #2770 — THE COMPACT TOTALS QUESTION: one seat's calls in a window, each call's IRI, time and raw `scrum:cost` literal.
 * No entityJson, no posted text, no lookup results, and NO SPARQL SUM: the costs are plain text and the code sums them
 * exactly as the full list does. The seat/window are checked against SEAT_RE/SINCE_RE by the caller before reaching SPARQL.
 * A row with no cost triple still matches (OPTIONAL) so it counts as zero, as the full list counts it. More than one cost
 * triple returns more than one row for that call, which modelCallTotalsFromRows refuses rather than choosing a total.
 */
export function modelCallTotalsQuery({ agent, since, before } = {}) {
  const pat = [];
  if (agent) pat.push(`${t('agent')} ${lit(agent)}`);
  pat.push(`${t('calledAt')} ?at`);
  pat.push(`<${RDF_TYPE}> ${t('ModelCall')}`);
  const filters = `${since ? ` FILTER(?at >= ${lit(since)})` : ''}${before ? ` FILTER(?at < ${lit(before)})` : ''}`;
  return `SELECT ?c ?at ?cost WHERE { ?c ${pat.join(' ; ')} .${filters} OPTIONAL { ?c ${t('cost')} ?cost } }`;
}

/**
 * #2770 — one totals row per call → { count, spent } | { unavailable }. The sum is the full list's own: rows in the same
 * newest-first time order, then `(Number(cost) || 0)` reduced (a missing cost is zero). A repeated call IRI means the
 * graph held more than one cost (or time/agent) for that call: ambiguous, never a lowered or doubled total, so unavailable.
 */
export function modelCallTotalsFromRows(rows) {
  const seen = new Set();
  const calls = [];
  for (const r of rows ?? []) {
    const id = val(r.c);
    if (typeof id !== 'string' || !id) return { unavailable: 'a model-call total row has no call id' };
    if (seen.has(id)) return { unavailable: `more than one cost row for model call ${id}` };
    seen.add(id);
    const at = val(r.at);
    if (typeof at !== 'string') return { unavailable: `model-call total row ${id} has no readable time` };
    calls.push({ at, cost: r.cost ? val(r.cost) : undefined });
  }
  calls.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const spent = calls.reduce((n, c) => n + (Number(c.cost) || 0), 0);
  return { count: calls.length, spent };
}

/**
 * #1438 — one seat's calls since a time whose record mentions `cut-entry`, for the day's count of summary calls. A call's
 * kind is not a triple of its own: it is only in the kept record (entityJson), so a query on scrum:wakeKind answers 0 on a
 * board that has them. The text match only narrows the rows; cutEntryCallsIn reads each record and decides.
 */
export const cutEntryCallsQuery = ({ agent, since }) => `SELECT ?c ?j WHERE { ?c ${t('agent')} ${lit(agent)} ; ${t('calledAt')} ?at . FILTER(?at >= ${lit(since)})`
  + ` GRAPH ${BK} { ?c ${t('entityJson')} ?j } FILTER(CONTAINS(STR(?j), "cut-entry")) }`;
/** How many of those rows are summary calls. A row that cannot be read counts as one: the cap never reads high as low. */
export const cutEntryCallsIn = (rows) => new Set(rows.filter((r) => { const e = modelCallFromRow(r); return e === null || e['scrum:wakeKind'] === 'cut-entry'; }).map((r) => val(r.c))).size;

// ---------------------------------------------------------------- #2729 slice 2 — the compact counts aggregate
//
// The guest page's numbers must not cost a read of the whole ledger: `modelCallsQuery` above parses every row's
// `scrum:entityJson` in the bookkeeping graph, and a delivery list reconstructs every step. This is the OTHER read —
// ONE indexed SELECT per half, returning only what the counts are made of: the call's IRI, when it was called, and
// the three numbers the save counted. No entityJson, no note text, no arguments, no reasons, no reply. The reads lead
// with the seat and the window (as modelCallsQuery's page does, #2693), so the population is the seat's 24-hour slice,
// not every call or delivery on the board.

/**
 * #2729 slice 2 — ONE seat's call numbers over [since, now], as an indexed, compact aggregate. Each row is the call's
 * IRI, its `calledAt`, and `?n ?l ?w` — the three numbers the save counted. The pattern leads with the seat and the
 * time (`?c scrum:agent "<seat>" ; scrum:calledAt ?at`) and checks NO type: on the live board the seat-first time slice
 * took 0.19 s for a day (464 rows, 62 KB), where the whole-entityJson ledger read parses every row. The three
 * OPTIONALs are the whole point of "older rows lacking counters": a row written before the numbers existed matches on
 * (agent, calledAt) and comes back with the counters UNBOUND, so it is COUNTED SEPARATELY by the reader, never read as
 * a clean zero. `agent` is the literal seat key the compiler writes. Rows: ?c ?at ?n ?l ?w.
 */
export function callCountsQuery({ agent, since } = {}) {
  const pat = [];
  if (agent) pat.push(`${t('agent')} ${lit(agent)}`);
  pat.push(`${t('calledAt')} ?at`);
  const win = since ? ` FILTER(?at >= ${lit(since)})` : '';
  return `SELECT ?c ?at ?n ?l ?w WHERE { ?c ${pat.join(' ; ')} .${win}`
    + ` OPTIONAL { ?c ${t('notesNotKept')} ?n } OPTIONAL { ?c ${t('failedLookups')} ?l } OPTIONAL { ?c ${t('failedWake')} ?w } }`;
}

/**
 * #2729 slice 2 — THE SEATS WITH CALL RECORDS in the window, so the attention report includes a guest whose residency
 * does not say "guest" (every agent row reads `resident` today). Rows: ?agent, the literal seat key.
 */
export function callAgentsQuery({ since } = {}) {
  const win = since ? `FILTER(?at >= ${lit(since)})` : '';
  return `SELECT DISTINCT ?agent WHERE { ?c ${t('agent')} ?agent ; ${t('calledAt')} ?at . ${win} }`;
}

const intOrNull = (b) => {
  if (b == null) return null;
  const n = Number(val(b));
  return Number.isFinite(n) ? n : null;
};

/**
 * One `callCountsQuery` row → the compact call shape guest-counts reads: `{ id, at, notesNotKept, failedLookups,
 * failedWake }`, each number `null` when the row predates it (the OPTIONAL saw no such triple). Null when the row has
 * no readable time — the window is a time, and a row without one cannot be in it.
 */
export function callCountFromRow(r) {
  const at = val(r.at);
  if (typeof at !== 'string' || Number.isNaN(Date.parse(at))) return null;
  return { id: val(r.c) ?? null, at, notesNotKept: intOrNull(r.n), failedLookups: intOrNull(r.l), failedWake: intOrNull(r.w) };
}

/**
 * #2729 slice 2 — the MESSAGES left unanswered when a wake stopped without finishing: the closings directly, not a
 * delivery list (that list read times out on the live board, #1776). A step with `scrum:reason "stale"` in the window
 * names its delivery; the delivery names the seat. ONE row per stale step, its own time. `to` binds the seat as the
 * literal the compiler writes; without it, every seat, with `?to` returned (the report reads them together). Only the
 * seat, the delivery IRI and the time leave. Rows: ?to ?d ?at.
 */
export function staleMessageQuery({ to, since } = {}) {
  const filters = [to ? `FILTER(?to = ${lit(to)})` : '', since ? `FILTER(?at >= ${lit(since)})` : ''].filter(Boolean);
  const tail = filters.length ? ` ${filters.join(' ')}` : '';
  return `SELECT ?to ?d ?at WHERE { ?s ${t('reason')} "stale" ; ${t('stepOf')} ?d ; ${t('at')} ?at .`
    + ` ?d ${t('deliveredTo')} ?to .${tail} }`;
}

/**
 * One `staleMessageQuery` row → the compact message shape: `{ to, id, at }`. Null when the delivery or its time is
 * missing — a malformed row must not invent one.
 */
export function staleMessageFromRow(r) {
  const id = val(r.d), at = val(r.at);
  return (typeof id === 'string' && typeof at === 'string' && !Number.isNaN(Date.parse(at))) ? { to: val(r.to) ?? null, id, at } : null;
}

/**
 * #2729 slice 2 — the stale closings GROUPED BY DELIVERY: a delivery with more than one stale step in the window is ONE
 * message being answered, never two. Each value is the `{ id, events:[…] }` shape guest-counts reads (the newest event
 * wins there). The query returns one row per stale step, so the fold is here.
 */
export function staleMessagesByDelivery(rows) {
  const byId = new Map();
  for (const r of rows.map(staleMessageFromRow).filter(Boolean)) {
    const d = byId.get(r.id) ?? { id: r.id, events: [] };
    d.events.push({ state: 'failed', reason: 'stale', at: r.at });
    byId.set(r.id, d);
  }
  return [...byId.values()];
}
