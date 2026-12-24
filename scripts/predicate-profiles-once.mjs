#!/usr/bin/env node
/**
 * #2362 — the predicate-profile producer, ONE TICK per launch (the scheduled
 * snapshot; 9f3f7c06, one fact one home).
 *
 * launchd runs this on an interval (scripts/launchd/com.scrumboard.predicate-profiles.plist.template).
 * A tick: run scripts/predicate-profiles.py over the store read-only, write the
 * snapshot under the board's state dir with measuredAt + commitSeq, print one
 * JSON summary on stdout, exit 0. Any missing variable prints its NAME (never a
 * value) on stderr and exits 2, before the walk.
 *
 * Environment (names, no values):
 *   SCRUM_GRAPH_STORE           the pyoxigraph store path (required)
 *   SCRUM_GRAPH_QUERY_LOG       the graph-query log (required)
 *   SCRUM_DATA_DIR              the board's state dir; the snapshot lands at
 *                               $SCRUM_DATA_DIR/predicate-profiles.json (required;
 *                               the endpoint reads the same path)
 *   SCRUM_PREDICATE_PROFILES_PYTHON  the python with pyoxigraph
 *                               (default: the graph-executor venv next to the repo)
 */
import '../core/private-umask.mjs';   // #2625 — first, so the snapshot this job writes is owner-only
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const need = (name) => {
  const v = process.env[name];
  if (!v) { console.error(`predicate-profiles-once: missing ${name} (its NAME, not its value)`); process.exit(2); }
  return v;
};
const STORE = need('SCRUM_GRAPH_STORE');
const QUERY_LOG = need('SCRUM_GRAPH_QUERY_LOG');
const DATA_DIR = need('SCRUM_DATA_DIR');
const PY = process.env.SCRUM_PREDICATE_PROFILES_PYTHON || path.join(ROOT, 'graph-executor', '.venv', 'bin', 'python');
if (!fs.existsSync(PY)) { console.error(`predicate-profiles-once: no python with pyoxigraph at ${PY}`); process.exit(2); }
const OUT = path.join(DATA_DIR, 'predicate-profiles.json');

try {
  const out = execFileSync(PY, [path.join(ROOT, 'scripts', 'predicate-profiles.py'), '--store', STORE, '--query-log', QUERY_LOG, '--out', OUT], { encoding: 'utf8', timeout: 600000 });
  // the walk's last line: "  measuredAt=... commitSeq=..."
  const stamp = (out.trim().split('\n').pop() || '').match(/measuredAt=(\S+)\s+commitSeq=(\S+)/);
  console.log(JSON.stringify({ ok: true, snapshot: OUT, tick: new Date().toISOString(), measuredAt: stamp?.[1] ?? null, commitSeq: stamp?.[2] ?? null }));
  process.exit(0);
} catch (e) {
  console.error(`predicate-profiles-once: the walk failed: ${e.message}`);
  process.exit(1);
}
