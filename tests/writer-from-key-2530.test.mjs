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

async function serve(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'writer2530-'));
  const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  const row = (tok) => ({ tokenHash: hashToken(tok), scope: 'act', issuedAt: at(-1), expiresAt: at(24), issuedBy: 'test', revokedAt: null, note: null });
  const tokens = path.join(d, 'seat-tokens.json');
  fs.writeFileSync(tokens, JSON.stringify({ seats: { ada: { credentials: [row('tok-ada')] }, bo: { credentials: [row('tok-bo')] }, cleo: { credentials: [row('tok-cleo')] } } }));
  const roster = path.join(d, 'roster.json');
  fs.writeFileSync(roster, JSON.stringify({ seats: { ada: { name: 'Ada', color: '#7cc4a0', kind: 'human' }, bo: { name: 'Bo', color: '#336699' }, cleo: { name: 'Cleo', color: '#993366' } } }));
  const s = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_AUTH: 'required', SCRUM_SEAT_TOKENS: tokens, SCRUM_ROSTER_FILE: roster } });
  t.after(async () => { await s.stop(); fs.rmSync(d, { recursive: true, force: true }); });
  const call = async (tok, method, url, body) => {
    const r = await fetch(s.baseUrl + url, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, body: json, text };
  };
  return { s, call };
}

test('#2530 item 1 W1 a blocker cleared by one key is recorded as cleared by that key, even when the body also names someone in `author`', async (t) => {
  const { call } = await serve(t);
  const made = await call('tok-bo', 'POST', '/api/cards', { title: 'needs a review', description: 'x', by: 'bo', blockers: [{ person: 'ada', kind: 'review', status: 'open', note: 'please look' }] });
  assert.equal(made.status, 201, `precondition: the card is created with an open blocker (${made.status} ${made.text.slice(0, 200)})`);
  const id = made.body.id;

  // cleo's key clears it, while the body says the clearing was ada's, twice
  const clear = await call('tok-cleo', 'PATCH', `/api/cards/${id}`, { blockers: [{ person: 'ada', kind: 'review', status: 'cleared', object: '1cf677d06f5294e1c75affd4c45ddccd48dafa7a', note: 'looked' }], ifVersion: made.body.version, by: 'ada', author: 'ada' });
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
  const clear = await call('tok-cleo', 'PATCH', `/api/cards/${made.body.id}`, { blockers: [{ person: 'ada', kind: 'review', status: 'cleared', object: '1cf677d06f5294e1c75affd4c45ddccd48dafa7a', note: 'looked' }], ifVersion: made.body.version, by: 'ada' });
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
