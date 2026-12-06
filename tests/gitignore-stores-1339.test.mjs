/**
 * #1339 — every store the runtime may write is ignored by git at its default path, proven FROM the registry
 * (core/persistent-stores.mjs), so a store registered without an ignore pattern fails the suite, not a future audit.
 *
 * Patterns are tested with `git check-ignore --no-index`: that tests the PATTERN, not whether a file happens to be
 * untracked in this checkout today (this checkout runs nothing, so its stores live elsewhere).
 *
 * ROWS
 *   G1  every registry entry names an `example`: its default path relative to the repository, and the entry's own
 *       `match` accepts that path's basename (so the example cannot drift from what the registry matches)
 *   G2  every example is ignored, unless the entry is `shipped` (a default the repository tracks on purpose): then it is
 *       tracked AND not ignored, and says why
 *   G3  a renamed board (SCRUM_BOARD_FILE=my-board.json, and a second name) keeps its derived event log and miss log ignored
 *   G4  the stores the runtime writes that the registry does not list yet are ignored too (model ledger, digest and
 *       unregistered-emitter state), and the legacy tending config is ignored inside the source tree
 *   G5  no tracked file is ignored: an ignore rule that matched tracked source would silently freeze it
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PERSISTENT_STORES } from '../core/persistent-stores.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ignored = (p) => spawnSync('git', ['check-ignore', '--no-index', '-q', p], { cwd: ROOT }).status === 0;
const tracked = (p) => spawnSync('git', ['ls-files', '--error-unmatch', p], { cwd: ROOT, stdio: 'ignore' }).status === 0;
const label = (s) => String(s.match);

test('#1339 G1 every registry entry names its default path, and its own match accepts that path', () => {
  const missing = PERSISTENT_STORES.filter((s) => typeof s.example !== 'string' || !s.example);
  assert.deepEqual(missing.map(label), [], 'registry entries with no `example` default path');
  for (const s of PERSISTENT_STORES) {
    // a directory store (attachments) is matched by its own name; a file inside a store directory by the file's name
    const base = path.basename(s.example.replace(/\/$/, ''));
    const ok = typeof s.match === 'string' ? s.match === base : s.match.test(base);
    assert.ok(ok, `${label(s)} does not match its own example ${s.example}`);
  }
});

test('#1339 G2 every registered store is ignored at its default path, or is a tracked, shipped default that says why', () => {
  const leaks = [];
  for (const s of PERSISTENT_STORES) {
    if (s.shipped) {
      assert.ok(typeof s.shipped === 'string' && s.shipped.length > 20, `${label(s)}: shipped needs a reason`);
      assert.ok(tracked(s.example), `${label(s)} is marked shipped but ${s.example} is not tracked`);
      assert.ok(!ignored(s.example), `${label(s)} is shipped (tracked) and also ignored`);
    } else if (!ignored(s.example)) leaks.push(`${s.kind} ${s.example}`);
  }
  assert.deepEqual(leaks, [], 'stores one `git add -A` from the repository');
});

test('#1339 G3 a renamed board keeps its derived event log and miss log ignored', () => {
  for (const board of ['my-board', 'team.board']) {
    assert.ok(ignored(`${board}-events/events-2026-09-10.jsonl`), `${board}-events/`);
    assert.ok(ignored(`${board}-misses.jsonl`), `${board}-misses.jsonl`);
  }
});

test('#1339 G4 stores written but not yet registered, and the legacy tending config in the source tree, are ignored', () => {
  for (const p of ['model-calls.jsonl', 'digest-state.json', 'unregistered-state.json', 'core/tending-config.json', 'tending-config.json']) {
    assert.ok(ignored(p), p);
  }
});

test('#1339 G5 no tracked file is ignored', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT }).toString();
  const r = spawnSync('git', ['check-ignore', '--no-index', '-z', '--stdin'], { cwd: ROOT, input: files });
  const hits = r.stdout.toString().split('\0').filter(Boolean);
  assert.deepEqual(hits, [], 'tracked files an ignore rule matches');
});
