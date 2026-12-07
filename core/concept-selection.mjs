/**
 * #2278 GRAPH mode, step 1 of the consolidation pass: SELECTION. A model reads a source's extracted claims and names the
 * terms of art the source teaches, citing one claim for each; CODE then checks that the term is really in that claim (its
 * span, or its subject/object slug, as whole words). Every span written is one the extractor already verified verbatim
 * against the source. A cited span is only CONTEXT ("mentioned here"): a blind 20 found 11 cited spans were mentions,
 * benefits or another term's definition. A DEFINITION is written only from a `definition` claim whose subject is the term
 * (definingSpan), and is otherwise absent.
 *
 * Why claims and not the source text: the playlist alone is 535k chars, and the claims carry verified spans. Why a model at
 * all: 801 concepts are the subject of a `definition` claim and only 25/35 taught concepts are among them, and 5 taught
 * concepts exist only inside phrase-concepts (`a-strict-principle-of-least-privilege-…`), which only a reader can cut out.
 *
 * What code does NOT check: whether a cited term is a term of art. A generic word with a real citation passes. That is the
 * model's judgment, and the card's blind precision sample is what measures it.
 */
import { ZDR_PROVIDER, WINDOW_MAX_TOKENS, RETRY_REASONING, createLimiter } from './knowledge-extraction.mjs';
import { slugOf, foldSlug } from './concept-consolidation.mjs';

const CONCEPT = 'https://scrumboard.local/concept/';
/**
 * A batch's user message stays under this many characters of claim lines. Measured on 7 sources against 35 taught concepts:
 * 24,000 found 25/35 among 510 selected terms, 8,000 found 29/35 among 862. A term named once deep in a long batch loses out.
 */
export const SELECTION_BATCH_CHARS = 8_000;

const rawSlug = (v) => { const s = String(v ?? ''); return s.startsWith(CONCEPT) ? s.slice(CONCEPT.length) : s; };
const slugify = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** A source's claims as numbered lines: "[n] subject → object: gist". */
export function claimLines(claims) {
  return claims.map((c, n) => {
    const subject = rawSlug(c.triple?.subject); const object = rawSlug(c.triple?.object);
    const gist = typeof c.gist === 'string' && c.gist.trim() ? c.gist.trim() : String(c.span ?? '');
    return { n, subject, object, type: c.type ?? null, span: String(c.span ?? ''), passage: c.passage ?? null, text: `[${n}] ${subject} → ${object}: ${gist}` };
  });
}

/** Lines split under a character budget, in order, never splitting a line (a line longer than the budget goes alone). */
export function selectionBatches(lines, maxChars = SELECTION_BATCH_CHARS) {
  const out = []; let cur = []; let size = 0;
  for (const l of lines) {
    const len = l.text.length + 1;
    if (cur.length && size + len > maxChars) { out.push(cur); cur = []; size = 0; }
    cur.push(l); size += len;
  }
  if (cur.length) out.push(cur);
  return out;
}

const SYSTEM = 'You read the claims extracted from ONE source and pick out its TERMS OF ART: the named ideas, methods, '
  + 'components and techniques the source teaches or relies on, that a reader of this field would look up by name. '
  + 'Not generic words (we, user, model, system, task, data), not people or products unless the source teaches them as a '
  + 'concept, not whole sentences. A term may be a phrase INSIDE a longer subject or object. For each term, cite the ONE '
  + 'claim number whose text shows what the term means; the term must appear in that claim word for word. '
  + 'Return {"terms": [{"term": "...", "claim": n}]}. Fewer, real terms beat many.';
const SCHEMA = { type: 'object', additionalProperties: false, required: ['terms'], properties: { terms: { type: 'array', items: {
  type: 'object', additionalProperties: false, required: ['term', 'claim'], properties: { term: { type: 'string' }, claim: { type: 'integer' } } } } } };

/** The request for one batch: the extractor's provider settings and output cap, plus `override` (a retry's reasoning). */
export function selectionRequest(lines, modelKey, override = null) {
  return {
    model: modelKey, provider: { ...ZDR_PROVIDER }, max_tokens: WINDOW_MAX_TOKENS, ...(override ?? {}),
    messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: lines.map((l) => l.text).join('\n') }],
    response_format: { type: 'json_schema', json_schema: { name: 'terms', strict: true, schema: SCHEMA } },
  };
}

/** Does `slug` occur as whole words in `hay` (a slug), each window folded the same way? */
function containsWords(hay, slug) {
  const words = hay.split('-').filter(Boolean); const k = slug.split('-').length;
  for (let i = 0; i + k <= words.length; i += 1) if (foldSlug(words.slice(i, i + k).join('-')) === slug) return true;
  return false;
}

/** Check one citation: the term, folded, is in claim `claim`'s span or its subject/object slug as whole words. */
export function verifyTerm(term, claim, lines) {
  const slug = slugOf(String(term ?? ''));
  if (!slug) return { reason: 'empty term' };
  const line = Number.isInteger(claim) ? lines[claim] : undefined;
  if (!line) return { reason: `no claim ${JSON.stringify(claim)} in this source` };
  if (![slugify(line.span), line.subject, line.object].some((h) => containsWords(h, slug))) {
    return { reason: `"${slug}" is not in claim ${claim}'s span or slugs` };
  }
  return { slug, span: line.span, passage: line.passage, claim };
}

/** A span of at least this many words can define a term; shorter ones are headings, scores and fragments. */
export const MIN_DEFINITION_WORDS = 4;
const wordCount = (s) => (String(s).match(/[A-Za-z]{2,}/g) ?? []).length;

/**
 * What `slug` is written with. `definition`: the span of a `definition` claim whose SUBJECT is the term, the cited one if it
 * qualifies, else the longest; otherwise null. `context`: the cited span if it has MIN_DEFINITION_WORDS words, else the
 * longest span containing the term as whole words; otherwise null. Why the subject test: a blind 20 found only 9 cited spans
 * defined their term (the rest were mentions, benefits, or ANOTHER term's definition, typed `definition` by the extractor);
 * the 5 that were `definition` claims about the term all did.
 */
export function definingSpan(slug, lines, cited) {
  const about = (l) => l.type === 'definition' && foldSlug(l.subject) === slug && wordCount(l.span) >= MIN_DEFINITION_WORDS;
  const longest = (xs) => [...xs].sort((a, b) => b.span.length - a.span.length)[0];
  const d = lines[cited] && about(lines[cited]) ? lines[cited] : longest(lines.filter(about));
  const c = lines[cited] && wordCount(lines[cited].span) >= MIN_DEFINITION_WORDS ? lines[cited]
    : longest(lines.filter((l) => wordCount(l.span) >= MIN_DEFINITION_WORDS && containsWords(slugify(l.span), slug)));
  return { definition: d?.span ?? null, definitionClaim: d?.n ?? null, context: c?.span ?? null, contextClaim: c?.n ?? null, passage: (d ?? c)?.passage ?? null };
}

const failed = (r) => !r || r.status !== 200 || r.finished === false || !Array.isArray(r.json?.terms);

/** Select a source's terms of art: one call per batch, ONE retry with reasoning off on a failure (#2276). */
/** Batches in flight at once (#2273's limiter). A serial typing run spent ~1.7 min per call; 4-way cut the wall time ~4x. */
export const CONSOLIDATION_CONCURRENCY = 4;

export async function selectTerms({ claims, model, modelKey, batchChars = SELECTION_BATCH_CHARS, concurrency = CONSOLIDATION_CONCURRENCY }) {
  const lines = claimLines(claims);
  const selected = new Map(); const rejected = []; let calls = 0; let failedBatches = 0;
  const limiter = createLimiter(concurrency); const batches = selectionBatches(lines, batchChars);
  const read = async (batch) => {
    const ask = async (override) => {
      calls += 1;
      try { return await model.send(selectionRequest(batch, modelKey, override)); } catch { return null; }
    };
    const res = await ask(null);
    return failed(res) ? ask(RETRY_REASONING) : res;
  };
  // answers are read back in BATCH order, so "the first verified citation wins" never depends on which call finished first
  const answers = await Promise.all(batches.map((b) => limiter.run(() => read(b))));
  for (const res of answers) {
    if (failed(res)) { failedBatches += 1; continue; }
    for (const { term, claim } of res.json.terms) {
      const v = verifyTerm(term, claim, lines);
      if (!v.slug) { rejected.push({ term, claim, reason: v.reason }); continue; }
      if (!selected.has(v.slug)) selected.set(v.slug, { ...v, ...definingSpan(v.slug, lines, v.claim), cited: v.claim });
    }
  }
  return { selected, rejected, calls, failedBatches, batches: batches.length };
}
