/**
 * #2362 — a STANDING check that the precomputed predicate-profile summary is
 * fresh: the scheduled producer (scripts/predicate-profiles-once.mjs) writes it
 * with measuredAt + commitSeq, and /api/checks flags it stale after 24 h (or
 * when it was never written). Without this row a job that quietly stopped
 * refreshing would answer shapes from a past date and never complain.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'profiles-fresh-'));
const tmp = (dir) => path.join(dir, 'predicate-profiles.json');
const snapshot = (measuredAt) => ({ measuredAt, commitSeq: 'epoch:1', predicates: {} });

async function standing(baseUrl) {
  const j = await (await fetch(`${baseUrl}/api/checks?fresh=1`)).json();
  const c = (j.standing || []).find((x) => x.id === 'predicate-profiles-fresh');
  assert.ok(c, 'the check is in standing[]: ' + JSON.stringify((j.standing || []).map((x) => x.id)));
  return c;
}

test('#2362 fresh snapshot → zero rows; older than 24 h → one row naming its age', async () => {
  const dir = tmpDir();
  const file = tmp(dir);
  fs.writeFileSync(file, JSON.stringify(snapshot(new Date().toISOString())));
  const srv = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_PREDICATE_PROFILES_FILE: file } });
  try {
    let c = await standing(srv.baseUrl);
    assert.equal(c.error, undefined, 'no error');
    assert.deepEqual(c.rows, [], 'a fresh summary is a real zero');
    const old = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
    fs.writeFileSync(file, JSON.stringify(snapshot(old)));
    c = await standing(srv.baseUrl);
    assert.equal(c.rows.length, 1, 'one row for a stale summary');
    assert.equal(c.rows[0].status, 'stale');
    assert.equal(c.rows[0].measuredAt, old);
    assert.ok(c.rows[0].ageHours >= 24.9, 'the row carries its age: ' + c.rows[0].ageHours);
    assert.equal(c.rows[0].staleAfterHours, 24);
  } finally { await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2362 snapshot never written → one missing row; malformed → an error, never empty rows', async () => {
  const dir = tmpDir();
  const file = tmp(dir);
  const srv = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_PREDICATE_PROFILES_FILE: file } });
  try {
    let c = await standing(srv.baseUrl);
    assert.equal(c.error, undefined);
    assert.deepEqual(c.rows, [{ status: 'missing', staleAfterHours: 24, means: 'the producer has never written the summary' }]);
    fs.writeFileSync(file, JSON.stringify({ measuredAt: new Date().toISOString() }));   // no predicates object
    c = await standing(srv.baseUrl);
    assert.match(c.error || '', /has no predicates object/);
    assert.equal(c.rows, undefined, 'an error is not an empty result');
  } finally { await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
