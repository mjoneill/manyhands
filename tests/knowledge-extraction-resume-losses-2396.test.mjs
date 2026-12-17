/**
 * #2396 — the intake must not lose a pending job without a trace. Found on 12-17: a job whose publish died was resumed
 * twice and then dropped, and the tick that dropped it died on a 503 before printing why, so its reason, its fail notice
 * and the job itself were gone. These rows hold the tick to what its own header promises.
 *
 *   L1  a pending job gets MAX_RESUME_ATTEMPTS failed resumes before it is given up, not one fewer (a queued job starts at
 *       attempts: 1, and that first count is the run, not a resume)
 *   L2  a given-up job stays in the state file under `dropped`, with its url, job id and reason, and a later tick keeps it
 *   L3  a board read that fails AFTER the resume loop does not throw away the tick: tick() returns its summary with
 *       `readError`, the resume's failure in `failed`, the state already written, and the cursor where it was
 *   L4  `dropped` is bounded, so a long outage cannot grow the state file without limit
 *   L5  the same holds when the page read is REFUSED (409) and the re-seed's own head read then fails (503): the
 *       summary comes back with `readError`, the cursor is unmoved, and no resync is recorded
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIntake, MAX_RESUME_ATTEMPTS, MAX_DROPPED } from '../core/knowledge-extraction-intake.mjs';

const U = 'https://example.test/articles/long-report';
const CURSOR = 'ps1.test-cursor';

function harness({ boardStatus = () => 200, resume } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-losses-2396-'));
  const stateFile = path.join(dir, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ cursor: CURSOR, mode: 'seq', pending: [{ jobId: 'job-a', url: U, postId: 'p1', since: '2026-12-17T17:04:24Z', attempts: 1, chars: 100 }] }));
  const calls = { resume: 0, reads: 0 };
  const extractor = {
    async resume() { calls.resume += 1; return resume(calls.resume); },
    async run() { throw new Error('no new job in these rows'); },
  };
  const fetchImpl = async (url) => {
    calls.reads += 1;
    const status = boardStatus(calls.reads, String(url));
    if (status === 409) return new Response(JSON.stringify({ error: 'cursor refused', code: 'CURSOR_EPOCH' }), { status, headers: { 'content-type': 'application/json' } });
    if (status !== 200) return new Response(JSON.stringify({ error: 'the graph could not be read', code: 'GRAPH_DISCOVERY_UNAVAILABLE' }), { status, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ conversations: [], nextAfterSeq: CURSOR }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const intake = createIntake({ boardUrl: 'http://board.invalid', stateFile, sourcesDir: path.join(dir, 'sources'), fetchSource: async () => { throw new Error('no fetch'); },
    extractor, modelKey: 'fake', prompt: 'p', sharers: new Set(['gizmo']), fetchImpl, log: () => {} });
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  return { intake, calls, state, stateFile, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const failing = () => { throw new Error('injected: the executor is down'); };

test('#2396 L1 — a pending job gets MAX_RESUME_ATTEMPTS failed resumes before it is given up, not one fewer', async () => {
  const h = harness({ resume: failing });
  try {
    for (let i = 1; i < MAX_RESUME_ATTEMPTS; i++) {
      await h.intake.tick();
      assert.ok(h.state().pending.some((p) => p.jobId === 'job-a'), `still pending after failed resume ${i} of ${MAX_RESUME_ATTEMPTS}`);
    }
    const last = await h.intake.tick();
    assert.equal(h.calls.resume, MAX_RESUME_ATTEMPTS, `resumed exactly ${MAX_RESUME_ATTEMPTS} times`);
    assert.ok(!h.state().pending.some((p) => p.jobId === 'job-a'), 'given up after the last one');
    assert.ok(last.failed.some((f) => /gave up/.test(f.reason)), `the give-up is in the summary (${JSON.stringify(last.failed)})`);
  } finally { h.done(); }
});

test('#2396 L2 — a given-up job stays in the state file under `dropped`, with its reason, and a later tick keeps it', async () => {
  const h = harness({ resume: failing });
  try {
    for (let i = 0; i < MAX_RESUME_ATTEMPTS; i++) await h.intake.tick();
    const d = h.state().dropped;
    assert.ok(Array.isArray(d) && d.length === 1, `one dropped record (${JSON.stringify(h.state())})`);
    assert.equal(d[0].jobId, 'job-a');
    assert.equal(d[0].url, U);
    assert.match(d[0].reason, /injected: the executor is down/);
    assert.ok(typeof d[0].at === 'string' && d[0].at, 'when it was dropped');
    await h.intake.tick();   // nothing pending now: an ordinary read-only tick still writes the file
    assert.equal(h.state().dropped?.length, 1, 'a later tick keeps the record');
  } finally { h.done(); }
});

test('#2396 L3 — a board read that fails after the resume loop returns the summary instead of throwing it away', async () => {
  const h = harness({ resume: failing, boardStatus: () => 503 });
  try {
    const t = await h.intake.tick();
    assert.match(t.readError ?? '', /503/, `the read failure is named (${JSON.stringify(t)})`);
    assert.ok(t.failed.some((f) => f.jobId === 'job-a' && /injected/.test(f.reason)), 'the resume failure is in the summary');
    const s = h.state();
    assert.equal(s.cursor, CURSOR, 'the cursor did not move');
    assert.equal(s.pending.find((p) => p.jobId === 'job-a')?.resumeFailures, 1, 'the failed resume was counted in the file');
  } finally { h.done(); }
});

test('#2396 L4 — `dropped` keeps only the newest MAX_DROPPED records', async () => {
  const h = harness({ resume: failing });
  try {
    const old = Array.from({ length: MAX_DROPPED }, (_, k) => ({ jobId: `old-${k}`, url: `${U}/${k}`, reason: 'old', at: `2026-12-01T00:00:${String(k).padStart(2, '0')}Z` }));
    fs.writeFileSync(h.stateFile, JSON.stringify({ ...h.state(), dropped: old }));
    for (let i = 0; i < MAX_RESUME_ATTEMPTS; i++) await h.intake.tick();
    const d = h.state().dropped;
    assert.equal(d.length, MAX_DROPPED, `bounded at ${MAX_DROPPED}`);
    assert.equal(d.at(-1).jobId, 'job-a', 'the newest is kept');
    assert.ok(!d.some((x) => x.jobId === 'old-0'), 'the oldest is the one let go');
  } finally { h.done(); }
});

test('#2396 L5 — a refused cursor (409) whose re-seed read then fails (503) still returns the summary, cursor unmoved', async () => {
  const h = harness({ resume: failing, boardStatus: (n) => (n === 1 ? 409 : 503) });
  try {
    const t = await h.intake.tick();
    assert.match(t.readError ?? '', /503/, `the re-seed failure is named (${JSON.stringify(t)})`);
    assert.ok(t.failed.some((f) => f.jobId === 'job-a' && /injected/.test(f.reason)), 'the resume failure is in the summary');
    const s = h.state();
    assert.equal(s.cursor, CURSOR, 'the cursor did not move');
    assert.equal((s.resyncs ?? []).length, 0, 'no resync was recorded for a re-seed that never read the head');
    assert.equal(s.pending.find((p) => p.jobId === 'job-a')?.resumeFailures, 1, 'the failed resume was counted in the file');
  } finally { h.done(); }
});
