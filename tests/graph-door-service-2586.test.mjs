/**
 * #2586 — the door service: the claims read from the graph, the recall index's vectors, a second index for what recall
 * never embeds (consolidated claims, idea texts, source titles), and the question's own vector. Fakes for all four.
 *
 *   S1  before the claims could be read, the answer says the graph could not be searched — never "nothing close"
 *   S2  the embedder down: words still answer, and the answer says meaning could not be searched and why
 *   S3  a claim recall never embedded is embedded by the door's own index and found by meaning on a later ask
 *   S4  the claims are read once and kept; a moved version reads them again
 *   S17-S19  #2591: warmed at start, the first question has a copy, or shares the reading, or (it failed) reads as before
 *   S20-S27  #2591: the copy is read again before it is too old to use, with nobody asking; one reading at a time; a failed
 *            one is tried again later; and a refusal says what happened and when to ask again
 *   S28-S32  #2789: the search index is built at start, in pieces, with nobody asking; also after a start that failed; the log says who built it
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDoorService } from '../core/graph-door-service.mjs';
import { createRecallEngine } from '../core/knowledge-recall.mjs';

const SK = 'http://www.w3.org/2004/02/skos/core#';
const C = (n) => `https://scrumboard.local/concept/${n}`;
const GUIDE = 'https://scrumboard.local/source/guide';
const lit = (v) => ({ type: 'literal', value: String(v) });
const iri = (v) => ({ type: 'uri', value: v });
const crow = (a, s, p, o, x, st = 'machine-extracted') => ({ a: iri(a), s: iri(C(s)), p: iri(p), o: o.startsWith('c:') ? iri(C(o.slice(2))) : lit(o), blk: iri(`${GUIDE}/block/1`), x: lit(x), st: lit(st) });
const ROWS = [
  crow('urn:a:1', 'sprint-cancellation', `${SK}definition`, 'Only the Product Owner has the authority to cancel the Sprint.', 'Only the Product Owner has the authority to cancel the Sprint.', 'machine-consolidated'),
  crow('urn:a:2', 'daily-scrum', `${SK}definition`, 'The Daily Scrum is a 15-minute event for the Developers.', 'The Daily Scrum is a 15-minute event for the Developers.'),
];
// meaning: "stop/end/cancel" words on axis 0, "daily/meeting" on axis 1
const vec = (t) => { const s = String(t).toLowerCase(); return [/(cancel|stop|end|kill|halt)/.test(s) ? 1 : 0, /(daily|meeting|standup|15-minute)/.test(s) ? 1 : 0, 0.05]; };
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'door2586s-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const CFG = { ok: true, minScore: 0.6, maxItems: 2, quietPosts: 20, minChars: 80, deadlineMs: 2000 };

const LOADING = 'the graph could not be searched: the saved copy of the claims was over 60 minutes old, and a new one is still loading. Ask again in a few seconds.';
const UNREAD = 'the graph could not be searched: the saved copy of the claims was over 60 minutes old, and a new one could not be read. Ask again in a few minutes.';

let ROWS_LIVE = [];
function world(t, { embedDown = false, claimsReady = true, version = () => 'v1', now = undefined, staleRefuseMs = undefined, deadlineMs = 2000, beforeRead = null, log = () => {} } = {}) {
  ROWS_LIVE = [...ROWS];
  const d = tmp(t);
  const st = { reads: 0, embeds: 0, ready: claimsReady };
  const embed = async (texts) => { st.embeds++; if (embedDown) throw new Error('injected: embedder down'); return texts.map(vec); };
  // the recall index holds only the extracted claim (urn:a:2), never the consolidated one, as on the live board
  const main = createRecallEngine({ readConfig: () => CFG, queryClaims: async () => [{ a: iri('urn:a:2'), gist: lit(ROWS[1].x.value) }], embed, model: 'fake',
    indexFile: path.join(d, 'recall.jsonl'), maxEmbed: 50, maxEmbedChars: 60000, log: () => {} });
  const svc = createDoorService({
    readClaims: async () => { st.reads++; if (beforeRead) await beforeRead(st.reads); if (!st.ready) throw new Error('injected: the executor is not answering'); return [...ROWS_LIVE]; },
    readTitles: async () => [{ src: iri(GUIDE), name: lit('The Scrum Guide') }],
    claimsVersion: async () => version(),
    main, embed, model: 'fake', indexFile: path.join(d, 'door.jsonl'), deadlineMs, rebuildEveryMs: 0, log, ...(now ? { now } : {}), ...(staleRefuseMs ? { staleRefuseMs } : {}),
  });
  return { st, main, svc };
}

test('S1 claims not readable: the graph could not be searched, which is not "nothing close"', async (t) => {
  const { svc } = world(t, { claimsReady: false });
  const r = await svc.ask('who can cancel a sprint');
  assert.equal(r.available, false);
  assert.match(r.reason, /could not be searched/);
  assert.doesNotMatch(JSON.stringify(r), /holds nothing close/);
});

test('S2 the embedder down: words still answer, and the answer says meaning could not be searched', async (t) => {
  const { svc } = world(t, { embedDown: true });
  const r = await svc.ask('who can cancel a sprint');
  assert.equal(r.available, true);
  assert.equal(r.ideas[0].idea, 'sprint cancellation');
  assert.match(r.searched.meaningUnavailable, /embedder down/);
});

test('S3 a claim recall never embedded is embedded by the door and found by meaning on a later ask', async (t) => {
  const { svc } = world(t);
  await svc.ask('warm up');
  await svc.idle();
  const r = await svc.ask('who may halt one');   // no shared word with the definition: meaning only
  assert.equal(r.searched.byMeaning, true);
  assert.equal(r.ideas[0].idea, 'sprint cancellation', JSON.stringify(r.ideas.map((i) => i.idea)));
});

test('S4 the claims are read once and kept; a moved version reads them again', async (t) => {
  let v = 'v1';
  const { svc, st } = world(t, { version: () => v });
  await svc.ask('cancel'); await svc.ask('daily scrum');
  assert.equal(st.reads, 1);
  v = 'v2';
  await svc.ask('cancel');
  assert.equal(st.reads, 2);
});

test('S5 a moved version answers from the old copy only while saying so; a withdrawn claim is gone once the re-read lands', async (t) => {
  let v = 'v1';
  const { svc, st } = world(t, { version: () => v });
  assert.equal((await svc.ask('cancel')).stale, undefined, 'a confirmed copy is not called stale');
  ROWS_LIVE.splice(0, 1);   // the definition is withdrawn
  v = 'v2';
  const during = await svc.ask('who can cancel a sprint');
  if (during.ideas.some((i) => i.idea === 'sprint cancellation')) assert.match(during.stale ?? '', /claims as of/, 'an old copy names itself');
  await svc.idle();
  const after = await svc.ask('who can cancel a sprint');
  assert.ok(!after.ideas.some((i) => i.idea === 'sprint cancellation'), JSON.stringify(after.ideas));
  assert.equal(st.reads, 2);
});

test('S6 the version cannot be read: the copy is disclosed as unconfirmed, and past the hard limit the door refuses', async (t) => {
  let clock = 1_000_000;
  let fail = false;
  const { svc, st } = world(t, { version: () => { if (fail) throw new Error('injected: version read failed'); return 'v1'; }, now: () => clock, staleRefuseMs: 60 * 60_000 });
  await svc.ask('cancel');
  fail = true; st.ready = false;   // the executor is gone: neither the version nor the claims can be read
  clock += 20 * 60_000;
  const old = await svc.ask('cancel');
  assert.equal(old.available, true);
  assert.match(old.stale, /could not be confirmed/);
  clock += 50 * 60_000;
  const refused = await svc.ask('cancel');
  assert.equal(refused.available, false);
  assert.match(refused.reason, /could not be searched/);
});

test('S7 the version moved and every re-read fails: the old copy is disclosed, and past the hard limit the door refuses', async (t) => {
  let clock = 1_000_000; let v = 'v1';
  const { svc, st } = world(t, { version: () => v, now: () => clock, staleRefuseMs: 60 * 60_000 });
  await svc.ask('cancel');
  v = 'v2'; st.ready = false;   // the claims changed, and they can no longer be read
  clock += 20 * 60_000;
  const old = await svc.ask('cancel');
  assert.equal(old.available, true);
  assert.match(old.stale, /claims as of/);
  clock += 50 * 60_000;
  const refused = await svc.ask('cancel');
  assert.equal(refused.available, false, JSON.stringify(refused).slice(0, 300));
  assert.match(refused.reason, /could not be searched/);
});

test('S8 the version cannot be read but the claims can: a fresh read is current as of that read, and every answer names it', async (t) => {
  let clock = 1_000_000; let fail = false;
  const { svc, st } = world(t, { version: () => { if (fail) throw new Error('injected: version read failed'); return 'v1'; }, now: () => clock, staleRefuseMs: 60 * 60_000 });
  await svc.ask('cancel');
  fail = true;
  for (let i = 0; i < 6; i++) {   // ninety minutes of failed version reads, with the claims re-read as they age
    clock += 15 * 60_000;
    const r = await svc.ask('cancel');
    await svc.idle();
    assert.equal(r.available, true, `the claims themselves were read within ${15} minutes, so they are not refused`);
    assert.match(r.stale, /could not be confirmed/, 'every answer says the version was not confirmed');
    assert.ok(Date.parse(r.searched.claimsAsOf) >= clock - 15 * 60_000 - 1, `the copy is never older than one re-read interval: ${r.searched.claimsAsOf}`);
  }
  assert.ok(st.reads >= 6, `the claims were re-read as they aged (${st.reads})`);
});

test('S9 a change that leaves the version alone (an equal-count edit) shows within the re-read age, and the answer says that is the limit', async (t) => {
  let clock = 1_000_000;
  const { svc } = world(t, { version: () => 'v1', now: () => clock });
  const before = await svc.ask('who can cancel a sprint');
  assert.equal(before.ideas[0].idea, 'sprint cancellation');
  assert.match(before.means, /older than 15 minutes is re-read, and carries stale/, 'the answer names how old an unflagged copy can be');
  // the definition is re-worded in place: same claim count, same version
  ROWS_LIVE[0] = { ...ROWS_LIVE[0], o: { type: 'literal', value: 'Only the Product Owner may end the Sprint early.' }, x: { type: 'literal', value: 'Only the Product Owner may end the Sprint early.' } };
  const same = await svc.ask('who can cancel a sprint');
  assert.ok(JSON.stringify(same).includes('authority to cancel'), 'inside the re-read age the old copy is served (this is the disclosed limit)');
  clock += 16 * 60_000;
  await svc.ask('who can cancel a sprint');   // starts the re-read, off this question's time
  await svc.idle();
  const after = await svc.ask('who may end the sprint early');
  assert.ok(JSON.stringify(after).includes('may end the Sprint early'), JSON.stringify(after.ideas).slice(0, 300));
});

test('S10 the version matches but the 15-minute re-read fails: the copy is flagged as overdue, and past the hard limit refused', async (t) => {
  let clock = 1_000_000;
  const { svc, st } = world(t, { version: () => 'v1', now: () => clock, staleRefuseMs: 60 * 60_000 });
  await svc.ask('cancel');
  st.ready = false;   // the version still answers; the claims read fails
  clock += 20 * 60_000;
  await svc.ask('cancel'); await svc.idle();   // the overdue re-read is started, and fails
  const overdue = await svc.ask('cancel');
  assert.equal(overdue.available, true);
  assert.match(overdue.stale ?? '', /claims as of/, 'a copy past the re-read age is never served unflagged');
  clock += 50 * 60_000;
  const refused = await svc.ask('cancel');
  assert.equal(refused.available, false, JSON.stringify(refused).slice(0, 200));
});

test('S11 the hour counts from the READ on every path: a count match at minute 14, then failures, still refuses at minute 61', async (t) => {
  for (const after of ['version fails', 'version moves']) {
    let clock = 1_000_000; let v = 'v1'; let fail = false;
    const { svc, st } = world(t, { version: () => { if (fail) throw new Error('injected'); return v; }, now: () => clock, staleRefuseMs: 60 * 60_000 });
    await svc.ask('cancel');
    clock += 14 * 60_000;
    await svc.ask('cancel');   // the count matches: confirmed, but the copy is still the one read at minute 0
    st.ready = false;
    if (after === 'version fails') fail = true; else v = 'v2';
    clock += 47 * 60_000;      // minute 61 since the read
    const r = await svc.ask('cancel');
    assert.equal(r.available, false, `${after}: a 61-minute-old copy is not used (${JSON.stringify(r).slice(0, 160)})`);
  }
});

test('S12 the door fills its own index gently: batches of at most 8, with a pause between, so a question never queues behind a long batch', async (t) => {
  const d = tmp(t);
  const calls = [];
  const many = Array.from({ length: 30 }, (_, i) => crow(`urn:m:${i}`, `idea-${i}`, `${SK}definition`, `Definition number ${i} of a thing.`, `Definition number ${i} of a thing.`, 'machine-consolidated'));
  const embed = async (texts) => { calls.push({ n: texts.length, at: Date.now() }); return texts.map(vec); };
  const svc = createDoorService({
    readClaims: async () => many, readTitles: async () => [], claimsVersion: async () => 'v1', main: null, embed, model: 'fake',
    indexFile: path.join(d, 'door.jsonl'), deadlineMs: 2000, rebuildEveryMs: 0, fillPauseMs: 80, log: () => {},
  });
  await svc.ask('definition');
  await svc.idle();
  const batches = calls.filter((c) => c.n > 1);
  assert.ok(batches.length >= 4, `the fill took several batches (${calls.map((c) => c.n)})`);
  assert.ok(batches.every((c) => c.n <= 8), `no batch over 8 (${calls.map((c) => c.n)})`);
  for (let i = 1; i < batches.length; i++) assert.ok(batches[i].at - batches[i - 1].at >= 75, `a pause between batches (${batches[i].at - batches[i - 1].at} ms)`);
});

const EDITED = 'Only the Product Owner may end the Sprint early.';
const editSprint = () => { ROWS_LIVE[0] = { ...ROWS_LIVE[0], o: lit(EDITED), x: lit(EDITED) }; };

test('S13 the version matches and the copy is past the hard limit: the question waits for the new reading and is answered from it, unflagged', async (t) => {
  let clock = 1_000_000;
  let release; let secondStarted;
  const gate = new Promise((r) => { release = r; });
  const started = new Promise((r) => { secondStarted = r; });
  const { svc, st } = world(t, {
    version: () => 'v1', now: () => clock, staleRefuseMs: 60 * 60_000,
    beforeRead: async (n) => { if (n === 2) { secondStarted(); await gate; } },
  });
  await svc.ask('who can cancel a sprint');
  assert.equal(st.reads, 1);
  editSprint();
  clock += 61 * 60_000;
  let done = false;
  const asking = svc.ask('who may end the sprint early').then((r) => { done = true; return r; });
  await started;
  assert.equal(st.reads, 2);
  assert.equal(done, false, 'the question waits for the new reading');
  release();
  const r = await asking;
  assert.equal(r.available, true, JSON.stringify(r).slice(0, 200));
  assert.equal(r.stale, undefined, 'answered from the new reading, unflagged');
  assert.ok(JSON.stringify(r).includes('may end the Sprint early'), JSON.stringify(r.ideas).slice(0, 300));
  assert.ok(!JSON.stringify(r).includes('authority to cancel'), 'the old copy is not the one answered from');
  assert.equal(st.reads, 2, 'exactly one new reading');
});

test('S14 the version matches and the copy is past the hard limit, but the new reading outlasts the time left: refused as now, and the next question is answered once it lands', async (t) => {
  let clock = 1_000_000;
  let release; let secondStarted;
  const gate = new Promise((r) => { release = r; });
  const started = new Promise((r) => { secondStarted = r; });
  const { svc, st } = world(t, {
    version: () => 'v1', now: () => clock, staleRefuseMs: 60 * 60_000, deadlineMs: 400,
    beforeRead: async (n) => { if (n === 2) { secondStarted(); await gate; } },
  });
  t.after(() => release());
  const keepAlive = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keepAlive));
  await svc.ask('cancel');
  editSprint();
  clock += 61 * 60_000;
  let done = false;
  const asking = svc.ask('who may end the sprint early').then((r) => { done = true; return r; });
  await started;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(done, false, 'the question waits up to the time left for the new reading');
  const r = await asking;
  assert.equal(r.available, false, JSON.stringify(r).slice(0, 200));
  assert.equal(r.reason, LOADING);
  release();
  await svc.idle();
  const next = await svc.ask('who may end the sprint early');
  assert.equal(next.available, true, JSON.stringify(next).slice(0, 200));
  assert.equal(next.stale, undefined);
  assert.ok(JSON.stringify(next).includes('may end the Sprint early'), JSON.stringify(next.ideas).slice(0, 300));
  assert.equal(st.reads, 2);
});

test('S15 the version matches and the copy is past the hard limit, but the new reading fails: refused, and ask does not throw', async (t) => {
  let clock = 1_000_000;
  let failed = false;
  const { svc, st } = world(t, {
    version: () => 'v1', now: () => clock, staleRefuseMs: 60 * 60_000,
    beforeRead: async (n) => { if (n === 2) { await new Promise((r) => setTimeout(r, 30)); failed = true; } },
  });
  await svc.ask('cancel');
  st.ready = false;
  clock += 61 * 60_000;
  let r;
  await assert.doesNotReject(async () => { r = await svc.ask('cancel'); });
  assert.equal(failed, true, 'the refusal came after the new reading failed');
  assert.equal(r.available, false, JSON.stringify(r).slice(0, 200));
  assert.equal(r.reason, UNREAD);
  assert.equal(st.reads, 2);
});

test('S16 the version matches and the copy is past the re-read age but under the hard limit: answered at once with the flag, without waiting for the new reading', async (t) => {
  let clock = 1_000_000;
  let release; let secondStarted;
  const gate = new Promise((r) => { release = r; });
  const started = new Promise((r) => { secondStarted = r; });
  const { svc, st } = world(t, {
    version: () => 'v1', now: () => clock, staleRefuseMs: 60 * 60_000, deadlineMs: 300,
    beforeRead: async (n) => { if (n === 2) { secondStarted(); await gate; } },
  });
  t.after(() => release());
  await svc.ask('cancel');
  clock += 20 * 60_000;
  const r = await svc.ask('cancel');
  assert.equal(r.available, true, JSON.stringify(r).slice(0, 200));
  assert.match(r.stale ?? '', /claims as of .*: the 15-minute re-read is overdue, so an edit since may not show/);
  await started;
  assert.equal(st.reads, 2, 'the re-read was started');
  release();
  await svc.idle();
});

test('S17 warmed at start: the first question is answered from that reading, and starts none of its own', async (t) => {
  const { svc, st } = world(t);
  await svc.warm();
  assert.equal(st.reads, 1, 'the warm-up read the claims');
  const r = await svc.ask('who can cancel a sprint');
  assert.equal(r.available, true, JSON.stringify(r).slice(0, 200));
  assert.equal(r.stale, undefined);
  assert.equal(st.reads, 1, 'no further claims reading');
  await svc.warm();
  assert.equal(st.reads, 1, 'warming again with a copy in hand reads nothing');
});

test('S18 a question that arrives during the warm-up shares its reading', async (t) => {
  let release; const gate = new Promise((r) => { release = r; });
  const { svc, st } = world(t, { beforeRead: () => gate });
  t.after(() => release());
  const warming = svc.warm();
  for (let i = 0; i < 200 && st.reads === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(st.reads, 1, 'PRECONDITION: the warm-up is reading');
  const asked = svc.ask('who can cancel a sprint');
  setTimeout(release, 50);
  const r = await asked;
  assert.equal(r.available, true, JSON.stringify(r).slice(0, 200));
  await warming;
  assert.equal(st.reads, 1, 'one reading for both');
});

test('S19 a warm-up that fails does not throw, and the first question reads the claims itself', async (t) => {
  const { svc, st } = world(t, { claimsReady: false });
  await svc.warm();
  assert.equal(st.reads, 1);
  st.ready = true;
  const r = await svc.ask('who can cancel a sprint');
  assert.equal(r.available, true, JSON.stringify(r).slice(0, 200));
  assert.equal(st.reads, 2);
});

const MIN = 60_000;
/** A service whose clock the test moves, and whose readings from the second on can be held or failed. */
function aging(t, opts = {}) {
  const c = { clock: 1_000_000, held: null };
  const x = world(t, { now: () => c.clock, staleRefuseMs: 60 * MIN, ...opts, beforeRead: async (n) => { if (n > 1 && c.held) await c.held; } });
  c.hold = () => { let go; c.held = new Promise((r) => { go = r; }); t.after(() => go()); return () => { c.held = null; go(); }; };
  return { ...x, c };
}

test('S20 #2591 nobody asks for fifty minutes: the claims are read again, and the first question after the hour is answered at once from that reading', async (t) => {
  const { svc, st, c } = aging(t);
  await svc.warm();
  c.clock += 49 * MIN; await svc.refresh();
  assert.equal(st.reads, 1, 'not yet');
  c.clock += 1 * MIN; await svc.refresh();
  assert.equal(st.reads, 2, 'read again, with no question');
  c.clock += 11 * MIN;   // sixty-one minutes after the first reading
  const r = await svc.ask('who can cancel a sprint');
  assert.equal(r.available, true, JSON.stringify(r).slice(0, 200));
  assert.equal(r.stale, undefined);
  assert.equal(st.reads, 2, 'the question paid for no reading');
});

test('S21 #2591 a refresh that fails does not throw, is not repeated at once, and is tried again three minutes later', async (t) => {
  const { svc, st, c } = aging(t);
  await svc.warm();
  c.clock += 50 * MIN; st.ready = false;
  await svc.refresh();
  assert.equal(st.reads, 2);
  c.clock += 2 * MIN; await svc.refresh();
  assert.equal(st.reads, 2, 'two minutes later: not yet');
  st.ready = true;
  c.clock += 1 * MIN; await svc.refresh();
  assert.equal(st.reads, 3, 'three minutes later: tried again');
  c.clock += 8 * MIN;    // sixty-one minutes after the first reading
  assert.equal((await svc.ask('cancel')).available, true);
  assert.equal(st.reads, 3);
});

test('S22 #2591 a slow refresh is never doubled: more ticks start nothing, and a question shares it', async (t) => {
  const { svc, st, c } = aging(t);
  await svc.warm();
  const release = c.hold();
  c.clock += 50 * MIN;
  const slow = svc.refresh();
  for (let i = 0; i < 5; i++) { c.clock += 4 * MIN; await Promise.race([svc.refresh(), new Promise((r) => setTimeout(r, 20))]); }
  assert.equal(st.reads, 2, 'one reading, twenty minutes of ticks');
  const asked = svc.ask('cancel');
  setTimeout(release, 30);
  assert.equal((await asked).available, true);
  await slow;
  assert.equal(st.reads, 2, 'the question shared it');
});

test('S23 #2591 two ticks while the version is still being asked for start one reading between them', async (t) => {
  let answer; let slowly = false; let asks = 0;
  const { svc, st, c } = aging(t, { version: () => { if (!slowly) return 'v1'; asks++; return new Promise((r) => { answer = r; }); } });
  await svc.warm();
  slowly = true; c.clock += 50 * MIN;
  const a = svc.refresh(); c.clock += 4 * MIN; const b = svc.refresh();
  assert.equal(asks, 1, 'the second tick asked nothing');
  answer('v1'); await Promise.all([a, b]);
  assert.equal(st.reads, 2);
});

test('S24 #2591 the start-up reading failed and nobody asks: the next refresh reads the claims', async (t) => {
  const { svc, st, c } = aging(t, { claimsReady: false });
  await svc.warm();
  st.ready = true;
  c.clock += 1 * MIN; await svc.refresh();
  assert.equal(st.reads, 2);
  assert.equal((await svc.ask('cancel')).available, true);
  assert.equal(st.reads, 2);
});

test('S25 #2591 past the hour with the version unreadable or moved, a question waits for the new reading instead of refusing at once', async (t) => {
  for (const how of ['unreadable', 'moved']) {
    let v = () => 'v1';
    const { svc, st, c } = aging(t, { version: () => v() });
    await svc.ask('cancel');
    c.clock += 61 * MIN;
    v = how === 'moved' ? () => 'v2' : () => { throw new Error('injected: version read failed'); };
    const r = await svc.ask('cancel');
    assert.equal(r.available, true, `${how}: ${JSON.stringify(r).slice(0, 200)}`);
    assert.equal(st.reads, 2);
    if (how === 'moved') assert.equal(r.stale, undefined);
    else assert.match(r.stale, /could not be confirmed/, 'the answer says so');
  }
});

test('S27 #2591 past the hour, a question that shares a reading begun before the claims moved is answered from it, and told they have changed since', async (t) => {
  let v = 'v1';
  const { svc, st, c } = aging(t, { version: () => v });
  await svc.warm();
  const release = c.hold();
  c.clock += 50 * MIN;
  const slow = svc.refresh();
  for (let i = 0; i < 200 && st.reads === 1; i++) await new Promise((r) => setTimeout(r, 5));
  c.clock += 11 * MIN; v = 'v2';
  const asked = svc.ask('cancel');
  setTimeout(release, 30);
  const r = await asked; await slow;
  assert.equal(r.available, true, JSON.stringify(r).slice(0, 200));
  assert.match(r.stale ?? '', /the claims have changed since/);
});

test('S26 #2591 past the hour, every refusal says whether the new reading is loading or failed, and when to ask again', async (t) => {
  for (const how of ['same', 'unreadable', 'moved']) for (const reading of ['slow', 'failing']) {
    let v = () => 'v1';
    const { svc, st, c } = aging(t, { version: () => v(), deadlineMs: 200 });
    const alive = setInterval(() => {}, 1000); t.after(() => clearInterval(alive));
    await svc.ask('cancel');
    c.clock += 61 * MIN;
    if (how !== 'same') v = how === 'moved' ? () => 'v2' : () => { throw new Error('injected: version read failed'); };
    if (reading === 'slow') c.hold(); else st.ready = false;
    const r = await svc.ask('cancel');
    assert.equal(r.reason, reading === 'slow' ? LOADING : UNREAD, `${how}, ${reading}`);
  }
});

/** #2789 — the board, with every look at recall's index noted: `load` is its file being read, `build` the search index being built. */
function watched(t, opts = {}) {
  const w = world(t, opts); const seen = [];
  const { load, vectorOf } = w.main;
  w.main.load = () => { seen.push('load'); return load(); };
  w.main.vectorOf = (a) => { if (seen.at(-1) !== 'build') seen.push('build'); if (w.st.breakBuild) throw new Error('injected: the index cannot be built'); return vectorOf(a); };
  return { ...w, seen };
}

test('S28 #2789 warmed at start: the search index is built before anyone asks, and the first question builds nothing', async (t) => {
  const said = []; const { svc, seen } = watched(t, { log: (m) => said.push(m) });
  await svc.warm();
  assert.ok(seen.includes('build'), 'built without a question');
  assert.equal(said.filter((m) => /^\[#2789\] the search index was built by the start: \d+ ms, after reading its files in \d+, \d+, \d+ ms$/.test(m)).length, 1, `and the log says so, once: ${said}`);
  seen.length = 0;
  const r = await svc.ask('who can cancel a sprint');
  assert.equal(r.ideas[0].idea, 'sprint cancellation');
  assert.deepEqual(seen, [], 'the question neither read an index file nor built');
});

test('S29 #2789 the start-up work is done in pieces: other requests get a turn between reading the index files and building', async (t) => {
  const { svc, seen } = watched(t);
  let on = true; const others = () => { if (!on) return; if (seen.at(-1) !== 'others') seen.push('others'); setImmediate(others); };
  t.after(() => { on = false; });
  others();
  await svc.warm();
  on = false;
  assert.deepEqual(seen.filter((x) => x !== 'others'), ['load', 'build'], 'PRECONDITION: one reading of the file, then one build');
  assert.ok(seen.slice(seen.indexOf('load'), seen.indexOf('build')).includes('others'), `nothing else ran in between: ${seen}`);
});

test('S32 #2789 a question that arrives in a rest builds the index itself: it is built once, and the log says a question built it, never the start', async (t) => {
  const said = []; const { svc, main, seen } = watched(t, { log: (m) => said.push(m) });
  let asked = null; const { load } = main;
  main.load = () => { const r = load(); setImmediate(() => { asked ??= svc.ask('who can cancel a sprint'); }); return r; };   // the turn after the first piece is a rest
  await svc.warm();
  assert.equal((await asked).ideas[0].idea, 'sprint cancellation', 'CONTROL: the question was asked, and answered');
  assert.deepEqual(seen, ['load', 'build'], 'built once, by whichever came first');
  const lines = said.filter((m) => m.startsWith('[#2789]'));
  assert.equal(lines.length, 1, `one line: ${lines}`);
  assert.match(lines[0], /^\[#2789\] the search index was already built by a question when the start reached it, after reading its files in \d+, \d+, \d+ ms$/);
});

test('S30 #2789 the claims could not be read at start: the background reading that makes up for it also builds the index', async (t) => {
  const { svc, st, seen } = watched(t, { claimsReady: false });
  await svc.warm();
  assert.ok(!seen.includes('build'), 'PRECONDITION: nothing to build from');
  st.ready = true;
  await svc.refresh();
  assert.ok(seen.includes('build'), 'built without a question');
});

test('S31 #2789 a build that fails at start does not throw, and the first question builds it', async (t) => {
  const said = []; const { svc, st, seen } = watched(t, { log: (m) => said.push(m) });
  st.breakBuild = true;
  await svc.warm();
  assert.match(said.join('\n'), /the search index was not built at start \(the first question will build it\): injected/);
  assert.doesNotMatch(said.join('\n'), /claims were not read/, 'and the claims are not blamed');
  st.breakBuild = false; seen.length = 0;
  const r = await svc.ask('who can cancel a sprint');
  assert.equal(r.ideas[0].idea, 'sprint cancellation');
  assert.ok(seen.includes('build'));
});
