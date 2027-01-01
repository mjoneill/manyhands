/**
 * #2832 — a finished review stays on the card when the next one opens.
 *
 * A card reviewed in two parts waits on the same reviewer, for the same kind of check, twice. The everyday upsert wrote
 * the second wait over the finished first one (its sha, its reader and its note were gone) and answered 200. Put side by
 * side with a full array instead, the two made the card refuse its own array sent back as read; and with both finished,
 * any later write, by anyone, changed who the second one was recorded by.
 *
 *   F1  opening the next review adds an entry; the finished one keeps sha, reader, time and note
 *   F2  the pair's array is accepted back as read, and with only a note changed
 *   F3  clearing by kind, or with the kind left out, clears the open one; the finished one is untouched
 *   F4  an unrelated write changes nothing on either entry: not who recorded it, when, or when it opened
 *   F5  another finished review (no wait open) is added beside the first, never written over it
 *   F6  a write that could mean either of two open ones is refused, names both, writes nothing
 *   F7  a permission asked again for the SAME act withdraws the earlier yes, as before; for another act it is added
 *   F8  a yes re-recorded while another ask is open lands on its own entry, not on the open ask
 *   F9  a clearing that names a card by its number is the same clearing when sent again: no twin
 *   F10 a wait cleared without a record (it went moot) is reopened in place, as before
 *   F11 the card cannot enter Done on the first review while the second is open
 *   F12 nobody can put a new sha under a check a person already gave, without that person's words
 *   F13 entries from before the times were recorded, and two stamped in the same instant, are told apart too
 *   F14 a human's second wait is announced once: an unrelated write doesn't announce it again
 *   F16 the next wait written without its kind is of the same kind as the finished one, in an entry of its own
 *   F17 both entries changed in one array, in either order, keep their own times and records
 *   F18 a new wait sent beside a changed open one opens now, and doesn't take the other's age
 *   F15 a deploy yes for one commit never counts for another, with an older finished yes beside the new ask
 *   F19 a finished entry's own times sent with another sha, or as a new wait, don't write over it
 *   F20 a deploy yes that was never used stops counting once a newer deploy is asked for, answered, or asked and turned down;
 *       asking again for it makes a yes that counts; a permission that isn't a deploy is not touched by any of it
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { claimDeploy } from '../scripts/deploy-yes-gate.mjs';

const ROSTER_FILE = path.join(os.tmpdir(), `fwk2832-roster-${process.pid}.json`);
after(() => fs.rmSync(ROSTER_FILE, { force: true }));
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' },
  bolt: { name: 'Bolt', glyph: 'b', color: '#7ca0c4' }, cog: { name: 'Cog', glyph: 'c', color: '#a07cc4' } } }));
const A = 'ef4e050bf2658eae00605f11761909751681f87e';
const B = '0123456789abcdef0123456789abcdef01234567';
const card = (id, shortId) => ({ id, shortId, title: `card ${shortId}`, description: '', type: 'task', labels: [], assignees: [],
  column: 'in-progress', order: shortId, createdAt: '2026-12-06T00:00:00.000Z', relationships: {} });
async function withCard(fn, blockers) {
  const s = await startRestServer({ board: makeBoardFixture({ cards: [{ ...card('g-7', 7), ...(blockers ? { blockers } : {}) }, card('g-8', 8)], nextShortId: 9 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  const api = async (method, route, body) => {
    const res = await fetch(`${s.baseUrl}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json, text };
  };
  const read = async () => (await api('GET', '/api/cards/7')).body;
  const ok = (r) => { assert.equal(r.status, 200, r.text); return r; };
  const w = {
    api, read, ok, base: s.baseUrl,
    waits: async () => (await read()).blockers ?? [],
    up: (by, ...entries) => api('PATCH', '/api/cards/7', { by, blockersUpsert: entries }),
    array: async (by, change) => { const c = await read(); return api('PATCH', '/api/cards/7', { by, ifVersion: c.version, blockers: change(structuredClone(c.blockers)) }); },
  };
  try { return await fn(w); } finally { await s.stop(); }
}
const REVIEW = { anyoneBut: 'gizmo', kind: 'review' };
const tick = () => new Promise((r) => setTimeout(r, 15));   // so a re-stamped time would differ
/** gizmo built it; bolt read A and recorded it. */
async function firstRead(w) {
  w.ok(await w.up('gizmo', { ...REVIEW, status: 'open', note: 'part 1' }));
  w.ok(await w.up('bolt', { ...REVIEW, status: 'cleared', object: A, note: 'read part 1' }));
  const [one] = await w.waits(); assert.equal(one.recordedBy, 'bolt'); await tick();
  return one;
}
async function pair(w) {
  const one = await firstRead(w);
  w.ok(await w.up('gizmo', { ...REVIEW, status: 'open', note: 'part 2' })); await tick();
  return one;
}

test('#2832 F1 opening the next review adds an entry, and the finished one keeps its sha, reader, time and note', () => withCard(async (w) => {
  const one = await pair(w);
  const all = await w.waits();
  assert.equal(all.length, 2, JSON.stringify(all));
  assert.deepEqual(all[0], one);
  assert.equal(all[1].status, 'open'); assert.equal(all[1].note, 'part 2'); assert.equal(all[1].openedBy, 'gizmo'); assert.notEqual(all[1].openedAt, one.openedAt);
}));

test('#2832 F2 a card with a finished and an open review accepts its own array back, as read and with only a note changed', () => withCard(async (w) => {
  await firstRead(w);
  w.ok(await w.array('gizmo', (b) => [...b, { ...REVIEW, status: 'open', note: 'part 2' }])); await tick();
  const before = await w.waits(); assert.equal(before.length, 2);
  w.ok(await w.array('cog', (b) => b));
  assert.deepEqual(await w.waits(), before);
  w.ok(await w.array('cog', (b) => b.reverse()));
  assert.deepEqual(await w.waits(), [...before].reverse(), 'the order they are sent in does not matter');
  w.ok(await w.array('cog', (b) => b.map((x) => (x.status === 'open' ? { ...x, note: 'part 2, all of it' } : x))));
  const open = before.find((b) => b.status === 'open');
  assert.deepEqual((await w.waits()).find((b) => b.status === 'open'), { ...open, note: 'part 2, all of it' });
}));

test('#2832 F3 clearing by kind clears the open one and leaves the finished one as it was, by upsert and by array', async () => {
  const clear = { ...REVIEW, status: 'cleared', object: B, note: 'read part 2' };
  for (const [how, write] of [
    ['upsert', (w) => w.up('cog', clear)],
    ['upsert, kind left out', (w) => { const { kind, ...c } = clear; return w.up('cog', c); }],
    ['array', (w) => w.array('cog', (b) => b.map((x) => (x.status === 'open' ? { ...x, ...clear } : x)))],
  ]) await withCard(async (w) => {
    const one = await pair(w);
    w.ok(await write(w));
    const all = await w.waits();
    assert.equal(all.length, 2, how); assert.deepEqual(all[0], one, how);
    assert.equal(all[1].status, 'cleared', how); assert.equal(all[1].object, B, how); assert.equal(all[1].recordedBy, 'cog', how); assert.equal(all[1].note, 'read part 2', how);
  });
  await withCard(async (w) => {   // the same sha read twice still ends the open wait
    await pair(w);
    w.ok(await w.up('cog', { ...REVIEW, status: 'cleared', object: A }));
    assert.deepEqual((await w.waits()).map((b) => [b.status, b.recordedBy]), [['cleared', 'bolt'], ['cleared', 'cog']]);
  });
});

test('#2832 F4 an unrelated write changes nothing on either entry', () => withCard(async (w) => {
  await pair(w);
  let before = await w.waits();
  w.ok(await w.up('cog', { person: 'bolt', kind: 'witness', status: 'open' }));
  assert.deepEqual((await w.waits()).slice(0, 2), before, 'the open one keeps who opened it, and when');
  w.ok(await w.up('bolt', { ...REVIEW, status: 'cleared', object: B })); await tick();
  before = await w.waits();
  w.ok(await w.up('cog', { person: 'gizmo', kind: 'witness', status: 'open' }));
  assert.deepEqual((await w.waits()).slice(0, 3), before, 'both finished ones keep who recorded them');
  w.ok(await w.up('gizmo', { person: 'gizmo', kind: 'witness', status: 'cleared' }));
  assert.deepEqual((await w.waits()).slice(0, 3), before, 'the seat they exclude can still write elsewhere on the card');
}));

test('#2832 F5 another finished review with no wait open is added beside the first', () => withCard(async (w) => {
  const one = await firstRead(w);
  w.ok(await w.up('cog', { ...REVIEW, status: 'cleared', object: B }));
  const all = await w.waits();
  assert.equal(all.length, 2); assert.deepEqual(all[0], one); assert.equal(all[1].object, B); assert.equal(all[1].recordedBy, 'cog');
  w.ok(await w.up('cog', { ...REVIEW, status: 'cleared', object: A, note: 'read part 1, twice' }));
  const again = await w.waits();
  assert.equal(again.length, 2, 'the same sha again is the same clearing'); assert.equal(again[0].recordedBy, 'bolt'); assert.equal(again[0].recordedAt, one.recordedAt);
}));

test('#2832 F6 a write that could mean either is refused, names both, and writes nothing', () => withCard(async (w) => {
  await pair(w);
  w.ok(await w.array('gizmo', (b) => [...b, { ...REVIEW, status: 'open', note: 'part 3' }]));
  const before = await w.waits(); assert.equal(before.length, 3);
  for (const kind of [{ kind: 'review' }, {}]) {
    const two = await w.up('cog', { anyoneBut: 'gizmo', ...kind, status: 'cleared', object: B });
    assert.equal(two.status, 400, two.text); assert.match(two.text, /part 2/); assert.match(two.text, /part 3/);
    assert.deepEqual(await w.waits(), before);
  }
}));

const ask = (o) => ({ anyoneBut: 'gizmo', kind: 'permission', status: 'open', object: `deploy:prod@${o}` });
const yes = (o) => ({ ...ask(o), status: 'cleared' });
test('#2832 F7 asking again for the same act withdraws the earlier yes; asking for another act keeps it', () => withCard(async (w) => {
  w.ok(await w.up('gizmo', ask(A))); w.ok(await w.up('bolt', yes(A))); await tick();
  const [first] = await w.waits();
  w.ok(await w.up('gizmo', ask(B)));
  let all = await w.waits();
  assert.equal(all.length, 2); assert.deepEqual(all[0], first); assert.equal(all[1].status, 'open');
  w.ok(await w.up('bolt', yes(B)));
  w.ok(await w.up('gizmo', ask(A)));
  all = await w.waits();
  assert.equal(all.length, 2, 'no second entry for the act already asked about');
  assert.equal(all[0].status, 'open', 'the earlier yes for A is gone'); assert.equal(all[0].recordedBy, undefined);
  assert.equal(all[1].status, 'cleared'); assert.equal(all[1].object, `deploy:prod@${B}`);
  const other = await w.up('bolt', yes('a'.repeat(40)));
  assert.equal(other.status, 400, 'a yes for an act nobody asked about is still refused');
}));

test('#2832 F8 a yes recorded again while another ask is open lands on its own entry', () => withCard(async (w) => {
  w.ok(await w.up('gizmo', ask(A))); w.ok(await w.up('bolt', yes(A))); w.ok(await w.up('gizmo', ask(B)));
  w.ok(await w.up('bolt', { ...yes(A), note: 'plan: rest=0' }));
  const all = await w.waits();
  assert.equal(all.length, 2); assert.equal(all[0].note, 'plan: rest=0'); assert.equal(all[0].recordedBy, 'bolt'); assert.equal(all[1].status, 'open');
}));

test('#2832 F9 a clearing that names a card by its number is the same clearing when it is sent again', () => withCard(async (w) => {
  w.ok(await w.up('gizmo', { ...REVIEW, status: 'open' }));
  w.ok(await w.up('bolt', { ...REVIEW, status: 'cleared', object: 8 })); await tick();
  const before = await w.waits();
  w.ok(await w.up('cog', { ...REVIEW, status: 'cleared', object: '8' }));
  assert.deepEqual(await w.waits(), before);
}));

test('#2832 F10 a wait that was cleared without a record is reopened in place', () => withCard(async (w) => {
  w.ok(await w.up('gizmo', { ...REVIEW, status: 'open' })); w.ok(await w.up('bolt', { ...REVIEW, status: 'cleared', note: 'went moot' }));
  w.ok(await w.up('gizmo', { ...REVIEW, status: 'open', note: 'needed after all' }));
  const all = await w.waits(); assert.equal(all.length, 1, JSON.stringify(all)); assert.equal(all[0].status, 'open');
}));

test('#2832 F11 the card cannot enter Done on the first review while the second is open', () => withCard(async (w) => {
  await pair(w);
  const r = await w.api('PATCH', '/api/cards/7', { by: 'cog', column: 'done' });
  assert.equal(r.status, 409, r.text); assert.match(r.text, /DONE_HELD/);
  w.ok(await w.up('bolt', { ...REVIEW, status: 'cleared', object: B }));
  w.ok(await w.api('PATCH', '/api/cards/7', { by: 'cog', column: 'done' }));
}));

test('#2832 F12 a new sha under a check a person already gave needs that person\'s words', () => withCard(async (w) => {
  const WIT = { person: 'ada', kind: 'witness' };
  w.ok(await w.up('gizmo', { ...WIT, status: 'open' })); w.ok(await w.up('ada', { ...WIT, status: 'cleared', object: A }));
  const before = await w.waits();
  const r = await w.up('cog', { ...WIT, status: 'cleared', object: B });
  assert.equal(r.status, 400, r.text); assert.match(r.text, /ada's own words/);
  assert.deepEqual(await w.waits(), before);
}));

test('#2832 F13 entries without times, and two stamped in the same instant, are told apart', async () => {
  const AT = '2026-12-06T00:00:00.000Z';
  for (const [what, seed] of [
    ['from before the times were recorded', [{ ...REVIEW, status: 'cleared', note: 'old one' }, { ...REVIEW, status: 'open', note: 'old two' }]],
    ['stamped in the same instant', [{ ...REVIEW, status: 'cleared', object: A, recordedBy: 'bolt', recordedAt: AT, openedBy: 'gizmo', openedAt: AT, note: 'one' },
      { ...REVIEW, status: 'open', openedBy: 'gizmo', openedAt: AT, note: 'two' }]],
  ]) await withCard(async (w) => {
    const before = await w.waits(); assert.equal(before.length, 2, what);
    w.ok(await w.up('cog', { person: 'bolt', kind: 'witness', status: 'open' }));
    assert.deepEqual((await w.waits()).slice(0, 2), before, `${what}: an unrelated write`);
    w.ok(await w.array('cog', (b) => b.map((x) => (x.status === 'open' && x.kind === 'review' ? { ...x, note: 'changed' } : x))));
    const after = await w.waits();
    assert.deepEqual(after[0], before[0], `${what}: a note changed on the open one`); assert.equal(after[1].note, 'changed'); assert.equal(after[1].openedAt, before[1].openedAt, what);
  }, seed);
});

test('#2832 F14 a second wait on a human is announced once, and not again by an unrelated write', () => withCard(async (w) => {
  const WIT = { person: 'ada', kind: 'witness' };
  const asks = async () => { const r = await w.api('GET', '/api/conversations?limit=200'); const l = Array.isArray(r.body) ? r.body : r.body.conversations; return l.filter((c) => c.body.includes('is now waiting on Ada')).length; };
  w.ok(await w.up('gizmo', { ...WIT, status: 'open', note: 'first look' })); w.ok(await w.up('ada', { ...WIT, status: 'cleared', object: A }));
  assert.equal(await asks(), 1);
  await tick(); w.ok(await w.up('gizmo', { ...WIT, status: 'open', note: 'second look' }));
  assert.equal(await asks(), 2);
  await tick(); w.ok(await w.up('cog', { person: 'bolt', kind: 'witness', status: 'open' }));
  assert.equal(await asks(), 2);
}));

test('#2832 F15 a deploy yes for one commit never counts for another, and a used one stays used', () => withCard(async (w) => {
  const claim = (sha) => claimDeploy({ api: w.base, card: 7, sha, by: 'gizmo' }).then((r) => (r.runId ? 'CLAIMED' : r), (e) => e.code);
  const give = (o) => w.up('bolt', { ...yes(o), note: 'plan: unknown (cleared by hand in this test)' });
  w.ok(await w.up('gizmo', ask(A))); assert.equal(await claim(A), 'NO_YES');
  w.ok(await give(A)); assert.equal(await claim(B), 'NO_YES'); assert.equal(await claim(A), 'CLAIMED');
  w.ok(await w.up('gizmo', ask(B)));
  assert.equal(await claim(B), 'NO_YES', 'the finished yes for A beside it does not answer the ask for B');
  assert.notEqual(await claim(A), 'CLAIMED');
  w.ok(await give(B)); assert.equal(await claim(B), 'CLAIMED'); assert.equal(await claim(B), 'YES_USED');
}));

test('#2832 F16 the next wait written without its kind takes the finished one\'s kind, in an entry of its own', () => withCard(async (w) => {
  const one = await firstRead(w);
  w.ok(await w.up('gizmo', { anyoneBut: 'gizmo', status: 'open', note: 'part 2' }));
  const all = await w.waits();
  assert.equal(all.length, 2); assert.deepEqual(all[0], one); assert.equal(all[1].kind, 'review'); assert.equal(all[1].status, 'open');
}));

test('#2832 F17 both notes changed in one array, in either order, each keep their own times and record', async () => {
  const AT = '2026-12-06T00:00:00.000Z';
  const instant = [{ ...REVIEW, status: 'cleared', object: A, recordedBy: 'bolt', recordedAt: AT, openedBy: 'gizmo', openedAt: AT, note: 'one' },
    { ...REVIEW, status: 'open', openedBy: 'gizmo', openedAt: AT, note: 'two' }];
  for (const seed of [undefined, instant]) for (const order of [(b) => b, (b) => b.reverse()]) await withCard(async (w) => {
    if (!seed) await pair(w);
    else w.ok(await w.api('PATCH', '/api/cards/7', { by: 'cog', title: 'a card planted in the file has no version until its first write' }));
    const before = await w.waits();
    const want = order(before.map((b) => ({ ...b, note: `${b.note}, reworded` })));
    w.ok(await w.array('cog', () => structuredClone(want)));
    assert.deepEqual(await w.waits(), want);
  }, seed);
});

test('#2832 F18 a new wait sent beside a changed open one opens now, in either order', async () => {
  for (const order of [(b) => b, (b) => b.reverse()]) await withCard(async (w) => {
    w.ok(await w.up('gizmo', { ...REVIEW, status: 'open', note: 'part 1' })); await tick();
    const [one] = await w.waits();
    w.ok(await w.array('cog', (b) => order([{ ...b[0], note: 'part 1, all of it' }, { ...REVIEW, status: 'open', note: 'part 2' }])));
    const all = await w.waits(); const [first, second] = ['part 1, all of it', 'part 2'].map((n) => all.find((b) => b.note === n));
    assert.equal(first.openedAt, one.openedAt); assert.equal(first.openedBy, 'gizmo');
    assert.notEqual(second.openedAt, one.openedAt); assert.equal(second.openedBy, 'cog');
  });
});

test('#2832 F19 a finished entry\'s own times sent with another sha, or as a new wait, don\'t write over it', async () => {
  const copied = ({ openedBy, openedAt }, more) => ({ ...REVIEW, openedBy, openedAt, ...more });
  await withCard(async (w) => {   // read the entry, change the sha, leave out who recorded it
    const one = await firstRead(w);
    w.ok(await w.up('cog', copied(one, { status: 'cleared', object: B, note: 'read B' })));
    const all = await w.waits();
    assert.equal(all.length, 2); assert.deepEqual(all[0], one); assert.equal(all[1].object, B); assert.equal(all[1].recordedBy, 'cog');
    assert.equal(all[1].openedAt, undefined, 'the other entry\'s times are not its own');
  });
  await withCard(async (w) => {   // the same with the next one open: it clears that one, and that one keeps its own times
    const one = await pair(w); const open = (await w.waits())[1];
    w.ok(await w.up('cog', copied(one, { status: 'cleared', object: B })));
    const all = await w.waits();
    assert.equal(all.length, 2); assert.deepEqual(all[0], one); assert.equal(all[1].object, B); assert.equal(all[1].openedAt, open.openedAt);
  });
  await withCard(async (w) => {   // as a new wait
    const one = await firstRead(w);
    w.ok(await w.up('gizmo', copied(one, { status: 'open', note: 'part 2' })));
    const all = await w.waits();
    assert.equal(all.length, 2); assert.deepEqual(all[0], one); assert.equal(all[1].status, 'open'); assert.notEqual(all[1].openedAt, one.openedAt);
  });
  await withCard(async (w) => {   // in a whole array, beside the open one sent back with its note changed
    const one = await pair(w); const open = (await w.waits())[1];
    w.ok(await w.array('cog', (b) => [b[0], copied(one, { status: 'cleared', object: B }), { ...b[1], note: 'still open' }]));
    const all = await w.waits();
    assert.equal(all.length, 3); assert.deepEqual(all[0], one); assert.equal(all[1].recordedBy, 'cog'); assert.deepEqual(all[2], { ...open, note: 'still open' });
  });
  await withCard(async (w) => {   // a note corrected on the finished entry itself is still that entry
    const one = await firstRead(w);
    w.ok(await w.up('bolt', copied(one, { status: 'cleared', object: A, note: 'read part 1, all of it' })));
    assert.deepEqual(await w.waits(), [{ ...one, note: 'read part 1, all of it' }]);
  });
  await withCard(async (w) => {   // and while the next one is open
    const one = await pair(w); const open = (await w.waits())[1];
    w.ok(await w.up('bolt', copied(one, { status: 'cleared', object: A, note: 'read part 1, all of it' })));
    assert.deepEqual(await w.waits(), [{ ...one, note: 'read part 1, all of it' }, open]);
  });
  await withCard(async (w) => {   // two opened in one write, one finished: the other is withdrawn by its own times, without a sha
    w.ok(await w.api('PATCH', '/api/cards/7', { by: 'cog', title: 'a card planted in the file has no version until its first write' }));
    w.ok(await w.array('gizmo', () => [{ ...REVIEW, status: 'open', note: 'part 1' }, { ...REVIEW, status: 'open', note: 'part 2' }]));
    const [p1, p2] = await w.waits(); assert.equal(p1.openedAt, p2.openedAt);
    w.ok(await w.array('bolt', () => [{ ...p1, status: 'cleared', object: A }, p2])); const [done] = await w.waits();
    w.ok(await w.up('cog', copied(p2, { status: 'cleared', note: 'withdrawn: part 2 is not coming' })));
    const all = await w.waits();
    assert.deepEqual(all[0], done); assert.equal(all[1].status, 'cleared'); assert.match(all[1].note, /^withdrawn/);
  });
  await withCard(async (w) => {   // the whole entry sent back with only its sha changed, in both ways of writing
    const one = await firstRead(w);
    for (const write of [() => w.up('cog', { ...one, object: B }), () => w.array('cog', () => [{ ...one, object: B }])]) {
      const r = await write(); const all = await w.waits();
      assert.ok(all.some((b) => JSON.stringify(b) === JSON.stringify(one)), `${r.status}: the finished entry is as it was; the card holds ${JSON.stringify(all)}`);
    }
  });
  const made = { openedBy: 'gizmo', openedAt: '2026-12-01T00:00:00.000Z' };
  await withCard(async (w) => { await firstRead(w); assert.equal((await w.up('cog', copied(made, { status: 'open' }))).status, 400, 'times that are nobody\'s are still refused'); });
});

test('#2832 F20 a deploy yes that was never used stops counting once a newer deploy is asked for', async () => {
  const claimer = (w) => (sha) => claimDeploy({ api: w.base, card: 7, sha, by: 'gizmo' }).then(() => 'CLAIMED', (e) => `${e.code}: ${e.message}`);
  const give = (w, o) => w.up('bolt', { ...yes(o), note: 'plan: unknown (cleared by hand in this test)' });
  const yesForA = async (w) => { w.ok(await w.up('gizmo', ask(A))); w.ok(await give(w, A)); await tick(); };
  await withCard(async (w) => {
    const claim = claimer(w); await yesForA(w); const [a] = await w.waits();
    w.ok(await w.up('gizmo', ask(B))); await tick();
    assert.match(await claim(A), /^YES_REPLACED: .*newer ask.*ask again/is, 'while B is asked about');
    w.ok(await give(w, B));
    assert.match(await claim(A), /^YES_REPLACED/, 'when B has its yes'); assert.equal(await claim(B), 'CLAIMED');
    assert.match(await claim(A), /^YES_REPLACED/, 'when B is deployed');
    assert.deepEqual((await w.waits())[0], a, 'the old yes is still on the card, as it was');
    w.ok(await w.up('gizmo', ask(A))); w.ok(await give(w, A));
    assert.equal(await claim(A), 'CLAIMED', 'asked again and answered, it counts');
  });
  await withCard(async (w) => {   // a no to B leaves that entry without its commit
    const claim = claimer(w); await yesForA(w);
    w.ok(await w.up('gizmo', ask(B))); w.ok(await w.up('bolt', { anyoneBut: 'gizmo', kind: 'permission', status: 'cleared', note: 'no, not today' }));
    assert.equal((await w.waits()).length, 2); assert.match(await claim(A), /^YES_REPLACED/, 'a no to B does not bring the yes to A back');
  });
  await withCard(async (w) => {   // the newer ask waits on someone else
    const claim = claimer(w); await yesForA(w);
    w.ok(await w.up('gizmo', { person: 'ada', kind: 'permission', status: 'open', object: `deploy:prod@${B}` }));
    assert.match(await claim(A), /^YES_REPLACED/);
  });
  await withCard(async (w) => {   // the same commit asked of a second person after the yes: waits for that answer, then counts
    const claim = claimer(w); await yesForA(w);
    w.ok(await w.up('gizmo', { person: 'cog', kind: 'permission', status: 'open', object: `deploy:prod@${A}` }));
    assert.match(await claim(A), /^YES_REPLACED/);
    w.ok(await w.up('cog', { person: 'cog', kind: 'permission', status: 'cleared', object: `deploy:prod@${A}`, note: 'yes. plan: unknown (cleared by hand in this test)' }));
    assert.equal(await claim(A), 'CLAIMED');
  });
  await withCard(async (w) => {   // and a no from that second person stops it, though a no keeps no commit
    const claim = claimer(w); await yesForA(w);
    w.ok(await w.up('gizmo', { person: 'cog', kind: 'permission', status: 'open', object: `deploy:prod@${A}` }));
    w.ok(await w.up('cog', { person: 'cog', kind: 'permission', status: 'cleared', note: 'no, not this one' }));
    assert.ok((await w.waits()).some((b) => b.person === 'cog' && b.status === 'cleared' && b.openedAt && !b.object));
    assert.match(await claim(A), /^YES_REPLACED/);
  });
  await withCard(async (w) => {   // other acts, before and after, don't touch it
    const claim = claimer(w); w.ok(await w.up('gizmo', { person: 'ada', kind: 'permission', status: 'open', object: `push:origin/main@${B}` })); await yesForA(w);
    w.ok(await w.up('gizmo', { ...ask(B), object: `push:origin/main@${B}` }));
    assert.equal(await claim(A), 'CLAIMED');
  });
});
