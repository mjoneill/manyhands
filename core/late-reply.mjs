/**
 * #2779 — WHICH MESSAGE A LATE REPLY ANSWERS, read from what the board already holds: the turn's own record names the
 * message it was handed and the post it produced. Nothing is stored for this, and no post is changed.
 *
 * A reply is LATE when, in the same place and between the message it answers and the reply, anyone asked its author
 * something newer (a post that mentions them), or the person being answered posted again. Order is the board's own
 * (postSeq), so two posts in one second are never the wrong way round.
 *
 * Three small reads, each by exact key: the turns that produced these posts, the posts themselves, and the posts whose
 * number lies between. No time scan. `query` is the executor reader's: it answers {ok, rows} or {ok:false, reason}.
 */
import { modelCallsByPostQuery } from './unit3-graph.mjs';

const S = 'https://schema.org/'; const NS = 'https://scrumboard.local/ns#';
const ENTITY = 'https://scrumboard.local/entity/'; const PERSON = 'https://scrumboard.local/person/';
const ID = /^[A-Za-z0-9-]{1,64}$/;
/** Posts looked at after the message being answered. A turn takes minutes, so what overtook it is near; this bounds the read. */
export const BETWEEN_MAX = 300;
const SEQS_PER_READ = 1000;
const SYSTEM = 'board';   // its notices are not a person posting again; one that mentions the guest still asks it something

const strip = (v, pre) => (typeof v === 'string' && v.startsWith(pre) ? v.slice(pre.length) : v ?? null);

/** The one message a turn answered, or null: a turn handed several at once answers no single one. */
export function answeredBy(call) {
  const id = call?.['scrum:wakeKind'] === 'mention' ? call['scrum:wakeMessage']
    : call?.['scrum:wakeKind'] === 'channel' && Array.isArray(call['scrum:wakeMessages']) && call['scrum:wakeMessages'].length === 1 ? call['scrum:wakeMessages'][0] : null;
  return typeof id === 'string' && ID.test(id) ? id : null;
}

const POST = `?s <${S}author> ?a ; <${S}dateCreated> ?at ; <${NS}postSeq> ?n . OPTIONAL { ?s <${S}about> ?about } OPTIONAL { ?s <${NS}conversation> ?talk } OPTIONAL { ?s <${NS}mentionsName> ?m }`;
/** Posts from rows, one per post: {id, author, at, seq, place, mentions}. A redacted post has no author, so it is absent. */
function postsFrom(rows) {
  const out = new Map();
  for (const r of rows) {
    const id = strip(r.s?.value, ENTITY);
    const p = out.get(id) ?? { id, author: strip(r.a.value, PERSON), at: r.at.value, seq: Number(r.n.value), place: `${r.about?.value ?? ''}|${r.talk?.value ?? ''}`, mentions: new Set() };
    if (r.m) p.mentions.add(r.m.value.toLowerCase());
    out.set(id, p);
  }
  return out;
}

/** Was `reply` overtaken? `between` is every post held with a number between the two. */
export const overtaken = ({ ask, reply, between }) => between.some((p) => p.seq > ask.seq && p.seq < reply.seq && p.place === reply.place && p.author !== reply.author
  && (p.mentions.has(reply.author.toLowerCase()) || (p.author === ask.author && p.author !== SYSTEM)));

/** {unavailable} | {answers: {replyId: {id, author, at}}} for the late ones among `postIds`. */
export async function readLateReplies(postIds, query) {
  const ids = [...new Set(postIds.filter((id) => ID.test(String(id))))];
  const answers = {};
  if (!ids.length) return { answers };
  const read = async (q) => { const r = await query(q); if (!r?.ok) throw Object.assign(new Error('unreadable'), { unavailable: r?.reason || 'unreadable' }); return r.rows; };
  try {
    const askOf = new Map();
    for (const row of await read(modelCallsByPostQuery(ids.map((id) => ENTITY + id)))) {
      let call = null; try { call = JSON.parse(row.j.value); } catch { /* a row nobody can read names nothing */ }
      const ask = answeredBy(call);
      if (ask) askOf.set(strip(row.p.value, ENTITY), ask);
    }
    if (!askOf.size) return { answers };
    const named = [...new Set([...askOf.keys(), ...askOf.values()])];
    const posts = postsFrom(await read(`SELECT ?s ?a ?at ?n ?about ?talk ?m WHERE { VALUES ?s { ${named.map((id) => `<${ENTITY}${id}>`).join(' ')} } ${POST} }`));
    const pairs = [...askOf].map(([r, a]) => ({ reply: posts.get(r), ask: posts.get(a) }))
      .filter(({ reply, ask }) => reply && ask && ask.place === reply.place && ask.author !== reply.author && ask.seq < reply.seq);
    const seqs = new Set();
    for (const { reply, ask } of pairs) for (let n = ask.seq + 1; n < reply.seq && n <= ask.seq + BETWEEN_MAX; n++) seqs.add(n);
    const all = [...seqs]; const between = [];
    for (let k = 0; k < all.length; k += SEQS_PER_READ) between.push(...postsFrom(await read(`SELECT ?s ?a ?at ?n ?about ?talk ?m WHERE { VALUES ?n { ${all.slice(k, k + SEQS_PER_READ).join(' ')} } ${POST} }`)).values());
    for (const { reply, ask } of pairs) if (overtaken({ ask, reply, between })) answers[reply.id] = { id: ask.id, author: ask.author, at: ask.at };
    return { answers };
  } catch (e) {
    if (e?.unavailable) return { unavailable: e.unavailable };
    throw e;
  }
}
