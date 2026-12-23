/**
 * #2572 — card indexing is bounded, single-flight and off the search answer's critical path (#2572).
 *
 * The regression these pin:
 *   C1  concurrent searches join ONE card batch instead of embedding the same cards twice;
 *   C2  background indexing is small-chunked, yields between chunks, and leaves stale counts explicit;
 *   C3  a deleted row is dropped, and a changed card is re-embedded with the current hash (its old row stays
 *       only as a stale, rankable row until then);
 *   C4  a model change or dimension mismatch refuses the batch and writes nothing;
 *   C5  a card edited while its old text is embedding is NOT overwritten by the old vector: the new text
 *       is embedded on the next chunk and the file ends with the current hash;
 *   C6  a failed batch is reported, leaves no unhandled rejection, and a later call recovers;
 *   C7  the file is replaced/written atomically and an external rewrite is detected by the next read.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCardIndexer } from '../core/card-index.mjs';
import { planIndexUpdate, cardText, contentHash } from '../core/semantic-search.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'card-index-2572-'));
const card = (id, title, description = '') => ({ id, title, description });
const vec = (text) => {
  const t = String(text).toLowerCase();
  return /deploy/.test(t) ? [1, 0, 0] : /gate/.test(t) ? [0, 1, 0] : [0, 0, 1];
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function makeIndexer({ dir, docsRef, embed, maxEmbed = 2, maxEmbedChars = undefined, restMs = 25, model = 'fake', timeoutMs = 1000, log = () => {} }) {
  return createCardIndexer({
    file: path.join(dir, 'search-index.jsonl'),
    model: typeof model === 'function' ? model : () => model,
    embed,
    snapshot: async () => ({ docs: typeof docsRef === 'function' ? docsRef() : docsRef }),
    maxEmbed, maxEmbedChars, restMs, timeoutMs, log,
  });
}
const writeIndex = (dir, rows, model = 'fake', dims = 3) => {
  const file = path.join(dir, 'search-index.jsonl');
  fs.writeFileSync(file, [JSON.stringify({ generation: { model, dims, textShape: '# title\n\nbody', builtAt: '2026-01-01T00:00:00.000Z' } }),
    ...rows.map((r) => JSON.stringify(r))].join('\n') + '\n');
  return file;
};

test('#2572 C1 concurrent callers share one batch; every card is embedded once', async () => {
  const dir = tmp();
  try {
    const docs = Array.from({ length: 6 }, (_, i) => card(`c${i}`, i % 2 ? 'gate' : 'deploy', `body ${i}`));
    const calls = [];
    let gate = deferred();
    const embed = async (texts) => {
      calls.push(texts.slice());
      if (calls.length === 1) await gate.promise;
      return texts.map(vec);
    };
    const ix = makeIndexer({ dir, docsRef: docs, embed, maxEmbed: 2, restMs: 30 });
    const a = ix.advance();
    const b = ix.advance();
    const c = ix.advance();
    await sleep(5);
    assert.equal(calls.length, 1, 'three concurrent searches sent one card batch, not three');
    assert.equal(calls[0].length, 2, 'the batch is bounded by maxEmbed');
    gate.resolve();
    const [ra, rb, rc] = await Promise.all([a, b, c]);
    for (const r of [ra, rb, rc]) {
      assert.equal(r.ok, true, JSON.stringify(r.error ?? r));
      assert.equal(r.embedded, 2);
    }
    assert.equal(ra.batches, rb.batches, 'all waiters observed the same batch');
    await ix.idle();
    assert.equal(calls.length, 3, 'six cards / two per batch = three embedder calls');
    const seen = calls.flat();
    assert.equal(seen.length, 6);
    assert.equal(new Set(seen).size, 6, 'no card text was embedded twice');
    assert.equal(ix.read().rows.length, 6);
    assert.equal(ix.status().pending, 0);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')), [], 'atomic write left no temp file');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2572 C2 indexing is backgrounded in small chunks and reports pending explicitly', async () => {
  const dir = tmp();
  try {
    const docs = Array.from({ length: 5 }, (_, i) => card(`c${i}`, i % 2 ? 'gate' : 'deploy', 'x'.repeat(100)));
    const calls = [];
    const embed = async (texts) => { calls.push(texts.slice()); return texts.map(vec); };
    const ix = makeIndexer({ dir, docsRef: docs, embed, maxEmbed: 2, restMs: 60 });
    const first = await ix.advance();
    assert.equal(first.ok, true);
    assert.equal(first.embedded, 2);
    assert.equal(first.pending, 3, 'the first answer is told exactly how many documents remain pending');
    assert.equal(first.more, true);
    assert.equal(calls.length, 1, 'only one small chunk ran before the first answer');
    assert.equal(ix.read().rows.length, 2, 'the index holds only what was actually embedded');
    const plan = planIndexUpdate(docs, ix.read().rows, { maxEmbed: 2 });
    assert.deepEqual(plan.coverage, { indexed: 2, total: 5, stale: 3 });
    // During the rest the next chunk has not been sent; a later caller can ask for progress.
    await sleep(15);
    assert.equal(calls.length, 1, 'the worker rests between chunks so other embed calls can interleave');
    await ix.idle();
    assert.equal(calls.length, 3, 'the background worker drained the remaining three cards in chunks');
    assert.equal(ix.read().rows.length, 5);
    assert.equal(ix.status().pending, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2572 C3 a deleted row is dropped and updated text is re-embedded with the current hash', async () => {
  const dir = tmp();
  try {
    const keep = card('keep', 'gate', 'still here');
    const changed = card('edit', 'deploy', 'old words');
    const gone = card('gone', 'deploy', 'deleted');
    writeIndex(dir, [
      { id: 'keep', hash: contentHash(cardText(keep)), vec: [0, 1, 0] },
      { id: 'edit', hash: contentHash(cardText(changed)), vec: [1, 0, 0] },
      { id: 'gone', hash: contentHash(cardText(gone)), vec: [1, 0, 0] },
    ]);
    const edited = card('edit', 'deploy', 'new words');
    const docs = [keep, edited];
    const calls = [];
    const embed = async (texts) => { calls.push(texts.slice()); return texts.map(vec); };
    const ix = makeIndexer({ dir, docsRef: docs, embed, maxEmbed: 8, restMs: 0 });
    const out = await ix.advance();
    assert.equal(out.ok, true);
    assert.deepEqual(calls, [[cardText(edited)]], 'only the changed card was embedded; keep was reused');
    const rows = ix.read().rows;
    assert.deepEqual(rows.map((r) => r.id).sort(), ['edit', 'keep']);
    assert.equal(rows.find((r) => r.id === 'edit').hash, contentHash(cardText(edited)), 'row carries the new hash');
    assert.equal(rows.find((r) => r.id === 'gone'), undefined, 'deleted row was dropped');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2572 C4 dimension mismatch and model change refuse the batch and do not write the index', async () => {
  const dir = tmp();
  try {
    const docs = [card('a', 'deploy', 'one'), card('b', 'gate', 'two')];
    const file = writeIndex(dir, [{ id: 'a', hash: contentHash(cardText(docs[0])), vec: [1, 0, 0] }], 'fake', 3);
    const before = fs.readFileSync(file);
    const ixBadDim = makeIndexer({ dir, docsRef: docs, embed: async (texts) => texts.map(() => [1, 0]), maxEmbed: 8 });
    const bad = await ixBadDim.advance();
    assert.equal(bad.ok, false);
    assert.match(bad.error.message, /generation mismatch/);
    assert.match(bad.error.message, /Delete/);
    assert.deepEqual(fs.readFileSync(file), before, 'a wrong-dimension batch never rewrites the index');

    let model = 'm1';
    const ixModel = makeIndexer({
      dir: path.join(dir, 'm'), docsRef: docs, model: () => model,
      embed: async (texts) => texts.map(() => [1, 0, 0]), maxEmbed: 8,
    });
    fs.mkdirSync(path.join(dir, 'm'));
    const inFlight = deferred();
    const started = deferred();
    const ixGate = makeIndexer({
      dir: path.join(dir, 'm'), docsRef: docs, model: () => model,
      embed: async (texts) => { started.resolve(); await inFlight.promise; return texts.map(() => [1, 0, 0]); },
    });
    const p = ixGate.advance();
    await started.promise;
    model = 'm2';
    inFlight.resolve();
    const changed = await p;
    assert.equal(changed.ok, false);
    assert.match(changed.error.message, /model changed/);
    assert.equal(fs.existsSync(path.join(dir, 'm', 'search-index.jsonl')), false, 'old model vector is never stored under the new model');
    // A new attempt under m2 works.
    const retry = await ixModel.advance();
    assert.equal(retry.ok, true, JSON.stringify(retry.error ?? retry));
    await ixModel.idle();
    assert.equal(ixModel.read().generation.model, 'm2');
    assert.equal(ixModel.read().rows.length, 2);

    // A brand-new index is not created under card dimensions that disagree with the question's dimensions.
    const dirDims = path.join(dir, 'dims');
    fs.mkdirSync(dirDims);
    const ixDims = makeIndexer({ dir: dirDims, docsRef: docs, embed: async (texts) => texts.map(() => [1, 0]), maxEmbed: 8 });
    const mismatch = await ixDims.advance({ expectedDims: 3 });
    assert.equal(mismatch.ok, false);
    assert.match(mismatch.error.message, /generation mismatch/);
    assert.equal(fs.existsSync(path.join(dirDims, 'search-index.jsonl')), false, 'no generation was written from disagreeing question/card dimensions');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2572 C5 an edit during embedding is not overwritten by the stale vector', async () => {
  const dir = tmp();
  try {
    const v1 = card('card', 'deploy', 'first version');
    const v2 = card('card', 'deploy', 'second version');
    let current = [v1];
    const calls = [];
    const started = deferred();
    const release = deferred();
    const embed = async (texts) => {
      calls.push(texts.slice());
      if (calls.length === 1) { started.resolve(); await release.promise; }
      return texts.map((t) => (/second/.test(t) ? [0, 0, 1] : [1, 0, 0]));
    };
    const ix = makeIndexer({ dir, docsRef: () => current, embed, maxEmbed: 8, restMs: 0 });
    const p = ix.advance();
    await started.promise;
    current = [v2];   // a concurrent PATCH lands while the old text is in the embedder
    release.resolve();
    const first = await p;
    assert.equal(first.ok, true);
    assert.equal(first.embedded, 1);
    assert.equal(first.accepted, 0, 'the vector for the superseded text was not accepted into the index');
    assert.equal(first.pending, 1, 'the new text is explicitly pending');
    assert.equal(first.more, true);
    await ix.idle();
    assert.equal(calls.length, 2, 'the new text was embedded in the next chunk');
    assert.equal(calls[1][0], cardText(v2));
    const rows = ix.read().rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hash, contentHash(cardText(v2)), 'the final row carries the edited text hash');
    assert.deepEqual(rows[0].vec, [0, 0, 1], 'and the edited text vector, not the stale one');
    const persisted = fs.readFileSync(path.join(dir, 'search-index.jsonl'), 'utf8').trim().split('\n').slice(1).map(JSON.parse);
    assert.deepEqual(persisted.map((r) => r.hash), [contentHash(cardText(v2))]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2572 C6 a failed batch writes nothing, does not reject callers unhandled, and the next call recovers', async () => {
  const dir = tmp();
  try {
    const docs = [card('a', 'deploy', 'one'), card('b', 'gate', 'two')];
    let fail = true;
    const logs = [];
    const ix = makeIndexer({
      dir, docsRef: docs, maxEmbed: 8, log: (m) => logs.push(m),
      embed: async (texts) => { if (fail) throw new Error('embedder answered 500'); return texts.map(vec); },
    });
    const bad = await ix.advance();
    assert.equal(bad.ok, false);
    assert.match(bad.error.message, /answered 500/);
    assert.equal(ix.status().lastError, 'embedder answered 500');
    assert.equal(fs.existsSync(path.join(dir, 'search-index.jsonl')), false, 'failed batch wrote no index');
    fail = false;
    const good = await ix.advance();
    assert.equal(good.ok, true);
    assert.equal(ix.status().lastError, null);
    await ix.idle();
    assert.equal(ix.read().rows.length, 2);
    assert.equal(logs.length, 0, 'the caller that awaited the batch got the error; nothing was detached');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2572 C8 source rows are retained unranked while the executor is unavailable, then re-verified when it returns', async () => {
  const dir = tmp();
  try {
    const cardDoc = card('card', 'deploy', 'one');
    const sourceId = 'https://scrumboard.local/source/s1';
    const source = { id: sourceId, kind: 'source', title: 'alpha', description: 'gamma' };
    writeIndex(dir, [
      { id: 'card', hash: contentHash(cardText(cardDoc)), vec: [1, 0, 0] },
      { id: sourceId, hash: contentHash(cardText(source)), vec: [0, 0, 1] },
    ]);
    let state = { docs: [cardDoc], retain: true };
    const calls = [];
    const ix = createCardIndexer({
      file: path.join(dir, 'search-index.jsonl'), model: () => 'fake',
      embed: async (texts) => { calls.push(texts.slice()); return texts.map(vec); },
      snapshot: async () => ({ docs: state.docs, retainRow: () => state.retain }),
      maxEmbed: 8, restMs: 0,
    });
    const kept = await ix.advance();
    assert.equal(kept.ok, true);
    assert.equal(calls.length, 0, 'nothing re-embedded while unavailable');
    assert.deepEqual(ix.read().rows.map((r) => r.id).sort(), ['card', sourceId].sort(), 'source row retained');
    const changed = { ...source, description: 'beta' };
    state = { docs: [cardDoc, changed], retain: false };
    const refill = await ix.advance();
    assert.equal(refill.ok, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], [cardText(changed)], 'only the changed Source text is embedded');
    assert.equal(ix.read().rows.find((r) => r.id === sourceId).hash, contentHash(cardText(changed)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2572 C7 an external index replacement is read again, not served from the in-memory copy', async () => {
  const dir = tmp();
  try {
    const docs = [card('a', 'deploy', 'one')];
    const calls = [];
    const ix = makeIndexer({ dir, docsRef: docs, embed: async (texts) => { calls.push(texts); return texts.map(vec); }, maxEmbed: 8 });
    await ix.advance();
    const id = 'a';
    const hash = contentHash(cardText(docs[0]));
    const file = path.join(dir, 'search-index.jsonl');
    const swapped = [JSON.stringify({ generation: { model: 'fake', dims: 3, textShape: '# title\n\nbody', builtAt: '2026-01-01T00:00:00.000Z' } }),
      JSON.stringify({ id, hash, vec: [0, 9, 0] })].join('\n') + '\n';
    const tmpFile = `${file}.swap`;
    fs.writeFileSync(tmpFile, swapped);
    fs.renameSync(tmpFile, file);
    const r = await ix.advance();
    assert.equal(r.ok, true);
    assert.equal(calls.length, 1, 'replacement matches the card hash, so nothing is re-embedded');
    assert.deepEqual(ix.read().rows[0].vec, [0, 9, 0], 'the next read sees the replaced row');
    assert.equal(ix.read().rows[0].hash, hash);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2572 C9 the default chunk cap is 6,000 chars, so a longest-size card goes alone', async () => {
  const dir = tmp();
  try {
    const big = card('big', 'Big', 'x'.repeat(6000));   // cardText caps at MAX_TEXT_CHARS = 6000
    const small = card('small', 'Small', 'tiny');
    const calls = [];
    const ix = makeIndexer({ dir, docsRef: [big, small], embed: async (texts) => { calls.push(texts.slice()); return texts.map(vec); }, maxEmbed: 8, restMs: 0 });
    await ix.advance();
    assert.equal(calls[0].length, 1, 'the 6,000-char card was sent alone');
    assert.equal(calls[0][0].length, 6000);
    await ix.idle();
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], [cardText(small)]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
