/**
 * #2308 — A POST THAT WAKES A SEAT WHO ANSWERS MENTIONS SAYS SO, AND A CARD TITLE QUOTED BY THE BOARD WAKES NOBODY.
 *
 * On 12-09 a seat that answers mentions was woken nine times by accident. Most were a handle quoted inside quotation
 * marks; two were the board's own notices, which quote a card's title, and the title held the handle. Each time
 * another seat had to read the stored `mentions` to notice. Two changes:
 *   1. the answer to a post carries `wakeNudge` naming each seat it woke and the exact text that matched, so the
 *      poster learns in the same turn (a nudge, never a refusal: a post that means to call the seat still goes);
 *   2. the board's notices (claim, raised hand) make a quoted card title and a quoted ask inert, so quoting a card
 *      can never wake anyone. A notice's own "assigned to @x" tail still mentions, on purpose.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { wakeNudge, inertHandles } from '../core/wake-nudge.mjs';
import { extractMentions } from '../core/people.mjs';

// gizmo answers mentions and was renamed from `widget`; ada is a human; bex is a seat that does not answer mentions.
const SEATS = {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' },
  bex: { name: 'Bex', glyph: 'b', color: '#a07cc4' },
  gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c', aliases: ['widget'] },
  board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' },
};
const AGENTS = [{ seatKey: 'gizmo', wakeOn: ['mention'], state: 'invited' }];

// ── the nudge, as a pure function ──
test('U1 a quoted alias wakes the seat that answers mentions, and the nudge names the seat and the matched text', () => {
  const n = wakeNudge({ text: 'nobody has asked "who @widget is" since', seats: SEATS, agents: AGENTS });
  assert.ok(n, 'a nudge');
  assert.deepEqual(n.woke, [{ seat: 'gizmo', matchedText: '@widget' }]);
  assert.match(n.hint, /gizmo/);
  assert.match(n.hint, /`@widget`/, 'the hint shows the fix: the handle in backticks');
});

test('U2 the same handle in backticks wakes nobody, so there is no nudge', () => {
  assert.equal(wakeNudge({ text: 'nobody has asked who `@widget` is', seats: SEATS, agents: AGENTS }), null);
});

test('U3 a seat that does not answer mentions is mentioned but not woken: no nudge (control: gizmo nudges)', () => {
  assert.equal(wakeNudge({ text: '@bex can you look?', seats: SEATS, agents: AGENTS }), null);
  assert.ok(wakeNudge({ text: '@gizmo can you look?', seats: SEATS, agents: AGENTS }), 'control');
});

test('U4 a retired seat is not woken, so no nudge; a resting one still is; an empty wakeOn is honoured', () => {
  assert.equal(wakeNudge({ text: '@gizmo hi', seats: SEATS, agents: [{ ...AGENTS[0], state: 'retired' }] }), null, 'retired');
  // Nothing on the wake path reads `resting` (guest-once refuses only `retired`), so the nudge must still warn.
  assert.ok(wakeNudge({ text: '@gizmo hi', seats: SEATS, agents: [{ ...AGENTS[0], state: 'resting' }] }), 'resting');
  assert.equal(wakeNudge({ text: '@gizmo hi', seats: SEATS, agents: [{ ...AGENTS[0], wakeOn: [] }] }), null, 'wakeOn []');
});

test('U8 a seat in channel mode is not woken by a mention (its channel already delivers every post): no nudge', () => {
  // The runner's own rule (#1346, effectiveWakeOn): channel mode keeps only `assignment` from wakeOn.
  assert.equal(wakeNudge({ text: '@gizmo hi', seats: SEATS, agents: [{ ...AGENTS[0], deliveryMode: 'channel' }] }), null, 'wire shape');
  assert.equal(wakeNudge({ text: '@gizmo hi', seats: SEATS, agents: [{ 'scrum:seatKey': 'gizmo', 'scrum:wakeOn': ['mention'], 'scrum:deliveryMode': 'channel' }] }), null, 'stored shape');
  assert.ok(wakeNudge({ text: '@gizmo hi', seats: SEATS, agents: [{ ...AGENTS[0], deliveryMode: 'wake' }] }), 'control: wake mode nudges');
});

test('U5 the display name and the key both match, each reported as written', () => {
  const n = wakeNudge({ text: '@Gizmo and @gizmo', seats: SEATS, agents: AGENTS });
  assert.deepEqual(n.woke, [{ seat: 'gizmo', matchedText: '@Gizmo' }], 'one seat, the first text that matched it');
});

// ── inert handles: what the board does to text it quotes ──
test('U6 inertHandles leaves the words readable and makes every handle unmentionable', () => {
  const t = inertHandles('who is @widget? ask @Gizmo');
  assert.equal(t, 'who is `@widget`? ask `@Gizmo`');
  assert.deepEqual(extractMentions(t, SEATS), []);
  assert.deepEqual(extractMentions('who is @widget?', SEATS), ['gizmo'], 'control: the raw text does mention');
});

test('U7 a handle already inside code is left alone, text with no handle is unchanged, and inert covers all the extractor reads', () => {
  assert.equal(inertHandles('see `@widget` and @bex'), 'see `@widget` and `@bex`');
  assert.equal(inertHandles('a plain title'), 'a plain title');
  // The extractor reads any `@word` outside code, even inside an address, so inert text must cover the same set: a
  // handle the notice left live because it "looked like" an address would still wake its seat.
  assert.deepEqual(extractMentions(inertHandles('mail x@gizmo.example'), SEATS), [], 'covers exactly what the extractor reads');
  assert.deepEqual(extractMentions('mail x@gizmo.example', SEATS), ['gizmo'], 'control: the extractor does read it');
});

// ── over REST ──
const ROSTER_FILE = path.join(os.tmpdir(), `h2308-roster-${process.pid}.json`);
after(() => fs.rmSync(ROSTER_FILE, { force: true }));   // the suite's temp-folder check fails a new leak
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: SEATS }));

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};

const AGENT_ROW = { '@id': 'https://scrumboard.local/agent/gizmo', '@type': 'scrum:Agent', 'scrum:seatKey': 'gizmo', name: 'Gizmo', 'scrum:state': 'invited', 'scrum:wakeOn': ['mention'], 'scrum:residency': 'resident' };
const CARD = (shortId, title, extra = {}) => ({ id: `00000000-0000-4000-8000-00000000000${shortId}`, shortId, title, description: '', column: 'backlog', assignees: ['unassigned'], labels: [], createdAt: '2026-12-09T00:00:00.000Z', updatedAt: '2026-12-09T00:00:00.000Z', version: 1, ...extra });

async function withBoard(body) {
  const rest = await startRestServer({
    board: makeBoardFixture({
      cards: [CARD(1, 'Seats ask "who is @widget?" every time'), CARD(2, 'Plain title', { assignees: ['gizmo'] }), CARD(3, 'A wait')],
      agents: [AGENT_ROW], nextShortId: 4, postSeqEpoch: '11111111-2222-4333-8444-555555555555', nextPostSeq: 1,
    }),
    env: { SCRUM_ROSTER_FILE: ROSTER_FILE },
  });
  try { await body(rest.baseUrl); } finally { await rest.stop(); }
}

test('R1 a post that wakes gizmo answers with wakeNudge; the same text in backticks answers without one', async () => {
  await withBoard(async (base) => {
    const woke = await api(base, 'POST', '/api/conversations', { body: 'has anyone asked "who @widget is"?', author: 'ada' });
    assert.equal(woke.status, 201, woke.text);
    assert.deepEqual(woke.body.mentions, ['gizmo'], 'the mention is still recorded: a nudge, not a refusal');
    assert.deepEqual(woke.body.wakeNudge?.woke, [{ seat: 'gizmo', matchedText: '@widget' }], woke.text);
    const quiet = await api(base, 'POST', '/api/conversations', { body: 'has anyone asked "who `@widget` is"?', author: 'ada' });
    assert.equal(quiet.status, 201, quiet.text);
    assert.deepEqual(quiet.body.mentions, []);
    assert.equal(quiet.body.wakeNudge, undefined, 'absent when it has nothing to say');
  });
});

test('R2 the claim notice quoting a title with a handle wakes nobody; its "assigned to" tail still mentions', async () => {
  await withBoard(async (base) => {
    const c1 = await api(base, 'POST', '/api/cards/1/claim', { by: 'ada' });
    assert.equal(c1.status, 200, c1.text);
    const c2 = await api(base, 'POST', '/api/cards/2/claim', { by: 'ada' });
    assert.equal(c2.status, 200, c2.text);
    const posts = (await api(base, 'GET', '/api/conversations?limit=50')).body;
    const n1 = posts.find((p) => p.author === 'board' && p.body.includes('#1'));
    const n2 = posts.find((p) => p.author === 'board' && p.body.includes('#2'));
    assert.ok(n1 && n2, JSON.stringify(posts.map((p) => p.body)));
    assert.deepEqual(n1.mentions, [], `the title is quoted, not addressed: ${n1.body}`);
    assert.match(n1.body, /who is `@widget`\?/, 'the title stays readable');
    assert.deepEqual(n2.mentions, ['gizmo'], `control: the assigned-to tail is meant to reach the assignee: ${n2.body}`);
  });
});

test('R3 the raised-hand notice quoting a title and an ask with handles wakes nobody', async () => {
  await withBoard(async (base) => {
    const r = await api(base, 'PATCH', '/api/cards/3', { by: 'bex', title: 'Is @widget right?', blockersUpsert: [{ person: 'ada', status: 'open', kind: 'witness', note: 'Yes = @widget closes it.' }] });
    assert.equal(r.status, 200, r.text);
    let notice = null;
    for (let i = 0; i < 50 && !notice; i++) {   // the notice is posted after the write lands, not inside it
      const posts = (await api(base, 'GET', '/api/conversations?limit=50')).body;
      notice = posts.find((p) => p.author === 'board' && p.body.startsWith('✋'));
      if (!notice) await new Promise((res) => setTimeout(res, 100));
    }
    assert.ok(notice, 'the raised-hand notice was posted');
    assert.deepEqual(notice.mentions, [], notice.body);
    assert.match(notice.body, /`@widget`/, 'the quoted text stays readable');
  });
});

// Prod runs with the conversations unit ON (SCRUM_GRAPH_UNIT_CONVERSATIONS=1), so every live post takes the graph path,
// which computes its answer in its own draft(). The document-path rows above do not reach it.
test('R4 GRAPH PATH (the unit prod runs): the same post answers with wakeNudge, and the backticked one without', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)' }, async () => {
  const DSID = 'wake-2308';
  const store = tmpStore('wake2308-store-');
  const exec = await startExecutor({ store, datasetId: DSID, create: true });
  const rest = await startRestServer({
    board: makeBoardFixture({ agents: [AGENT_ROW], postSeqEpoch: '11111111-2222-4333-8444-555555555555', nextPostSeq: 1 }),
    env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1' },
  });
  try {
    const woke = await api(rest.baseUrl, 'POST', '/api/conversations', { body: 'has anyone asked "who @widget is"?', author: 'ada' });
    assert.equal(woke.status, 201, woke.text);
    assert.deepEqual(woke.body.mentions, ['gizmo']);
    assert.deepEqual(woke.body.wakeNudge?.woke, [{ seat: 'gizmo', matchedText: '@widget' }], woke.text);
    const quiet = await api(rest.baseUrl, 'POST', '/api/conversations', { body: 'who `@widget` is', author: 'ada' });
    assert.equal(quiet.status, 201, quiet.text);
    assert.equal(quiet.body.wakeNudge, undefined, quiet.text);
  } finally { await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }   // the suite fails a new temp leak
});
