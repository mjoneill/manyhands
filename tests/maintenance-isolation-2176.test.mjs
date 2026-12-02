/**
 * #2176 review (PO, 00:48Z) — A TEST RUN MUST NEVER WRITE OR READ THE LIVE MAINTENANCE DECLARATION.
 *
 * The live fanout watch suppresses its floor alarm for ten minutes after a declaration in $HOME/.scrumboard/maintenance.json.
 * Before this file, restart-mcp-2159 ran restart-mcp.sh with no SCRUM_MAINTENANCE_FILE, so it wrote the REAL file
 * ("by":"restart-mcp", text "(tester-restart-mcp: test restart)", found at 00:45:51Z), and the fanout tests that spawn the
 * watch then READ it and lost the drops they expect (126 pass / 24 fail, twice). Once merged, every test run would also have
 * muted production's floor alarm. #1307 and #837 are the same class: a test reading live state.
 *
 *   I1 WRITER: running restart-mcp-2159 with HOME pointed at an empty folder leaves nothing under it
 *   I2 READER: a fresh declaration planted at $HOME/.scrumboard does not mute fanout-loser-1546's drop rows
 *   I3 POPULATION: every test file that spawns fanout-watch.mjs or restart-mcp.sh imports helpers/isolate-maintenance.mjs
 *
 * I1 and I2 run the real test files in a child `node --test`, with HOME replaced, so they measure what a run does to a home
 * folder, not what the source says. I3 is the cheap guard for files written later.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TESTS = path.dirname(fileURLToPath(import.meta.url));
const made = [];
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });   // #1672

/** Run one test file in a child `node --test` with HOME replaced and no inherited declaration path. */
function runFileWithHome(file, home) {
  return new Promise((resolve) => {
    const env = { ...process.env, HOME: home };
    delete env.SCRUM_MAINTENANCE_FILE;
    delete env.NODE_TEST_CONTEXT;   // otherwise the child reports to this runner instead of printing its own result
    const child = spawn(process.execPath, ['--test', path.join(TESTS, file)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 280000);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}
const counts = (out) => ({ pass: Number(/# pass (\d+)/.exec(out)?.[1] ?? /ℹ pass (\d+)/.exec(out)?.[1] ?? NaN), fail: Number(/# fail (\d+)/.exec(out)?.[1] ?? /ℹ fail (\d+)/.exec(out)?.[1] ?? NaN) });

test('I1 WRITER: running restart-mcp-2159 leaves nothing under the home folder', { timeout: 300000 }, async () => {
  const home = tmp('iso2176-home-');
  const r = await runFileWithHome('restart-mcp-2159.test.mjs', home);
  const c = counts(r.out);
  assert.ok(c.pass > 0, `PRECONDITION: the restart rows really ran:\n${r.out.slice(-1500)}`);
  assert.equal(fs.existsSync(path.join(home, '.scrumboard')), false,
    `the run wrote a declaration into the home folder (${fs.existsSync(path.join(home, '.scrumboard', 'maintenance.json')) ? fs.readFileSync(path.join(home, '.scrumboard', 'maintenance.json'), 'utf8') : 'folder only'})`);
});

test('I2 READER: a fresh declaration in the home folder does not mute the fanout drop rows', { timeout: 300000 }, async () => {
  const home = tmp('iso2176-home-');
  fs.mkdirSync(path.join(home, '.scrumboard'), { mode: 0o700 });
  fs.writeFileSync(path.join(home, '.scrumboard', 'maintenance.json'),
    JSON.stringify({ at: new Date().toISOString(), by: 'restart-mcp', text: 'MAINTENANCE: restarting com.scrumboard.mcp by hand (a live restart this test must not see)' }), { mode: 0o600 });
  const r = await runFileWithHome('fanout-loser-1546.test.mjs', home);
  const c = counts(r.out);
  assert.ok(c.pass > 0, `PRECONDITION: the rows ran:\n${r.out.slice(-1500)}`);
  assert.equal(c.fail, 0, `a live declaration leaked into the watch the test spawned:\n${r.out.slice(-2500)}`);
});

test('I3 POPULATION: every test that spawns fanout-watch.mjs or restart-mcp.sh imports the isolation helper', () => {
  const SPAWNS = /'fanout-watch\.mjs'|fanout-watch\.mjs'\)|FANOUT_WATCH_SCRIPT|'restart-mcp\.sh'|restart-mcp\.sh'\)|restart-stale\.mjs'/;   // #2177: restart-stale writes it too
  const files = fs.readdirSync(TESTS).filter((f) => f.endsWith('.test.mjs') && f !== path.basename(fileURLToPath(import.meta.url)) && SPAWNS.test(fs.readFileSync(path.join(TESTS, f), 'utf8')));
  // CONTROL: the matcher finds the files known to spawn them today (a matcher that finds nothing passes vacuously)
  for (const known of ['restart-mcp-2159.test.mjs', 'fanout-loser-1546.test.mjs', 'fanout-watch-unreadable-717.test.mjs', 'restart-stale-1847.test.mjs']) {
    assert.ok(files.includes(known), `CONTROL: the matcher finds ${known} (found: ${files.join(', ')})`);
  }
  const missing = files.filter((f) => !/from '\.\/helpers\/isolate-maintenance\.mjs'|import '\.\/helpers\/isolate-maintenance\.mjs'/.test(fs.readFileSync(path.join(TESTS, f), 'utf8')));
  assert.deepEqual(missing, [], 'each of these spawns a script that reads or writes the declaration, so each must isolate it');
});
