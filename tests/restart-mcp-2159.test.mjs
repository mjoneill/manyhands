/**
 * #2159 — a hand restart of MCP ran no seat check. On 2026-11-30 a bare `launchctl kickstart` at 21:08:12Z dropped a
 * seat; the deploy that followed took its before-snapshot after that, reported "every seat is receiving again", and
 * nobody was told. deploy.sh's own advice for MCP stuck on the old tree was "kickstart it by hand".
 *
 * scripts/restart-mcp.sh is the hand restart with deploy.sh's seat check (#1324) and re-check (#2157).
 *
 * Each row runs the real script against a fake MCP (/channel/status) and a fake board (POST /api/conversations).
 * The "restart" is a curl to the fake, which switches it to its after-restart answers.
 *
 * ROWS
 *   H1  CONTROL (the 2026-11-30 failure): a seat receiving before the restart and absent through the window is NAMED in
 *       the room, as needing a human, after a MAINTENANCE notice
 *   H2  a seat absent at the settle that comes back during the window is posted once as "reconnected after Ns" and is
 *       NOT handed to a human
 *   H3  every seat back at the settle: no seat post at all (only the maintenance notice), and the script says so
 *   H4  no before-snapshot (MCP unreadable): it still restarts, and the room is told the check is UNMEASURED, exit 3
 *   H5  the operation lock is held by someone else: it refuses, exit 1, and the restart command never runs
 *   H6  the lock it took is released when it finishes, including on the re-check path
 *   H7  the ADVERTISED command, with neither DEPLOY_LOCK nor DEPLOY_SHA_STAMP set, refuses: exit 1, no restart, no post
 *       (an unlocked hand restart could land inside a deploy). CONTROL: RESTART_MCP_UNLOCKED=1 does restart, said aloud
 *   H8  deploy.sh's printed command survives a paste (spaces, quotes, $, ;) and an unset stamp prints an instruction
 *   H9  unknown hyphen-starting options are refused with exit 2, the valid options and "Nothing was restarted"
 *       before the lock is taken or the kick stand-in runs
 *   H10 a second reason is refused the same way before the lock or kick; one single-quoted reason still runs (CONTROL)
 *   H11 --settle/--as given another option as their value are refused before the lock or kick; valid values still
 *       pass the parser (CONTROL)
 *   H12 deploy.sh's stamp and lock hints both pass the single quoted reason MCP off .previous
 */
import './helpers/isolate-maintenance.mjs';   // #2176: never the live declaration
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'restart-mcp.sh');
const LOCKSH = path.join(ROOT, 'scripts', 'operation-lock.sh');
const seat = (lastClientRequestAt) => ({ streams: 1, sessions: 1, lastBeatAt: null, lastBeatOk: null, lastClientRequestAt });

/**
 * A fake MCP + board. `after(n)` gives the n-th /channel/status answer after the restart (n = 0 is the settle check).
 * `before` is the answer before the restart, or null for "MCP cannot be read".
 */
async function fake({ before, after }) {
  const posts = [];
  let restarted = false;
  let kicks = 0;
  let n = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === '/kick') { restarted = true; kicks++; res.end('ok'); return; }
    if (req.url === '/channel/status') {
      const body = restarted ? after(n++) : before;
      if (body == null) { res.statusCode = 503; res.end('down'); return; }
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); return;
    }
    if (req.method === 'POST' && req.url === '/api/conversations') {
      let s = ''; req.on('data', (d) => { s += d; }).on('end', () => { posts.push(JSON.parse(s)); res.statusCode = 201; res.end('{}'); });
      return;
    }
    res.statusCode = 404; res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  return { base, posts, kicks: () => kicks, close: () => new Promise((r) => srv.close(r)) };
}

function run(f, { lock, extraEnv = {}, args = ['test restart'] } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env };
    delete env.DEPLOY_LOCK; delete env.DEPLOY_SHA_STAMP;
    const p = spawn('sh', [SCRIPT, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...env,
        ...(lock ? { DEPLOY_LOCK: lock } : {}),
        RESTART_MCP_STATUS_URL: `${f.base}/channel/status`,
        SEAT_DEFER_POST_URL: `${f.base}/api/conversations`,
        RESTART_MCP_KICK: `curl -fsS ${f.base}/kick >/dev/null`,
        RESTART_MCP_SETTLE: '0.2',
        RESTART_MCP_RECHECK: '3',
        RESTART_MCP_INTERVAL: '0.2',
        RESTART_MCP_HOLDER: 'tester-restart-mcp',
        ...extraEnv,
      },
    });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

const tmpDirs = [];
const tmpLock = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rmcp-2159-')); tmpDirs.push(d); return path.join(d, 'operation-lock.json'); };
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
const lockStatus = (lock) => execFileSync('sh', [LOCKSH, 'status'], { env: { ...process.env, DEPLOY_LOCK: lock }, encoding: 'utf8' });
const now = () => new Date(Date.now() + 60_000).toISOString();   // "has spoken since the restart"
const BEFORE = { seats: { ada: seat('2026-11-30T21:00:00.000Z'), bo: seat('2026-11-30T21:00:00.000Z') } };

test('#2159 H1 CONTROL a seat dropped by the hand restart and absent through the window is named in the room', { timeout: 30000 }, async () => {
  const f = await fake({ before: BEFORE, after: () => ({ seats: { bo: seat(now()) } }) });
  const lock = tmpLock();
  try {
    const r = await run(f, { lock });
    assert.equal(r.code, 0, r.out + r.err);
    assert.equal(f.kicks(), 1, 'the restart ran once');
    assert.match(f.posts[0].body, /^MAINTENANCE: restarting com\.scrumboard\.mcp by hand/, 'the room is told before the restart');
    const named = f.posts.filter((p) => /recovers on its own next tool call/.test(p.body));   // #2175 wording
    assert.equal(named.length, 1, `exactly one naming post: ${JSON.stringify(f.posts)}`);
    assert.match(named[0].body, /ada\s+dropped/);
    assert.doesNotMatch(named[0].body, /\bbo\b/, 'the seat that came back is not named');
    assert.ok(f.posts.every((p) => p.author === 'board'));
  } finally { await f.close(); }
});

test('#2159 H2 a seat that comes back during the window is posted once as reconnected, never handed to a human', { timeout: 30000 }, async () => {
  const f = await fake({ before: BEFORE, after: (n) => ({ seats: { bo: seat(now()), ...(n >= 3 ? { ada: seat(now()) } : {}) } }) });
  const lock = tmpLock();
  try {
    const r = await run(f, { lock });
    assert.equal(r.code, 0, r.out + r.err);
    const seatPosts = f.posts.filter((p) => !/^MAINTENANCE/.test(p.body));
    assert.equal(seatPosts.length, 1, JSON.stringify(f.posts));
    assert.match(seatPosts[0].body, /↩ ada reconnected \d+s after the MCP restart/);
    assert.doesNotMatch(seatPosts[0].body, /needs a human|⛔/);
  } finally { await f.close(); }
});

test('#2159 H3 every seat back at the settle: no seat post, only the maintenance notice', { timeout: 30000 }, async () => {
  const f = await fake({ before: BEFORE, after: () => ({ seats: { ada: seat(now()), bo: seat(now()) } }) });
  const lock = tmpLock();
  try {
    const r = await run(f, { lock });
    assert.equal(r.code, 0, r.out + r.err);
    assert.deepEqual(f.posts.map((p) => p.body.slice(0, 11)), ['MAINTENANCE']);
    assert.match(r.out, /✓ every seat that was receiving before the restart is receiving again/);
  } finally { await f.close(); }
});

test('#2159 H4 no before-snapshot: it still restarts, and the room is told the check is UNMEASURED', { timeout: 30000 }, async () => {
  const f = await fake({ before: null, after: () => ({ seats: {} }) });
  const lock = tmpLock();
  try {
    const r = await run(f, { lock });
    assert.equal(r.code, 3, r.out + r.err);
    assert.equal(f.kicks(), 1, 'a wedged MCP is still restarted');
    const u = f.posts.filter((p) => /UNMEASURED/.test(p.body));
    assert.equal(u.length, 1, JSON.stringify(f.posts));
    assert.match(u[0].body, /no before-snapshot/);
    assert.match(u[0].body, /\/mcp reconnect/);
  } finally { await f.close(); }
});

test('#2159 H5 the operation lock held by someone else: refuses, and the restart never runs', { timeout: 30000 }, async () => {
  const f = await fake({ before: BEFORE, after: () => ({ seats: {} }) });
  const lock = tmpLock();
  execFileSync('sh', [LOCKSH, 'acquire', 'deploy', 'someone-else', 'a deploy in flight'], { env: { ...process.env, DEPLOY_LOCK: lock } });
  try {
    const r = await run(f, { lock });
    assert.equal(r.code, 1, r.out + r.err);
    assert.equal(f.kicks(), 0, 'no restart under someone else\'s lock');
    assert.deepEqual(f.posts, [], 'and nothing posted');
    assert.match(lockStatus(lock), /someone-else/, 'their lock is untouched');
  } finally { await f.close(); }
});

test('#2159 H6 the lock it took is released when it finishes, on the plain path and on the re-check path', { timeout: 30000 }, async () => {
  for (const after of [() => ({ seats: { ada: seat(now()), bo: seat(now()) } }), () => ({ seats: { bo: seat(now()) } })]) {
    const f = await fake({ before: BEFORE, after });
    const lock = tmpLock();
    try {
      const r = await run(f, { lock });
      assert.equal(r.code, 0, r.out + r.err);
      assert.match(lockStatus(lock), /free/, `lock released: ${lockStatus(lock)}`);
    } finally { await f.close(); }
  }
});

test('#2159 H7 the advertised command with no lock location refuses; RESTART_MCP_UNLOCKED=1 is the said-aloud override', { timeout: 30000 }, async () => {
  const f = await fake({ before: BEFORE, after: () => ({ seats: { ada: seat(now()), bo: seat(now()) } }) });
  try {
    const r = await run(f, {});
    assert.equal(r.code, 1, r.out + r.err);
    assert.match(r.out, /operation lock UNAVAILABLE: set DEPLOY_SHA_STAMP/);
    assert.equal(f.kicks(), 0, 'no restart without the lock');
    assert.deepEqual(f.posts, [], 'and nothing posted');
    const o = await run(f, { extraEnv: { RESTART_MCP_UNLOCKED: '1' } });
    assert.equal(o.code, 0, o.out + o.err);
    assert.equal(f.kicks(), 1, 'CONTROL: the explicit override restarts');
    assert.match(o.out, /restarting UNLOCKED/);
  } finally { await f.close(); }
});

/** deploy.sh's two messages print restart_mcp_hint; the helper is lifted out of deploy.sh itself, not copied */
function hint(env) {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy.sh'), 'utf8');
  const fn = (name) => { const m = src.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm')) ?? src.match(new RegExp(`^${name}\\(\\) \\{.*\\}$`, 'm')); assert.ok(m, `${name} is in deploy.sh`); return m[0]; };
  const clean = { PATH: process.env.PATH, ...env };
  return execFileSync('sh', ['-c', `${fn('shq')}\n${fn('restart_mcp_hint')}\nrestart_mcp_hint`], { env: clean, encoding: 'utf8' });
}

test('#2159 H8 the advertised command survives a paste: the stamp path and the reason arrive intact; unset prints an instruction, not a command', () => {
  const nasty = "/tmp/a b/it's $HOME;x.json";
  const h = hint({ DEPLOY_SHA_STAMP: nasty });
  assert.match(h, /^DEPLOY_SHA_STAMP=.* sh scripts\/restart-mcp\.sh /);
  // paste it into a shell, with the script swapped for something that prints what it received
  const probe = h.replace(' sh scripts/restart-mcp.sh ', ` ${process.execPath} -e 'console.log(JSON.stringify([process.env.DEPLOY_SHA_STAMP, process.argv[1]]))' `);
  const got = JSON.parse(execFileSync('sh', ['-c', probe], { env: { PATH: process.env.PATH, HOME: '/nowhere' }, encoding: 'utf8' }));
  assert.deepEqual(got, [nasty, 'MCP off .previous'], 'no word-splitting, no expansion, no redirection');
  assert.match(hint({ DEPLOY_LOCK: '/x y/lock.json' }), /^DEPLOY_LOCK='\/x y\/lock\.json' sh scripts\/restart-mcp\.sh/);
  const unset = hint({});
  assert.doesNotMatch(unset, /[<>]/, 'no placeholder that a shell would read as a redirection');
  assert.doesNotMatch(unset, /^\S+=/, 'not shaped like a command');
  assert.match(unset, /after setting DEPLOY_SHA_STAMP/);
});

/** #2748 — parser rows stay off the network: fake curl answers both endpoints, and the kick only writes a file. */
function offlineEnv(dir, kickFile) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh
case " $* " in *" -X POST "*) exit 0 ;; esac
printf '%s' '{"seats":{"ada":{"streams":1,"sessions":1,"lastBeatAt":null,"lastBeatOk":null,"lastClientRequestAt":"2099-01-01T00:00:00.000Z"}}}'
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'mktemp'), `#!/bin/sh
[ "$1" = "-t" ] || exit 1
f="$RMCP_TEST_TMP/\${2##*/}.\$\$"
( set -C; : > "$f" ) || exit 1
printf '%s\\n' "$f"
`, { mode: 0o755 });
  const shq = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;
  return {
    PATH: `${bin}:${process.env.PATH}`,
    RMCP_TEST_TMP: dir,
    RESTART_MCP_KICK: `printf kicked > ${shq(kickFile)}`,
    RESTART_MCP_SETTLE: '0.1',
    RESTART_MCP_RECHECK: '1',
    RESTART_MCP_INTERVAL: '0.1',
    RESTART_MCP_HOLDER: 'tester-restart-mcp',
    RESTART_MCP_STATUS_URL: 'http://offline.invalid/channel/status',
    SEAT_DEFER_POST_URL: 'http://offline.invalid/api/conversations',
  };
}
async function runOffline(args) {
  const lock = tmpLock();
  const dir = path.dirname(lock);
  const kick = path.join(dir, 'kicked');
  const r = await run({ base: 'http://offline.invalid' }, { lock, args, extraEnv: offlineEnv(dir, kick) });
  return { ...r, lock, kick };
}
function assertRefused(r, name) {
  assert.equal(r.code, 2, `${name}: ${r.out}${r.err}`);
  assert.match(r.out, /valid options/, `${name}: names the valid options`);
  assert.match(r.out, /Nothing was restarted/, `${name}: says nothing was restarted`);
  assert.equal(fs.existsSync(r.kick), false, `${name}: the kick stand-in file never appears`);
  assert.doesNotMatch(r.out + r.err, /operation lock|🔒|🔓/, `${name}: the lock is never touched`);
  assert.equal(fs.existsSync(r.lock), false, `${name}: no lock file is left`);
  assert.match(lockStatus(r.lock), /free/, `${name}: the lock is free`);
}

test('#2748 H9 unknown hyphen-starting options are refused before the lock or kick', { timeout: 30000 }, async () => {
  for (const args of [['--bogus'], ['-x'], ['MCP off .previous', '--bogus']]) {
    const r = await runOffline(args);
    assertRefused(r, args.join(' '));
    const bad = args.find((a) => a.startsWith('-'));
    assert.ok(r.out.includes(bad), `names ${bad}: ${r.out}`);
    assert.match(r.out, /--settle <run id>/);
    assert.match(r.out, /--as <seat>/);
  }
});

test('#2748 H10 a second reason is refused before the lock or kick; one quoted reason still runs', { timeout: 30000 }, async () => {
  for (const args of [['first reason', 'second reason'], ['first reason', '--as', 'gizmo', 'second reason']]) {
    const r = await runOffline(args);
    assertRefused(r, args.join(' '));
    assert.match(r.out, /second reason/);
  }
  // CONTROL: the single quoted reason deploy.sh's hint passes still reaches the stand-in restart
  const r = await runOffline(['MCP off .previous']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /MCP restarted/);
  assert.equal(fs.readFileSync(r.kick, 'utf8'), 'kicked');
  assert.match(lockStatus(r.lock), /free/, 'the lock it took is released');
});

test('#2748 H11 --settle and --as refuse another option as their value before the lock or kick', { timeout: 30000 }, async () => {
  for (const [args, opt] of [
    [['--settle', '--as', 'gizmo'], '--settle'],
    [['--as', '--settle', 'run-1'], '--as'],
    [['--settle', '-x', '--as', 'gizmo'], '--settle'],
    [['--as', '--bogus'], '--as'],
  ]) {
    const r = await runOffline(args);
    assertRefused(r, args.join(' '));
    assert.ok(r.out.includes(opt), `names ${opt}: ${r.out}`);
  }
  // CONTROL: a valid --as value and the quoted reason still reach the stand-in restart
  const ok = await runOffline(['--as', 'gizmo', 'MCP off .previous']);
  assert.equal(ok.code, 0, ok.out + ok.err);
  assert.equal(fs.readFileSync(ok.kick, 'utf8'), 'kicked');
  assert.match(lockStatus(ok.lock), /free/);
  // CONTROL: valid --settle/--as values pass the parser and reach the lock, even when someone else holds it
  const lock = tmpLock();
  const dir = path.dirname(lock);
  const kick = path.join(dir, 'kicked');
  execFileSync('sh', [LOCKSH, 'acquire', 'deploy', 'someone-else', 'a deploy in flight'], { env: { ...process.env, DEPLOY_LOCK: lock } });
  const held = await run({ base: 'http://offline.invalid' }, {
    lock, args: ['--settle', 'run-123', '--as', 'gizmo', 'MCP off .previous'], extraEnv: offlineEnv(dir, kick),
  });
  assert.equal(held.code, 1, held.out + held.err);
  assert.match(held.out + held.err, /HELD|someone-else/, 'valid --settle/--as reached the lock instead of an argument refusal');
  assert.doesNotMatch(held.out, /valid options|Nothing was restarted/);
  assert.equal(fs.existsSync(kick), false, 'the stand-in kick never runs under someone else\'s lock');
  assert.match(lockStatus(lock), /someone-else/, 'their lock is untouched');
});

test('#2748 H12 deploy.sh\'s stamp and lock hints both pass the single quoted reason MCP off .previous', () => {
  for (const vars of [{ DEPLOY_SHA_STAMP: '/x/sha-integrity.json' }, { DEPLOY_LOCK: '/x/lock.json' }]) {
    const h = hint(vars);
    assert.match(h, /sh scripts\/restart-mcp\.sh 'MCP off \.previous'$/, h);
    const probe = h.replace(' sh scripts/restart-mcp.sh ', ` ${process.execPath} -e 'console.log(JSON.stringify(process.argv.slice(1)))' `);
    const got = JSON.parse(execFileSync('sh', ['-c', probe], { env: { PATH: process.env.PATH, HOME: '/nowhere' }, encoding: 'utf8' }));
    assert.deepEqual(got, ['MCP off .previous']);
  }
});
