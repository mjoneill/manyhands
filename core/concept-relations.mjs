/**
 * #2278 GRAPH mode, steps 3–4 of the consolidation pass: embeddings PROPOSE pairs of selected terms (across sources, or a
 * term and a card keyword), and a model TYPES each pair with a veto. Only four labels are ever written: exactMatch,
 * broader, narrower. `partOf`, `sibling` and `none` are written nowhere, and anything unparseable or unverified counts as
 * `none`, because a wrong link is worse than a missing one (the card's precision bar is 80%).
 *
 * Why the veto and the typing (a hand check of 40 prototype pairs at cosine >= 0.85): about 9 were wrong, mostly siblings
 * (gpt-4o vs gpt-4) and card keywords that mean something else on the board (`test`, `trip`), and of the 31 real ones only
 * about 10 were same-as. So a card keyword reaches the model with its card's own title and opening text, and every kept
 * label must quote its evidence word for word from one of the two definitions shown.
 *
 * Embeddings are computed by the caller (local, free) and passed in as unit vectors; nothing here writes to the graph.
 */
import { ZDR_PROVIDER, WINDOW_MAX_TOKENS, RETRY_REASONING, createLimiter } from './knowledge-extraction.mjs';
import { foldSlug } from './concept-consolidation.mjs';

export const LABELS = Object.freeze(['exactMatch', 'broader', 'narrower', 'partOf', 'sibling', 'none']);
/**
 * partOf stays a label the model may answer but is not written: a blind 40 judged 3 of 7 kept partOf relations real, and
 * the other 4 were siblings ("tool" part of "tool-centric-agent"). A link the model reads as "related through a part".
 */
export const WRITTEN_LABELS = Object.freeze(new Set(['exactMatch', 'broader', 'narrower']));
export const CANDIDATE_THRESHOLD = 0.80;
export const MAX_PAIRS_PER_TERM = 5;
export const TYPING_BATCH = 40;

const dot = (u, v) => { let s = 0; for (let i = 0; i < u.length; i += 1) s += u[i] * v[i]; return s; };

/**
 * Pairs of items whose (unit) vectors have cosine >= threshold, never two items from the same source, never two keywords,
 * never the same folded slug (that is an alias, settled deterministically). Strongest first; each item in at most
 * maxPerTerm pairs. Within a pair, `a` is the item that came first in the input.
 */
export function candidatePairs(items, { threshold = CANDIDATE_THRESHOLD, maxPerTerm = MAX_PAIRS_PER_TERM } = {}) {
  const all = [];
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const a = items[i]; const b = items[j];
      if (a.source === b.source || foldSlug(a.slug) === foldSlug(b.slug) || (a.kind === 'keyword' && b.kind === 'keyword')
        || (a.partnerOnly && b.partnerOnly)) continue;   // concepts already in the graph: this pass links TO them, never between them
      const cosine = dot(a.vec, b.vec);
      if (cosine >= threshold) all.push({ a, b, cosine });
    }
  }
  all.sort((x, y) => y.cosine - x.cosine);
  const used = new Map(); const out = [];
  for (const p of all) {
    if ((used.get(p.a.key) ?? 0) >= maxPerTerm || (used.get(p.b.key) ?? 0) >= maxPerTerm) continue;
    used.set(p.a.key, (used.get(p.a.key) ?? 0) + 1); used.set(p.b.key, (used.get(p.b.key) ?? 0) + 1);
    out.push(p);
  }
  return out;
}

const SYSTEM = 'Each numbered line pairs two terms, A and B, each with the text that defines it. Label how A relates to B: '
  + '"exactMatch" (the same idea under two names), "broader" (A is a more general idea that includes B), "narrower" (A is a '
  + 'specific kind of B), "partOf" (A is a component of B), "sibling" (related but distinct, e.g. two different products or '
  + 'two kinds of the same thing), or "none". When unsure, answer "none": a wrong link is worse than a missing one. A term '
  + 'that is a board keyword is shown with its cards: it means what THOSE CARDS mean by it, which is often not the word\'s '
  + 'general sense: a board names its own incidents, features and labels with ordinary words. If the cards use it in another '
  + 'sense, answer none. For every label except none, quote '
  + 'the evidence word for word from one of the two texts. Return {"relations": [{"pair": n, "label": "...", "evidence": "..."}]}.';
const SCHEMA = { type: 'object', additionalProperties: false, required: ['relations'], properties: { relations: { type: 'array', items: {
  type: 'object', additionalProperties: false, required: ['pair', 'label', 'evidence'],
  properties: { pair: { type: 'integer' }, label: { type: 'string', enum: [...LABELS] }, evidence: { type: 'string' } } } } } };

const line = (p, n) => `[${n}] A: ${p.a.slug} — "${p.a.definition}" | B: ${p.b.slug} — "${p.b.definition}"`;

/** One typing request over pairs numbered by their GLOBAL index in `pairs` (offset = the batch's first index). */
export function typingRequest(pairs, modelKey, { offset = 0, override = null } = {}) {
  return {
    model: modelKey, provider: { ...ZDR_PROVIDER }, max_tokens: WINDOW_MAX_TOKENS, ...(override ?? {}),
    messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: pairs.map((p, i) => line(p, offset + i)).join('\n') }],
    response_format: { type: 'json_schema', json_schema: { name: 'relations', strict: true, schema: SCHEMA } },
  };
}

const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** Keep a label only if it is one of the four written ones and its evidence is quoted from one of the pair's definitions. */
export function verifyRelation(rel, pairs) {
  const p = Number.isInteger(rel?.pair) ? pairs[rel.pair] : undefined;
  if (!p) return { reason: `no pair ${JSON.stringify(rel?.pair)}` };
  if (!LABELS.includes(rel.label)) return { reason: `unknown label ${JSON.stringify(rel.label)}` };
  if (!WRITTEN_LABELS.has(rel.label)) return { reason: `${rel.label} is not written` };
  const ev = squash(rel.evidence);
  if (ev.length < 8 || ![p.a.definition, p.b.definition].some((d) => squash(d).includes(ev))) {
    return { reason: 'evidence is not quoted word for word from either definition' };
  }
  return { pair: rel.pair, a: p.a, b: p.b, label: rel.label, evidence: ev, cosine: p.cosine };
}

const failed = (r) => !r || r.status !== 200 || r.finished === false || !Array.isArray(r.json?.relations);

/** Type every pair, in batches; ONE retry with reasoning off on a failed batch (#2276). Every pair ends up accounted for. */
/** Batches in flight at once (#2273's limiter): a serial run of 19 calls took 2,072 s. */
export const TYPING_CONCURRENCY = 4;

export async function typeRelations({ pairs, model, modelKey, batchSize = TYPING_BATCH, concurrency = TYPING_CONCURRENCY }) {
  const kept = []; const refused = []; let untouched = 0; let untyped = 0; let calls = 0; let failedBatches = 0;
  const limiter = createLimiter(concurrency); const offsets = [];
  for (let off = 0; off < pairs.length; off += batchSize) offsets.push(off);
  const read = async (off) => {
    const batch = pairs.slice(off, off + batchSize);
    const ask = async (override) => {
      calls += 1;
      try { return await model.send(typingRequest(batch, modelKey, { offset: off, override })); } catch { return null; }
    };
    const res = await ask(null);
    return failed(res) ? ask(RETRY_REASONING) : res;
  };
  // answers are read back in PAIR order, so what is kept, and in what order, never depends on which call finished first
  const answers = await Promise.all(offsets.map((off) => limiter.run(() => read(off))));
  for (const [i, res] of answers.entries()) {
    const off = offsets[i]; const batch = pairs.slice(off, off + batchSize);
    if (failed(res)) { failedBatches += 1; untyped += batch.length; continue; }
    const seen = new Set();
    for (const rel of res.json.relations) {
      if (!Number.isInteger(rel?.pair) || rel.pair < off || rel.pair >= off + batch.length || seen.has(rel.pair)) continue;
      seen.add(rel.pair);
      const v = verifyRelation(rel, pairs);
      if (v.label) kept.push(v); else refused.push({ ...rel, reason: v.reason });
    }
    untouched += batch.length - seen.size;
  }
  return { kept, refused, untouched, untyped, calls, failedBatches };
}
