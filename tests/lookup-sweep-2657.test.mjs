/**
 * #2657 — THE KEEP-PERIOD SWEEP (core/lookup-sweep.mjs), through the real executor and graph client.
 *
 *   W1  a seat's text older than its keep days is removed (marked expired), and newer text is kept;
 *   W2  a second sweep removes nothing and writes nothing (each removal is one op per result, so a retry is the same write);
 *   W3  each seat is swept by its OWN number: 7 days for one seat does not touch another seat's 10-day-old text at 90;
 *       a seat with 0 loses all of its text; a seat with no record is swept at the default;
 *   W4  a read failure is reported, never counted as "nothing to remove".
 *   W5  THE GAP: the read filters by the same age, so text the sweep has NOT reached (a restored backup, a sweep not yet run)
 *       reads as removed ('expired'), and newer text reads whole; after the sweep, the removal reads with its time;
 *   W6  a post taken out reads as 'post-taken-out' on every result that held it; the result still names the post;
 *   W7  the read is the seat's own: another seat's results never appear.
 *   W8  THE PREVIEW says what a number would remove (results and bytes) and what is kept, before it is set, and matches what
 *       the sweep then removes; it is the seat's own.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { sweepLookupText, readLookups, previewRemoval } from '../core/lookup-sweep.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const DSID = 'w2657-test'; const PERSON = 'https://scrumboard.local/person/'; const CALL = 'https://scrumboard.local/model-call/';
const PT = 'urn:scrum:private-text';
const DAY = 86_400_000; const NOW = Date.parse('2026-12-27T12:00:00Z');
let n = 0; const op = (t) => `urn:ex:op/w2657/${t}-${process.pid}-${Date.now()}-${++n}`;

async function world(body) {
  const store = tmpStore('w2657-');
  const x = await startExecutor({ store, datasetId: DSID, create: true });
  const gc = createGraphClient({ baseUrl: x.baseUrl, expectedDatasetId: DSID });
  const call = async (seat, id, daysAgo, posts = []) => {
    const iri = `${CALL}${seat}-${id}`;
    const r = await gc.update({ kind: 'modelcall.create', opId: op(`c-${id}`), actor: `${PERSON}${seat}`, call: { iri, agent: seat, model: 'm', calledAt: new Date(NOW - daysAgo * DAY).toISOString(),
      cost: '0', producedPost: null, postedText: null, requestId: `rq-${seat}-${id}-aaaaaaaa`, entityJson: '{}',
      results: [{ iri: `${iri}/result/0`, index: '0', hopId: null, bytes: '4', posts, text: `text of ${seat} ${id}` }] } });
    assert.equal(r.outcome, 'APPLIED', JSON.stringify(r).slice(0, 300));
  };
  const texts = async () => (await gc.query(`SELECT ?x WHERE { GRAPH <${PT}> { ?r ?p ?x } }`)).rows.map((b) => b.x.value).sort();
  const sweep = (agents, extra = {}) => sweepLookupText({ client: gc, agents, now: NOW, actor: `${PERSON}board`, ...extra });
  const read = (seat, keepDays) => readLookups({ client: gc, seat, keepDays, now: NOW });
  try { return await body({ gc, call, texts, sweep, read }); }
  finally { await killExecutor(x); fs.rmSync(store, { recursive: true, force: true }); }
}

test('W1 text older than the seat\'s keep days is removed; newer text is kept', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.call('pip', 'old', 8); await w.call('pip', 'new', 6);
    const r = await w.sweep([{ seat: 'pip', keepDays: 7 }]);
    assert.equal(r.removed, 1, JSON.stringify(r));
    assert.deepEqual(r.errors, []);
    assert.deepEqual(await w.texts(), ['text of pip new']);
  });
});

test('W2 a second sweep removes nothing', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.call('pip', 'old', 8);
    assert.equal((await w.sweep([{ seat: 'pip', keepDays: 7 }])).removed, 1);
    const again = await w.sweep([{ seat: 'pip', keepDays: 7 }]);
    assert.equal(again.removed, 0, JSON.stringify(again));
    assert.deepEqual(again.errors, []);
  });
});

test('W3 each seat by its own number; 0 removes all; a seat with no record at the default', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.call('pip', 'a', 10); await w.call('mo', 'a', 10); await w.call('zed', 'a', 1); await w.call('ghost', 'a', 91); await w.call('ghost', 'b', 89);
    const r = await w.sweep([{ seat: 'pip', keepDays: 7 }, { seat: 'mo', keepDays: 90 }, { seat: 'zed', keepDays: 0 }]);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(await w.texts(), ['text of ghost b', 'text of mo a']);
    assert.equal(r.removed, 3);
  });
});

test('W4 a read failure is reported, never counted as nothing to remove', async () => {
  const client = { query: async () => ({ ok: false, reason: 'down' }), update: async () => { throw new Error('should not write'); } };
  const r = await sweepLookupText({ client, agents: [{ seat: 'pip', keepDays: 7 }], now: NOW, actor: `${PERSON}board` });
  assert.equal(r.removed, 0);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /down/);
});

test('W5 THE GAP: overdue text the sweep has not reached never reads; after the sweep the removal reads with its time', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.call('pip', 'old', 8); await w.call('pip', 'new', 6);
    assert.equal((await w.texts()).length, 2, 'CONTROL: both texts are in the store (no sweep has run)');
    const before = await w.read('pip', 7);
    assert.ok(before.ok);
    const by = (r, id) => r.results.find((x) => x.requestId.startsWith(`rq-pip-${id}-`));
    assert.equal(by(before, 'new').text, 'text of pip new');
    assert.equal(by(before, 'old').text, null, 'the overdue text does not read, though it is still stored');
    assert.deepEqual(by(before, 'old').removed, { at: null, because: 'expired' });
    await w.sweep([{ seat: 'pip', keepDays: 7 }]);
    const afterSweep = by(await w.read('pip', 7), 'old');
    assert.equal(afterSweep.removed.because, 'expired');
    assert.ok(afterSweep.removed.at, 'and now says when');
    assert.equal(afterSweep.index, 0, 'it still says which lookup it was');
  });
});

test('W6 a post taken out reads as post-taken-out, and the result still names the post', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    const P = 'https://scrumboard.local/entity/p-w6';
    const imp = await w.gc.update({ kind: 'post.import', opId: op('pi'), actor: `${PERSON}board`, post: { id: 'p-w6', body: 'x', author: 'ann', createdAt: new Date(NOW).toISOString(), attachedTo: null, mentions: [], postSeq: 1 } });
    assert.equal(imp.outcome, 'APPLIED', JSON.stringify(imp));
    await w.call('pip', 'held', 1, [P]);
    assert.equal((await w.read('pip', 7)).results[0].text, 'text of pip held', 'CONTROL: it reads before');
    const red = await w.gc.update({ kind: 'post.redact', opId: op('pr'), actor: `${PERSON}ann`, post: { id: 'p-w6' }, authorityRef: 'test', occurredAt: new Date(NOW).toISOString() });
    assert.equal(red.outcome, 'APPLIED', JSON.stringify(red));
    const r = (await w.read('pip', 7)).results[0];
    assert.equal(r.text, null);
    assert.equal(r.removed.because, 'post-taken-out');
    assert.deepEqual(r.posts, [P]);
  });
});

test('W7 the read is the seat\'s own', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.call('pip', 'a', 1); await w.call('mo', 'a', 1);
    const r = await w.read('pip', 7);
    assert.deepEqual(r.results.map((x) => x.text), ['text of pip a']);
  });
});

test('W8 the preview says what a number would remove, and the sweep then removes exactly that', { skip: SKIP, timeout: 120000 }, async () => {
  await world(async (w) => {
    await w.call('pip', 'a', 10); await w.call('pip', 'b', 8); await w.call('pip', 'c', 1); await w.call('mo', 'a', 10);
    const p = await previewRemoval({ client: w.gc, seat: 'pip', keepDays: 7, now: NOW });
    assert.ok(p.ok, JSON.stringify(p));
    assert.deepEqual(p.kept, { results: 3, bytes: 12 }, 'each result says 4 bytes in this fixture');
    assert.deepEqual(p.wouldRemove, { results: 2, bytes: 8 });
    assert.deepEqual((await previewRemoval({ client: w.gc, seat: 'pip', keepDays: 0, now: NOW })).wouldRemove.results, 3, '0 removes all');
    assert.deepEqual((await previewRemoval({ client: w.gc, seat: 'pip', keepDays: 90, now: NOW })).wouldRemove.results, 0);
    const r = await w.sweep([{ seat: 'pip', keepDays: 7 }, { seat: 'mo', keepDays: 90 }]);
    assert.equal(r.removed, p.wouldRemove.results, 'the sweep removes what the preview said');
  });
});
