/**
 * #2387 — A SUPERVISED BUILD READS ONLY WHERE IT WORKS AND TALKS ONLY TO ITS MODEL.
 * On 2026-12-17 the #2385 build runs (inside the #1630 sandbox) grepped the home agent-state folder, read board event logs (so room
 * text went to the model) and each sent a Telegram note because its prompt said to. #1630 stopped writes and the live
 * ports; reads and outbound traffic were open. These rows pin the two opt-in layers that close them, plus the relay.
 *
 *   R0  CONTROL: without --confine-reads, a sandboxed `cat` of a file under the fake home WORKS (else R1 proves nothing).
 *   R1  NO READ: with --confine-reads <home>, a file under it is unreadable, its directory cannot be listed, and a
 *       recursive grep finds nothing; `stat` still works (metadata stays readable, so paths resolve).
 *   R2  STILL READS WHERE IT WORKS: inside the confined root, the worktree, tmp, --write-also and each --read-also path
 *       (a file AND a directory) are readable; outside the root (the repo's own package.json, /usr/bin) stays readable.
 *   R3  --read-also without --confine-reads is refused (a read allowance with nothing to allow against is a typo).
 *   N0  CONTROL: without --egress-port, a sandboxed fetch to this machine's non-loopback address WORKS.
 *   N1  OUTBOUND LIMITED: with --egress-port, the same fetch FAILS while the same server on localhost still answers, and a
 *       protected port stays unreachable even though localhost is open.
 *   N2  the egress port cannot be a protected port, and must be a port.
 *   D0  the default protected ports include the room channel (3001) and the agent gateway (18789).
 *   P0  the relay's rule: exactly an allowlisted host on 443 passes; a subdomain, another host, another port, a
 *       look-alike suffix and an IP literal do not.
 *   N3  with --egress-port, SIX listed loopback listeners all refuse (EPERM), an unlisted one answers, no name resolves.
 *   P1  the relay refuses a non-allowlisted CONNECT with 403 and a plain-HTTP request with 405, and logs each as
 *       refused, naming the target.
 *   P2  the relay refuses to start with an empty allowlist or a non-hostname entry.
 *
 * NOT COVERED, by name: a real tunnel to the internet (the rows never leave this machine; the 12-17 12:56Z spike on
 * the card shows opencode.ai tunneled and api.telegram.org refused); OpenCode itself under the full profile (same
 * spike); localhost services other than the protected ports (open by design, so test fixtures work: a gap, named on
 * the card); reads through a process that runs outside the sandbox.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { PROJECT_DIR } from './helpers/harness.mjs';
import { allowed, startProxy, parseArgs as parseProxyArgs } from '../scripts/builder-egress-proxy.mjs';

const PROFILER = path.join(PROJECT_DIR, 'scripts', 'builder-sandbox.mjs');
const HAVE_SANDBOX_EXEC = spawnSync('which', ['sandbox-exec']).status === 0;
const SKIP = HAVE_SANDBOX_EXEC ? false : 'UNAVAILABLE: no sandbox-exec on this machine (a skip is not a pass)';
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'iso2387-')));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));   // the suite fails a NEW tmp leak (#1672)
const cleanEnv = () => { const e = { ...process.env }; delete e.NODE_TEST_CONTEXT; return e; };
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 60000, env: cleanEnv(), ...opts });

let n = 0;
function profile(args) {
  const r = sh(process.execPath, [PROFILER, ...args]);
  assert.equal(r.status, 0, `the profile generator ran (exit ${r.status}: ${(r.stderr || '').slice(0, 200)})`);
  const file = path.join(TMP, `profile-${++n}.sb`); fs.writeFileSync(file, r.stdout); return file;
}
const inBox = (file, cmd) => sh('sandbox-exec', ['-f', file, ...cmd]);
/** ASYNC, for rows whose server lives in THIS process: spawnSync would block the loop the server answers on. */
const inBoxAsync = (file, cmd) => new Promise((res) => {
  const c = spawn('sandbox-exec', ['-f', file, ...cmd], { env: cleanEnv() }); let out = ''; let err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  const t = setTimeout(() => c.kill('SIGKILL'), 30000);
  c.on('close', (status) => { clearTimeout(t); res({ status, stdout: out, stderr: err }); });
});

/** A fake home with a secret, and a worktree, tmp, write-also and read-also inside it (as bc-build's real layout is). */
function fakeHome() {
  const home = fs.mkdtempSync(path.join(TMP, 'home-'));
  const mk = (rel) => { const d = path.join(home, rel); fs.mkdirSync(d, { recursive: true }); return d; };
  const secretDir = mk('.agent-state/workspace'); fs.writeFileSync(path.join(secretDir, 'MEMORY.md'), 'room-secret-2387\n');
  const wt = mk('projects/wt'); fs.writeFileSync(path.join(wt, 'src.txt'), 'worktree-ok\n');
  const tmp = mk('run-tmp'); fs.writeFileSync(path.join(tmp, 't.txt'), 'tmp-ok\n');
  const also = mk('repo/.git'); fs.writeFileSync(path.join(also, 'HEAD'), 'gitdir-ok\n');
  const cfgDir = mk('.config/tool'); fs.writeFileSync(path.join(cfgDir, 'c.json'), 'dir-ok\n');
  const gitconfig = path.join(home, '.gitconfig'); fs.writeFileSync(gitconfig, 'file-ok\n');
  return { home, secretDir, wt, tmp, also, cfgDir, gitconfig, base: ['--worktree', wt, '--tmp', tmp, '--write-also', also] };
}

test('R0 CONTROL: without --confine-reads a file under the fake home is readable inside the sandbox', { skip: SKIP }, () => {
  const h = fakeHome();
  const r = inBox(profile(h.base), ['cat', path.join(h.secretDir, 'MEMORY.md')]);
  assert.equal(r.stdout.trim(), 'room-secret-2387', `the control read works (${(r.stderr || '').slice(0, 160)})`);
});

test('R1 CONTENTS UNDER THE ROOT DENIED: under --confine-reads a file is unreadable, its directory unlistable, a recursive grep finds nothing; stat still works', { skip: SKIP }, () => {
  const h = fakeHome(); const p = profile([...h.base, '--confine-reads', h.home]);
  const cat = inBox(p, ['cat', path.join(h.secretDir, 'MEMORY.md')]);
  assert.notEqual(cat.status, 0, 'cat of the secret fails'); assert.doesNotMatch(cat.stdout, /room-secret/, 'and prints nothing of it');
  const ls = inBox(p, ['ls', h.secretDir]); assert.notEqual(ls.status, 0, `listing the secret's directory fails (${ls.stdout.trim()})`);
  const grep = inBox(p, ['sh', '-c', `grep -r room-secret-2387 '${path.join(h.home, '.agent-state')}' 2>/dev/null; true`]);
  assert.equal(grep.stdout.trim(), '', 'the recursive grep that ran in the #2385 build finds nothing');
  const stat = inBox(p, ['stat', '-f', '%z', path.join(h.secretDir, 'MEMORY.md')]);
  assert.equal(stat.status, 0, `stat still works, so paths resolve (${(stat.stderr || '').slice(0, 160)})`);
});

test('R2 STILL READS WHERE IT WORKS: worktree, tmp, --write-also, --read-also (file and directory); outside the root stays readable', { skip: SKIP }, () => {
  const h = fakeHome(); const p = profile([...h.base, '--confine-reads', h.home, '--read-also', h.gitconfig, '--read-also', h.cfgDir]);
  for (const [label, file, want] of [['the worktree', path.join(h.wt, 'src.txt'), 'worktree-ok'], ['tmp', path.join(h.tmp, 't.txt'), 'tmp-ok'], ['--write-also', path.join(h.also, 'HEAD'), 'gitdir-ok'],
    ['--read-also file', h.gitconfig, 'file-ok'], ['--read-also directory', path.join(h.cfgDir, 'c.json'), 'dir-ok']]) {
    const r = inBox(p, ['cat', file]); assert.equal(r.stdout.trim(), want, `${label} is readable (${(r.stderr || '').slice(0, 160)})`);
  }
  const ls = inBox(p, ['ls', h.wt]); assert.match(ls.stdout, /src\.txt/, 'the worktree can be listed');
  const out = inBox(p, ['sh', '-c', `head -c 1 '${path.join(PROJECT_DIR, 'package.json')}' >/dev/null && ls /usr/bin >/dev/null`]);
  if (!PROJECT_DIR.startsWith(h.home)) assert.equal(out.status, 0, `outside the confined root, reads still work (${(out.stderr || '').slice(0, 160)})`);
});

test('R3 --read-also without --confine-reads is refused', () => {
  const h = fakeHome(); const r = sh(process.execPath, [PROFILER, ...h.base, '--read-also', h.gitconfig]);
  assert.notEqual(r.status, 0, 'refused'); assert.match(r.stderr, /--confine-reads/, 'naming the missing flag');
});

/** A server on LOOPBACK only. Nothing here listens on a non-loopback address: that raises the macOS firewall prompt
 * (it did, 12-17 12:59Z). The non-loopback rows judge a connect by its ERROR instead: refused (nothing listening, so
 * the packet left) versus EPERM (the sandbox stopped it before it left). */
async function loopServer() {
  const s = net.createServer((c) => c.end('HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nloop-ok'));
  await new Promise((r) => s.listen(0, '127.0.0.1', r)); return s;
}
async function closedPort() { const s = net.createServer(); await new Promise((r) => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise((r) => s.close(r)); return p; }
const connectTo = (host, port) => `const s=require('net').connect(${port},${JSON.stringify(host)});s.setTimeout(3000,()=>{console.log('TIMEOUT');process.exit(0)});s.on('connect',()=>{console.log('CONNECTED');process.exit(0)});s.on('error',e=>{console.log(e.code);process.exit(0)})`;
const fetchFrom = (url) => `fetch(${JSON.stringify(url)},{signal:AbortSignal.timeout(3000)}).then(r=>r.text()).then(t=>console.log(t.trim()),()=>console.log('FAIL'))`;
// 192.0.2.1 is TEST-NET-1 (RFC 5737): never routed, so no row depends on the internet. Unsandboxed, a connect to it
// times out or is unreachable; the egress rule answers EPERM at once, before a packet leaves. (This machine's OWN
// non-loopback address is no use here: measured 12-17 13:01Z, the sandbox counts it as localhost.)
const LAN = '192.0.2.1';
const NOLAN = false;

test('N0 CONTROL: without --egress-port a sandboxed connect to the non-loopback address is not stopped by the sandbox (anything but EPERM)', { skip: SKIP || NOLAN }, async () => {
  const h = fakeHome(); const port = await closedPort();
  const r = await inBoxAsync(profile(h.base), [process.execPath, '-e', connectTo(LAN, port)]);
  assert.notEqual(r.stdout.trim(), 'EPERM', `without the rule the sandbox does not stop it (got ${r.stdout.trim()}; ${(r.stderr || '').slice(0, 160)})`);
  assert.ok(r.stdout.trim().length > 0, 'and the probe printed a result');
});

test('N1 OUTBOUND LIMITED (decision de5f83ce, option A): with --egress-port only the relay port answers; the non-loopback connect and any other localhost server are stopped', { skip: SKIP || NOLAN }, async () => {
  const relay = await loopServer(); const other = await loopServer(); const h = fakeHome();
  try {
    const port = await closedPort();
    const p = profile([...h.base, '--egress-port', String(relay.address().port)]);
    assert.equal((await inBoxAsync(p, [process.execPath, '-e', connectTo(LAN, port)])).stdout.trim(), 'EPERM', 'the sandbox stops the non-loopback connect');
    assert.equal((await inBoxAsync(p, [process.execPath, '-e', fetchFrom(`http://127.0.0.1:${relay.address().port}/`)])).stdout.trim(), 'loop-ok', 'the relay port answers');
    assert.equal((await inBoxAsync(p, [process.execPath, '-e', connectTo('127.0.0.1', other.address().port)])).stdout.trim(), 'EPERM', 'another localhost server is unreachable: nothing else on this Mac');
  } finally { relay.close(); other.close(); }
});

test('N3 NOTHING LOCAL BUT THE RELAY with --egress-port: seven loopback listeners NOT named anywhere all refuse (no snapshot needed), the relay answers, no name resolves', { skip: SKIP }, async () => {
  const servers = await Promise.all(Array.from({ length: 8 }, () => loopServer())); const h = fakeHome();
  try {
    const ports = servers.map((s) => s.address().port); const relay = ports[7];
    const p = profile([...h.base, '--egress-port', String(relay)]);
    for (const port of ports.slice(0, 7)) assert.equal((await inBoxAsync(p, [process.execPath, '-e', connectTo('127.0.0.1', port)])).stdout.trim(), 'EPERM', `unlisted local port ${port} refuses: a service started after launch is covered too`);
    assert.equal((await inBoxAsync(p, [process.execPath, '-e', fetchFrom(`http://127.0.0.1:${relay}/`)])).stdout.trim(), 'loop-ok', 'the relay answers');
    assert.equal((await inBoxAsync(p, [process.execPath, '-e', "require('dns').lookup('example.com',(e,a)=>console.log(e?e.code:a))"])).stdout.trim(), 'ENOTFOUND', 'and no name resolves inside (no resolver socket)');
  } finally { for (const s of servers) s.close(); }
});

test('N2 the egress port must be a port and must not be protected', () => {
  const h = fakeHome();
  for (const bad of ['0', 'x', '70000']) assert.notEqual(sh(process.execPath, [PROFILER, ...h.base, '--egress-port', bad]).status, 0, `--egress-port ${bad} is refused`);
  const r = sh(process.execPath, [PROFILER, ...h.base, '--protect-ports', '4000', '--egress-port', '4000']);
  assert.notEqual(r.status, 0, 'a protected egress port is refused'); assert.match(r.stderr, /protected/, 'naming why');
});

test('D0 the default protected ports include the room channel (3001) and the agent gateway (18789)', () => {
  const h = fakeHome(); const r = sh(process.execPath, [PROFILER, ...h.base]);
  for (const p of [3141, 3143, 3001, 18789]) assert.match(r.stdout, new RegExp(`localhost:${p}"`), `the default profile denies ${p}`);
});

test('P0 the relay rule: exactly an allowlisted host on 443 passes; a subdomain, another host, port, look-alike or IP does not', () => {
  const o = { allow: ['opencode.ai'] };
  assert.equal(allowed('opencode.ai', 443, o), true);
  assert.equal(allowed('api.opencode.ai', 443, o), false, 'a subdomain is refused: exact names only (review, 12-17)');
  assert.equal(allowed('OpenCode.AI.', 443, o), true, 'case and a trailing dot are normalized');
  for (const [h, p, why] of [['api.telegram.org', 443, 'another host'], ['opencode.ai', 80, 'another port'], ['evilopencode.ai', 443, 'a look-alike suffix'],
    ['opencode.ai.evil.com', 443, 'the name as a prefix'], ['104.16.0.1', 443, 'an IP literal'], ['[::1]', 443, 'an IPv6 literal'], ['', 443, 'empty']]) {
    assert.equal(allowed(h, p, o), false, `${why} is refused (${h}:${p})`);
  }
});

test('P1 the relay refuses a non-allowlisted CONNECT (403) and plain HTTP (405), and logs both', async () => {
  const log = path.join(TMP, 'relay.log'); const server = await startProxy({ allow: ['opencode.ai'], log });
  const ask = (req) => new Promise((res) => { const c = net.connect(server.address().port, '127.0.0.1', () => c.write(req)); let b = ''; c.on('data', (d) => { b += d; }); c.on('close', () => res(b)); c.on('error', () => res(b)); });
  try {
    assert.match(await ask('CONNECT api.telegram.org:443 HTTP/1.1\r\nHost: api.telegram.org:443\r\n\r\n'), /^HTTP\/1\.1 403/, 'a non-allowlisted CONNECT gets 403');
    assert.match(await ask('GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n'), /^HTTP\/1\.1 405/, 'plain HTTP gets 405');
    const rows = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(rows.map((r) => [r.decision, r.reason]), [['refused', 'not-allowlisted'], ['refused', 'not-connect']], 'both are logged as refused');
    assert.equal(rows[0].target, 'api.telegram.org:443', 'naming the target');
  } finally { server.close(); }
});

test('P2 the relay will not start with an empty allowlist or a non-hostname entry', () => {
  assert.throws(() => parseProxyArgs(['--log', 'x']), /at least one host/);
  for (const bad of ['*.opencode.ai', 'localhost', 'http://opencode.ai', 'opencode.ai/path']) assert.throws(() => parseProxyArgs(['--allow', bad]), /not a hostname/, `${bad} is refused`);
});
