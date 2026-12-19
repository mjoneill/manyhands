/**
 * #2362 slice 3 — graph_query explains a zero row result from the precomputed
 * predicate profile: a pattern that names a predicate which never occurs with
 * that subject class, or with that object kind, carries a `why` line naming
 * where it does occur and the form that works. No store query runs for this —
 * the snapshot in memory is the only source (#885).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { explainZero, triplePatternsOf } from '../core/predicate-shapes.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const SNAP = {
  measuredAt: '2026-12-19T11:49:07.839591+00:00',
  commitSeq: '3:351599',
  predicates: {
    'scrum:status': {
      'scrum:Blocker': { triples: 3, kinds: { iri: 0, literal: 3, triple: 0 }, samples: [{ o: 'cleared' }], queryCount: 12 },
      'scrum:Assertion': { triples: 5, kinds: { iri: 0, literal: 5, triple: 0 }, samples: [{ o: 'machine-extracted' }], queryCount: 4 },
    },
    'scrum:column': {
      'scrum:Card': { triples: 10, kinds: { iri: 10, literal: 0, triple: 0 }, samples: [{ o: 'column/done' }, { o: 'column/backlog' }], queryCount: 99 },
    },
    'scrum:note': {
      'scrum:Blocker': { triples: 4, kinds: { iri: 0, literal: 4, triple: 0 }, samples: [{ o: 'a note' }], queryCount: 2 },
    },
  },
};

test('#2362 slice 3 parses semicolon property lists and comma object lists', () => {
  const t = triplePatternsOf('SELECT ?c ?s WHERE { ?c a scrum:Card ; scrum:status ?s . ?c schema:name "a", "b" }');
  assert.ok(t.some((x) => x.p === 'a' && x.s === '?c' && x.o === 'scrum:Card'));
  assert.ok(t.some((x) => x.p === 'scrum:status' && x.s === '?c'));
  assert.ok(t.some((x) => x.p === 'schema:name' && x.o === '"a"'));
  assert.ok(t.some((x) => x.p === 'schema:name' && x.o === '"b"'));
});

test('#2362 slice 3 the Banana Test: status on a Card is explained, with scrum:column column:done', () => {
  const why = explainZero('SELECT ?c ?s WHERE { ?c a scrum:Card ; scrum:status "done" . }', SNAP);
  assert.match(why, /no scrum:Card has ever had scrum:status/);
  assert.match(why, /scrum:Blocker/);
  assert.match(why, /scrum:column column:done/);
});

test('#2362 slice 3 object kind: a literal where the profile shows an IRI is explained', () => {
  const why = explainZero('SELECT ?c WHERE { ?c scrum:column "done" . }', SNAP);
  assert.match(why, /scrum:column takes an IRI/);
  assert.match(why, /column:done/);
});

test('#2362 slice 3 no mismatch and no snapshot → no why is invented', () => {
  assert.equal(explainZero('SELECT ?c WHERE { ?c a scrum:Card ; scrum:column ?col . }', SNAP), null);
  assert.equal(explainZero('SELECT ?c WHERE { ?c scrum:status "done" . }', {}), null);
  assert.equal(explainZero('SELECT ?c WHERE { ?c a scrum:Card ; scrum:status "done" . }', null), null);
});

test('#2362 slice 3 never explains OPTIONAL, MINUS or FILTER NOT EXISTS patterns', () => {
  // these may legitimately match nothing; judging them would advise fixing a
  // pattern that was working as written (review 12-19).
  assert.equal(explainZero('SELECT ?c WHERE { ?c a scrum:Card . FILTER NOT EXISTS { ?c scrum:status "done" } }', SNAP), null);
  assert.equal(explainZero('SELECT ?c WHERE { ?c a scrum:Card . OPTIONAL { ?c scrum:status "done" } }', SNAP), null);
  assert.equal(explainZero('SELECT ?c WHERE { ?c a scrum:Card . MINUS { ?c scrum:status "done" } }', SNAP), null);
});

test('#2362 slice 3 UNION: class maps are per branch, and one clean branch silences the why', () => {
  // the second branch is valid, so the zero may come from it; say nothing.
  const clean = 'SELECT ?c WHERE { { ?c a scrum:Card ; scrum:status "done" } UNION { ?c a scrum:Blocker ; scrum:status "cleared" } }';
  assert.equal(explainZero(clean, SNAP), null);
  // both branches proven mismatched → both are named, and the Blocker row is not judged as a Card.
  const both = 'SELECT ?c WHERE { { ?c a scrum:Card ; scrum:status "done" } UNION { ?c a scrum:Card ; scrum:note ?n } }';
  const why = explainZero(both, SNAP);
  assert.match(why, /no scrum:Card has ever had scrum:status/);
  assert.match(why, /no scrum:Card has ever had scrum:note/);
  assert.doesNotMatch(why, /For a scrum:Blocker/);
});

// ── REST wiring: the live /api/graph answer carries why + whySource on a zero ──
async function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'why2362-'));
  const snapFile = path.join(dir, 'predicate-profiles.json');
  fs.writeFileSync(snapFile, JSON.stringify(SNAP));
  const srv = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_PREDICATE_PROFILES_FILE: snapFile } });
  return { srv, dir, snapFile };
}
const post = async (srv, body) => {
  const r = await fetch(`${srv.baseUrl}/api/graph`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

test('#2362 slice 3 LIVE: a zero-row SELECT carries why and the profile stamp; a true zero does not', async () => {
  const { srv, dir } = await world();
  try {
    const q = await post(srv, { query: 'SELECT ?c ?s WHERE { ?c a scrum:Card ; scrum:status "done" . }' });
    assert.equal(q.status, 200, JSON.stringify(q.body).slice(0, 300));
    assert.equal(q.body.rows.length, 0);
    assert.match(q.body.why, /no scrum:Card has ever had scrum:status/);
    assert.match(q.body.why, /scrum:column column:done/);
    assert.deepEqual(q.body.whySource, { measuredAt: SNAP.measuredAt, commitSeq: SNAP.commitSeq });

    const kind = await post(srv, { query: 'SELECT ?c WHERE { ?c scrum:column "done" . }' });
    assert.equal(kind.body.rows.length, 0);
    assert.match(kind.body.why, /scrum:column takes an IRI/);

    // a zero caused by a FILTER, where every pattern's class and kind are valid
    const trueZero = await post(srv, { query: 'SELECT ?c WHERE { ?c a scrum:Card ; scrum:column ?col . FILTER(?col = "no-such-column") }' });
    assert.equal(trueZero.body.rows.length, 0);
    assert.equal(trueZero.body.why, undefined, 'no mismatch in the profile, so no why is invented');

    // ASK false is not a SELECT zero: no why line
    const ask = await post(srv, { query: 'ASK { ?c a scrum:Card ; scrum:status "done" }' });
    assert.equal(ask.body.ask, false);
    assert.equal(ask.body.why, undefined);
  } finally { await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2362 slice 3 a malformed snapshot leaves the zero answer intact (never a 503)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'why2362bad-'));
  const snapFile = path.join(dir, 'predicate-profiles.json');
  fs.writeFileSync(snapFile, '{ not json');
  const srv = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_PREDICATE_PROFILES_FILE: snapFile } });
  try {
    const q = await post(srv, { query: 'SELECT ?c ?s WHERE { ?c a scrum:Card ; scrum:status "done" . }' });
    assert.equal(q.status, 200, 'the query answer is unchanged');
    assert.equal(q.body.rows.length, 0);
    assert.equal(q.body.why, undefined);
  } finally { await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
