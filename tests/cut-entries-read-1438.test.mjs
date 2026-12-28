/**
 * #1438 — THE ONE READ of a seat's cuts (core/cut-entries-read.mjs), used by its page AND by the runner deciding whether
 * to call the writer, so the two can never disagree about a cut. Through the real executor and graph client.
 *
 *   R1  EACH CUT HAS ONE STATE, oldest first: 'written' (text kept), 'pending' (no entry yet), 'taken-out' (a post or chat
 *       message the cut carried is gone, whether or not an entry was ever written), 'expired' (older than the seat's keep
 *       days, even before the sweep reaches it), 'skipped' (the runner recorded that it skipped the writer, and why).
 *   R2  ONLY 'pending' IS WRITABLE: writable() is true for a pending cut and false for every other state.
 *   R3  THE SKIP IS RECORDED: cutentry.skip marks a cut with when and why; a skip on a cut that already has text is
 *       refused; a skipped cut is never written.
 *   R4  THE READ IS THE SEAT'S OWN: another seat's cuts never appear.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { readCuts, writable } from '../core/cut-entries-read.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const DSID = 'r1438-test'; const PERSON = 'https://scrumboard.local/person/'; const ENTITY = 'https://scrumboard.local/entity/';
const CUT = 'https://scrumboard.local/cut/';
const DAY = 86_400_000; const NOW = Date.parse('2026-12-28T12:00:00Z');
const ago = (d) => new Date(NOW - d * DAY).toISOString();
let n = 0; const op = (t) => `urn:ex:op/r1438/${t}-${process.pid}-${Date.now()}-${++n}`;

async function world(body) {
  const store = tmpStore('r1438-');
  const x = await startExecutor({ store, datasetId: DSID, create: true });
  const gc = createGraphClient({ baseUrl: x.baseUrl, expectedDatasetId: DSID });
  const ok = (r) => { assert.equal(r.outcome, 'APPLIED', JSON.stringify(r).slice(0, 300)); return r; };
  const importPost = async (id) => ok(await gc.update({ kind: 'post.import', opId: op(`post-${id}`), actor: `${PERSON}board`, post: { id, body: `post ${id}`, author: 'ann', createdAt: new Date(NOW).toISOString(), attachedTo: null, mentions: [], postSeq: ++n } }));
  const redact = async (id) => ok(await gc.update({ kind: 'post.redact', opId: op(`rp-${id}`), actor: `${PERSON}ann`, post: { id }, authorityRef: 'test', occurredAt: new Date(NOW).toISOString() }));
  const record = async (seat, id, daysAgo, posts = []) => ok(await gc.update({ kind: 'cut.record', opId: op(`cut-${id}`), actor: `${PERSON}board`,
    cut: { iri: `${CUT}${seat}/${id}`, seat, from: ago(daysAgo + 0.01), to: ago(daysAgo), turns: '10', at: ago(daysAgo), posts: posts.map((p) => `${ENTITY}${p}`), chats: [] } }));
  const write = (seat, id, text) => gc.update({ kind: 'cutentry.write', opId: op(`w-${id}`), actor: `${PERSON}${seat}`, entry: { iri: `${CUT}${seat}/${id}`, text, at: new Date(NOW).toISOString() } });
  const skip = (seat, id) => gc.update({ kind: 'cutentry.skip', opId: op(`s-${id}`), actor: `${PERSON}board`, entry: { iri: `${CUT}${seat}/${id}` }, because: 'carried-gone' });
  const read = (seat, keepDays = 90, opts = {}) => readCuts({ client: gc, seat, keepDays, now: NOW, ...opts });
  try { return await body({ importPost, redact, record, write, skip, read, gc }); }
  finally { await killExecutor(x); fs.rmSync(store, { recursive: true, force: true }); }
}

test('R1 + R2 EACH CUT HAS ONE STATE, oldest first, and only a pending cut is writable', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.importPost('keep'); await w.importPost('goes'); await w.importPost('goes2');
    await w.record('pip', 'old', 100);                 // older than 90 days
    await w.record('pip', 'written', 3, ['keep']);
    await w.record('pip', 'pending', 2);
    await w.record('pip', 'gone', 1, ['goes']);        // its post goes before any entry
    await w.record('pip', 'gonew', 0.5, ['goes2']);    // its post goes after the entry
    assert.equal((await w.write('pip', 'old', 'old text')).outcome, 'APPLIED');
    assert.equal((await w.write('pip', 'written', 'kept text')).outcome, 'APPLIED');
    assert.equal((await w.write('pip', 'gonew', 'text that goes')).outcome, 'APPLIED');
    await w.redact('goes'); await w.redact('goes2');
    const r = await w.read('pip', 90);
    assert.equal(r.ok, true, JSON.stringify(r));
    // a cut older than the keep days is not read at all (R7); the rest, oldest first
    assert.deepEqual(r.cuts.map((c) => [c.iri.split('/').pop(), c.state]),
      [['written', 'written'], ['pending', 'pending'], ['gone', 'taken-out'], ['gonew', 'taken-out']]);
    assert.equal(r.cuts[0].text, 'kept text');
    assert.equal(r.cuts[3].text, null);
    assert.deepEqual(r.cuts.map(writable), [false, true, false, false]);
    assert.equal(r.cuts[1].turns, 10);
    // the same cut read with a longer keep period is inside it, and reads as written
    assert.equal((await w.read('pip', 200)).cuts[0].state, 'written');
  });
});

test('R3 THE SKIP IS RECORDED with when and why, and a skipped cut is never written', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.record('pip', 'sk', 1);
    await w.record('pip', 'hasText', 1);
    assert.equal((await w.write('pip', 'hasText', 't')).outcome, 'APPLIED');
    assert.equal((await w.skip('pip', 'sk')).outcome, 'APPLIED');
    assert.equal((await w.skip('pip', 'sk')).outcome, 'PRECONDITION_FAILED', 'skipped once');
    assert.equal((await w.skip('pip', 'hasText')).outcome, 'PRECONDITION_FAILED', 'a written entry is not skipped');
    assert.equal((await w.write('pip', 'sk', 'late')).outcome, 'PRECONDITION_FAILED', 'a skipped cut is never written');
    const c = (await w.read('pip')).cuts.find((x) => x.iri.endsWith('/sk'));
    assert.equal(c.state, 'skipped');
    assert.equal(c.skipped.because, 'carried-gone');
    assert.ok(c.skipped.at, 'and when');
  });
});

test('R4 THE READ IS THE SEAT\'S OWN', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.record('pip', 'a', 1);
    await w.record('kit', 'b', 1);
    assert.deepEqual((await w.read('pip')).cuts.map((c) => c.iri), [`${CUT}pip/a`]);
    assert.deepEqual((await w.read('kit')).cuts.map((c) => c.iri), [`${CUT}kit/b`]);
  });
});

test('R5 MORE CUTS THAN THE LIMIT: the newest are read, oldest of them first, and the total says how many there are', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async (w) => {
    for (let i = 0; i < 7; i++) await w.record('pip', `n${i}`, 7 - i);   // n0 oldest … n6 newest
    const r = await w.read('pip', 90, { limit: 3 });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(r.cuts.map((c) => c.iri.split('/').pop()), ['n4', 'n5', 'n6'], 'the newest three, oldest of them first');
    assert.equal(r.total, 7, 'and how many there are in all');
  });
});

test('R6 POST LISTS ONLY WHEN ASKED: the state is the same either way', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.importPost('gone1');
    await w.record('pip', 'g', 1, ['gone1']);
    await w.redact('gone1');
    const lite = await w.read('pip');
    const full = await w.read('pip', 90, { links: true });
    assert.equal(lite.cuts[0].state, 'taken-out'); assert.equal(full.cuts[0].state, 'taken-out');
    assert.equal(lite.cuts[0].posts, undefined, 'no list unless asked');
    assert.deepEqual(full.cuts[0].posts, ['https://scrumboard.local/entity/gone1']);
  });
});

test('R7 ONLY CUTS INSIDE THE KEEP DAYS are read: an older one reads as expired anyway, and total counts only the kept ones', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.record('pip', 'old', 30);
    await w.record('pip', 'new', 1);
    const r = await w.read('pip', 7);
    assert.deepEqual(r.cuts.map((c) => c.iri.split('/').pop()), ['new']);
    assert.equal(r.total, 1);
    const all = await w.read('pip', 90);
    assert.deepEqual(all.cuts.map((c) => c.iri.split('/').pop()), ['old', 'new'], 'CONTROL: a longer keep period reads both');
    assert.equal(all.total, 2);
  });
});

test('R8 A REFUSED ENTRY IS A FINAL OUTCOME of its own: "too-long" and "check-refused" are skip reasons, anything else is refused', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    for (const why of ['too-long', 'check-refused']) {
      await w.record('pip', why, 1);
      const r = await w.gc.update({ kind: 'cutentry.skip', opId: `urn:ex:op/r8/${why}-${process.pid}`, actor: `${PERSON}board`, entry: { iri: `${CUT}pip/${why}` }, because: why });
      assert.equal(r.outcome, 'APPLIED', JSON.stringify(r));
    }
    const cuts = (await w.read('pip')).cuts;
    assert.ok(cuts.every((c) => !('size' in c.skipped)), 'a refusal recorded without numbers says nothing about its size');
    await w.record('pip', 'sized', 1);
    const size = { tokens: 2106, words: 640, lines: 12, cited: 24 };
    const z = await w.gc.update({ kind: 'cutentry.skip', opId: `urn:ex:op/r8/sized-${process.pid}`, actor: `${PERSON}board`, entry: { iri: `${CUT}pip/sized` }, because: 'too-long', size });
    assert.equal(z.outcome, 'APPLIED', JSON.stringify(z));
    assert.deepEqual((await w.read('pip')).cuts.find((c) => c.iri.endsWith('/sized')).skipped.size, size);
    // both made at the same time: order by reason, not by when they were written
    assert.deepEqual(cuts.map((c) => [c.state, c.skipped?.because]).sort(), [['skipped', 'check-refused'], ['skipped', 'too-long']]);
    await assert.rejects(Promise.resolve(w.gc.update({ kind: 'cutentry.skip', opId: `urn:ex:op/r8/x-${process.pid}`, actor: `${PERSON}board`, entry: { iri: `${CUT}pip/too-long` }, because: 'made-up' })).then((r) => { if (r.outcome === 'REJECTED' || r.outcome === 'INVALID') throw new Error(r.reason ?? 'refused'); return r; }), 'an unknown reason is refused');
  });
});
