/**
 * #2418 — D7's baseline for the link proposer: plain BM25 over the board's cards, top-1 per claim, and nothing shown when
 * the best score is under the threshold (the same abstention rule the proposer gets: one number, tuned on the tuning
 * source, committed before scoring). Deliberately ordinary: lowercase word tokens, Okapi BM25 with k1 = 1.2, b = 0.75,
 * no stemming, no stopword list (IDF does that job), ties broken on the lower shortId so the same inputs give the same run.
 */
const tokens = (text) => String(text ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? [];

/** Every card's BM25 score for one query, best first (ties: lower shortId first). */
export function bm25Scores(query, cards, { k1 = 1.2, b = 0.75 } = {}) {
  const docs = cards.map((c) => ({ shortId: Number(c.shortId), toks: tokens(c.text) }));
  const N = docs.length;
  const avgdl = docs.reduce((t, d) => t + d.toks.length, 0) / (N || 1) || 1;
  const df = new Map();
  for (const d of docs) for (const t of new Set(d.toks)) df.set(t, (df.get(t) ?? 0) + 1);
  const q = [...new Set(tokens(query))];
  return docs.map((d) => {
    const tf = new Map(); for (const t of d.toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    let score = 0;
    for (const t of q) {
      const f = tf.get(t); if (!f) continue;
      const n = df.get(t);
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      score += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.toks.length) / avgdl));
    }
    return { shortId: d.shortId, score };
  }).sort((x, y) => y.score - x.score || x.shortId - y.shortId);
}

/** A run file (see core/link-scoring.mjs): each claim shows its single best card, or nothing under minScore. */
export function bm25Run({ source, claims, cards, minScore, k1, b }) {
  if (!Number.isFinite(minScore)) throw new Error('bm25Run needs minScore: the abstention threshold is config, never a hidden default');
  const shown = [];
  for (const c of claims) {
    const [best] = bm25Scores(c.text, cards, { k1, b });
    if (best && best.score > 0 && best.score >= minScore) shown.push({ claim: c.claim, card: best.shortId, score: Number(best.score.toFixed(6)) });
  }
  return { source, system: 'bm25', minScore, claims: claims.map((c) => c.claim), shown };
}
