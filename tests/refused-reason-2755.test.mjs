/**
 * #2755 — A GUEST'S LINE FOR A REFUSED REQUEST SAYS WHETHER A REASON WAS LEFT OUT, so nobody reads a missing reason as
 * "there was none" and guesses one. The reason's own words stay off the page, as before (#2672: a reason can quote what
 * somebody wrote).
 *
 *   N1  THE LIVE LIST (the changes a wake is handed): a refused change whose record holds a reason sentence ends with
 *       "reason not shown here", and none of the sentence's words are on the page.
 *   N2  NO SENTENCE KEPT: a refused change whose reason is missing, or is only its code or "HTTP <status>" (what the graph's
 *       refusal record holds), says "no reason was recorded" instead. The code and status are on the line already, in both
 *       the live list and the kept notice, so a reason that is only them leaves nothing out. It never claims a reason that the board didn't keep.
 *   N3  THE KEPT NOTICE (toldOf / the turn's "the board told you" lines) says the same, from a yes/no kept with it
 *       (`reasonKept`), never the words.
 *   N4  THE SERVER KEEPS THAT YES/NO: a call record's told entry with reasonKept true or false is stored and read back; a
 *       reasonKept that isn't true or false drops the told list whole, as any unknown shape does.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { toldOf, chatWindow, refusalReasonKept } from '../core/guest-chat.mjs';
import { buildMessages } from '../core/guest-loop.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const M = 'amber-plover-weighs-the-wind-4471';
const at = (n) => `2026-12-28T04:${String(n).padStart(2, '0')}:00.000Z`;
const AGENT = { seatKey: 'pip', name: 'pip', residency: 'resident', toolGrants: ['card_get'], deskCard: 9, chatBudgetTokens: 8000 };
const WAKE = { kind: 'mention', id: 'pNEW', author: 'ada', body: '@pip THE-NEW-QUESTION', createdAt: at(50) };
const WITH_REASON = { kind: 'card', op: 'refused', id: 'c-9', shortId: 9, by: 'kit', at: at(1), status: 409, route: 'PATCH /api/cards/9', reason: `This card cannot enter Done: ${M}`, response: { code: 'DONE_HELD' } };
const NO_REASON = { kind: 'request', op: 'refused', id: 'all', by: null, at: at(2), status: 400, route: 'POST /api/search/all', reason: null };
const CODE_ONLY = { kind: 'card', op: 'refused', id: 'c-8', shortId: 8, by: 'kit', at: at(3), status: 409, route: 'PATCH /api/cards/8', reason: 'DONE_HELD', response: { code: 'DONE_HELD' } };
const STATUS_ONLY = { kind: 'card', op: 'refused', id: 'c-7', shortId: 7, by: 'kit', at: at(4), status: 400, route: 'PATCH /api/cards/7', reason: 'HTTP 400' };
// the kept notice keeps every change but a card, a post or a memory (#2672 isToldEvent), so its rows are seat states
const SEAT_WITH = { ...WITH_REASON, kind: 'seat-state', id: 'pip', shortId: undefined, route: 'POST /api/seats/pip/chat' };
const SEAT_CODE = { ...CODE_ONLY, kind: 'seat-state', id: 'kit', shortId: undefined, route: 'POST /api/seats/kit/chat' };
const turn = (n, q, told) => ({ id: `call-${n}`, at: at(n + 10), ok: true, producedPost: `r${n}`, postedText: `answer ${n}`, wake: { kind: 'mention', messageId: q }, ...(told ? { chat: told } : {}) });
const posts = { q1: { id: 'q1', author: 'ada', body: 'question 1', createdAt: at(11) }, r1: { id: 'r1', author: 'pip', body: 'answer 1', createdAt: at(12) } };
const pageText = (msgs) => msgs.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''))).join('\n');
const lineOf = (text, needle) => text.split('\n').find((l) => l.includes(needle)) ?? '';

test('N1 + N2 THE LIVE LIST says whether a reason was left out, and never its words', () => {
  const text = pageText(buildMessages({ agent: AGENT, wake: WAKE, changes: [WITH_REASON, NO_REASON, CODE_ONLY, STATUS_ONLY], memories: [] }));
  // the code is on the line, which is why a record holding only its code counts as "no reason was recorded"
  assert.match(lineOf(text, '#9'), /refused #9 \(by kit\): refused 409 DONE_HELD \(PATCH \/api\/cards\/9\); reason not shown here/);
  assert.match(lineOf(text, '#8'), /refused 409 DONE_HELD \(PATCH \/api\/cards\/8\); no reason was recorded/);
  assert.equal(text.includes(M), false, 'the reason\'s words are not on the page');
  for (const needle of ['refused all', '#8', '#7']) assert.match(lineOf(text, needle), /no reason was recorded/, needle);
  for (const needle of ['refused all', '#8', '#7']) assert.doesNotMatch(lineOf(text, needle), /reason not shown here/, needle);
});

test('N2 the rule itself: a sentence beyond the code and the status counts; nothing else does', () => {
  assert.equal(refusalReasonKept(WITH_REASON), true);
  for (const c of [NO_REASON, CODE_ONLY, STATUS_ONLY, { ...WITH_REASON, reason: '   ' }, { ...WITH_REASON, op: 'update' }]) assert.equal(refusalReasonKept(c), false, JSON.stringify(c.reason));
});

test('N3 THE KEPT NOTICE keeps the yes/no, not the words, and the later turn says the same', () => {
  const t = toldOf([SEAT_WITH, SEAT_CODE]);
  assert.equal(t.told[0].reasonKept, true); assert.equal(t.told[1].reasonKept, false);
  assert.equal(JSON.stringify(t).includes(M), false, 'nothing of the sentence is kept');
  const text = pageText(chatWindow({ rows: [turn(1, 'q1', t)], posts, budgetTokens: 10_000 }).messages);
  assert.match(lineOf(text, 'seat-state refused pip'), /reason not shown here/);
  assert.match(lineOf(text, 'seat-state refused kit'), /no reason was recorded/);
  // a notice kept before this change has no yes/no: it says neither, rather than guess
  const old = pageText(chatWindow({ rows: [turn(1, 'q1', { told: [{ ...t.told[0], reasonKept: undefined }] })], posts, budgetTokens: 10_000 }).messages);
  assert.doesNotMatch(lineOf(old, 'seat-state refused pip'), /reason not shown here|no reason was recorded/);
});

let srv = null;
after(async () => { if (srv) await srv.stop(); });
test('N4 THE SERVER KEEPS THE YES/NO, and a reasonKept that is not true or false drops the list whole', { timeout: 90000 }, async () => {
  srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const send = async (told) => {
    const r = await fetch(`${srv.baseUrl}/api/model-calls`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      by: 'pip', agent: 'pip', model: 'm', at: at(30), ok: true, cost: 0, requestId: `rq-2755-${Math.random().toString(36).slice(2, 10)}`, chat: { told } }) });
    const text = await r.text();
    assert.ok([200, 201].includes(r.status), text);
    return JSON.parse(text).id;
  };
  const read = async (id) => {
    const r = await fetch(`${srv.baseUrl}/api/model-calls?agent=pip&limit=50`); const rows = await r.json();
    return (Array.isArray(rows) ? rows : rows.calls ?? []).find((c) => c.id === id);
  };
  const t = toldOf([SEAT_WITH, SEAT_CODE]).told;
  const kept = await read(await send(t));
  assert.deepEqual(kept?.chat?.told?.map((e) => e.reasonKept), [true, false], JSON.stringify(kept?.chat ?? kept).slice(0, 400));
  const bad = await read(await send([{ ...t[0], reasonKept: 'yes' }]));
  assert.ok(!bad?.chat?.told, 'dropped whole');
});
