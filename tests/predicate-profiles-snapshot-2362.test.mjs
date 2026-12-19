/**
 * #2362 — the precomputed predicate profile is the PRODUCER for
 * /api/predicates?shapes=1 (ONE FACT ONE HOME, 9f3f7c06).
 *
 * The live per-request census is the bootstrap path only, and is NEVER consulted
 * once a snapshot exists. Objects come in THREE kinds — iri, literal, and the
 * RDF 1.2 triple term that broke the census for every predicate in #1846.
 * Measured, not asserted: scrum:withdrawnReifies' 1,109 objects are all triple
 * terms, and the live census 400s on the whole route because of them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withSnapshotShapes } from '../core/predicate-shapes.mjs';

const SNAP = {
  measuredAt: '2026-12-13T18:52:45.979553+00:00',
  commitSeq: '3:306644',
  predicates: {
    'scrum:column': {
      'scrum:Card': { triples: 2224, kinds: { iri: 2224, literal: 0, triple: 0 }, samples: [{ o: 'column:backlog' }], queryCount: 1398 },
      'schema:CreativeWork': { triples: 2224, kinds: { iri: 2224, literal: 0, triple: 0 }, samples: [{ o: 'column:backlog' }], queryCount: 1398 },
      'scrum:Apex': { triples: 7, kinds: { iri: 7, literal: 0, triple: 0 }, samples: [{ o: 'column:inbox' }], queryCount: 1398 },
    },
    'scrum:withdrawnReifies': {
      'scrum:Assertion': { triples: 1109, kinds: { iri: 0, literal: 0, triple: 1109 }, samples: [{ o: '<< card/1 scrum:status "done" >>' }], queryCount: 0 },
    },
    'scrum:neverUsed': {},
  },
};

test('#2362 one classifier: a mixed triple+literal snapshot row is mixed, not literal', () => {
  // shapeOf is #1846's single classifier; the snapshot converts its kinds
  // counters to (n, iris, triples) rather than carrying a second classifier.
  const snap = { measuredAt: 'x', commitSeq: 'x', predicates: {
    'scrum:mixedPred': { 'scrum:Card': { triples: 6, kinds: { iri: 0, literal: 2, triple: 4 }, samples: [], queryCount: 0 } },
  } };
  const out = withSnapshotShapes([], snap, { includeUnregistered: true });
  assert.equal(out[0].objectShape.shape, 'mixed');
  assert.equal(out[0].subjectShapes['scrum:Card'].shape, 'mixed');
});

test('#2362 withSnapshotShapes: class-keyed subjectShapes plus the per-predicate aggregate', () => {
  const out = withSnapshotShapes([{ name: 'scrum:column', definition: 'which lane a card is in' }], SNAP);
  assert.equal(out.length, 1);
  const col = out[0];
  assert.equal(col.objectShape.shape, 'iri');
  assert.equal(col.objectShape.observed, 4455, 'both Card and CreativeWork rows aggregate into one predicate');
  assert.equal(col.definition, 'which lane a card is in', 'the meaning survives');
  assert.deepEqual(col.subjectShapes['scrum:Card'], { shape: 'iri', observed: 2224, queryCount: 1398, sample: 'column:backlog' });
  assert.deepEqual(col.subjectShapes['schema:CreativeWork'], { shape: 'iri', observed: 2224, queryCount: 1398, sample: 'column:backlog' });
  assert.equal(col.measuredAt, SNAP.measuredAt, 'the stamps travel with the entry');
  assert.equal(col.commitSeq, SNAP.commitSeq);
});

test('#2362 the TRIPLE kind is served honestly — the #1846 predicate', () => {
  const out = withSnapshotShapes([], SNAP, { includeUnregistered: true });
  const wr = out.find((p) => p.name === 'scrum:withdrawnReifies');
  assert.ok(wr, 'the emitted, unregistered predicate is served');
  assert.equal(wr.objectShape.shape, 'triple');
  assert.equal(wr.registered, false);
  assert.match(wr.objectShape.means, /triple term/);
  assert.deepEqual(wr.subjectShapes['scrum:Assertion'], { shape: 'triple', observed: 1109, queryCount: 0, sample: '<< card/1 scrum:status "done" >>' });
});

test('#2362 absence is still NONE, not literal', () => {
  const out = withSnapshotShapes([{ name: 'scrum:neverUsed', definition: 'registered, no instances' }], SNAP);
  assert.equal(out[0].objectShape.shape, 'none');
  assert.equal(out[0].objectShape.sample, null);
  assert.equal(out[0].objectShape.observed, 0);
});

// ── the REST wiring: the endpoint serves the snapshot, and a broken one fails loud ──
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { startRestServer } from './helpers/harness.mjs';

const predSend = (w, route) => fetch(`${w.baseUrl}${route}`, { signal: AbortSignal.timeout(60000) });

async function snapshotWorld({ fileContent }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snap2362-'));
  const snapFile = path.join(dir, 'predicate-profiles.json');
  fs.writeFileSync(snapFile, fileContent);
  const w = await startRestServer({
    board: { cards: [], conversations: [], nextShortId: 1 },
    // NO executor URL at all: the census path would 503 SOURCE_UNAVAILABLE, so a
    // 200 here proves the snapshot was served and the census was never consulted
    env: { SCRUM_PREDICATE_PROFILES_FILE: snapFile },
  });
  w.snapFile = snapFile;
  w.tmpDir = dir;
  return w;
}

test('#2362 the endpoint serves the snapshot with stamps, never the census (no executor configured)', async () => {
  const w = await snapshotWorld({ fileContent: JSON.stringify({
    measuredAt: '2026-12-13T18:52:45.979553+00:00', commitSeq: '3:306644',
    predicates: { 'scrum:column': { 'scrum:Card': { triples: 2224, kinds: { iri: 2224, literal: 0, triple: 0 }, samples: [{ o: 'column:backlog' }], queryCount: 1398 } } },
  }) });
  try {
    const r = await predSend(w, '/api/predicates?name=scrum%3Acolumn&shapes=1');
    const j = await r.json();
    assert.equal(r.status, 200, JSON.stringify(j).slice(0, 300));
    assert.equal(j.length, 1);
    assert.equal(j[0].name, 'scrum:column');
    assert.equal(j[0].objectShape.shape, 'iri');
    assert.equal(j[0].objectShape.observed, 2224);
    assert.equal(j[0].measuredAt, '2026-12-13T18:52:45.979553+00:00');
    assert.equal(j[0].commitSeq, '3:306644');
    assert.deepEqual(j[0].subjectShapes['scrum:Card'], { shape: 'iri', observed: 2224, queryCount: 1398, sample: 'column:backlog' });
  } finally { await w.stop(); fs.rmSync(w.tmpDir, { recursive: true, force: true }); }
});

test('#2362 a corrupt snapshot FAILS LOUD (503), never silently falls back to the census', async () => {
  const w = await snapshotWorld({ fileContent: '{ not json' });
  try {
    const r = await predSend(w, '/api/predicates?name=scrum%3Acolumn&shapes=1');
    assert.equal(r.status, 503);
    const j = await r.json();
    assert.match(j.error, /unreadable/);
    assert.ok(j.code, 'a code is named');
    assert.match(j.means, /NOT returned/, 'a shapeless answer MUST not read as "no shape"');
  } finally { await w.stop(); fs.rmSync(w.tmpDir, { recursive: true, force: true }); }
});

test('#2362 no snapshot at all: the bootstrap census still fails loud rather than lie', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snap2362bs-'));
  const snapFile = path.join(dir, 'predicate-profiles.json'); // never written
  const w = await startRestServer({ board: { cards: [], conversations: [], nextShortId: 1 }, env: { SCRUM_PREDICATE_PROFILES_FILE: snapFile } });
  try {
    // no snapshot and no executor: the bootstrap census must fail loud (503 with a
    // means), never return a shapeless 200 that reads as "no shape"
    const r = await predSend(w, '/api/predicates?name=scrum%3Acolumn&shapes=1');
    assert.equal(r.status, 503);
    const j = await r.json();
    assert.ok(j.code, 'a code is named');
    assert.match(j.means, /NOT returned/, 'a shapeless answer MUST not read as "no shape"');
  } finally { await w.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── #2362 review: the snapshot write must be atomic (no 503 window) ──
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('#2362 the snapshot write is atomic: a failed write leaves the previous snapshot intact (no 503 window)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'snap-atomic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'predicate-profiles.json');
  const py = process.env.GRAPH_EXECUTOR_PYTHON || 'python3';
  const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'predicate-profiles.py');
  const runner = (payload) => `
import importlib.util, sys
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location('predicate_profiles', sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.write_snapshot(sys.argv[2], ${payload})
`;
  // 1) a good write lands complete and parseable
  execFileSync(py, ['-c', runner("{'measuredAt': 't1', 'commitSeq': 'c1', 'predicates': {}}"), scriptPath, out]);
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), { measuredAt: 't1', commitSeq: 'c1', predicates: {} });

  // 2) a write that raises during json.dump (object() is not serializable) must
  //    leave the OLD snapshot intact: a direct write would truncate the file and a
  //    live ?shapes=1 request would read half a JSON and answer 503.
  let threw = false;
  try {
    execFileSync(py, ['-c', runner("{'measuredAt': 't2', 'commitSeq': 'c2', 'predicates': {'bad': object()}}"), scriptPath, out], { stdio: 'pipe' });
  } catch { threw = true; }
  assert.equal(threw, true, 'the bad write fails');
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), { measuredAt: 't1', commitSeq: 'c1', predicates: {} }, 'the previous snapshot survives the failed write whole');
  assert.equal(fs.existsSync(out + '.tmp'), false, 'and no temp file is left behind');
});
