/**
 * #2572 — a graph question keeps its meaning half while a card-index chunk holds the embedder.
 *
 * One embedder request at a time (as Ollama answers). A 6 s card chunk is in flight when two plain-words graph questions
 * arrive. The door with `meaningWaitMs` wired to the card indexer waits up to 10 s for its question vector (claims
 * keep their own deadline) and answers by meaning; the same door without that wait gives up at its 5 s default and
 * says meaning could not be searched.
 *
 *   D1  a question started just after a 6 s chunk starts gets its meaning half (byMeaning true); the control at the old
 *       5 s budget times out.
 *   D2  meaningWaitMs is read at the vector request, after the claims read: a chunk that starts during the claims
 *       read still extends the vector's wait (and searched names it).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCardIndexer } from '../core/card-index.mjs';
import { createDoorService } from '../core/graph-door-service.mjs';

test('#2572 D1 a graph question started during a 6 s index chunk keeps its meaning half', { timeout: 30000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-index-2572-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // one embed request at a time, as Ollama does
  let chain = Promise.resolve();
  const serial = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };
  let chunkStarted;
  const started = new Promise((r) => { chunkStarted = r; });
  const embed = (texts) => serial(async () => {
    if (texts.every((x) => String(x).startsWith('# '))) {
      chunkStarted();
      await new Promise((r) => setTimeout(r, 6000));
    } else {
      await new Promise((r) => setTimeout(r, 30));
    }
    return texts.map(() => [1, 0, 0]);
  });
  const docs = [{ id: 'card-1', title: 'Alpha card', description: 'alpha words' }];
  const ix = createCardIndexer({
    file: path.join(dir, 'search-index.jsonl'), model: () => 'fake', embed,
    snapshot: async () => ({ docs }), maxEmbed: 8, maxEmbedChars: 6000, restMs: 0, timeoutMs: 30000, log: () => {},
  });
  const mkDoor = (name, extra = {}) => createDoorService({
    readClaims: async () => [], readTitles: async () => [], claimsVersion: async () => 'v1',
    embed, model: 'fake', indexFile: path.join(dir, `door-${name}.jsonl`), log: () => {}, ...extra,
  });
  const oneChunk = ix.advance();   // starts a 6 s card chunk
  await started;
  const withWait = mkDoor('wait', {
    meaningWaitMs: () => (ix.status().inFlight ? { ms: 10_000, why: 'a card-index chunk is holding the embedder' } : null),
  });
  const control = mkDoor('control');
  const asked = withWait.ask('what is alpha');
  await new Promise((r) => setTimeout(r, 150));
  const oldDefault = control.ask('what is alpha');
  const [a, b] = await Promise.all([asked, oldDefault]);
  assert.equal(a.available, true, JSON.stringify(a));
  assert.equal(a.searched.byMeaning, true, `the question kept its meaning half: ${JSON.stringify(a.searched)}`);
  assert.equal(a.searched.meaningUnavailable, undefined);
  assert.equal(a.searched.meaningWaitMs, 10_000);
  assert.match(a.searched.meaningWaitWhy ?? '', /card-index chunk/);
  assert.equal(b.searched.byMeaning, false, 'without the indexing wait, the 5 s default still times out');
  assert.match(b.searched.meaningUnavailable ?? '', /did not answer within 5000 ms/);
  assert.equal(b.searched.meaningWaitMs, undefined);
  await oneChunk;
  await ix.idle();
  await withWait.idle();
  await control.idle();
});

test('#2572 D2 meaningWaitMs is read at the vector request, so a chunk starting during the claims read still extends the wait', { timeout: 10000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-index-2572-d2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let reads = 0; let chunkRunning = false;
  const embed = async (texts) => { await new Promise((r) => setTimeout(r, 600)); return texts.map(() => [1, 0, 0]); };
  const svc = createDoorService({
    readClaims: async () => { await new Promise((r) => setTimeout(r, 100)); chunkRunning = true; return []; },
    readTitles: async () => [], claimsVersion: async () => 'v1',
    embed, model: 'fake', indexFile: path.join(dir, 'door.jsonl'), deadlineMs: 300, log: () => {},
    meaningWaitMs: () => { reads += 1; return chunkRunning ? { ms: 1500, why: 'a card-index chunk started during the claims read' } : null; },
  });
  const r = await svc.ask('what is alpha');
  assert.equal(reads, 1, 'meaningWaitMs was read once, at the vector request after the claims read');
  assert.equal(r.available, true, JSON.stringify(r));
  assert.equal(r.searched.byMeaning, true, JSON.stringify(r.searched));
  assert.equal(r.searched.meaningWaitMs, 1500);
  assert.match(r.searched.meaningWaitWhy ?? '', /started during the claims read/);
  assert.equal(r.searched.meaningUnavailable, undefined);
  await svc.idle();
});
