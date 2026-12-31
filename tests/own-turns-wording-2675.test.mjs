/**
 * #2675 — WITH THE CONVERSATION ON, THE PAGE SAYS THE TURNS ARE THE SEAT'S OWN, AND CALLS ITS SAVED NOTES NOTES.
 *
 * On a guest's first turn with the conversation on, ten of its own earlier replies were on the page and it could not tell
 * they were its own: the page's first line said only what was NOT shown, and its saved notes were headed "what you said",
 * which read as the conversation.
 *
 *   O1  NO CUT: the page opens with a line saying what follows is the seat's own conversation, and that nothing was left off.
 *   O2  A CUT: the same opening, and what was left off, up to which reply. The words hold from wake to wake until the cut moves.
 *   O3  A FRESH START, and NO ROOM AT ALL: each says it is the seat's own conversation and what is not shown.
 *   O4  THE NOTES: with the conversation on they are notes the seat saved for itself; the warning that they are not checked
 *       stays. Both the assembled and the plain list. With none, the page says no notes were saved, not that nothing was written.
 *   O5  OFF: with the conversation off, the page is unchanged, byte for byte (hashes of today's pages).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chatWindow } from '../core/guest-chat.mjs';
import { pageLessNewLine } from './helpers/page-less-line-2802.mjs';
import { buildMessages } from '../core/guest-loop.mjs';

const AGENT = { seatKey: 'pip', name: 'pip', residency: 'resident', toolGrants: ['card_get'], deskCard: 9, chatBudgetTokens: 4000 };
const at = (n) => `2026-12-25T10:${String(n).padStart(2, '0')}:00.000Z`;
const row = (n, reply = `reply ${n}`) => ({ id: `https://scrumboard.local/model-call/call-${n}`, agent: 'pip', ok: true, at: at(n),
  wake: { kind: 'mention', messageId: `p${n}` }, producedPost: `r${n}`, postedText: reply, toolHops: [] });
const postsFor = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`p${i + 1}`, { id: `p${i + 1}`, author: 'ada', body: `@pip question ${i + 1}`, createdAt: at(i + 1) }]));
const WAKE = { kind: 'mention', id: 'pNEW', author: 'ada', body: '@pip THE-NEW-QUESTION', createdAt: '2026-12-25T11:00:00.000Z' };
const opening = (w) => { const m = /^\((.*?)\)(?:\n\n|$)/s.exec(w.messages[0]?.content ?? ''); return m ? m[1] : null; };

test('O1 with nothing left off, the page opens by saying this is the seat\'s own conversation, and that nothing was left off', () => {
  const w = chatWindow({ rows: [row(1), row(2)], posts: postsFor(2), budgetTokens: 10_000 });
  const o = opening(w);
  assert.ok(o, `the first turn opens with the board's line: ${w.messages[0].content.slice(0, 120)}`);
  assert.match(o, /^This is your conversation so far/);
  assert.match(o, /what reached you/); assert.match(o, /your own earlier reply/);
  assert.match(o, /Nothing has been left off/);
  assert.match(w.messages[0].content, /\n\n\[2026-12-25T10:01:00\.000Z\] ada \(post p1\): @pip question 1/, 'then the first turn, as before');
  assert.equal(chatWindow({ rows: [], posts: {}, budgetTokens: 10_000 }).messages.length, 0, 'no turns and no cut: no line at all');
});

test('O2 with a cut, the same opening and what was left off; the words hold from wake to wake until the cut moves', () => {
  const long = 'x'.repeat(400);
  const rows = Array.from({ length: 10 }, (_, i) => row(i + 1, long));
  const first = chatWindow({ rows, posts: postsFor(12), budgetTokens: 600 });
  assert.ok(first.dropped > 0 && first.cut, 'the fixture does cut');
  const o = opening(first);
  assert.match(o, /^This is your conversation so far/);
  assert.match(o, /The oldest turns were left off/);
  assert.ok(o.includes(first.cut.at), 'names the last reply left off');
  assert.match(o, /up to and including the turn at /, 'the turn, not "your reply": a turn can end with no reply');
  assert.doesNotMatch(o, /your reply at/);
  assert.match(o, /The board still keeps them\.$/);
  assert.doesNotMatch(o, /Nothing has been left off/);
  const next = chatWindow({ rows: [...rows, row(11, 'short')], posts: postsFor(12), cut: first.cut, budgetTokens: 10_000 });
  assert.equal(next.cutMoved, false);
  assert.equal(opening(next), o, 'the same cut, the same words');
});

test('O2b a cut that lands on a turn with no reply names the turn, never a reply that was not written', () => {
  // a failed, settled turn first (no reply), then a long reply: the cut drops the first (review 595dd5aa, 3581532f)
  const failed = { ...row(1), ok: false, producedPost: null, postedText: null };
  const w = chatWindow({ rows: [failed, row(2, 'y'.repeat(400))], posts: postsFor(2), budgetTokens: 215 });
  assert.equal(w.cut?.id, failed.id, `the fixture cuts the no-reply turn (cut: ${JSON.stringify(w.cut)})`);
  const o = opening(w);
  assert.ok(o.includes(`up to and including the turn at ${at(1)} (call call-1)`), o);
  assert.doesNotMatch(o, /reply at/);
});

test('O3 a fresh start and a page with no room each say it is the seat\'s own conversation and what is not shown', () => {
  const fresh = chatWindow({ rows: [row(1), row(3)], posts: postsFor(3), freshFrom: at(2), budgetTokens: 10_000 });
  const o = opening(fresh);
  assert.match(o, /^This is your conversation so far/);
  assert.match(o, /started fresh at 2026-12-25T10:02:00\.000Z: anything before that is left off\. The board still keeps it\.$/);
  const none = chatWindow({ rows: [row(1)], posts: postsFor(1), budgetTokens: 0 });
  assert.equal(none.messages.length, 1);
  assert.match(none.messages[0].content, /^\(Your conversation so far is not shown here/);
  assert.equal(none.messages[0].content, '(Your conversation so far is not shown here: this page had no room for it. The board still keeps it.)');
});

test('O4 with the conversation on, the saved notes are notes the seat saved for itself, and still marked as not checked', () => {
  const chat = chatWindow({ rows: [row(1)], posts: postsFor(1), budgetTokens: 10_000 });
  const plain = buildMessages({ agent: AGENT, wake: WAKE, memories: [{ body: 'sprint ends Friday', updatedAt: 't0' }], chat }).map((m) => m.content).join('\n');
  const assembled = buildMessages({ agent: AGENT, wake: WAKE, memories: { assembled: true, included: [{ body: 'sprint ends Friday' }], text: '- sprint ends Friday' }, chat }).map((m) => m.content).join('\n');
  for (const [label, page] of [['plain', plain], ['assembled', assembled]]) {
    assert.match(page, /Notes you saved for yourself/, `${label}: called what they are`);
    assert.doesNotMatch(page, /What YOU SAID on earlier wakes/, `${label}: not "what you said"`);
    assert.match(page, /NOT facts about the board and NOT verified by anyone/, `${label}: the warning stays`);
    assert.match(page, /sprint ends Friday/);
  }
  assert.match(assembled, /most important first/);
  assert.match(plain, /\(kept apart from your conversation\)/);
  // no notes: with the conversation on, "you have written nothing" would sit under the seat's own replies (review 51c765b6)
  for (const memories of [[], { assembled: true, included: [], text: '' }]) {
    const page = buildMessages({ agent: AGENT, wake: WAKE, memories, chat }).map((m) => m.content).join('\n');
    assert.match(page, /You have saved no notes for yourself\./);
    assert.doesNotMatch(page, /written nothing on earlier wakes/);
  }
});

test('O5 with the conversation off, the page is unchanged, byte for byte', () => {
  const hash = (x) => createHash('sha256').update(pageLessNewLine(x)).digest('hex');
  const plain = buildMessages({ agent: AGENT, wake: WAKE, memories: [{ body: 'sprint ends Friday', updatedAt: 't0' }] });
  const assembled = buildMessages({ agent: AGENT, wake: WAKE, memories: { assembled: true, included: [{ body: 'sprint ends Friday' }], text: '- sprint ends Friday' } });
  assert.match(plain.map((m) => m.content).join('\n'), /What YOU SAID on earlier wakes/, 'off: the old heading');
  const none = buildMessages({ agent: AGENT, wake: WAKE, memories: [] });
  const noneAssembled = buildMessages({ agent: AGENT, wake: WAKE, memories: { assembled: true, included: [], text: '' } });
  assert.deepEqual([hash(plain), hash(assembled), hash(none), hash(noneAssembled)], [PLAIN_OFF, ASSEMBLED_OFF, NONE_OFF, NONE_ASSEMBLED_OFF]);
});

// #2655 added the recall sentence; the conversation-off page is otherwise unchanged.
const PLAIN_OFF = '428c18597a56b3b279fc521b46a9d71745e7f49a4e91f7443e9342dee41da673';
const ASSEMBLED_OFF = '8a62b1330d211be282075ce823d536e4f5c6590c57a10fbe4ea7e4c162f0e60c';
const NONE_OFF = '401f001cfd9cc6741626d6555dd78bf45e52fcec057a54d1bd716133b9577ffc';
const NONE_ASSEMBLED_OFF = '401f001cfd9cc6741626d6555dd78bf45e52fcec057a54d1bd716133b9577ffc';   // no notes, assembled or not: the same page
