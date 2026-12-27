/**
 * #2336 — `ci-verdict <sha> --wait`: wait for CI's verdict with spaced checks, a cap, and a quota guard.
 *
 * On 12-09 three `gh run watch` sessions drained the account's GitHub quota to 0/5000 (#2314); since then every seat
 * hand-wrote `sleep N; ci-verdict`, and twice on 12-10 the hand-picked N landed while CI was still pending. These rows
 * drive the real loop with a fake `gh` that counts its calls and an injected clock, so a 45-minute wait runs instantly.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitVerdict, EXIT } from '../tools/ci-verdict.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'ci-verdict.mjs');
const SHA = 'a'.repeat(40);
const roots = [];
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

// A fake gh: `run list` answers in_progress until the Nth call, then completed/<final>; `api rate_limit` answers
// <remaining>. Every call is appended to calls.log so a row can count them.
function fakeGh({ greenOn = Infinity, final = 'success', remaining = 4000, empty = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ciwait-2336-'));
  roots.push(dir);
  const log = path.join(dir, 'calls.log');
  const gh = path.join(dir, 'gh');
  fs.writeFileSync(gh, `#!/bin/sh
echo "$*" >> "${log}"
case "$1 $2" in
  "api rate_limit") echo '{"resources":{"core":{"limit":5000,"remaining":${remaining},"reset":1800000000}}}' ;;
  "run list") ${empty ? "echo '[]'; exit 0;" : ''} n=$(grep -c '^run list' "${log}"); if [ "$n" -ge ${greenOn === Infinity ? 999999 : greenOn} ]; then echo '[{"databaseId":7,"status":"completed","conclusion":"${final}","workflowName":"CI","url":"u"}]'; else echo '[{"databaseId":7,"status":"in_progress","conclusion":"","workflowName":"CI","url":"u"}]'; fi ;;
  *) echo "unexpected: $*" >&2; exit 9 ;;
esac
`);
  fs.chmodSync(gh, 0o755);
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  return { gh, calls };
}

// An injected clock: sleep advances it, so the loop's own arithmetic decides when the cap is reached.
function clock() {
  let t = Date.parse('2026-12-10T19:00:00Z');
  const slept = [];
  return { now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; }, slept };
}

test('#2336 W1 pending, pending, green → exit 0 after exactly 3 checks, gaps spaced at least 2 minutes', async () => {
  const f = fakeGh({ greenOn: 3 });
  const c = clock();
  const lines = [];
  const r = await waitVerdict(SHA, { gh: f.gh, now: c.now, sleep: c.sleep, log: (l) => lines.push(l) });
  assert.equal(r.code, EXIT.GREEN);
  assert.equal(f.calls().filter((l) => l.startsWith('run list')).length, 3);
  assert.equal(c.slept.length, 2);
  assert.ok(c.slept.every((ms) => ms >= 120_000), `gaps ${c.slept}`);
  assert.ok(lines.some((l) => /^\d\d:\d\dZ pending \(run 7 in_progress\)/.test(l)), lines.join('\n'));
});

test('#2336 W2 a red is reported as red the moment it lands', async () => {
  const f = fakeGh({ greenOn: 2, final: 'failure' });
  const c = clock();
  const r = await waitVerdict(SHA, { gh: f.gh, now: c.now, sleep: c.sleep, log: () => {} });
  assert.equal(r.code, EXIT.RED);
});

test('#2336 W3 still pending at the cap → PENDING (4), never green, and the spacing keeps a 45-minute wait to ≤ 14 checks', async () => {
  const f = fakeGh({});
  const c = clock();
  const r = await waitVerdict(SHA, { gh: f.gh, now: c.now, sleep: c.sleep, log: () => {}, maxMinutes: 45 });
  assert.equal(r.code, EXIT.PENDING);
  assert.match(r.why, /still pending after 45 min/);
  const checks = f.calls().filter((l) => l.startsWith('run list')).length;
  assert.ok(checks >= 2 && checks <= 14, `checks ${checks}`);
  assert.ok(c.slept.reduce((a, b) => a + b, 0) <= 45 * 60_000, 'never sleeps past the cap');
});

test('#2336 W4 a low API budget stops before the next check: PENDING with the budget named, and no further run list', async () => {
  const f = fakeGh({ remaining: 150 });
  const c = clock();
  const r = await waitVerdict(SHA, { gh: f.gh, now: c.now, sleep: c.sleep, log: () => {} });
  assert.equal(r.code, EXIT.PENDING);
  assert.match(r.why, /API budget low: 150 left/);
  assert.equal(f.calls().filter((l) => l.startsWith('run list')).length, 1, 'only the first check ran');
});

test('#2336 W5 the CLI flag: --wait --max 0 does one check and reports pending with the CLI exit code', () => {
  const f = fakeGh({});
  const r = spawnSync(process.execPath, [CLI, SHA, '--wait', '--max', '0'], { env: { ...process.env, CI_VERDICT_GH: f.gh }, encoding: 'utf8' });
  assert.equal(r.status, EXIT.PENDING, r.stdout + r.stderr);
  assert.match(r.stdout, /still pending after 0 min/);
});

test('#2336 W6 a sha with NO run stops after ~5 minutes with NO RUN (3), not a PENDING at the cap (review of b3c91826)', async () => {
  const f = fakeGh({ empty: true });
  const c = clock();
  const r = await waitVerdict(SHA, { gh: f.gh, now: c.now, sleep: c.sleep, log: () => {} });
  assert.equal(r.code, EXIT.NO_RUN);
  assert.match(r.why, /no CI run appeared within 5 min/);
  assert.ok(f.calls().filter((l) => l.startsWith('run list')).length <= 3);
});

// #1793 — the server job may now run 60 minutes, so a wait started at push must outlast it, and a wait that gives up
// must never read like a result (12-27: a watcher stopped at 45 minutes and its stop was taken for the run's end).
test('#1793 W7 with no --max the wait outlasts the 60-minute job: its cap is 65 minutes', async () => {
  const f = fakeGh({});
  const c = clock();
  const t0 = c.now();
  const r = await waitVerdict(SHA, { gh: f.gh, now: c.now, sleep: c.sleep, log: () => {} });
  assert.equal(r.code, EXIT.PENDING);
  assert.match(r.why, /after 65 min/);
  assert.ok(c.now() - t0 > 60 * 60_000, `it waited ${(c.now() - t0) / 60_000} min, not past the job's 60`);
});

test('#1793 W8 a wait that stops says it stopped, with no result; a result says it is the result', () => {
  const pending = spawnSync(process.execPath, [CLI, SHA, '--wait', '--max', '0'], { env: { ...process.env, CI_VERDICT_GH: fakeGh({}).gh }, encoding: 'utf8' });
  assert.equal(pending.status, EXIT.PENDING);
  const last = pending.stdout.trim().split('\n').filter((l) => /^\s+ci /.test(l)).at(-1);
  assert.match(last, /no result yet: I stopped watching/, pending.stdout);
  const green = spawnSync(process.execPath, [CLI, SHA, '--wait'], { env: { ...process.env, CI_VERDICT_GH: fakeGh({ greenOn: 1 }).gh }, encoding: 'utf8' });
  assert.equal(green.status, EXIT.GREEN, green.stdout + green.stderr);
  assert.match(green.stdout, /ci GREEN — the run's result:/);
  assert.doesNotMatch(green.stdout, /stopped watching/);
});
