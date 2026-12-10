#!/usr/bin/env node
/**
 * owner-waits.mjs — #2333: the open waits on one person, and whether a SECOND seat said why only they can answer.
 *
 *   node scripts/owner-waits.mjs --person <key> [--since <ISO date>] [--api <board url>] [--json]
 *
 * A "wait" is an open blocker whose person is <key> (scrum:blockedByPerson). For each one opened since --since, it
 * asks whether a post attached to the blocked card carries a line that STARTS with the marker
 * `why only him:` / `why only her:` / `why only them:` (markdown emphasis and quote marks allowed), written by a
 * seat OTHER than the blocker's opener. A post carries its author; card text does not, so only a post can show a
 * second seat.
 *
 * Never a count it did not measure: a failed or truncated read prints "unknown" and exits 3. A blocker with no
 * recorded opening time is "unknown" for --since; one with no recorded opener is "unknown" for second-seat.
 *
 * Exit: 0 read complete · 3 unknown (bad key, failed read, truncated read).
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A line that STARTS with the marker: markdown emphasis, quote, list dash, heading # or a number may come first.
// The person's own key is accepted in place of him/her/them (a seat writing about a person often uses the name).
// The key is validated before it gets here, so it is safe inside the pattern.
const markerFor = (key) => new RegExp(`^[\\s>*_#-]*(?:\\d+[.)]\\s*)?why only (him|her|them|${key})\\s*[*_]*\\s*:`, 'im');
const ms = (t) => (t == null ? NaN : Date.parse(t));
const KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const LIMIT = 1000;

export function buildQuery(person) {
  return `SELECT ?id ?t ?by ?post ?author ?text WHERE {
  ?b a scrum:Blocker ; scrum:blockedByPerson person:${person} ; scrum:status ?status ; scrum:blocks ?c .
  FILTER(?status = "open")
  ?c schema:identifier ?id .
  OPTIONAL { ?b scrum:openedAt ?t }
  OPTIONAL { ?b scrum:openedBy ?by }
  OPTIONAL { ?post a schema:Comment ; schema:about ?c ; schema:author ?author ; schema:text ?text .
             FILTER(CONTAINS(LCASE(?text), "why only"))
             OPTIONAL { ?post schema:dateCreated ?created } }
}`;
}

const seat = (iri) => (typeof iri === 'string' ? iri.replace(/^person:/, '') : null);

/** Fold graph rows (one per blocker × candidate post) into one entry per blocker. */
export function judge(rows, since, person) {
  const MARKER = markerFor(person);
  const sinceMs = since ? ms(since) : NaN;
  const byBlocker = new Map();
  for (const r of rows) {
    const k = `${r.id}|${r.t ?? ''}|${r.by ?? ''}`;
    if (!byBlocker.has(k)) byBlocker.set(k, { card: String(r.id), openedAt: r.t ?? null, openedBy: seat(r.by), posts: [] });
    if (r.post && r.text) byBlocker.get(k).posts.push({ post: r.post, author: seat(r.author), text: r.text, created: r.created ?? null });
  }
  const waits = [...byBlocker.values()].map((w) => {
    // Times compare as TIMES: a string compare called an offset or non-ISO --since wrong with full confidence.
    const opened = ms(w.openedAt);
    const isNew = !since ? null : Number.isNaN(opened) ? 'unknown' : opened >= sinceMs;
    // A marker written before THIS blocker opened belongs to an earlier wait on the card. Undated posts still count.
    const marked = w.posts.filter((p) => MARKER.test(p.text)
      && !(p.created && !Number.isNaN(opened) && ms(p.created) < opened));
    let why;
    if (!w.openedBy) why = { status: 'unknown', reason: 'no recorded opener, so no way to tell a second seat' };
    else {
      const second = marked.find((p) => p.author && p.author !== w.openedBy);
      why = second ? { status: 'yes', seat: second.author, post: second.post } : { status: 'no' };
    }
    return { card: w.card, openedAt: w.openedAt, openedBy: w.openedBy, new: isNew, why };
  }).sort((a, b) => Number(a.card) - Number(b.card) || String(a.card).localeCompare(String(b.card)));

  const out = { open: waits.length, waits };
  if (since) {
    const fresh = waits.filter((w) => w.new === true);
    out.since = {
      date: since,
      cards: fresh.map((w) => w.card),
      unknownDate: waits.filter((w) => w.new === 'unknown').map((w) => w.card),
      withWhy: fresh.filter((w) => w.why.status === 'yes').length,
      withoutWhy: fresh.filter((w) => w.why.status === 'no').length,
      whyUnknown: fresh.filter((w) => w.why.status === 'unknown').length,
    };
  }
  return out;
}

export async function ownerWaits({ person, since, api }) {
  if (!KEY.test(person || '')) return { open: 'unknown', why: `"${person}" is not a person key (lowercase letters, digits, - or _)` };
  if (since && Number.isNaN(Date.parse(since))) return { open: 'unknown', why: `--since "${since}" is not a date` };
  let body;
  try {
    const res = await fetch(`${api}/api/graph`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: buildQuery(person), limit: LIMIT }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) return { open: 'unknown', why: `graph read: HTTP ${res.status} from ${api}` };
    body = await res.json();
  } catch (e) {
    return { open: 'unknown', why: `graph read failed at ${api}: ${e.cause?.code || e.name || e.message}` };
  }
  if (!Array.isArray(body?.rows)) return { open: 'unknown', why: 'graph read: no rows in the answer' };
  if (body.truncated) return { open: 'unknown', why: `graph read was truncated at ${body.returned ?? body.rows.length} rows, so any count would be short` };
  return { person, ...judge(body.rows, since, person) };
}

export function humanLines(r) {
  if (r.open === 'unknown') return [`owner-waits: UNKNOWN (${r.why})`];
  const lines = r.waits.map((w) => {
    const opened = w.openedAt ? `opened ${w.openedAt.slice(0, 16)}Z by ${w.openedBy ?? '?'}` : 'opened: unknown';
    const isNew = w.new === true ? ' NEW' : w.new === 'unknown' ? ' new?' : '';
    const why = w.why.status === 'yes' ? `why: ${w.why.seat} (${w.why.post})` : `why: ${w.why.status}`;
    return `#${w.card}${isNew}  ${opened}  ${why}`;
  });
  let sum = `${r.open} open on ${r.person}`;
  if (r.since) {
    const s = r.since;
    sum += `; ${s.cards.length} opened since ${s.date}: ${s.withWhy} with a second seat's why, ${s.withoutWhy} without`
      + (s.whyUnknown ? `, ${s.whyUnknown} unknown (no opener)` : '')
      + (s.unknownDate.length ? `; ${s.unknownDate.length} with no opening date` : '');
  }
  return [...lines, sum];
}

function parseArgs(argv) {
  const o = { json: false, api: process.env.SCRUM_API || `http://localhost:${process.env.SCRUM_PORT || 3141}` };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--person') o.person = argv[++i];
    else if (a === '--since') o.since = argv[++i];
    else if (a === '--api') o.api = argv[++i].replace(/\/$/, '');
  }
  return o;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const o = parseArgs(process.argv.slice(2));
  const r = await ownerWaits(o);
  process.stdout.write((o.json ? JSON.stringify(r) : humanLines(r).join('\n')) + '\n');
  process.exit(r.open === 'unknown' ? 3 : 0);
}
