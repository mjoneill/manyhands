/**
 * #2572 — the card search index's update path.
 *
 * Before this module every `POST /api/search` embedded up to SEARCH_MAX_EMBED changed cards inline. Two concurrent
 * searches read the same index, planned the same changed cards, and both called the embedder (and both rewrote the
 * file); a large card batch also sat on the embedder while a graph question waited behind it. Here indexing is:
 *
 *   · SINGLE-FLIGHT — one worker owns batches and persistence. Callers that arrive while a batch is in flight join
 *     that batch's outcome; one card text is never embedded twice for two concurrent searches.
 *   · BOUNDED — a batch is capped by card count and characters (`maxEmbed`, `maxEmbedChars`: a chunk holds at most
 *     6,000 chars, so one long card goes alone), and the worker yields between batches (`restMs`) so a question's own
 *     embedding can get a turn.
 *   · BACKGROUND — a caller waits at most the current/next ONE batch; remaining pending cards continue after the
 *     answer, and every answer's caller computes pending/stale coverage from what is actually in the index.
 *   · HONEST — rows are persisted only for the current board text hash. A card edited or deleted while its old text
 *     is in the embedder has its stale result rejected; the next batch embeds the new text. An edited card keeps its
 *     old row only as a stale, rankable row (planIndexUpdate.staleRows), a deleted card's row is dropped, and pending
 *     documents stay visible in coverage.
 *   · GENERATION-SAFE — the file's generation (model + dimensions) is checked before writing. A dimension mismatch,
 *     malformed/mixed vector batch, or a model change during a request refuses/discards the batch without writing.
 *   · ATOMIC — writes go to a temp file and rename over the index, so readers never see a torn index; reads are
 *     keyed by device/inode/size/mtime/ctime (as #2412) and pick up an external replacement immediately.
 */
import fs from 'node:fs';
import {
  cardText, contentHash, planIndexUpdate, parseIndex, serializeIndex, TEXT_SHAPE,
} from './semantic-search.mjs';
import { job } from './freeze-watch.mjs';   // #2780

const DEFAULT_TIMEOUT_MS = 240_000;

function statKey(file, fsImpl) {
  try {
    const s = fsImpl.statSync(file, { bigint: true });
    return `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch { return null; }
}

function checkedVec(v, index) {
  if (!v || typeof v === 'string' || typeof v.length !== 'number' || v.length === 0) {
    throw new Error(`embedder returned no vector for batch item ${index}`);
  }
  const out = Array.isArray(v) ? v.slice() : Array.from(v);
  if (!out.every((x) => typeof x === 'number' && Number.isFinite(x))) {
    throw new Error(`embedder returned a non-finite vector for batch item ${index}`);
  }
  return out;
}

export function createCardIndexer({
  file, model, embed, snapshot,
  retainRow = () => false,
  maxEmbed = 8, maxEmbedChars = 6_000, restMs = 25,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fsImpl = fs, now = () => Date.now(), log = (m) => console.error(m),
} = {}) {
  if (typeof file !== 'string' || !file) throw new Error('createCardIndexer needs an index file path');
  if (typeof model !== 'function') throw new Error('createCardIndexer needs a model() function');
  if (typeof embed !== 'function') throw new Error('createCardIndexer needs an embed(texts, {timeoutMs}) function');
  if (typeof snapshot !== 'function') throw new Error('createCardIndexer needs a snapshot() function');
  if (!(maxEmbed >= 1)) throw new Error('createCardIndexer maxEmbed must be at least 1');
  if (!(maxEmbedChars >= 1)) throw new Error('createCardIndexer maxEmbedChars must be at least 1');
  if (!(restMs >= 0)) throw new Error('createCardIndexer restMs must be non-negative');

  let cached = null;          // { key, model, index }
  let running = false;        // the background loop is active or resting between chunks
  let loopPromise = null;
  let waiters = [];
  let pauseTimer = null;
  let pauseResolve = null;
  let stopRequested = false;
  let batches = 0;
  let lastError = null;
  let lastPending = null;
  let tmpSeq = 0;
  let expectedDims = null;

  const currentModel = () => model();
  const fileKey = () => statKey(file, fsImpl);
  const retained = (id, snap) => !!(snap?.retainRow ? snap.retainRow(id) : retainRow(id));

  function loadIndex() {
    const key = fileKey();
    const m = currentModel();
    if (cached && cached.key === key && cached.model === m) return cached.index;
    const index = job('card-index-read', () => parseIndex(key ? fsImpl.readFileSync(file, 'utf8') : '', { model: m, dims: null }));   // mismatch throws before any write
    cached = { key, model: m, index };
    return index;
  }

  function persist(generation, rows, modelAt) {
    const tmp = `${file}.tmp-${process.pid}-${++tmpSeq}`;
    const text = job('card-index-text', () => serializeIndex(generation, rows));
    try {
      job('card-index-write', () => { fsImpl.writeFileSync(tmp, text); fsImpl.renameSync(tmp, file); });
    } catch (e) {
      try { fsImpl.unlinkSync(tmp); } catch { /* nothing to remove */ }
      // A failed cache write costs re-embedding on a later process, never correctness of this process.
      log(`[#2572] search index not persisted (it costs re-embedding, not correctness): ${e?.message ?? e}`);
    }
    // Keep the in-memory rows even if the disk write failed: the answer that triggered this batch ranks what it embedded.
    cached = { key: fileKey(), model: modelAt, index: { generation, rows } };
  }

  async function runOneBatch() {
    try {
      const snap0 = await snapshot();
      const modelAt = currentModel();
      const idx = loadIndex();
      if (idx.generation && idx.generation.model !== modelAt) {
        throw new Error(`search index: generation mismatch — file is ${idx.generation.model}/${idx.generation.dims}, server runs ${modelAt}. Delete ${file} to rebuild.`);
      }
      const plan = planIndexUpdate(snap0.docs, idx.rows, { maxEmbed, maxEmbedChars });

      if (plan.toEmbed.length === 0) {
        // No vector work; still clean deleted/stale rows so coverage cannot point at rows that are not live.
        const live = new Map();
        for (const d of snap0.docs || []) if (d && d.id) live.set(d.id, contentHash(cardText(d)));
        const keep = new Set(plan.keep.map((r) => r.id));
        const nextRows = idx.rows.filter((r) => keep.has(r.id) || (live.get(r.id) === undefined && retained(r.id, snap0)));
        const changed = nextRows.length !== idx.rows.length || nextRows.some((r, i) => r !== idx.rows[i]);
        if (changed && idx.generation) persist(idx.generation, nextRows, modelAt);
        return { ok: true, didWork: changed, embedded: 0, accepted: 0, pending: 0, more: false, dims: idx.generation?.dims ?? null };
      }

      const batch = plan.toEmbed;
      let raw;
      try {
        raw = await embed(batch.map((t) => t.text), { timeoutMs });
      } catch (e) {
        return { ok: false, error: e };
      }
      if (!Array.isArray(raw) || raw.length !== batch.length) {
        return { ok: false, error: new Error(`embedder returned ${Array.isArray(raw) ? raw.length : typeof raw} vectors for a batch of ${batch.length}`) };
      }
      const vecs = raw.map((v, i) => checkedVec(v, i));
      const dims = vecs[0].length;
      for (const v of vecs) {
        if (v.length !== dims) return { ok: false, error: new Error(`embedder returned vectors of mixed dimensions (${dims} and ${v.length})`) };
      }
      const modelNow = currentModel();
      if (modelNow !== modelAt) {
        return { ok: false, error: new Error(`the embedding model changed during indexing (${modelAt} → ${modelNow}); the batch was discarded`) };
      }
      if (expectedDims !== null && expectedDims !== dims) {
        return { ok: false, error: new Error(`search index: generation mismatch — the embedder returned ${dims} dimensions for card texts but ${expectedDims} for the question, so no generation was written. Delete ${file} to rebuild.`) };
      }
      if (idx.generation) {
        if (idx.generation.model !== modelNow) {
          return { ok: false, error: new Error(`search index: generation mismatch — file is ${idx.generation.model}/${idx.generation.dims}, server runs ${modelNow}. Delete ${file} to rebuild.`) };
        }
        if (idx.generation.dims !== dims) {
          return { ok: false, error: new Error(`search index: generation mismatch — file is ${idx.generation.model}/${idx.generation.dims}, the embedder now returns ${dims} dimensions. Delete ${file} to rebuild.`) };
        }
      }

      // Re-read the world after the await: an edit, delete, new card, external index replacement, or model change can land.
      const snap1 = await snapshot();
      const latest = loadIndex();
      if (latest.generation) {
        if (latest.generation.model !== modelNow) {
          return { ok: false, error: new Error(`search index: generation mismatch — file is ${latest.generation.model}/${latest.generation.dims}, server runs ${modelNow}. Delete ${file} to rebuild.`) };
        }
        if (latest.generation.dims !== dims) {
          return { ok: false, error: new Error(`search index: generation mismatch — file is ${latest.generation.model}/${latest.generation.dims}, the embedder now returns ${dims} dimensions. Delete ${file} to rebuild.`) };
        }
      }
      const latestDocs = new Map();
      for (const d of snap1.docs || []) if (d && d.id) latestDocs.set(d.id, contentHash(cardText(d)));
      const nextMap = new Map(latest.rows.map((r) => [r.id, r]));
      for (const id of [...nextMap.keys()]) {
        const hash = latestDocs.get(id);
        if (hash === undefined) {
          if (!retained(id, snap1)) nextMap.delete(id);
        }
        // #2572 PO call: an edited card keeps its old row until the new text is embedded. It is ranked marked
        // stale (planIndexUpdate names it in staleRows), and coverage keeps reporting it pending.
      }
      const accepted = [];
      batch.forEach((t, i) => {
        if (latestDocs.get(t.id) !== t.hash) return;   // edited or deleted while embedding: reject the stale vector
        const have = nextMap.get(t.id);
        if (have && have.hash === t.hash) return;      // an external writer already landed this exact row
        const row = { id: t.id, hash: t.hash, vec: vecs[i] };
        nextMap.set(t.id, row);
        accepted.push(row);
      });
      const nextRows = [...nextMap.values()];
      const changed = nextRows.length !== latest.rows.length || nextRows.some((r, i) => r !== latest.rows[i]);
      let generation = latest.generation;
      if (!generation && accepted.length) generation = { model: modelNow, dims, textShape: TEXT_SHAPE, builtAt: new Date(now()).toISOString() };
      if (generation && (accepted.length || changed)) persist(generation, nextRows, modelNow);
      const post = planIndexUpdate(snap1.docs, nextRows, { maxEmbed, maxEmbedChars });
      return {
        ok: true, didWork: accepted.length > 0 || changed, embedded: batch.length, accepted: accepted.length,
        pending: post.coverage.stale, more: post.toEmbed.length > 0, dims,
      };
    } catch (e) {
      return { ok: false, error: e };
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => {
      pauseResolve = resolve;
      pauseTimer = setTimeout(() => { pauseTimer = null; pauseResolve = null; resolve(); }, ms);
    });
  }

  function startLoop() {
    if (running) return;
    running = true;
    stopRequested = false;
    loopPromise = (async () => {
      try {
        for (;;) {
          const outcome = await runOneBatch();
          batches += 1;
          if (outcome.ok) { lastError = null; lastPending = outcome.pending ?? null; }
          else { lastError = outcome.error?.message ?? String(outcome.error); lastPending = null; }
          const ready = waiters; waiters = [];
          for (const resolve of ready) resolve({ ...outcome, batches });
          if (!outcome.ok || !outcome.more || stopRequested) break;
          if (restMs > 0) await sleep(restMs);
          else await new Promise((r) => setTimeout(r, 0));
          if (stopRequested) break;
        }
      } finally {
        running = false;
        expectedDims = null;
        loopPromise = null;
        const ready = waiters; waiters = [];
        for (const resolve of ready) resolve({ ok: true, didWork: false, embedded: 0, accepted: 0, pending: lastPending, more: false, batches, stopped: stopRequested });
      }
    })();
  }

  /**
   * Join the current batch, or wait for the next one (at most one chunk), starting the background worker if needed.
   * `expectedDims` (the question vector's dimensions) is checked against the card batch before any generation is written.
   * Resolves with { ok, error?, embedded, accepted, pending, more, batches } — never rejects for an embed failure.
   */
  function advance({ expectedDims: wantDims = null } = {}) {
    if (wantDims !== null && Number.isInteger(wantDims) && wantDims > 0) expectedDims = wantDims;
    return new Promise((resolve) => {
      waiters.push(resolve);
      if (!running) startLoop();
    });
  }

  /** Start the background worker if it is idle, without waiting for a batch (#2572: a warm index answers at once). */
  function kick() { if (!running) startLoop(); }

  /**
   * Wait for the worker's current run (all pending chunks, resting between) to finish, at most timeoutMs; resolves on
   * timeout too. A caller that asked to wait reads the index as it stands afterwards (#2572 linker wait).
   */
  function drain({ timeoutMs = 0 } = {}) {
    if (!running) startLoop();
    if (!(timeoutMs > 0)) return Promise.resolve();
    const done = loopPromise;
    if (!done) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => { if (settled) return; settled = true; clearTimeout(timer); resolve(); };
      const timer = setTimeout(finish, timeoutMs);
      timer.unref?.();
      done.then(finish, finish);
    });
  }

  /** Current index snapshot (reloads if the file was replaced or the model changed). */
  function read() { return loadIndex(); }

  function status() {
    return { inFlight: running, batches, pending: lastPending, lastError };
  }

  async function idle() {
    while (running && loopPromise) await loopPromise;
  }

  function stop() {
    stopRequested = true;
    if (pauseTimer) { clearTimeout(pauseTimer); pauseTimer = null; }
    if (pauseResolve) { const r = pauseResolve; pauseResolve = null; r(); }
  }

  return { advance, kick, drain, read, status, idle, stop };
}
