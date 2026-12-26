/**
 * #2660 — A GUEST'S PERSONAL CHAT: reads and writes through the graph slice.
 *
 * A chat message is `scrum:ChatMessage` (core/graph-compiler.mjs, entity.put kind `chat`), never a room post. Nothing here
 * is reachable from a room reader: every query below asks for the chat types BY NAME, and no room query asks for them.
 *
 *   state   a message written TO the seat is `waiting` until it is settled: `replied` (a message of the chat names it in
 *           chatAnswers), `silent` (a ChatOutcome 'silent' names it), or `closed` (CHAT_MAX_TRIES ChatOutcomes 'failed' name
 *           it). The seat's own messages carry no state. A redacted message keeps its state; only its text is gone.
 *   fail    an unreadable executor is { unavailable } here and a 503 at the route: never an empty chat, never a 201.
 *
 * The text is read from `chatText` only; entityJson never carries it (the compiler's C1 row), so no read here parses JSON.
 */
import crypto from 'node:crypto';
import { LOGBORN_TERMS as TM, CHAT_IRI, PERSON_IRI } from './graph-compiler.mjs';
import { unavailable } from './logborn-unit.mjs';

export const CHAT_MAX_TRIES = 3;
export const CHAT_BODY_MAX = 16000;
export const CHAT_REPLY_MAX = 262144;   // #2660 review — the seat's own reply: above any answer its model is allowed to write
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isChatId = (id) => typeof id === 'string' && UUID.test(id);
export const chatIri = (id) => `${CHAT_IRI}${id}`;
export const chatIdOf = (iri) => (typeof iri === 'string' && iri.startsWith(CHAT_IRI) ? iri.slice(CHAT_IRI.length) : null);
const seatIri = (seat) => `${PERSON_IRI}${encodeURIComponent(String(seat))}`;
const seatOf = (iri) => (typeof iri === 'string' && iri.startsWith(PERSON_IRI) ? decodeURIComponent(iri.slice(PERSON_IRI.length)) : null);
const lit = (s) => JSON.stringify(String(s));

/** The intention for one chat message (a line to the seat, or the seat's reply naming what it settles). */
export function chatMessageIntention({ actor, id = crypto.randomUUID(), seat, author, at, text, answers = [] }) {
  const iri = chatIri(id);
  return { id, intention: { kind: 'entity.put', opId: `urn:ex:op/chat/${encodeURIComponent(seat)}/${crypto.randomUUID()}`, actor,
    entity: { kind: 'chat', iri, seat, author, at, text, answers: answers.map(chatIri),
      // the wire facts WITHOUT the text: taking a message out deletes one triple, and nothing else holds what it said
      entityJson: JSON.stringify({ id, seat, author, at, answers }) } } };
}

/** The intention for one outcome: 'silent' (the seat chose not to reply) or 'failed' (a try that ended badly). No text. */
export function chatOutcomeIntention({ actor, id = crypto.randomUUID(), seat, answers, outcome, reason = null, at }) {
  return { id, intention: { kind: 'entity.put', opId: `urn:ex:op/chat-outcome/${encodeURIComponent(seat)}/${crypto.randomUUID()}`, actor,
    entity: { kind: 'chatOutcome', iri: `${CHAT_IRI}outcome/${id}`, seat, answers: answers.map(chatIri), outcome, reason, at,
      entityJson: JSON.stringify({ id, seat, answers, outcome, reason, at }) } } };
}

const MSG_TYPES = `<${TM.ChatMessage}>, <${TM.RedactedChatMessage}>`;
/** The newest `limit` messages of a seat's chat (before `before`, when given), newest first. */
export function chatMessagesQuery({ seat, limit, before }) {
  const b = before ? `FILTER(STR(?at) < ${lit(before)})` : '';
  return `SELECT ?m ?t ?at ?au ?tx WHERE { ?m <${TM.chatSeat}> <${seatIri(seat)}> ; <${TM.type}> ?t ; <${TM.chatAt}> ?at . FILTER(?t IN (${MSG_TYPES})) ${b}
    OPTIONAL { ?m <${TM.chatAuthor}> ?au } OPTIONAL { ?m <${TM.chatText}> ?tx } } ORDER BY DESC(?at) DESC(?m) LIMIT ${limit}`;
}
/** The messages written TO the seat that no reply and no 'silent' outcome has settled, oldest first (tries are folded after). */
export function chatOpenQuery({ seat, limit }) {
  const S = `<${seatIri(seat)}>`;
  // #2660 review — every settled state is left out INSIDE the query, before the LIMIT: a message taken out (its type is
  // RedactedChatMessage) and one closed after CHAT_MAX_TRIES failed tries are not waiting, so twenty of them cannot fill
  // the page and hide a fresh line forever.
  const tries = Array.from({ length: CHAT_MAX_TRIES }, (_, i) => `?f${i} <${TM.chatAnswers}> ?m ; <${TM.chatOutcome}> "failed" .`).join(' ');
  const distinct = Array.from({ length: CHAT_MAX_TRIES - 1 }, (_, i) => `STR(?f${i}) < STR(?f${i + 1})`).join(' && ');
  return `SELECT ?m ?t ?at ?au ?tx WHERE { ?m <${TM.chatSeat}> ${S} ; <${TM.type}> ?t ; <${TM.chatAt}> ?at ; <${TM.chatAuthor}> ?au . FILTER(?t = <${TM.ChatMessage}>) FILTER(?au != ${S})
    FILTER NOT EXISTS { ?r <${TM.chatAnswers}> ?m ; <${TM.type}> ?rt . FILTER(?rt IN (${MSG_TYPES})) }
    FILTER NOT EXISTS { ?o <${TM.chatAnswers}> ?m ; <${TM.chatOutcome}> "silent" }
    FILTER NOT EXISTS { ${tries} FILTER(${distinct || 'true'}) }
    OPTIONAL { ?m <${TM.chatText}> ?tx } } ORDER BY ?at ?m LIMIT ${limit}`;
}
/** Every settling edge of the seat's chat: who names which message, and how (a reply, or an outcome). */
export function chatEdgesQuery({ seat, targets }) {
  const vals = targets.map((m) => `<${m}>`).join(' ');
  return `SELECT ?x ?a ?t ?oc ?xat WHERE { VALUES ?a { ${vals} } ?x <${TM.chatAnswers}> ?a ; <${TM.chatSeat}> <${seatIri(seat)}> ; <${TM.type}> ?t ; <${TM.chatAt}> ?xat . OPTIONAL { ?x <${TM.chatOutcome}> ?oc } }`;
}
/** One message by IRI, any chat. */
export function chatOneQuery(iri) {
  return `SELECT ?t ?at ?au ?tx ?seat WHERE { <${iri}> <${TM.type}> ?t ; <${TM.chatAt}> ?at ; <${TM.chatSeat}> ?seat . FILTER(?t IN (${MSG_TYPES})) OPTIONAL { <${iri}> <${TM.chatAuthor}> ?au } OPTIONAL { <${iri}> <${TM.chatText}> ?tx } }`;
}
/** What one message answers. */
export function chatAnswersQuery(iris) {
  const vals = iris.map((m) => `<${m}>`).join(' ');
  return `SELECT ?m ?a WHERE { VALUES ?m { ${vals} } ?m <${TM.chatAnswers}> ?a }`;
}

const v = (b, k) => (b[k] ? String(b[k].value) : null);
function rowToMessage(b, seat, iri = v(b, 'm')) {
  const redacted = v(b, 't') === TM.RedactedChatMessage;
  return { id: chatIdOf(iri), seat, author: seatOf(v(b, 'au')), at: v(b, 'at'), body: redacted ? null : v(b, 'tx'), redacted, answers: [] };
}

/**
 * The fold. `edges` are {x, a, t, oc, xat}. For a message written to the seat: replied (by the earliest reply naming it),
 * else silent, else closed after CHAT_MAX_TRIES failed tries, else waiting. The seat's own messages: state null.
 */
export function foldChatStates(messages, edges, seat) {
  const by = new Map();
  for (const e of edges) { if (!by.has(e.a)) by.set(e.a, []); by.get(e.a).push(e); }
  return messages.map((m) => {
    if (m.author === seat) return { ...m, state: null, tries: 0, settledBy: null };
    const es = (by.get(chatIri(m.id)) ?? []).sort((p, q) => (p.xat < q.xat ? -1 : p.xat > q.xat ? 1 : 0));
    const reply = es.find((e) => e.t === TM.ChatMessage || e.t === TM.RedactedChatMessage);
    const silent = es.find((e) => e.oc === 'silent');
    const tries = es.filter((e) => e.oc === 'failed').length;
    if (reply) return { ...m, state: 'replied', tries, settledBy: chatIdOf(reply.x) };
    if (silent) return { ...m, state: 'silent', tries, settledBy: null };
    if (tries >= CHAT_MAX_TRIES) return { ...m, state: 'closed', tries, settledBy: null };
    return { ...m, state: 'waiting', tries, settledBy: null };
  });
}

/** The unit's runtime: reads + writes through the slice's client, fenced (the same shape as the small-kinds unit). */
export function createChatUnit({ slice }) {
  async function select(sparql) {
    const t0 = Date.now();
    const fenced = await slice.fence();
    if (fenced) throw unavailable(fenced, t0);
    const r = await slice.client.query(sparql);
    if (!r.ok) throw unavailable(r.reason, t0);
    return r.rows;
  }
  const guard = async (fn) => {
    try { return await fn(); } catch (e) { if (e?.code === 'GRAPH_EXECUTOR_UNAVAILABLE') return { unavailable: e.message }; throw e; }
  };
  async function withStates(seat, rows) {
    const messages = rows.map((b) => rowToMessage(b, seat));
    if (!messages.length) return [];
    const iris = messages.map((m) => chatIri(m.id));
    const answers = await select(chatAnswersQuery(iris));
    const ans = new Map();
    for (const b of answers) { const k = v(b, 'm'); if (!ans.has(k)) ans.set(k, []); ans.get(k).push(chatIdOf(v(b, 'a'))); }
    for (const m of messages) m.answers = (ans.get(chatIri(m.id)) ?? []).sort();
    const edges = (await select(chatEdgesQuery({ seat, targets: iris }))).map((b) => ({ x: v(b, 'x'), a: v(b, 'a'), t: v(b, 't'), oc: v(b, 'oc'), xat: v(b, 'xat') }));
    return foldChatStates(messages, edges, seat);
  }
  /** The seat's chat, oldest first: the newest `limit` (before `before`), or, with `open`, every message still waiting. */
  async function readChat({ seat, limit = 50, before = null, open = false }) {
    return guard(async () => {
      if (open) {
        const rows = await select(chatOpenQuery({ seat, limit }));
        return { messages: (await withStates(seat, rows)).filter((m) => m.state === 'waiting') };
      }
      const rows = (await select(chatMessagesQuery({ seat, limit: limit + 1, before }))).reverse();
      const more = rows.length > limit;
      return { messages: await withStates(seat, more ? rows.slice(1) : rows), more };
    });
  }
  /** One message by its id: { unavailable } | { message } | { message: null }. */
  async function readMessage(id) {
    return guard(async () => {
      const rows = await select(chatOneQuery(chatIri(id)));
      if (!rows.length) return { message: null };
      const seat = seatOf(v(rows[0], 'seat'));
      const [m] = await withStates(seat, [{ ...rows[0], m: { value: chatIri(id) } }]);
      return { message: m };
    });
  }
  /** One write: { status: APPLIED | REJECTED | PRECONDITION_FAILED | UNAVAILABLE, reason? }; an undetermined outcome is UNAVAILABLE. */
  async function write(intention) {
    const fenced = await slice.fence();
    if (fenced) return { status: 'UNAVAILABLE', reason: fenced };
    let r = await slice.client.update(intention);
    if (r.outcome === 'UNKNOWN') {
      const rc = await slice.client.reconcile(intention);
      if (rc.outcome === 'ABSENT') r = await slice.client.update(intention);
      else if (rc.outcome !== 'UNKNOWN') r = rc;
    }
    if (r.outcome === 'APPLIED' || r.outcome === 'REJECTED' || r.outcome === 'PRECONDITION_FAILED') return { status: r.outcome, reason: r.reason };
    return { status: 'UNAVAILABLE', reason: r.reason ?? `outcome=${r.outcome}` };
  }
  return { readChat, readMessage, write };
}
