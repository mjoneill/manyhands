/**
 * #2657 — WHAT IS KEPT OF A GUEST'S LOOKUPS, decided before anything reaches the store.
 *
 * A guest seat's lookups are kept so its chat page can show them and its next wake can be handed them back. This module
 * decides WHAT is kept; the compiler (core/graph-compiler.mjs, `results` on modelcall.create) decides WHERE: the node in
 * the default graph, the text in the private text graph.
 *
 *   - the text is scrubbed of secret shapes first. This is a SAFETY NET, not a promise: the scrubber knows the shapes it
 *     knows, and a key in a shape it doesn't know is kept like any other text;
 *   - then it is cut at LOOKUP_TEXT_MAX_BYTES, on a character boundary, with a line saying so; `bytes` is what is stored;
 *   - the posts it held are ALL the post-id-shaped ids in its text (the server keeps only those that are posts), so taking a
 *     post out reaches every kept copy of it. The text's own cap bounds them (a 32 KB text holds about 890); a count cap
 *     left a post named after the 200th id with its copy;
 *   - how long it is kept is the seat's own number, `scrum:keepDays` on its agent record (DEFAULT_KEEP_DAYS when unset);
 *     0 keeps nothing.
 */
import { MAX_LOOKUP_RESULTS } from './graph-compiler.mjs';

export const LOOKUP_TEXT_MAX_BYTES = 32 * 1024;
export const DEFAULT_KEEP_DAYS = 90;
export const MAX_KEEP_DAYS = 3650;

const POST_ID_SHAPE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;

/** The seat's keep period in days: a whole number 0..MAX_KEEP_DAYS on its agent record, else the default. */
export function keepDaysOf(agent) {
  const d = agent?.['scrum:keepDays'];
  return Number.isInteger(d) && d >= 0 && d <= MAX_KEEP_DAYS ? d : DEFAULT_KEEP_DAYS;
}

/** The post-id-shaped ids a text names, once each, in the order they appear: all of them. */
export function candidatePostIds(text) {
  const seen = new Set();
  for (const m of String(text ?? '').matchAll(POST_ID_SHAPE)) {
    seen.add(m[0]);
  }
  return [...seen];
}

/** Scrub, then cut at the cap on a character boundary. Returns {text, bytes, cut}. */
export function keptText(raw, scrub) {
  const clean = String(scrub(String(raw ?? '')));
  const total = Buffer.byteLength(clean);
  if (total <= LOOKUP_TEXT_MAX_BYTES) return { text: clean, bytes: total, cut: false };
  let out = ''; let used = 0;
  for (const ch of clean) {
    const n = Buffer.byteLength(ch);
    if (used + n > LOOKUP_TEXT_MAX_BYTES) break;
    out += ch; used += n;
  }
  const text = `${out}\n(cut at ${used} of ${total} bytes)`;
  return { text, bytes: Buffer.byteLength(text), cut: true };
}

/**
 * The records to keep for one call: [{iri, index, hopId, bytes, postIds, text}] in hop order, at most MAX_LOOKUP_RESULTS.
 * `index` and `bytes` are strings, as the compiler's counts are. A malformed entry is dropped, never guessed at.
 */
export function lookupResultsFor({ callIri, list, keepDays, scrub }) {
  if (!keepDays || !Array.isArray(list)) return [];
  return list
    .filter((r) => r && Number.isInteger(r.index) && r.index >= 0 && typeof r.text === 'string')
    .sort((a, b) => a.index - b.index)
    .slice(0, MAX_LOOKUP_RESULTS)
    .map((r) => {
      const t = keptText(r.text, scrub);
      return { iri: `${callIri}/result/${r.index}`, index: String(r.index), hopId: typeof r.hopId === 'string' ? r.hopId.slice(0, 200) : null,
        bytes: String(t.bytes), postIds: candidatePostIds(t.text), text: t.text };
    });
}
