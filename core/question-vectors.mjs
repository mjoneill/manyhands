/**
 * #2593 — one question, one embedding.
 *
 * The embedder answers one request at a time. One board search used to embed its question twice at once (the card
 * search and the door), and each of two seats asking the same question would embed it again. This keeps the question
 * vectors in memory so that:
 *   - concurrent requests for the same question share ONE embedder call;
 *   - a repeat of a recent question is answered from the store without calling the embedder at all;
 *   - the store is bounded (`max` entries, least-recently-used leaves first) and nothing is written to disk;
 *   - a failed or timed-out embedding is never kept;
 *   - a change of the embedding model empties the store.
 *
 * No I/O here: `embed(texts, { timeoutMs })` is injected (the server passes embedTexts).
 */
export function createQuestionVectors({ embed, model = () => 'default', max = 64 } = {}) {
  if (typeof embed !== 'function') throw new Error('createQuestionVectors needs embed(texts, { timeoutMs })');
  if (!(max >= 1)) throw new Error('createQuestionVectors max must be a positive number');
  const cache = new Map();      // text -> Float32Array, in least-recent first out order
  const inflight = new Map();   // text -> the one pending embedder promise
  const currentModel = () => (typeof model === 'function' ? model() : model);
  let seenModel = currentModel();

  function syncModel() {
    const m = currentModel();
    if (m !== seenModel) { seenModel = m; cache.clear(); inflight.clear(); }
  }
  function remember(text, vector) {
    // a plain array: the search's cosine/rank require Array.isArray (a Float32Array is not one)
    const v = Array.isArray(vector) ? vector : Array.from(vector);
    cache.delete(text);
    cache.set(text, v);
    while (cache.size > max) cache.delete(cache.keys().next().value);
    return v;
  }
  const timedOut = (text, ms) => new Error(`embedder timed out after ${ms} ms on a batch of 1 text(s), ${String(text).length} chars`);
  function withinBudget(p, ms, text) {
    if (!Number.isFinite(ms)) return p;
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(timedOut(text, ms)), Math.max(1, ms)); });
    return Promise.race([p, late]).finally(() => clearTimeout(timer));
  }

  /**
   * The vector of `text` (the embedder's own array). Concurrent calls for the same text share one embedder request; a hit in
   * the store answers at once. `timeoutMs` is this caller's wait: a caller that gives up does not cancel a request
   * other callers are still waiting on, and a request that finishes later still fills the store.
   */
  async function get(text, { timeoutMs } = {}) {
    const q = String(text);
    syncModel();
    if (cache.has(q)) { const v = cache.get(q); return remember(q, v); }
    let p = inflight.get(q);
    if (!p) {
      p = Promise.resolve()
        .then(() => embed([q], Number.isFinite(timeoutMs) ? { timeoutMs } : undefined))
        .then((got) => {
          const first = Array.isArray(got) ? got[0] : got;
          if (!first || typeof first.length !== 'number' || first.length === 0) throw new Error('embedder returned no vector');
          return remember(q, first);
        });
      inflight.set(q, p);
      const done = () => { if (inflight.get(q) === p) inflight.delete(q); };
      p.then(done, done);
      p.catch(() => {});   // a caller that timed out may have left this promise behind; never unhandled
    }
    return withinBudget(p, timeoutMs, q);
  }

  return {
    get,
    /** Forget every stored vector and every pending request (a model change, a test). */
    clear() { cache.clear(); inflight.clear(); },
    size() { syncModel(); return cache.size; },
  };
}
