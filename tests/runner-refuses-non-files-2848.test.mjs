/**
 * #2848 — THE TEST RUNNER STARTS ONLY WHAT IT WAS GIVEN, AND NO TEST RUNS AGAINST A BOARD IN USE BY ACCIDENT.
 *
 * Each argument of run-tests.sh is a file to run. One that is not (an option such as --test-name-pattern, a misspelled
 * name) was handed to `node --test` as it was; with no file to run, node looks for every test file in the folder and runs
 * them all. One of those posted to whatever was listening on the board's own port.
 *
 *   N1  an option, a misspelled name, an empty name, a folder: nothing is started, the exit code
 *       is 2, and the message names what was refused. Also when a good file stands beside it. A good run first says how
 *       many files it starts.
 *   N2  the same through run-test-files.mjs itself; with no file at all it starts nothing, and that is no pass (the nightly
 *       run's second look would take it for one). run-tests.sh without an argument is the whole suite.
 *   N3  the security script stops at once without the address of a test server, and never takes the board's usual port.
 *
 * N1 and N2 run in a small folder of their own: without the refusal, the same mistake would run this whole repository.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
let dir, ran;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-2848-')); ran = path.join(dir, 'ran.txt');
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'core')); fs.copyFileSync(path.join(ROOT, 'core', 'is-main.mjs'), path.join(dir, 'core', 'is-main.mjs'));
  fs.mkdirSync(path.join(dir, 'tests')); fs.mkdirSync(path.join(dir, 'folder.test.mjs'));
  const says = (name) => `import fs from 'node:fs'; import { test } from 'node:test'; fs.appendFileSync(${JSON.stringify(ran)}, '${name} '); test('${name}', () => {});\n`;
  fs.writeFileSync(path.join(dir, 'tests', 'good.test.mjs'), says('good'));
  fs.writeFileSync(path.join(dir, 'elsewhere.test.mjs'), says('elsewhere'));
  fs.writeFileSync(path.join(dir, 'load'), '0');
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const env = () => {
  const e = { ...process.env, RUN_TESTS_LOAD_PROBE: path.join(dir, 'load'), RUN_TESTS_LOAD_CEILING: '100', RUN_TESTS_NOW: '2026-12-19T12:00:00', RUN_TESTS_SUITE_LOCK_DIR: path.join(dir, 'lock'), SCRUM_VERDICT_LEDGER: path.join(dir, 'ledger.jsonl') };
  for (const k of Object.keys(e)) if (k.startsWith('NODE_TEST') || /^RUN_TESTS_(SUITE_LOCK_(RUN_ID|TOKEN)|SUITE_TOKEN|RCFILE|PIDFILE)$/.test(k)) delete e[k];
  delete e.NODE_OPTIONS;
  return e;
};
const go = (cmd, args) => {
  fs.rmSync(ran, { force: true });
  const r = spawnSync(cmd, args, { cwd: dir, env: env(), encoding: 'utf8', timeout: 60000 });
  return { code: r.status, out: r.stdout + r.stderr, ran: fs.existsSync(ran) ? fs.readFileSync(ran, 'utf8').trim() : '' };
};
const ways = { 'run-tests.sh': (args) => go('sh', ['scripts/run-tests.sh', ...args]), 'run-test-files.mjs': (args) => go(process.execPath, ['scripts/run-test-files.mjs', ...args]) };
const WRONG = ['--test-name-pattern=x', 'tests/mispelled.test.mjs', '', 'folder.test.mjs'];

for (const [n, [way, run]] of Object.entries(ways).entries()) {
  test(`#2848 N${n + 1} ${way} refuses whatever is not an existing file, and starts nothing`, () => {
    const control = run(['tests/good.test.mjs']);
    assert.equal(control.code, 0, control.out); assert.match(control.out, /── starting 1 test file ──[^]*# file: /, 'it says so before the first file'); assert.equal(control.ran, 'good', 'a test file by its name runs, and only that one');
    for (const wrong of WRONG) for (const args of [[wrong], [wrong, 'tests/good.test.mjs'], ['tests/good.test.mjs', wrong]]) {
      const r = run(args);
      assert.equal(r.ran, '', `${JSON.stringify(args)} started: ${r.ran}`);
      assert.equal(r.code, 2, r.out); assert.doesNotMatch(r.out, /starting/);
      assert.ok(r.out.includes(`REFUSED: ${JSON.stringify(wrong)} is not an existing file`), r.out);
    }
    if (way === 'run-test-files.mjs') { const r = run([]); assert.equal(r.ran, ''); assert.equal(r.code, 2, 'no file at all is not a pass'); assert.match(r.out, /REFUSED: no test file was given/); }
    else assert.equal(run([]).ran, 'good', 'with no argument it runs the whole suite: every file in tests/, and nothing outside it');
  });
}

test('#2848 N3 the security script stops at once without a test server\'s address, and never takes the board\'s usual port', async () => {
  const script = path.join(ROOT, 'server-security.test.cjs');
  const start = (url) => { const e = env(); delete e.SECURITY_TEST_URL; if (url !== undefined) e.SECURITY_TEST_URL = url; return e; };
  // The refusals first; a script that went on would ask the board's usual port, so it is run where no network is reachable.
  const closed = path.join(dir, 'no-network.cjs');
  fs.writeFileSync(closed, `const net = require('net'); net.Socket.prototype.connect = function () { console.error('TRIED TO CONNECT'); process.exit(9); };\n`);
  for (const url of [undefined, '', 'http://127.0.0.1:3141', 'http://localhost:3141/', 'not an address']) {
    const r = spawnSync(process.execPath, ['--require', closed, script], { env: start(url), encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 2, `${url}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /SECURITY_TEST_URL/);
  }
  // control: with a test server's address it does ask that server (which never answers, so nothing further happens)
  let asked; const first = new Promise((r) => { asked = r; });
  const server = http.createServer((q) => asked(q.url)); await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const child = spawn(process.execPath, [script], { env: start(`http://127.0.0.1:${server.address().port}`), stdio: 'ignore' });
  try { assert.equal(await Promise.race([first, new Promise((r) => setTimeout(r, 15000, 'nothing asked'))]), '/'); }
  finally { child.kill('SIGKILL'); server.closeAllConnections(); server.close(); }
});
