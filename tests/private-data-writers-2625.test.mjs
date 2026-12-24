/**
 * #2625 — every entry point that writes into the board's data folder starts private (owner-only), and
 * the cursor state no longer keeps an old 0644 mode just because its folder sits under the data dir.
 *
 * W1 names the entry points that write into the data folder: private-umask must be their FIRST import, before
 * anything that could create a file. activity-projector is deliberately not in the list: it writes no local file
 * (its cursor lives in the executor graph).
 * W2 and W3 run the two jobs under umask 022 and check what they write: 0600, not 0644.
 * W4 reproduces the live cursors.json case: old event-dir file is 0644, and saveCursors must replace it with
 * a 0600 file (the temp file is written mode 0600, not copied from the old file).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { saveCursors, setCursorsDataDir } from '../core/cursors.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');
const DIRS = [];
after(() => { for (const d of DIRS) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); DIRS.push(d); return d; };
const modeOf = (p) => fs.statSync(p).mode & 0o777;
/** The first top-level import statement in a source file, or null. */
const firstImport = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').find((l) => /^import\s/.test(l)) ?? null;

test('#2625 W1 the data-folder entry points load private-umask before anything else', () => {
  const entryPoints = [
    ['server.js', './core/private-umask.mjs'],
    ['mcp-server.mjs', './core/private-umask.mjs'],
    ['scripts/extract-once.mjs', '../core/private-umask.mjs'],
    ['scripts/graph-store-backup.mjs', '../core/private-umask.mjs'],
    ['scripts/graph-store-backup-schedule.mjs', '../core/private-umask.mjs'],
    ['scripts/record-files-backup.mjs', '../core/private-umask.mjs'],
    ['scripts/announce-publisher.mjs', '../core/private-umask.mjs'],
    ['scripts/predicate-profiles-once.mjs', '../core/private-umask.mjs'],
  ];
  for (const [file, spec] of entryPoints) {
    const line = firstImport(file);
    assert.ok(line, `${file}: has an import statement`);
    assert.ok(line.includes(`'${spec}'`), `${file}: first import is ${spec} (got ${line.trim()})`);
  }
});

test('#2625 W2 announce-publisher under umask 022 writes its status file 0600', () => {
  const dir = tmp('priv2625-pub-');
  const status = path.join(dir, 'announce-publisher-status.json');
  const missingKey = path.join(dir, 'no-such-key');
  const script = path.join(ROOT, 'scripts', 'announce-publisher.mjs');
  const r = spawnSync('/bin/sh', ['-c', `umask 022; exec '${process.execPath}' '${script}' --board http://127.0.0.1:9 --key-file '${missingKey}' --status '${status}' --once`], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 2, `announce-publisher exits 2 on an unreadable key file (got ${r.status}: ${r.stderr})`);
  assert.ok(fs.existsSync(status), 'the failed-key path still writes the status file');
  assert.equal(modeOf(status), 0o600, `announce-publisher-status.json is owner-only (mode ${modeOf(status).toString(8)})`);
});

test('#2625 W3 predicate-profiles-once under umask 022 writes its snapshot 0600 via its child process', () => {
  const dir = tmp('priv2625-pp-');
  const fakePython = path.join(dir, 'fake-python');
  fs.writeFileSync(fakePython, `#!/bin/sh
out=""
while [ $# -gt 0 ]; do case "$1" in --out) out="$2"; shift 2;; *) shift;; esac; done
printf '{"predicates":{}}\\n' > "$out"
echo "  measuredAt=2026-01-01T00:00:00Z commitSeq=1"
`);
  fs.chmodSync(fakePython, 0o755);
  const store = path.join(dir, 'store'); fs.mkdirSync(store);
  const script = path.join(ROOT, 'scripts', 'predicate-profiles-once.mjs');
  const r = spawnSync('/bin/sh', ['-c', `umask 022; exec '${process.execPath}' '${script}'`], {
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, SCRUM_GRAPH_STORE: store, SCRUM_GRAPH_QUERY_LOG: path.join(dir, 'graph-query-log.jsonl'), SCRUM_DATA_DIR: dir, SCRUM_PREDICATE_PROFILES_PYTHON: fakePython },
  });
  assert.equal(r.status, 0, `predicate-profiles-once succeeds with the fake python (got ${r.status}: ${r.stderr})`);
  const snapshot = path.join(dir, 'predicate-profiles.json');
  assert.ok(fs.existsSync(snapshot), 'the child wrote the snapshot at $SCRUM_DATA_DIR/predicate-profiles.json');
  assert.equal(modeOf(snapshot), 0o600, `predicate-profiles.json is owner-only (mode ${modeOf(snapshot).toString(8)})`);
});

test('#2625 W4 saveCursors replaces an old 0644 event-dir cursors.json with a 0600 file', () => {
  const dir = tmp('priv2625-cur-');
  const data = path.join(dir, 'data'); const events = path.join(data, 'events');
  fs.mkdirSync(events, { recursive: true });
  const oldFile = path.join(events, 'cursors.json');
  fs.writeFileSync(oldFile, '{"version":1,"seats":{}}\n'); fs.chmodSync(oldFile, 0o644);
  assert.equal(modeOf(oldFile), 0o644, 'precondition: the old event-dir file is 0644');
  const was = process.umask(0o022);
  try {
    setCursorsDataDir(data);
    saveCursors(events, { version: 1, seats: {} });
    assert.equal(modeOf(oldFile), 0o600, `cursors.json is owner-only after the save (mode ${modeOf(oldFile).toString(8)})`);
  } finally {
    setCursorsDataDir(null);
    process.umask(was);
  }
});
