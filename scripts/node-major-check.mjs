#!/usr/bin/env node
/**
 * #2335: is every board launchd job that runs `node` on the Node major that CI states?
 *
 * Measured on #2334 (2026-12-10): Node 24.22.1's built-in fetch (undici 7.30.1) throws `setTypeOfService EINVAL`
 * uncaught when a server fetches an executor that was just killed, so a REST server on Node 24 exits on every executor
 * restart, deploys included. CI and the live server ran 22; only the default local `node` was 24. ONE place states the
 * major: `node-version` in .github/workflows/ci.yml. scripts/run-tests.sh reads it (#2334), and this reads it for the
 * launchd jobs, so the three can't drift apart silently.
 *
 * Read-only. It reads ci.yml and each `com.scrumboard.*.plist`, and asks each job's node binary for its major. It
 * never edits a plist: moving a launcher to another Node is the owner's call.
 *
 * CLI:   node scripts/node-major-check.mjs --ci <ci.yml> --agents <LaunchAgents dir>
 *        one line per com.scrumboard.* job: `<ok|MISMATCH|unknown|skip> <label> <program> …`, then a summary line
 *        exit 0: every job that runs node is on the stated major
 *        exit 1: a job runs node on another major
 *        exit 2: the major, a job's node, or the agents folder could not be read (UNMEASURED, never a pass)
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** The one Node major ci.yml states, or null when it states none, or two jobs state different ones. */
export function wantMajor(ciText) {
  const majors = new Set();
  for (const m of String(ciText).matchAll(/node-version:\s*["']?(\d+)/g)) majors.add(m[1]);
  return majors.size === 1 ? [...majors][0] : null;
}

const unxml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

/** A launchd plist's program: `Program`, else the first `ProgramArguments` string. Null when unreadable (e.g. binary). */
export function programOf(plistText) {
  const t = String(plistText);
  const p = /<key>Program<\/key>\s*<string>([^<]*)<\/string>/.exec(t);
  if (p) return unxml(p[1]);
  const a = /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)<\/string>/.exec(t);
  return a ? unxml(a[1]) : null;
}

/** Ask a node binary its major. Null when it can't be run or answers with something else. */
export function majorOfBinary(exe) {
  const r = spawnSync(exe, ['-p', 'process.versions.node.split(".")[0]'], { encoding: 'utf8', timeout: 10_000 });
  const out = (r.stdout || '').trim();
  return r.status === 0 && /^\d+$/.test(out) ? out : null;
}

/** One row per com.scrumboard.* plist: ok | MISMATCH | unknown (a node job we couldn't read) | skip (not node). */
export function checkJobs({ agentsDir, want, majorOf = majorOfBinary }) {
  const rows = [];
  for (const f of fs.readdirSync(agentsDir).filter((n) => /^com\.scrumboard\..+\.plist$/.test(n)).sort()) {
    const label = f.replace(/\.plist$/, '');
    let program = null;
    try { program = programOf(fs.readFileSync(path.join(agentsDir, f), 'utf8')); } catch { /* unreadable ⇒ unknown */ }
    if (!program) { rows.push({ label, verdict: 'unknown', program, why: 'no program could be read from the plist' }); continue; }
    const base = path.basename(program);
    if (base === 'env') { rows.push({ label, verdict: 'unknown', program, why: 'runs through env, so which node it gets depends on PATH' }); continue; }
    if (base !== 'node') { rows.push({ label, verdict: 'skip', program }); continue; }
    const major = majorOf(program);
    if (major == null) rows.push({ label, verdict: 'unknown', program, why: 'that node did not answer with a major' });
    else rows.push({ label, verdict: major === want ? 'ok' : 'MISMATCH', program, major });
  }
  return rows;
}

function main(argv) {
  const arg = (k) => { const i = argv.indexOf(k); return i > 0 ? argv[i + 1] : null; };
  const ciPath = arg('--ci');
  const agentsDir = arg('--agents');
  if (!ciPath || !agentsDir) { process.stderr.write('usage: node-major-check.mjs --ci <ci.yml> --agents <LaunchAgents dir>\n'); return 2; }
  let want = null;
  try { want = wantMajor(fs.readFileSync(ciPath, 'utf8')); } catch { /* unreadable ⇒ null */ }
  if (!want) { process.stdout.write(`UNMEASURED: no single Node major in ${ciPath} (expected one node-version: N)\n`); return 2; }
  let rows;
  try { rows = checkJobs({ agentsDir, want }); } catch (e) { process.stdout.write(`UNMEASURED: could not read ${agentsDir}: ${e.code || e.message}\n`); return 2; }
  if (rows.length === 0) { process.stdout.write(`UNMEASURED: no com.scrumboard.* plist in ${agentsDir}\n`); return 2; }
  for (const r of rows) {
    if (r.verdict === 'skip') continue;
    const tail = r.major ? `major ${r.major}, want ${want}` : r.why;
    process.stdout.write(`${r.verdict} ${r.label} ${r.program} (${tail})\n`);
  }
  const bad = rows.filter((r) => r.verdict === 'MISMATCH');
  const unknown = rows.filter((r) => r.verdict === 'unknown');
  const node = rows.filter((r) => r.verdict !== 'skip').length;
  if (bad.length) {
    process.stdout.write(`${bad.length} of ${node} node job(s) NOT on Node ${want} (ci.yml). On Node 24.22.1 a REST server exits on every executor restart (#2334); moving a job is the owner's call (#2335).\n`);
    return 1;
  }
  if (unknown.length) { process.stdout.write(`${unknown.length} of ${node} node job(s) could not be checked: UNMEASURED\n`); return 2; }
  process.stdout.write(`all ${node} node job(s) on Node ${want}, as ci.yml states\n`);
  return 0;
}

const isMain = (() => { try { return fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; } })();
if (isMain) process.exit(main(process.argv));
