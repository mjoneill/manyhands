/**
 * #2335 — one stated Node major (ci.yml), and a read-only check that every board launchd job running `node` is on it.
 *
 * Measured on #2334 (2026-12-10): Node 24.22.1's built-in fetch (undici 7.30.1) throws `setTypeOfService EINVAL`
 * uncaught when a server fetches an executor that was just killed, so a REST server on Node 24 exits on every executor
 * restart. CI and the live server run 22 today. Nothing stopped a plist from naming another node: these rows pin the
 * check that says so. It reports and never edits a plist (a launcher change is the owner's call).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { wantMajor, programOf, checkJobs } from '../scripts/node-major-check.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'node-major-check.mjs');
const roots = [];
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'nodemajor-2335-')); roots.push(d); return d; };

const ci = (...lines) => `jobs:\n  a:\n    steps:\n${lines.map((l) => `      - uses: actions/setup-node@v4\n        with:\n          ${l}\n`).join('')}`;
const plist = (...args) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>x</string>
\t<key>ProgramArguments</key>
\t<array>
${args.map((a) => `\t\t<string>${a}</string>`).join('\n')}
\t</array>
</dict>
</plist>
`;

test('#2335 W1: the major is read from ci.yml however it is quoted; two jobs that disagree, or none, are unreadable', () => {
  for (const form of [`node-version: '22'`, `node-version: "22"`, `node-version: 22`]) assert.equal(wantMajor(ci(form)), '22', form);
  assert.equal(wantMajor(ci(`node-version: '22'`, `node-version: 22`)), '22', 'two jobs that agree');
  assert.equal(wantMajor(ci(`node-version: '22'`, `node-version: '24'`)), null, 'two jobs that DISAGREE state no single major');
  assert.equal(wantMajor(ci('node-version-file: .nvmrc')), null);
  assert.equal(wantMajor(''), null);
});

test('#2335 W2 DRIFT GUARD: run-tests.sh\'s own sed reads the same major as this check, on every form', () => {
  const script = fs.readFileSync(path.join(ROOT, 'scripts', 'run-tests.sh'), 'utf8');
  const m = /want_major=\$\(sed -n "(.*)" \.github\/workflows\/ci\.yml/.exec(script);
  assert.ok(m, 'run-tests.sh still reads the major from ci.yml with sed (if this moved, move this guard with it)');
  const dir = tmp();
  for (const form of [`node-version: '22'`, `node-version: "22"`, `node-version: 22`, 'node-version-file: .nvmrc']) {
    const f = path.join(dir, 'ci.yml');
    fs.writeFileSync(f, ci(form));
    const r = spawnSync('sh', ['-c', `sed -n "${m[1]}" "$1" | head -1`, 'sh', f], { encoding: 'utf8' });
    assert.equal(r.stdout.trim() || null, wantMajor(ci(form)), form);
  }
});

test('#2335 W3: a plist\'s program is its first ProgramArguments string (entities decoded); a binary plist is unknown', () => {
  assert.equal(programOf(plist('/opt/x/node@22/bin/node', '/srv/server.js')), '/opt/x/node@22/bin/node');
  assert.equal(programOf(plist('/a &amp; b/node')), '/a & b/node');
  assert.equal(programOf('<plist><dict><key>Program</key><string>/p/node</string></dict></plist>'), '/p/node');
  assert.equal(programOf('bplist00\u0000\u0001'), null);
});

test('#2335 W4: every com.scrumboard.* job that runs node is compared with the major; others are skipped, never passed', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'com.scrumboard.rest.plist'), plist('/n22/node', 'server.js'));
  fs.writeFileSync(path.join(dir, 'com.scrumboard.mcp.plist'), plist('/n24/node', 'mcp.mjs'));
  fs.writeFileSync(path.join(dir, 'com.scrumboard.gone.plist'), plist('/missing/node', 'x.mjs'));
  fs.writeFileSync(path.join(dir, 'com.scrumboard.env.plist'), plist('/usr/bin/env', 'node', 'x.mjs'));
  fs.writeFileSync(path.join(dir, 'com.scrumboard.backup.plist'), plist('/bin/bash', 'backup.sh'));
  fs.writeFileSync(path.join(dir, 'com.other.thing.plist'), plist('/n24/node', 'other.js'));
  const majors = { '/n22/node': '22', '/n24/node': '24' };
  const rows = checkJobs({ agentsDir: dir, want: '22', majorOf: (exe) => majors[exe] ?? null });
  const by = Object.fromEntries(rows.map((r) => [r.label, r.verdict]));
  assert.deepEqual(by, {
    'com.scrumboard.backup': 'skip',
    'com.scrumboard.env': 'unknown',
    'com.scrumboard.gone': 'unknown',
    'com.scrumboard.mcp': 'MISMATCH',
    'com.scrumboard.rest': 'ok',
  });
});

test('#2335 W5 CLI: exit 1 names the mismatched job; exit 0 when all agree; exit 2 when the major or the jobs cannot be read', () => {
  const dir = tmp();
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  for (const [name, major] of [['n22', '22'], ['n24', '24']]) {
    fs.mkdirSync(path.join(bin, name));
    fs.writeFileSync(path.join(bin, name, 'node'), `#!/bin/sh\necho ${major}\n`);
    fs.chmodSync(path.join(bin, name, 'node'), 0o755);
  }
  const ciFile = path.join(dir, 'ci.yml');
  fs.writeFileSync(ciFile, ci(`node-version: '22'`));
  const agents = path.join(dir, 'agents');
  fs.mkdirSync(agents);
  fs.writeFileSync(path.join(agents, 'com.scrumboard.rest.plist'), plist(path.join(bin, 'n22', 'node'), 'server.js'));
  const run = () => spawnSync(process.execPath, [CLI, '--ci', ciFile, '--agents', agents], { encoding: 'utf8' });

  let r = run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^ok com\.scrumboard\.rest .*major 22/m);

  fs.writeFileSync(path.join(agents, 'com.scrumboard.mcp.plist'), plist(path.join(bin, 'n24', 'node'), 'mcp.mjs'));
  r = run();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /^MISMATCH com\.scrumboard\.mcp .*major 24.*want 22/m);
  assert.match(r.stdout, /#2334/, 'says why a mismatch matters');

  fs.writeFileSync(ciFile, ci('node-version-file: .nvmrc'));
  assert.equal(run().status, 2, 'no readable major is UNMEASURED, never a pass');
  fs.writeFileSync(ciFile, ci(`node-version: '22'`));
  const r2 = spawnSync(process.execPath, [CLI, '--ci', ciFile, '--agents', path.join(dir, 'nope')], { encoding: 'utf8' });
  assert.equal(r2.status, 2, 'no agents folder is UNMEASURED, never a pass');
});

test('#2335 W6: the stated major sits beside its reason in ci.yml', () => {
  const text = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.ok(wantMajor(text), 'ci.yml states one major');
  assert.match(text, /#2334/, 'ci.yml cites the measurement');
  assert.match(text, /undici/, 'ci.yml names what would unblock the next major');
});

test('#2335 W7 (review of e6ec7e73): a node job launched through a shell is measured; bare `node` is unknown; a script wrapper is counted, not passed', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'com.scrumboard.extract.plist'), plist('/bin/sh', '-c', 'K="$(get key)" exec "/n22/node" "/srv/extract-once.mjs"'));
  fs.writeFileSync(path.join(dir, 'com.scrumboard.drift.plist'), plist('/bin/sh', '-c', 'exec /n24/node /srv/x.mjs'));
  fs.writeFileSync(path.join(dir, 'com.scrumboard.bare.plist'), plist('/bin/bash', '-c', 'exec node /srv/x.mjs'));
  fs.writeFileSync(path.join(dir, 'com.scrumboard.wrapper.plist'), plist('/bin/bash', '/srv/backup.sh'));
  fs.writeFileSync(path.join(dir, 'com.scrumboard.mods.plist'), plist('/bin/zsh', '-c', 'cd /srv/node_modules && ./run'));
  const majors = { '/n22/node': '22', '/n24/node': '24' };
  const rows = checkJobs({ agentsDir: dir, want: '22', majorOf: (exe) => majors[exe] ?? null });
  const by = Object.fromEntries(rows.map((r) => [r.label, r.verdict]));
  assert.deepEqual(by, {
    'com.scrumboard.bare': 'unknown',
    'com.scrumboard.drift': 'MISMATCH',
    'com.scrumboard.extract': 'ok',
    'com.scrumboard.mods': 'skip',
    'com.scrumboard.wrapper': 'skip',
  });
  assert.equal(rows.find((r) => r.label === 'com.scrumboard.extract').program, '/n22/node', 'the node it measured is the one the shell execs');
});

test('#2335 W8: the summary counts the jobs it did NOT check, so coverage shows in the output', () => {
  const dir = tmp();
  const bin = path.join(dir, 'n22');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'node'), '#!/bin/sh\necho 22\n');
  fs.chmodSync(path.join(bin, 'node'), 0o755);
  const ciFile = path.join(dir, 'ci.yml');
  fs.writeFileSync(ciFile, ci(`node-version: '22'`));
  const agents = path.join(dir, 'agents');
  fs.mkdirSync(agents);
  fs.writeFileSync(path.join(agents, 'com.scrumboard.rest.plist'), plist(path.join(bin, 'node'), 'server.js'));
  fs.writeFileSync(path.join(agents, 'com.scrumboard.extract.plist'), plist('/bin/sh', '-c', `exec "${path.join(bin, 'node')}" x.mjs`));
  fs.writeFileSync(path.join(agents, 'com.scrumboard.backup.plist'), plist('/bin/bash', '/srv/backup.sh'));
  const r = spawnSync(process.execPath, [CLI, '--ci', ciFile, '--agents', agents], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /all 2 node job\(s\) on Node 22/);
  assert.match(r.stdout, /1 job\(s\) not checked \(no node at the top level of the launch command: com\.scrumboard\.backup\)/);
});

test('#2335 W9 (review nit): run-tests.sh refuses a ci.yml whose jobs state two different majors, as this check does', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
  for (const f of ['run-tests.sh', 'suite-lock.mjs', 'suite-tmp.mjs', 'proc-env-owned.py']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', f), path.join(dir, 'scripts', f));
  }
  fs.mkdirSync(path.join(dir, 'core'), { recursive: true }); fs.copyFileSync(path.join(ROOT, 'core', 'is-main.mjs'), path.join(dir, 'core', 'is-main.mjs'));   // #1588 — suite-lock.mjs imports it (#2539)
  fs.writeFileSync(path.join(dir, '.github', 'workflows', 'ci.yml'), ci(`node-version: '22'`, `node-version: '24'`));
  const r = spawnSync('sh', [path.join(dir, 'scripts', 'run-tests.sh')], { encoding: 'utf8', env: {
    PATH: process.env.PATH, RUN_TESTS_NOW: '2026-12-19T12:00:00', RUN_TESTS_SUITE_LOCK_DIR: path.join(dir, 'suite-lock'),
  } });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /two Node majors|more than one Node major/);
  assert.equal(wantMajor(ci(`node-version: '22'`, `node-version: '24'`)), null, 'and the check agrees: no single major');
});
