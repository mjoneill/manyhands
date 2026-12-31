/**
 * #2759 — WITH THE CONVERSATION ON, THE SEAT'S NOTES COME FIRST: right after its desk, before the rulings and its
 * earlier turns. They are no longer part of "what is new", so they neither sit below the conversation nor take room
 * from the news quarter; the earlier turns keep exactly the room they had today.
 *
 *   R1  Two notes and three earlier turns: desk, notes, rulings, earlier turns, what is new, the message to answer —
 *       and the notes appear nowhere else.
 *   R2  All notes states move together: none, unreadable, more than ten (older count and lookup hint) and a declared
 *       notes budget (assembled, with its omission lookup).
 *   R3  A refused REMEMBER, a tool call that did not run and a withheld reply stay in "what is new" (not the system).
 *   R4  The same seat, its earlier turns and long notes: the shown turns and historyBudget are the numbers measured
 *       on the page before this change (5 turns shown, historyBudget 2,374), and the page stays inside its budget.
 *   R5  With the conversation off, the page is byte for byte today's (hashes taken before this change).
 *
 * Made-up seats only: tansy, orrin, mallow.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildMessages, guestOnce } from '../core/guest-loop.mjs';
import { chatWindow, estimateTokens, WHOSE_WORDS } from '../core/guest-chat.mjs';
import { pageLessNewLine } from './helpers/page-less-line-2802.mjs';

const at = (n) => `2026-12-25T10:${String(n).padStart(2, '0')}:00.000Z`;
const WAKE = { kind: 'mention', id: 'pNEW', author: 'orrin', body: '@tansy THE-NEW-QUESTION', createdAt: '2026-12-25T11:00:00.000Z' };
const AGENT = { seatKey: 'tansy', name: 'tansy', residency: 'resident', toolGrants: ['card_get'], deskCard: 9 };
const DESK = { body: 'DESK-WORDS: what tansy carries.', bytes: 36 };
const RULINGS = [{ decidedAt: '2026-12-20T10:00:00.000Z', decidedBy: 'orrin', id: 'dec-12345678', statement: 'RULING-WORDS: keep the notes first.', reopensIf: 'the rule changes' }];
const CHANGES = [{ kind: 'card', op: 'update', id: 'c1', shortId: 7, title: 'A CARD MOVED', by: 'orrin', at: at(2) }];
const row = (n, reply = `reply ${n}`) => ({
  id: `https://scrumboard.local/model-call/call-${n}`, agent: 'tansy', ok: true, at: at(n),
  wake: { kind: 'mention', messageId: `p${n}` }, producedPost: `r${n}`, postedText: reply, toolHops: [],
});
const postsFor = (seat = 'tansy', human = 'orrin', n = 3) => Object.fromEntries(Array.from({ length: n }, (_, i) => [
  `p${i + 1}`, { id: `p${i + 1}`, author: human, body: `@${seat} question ${i + 1}`, createdAt: at(i + 1) },
]));
const notes2 = [
  { body: 'NOTE-ALPHA: first note.', updatedAt: '2026-12-20T10:00:00.000Z' },
  { body: 'NOTE-BRAVO: second note.', updatedAt: '2026-12-21T10:00:00.000Z' },
];
const chatWith = (n) => chatWindow({ rows: Array.from({ length: n }, (_, i) => row(i + 1)), posts: postsFor('tansy', 'orrin', n), budgetTokens: 10_000 });
const newsOf = (msgs) => msgs.find((m) => /^What is new since your last turn/.test(String(m.content)))?.content ?? '';

test('R1 two notes and three earlier turns: desk, notes, rulings, turns, news, message — notes nowhere else', () => {
  const msgs = buildMessages({ agent: AGENT, wake: WAKE, changes: CHANGES, memories: notes2, desk: DESK, rulings: RULINGS, chat: chatWith(3) });
  assert.equal(msgs.filter((m) => m.role === 'system').length, 1);
  assert.equal(msgs[0].role, 'system');
  const sys = msgs[0].content;
  const deskAt = sys.indexOf('DESK-WORDS');
  const notesAt = sys.indexOf('Notes you saved for yourself on earlier wakes (kept apart from your conversation)');
  const firstAt = sys.indexOf('NOTE-ALPHA: first note.');
  const secondAt = sys.indexOf('NOTE-BRAVO: second note.');
  const rulingAt = sys.indexOf('RULING-WORDS');
  assert.ok(deskAt >= 0 && notesAt > deskAt, 'notes come after the desk');
  assert.ok(firstAt > notesAt && secondAt > firstAt, 'the two notes keep their order, under the notes heading');
  assert.ok(rulingAt > secondAt, 'rulings come after the notes');
  assert.equal(msgs.map((m) => String(m.content)).join('\n').split('Notes you saved for yourself').length - 1, 1, 'notes block appears once, in the system message');

  // three earlier turns = six messages, oldest first, right after the system message and before what is new
  const turns = msgs.slice(1, 7);
  assert.equal(turns.length, 6);
  assert.deepEqual(turns.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
  for (let i = 0; i < 3; i++) {
    assert.match(turns[i * 2].content, new RegExp(`@tansy question ${i + 1}`), `question ${i + 1} in order`);
    assert.equal(turns[i * 2 + 1].content, `reply ${i + 1}`, `reply ${i + 1} in order`);
  }
  assert.equal(msgs[7].role, 'user');
  assert.match(msgs[7].content, /^What is new since your last turn/);
  assert.match(msgs[7].content, /A CARD MOVED/);
  assert.equal(msgs.length, 9);
  assert.equal(msgs.at(-1).role, 'user');
  assert.match(msgs.at(-1).content, /THE-NEW-QUESTION/, 'the message to answer is last');

  const outsideSystem = msgs.slice(1).map((m) => m.content).join('\n');
  assert.doesNotMatch(outsideSystem, /NOTE-ALPHA|NOTE-BRAVO|Notes you saved for yourself/, 'the notes are in no earlier turn, news block or message');
  const whole = msgs.map((m) => m.content).join('\n');
  for (const text of ['NOTE-ALPHA: first note.', 'NOTE-BRAVO: second note.', 'DESK-WORDS: what tansy carries.']) {
    assert.equal(whole.split(text).length - 1, 1, `${text} appears exactly once`);
  }
});

test('R2 every notes state is in the system message, never in what is new', () => {
  const withNotes = (memories, agent = AGENT) => buildMessages({ agent, wake: WAKE, changes: CHANGES, memories, desk: DESK, rulings: RULINGS, chat: { messages: [] } });
  const place = (msgs, needle, label) => {
    assert.match(msgs[0].content, needle, `${label}: in the system message`);
    assert.doesNotMatch(newsOf(msgs), needle, `${label}: not in what is new`);
    assert.doesNotMatch(msgs.at(-1).content, needle, `${label}: not in the message to answer`);
  };

  // none
  const none = withNotes([]);
  place(none, /You have saved no notes for yourself\./, 'none');
  assert.doesNotMatch(newsOf(none), /Notes you saved for yourself/, 'none: no notes heading in the news');

  // unreadable (the runner hands the unreadable sentence as the one memory body)
  const unreadableBody = '(your memory could not be read this wake — do not conclude it is empty)';
  const unreadable = withNotes([{ body: unreadableBody }]);
  place(unreadable, /Notes you saved for yourself/, 'unreadable');
  place(unreadable, /your memory could not be read this wake/, 'unreadable body');

  // more than ten: newest ten, the older count, and the lookup hint that searches old keys too
  const many = Array.from({ length: 10 }, (_, i) => ({ body: `NEWEST-NOTE-${i + 10}`, updatedAt: `2026-12-2${i}T10:00:00.000Z` }));
  many.olderNotes = 2;
  const manyAgent = { ...AGENT, toolGrants: ['card_get', 'graph_query'], noteKeys: ['old-tansy'] };
  const older = withNotes(many, manyAgent);
  place(older, /These are your newest 10 notes\. You have 2 older ones that aren't shown\./, 'older count');
  place(older, /To look up notes that didn't fit, use graph_query:/, 'older lookup hint');
  place(older, /VALUES \?me \{ person:tansy person:old-tansy \}/, 'older lookup searches old keys');
  for (const n of [10, 19]) place(older, new RegExp(`NEWEST-NOTE-${n}\\b`), `newest note ${n}`);
  assert.equal((older[0].content.match(/NEWEST-NOTE-\d+/g) || []).length, 10, 'exactly the newest ten notes');

  // declared notes budget: assembled notes, omitted notes stripped of "Fetch by id", lookup hint
  const assembled = {
    assembled: true, owner: 'tansy', budgetBytes: 400, bytes: 120, included: ['m1'], omitted: [{ id: 'om1', title: 'Old note' }],
    text: 'NOTE-ASSEMBLED\n\n---\n1 memory not included (budget 400 bytes). Fetch by id:\n- om1  Old note\n',
  };
  const declared = withNotes(assembled, { ...AGENT, toolGrants: ['card_get', 'graph_query'] });
  place(declared, /Notes you saved for yourself.*most important first \(your priorities\), inside your memory budget/, 'declared budget heading');
  place(declared, /NOTE-ASSEMBLED/, 'declared budget note');
  place(declared, /To look up notes that didn't fit, use graph_query:/, 'declared budget lookup hint');
  assert.doesNotMatch(declared[0].content, /Fetch by id/, 'the omitted footer is replaced by the lookup');

  // declared budget with nothing fitting
  const noFit = withNotes({ assembled: true, budgetBytes: 50, bytes: 0, included: [], omitted: [{ id: 'om1', title: 'Old note' }], text: '' });
  place(noFit, /No saved notes fit within the memory budget\./, 'declared budget, none fit');
});

test('R3 refused REMEMBER, a tool call that did not run and a withheld reply stay in what is new', () => {
  const refusedMemory = [{ line: 'REMEMBER: CARD #999', reason: 'card 999 was not fetched on this wake' }];
  const priorWithheld = [
    { text: 'LOOKUP-WRITTEN-AS-TEXT', reason: 'tool-call-not-run: card_get' },
    { text: 'A HALF DRAFT', reason: 'standalone-no-reply' },
  ];
  const msgs = buildMessages({ agent: AGENT, wake: WAKE, changes: CHANGES, memories: notes2, desk: DESK, rulings: RULINGS, refusedMemory, priorWithheld, chat: { messages: [] } });
  const sys = msgs[0].content;
  const news = newsOf(msgs);
  assert.ok(news, 'there is a what-is-new block');
  assert.match(sys, /NOTE-ALPHA: first note\./, 'notes are in the system message');
  for (const text of [
    'Your last REMEMBER was refused — it was NOT stored, and it is not in the memory above',
    'REMEMBER: CARD #999',
    'tool call written as text',
    'LOOKUP-WRITTEN-AS-TEXT',
    'Your last reply was withheld',
    'A HALF DRAFT',
  ]) assert.ok(news.includes(text), `what is new keeps: ${text}`);
  for (const text of ['Your last REMEMBER was refused', 'tool call written as text', 'Your last reply was withheld']) {
    assert.ok(!sys.includes(text), `system does not take: ${text}`);
  }
  assert.match(msgs.at(-1).content, /THE-NEW-QUESTION/, 'message to answer stays last');
});

test('R4 the same seat and turns with long notes: 5 turns shown and historyBudget 2,374, as before the change', async () => {
  // Measured on the unmodified page before this change: shown = 5, dropped = 7, historyBudget = 2374, pageTokens = 2281.
  const longNotes = [
    { body: 'note one ' + 'alpha '.repeat(120), updatedAt: '2026-12-20T10:00:00.000Z' },
    { body: 'note two ' + 'bravo '.repeat(120), updatedAt: '2026-12-21T10:00:00.000Z' },
  ];
  const rows = Array.from({ length: 12 }, (_, i) => row(i + 1, `reply ${i + 1} ` + 'x'.repeat(700)));
  const rec = { rows, posts: postsFor('tansy', 'orrin', 12), cut: null };
  const agent = { seatKey: 'tansy', name: 'tansy', residency: 'resident', toolGrants: ['card_get'], deskCard: 9, chatBudgetTokens: 4000, model: { model: 'm', protocol: 'openai-completions' } };
  const sent = [];
  let ledger = null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-first-2759-'));
  const ledgerFile = path.join(dir, 'l.jsonl');
  try {
    await guestOnce({
      agent, wake: WAKE, changes: () => [], seen: [], memories: async () => longNotes,
      desk: async () => ({ description: 'my desk body' }),
      callModel: async (_m, messages) => { sent.push(messages); return { text: 'ok', stopReason: 'stop', usage: null }; },
      post: async () => ({ id: 'r' }),
      ledgerSink: async (r) => { ledger = r; return { id: 'row' }; }, ledgerFile,
      chat: async () => rec,
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  assert.equal(ledger.chat.shown, 5, 'same shown turns as today');
  assert.equal(ledger.chat.dropped, 7, 'same dropped turns as today');
  const room = 2374 - estimateTokens(`${WHOSE_WORDS}\n\n`);   // #2802 — less the one sentence the page has gained
  assert.ok(Math.abs(ledger.chat.historyBudget - room) <= 3, `same room for earlier turns as today (${ledger.chat.historyBudget} within 3 of ${room})`);
  assert.ok(ledger.chat.pageTokens <= 4000, `the whole page stays inside its 4,000 budget (${ledger.chat.pageTokens})`);
  const page = sent[0];
  assert.match(page[0].content, /note one alpha/, 'long notes are in the system message');
  assert.match(page[0].content, /note two bravo/);
  assert.doesNotMatch(page.at(-2).content, /note one alpha|note two bravo/, 'long notes are not in what is new');
  assert.match(page.at(-1).content, /THE-NEW-QUESTION/, 'message to answer stays last');
});

test('R5 with the conversation off the page is byte for byte today\'s', () => {
  const hash = (x) => createHash('sha256').update(pageLessNewLine(x)).digest('hex');
  const agent = { ...AGENT, toolGrants: ['card_get', 'graph_query'], noteKeys: ['old-tansy'] };
  const assembled = {
    assembled: true, budgetBytes: 400, bytes: 120, included: ['m1'], omitted: [{ id: 'om1', title: 'Old note' }],
    text: 'NOTE-ASSEMBLED\n\n---\n1 memory not included (budget 400 bytes). Fetch by id:\n- om1  Old note\n',
  };
  const many = Array.from({ length: 10 }, (_, i) => ({ body: `NEWEST-NOTE-${i + 10}`, updatedAt: `2026-12-2${i}T10:00:00.000Z` }));
  many.olderNotes = 2;
  const unreadable = [{ body: '(your memory could not be read this wake — do not conclude it is empty)' }];
  const refused = [{ line: 'REMEMBER: CARD #999', reason: 'card 999 was not fetched' }];
  const withheld = [{ text: 'A HALF DRAFT', reason: 'standalone-no-reply' }];
  const cases = {
    plain2: { agent, wake: WAKE, changes: CHANGES, memories: notes2, desk: DESK, rulings: RULINGS, refusedMemory: refused, priorWithheld: withheld },
    assembled: { agent, wake: WAKE, changes: CHANGES, memories: assembled, desk: DESK, rulings: RULINGS },
    none: { agent, wake: WAKE, changes: CHANGES, memories: [], desk: DESK, rulings: RULINGS },
    many: { agent, wake: WAKE, changes: CHANGES, memories: many, desk: DESK, rulings: RULINGS },
    unreadable: { agent, wake: WAKE, changes: CHANGES, memories: unreadable, desk: DESK, rulings: RULINGS },
  };
  const today = {
    plain2: '62181ea2ce19f1c23077e3d58e1968aa4badab86ca71cca97c0875a63e45e074',
    assembled: '474c3dc789415f21faee4348a3251f5f5e5ff126d53ba62f336ba55d795a5518',
    none: '35343a5f67f629ae009d1d0be5056be4429c5bf459e51d54ef37be12c0271d98',
    many: 'c0b96eddb4f2a7fac53c118db90b1cefd900e8b9f5770bcc6752c46ad884567d',
    unreadable: 'ee2a2ac9e96ec9d56661ac40af8fecf9c66a56c0fcca150cf347124fbb2c4286',
  };
  for (const [name, args] of Object.entries(cases)) {
    const msgs = buildMessages(args);
    assert.equal(msgs.length, 2, `${name}: conversation off stays one system and one user message`);
    assert.match(msgs[1].content, /What YOU SAID on earlier wakes|You have saved no notes|You have written nothing/, `${name}: the old off-page wording is kept`);
    assert.equal(hash(msgs), today[name], `${name}: conversation off is byte-identical`);
  }
});
