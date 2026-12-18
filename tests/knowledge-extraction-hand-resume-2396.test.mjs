/**
 * #2396 item 6 — resume ONE named extraction job by hand, from its checkpoint, with no model call.
 *
 * Getting a dropped job back used to mean a sharer's fresh "re-run", which asks the model again (.r1 on 12-17 had 3,173
 * claims checkpointed and paid for). `scripts/extract-once.mjs --resume <jobId>` runs intake.resumeByHand(jobId):
 *
 *   H1  a DROPPED job whose checkpoint stops before `publish` is resumed: its finish is announced, it leaves `pending`,
 *       and its `dropped` record says when it was resumed and which run it became (the drop stays on record)
 *   H2  a job whose checkpoint is BEFORE the model's answers is refused, and nothing is resumed: a hand resume never pays
 *   H3  a job that already FINISHED is refused: there is nothing to resume
 *   H4  a job with NO checkpoint is refused
 *   H5  a job in neither list but with a checkpoint (the 12-17 .r1 was dropped before `dropped` existed) is resumed, its
 *       url read from the checkpointed source
 *   H6  a resume that fails is reported as failed, the job is not marked resumed, and the state file is unchanged
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIntake } from '../core/knowledge-extraction-intake.mjs';

const U = 'https://example.test/articles/long-report';
const RUN = 'https://scrumboard.local/activity/run-00000000-0000-4000-8000-000000000001';

function harness({ snap, resume = async () => ({ runId: RUN, outcome: 'complete', published: [{ iri: 'a' }, { iri: 'b' }], rejected: [] }), file = null }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-hand-2396-'));
  const stateFile = path.join(dir, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify(file ?? { cursor: 'ps1.c', mode: 'seq', pending: [], dropped: [{ jobId: 'job-a', url: U, postId: 'p1', reason: 'resume gave up after 3 failed resumes: 503', at: '2026-12-17T18:07:18Z' }] }));
  const calls = { resume: 0, told: [] };
  const extractor = {
    async state() { return snap; },
    async resume({ jobId }) { calls.resume += 1; return resume(jobId); },
    async run() { throw new Error('a hand resume never starts a job'); },
  };
  const intake = createIntake({ boardUrl: 'http://board.invalid', stateFile, sourcesDir: path.join(dir, 'sources'), fetchSource: async () => { throw new Error('no fetch'); },
    extractor, modelKey: 'fake', prompt: 'p', sharers: new Set(['gizmo']), fetchImpl: async () => { throw new Error('a hand resume reads no posts'); },
    log: () => {}, report: async (e) => { calls.told.push(e); return { ok: true }; }, now: () => '2026-12-18T05:00:00.000Z' });
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  return { intake, calls, state, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const atPublish = { jobId: 'job-a', runId: RUN, next: ['publish'], values: { source: { url: U } } };

test('#2396 H1 — a dropped job checkpointed before publish is resumed by hand: finish announced, the drop marked resumed', async () => {
  const h = harness({ snap: atPublish });
  try {
    const r = await h.intake.resumeByHand('job-a');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(h.calls.resume, 1);
    assert.deepEqual([r.runId, r.published, r.url], [RUN, 2, U]);
    assert.deepEqual(h.calls.told.map((e) => e.kind), ['start', 'finish'], 'announced like a tick\'s resume');
    const d = h.state().dropped;
    assert.equal(d.length, 1, 'the drop stays on record');
    assert.deepEqual([d[0].resumedAt, d[0].runId], ['2026-12-18T05:00:00.000Z', RUN]);
  } finally { h.done(); }
});

test('#2396 H2 — a job checkpointed before the model\'s answers is refused and nothing is resumed: a hand resume never pays', async () => {
  const h = harness({ snap: { ...atPublish, next: ['extract'] } });
  try {
    const r = await h.intake.resumeByHand('job-a');
    assert.equal(r.ok, false);
    assert.match(r.reason, /ask the model again/);
    assert.equal(h.calls.resume, 0);
  } finally { h.done(); }
});

test('#2396 H3 — a job that already finished is refused', async () => {
  const h = harness({ snap: { ...atPublish, next: [] } });
  try {
    const r = await h.intake.resumeByHand('job-a');
    assert.equal(r.ok, false); assert.match(r.reason, /already finished/); assert.equal(h.calls.resume, 0);
  } finally { h.done(); }
});

test('#2396 H4 — a job with no checkpoint is refused', async () => {
  const h = harness({ snap: { jobId: 'job-z', runId: null, next: [], values: {} } });
  try {
    const r = await h.intake.resumeByHand('job-z');
    assert.equal(r.ok, false); assert.match(r.reason, /no checkpoint/); assert.equal(h.calls.resume, 0);
  } finally { h.done(); }
});

test('#2396 H5 — a job in neither list but with a checkpoint is resumed, its url read from the checkpointed source', async () => {
  const h = harness({ snap: { ...atPublish, jobId: 'job-r1' }, file: { cursor: 'ps1.c', mode: 'seq', pending: [] } });
  try {
    const r = await h.intake.resumeByHand('job-r1');
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.url, U, 'the url comes from the checkpoint');
    assert.equal(h.calls.told.at(-1).url, U);
  } finally { h.done(); }
});

test('#2396 H6 — a resume that fails is reported as failed; the job is not marked resumed and the state file is unchanged', async () => {
  const h = harness({ snap: atPublish, resume: async () => { throw new Error('injected: the executor is down'); } });
  try {
    const s0 = h.state();
    const r = await h.intake.resumeByHand('job-a');
    assert.equal(r.ok, false); assert.match(r.reason, /injected: the executor is down/);
    assert.deepEqual(h.state(), s0, 'unchanged');
    assert.deepEqual(h.calls.told.map((e) => e.kind), ['start', 'fail']);
  } finally { h.done(); }
});
