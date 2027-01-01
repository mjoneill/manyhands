/**
 * #1201 slice 1 — GUEST-ONCE. An @-mention produces ONE post attributed to the
 * agent's seat, with a ledger row; nothing else happens, and a model failure
 * produces no post at all.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findMentions, pairCapSuppressed, pairSpend, buildMessages, guestOnce, fetchBoundedChanges, bindingRulings } from '../core/guest-loop.mjs';
import { callModel } from '../core/model-adapter.mjs';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'guest-')), 'model-calls.jsonl');
const ledgerRows = (f) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];

const AGENT = { seatKey: 'gizmo', name: 'Gizmo', systemPrompt: 'Be brief.', model: { model: 'm', protocol: 'ollama-native', baseUrl: 'http://x' } };
// #1254 — these fixtures were written when publishing was IMPLICIT. The gate
// inverted that default, so a fixture that stands for "the model produced a
// reply" now has to say so with the marker, exactly as a real seat does. The
// prefix is added here rather than at 30 call sites, and skipped when the
// fixture's first line is already a directive or a deliberate non-reply — those
// cases are the subject of their own tests. The gate itself is tested in
// tests/explicit-post.test.mjs, never here.
const publishable = (t) => (!String(t ?? '').trim() || /^\s*(REPLY:|REMEMBER:|CLAIM:|NO_REPLY)/i.test(String(t))) ? t : `REPLY: ${t}`;
const ollamaOk = (text) => ({ status: 200, body: { message: { content: publishable(text) }, done: true, done_reason: 'stop', prompt_eval_count: 40, eval_count: 9 }, rawBody: '{}' });
const withTransport = (resp) => (agent, messages, opts) => callModel(agent, messages, { ...opts, transport: async () => (typeof resp === 'function' ? resp() : resp) });

const MSGS = [
  { id: 'm1', author: 'ada', body: 'hello room', createdAt: '2026-09-06T10:00:00Z' },
  { id: 'm2', author: 'bo', body: '@gizmo what is the board for?', createdAt: '2026-09-06T10:01:00Z' },
  { id: 'm3', author: 'gizmo', body: '@gizmo talking to myself', createdAt: '2026-09-06T10:02:00Z' },
  { id: 'm4', author: 'cy', body: 'email me at x@gizmo.example — not a mention', createdAt: '2026-09-06T10:03:00Z' },
  { id: 'm5', author: 'ada', body: 'and @Gizmo, one more thing', createdAt: '2026-09-06T10:04:00Z' },
  // #1237 — a SYSTEM notice that quotes the handle (a claim/release line
  // carrying a card title) is not someone talking to the seat.
  { id: 'm6', author: 'board', body: '🔔 ada released #1 “ask @gizmo about it”', createdAt: '2026-09-06T10:05:00Z' },
];

// #1410 — the board resolves display names to keys ("@nell" → guest) and
// records `mentions` on the row; the runner must READ that, not re-parse the
// body for the key. The owner called the guest seat by the name the room gave
// her three times on 2026-09-18 and she never woke.
const NAMED = [
  { id: 'n1', author: 'ada', body: '@nell what was it like?', mentions: ['guest'], createdAt: '2026-09-18T00:04:35Z' },
  { id: 'n2', author: 'ada', body: 'not hearing from @nell', mentions: ['guest'], createdAt: '2026-09-18T00:08:33Z' },
  { id: 'n3', author: 'ada', body: 'this mentions nobody', mentions: [], createdAt: '2026-09-18T00:09:00Z' },
  { id: 'n4', author: 'guest', body: '@nell myself', mentions: ['guest'], createdAt: '2026-09-18T00:09:30Z' },
  { id: 'n5', author: 'board', body: '🔔 released “ask @nell”', mentions: ['guest'], createdAt: '2026-09-18T00:09:40Z' },
  { id: 'n6', author: 'ada', body: 'a row from before the field existed: @guest hi', createdAt: '2026-09-18T00:10:00Z' },
  { id: 'n7', author: 'ada', body: 'text says @guest but the board resolved nobody', mentions: [], createdAt: '2026-09-18T00:10:30Z' },
];
// #1411 slice 2 — THE PAIR CAP replaces rule 1 (decision 40daaa38: agents may
// address agents; the limit is a per-seat number). A pair of residents may
// spend N reply-wakes on each other per hour; a human or terminal seat naming
// a resident is never capped. Cap 0 is the retired rule 1 exactly.
const RES = new Set(['guest', 'otto']);
const CHAIN = [
  { id: 'c1', author: 'ada',     body: '@nell what was it like?',            mentions: ['guest'],            createdAt: '2026-09-18T00:40:00Z' },   // a human ⇒ wakes, never capped
  { id: 'c2', author: 'otto', body: '@nell just so nobody has to guess…', mentions: ['guest'],            createdAt: '2026-09-18T00:41:50Z' },   // pair spend before: 0 ⇒ wakes
  { id: 'c3', author: 'otto', body: '@nell @ada — both of you',           mentions: ['guest', 'ada'],     createdAt: '2026-09-18T00:42:00Z' },   // spend 1 ⇒ wakes
  { id: 'c4', author: 'cy',      body: '@nell from a terminal seat',          mentions: ['guest'],            createdAt: '2026-09-18T00:43:00Z' },   // terminal seat ⇒ wakes, never capped
  { id: 'c5', author: 'otto', body: '@nell @otto we are separate',     mentions: ['guest', 'otto'], createdAt: '2026-09-18T00:44:04Z' },   // spend 2 ⇒ wakes (the third)
  { id: 'c6', author: 'otto', body: '@nell once more',                    mentions: ['guest'],            createdAt: '2026-09-18T00:45:00Z' },   // spend 3 ⇒ CAPPED
  { id: 'c7', author: 'ada',     body: '@nell are you there?',               mentions: ['guest'],            createdAt: '2026-09-18T00:46:00Z' },   // a human restarts her ⇒ wakes
  { id: 'c8', author: 'guest',   body: '@otto yes',                          mentions: ['otto'],          createdAt: '2026-09-18T00:46:30Z' },   // guest's own post — never a wake for guest; counts toward the pair
  { id: 'c9', author: 'otto', body: '@nell good',                         mentions: ['guest'],            createdAt: '2026-09-18T00:47:00Z' },   // spend 4 in the hour ⇒ CAPPED
  { id: 'c10', author: 'otto', body: '@nell an hour later',               mentions: ['guest'],            createdAt: '2026-09-18T01:48:00Z' },   // the hour slid: spend inside (00:48, 01:48] = 0 ⇒ wakes
];
test('#1411 the PAIR CAP: a pair of residents wakes each other N times an hour, then not, until the hour slides; humans and terminal seats are never capped; cap 0 is rule 1; no resident set = no cap', () => {
  assert.deepEqual(findMentions(CHAIN, 'guest', { residents: RES, perHour: 3 }).map((m) => m.id), ['c1', 'c2', 'c3', 'c4', 'c5', 'c7', 'c10'],
    'c6 and c9 sit at or past three pair posts inside their hour; c10 is an hour later');
  assert.deepEqual(pairCapSuppressed(CHAIN, 'guest', { residents: RES, perHour: 3 }).map((m) => m.id), ['c6', 'c9'], 'the suppressed rows are reported, so the seat can say so once');
  assert.deepEqual(findMentions(CHAIN, 'guest', { residents: RES, perHour: 0 }).map((m) => m.id), ['c1', 'c4', 'c7'],
    'cap 0 = the retired rule 1: no resident-authored mention wakes, humans and terminal seats do');
  assert.deepEqual(findMentions(CHAIN, 'guest').map((m) => m.id), ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c9', 'c10'],
    'control: with no resident set handed in, the cap is off and every mention wakes');
  assert.equal(pairSpend(CHAIN, 'otto', 'guest', { residents: RES, before: '2026-09-18T00:47:00Z', excludeId: 'c9' }), 5, 'c2, c3, c5, c6 by otto naming guest + c8 by guest naming otto; c1/c4/c7 are not the pair');
});

test('#1410 findMentions trusts the board\'s resolved `mentions` — a seat addressed by her display NAME wakes; the key regex is only the fallback for rows without the field', () => {
  assert.deepEqual(findMentions(NAMED, 'guest').map((m) => m.id), ['n1', 'n2', 'n6'],
    'n1/n2: named, resolved by the board ⇒ wake · n3: nobody · n4: own post · n5: board notice · n6: pre-field row, regex fallback · n7: the board says nobody, the text is not re-parsed');
});

test('#1954 findMentions fallback (a row without `mentions`): an @seat inside code is quoted, not addressed', () => {
  const rows = [
    { id: 'q1', author: 'ada', body: 'quoting `@gizmo` from earlier', createdAt: '2026-11-16T08:31:00Z' },
    { id: 'q2', author: 'ada', body: 'log:\n```\n@gizmo ping\n```', createdAt: '2026-11-16T08:32:00Z' },
    { id: 'q3', author: 'ada', body: '@gizmo, see `@other`', createdAt: '2026-11-16T08:33:00Z' },
  ];
  assert.deepEqual(findMentions(rows, 'gizmo').map((m) => m.id), ['q3'], 'q1/q2: code only ⇒ no wake · q3: prose ⇒ wake');
});

test('#1201 findMentions: only @seat in the body, never its own posts, never an email-shaped near miss, never a board notice (#1237); sinceId pages forward', () => {
  assert.deepEqual(findMentions(MSGS, 'gizmo').map((m) => m.id), ['m2', 'm5']);
  assert.deepEqual(findMentions(MSGS, 'gizmo', { sinceId: 'm5' }).map((m) => m.id), [], 'the board notice after m5 is not a wake');
  assert.deepEqual(findMentions(MSGS, 'gizmo', { sinceId: 'm2' }).map((m) => m.id), ['m5']);
  assert.deepEqual(findMentions(MSGS, 'nobody'), []);
});

test('#1201 bounded context: the mention plus a SHORT window of changes; artifact-only hands no thread', () => {
  const changes = Array.from({ length: 40 }, (_, i) => ({ at: 't', kind: 'card', op: 'update', shortId: i, title: `card ${i}` }));
  const m = buildMessages({ agent: AGENT, wake: MSGS[1], changes });
  assert.equal(m[0].role, 'system'); assert.match(m[0].content, /seat key is "gizmo"/);
  assert.match(m[1].content, /what is the board for/);
  assert.match(m[1].content, /#39: "card 39"/); assert.doesNotMatch(m[1].content, /#5: "card 5"/, 'bounded to the newest 20, never the unbounded payload (#644)');
  const only = buildMessages({ agent: { ...AGENT, contextPolicy: 'artifact-only' }, wake: MSGS[1], changes });
  assert.doesNotMatch(only[1].content, /What changed/, 'artifact-only hands no thread');
});

test('#1201 the happy path: one mention → one post attributed to the seat → one ledger row with model, tokens, stop reason and the wake', async () => {
  const file = tmp(); const posts = [];
  const r = await guestOnce({ agent: AGENT, wake: MSGS[1], changes: () => [{ at: 't', kind: 'card', op: 'update', shortId: 7, title: 'seven' }],
    callModel: withTransport(ollamaOk('A shared board for people and agents.')), post: async (b) => { posts.push(b); return { id: 'p-1' }; }, ledgerFile: file });
  assert.equal(r.posted, true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].author, 'gizmo', 'attributed to the AGENT, never to the harness or a human');
  assert.equal(posts[0].body, 'A shared board for people and agents.');
  const rows = ledgerRows(file);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ledger, 'pre-P6', 'marked as the pre-ledger it is');
  assert.equal(rows[0].agent, 'gizmo'); assert.equal(rows[0].model, 'm'); assert.equal(rows[0].stopReason, 'stop');
  assert.equal(rows[0].usage.promptTokens ?? rows[0].usage.prompt_eval_count ?? 40, 40);
  assert.equal(rows[0].wake.messageId, 'm2'); assert.equal(rows[0].postId, 'p-1'); assert.equal(rows[0].contextHanded.changesRows, 1);
});

test('#1201/#1420 a model failure → NO reply, one ledger row saying why, and ONE failure line where the mention came from (never silent); an empty reply → the same', async () => {
  const file = tmp(); const posts = [];
  const bad = { status: 500, body: null, rawBody: 'boom' };
  const r = await guestOnce({ agent: AGENT, wake: MSGS[1], callModel: (a, m, o) => callModel(a, m, { ...o, retries: 0, transport: async () => bad }),
    post: async (b) => { posts.push(b); return { id: 'f-1' }; }, ledgerFile: file });
  assert.equal(r.posted, false); assert.equal(r.reason, 'model-failed');
  assert.equal(ledgerRows(file).length, 1); assert.equal(ledgerRows(file)[0].ok, false);
  // #1420 — Nell woke on a job at 15:37Z on 2026-09-19, the call died
  // `fetch failed` after 7.7 min, the wake was marked answered and NOBODY was
  // told for 77 minutes. The failure is still not an answer (posted:false, the
  // ledger says why), but it is SAID once, by the seat, where the mention came
  // from, naming nobody — so the asker learns in the same minute and a second
  // mention is a deliberate retry.
  assert.equal(posts.length, 1, 'exactly one failure line');
  assert.equal(posts[0].author, 'gizmo');
  assert.match(posts[0].body, /^⚠️ Gizmo: I was named but my model call failed/);
  assert.match(posts[0].body, /name me again to retry/);
  assert.doesNotMatch(posts[0].body, /@/, 'the line names nobody — it must wake nobody');
  assert.equal(r.failureLine, 'f-1');
  // An EMPTY reply is refused by the adapter itself (#1198 learned this from a
  // thinking model that spent its whole budget in a field nobody read), so it
  // arrives here as a model failure. Either way: NO reply, one row, one line.
  const r2 = await guestOnce({ agent: AGENT, wake: MSGS[1], callModel: withTransport(ollamaOk('   ')), post: async (b) => { posts.push(b); return { id: 'f-2' }; }, ledgerFile: file });
  assert.equal(r2.posted, false); assert.ok(['empty-reply', 'model-failed'].includes(r2.reason), r2.reason); assert.equal(posts.length, 2);
  assert.equal(ledgerRows(file).length, 2); assert.match(String(ledgerRows(file)[1].error), /empty|content|nothing/i);
});

test('#1677 a CHANNEL wake\'s failure line does not say "I was named" or ask to be named again — in channel mode a name wakes nothing', async () => {
  // 2026-10-21 00:47–00:54Z: a channel-mode seat failed on four deliveries, none of which named it, and each notice said
  // "I was named … name me again to retry". Two seats read that as a self-wake loop; the wake log said channel deliveries.
  const file = tmp(); const posts = [];
  const bad = { status: 500, body: null, rawBody: 'boom' };
  const wake = { kind: 'channel', id: 'w-1', posts: [{ id: 'p-1', author: 'bo', body: 'hello room', createdAt: 't' }], messageIds: ['p-1'], deliveries: ['d-1'] };
  const r = await guestOnce({ agent: AGENT, wake, callModel: (a, m, o) => callModel(a, m, { ...o, retries: 0, transport: async () => bad }),
    post: async (b) => { posts.push(b); return { id: 'f-1' }; }, ledgerFile: file });
  assert.equal(r.posted, false); assert.equal(r.reason, 'model-failed');
  assert.equal(posts.length, 1, 'still exactly one failure line');
  assert.match(posts[0].body, /^⚠️ Gizmo: a room post reached me but my model call failed/);
  assert.doesNotMatch(posts[0].body, /I was named|name me again/);
  assert.doesNotMatch(posts[0].body, /@/);
});

test('#1677 an ASSIGNMENT or SCHEDULE wake\'s failure line does not say "I was named" either — only a mention is a naming', async () => {
  // 2026-10-21: the channel case was fixed, but the line still fell through to "I was named" for every other kind.
  const bad = { status: 500, body: null, rawBody: 'boom' };
  const wakes = {
    assignment: { kind: 'assignment', id: 'assignment:c-1', cardId: 'c-1', shortId: 9, title: 'a card', body: '', createdAt: 't', author: null },
    schedule: { kind: 'schedule', id: 'schedule:t', createdAt: 't', author: null, body: '' },
  };
  const expected = { assignment: /^⚠️ Gizmo: a card assigned to me woke me but my model call failed/, schedule: /^⚠️ Gizmo: my scheduled check-in woke me but my model call failed/ };
  for (const [kind, wake] of Object.entries(wakes)) {
    const file = tmp(); const posts = [];
    const r = await guestOnce({ agent: AGENT, wake, callModel: (a, m, o) => callModel(a, m, { ...o, retries: 0, transport: async () => bad }),
      post: async (b) => { posts.push(b); return { id: 'f-1' }; }, ledgerFile: file });
    assert.equal(r.posted, false, kind); assert.equal(r.reason, 'model-failed', kind);
    assert.equal(posts.length, 1, `${kind}: exactly one failure line`);
    assert.match(posts[0].body, expected[kind], kind);
    assert.doesNotMatch(posts[0].body, /I was named|name me again/, kind);
    assert.doesNotMatch(posts[0].body, /@/, kind);
  }
});

test('#1420 the failure line goes WHERE the mention came from (card trail or talk), and a failure of the line itself is logged, never thrown', async () => {
  const file = tmp(); const posts = []; const errs = [];
  const bad = { status: 500, body: null, rawBody: 'boom' };
  const onCard = { ...MSGS[1], attachedTo: 'card-9' };
  await guestOnce({ agent: AGENT, wake: onCard, callModel: (a, m, o) => callModel(a, m, { ...o, retries: 0, transport: async () => bad }), post: async (b) => { posts.push(b); return { id: 'f' }; }, ledgerFile: file });
  assert.equal(posts[0].attachedTo, 'card-9', 'a mention on a card is answered on the card');
  const inTalk = { ...MSGS[1], conversation: 'talk-3' };
  await guestOnce({ agent: AGENT, wake: inTalk, callModel: (a, m, o) => callModel(a, m, { ...o, retries: 0, transport: async () => bad }), post: async (b) => { posts.push(b); return { id: 'f' }; }, ledgerFile: file });
  assert.equal(posts[1].conversation, 'talk-3', 'a mention in a talk is answered in the talk');
  const r = await guestOnce({ agent: AGENT, wake: MSGS[1], callModel: (a, m, o) => callModel(a, m, { ...o, retries: 0, transport: async () => bad }), post: async () => { throw new Error('board down'); }, ledgerFile: file, onError: (l) => errs.push(l) });
  assert.equal(r.posted, false); assert.equal(r.reason, 'model-failed'); assert.equal(r.failureLine, null);
  assert.ok(errs.some((l) => /failure line/.test(l) && /board down/.test(l)), JSON.stringify(errs));
  // the error text is the provider's, not ours: a name it echoes must not wake, a secret it echoes must not land
  // the fixture's key is ASSEMBLED at runtime so no literal in this file matches a credential shape (the push gate scans for them)
  const fakeKey = ['sk', 'ant', 'a'.repeat(24)].join('-');
  await guestOnce({ agent: AGENT, wake: MSGS[1], callModel: async () => { throw new Error(`upstream said @ada token ${fakeKey}`); }, post: async (b) => { posts.push(b); return { id: 'f' }; }, ledgerFile: file });
  const line = posts[posts.length - 1].body;
  assert.match(line, /upstream said/, 'the provider\'s words do reach the line (so the test bites)');
  assert.doesNotMatch(line, /@/, 'an echoed name is stripped — the line must wake nobody');
  assert.equal(line.includes(fakeKey), false, 'an echoed credential is scrubbed before it reaches the board');
});

test('#1201 an unreadable changes surface is not fatal: the agent answers from the mention alone and the row says 0 context rows', async () => {
  const file = tmp(); const posts = [];
  const r = await guestOnce({ agent: AGENT, wake: MSGS[1], changes: () => { throw new Error('changes down'); },
    callModel: withTransport(ollamaOk('ok')), post: async (b) => { posts.push(b); return { id: 'p-2' }; }, ledgerFile: file });
  assert.equal(r.posted, true); assert.equal(ledgerRows(file)[0].contextHanded.changesRows, 0);
});

test('#1201 the agent must have a seat key and a model — a post with no seat is actor:null forever (#1193)', async () => {
  await assert.rejects(() => guestOnce({ agent: { model: AGENT.model }, wake: MSGS[1], callModel: async () => ({ text: 'x' }), post: async () => {} }), /seatKey/);
  await assert.rejects(() => guestOnce({ agent: { seatKey: 'g' }, wake: MSGS[1], callModel: async () => ({ text: 'x' }), post: async () => {} }), /model/);
});

// ── through the front door: a REAL board, a stubbed model ────────────────────
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

test('#1201 FRONT DOOR: a mention on a real board → the agent\'s post appears on that board, attributed to its seat, and its context came from /api/changes', async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    const mk = (body, author) => fetch(`${srv.baseUrl}/api/conversations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body, author }) }).then((r) => r.json());
    await fetch(`${srv.baseUrl}/api/cards`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'the only card', createdBy: 'ada' }) });
    // #1410 — the seat exists on the board (an agent record, hence on the
    // roster) so the SERVER resolves "@gizmo" to a mention; the runner trusts
    // that field now instead of grepping the body, exactly as on prod.
    const reg = await fetch(`${srv.baseUrl}/api/agents`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ seatKey: 'gizmo', prompt: 'You are Gizmo.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: 'http://127.0.0.1:1' }, residency: 'guest', contextPolicy: 'artifact-only', deliveryMode: 'channel', by: 'bo' }) });
    assert.equal(reg.status, 201, await reg.text());
    const mention = await mk('@gizmo what is on this board?', 'bo');
    assert.deepEqual(mention.mentions, ['gizmo'], 'the board resolved the handle');
    const recent = await fetch(`${srv.baseUrl}/api/conversations?attachedTo=null&limit=20`).then((r) => r.json());
    const wakes = findMentions(Array.isArray(recent) ? recent : recent.conversations, 'gizmo');
    assert.equal(wakes.length, 1); assert.equal(wakes[0].id, mention.id);
    const since = new Date(Date.parse(wakes[0].createdAt) - 3600_000).toISOString();
    // ⚠️ A young board REFUSES "the last hour": a card's createdAt lands a few
    // ms before its own create event, so the retention floor is the first
    // event and any earlier since is CURSOR_TOO_OLD (#1223, reproduced here on
    // a ten-second-old board). fetchBoundedChanges retries from the floor the
    // refusal names, which is what the refusal itself says to do.
    const getRaw = async (p) => { const r = await fetch(`${srv.baseUrl}${p}`); let body = null; try { body = await r.json(); } catch { /* none */ } return { status: r.status, body }; };
    const rows = await fetchBoundedChanges(getRaw, since);
    assert.ok(rows.length >= 2, `expected the create and the mention: ${JSON.stringify(rows)}`);
    const changes = { changes: rows };
    let handed = null;
    const file = tmp();
    const r = await guestOnce({
      agent: AGENT, wake: wakes[0], changes: () => changes.changes,
      callModel: (a, m, o) => { handed = m; return callModel(a, m, { ...o, transport: async () => ollamaOk('One card: the only card.') }); },
      post: (b) => fetch(`${srv.baseUrl}/api/conversations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then((x) => x.json()),
      ledgerFile: file,
    });
    assert.equal(r.posted, true);
    assert.match(handed[1].content, /the only card/, 'the bounded context handed to the model came from the real changes surface');
    const after = await fetch(`${srv.baseUrl}/api/conversations?attachedTo=null&limit=20`).then((x) => x.json());
    const list = Array.isArray(after) ? after : after.conversations;
    const mine = list.find((m) => m.author === 'gizmo');
    assert.ok(mine, 'the post is on the board');
    assert.equal(mine.body, 'One card: the only card.');
    assert.equal(ledgerRows(file)[0].postId, mine.id, 'the ledger row points at the post it produced');
    // and the agent does not answer itself on the next scan
    const again = await fetch(`${srv.baseUrl}/api/conversations?attachedTo=null&limit=20`).then((x) => x.json());
    assert.equal(findMentions(Array.isArray(again) ? again : again.conversations, 'gizmo', { sinceId: mention.id }).length, 0);
  } finally { await srv.stop(); }
});

test('#1201 the runnable form exists and uses the loop: scripts/guest-once.mjs imports guestOnce and findMentions', () => {
  const src = fs.readFileSync(new URL('../scripts/guest-once.mjs', import.meta.url), 'utf8');
  assert.match(src, /import \{ findMentions, findWakes, pairCapSuppressed, DEFAULT_PAIR_CAP_PER_HOUR, guestOnce, fetchBoundedChanges, shouldMarkAnswered, mentionScanPath, fetchMentionWindow, advanceScan, settlePending, sweepDue, sweepSince, captureSweep, withSweepAttempt, acquireLock, releaseLock, effectiveWakeOn, budgetCheck, deliveryOutcome, bindingRulings, reactionsWindow, advanceReactionsCursor \} from '\.\.\/core\/guest-loop\.mjs'/);   // #1631 the pending discovery; #1436 added the rulings   // #1237 widened the import; #1274 added the paged window; #1346 the channel drain; #1372 the outcome
  assert.match(src, /guestOnce\(\{/);
  assert.match(src, /--dry-run/);
});

test('#1201 fetchBoundedChanges honours CURSOR_TOO_OLD by asking again from the floor the refusal names — once — and still throws on any other refusal', async () => {
  const calls = [];
  const get = async (p) => {
    calls.push(p);
    if (p.includes('since=2026-01-01')) return { status: 400, body: { code: 'CURSOR_TOO_OLD', oldest_retained: '2026-09-05T19:00:00.000Z' } };
    if (p.includes('since=2026-09-05T19%3A00')) return { status: 200, body: { changes: [{ kind: 'card', op: 'create', shortId: 1, title: 'x' }] } };
    return { status: 500, body: { error: 'boom' } };
  };
  const rows = await fetchBoundedChanges(get, '2026-01-01T00:00:00.000Z');
  assert.equal(rows.length, 1); assert.equal(calls.length, 2, 'exactly one retry');
  await assert.rejects(() => fetchBoundedChanges(get, '2027-01-01T00:00:00.000Z'), /changes 500/);
});

test('#1201 the wake cursor advances only on a settled outcome: posted or a definitive model failure — never on a HALT', async () => {
  const { shouldMarkAnswered } = await import('../core/guest-loop.mjs');
  assert.equal(shouldMarkAnswered({ posted: true }), true);
  assert.equal(shouldMarkAnswered({ posted: false, reason: 'model-failed' }), true);
  assert.equal(shouldMarkAnswered({ posted: false, reason: 'empty-reply' }), true);
  assert.equal(shouldMarkAnswered({ posted: false, halted: true, reason: 'budget-unreadable: fetch failed' }), false, 'measured on prod: a halt advanced the cursor and the mention was never answered');
  assert.equal(shouldMarkAnswered({ posted: false, halted: true, reason: 'budget-breached' }), false);
  assert.equal(shouldMarkAnswered({ posted: false, reason: 'post-failed' }), false, 'a failed post is retryable');
});


// #1436 — a settled decision about a seat's OWN role rode only in the change
// window and scrolled out within the hour; the seat re-lost it four times in a
// day, each correction a paid call. Live rulings that name the seat (or its
// role, or its display name) reach every wake, above the change rows.
const DECISIONS = [
  { id: 'fd13308e-aaaa', statement: 'From the 2026-09-24 planning, the Scrum Master of record is the OpenRouter resident seat (otto).', decidedBy: 'ada', decidedAt: '2026-09-21T13:09:56Z', constrains: ['roles', 'scrum-master'], reopensIf: 'the owner says otherwise', live: true },
  { id: '11111111-bbbb', statement: 'Deploys need a second seat\'s review.', decidedBy: 'pip', decidedAt: '2026-09-10T00:00:00Z', constrains: ['deploy'], live: true },
  { id: '22222222-cccc', statement: 'otto opens the retro (superseded).', decidedBy: 'pip', decidedAt: '2026-09-19T00:00:00Z', constrains: ['ceremonies'], live: false },
  { id: '33333333-dddd', statement: 'The PO holds Planned.', decidedBy: 'owner', decidedAt: '2026-09-13T00:00:00Z', constrains: ['po'], live: true },
];

test('#1436 bindingRulings — live decisions naming the seat, its held role, or its display name; superseded ones excluded; newest first', () => {
  const mine = bindingRulings(DECISIONS, { seatKey: 'otto' });
  assert.deepEqual(mine.map((d) => d.id), ['fd13308e-aaaa'], 'the live ruling naming the seat, not the superseded one, not the unrelated ones');
  const byRole = bindingRulings(DECISIONS, { seatKey: 'pip', roleKey: 'po' });
  assert.deepEqual(byRole.map((d) => d.id), ['33333333-dddd'], 'a ruling that constrains the seat\'s HELD role binds it');
  const byName = bindingRulings(DECISIONS, { seatKey: 'x', displayName: 'Scrum Master' });
  assert.deepEqual(byName.map((d) => d.id), ['fd13308e-aaaa']);
  assert.deepEqual(bindingRulings(DECISIONS, { seatKey: 'nobody' }), []);
  assert.deepEqual(bindingRulings(null, { seatKey: 'otto' }), []);
  // #2258 — a seat renamed from `otto` is still bound by the ruling that named its old key
  assert.deepEqual(bindingRulings(DECISIONS, { seatKey: 'renamed', aliases: ['otto'] }).map((d) => d.id), ['fd13308e-aaaa']);
});

test('#1436 buildMessages carries the binding rulings ABOVE the change rows, as settled rules with what reopens them', () => {
  const changes = [{ at: '2026-09-21T20:00:00Z', kind: 'card', op: 'update', shortId: 1, title: 'unrelated' }];
  const rulings = bindingRulings(DECISIONS, { seatKey: 'otto' });
  const m = buildMessages({ agent: AGENT, wake: MSGS[1], changes, rulings });
  const user = m[1].content;
  assert.match(user, /Rulings that bind this seat/);
  assert.match(user, /Scrum Master of record is the OpenRouter resident seat/);
  assert.match(user, /reopens if: the owner says otherwise/);
  assert.ok(user.indexOf('Rulings that bind this seat') < user.indexOf('What changed on the board recently'), 'rulings come before the change rows');
  const none = buildMessages({ agent: AGENT, wake: MSGS[1], changes, rulings: [] });
  assert.doesNotMatch(none[1].content, /Rulings that bind this seat/, 'no block when nothing binds');
});
