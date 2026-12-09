/**
 * #2289 — EVERY LINE THE GUEST RUNNER WRITES STARTS WITH AN ISO-8601 UTC TIME. The runner's log (launchd sends its stdout and
 * stderr to one file) had no time on most lines, so a count of holds or 503s could be taken but not when they happened, or
 * whether they came in streaks.
 *
 * THE REAL RUNNER (`scripts/guest-once.mjs`), a REAL REST server and a fake model, spawned once per row.
 *
 *   T1 A FULL WAKE (one mention, a published reply): every non-empty line on stdout AND stderr starts with one ISO UTC time,
 *      and no line carries two (the two lines that stamped themselves before now don't double up)
 *   T2 A MULTI-LINE WRITE (`--dry-run` prints the would-be post over several lines): every one of those lines is stamped,
 *      not only the first, because a reader greps lines, not writes
 *   T3 AN EARLY EXIT (an unknown seat, the runner's usage error): stamped too, so a failing launchd job's lines have times
 *   T4 NOTHING TO WAKE FOR (a second run after the mention is answered): the line that used to stamp itself is stamped once
 *
 * NOT COVERED, by name: the lock-held line (it needs a second runner racing the first; it takes the same console path as
 * T4's), lines written by a child process the runner might start (it starts none today), and the time's accuracy beyond
 * "a parseable instant within this test's run".
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { makeBoardFixture, startRestServer, PROJECT_DIR } from './helpers/harness.mjs';

const ROSTER_FILE = path.join(os.tmpdir(), `h2289-roster-${process.pid}.json`);
after(() => fs.rmSync(ROSTER_FILE, { force: true }));   // the suite's temp-folder check fails a new leak
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));

const STAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z) /;
const TWO_STAMPS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z /;

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};

function fakeOllama() {
  const conns = new Set();
  const srv = http.createServer((req, res) => {
    conns.add(req.socket);
    req.on('data', () => {}); req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: 'fake', message: { role: 'assistant', content: 'REPLY: Gizmo here.\nA second line.' }, done: true, done_reason: 'stop', prompt_eval_count: 40, eval_count: 9 }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => { for (const s of conns) { try { s.destroy(); } catch { /* gone */ } } srv.close(() => r()); }) })));
}

const mention = { id: 'm1', body: '@gizmo please look.', author: 'ada', attachedTo: null, attachments: [], mentions: ['gizmo'], postSeq: 1, createdAt: new Date(Date.now() - 3 * 60000).toISOString() };

async function withRunner(body) {
  const ollama = await fakeOllama();
  const rest = await startRestServer({ board: makeBoardFixture({ conversations: [mention], postSeqEpoch: '11111111-2222-4333-8444-555555555555', nextPostSeq: 2 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h2289-'));
  const stateFile = path.join(dir, 'gizmo.state.json');
  const children = new Set();
  try {
    const made = await api(rest.baseUrl, 'POST', '/api/agents', { seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: ollama.baseUrl }, residency: 'guest', by: 'ada' });
    assert.equal(made.status, 201, `the guest is created: ${made.text}`);
    const run = (args) => new Promise((resolve) => {
      const started = Date.now();
      const p = spawn(process.execPath, [path.join(PROJECT_DIR, 'scripts', 'guest-once.mjs'), ...args], { env: { ...process.env, SCRUM_BOARD_URL: rest.baseUrl, SCRUM_GUEST_STATE_FILE: stateFile }, stdio: ['ignore', 'pipe', 'pipe'] });
      children.add(p);
      let out = '', err = ''; p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
      p.on('close', (code) => { children.delete(p); resolve({ code, out, err, started, ended: Date.now() }); });
    });
    return await body({ run, base: rest.baseUrl });
  } finally { for (const c of children) { try { c.kill('SIGKILL'); } catch { /* gone */ } } await rest.stop(); await ollama.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Every non-empty line of both streams: stamped once, with an instant inside the run. Returns the lines checked. */
function assertStamped(r, label) {
  const lines = [...r.out.split('\n').map((l) => ['stdout', l]), ...r.err.split('\n').map((l) => ['stderr', l])].filter(([, l]) => l.length);
  assert.ok(lines.length > 0, `${label}: the runner wrote something to check`);
  for (const [stream, line] of lines) {
    const m = STAMP.exec(line);
    assert.ok(m, `${label}: a ${stream} line has no ISO UTC time at its start: ${JSON.stringify(line.slice(0, 160))}`);
    const t = Date.parse(m[1]);
    assert.ok(t >= r.started - 1000 && t <= r.ended + 1000, `${label}: the time ${m[1]} is inside the run`);
    assert.ok(!TWO_STAMPS.test(line), `${label}: a ${stream} line is stamped twice: ${JSON.stringify(line.slice(0, 160))}`);
  }
  return lines;
}

test('#2289 T1 a full wake: every stdout and stderr line starts with one ISO UTC time', { timeout: 120000 }, async () => {
  await withRunner(async ({ run }) => {
    const r = await run(['--seat', 'gizmo']);
    assert.equal(r.code, 0, `the runner ends clean: ${r.err}${r.out}`);
    const lines = assertStamped(r, 'T1');
    assert.ok(lines.length >= 2, `T1 checked more than one line (${lines.length})`);
  });
});

test('#2289 T2 a multi-line write (--dry-run): every line of it is stamped, not only the first', { timeout: 120000 }, async () => {
  await withRunner(async ({ run }) => {
    const r = await run(['--seat', 'gizmo', '--dry-run']);
    assert.equal(r.code, 0, `the runner ends clean: ${r.err}${r.out}`);
    const lines = assertStamped(r, 'T2');
    const at = lines.findIndex(([, l]) => /\[dry-run\] would post as/.test(l));
    assert.ok(at >= 0, `T2 the dry-run post was printed: ${r.out}`);
    assert.ok(lines.some(([, l]) => / A second line\.$/.test(l)), `T2 the reply's second line is its own stamped line: ${r.out}`);
  });
});

test('#2289 T3 an early exit (unknown seat) is stamped too', { timeout: 120000 }, async () => {
  await withRunner(async ({ run }) => {
    const r = await run(['--seat', 'nosuchseat']);
    assert.equal(r.code, 2, `the usage error exits 2: ${r.err}${r.out}`);
    assertStamped(r, 'T3');
  });
});

test('#2289 T4 nothing to wake for: the line that stamped itself before is stamped once, not twice', { timeout: 120000 }, async () => {
  await withRunner(async ({ run }) => {
    const first = await run(['--seat', 'gizmo']);
    assert.equal(first.code, 0, `the first run answers: ${first.err}${first.out}`);
    const r = await run(['--seat', 'gizmo']);
    assert.equal(r.code, 0, `the second run ends clean: ${r.err}${r.out}`);
    const lines = assertStamped(r, 'T4');
    assert.ok(lines.some(([, l]) => /: nothing to wake for/.test(l)), `T4 the second run had nothing to wake for: ${r.out}`);
  });
});
