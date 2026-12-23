/**
 * #2593 — one question, one embedding.
 *
 * The embedder answers one request at a time. One board search used to embed its question twice at once (the card
 * search and the door), and each of two seats asking the same question would embed it again. This keeps the question
 * vectors in memory so that:
 *   - concurrent requests for the same question share ONE embedder call;
 *   - each caller's timeout is its own: a shared request is given a long bounded lifetime, never the first caller's
 *     short budget, so a slower caller can still be answered after a quicker one has given up;
 *   - a repeat of a recent question is answered from the store without calling the embedder at all;
 *   - the store is bounded (`max` entries, least-recently-used leaves first) and nothing is written to disk;
 *   - a failed embedding is never kept. One that arrives after every caller has stopped waiting IS kept: the answer
 *     they got says to ask the same question again, so the next ask must find it instead of queueing a new request;
 *   - a change of the embedding model or an explicit clear empties the store and invalidates in-flight requests, so an
 *     old model's vector can never be stored under the new model even when responses finish out of order.
 *
 * No I/O here: `embed(texts, { timeoutMs })` is injected (the server passes embedTexts).
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 240_000;   // bounded background lifetime for the shared request itself

export function createQuestionVectors({ embed, model = () => 'default', max = 64, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
  if (typeof embed !== 'function') throw new Error('createQuestionVectors needs embed(texts, { timeoutMs })');
  if (!(max >= 1)) throw new Error('createQuestionVectors max must be a positive number');
  if (!(Number.isFinite(requestTimeoutMs) && requestTimeoutMs >= 1)) throw new Error('createQuestionVectors requestTimeoutMs must be a positive finite number');
  const cache = new Map();      // text -> Array vector, in least-recent first out order
  const inflight = new Map();   // text -> the one pending request for it
  const currentModel = () => (typeof model === 'function' ? model() : model);
  let seenModel = currentModel();
  let epoch = 0;               // bumped on model change / clear; a request from an older epoch is never stored

  function invalidate() { epoch++; cache.clear(); inflight.clear(); }
  function syncModel() {
    const m = currentModel();
    if (m !== seenModel) { seenModel = m; invalidate(); }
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
  function withinBudget(p, ms, text, { unref = false } = {}) {
    if (!Number.isFinite(ms)) return p;
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(timedOut(text, ms)), Math.max(1, ms));
      if (unref) timer.unref?.();
    });
    return Promise.race([p, late]).finally(() => clearTimeout(timer));
  }
  function sharedBudget(callerTimeoutMs) {
    // never inherit the first caller's short timeout; keep a long bounded lifetime, extended if a caller's own budget is longer
    return Number.isFinite(callerTimeoutMs) ? Math.max(requestTimeoutMs, callerTimeoutMs) : requestTimeoutMs;
  }

  /**
   * The vector of `text` (the embedder's own array). Concurrent calls for the same text share one embedder request; a hit in
   * the store answers at once. `timeoutMs` is this caller's wait only: a caller that gives up does not cancel a request
   * other callers are still waiting on, and a request that finishes later still fills the store, even
   * when every caller has gone. A request that never settles holds its question until `requestTimeoutMs`, then lets go.
   */
  async function get(text, { timeoutMs } = {}) {
    const q = String(text);
    syncModel();
    if (cache.has(q)) { const v = cache.get(q); return remember(q, v); }
    let shared = inflight.get(q);
    if (!shared) {
      const requestEpoch = epoch;
      const requestModel = seenModel;
      const budget = sharedBudget(timeoutMs);
      const work = Promise.resolve()
        .then(() => embed([q], { timeoutMs: budget }))
        .then((got) => {
          const first = Array.isArray(got) ? got[0] : got;
          if (!first || typeof first.length !== 'number' || first.length === 0) throw new Error('embedder returned no vector');
          const v = Array.isArray(first) ? first : Array.from(first);
          // Only a result of the current model and epoch is kept.
          if (requestEpoch === epoch && requestModel === currentModel()) return remember(q, v);
          return v;
        });
      const made = withinBudget(work, budget, q, { unref: true });
      inflight.set(q, made);
      const done = () => { if (inflight.get(q) === made) inflight.delete(q); };
      made.then(done, done);
      shared = made;
    }
    return withinBudget(shared, timeoutMs, q);
  }

  return {
    get,
    /** Forget every stored vector and every pending request (a model change, a test). */
    clear() { invalidate(); },
    size() { syncModel(); return cache.size; },
  };
}
