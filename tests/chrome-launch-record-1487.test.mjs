/**
 * #1487 — a Chrome start that runs out of time says what Chrome was doing. Two kinds are known: Chrome never gives its
 * address (Puppeteer's own 30 s limit, which kills Chrome as it gives up), and a start that passes the helper's 60 s. Neither
 * left anything to read. The rows run a REAL stand-in process (its own group, with a child, as Chrome has), so what is
 * recorded is read from the machine, not from a double.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { withBrowserServer } from './helpers/harness.mjs';
import { mainThreadPath } from './helpers/chrome-launch-record.mjs';

const quietServer = async () => ({ baseUrl: 'http://127.0.0.1:0', stop: async () => {} });
const never = () => new Promise(() => {});
/** a stand-in for Chrome: leads its own process group, has one child, and carries Chrome's folder option */
async function standIn(t, args = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-stand-in-'));
  const body = 'const c = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "--type=renderer"], { stdio: "ignore" }); console.log(c.pid); setInterval(() => {}, 1000);';
  const p = spawn(process.execPath, ['-e', body, '--', `--user-data-dir=${dir}`, ...args], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const child = Number(await new Promise((r) => p.stdout.once('data', (d) => r(String(d)))));
  const kill = () => { try { process.kill(-p.pid, 'SIGKILL'); } catch { /* already gone */ } };
  t.after(() => { kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { pid: p.pid, child, dir, kill };
}
const failure = async (opts) => { try { await withBrowserServer(async () => {}, { _startServer: quietServer, ...opts }); } catch (e) { return e; } return null; };

test('#1487 R1: a start that passes the helper\'s limit names that limit, every process of Chrome, and the profiler', async (t) => {
  const c = await standIn(t);
  const e = await failure({ launchTimeoutMs: 1500, _launch: never });
  assert.match(e.message, /^puppeteer\.launch\(\) exceeded 1500ms/, 'the message still begins with the limit that ran out');
  assert.match(e.message, new RegExp(`\\b${c.pid}\\b.*main`), 'Chrome\'s first process');
  assert.match(e.message, new RegExp(`\\b${c.child}\\b.*renderer`), 'and its child, by its kind');
  assert.match(e.message, /^chrome-start limit=1500ms by=the-helper$/m, 'the limit as a field of its own, to count by');
  assert.match(e.message, /profiler: on/);
  assert.match(e.message, /address: not given/);
});

test('#1487 R2: Puppeteer\'s own limit kills Chrome as it gives up, so Chrome is looked at BEFORE that', async (t) => {
  const c = await standIn(t, ['--disable-stack-profiler']);
  const e = await failure({
    launch: { timeout: 3000 }, launchTimeoutMs: 30_000,
    _launch: () => new Promise((_, no) => setTimeout(() => { c.kill(); no(Object.assign(new Error('Timed out after 3000 ms while waiting for the WS endpoint URL'), { name: 'TimeoutError' })); }, 3000)),
  });
  assert.match(e.message, /^Timed out after 3000 ms/);
  assert.equal(e.name, 'TimeoutError', 'it is still the error Puppeteer threw');
  assert.match(e.message, new RegExp(`\\b${c.pid}\\b.*main`));
  assert.match(e.message, /^chrome-start limit=3000ms by=puppeteer$/m);
  assert.match(e.message, /profiler: off/);
});

test('#1487 R3: a Chrome that gave its address is told from one that did not, and from one that no longer answers there', async (t) => {
  const c = await standIn(t);
  const srv = net.createServer((s) => s.on('error', () => {})); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  fs.writeFileSync(path.join(c.dir, 'DevToolsActivePort'), `${srv.address().port}\n/devtools/browser/x`);
  const e = await failure({ launchTimeoutMs: 1000, _launch: never });
  assert.match(e.message, /address: given, no answer there/);
});

test('#1487 R4: a start that works, or fails for another reason, is left exactly as it was', async (t) => {
  await standIn(t);
  const browser = { close: async () => {}, process: () => null };
  assert.equal(await withBrowserServer(async () => 'ran', { _startServer: quietServer, _launch: async () => browser }), 'ran');
  const plain = new Error('Could not find Chrome');
  const e = await failure({ _launch: async () => { throw plain; } });
  assert.equal(e, plain); assert.equal(e.message, 'Could not find Chrome');
  // slow enough to have been looked at, but not a time limit: the look is thrown away
  const s = await failure({ launch: { timeout: 600 }, _launch: () => new Promise((_, no) => setTimeout(() => no(new Error('Failed to launch the browser process')), 1000)) });
  assert.equal(s.message, 'Failed to launch the browser process');
});

test('#1487 R5: nothing of this machine\'s folders is in the message', async (t) => {
  const c = await standIn(t);
  const e = await failure({ launchTimeoutMs: 1000, _launch: never });
  assert.ok(!e.message.includes(c.dir) && !e.message.includes(os.homedir()), e.message);
});

test('#1487 R6: a sample is cut to where the main thread stands, innermost last', () => {
  const sample = ['Call graph:', '    1597 Thread_29   DispatchQueue_1: com.apple.main-thread  (serial)', '    + 1597 start  (in dyld) + 6652  [0x190]',
    '    +   1597 ChromeMain  (in Google Chrome Framework) + 444  [0x124]', '    +     1597 ChromeMain  (in Google Chrome Framework) + 447  [0x127]',
    '    +       1597 __wait4  (in libsystem_kernel.dylib) + 8  [0x190]', '    1597 Thread_30: other', '    + 1597 thread_start  (in libsystem_pthread.dylib) + 8  [0x1]'].join('\n');
  assert.equal(mainThreadPath(sample), 'start > ChromeMain x2 > __wait4');
  assert.equal(mainThreadPath('sample cannot examine process 12'), null);
});
