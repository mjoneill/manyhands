// #2530 item 1 — with keys required, the name recorded as the WRITER comes from the key, never from a field the caller
// typed. The one place that rewrote it (assertActor) rewrote a single field: `author` when a body had one, else `by`.
// These rows cover the fields it left alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashToken } from '../core/credentials.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { readEvents } from '../core/event-log.mjs';

async function serve(t, { mode = 'required' } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'writer2530-'));
  const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  const row = (tok) => ({ tokenHash: hashToken(tok), scope: 'act', issuedAt: at(-1), expiresAt: at(24), issuedBy: 'test', revokedAt: null, note: null });
  const tokens = path.join(d, 'seat-tokens.json');
  fs.writeFileSync(tokens, JSON.stringify({ seats: { ada: { credentials: [row('tok-ada')] }, bo: { credentials: [row('tok-bo')] }, cleo: { credentials: [row('tok-cleo')] } } }));
  const roster = path.join(d, 'roster.json');
  fs.writeFileSync(roster, JSON.stringify({ seats: { ada: { name: 'Ada', color: '#7cc4a0', kind: 'human' }, bo: { name: 'Bo', color: '#336699' }, cleo: { name: 'Cleo', color: '#993366' } } }));
  const events = path.join(d, 'events');
  const s = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_AUTH: mode, SCRUM_SEAT_TOKENS: tokens, SCRUM_ROSTER_FILE: roster, SCRUM_EVENT_LOG_DIR: events } });
  t.after(async () => { await s.stop(); fs.rmSync(d, { recursive: true, force: true }); });
  const call = async (tok, method, url, body) => {
    const r = await fetch(s.baseUrl + url, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, body: json, text };
  };
  /** The actor the event log recorded for the newest event about this entity id. */
  const actorOf = (id, op) => { const rows = readEvents(events).filter((e) => JSON.stringify(e.entity ?? {}).includes(id) && (!op || e.op === op)); return rows.length ? rows[rows.length - 1].actor : undefined; };
  return { s, call, actorOf };
}

test('#2530 item 1 W1 a blocker cleared by one key is recorded as cleared by that key, even when the body also names someone in `author`', async (t) => {
  const { call } = await serve(t);
  const made = await call('tok-bo', 'POST', '/api/cards', { title: 'needs a review', description: 'x', by: 'bo', blockers: [{ person: 'ada', kind: 'review', status: 'open', note: 'please look' }] });
  assert.equal(made.status, 201, `precondition: the card is created with an open blocker (${made.status} ${made.text.slice(0, 200)})`);
  const id = made.body.id;

  // cleo's key clears it, while the body says the clearing was ada's, twice
  const clear = await call('tok-cleo', 'PATCH', `/api/cards/${id}`, { blockers: [{ person: 'ada', kind: 'review', status: 'cleared', object: '1cf677d06f5294e1c75affd4c45ddccd48dafa7a', note: 'ada said "looked"' }], ifVersion: made.body.version, by: 'ada', author: 'ada' });
  if (clear.status === 400) {
    assert.match(clear.text, /author/, `a PATCH carrying \`author\` is refused by name, which closes this for cards (${clear.text.slice(0, 200)})`);
    return;
  }
  assert.equal(clear.status, 200, `the clearing answers (${clear.status} ${clear.text.slice(0, 200)})`);
  const after = (await call('tok-cleo', 'GET', `/api/cards/${id}`)).body;
  assert.equal(after.blockers?.[0]?.status, 'cleared', 'precondition: the blocker is cleared');
  assert.equal(after.blockers[0].recordedBy, 'cleo', `the clearing is recorded as cleo's, whose key made it, not as "${after.blockers[0].recordedBy}"`);
});

test('#2530 item 1 W1b CONTROL: the same clearing with only `by` is already recorded under the key (what W1 extends to `author` + `by`)', async (t) => {
  const { call } = await serve(t);
  const made = await call('tok-bo', 'POST', '/api/cards', { title: 'needs a review', description: 'x', by: 'bo', blockers: [{ person: 'ada', kind: 'review', status: 'open', note: 'please look' }] });
  assert.equal(made.status, 201);
  const clear = await call('tok-cleo', 'PATCH', `/api/cards/${made.body.id}`, { blockers: [{ person: 'ada', kind: 'review', status: 'cleared', object: '1cf677d06f5294e1c75affd4c45ddccd48dafa7a', note: 'ada said "looked"' }], ifVersion: made.body.version, by: 'ada' });
  assert.equal(clear.status, 200, clear.text.slice(0, 200));
  const after = (await call('tok-cleo', 'GET', `/api/cards/${made.body.id}`)).body;
  assert.equal(after.blockers[0].recordedBy, 'cleo', 'a typed `by` alone is rewritten to the key, as it was before #2530');
});

test('#2530 item 1 W0 assertActor rewrites every writer field the body carries, and keeps the typed name once as onBehalfOf', async () => {
  const { assertActor } = await import('../core/credentials.mjs');
  assert.deepEqual(assertActor({ author: 'ada', by: 'ada', x: 1 }, 'cleo'), { author: 'cleo', by: 'cleo', x: 1, onBehalfOf: 'ada' }, 'both fields, both rewritten');
  assert.deepEqual(assertActor({ author: 'cleo', by: 'ada' }, 'cleo'), { author: 'cleo', by: 'cleo', onBehalfOf: 'ada' }, '`author` right and `by` typed: `by` is rewritten too');
  assert.deepEqual(assertActor({ author: 'bo', by: 'ada' }, 'cleo'), { author: 'cleo', by: 'cleo', onBehalfOf: 'bo' }, 'two different typed names: `author`\'s is the one kept, as before');
  // unchanged behaviour (CONTROL)
  const same = { author: 'cleo', by: 'cleo' };
  assert.equal(assertActor(same, 'cleo'), same, 'CONTROL: a body that already names the key is returned as it is');
  assert.deepEqual(assertActor({ by: 'ada' }, 'cleo'), { by: 'cleo', onBehalfOf: 'ada' }, 'CONTROL: `by` alone, as before');
  assert.deepEqual(assertActor({ author: 'ada' }, 'cleo'), { author: 'cleo', onBehalfOf: 'ada' }, 'CONTROL: `author` alone, as before');
  assert.deepEqual(assertActor({ title: 't' }, 'cleo'), { title: 't', by: 'cleo' }, 'CONTROL: no writer field is filled as `by`, as before');
});

test('#2530 item 1 W2 a card created by one key records that key as its creator, whatever `createdBy` the body typed', async (t) => {
  const { call, actorOf } = await serve(t);
  const made = await call('tok-bo', 'POST', '/api/cards', { title: 'mine', description: 'x', createdBy: 'ada', by: 'bo', blockers: [{ person: 'ada', kind: 'review', status: 'open' }] });
  assert.equal(made.status, 201, made.text.slice(0, 200));
  assert.equal(made.body.createdBy, 'bo', `the card's creator is bo, whose key made it, not "${made.body.createdBy}"`);
  assert.equal(made.body.blockers?.[0]?.openedBy, 'bo', `and a blocker it opens is opened by bo, not "${made.body.blockers?.[0]?.openedBy}"`);
  assert.equal(actorOf(made.body.id, 'create'), 'bo', 'and the event log names bo as the writer');
  // CONTROL: the key's own name typed as createdBy is kept as it is
  const own = await call('tok-bo', 'POST', '/api/cards', { title: 'mine too', description: 'x', createdBy: 'bo' });
  assert.equal(own.body.createdBy, 'bo', 'CONTROL: createdBy that names the key is unchanged');
});

test('#2530 item 1 W3 a page created by one key records that key as its creator', async (t) => {
  const { call } = await serve(t);
  const made = await call('tok-bo', 'POST', '/api/nodes', { title: 'a page', body: 'text', createdBy: 'ada' });
  assert.ok(made.status === 201 || made.status === 200, `the page is created (${made.status} ${made.text.slice(0, 200)})`);
  // the node route answers in schema.org shape: `creator` is the page's creator
  const creator = made.body?.creator;
  const who = typeof creator === 'string' ? creator : (creator?.identifier ?? creator?.['@id'] ?? JSON.stringify(creator));
  assert.match(String(who), /\bbo$|^bo\b|\/bo$/, `the page's creator is bo, whose key made it, not ${JSON.stringify(creator)}`);
});

test('#2530 item 1 W4 a card deleted by one key is recorded as deleted by that key, whatever `?by=` said', async (t) => {
  const { call, actorOf } = await serve(t);
  const made = await call('tok-bo', 'POST', '/api/cards', { title: 'to go', description: 'x' });
  assert.equal(made.status, 201);
  const del = await call('tok-cleo', 'DELETE', `/api/cards/${made.body.id}?by=ada`);
  assert.ok(del.status === 200 || del.status === 204, `the delete answers (${del.status} ${del.text.slice(0, 200)})`);
  assert.equal(actorOf(made.body.id, 'delete'), 'cleo', `the delete is recorded as cleo's, whose key made it, not "${actorOf(made.body.id, 'delete')}"`);
});

test('#2530 item 1 W5 a decision recorded by one key names the key as the event\'s writer; `decidedBy` stays whose decision it is', { todo: 'the flag-ON (log-born) change feed also reports decidedBy as the writer; both paths must move together (#1561 PARITY pins them equal)' }, async (t) => {
  const { call, actorOf } = await serve(t);
  const made = await call('tok-cleo', 'POST', '/api/decisions', { statement: 'we do X', decidedBy: 'ada', constrains: ['x'], reopensIf: 'a test fails', by: 'cleo' });
  assert.equal(made.status, 201, made.text.slice(0, 200));
  const id = made.body.id;
  assert.equal(made.body.decidedBy ?? made.body['scrum:decidedBy'], 'ada', 'CONTROL: the decision is still recorded as ada\'s (a relayed ruling), a field that grants nothing');
  assert.equal(actorOf(id), 'cleo', `the event that recorded it names cleo, whose key wrote it, not "${actorOf(id)}"`);
});

// The second door (found in audit of 63ffa499): a moot clear of an `anyoneBut` blocker whose body names its writer only
// in `author`, or not at all, reached the excluded-seat check with no writer, and the check was skipped.
for (const [label, extra] of [['`author` naming the excluded seat', { author: 'bo' }], ['`author` naming another seat', { author: 'ada' }], ['no writer field', {}]]) {
  test(`#2530 item 1 W6 with keys required, the excluded seat cannot clear an anyoneBut blocker as moot: ${label}`, async (t) => {
    const { call } = await serve(t);
    const made = await call('tok-bo', 'POST', '/api/cards', { title: 'mine', description: 'x', by: 'bo', blockers: [{ anyoneBut: 'bo', kind: 'review', status: 'open', note: 'look' }] });
    assert.equal(made.status, 201, made.text.slice(0, 200));
    const c = await call('tok-bo', 'PATCH', `/api/cards/${made.body.id}`, { blockers: [{ anyoneBut: 'bo', kind: 'review', status: 'cleared', note: 'moot' }], ifVersion: made.body.version, ...extra });
    assert.equal(c.status, 400, `bo's own key is refused (${c.status} ${c.text.slice(0, 160)})`);
    assert.match(c.text, /excludes/, 'with the excluded-seat reason, not some other error');
    assert.equal((await call('tok-bo', 'GET', `/api/cards/${made.body.id}`)).body.blockers[0].status, 'open', 'and the wait is still open');
  });
}

test('#2530 item 1 W6b CONTROL: another seat\'s key still clears it as moot, and the clearing names that seat', async (t) => {
  const { call } = await serve(t);
  const made = await call('tok-bo', 'POST', '/api/cards', { title: 'mine', description: 'x', by: 'bo', blockers: [{ anyoneBut: 'bo', kind: 'review', status: 'open', note: 'look' }] });
  const c = await call('tok-cleo', 'PATCH', `/api/cards/${made.body.id}`, { blockers: [{ anyoneBut: 'bo', kind: 'review', status: 'cleared', note: 'moot' }], ifVersion: made.body.version, author: 'cleo' });
  assert.equal(c.status, 200, c.text.slice(0, 200));
  assert.equal((await call('tok-cleo', 'GET', `/api/cards/${made.body.id}`)).body.blockers[0].status, 'cleared');
});

test('#2530 item 1 W6c in observe mode too, a moot clear of an anyoneBut blocker that names no writer is refused', async (t) => {
  const { call } = await serve(t, { mode: 'observe' });
  const made = await call('tok-bo', 'POST', '/api/cards', { title: 'mine', description: 'x', by: 'bo', blockers: [{ anyoneBut: 'bo', kind: 'review', status: 'open', note: 'look' }] });
  assert.equal(made.status, 201, made.text.slice(0, 200));
  const c = await call('tok-bo', 'PATCH', `/api/cards/${made.body.id}`, { blockers: [{ anyoneBut: 'bo', kind: 'review', status: 'cleared', note: 'moot' }], ifVersion: made.body.version });
  assert.equal(c.status, 400, `a clearing with no writer cannot be checked against "anyone but", so it is refused (${c.status} ${c.text.slice(0, 160)})`);
  assert.equal((await call('tok-bo', 'GET', `/api/cards/${made.body.id}`)).body.blockers[0].status, 'open', 'and the wait is still open');
});

// The same missing writer, the rest of the card write (found in audit of 1875d41a): the Done guard's mover and the
// Done-move stamps read `patch.by`, which a body carrying only `author` left empty.
for (const [label, extra] of [['`author` naming the builder', { author: 'bo' }], ['`author` naming another seat', { author: 'ada' }]]) {
  test(`#2530 item 1 W7 with keys required, the seat that cleared its own review cannot then move the card to Done: ${label}`, async (t) => {
    const { call } = await serve(t);
    const m = await call('tok-bo', 'POST', '/api/cards', { title: 'x', description: 'x', by: 'bo', blockers: [{ person: 'bo', kind: 'review', status: 'open', note: 'n' }] });
    assert.equal(m.status, 201, m.text.slice(0, 200));
    const v = async () => (await call('tok-bo', 'GET', `/api/cards/${m.body.id}`)).body.version;
    const c1 = await call('tok-bo', 'PATCH', `/api/cards/${m.body.id}`, { ifVersion: await v(), by: 'bo', blockers: [{ person: 'bo', kind: 'review', status: 'cleared', object: '1cf677d06f5294e1c75affd4c45ddccd48dafa7a', note: 'n' }] });
    assert.equal(c1.status, 200, `precondition: bo records the review clear (${c1.status} ${c1.text.slice(0, 160)})`);
    const d = await call('tok-bo', 'PATCH', `/api/cards/${m.body.id}`, { ifVersion: await v(), ...extra, column: 'done' });
    assert.equal(d.status, 409, `the Done move by the seat that cleared its own review is refused, as it is with \`by: bo\` (${d.status} ${d.text.slice(0, 160)})`);
  });
}

test('#2530 item 1 W8 with keys required, a Done move\'s doneWithout stamp names the key\'s seat, not a typed `author`', async (t) => {
  const { call } = await serve(t);
  const m = await call('tok-bo', 'POST', '/api/cards', { title: 'x', description: 'x', by: 'bo', type: 'task' });
  assert.equal(m.status, 201, m.text.slice(0, 200));
  const d = await call('tok-cleo', 'PATCH', `/api/cards/${m.body.id}`, { ifVersion: m.body.version, author: 'ada', column: 'done', doneWithout: { demonstration: 'nothing to show' } });
  assert.equal(d.status, 200, `the Done move answers (${d.status} ${d.text.slice(0, 200)})`);
  const back = (await call('tok-cleo', 'GET', `/api/cards/${m.body.id}`)).body;
  assert.equal(back.doneWithout?.recordedBy, 'cleo', `the stamp names cleo, whose key moved it, not ${JSON.stringify(back.doneWithout?.recordedBy)}`);
});
