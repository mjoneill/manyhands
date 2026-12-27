/**
 * #2456 — A NON-BUILDER WITNESS CAN RECORD WHAT SHE SAW. A guest seat could read a card but write none, so the room's
 * natural witness (a seat that never builds) could watch a demonstration and never record it: another seat had to clear
 * the blocker for her. Decided (PO, decision 7b94f008, under the owner's /goal): ONE narrow write, nothing wider.
 *
 *   `witness_record` clears ONE open `witness` or `review` blocker, with the `object` the seat checked, and may move the
 *   card to Done in the same write. Self-scoped like link_decide: no seat parameter, the recorder is the seat the runner
 *   binds. `permission` and `decision` blockers are refused BY NAME, so it can never be the hand that says yes to a
 *   deploy. It clears only a blocker the seat may stand for (one that waits on her, or on anyone but someone else). The
 *   Done move goes through the server's unchanged gate: the tool adds no exception.
 *
 *   WR1  THE SURFACE: the tool exists, has no seat/by parameter, and no grant means no tool.
 *   WR2  REFUSED BEFORE THE WIRE: permission/decision by name; no object; no card; a blocker she can't stand for;
 *        none open; two open with no index.
 *   WR3  THE WRITE: exactly one PATCH, built from the matched blocker's own key, `by` bound; a smuggled by is dropped.
 *   WR5  THE PROMPT names it only to a seat granted it.
 *   WR4  END TO END against a real server: the card reads `recordedBy` = the guest, and Done; a card the guest built is
 *        refused Done by the gate exactly as for any seat, and the blocker clearing does not slip past it.
 *
 * Synthetic seats only (ada is human, gizmo and otto are agents).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BOARD_TOOLS, toolsFor, makeExecutor } from '../core/board-tools.mjs';
import { buildMessages } from '../core/guest-loop.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const SHA = 'a'.repeat(40);
const card = (blockers, extra = {}) => ({ id: 'c-1', shortId: 7, column: 'in-progress', blockers, ...extra });

function recorder(stored) {
  const calls = [];
  return {
    calls,
    get: async (p) => { calls.push(['GET', p]); return stored; },
    post: async (p, body) => { calls.push(['POST', p, body]); return {}; },
    patch: async (p, body) => { calls.push(['PATCH', p, body]); return { ok: true }; },
  };
}

test('WR1 THE SURFACE: on the list, self-scoped, and no grant means no tool', () => {
  const t = BOARD_TOOLS.find((x) => x.function.name === 'witness_record');
  assert.ok(t, 'witness_record is on the surface');
  const props = t.function.parameters.properties;
  assert.equal(props.seat, undefined, 'no seat parameter');
  assert.equal(props.by, undefined, 'no by parameter');
  assert.deepEqual(props.kind.enum, ['witness', 'review'], 'only the two kinds a witness may clear');
  assert.match(t.function.description, /permission/i, 'the words say what it will not do');
  assert.match(t.function.description, /recorded builder/i, 'the words say a card with no recorded builder cannot take the move');
  assert.deepEqual(toolsFor({}).map((x) => x.function.name), [], 'no grants, no tools');
  assert.ok(!toolsFor({ toolGrants: ['card_get', 'link_decide'] }).some((x) => x.function.name === 'witness_record'), 'an ungranted seat does not see it');
  assert.deepEqual(toolsFor({ toolGrants: ['witness_record'] }).map((x) => x.function.name), ['witness_record']);
});

test('WR2 REFUSED BEFORE THE WIRE, in a sentence the model can act on', async () => {
  const open = (b) => ({ status: 'open', ...b });
  const cases = [
    [{ card: 7, kind: 'permission', object: SHA }, card([open({ anyoneBut: 'ada', kind: 'permission' })]), /permission/],
    [{ card: 7, kind: 'decision', object: SHA }, card([open({ person: 'gizmo', kind: 'decision' })]), /decision/],
    [{ card: 7, kind: 'witness' }, card([open({ anyoneBut: 'ada', kind: 'witness' })]), /object/],
    [{ kind: 'witness', object: SHA }, card([]), /card/],
    [{ card: 7, kind: 'witness', object: SHA }, card([open({ person: 'otto', kind: 'witness' })]), /otto/],
    [{ card: 7, kind: 'witness', object: SHA }, card([open({ anyoneBut: 'gizmo', kind: 'witness' })]), /not you|anyone but you/i],
    [{ card: 7, kind: 'witness', object: SHA }, card([open({ anyHuman: true, kind: 'witness' })]), /human/],
    [{ card: 7, kind: 'witness', object: SHA }, card([{ anyoneBut: 'ada', kind: 'witness', status: 'cleared', object: SHA }]), /no open witness/],
    [{ card: 7, kind: 'review', object: SHA }, card([open({ anyoneBut: 'ada', kind: 'witness' })]), /no open review/],
    [{ card: 7, kind: 'witness', object: SHA }, card([open({ anyoneBut: 'ada', kind: 'witness' }), open({ person: 'gizmo', kind: 'witness' })]), /index/],
  ];
  for (const [args, stored, re] of cases) {
    const r = recorder(stored);
    const ex = makeExecutor({ get: r.get, post: r.post, patch: r.patch, by: 'gizmo' });
    await assert.rejects(() => ex('witness_record', args), re, JSON.stringify(args));
    assert.ok(!r.calls.some(([m]) => m !== 'GET'), `nothing was written for ${JSON.stringify(args)}`);
  }
});

test('WR3 THE WRITE: one PATCH from the matched blocker\'s own key, by bound, a smuggled by dropped', async () => {
  const stored = card([
    { person: 'otto', kind: 'review', status: 'open' },
    { anyoneBut: 'ada', kind: 'witness', status: 'open' },
  ]);
  const r = recorder(stored);
  const ex = makeExecutor({ get: r.get, post: r.post, patch: r.patch, by: 'gizmo' });
  await ex('witness_record', { card: 7, kind: 'witness', object: SHA, note: 'saw it run', moveToDone: true, by: 'ada', seat: 'ada' });
  assert.deepEqual(r.calls, [
    ['GET', '/api/cards/7'],
    ['PATCH', '/api/cards/7', {
      blockersUpsert: [{ anyoneBut: 'ada', kind: 'witness', status: 'cleared', object: SHA, note: 'saw it run' }],
      column: 'done',
      by: 'gizmo',
    }],
  ]);
  const r2 = recorder(card([{ person: 'gizmo', kind: 'witness', status: 'open' }, { person: 'gizmo', kind: 'review', status: 'open' }]));
  const ex2 = makeExecutor({ get: r2.get, post: r2.post, patch: r2.patch, by: 'gizmo' });
  await ex2('witness_record', { card: 7, kind: 'review', object: '12' });
  assert.deepEqual(r2.calls[1], ['PATCH', '/api/cards/7', { blockersUpsert: [{ person: 'gizmo', kind: 'review', status: 'cleared', object: '12' }], by: 'gizmo' }],
    'no moveToDone: no column; a card-number object passes through for the server to resolve');
  const r3 = recorder(card([{ anyoneBut: 'ada', kind: 'witness', status: 'open' }, { person: 'gizmo', kind: 'witness', status: 'open' }]));
  const ex3 = makeExecutor({ get: r3.get, post: r3.post, patch: r3.patch, by: 'gizmo' });
  await ex3('witness_record', { card: 7, kind: 'witness', object: SHA, index: 1 });
  assert.deepEqual(r3.calls[1][2].blockersUpsert, [{ person: 'gizmo', kind: 'witness', status: 'cleared', object: SHA }], 'index picks one of two');
});

const ROSTER = { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' } };
const call = async (base, method, route, payload) => {
  const r = await fetch(`${base}${route}`, { method, headers: payload ? { 'content-type': 'application/json' } : {}, ...(payload ? { body: JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(60000) });
  const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* not json */ }
  return { status: r.status, text: t, json: j };
};
const wire = (base) => ({
  get: async (p) => { const r = await call(base, 'GET', p); if (r.status >= 400) throw new Error(`GET ${p} → ${r.status}: ${r.json?.error ?? r.text.slice(0, 200)}`); return r.json; },
  post: async (p, b) => { const r = await call(base, 'POST', p, b); if (r.status >= 400) throw new Error(`POST ${p} → ${r.status}: ${r.json?.error ?? r.text.slice(0, 200)}`); return r.json; },
  patch: async (p, b) => { const r = await call(base, 'PATCH', p, b); if (r.status >= 400) throw new Error(`PATCH ${p} → ${r.status}: ${r.json?.error ?? r.text.slice(0, 200)}`); return r.json; },
});

test('WR4 END TO END: recordedBy is the guest and the card is Done; the gate refuses her own build exactly as for any seat', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'witness-2456-'));
  const rosterFile = path.join(dir, 'roster.json');
  fs.writeFileSync(rosterFile, JSON.stringify({ seats: { ...ROSTER, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
  const s = await startRestServer({ board: makeBoardFixture({ conversations: [] }), env: { SCRUM_ROSTER_FILE: rosterFile } });
  try {
    const ex = makeExecutor({ ...wire(s.baseUrl), by: 'gizmo' });
    const mk = async (title, builder, excluded = builder) => {
      const c = (await call(s.baseUrl, 'POST', '/api/cards', { title, type: 'feature', createdBy: 'ada' })).json;
      const cl = await call(s.baseUrl, 'POST', `/api/cards/${c.shortId}/claim`, { by: builder });
      assert.equal(cl.status, 200, `precondition: ${builder} claims #${c.shortId}: ${cl.text.slice(0, 200)}`);
      const up = await call(s.baseUrl, 'PATCH', `/api/cards/${c.shortId}`, { column: 'in-progress', blockersUpsert: [{ anyoneBut: excluded, kind: 'witness', status: 'open', note: 'see it run' }], by: builder });
      assert.equal(up.status, 200, up.text.slice(0, 300));
      return c.shortId;
    };

    const n = await mk('built by ada', 'ada');
    await ex('witness_record', { card: n, kind: 'witness', object: SHA, note: 'watched it', moveToDone: true });
    const done = (await call(s.baseUrl, 'GET', `/api/cards/${n}`)).json;
    assert.equal(done.column, 'done', 'the move rode on the clearing');
    const w = done.blockers.find((b) => b.kind === 'witness');
    assert.equal(w.status, 'cleared');
    assert.equal(w.recordedBy, 'gizmo', 'the record names the guest, stamped by the server from the bound seat');
    assert.equal(w.object, SHA);

    // #2488 — a card with NO recorded builder: a witness_record that clears and tries to move in one write is
    // refused by the gate in the new words, and nothing at all is written.
    const u = (await call(s.baseUrl, 'POST', '/api/cards', { title: 'no recorded builder yet', type: 'feature', createdBy: 'ada' })).json.shortId;
    const opened = await call(s.baseUrl, 'PATCH', `/api/cards/${u}`, { column: 'in-progress', blockersUpsert: [{ anyoneBut: 'ada', kind: 'witness', status: 'open', note: 'see it run' }], by: 'gizmo' });
    assert.equal(opened.status, 200, opened.text.slice(0, 300));
    const beforeU = (await call(s.baseUrl, 'GET', `/api/cards/${u}`)).json;
    assert.equal(beforeU.claimedBy ?? null, null, 'precondition: no builder is on record');
    await assert.rejects(() => ex('witness_record', { card: u, kind: 'witness', object: SHA, moveToDone: true }),
      /recorded by gizmo/, 'the gate names the mover that recorded the check');
    const afterU = (await call(s.baseUrl, 'GET', `/api/cards/${u}`)).json;
    assert.notEqual(afterU.column, 'done', 'not Done');
    assert.equal(afterU.version, beforeU.version, 'nothing was written: the version stands');
    assert.deepEqual(afterU.blockers, beforeU.blockers, 'and the blocker is unchanged');
    assert.equal(afterU.blockers.find((b) => b.kind === 'witness').status, 'open', 'still open');

    const m = await mk('built by gizmo', 'gizmo');
    await assert.rejects(() => ex('witness_record', { card: m, kind: 'witness', object: SHA, moveToDone: true }),
      /anyone but you|not you/i, 'her own build waits on anyone BUT her: refused before the wire');
    const forced = await call(s.baseUrl, 'PATCH', `/api/cards/${m}`, { blockersUpsert: [{ anyoneBut: 'gizmo', kind: 'witness', status: 'cleared', object: SHA }], column: 'done', by: 'gizmo' });
    assert.equal(forced.status, 400, `and past the tool the server refuses it too: ${forced.text.slice(0, 200)}`);
    assert.notEqual((await call(s.baseUrl, 'GET', `/api/cards/${m}`)).json.column, 'done');

    // A blocker she MAY clear, on a card she BUILT: the tool lets it through, and the Done gate refuses the move exactly as
    // it refuses any builder. The tool adds no exception.
    const k = await mk('built by gizmo, witness wanted from anyone but otto', 'gizmo', 'otto');
    await assert.rejects(() => ex('witness_record', { card: k, kind: 'witness', object: SHA, moveToDone: true }), /409/, 'the gate refuses the builder');
    const kept = (await call(s.baseUrl, 'GET', `/api/cards/${k}`)).json;
    assert.notEqual(kept.column, 'done', 'not Done');
    assert.notEqual(kept.blockers.find((b) => b.kind === 'witness').status, 'cleared', 'and the refused write cleared nothing');
  } finally { await s.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('WR5 THE PROMPT names witness_record only to a seat granted it', () => {
  const WAKE = { kind: 'mention', id: 'w1', author: 'ada', body: 'hi', createdAt: '2026-11-15T00:00:00Z' };
  const sys = (grants) => buildMessages({ agent: { seatKey: 'pip', name: 'pip', residency: 'resident', toolGrants: grants }, wake: WAKE, memories: [] })
    .filter((x) => x.role === 'system').map((x) => x.content).join('\n');
  assert.doesNotMatch(sys(['card_get', 'link_decide']), /witness_record/, 'an ungranted tool is never named');
  assert.match(sys(['card_get', 'witness_record']), /witness_record/);
});
