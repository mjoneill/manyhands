/**
 * #2676 done-when 3 — THE LOOKUP: one read-only tool, `missed_list`, that lists what a guest missed while it was away and
 * opens one of those messages in full by its id. Built OFF: no agent holds it until it is granted, and a runner that does not
 * hand it the window it missed gets a tool that refuses ("not wired"), never one that guesses a window.
 *
 *   M1  THE CATALOG: `missed_list` is in it, every argument optional (id, kind, author, before), and nobody gets it by default:
 *       the grants a guest holds today map to the same tools as before; only an explicit grant yields it.
 *   M2  NOT WIRED IS A REFUSAL: an executor built without the missed window refuses, and asks the board nothing.
 *   M3  A PAGE, NEWEST FIRST: one read of the room's posts since the window opened; a post in a talk WITH this seat is listed
 *       (it was sent to the seat), one in a talk between other seats is left out, and so are the seat's own posts; each line is who, when, the id and what it is about; `more` and the next page's `before` say
 *       there is more, from the oldest row read (not the oldest kept, so a dropped row cannot repeat or skip a page).
 *   M4  NARROWED: `kind: "board"` asks for the board's own notices, `kind: "posts"` leaves them out, `author` narrows to one
 *       author; an unknown kind is refused before anything is read.
 *   M5  OPEN ONE: an id opens that post in full. A talk with this seat opens; a talk between other seats is refused and none
 *       of it comes back, and so is a talk whose seat could not be read; an id the board does not know answers `found: false` (a private chat message is not
 *       a room post, so its id is one of these). A post from before the window opens only if the board holds a record of
 *       sending it to this seat (a delivery, which does not age out as the window moves with every read); one never sent
 *       to it is refused with nothing of it. An empty or dot id is refused before any request; the id is one path segment.
 *   M6  IT ONLY READS: no write verb is ever called, across every row above.
 *   S1  ON A REAL BOARD: a room post, a post in a talk with another seat and the seat's own post: the list shows only the
 *       first; opening the talk post is refused; opening an id that is nobody's answers `found: false`.
 *
 *   M7  DECISIONS AND CARD MOVES: from the board's change feed, newest first, a page at a time with the feed's own cursor; posts,
 *       memories and refusals in the feed are not listed.
 *
 *   S2  A PRIVATE CHAT, ON A BOARD WITH THE CHAT UNIT ON: a message in the seat's own chat and one in another seat's chat are
 *       never listed, and opening either by its id answers found:false, with nothing of it. Control: each is readable at
 *       its own chat route, so the id is real. Without a python with pyoxigraph S2 is SKIPPED, and a skip is not a pass.
 *
 *   M8  OPEN BLOCKERS: one graph read of the open blockers that wait on this seat or name it to clear them, on cards not done,
 *       oldest first, with no age cut; each line names the blocker and says how to open the card; the seat key is the
 *       runner's, and one that is not a plain key is refused before any query.
 *
 * NOT COVERED, by name: the "asks nobody has answered" filter, the page naming the lookup (done-when 4).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { BOARD_TOOLS, toolsFor, makeExecutor } from '../core/board-tools.mjs';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';

const names = (ts) => ts.map((t) => t.function.name);
// what the two guests hold on the live board today (read 12-26 16:45Z): the new tool must not reach either by default
const GUEST_A = ['card_get', 'board_search', 'graph_query', 'predicate_list', 'kind_list', 'seat_declare', 'seat_clear', 'memory_update', 'link_decide', 'reactions_recent', 'reaction_add', 'witness_record', 'desk_rewrite'];
const GUEST_B = ['card_get', 'board_search', 'graph_query', 'predicate_list', 'kind_list', 'link_decide', 'reactions_recent', 'reaction_add', 'desk_rewrite'];
const WINDOW = { since: '2026-12-26T07:00:00.000Z' };
const spy = (answer) => {
  const calls = [];
  const mk = (verb, impl) => async (...a) => { calls.push([verb, ...a]); return impl ? impl(...a) : { ok: true }; };
  return { calls, get: mk('get', answer), post: mk('post'), put: mk('put'), del: mk('del'), patch: mk('patch') };
};
const writes = (s) => s.calls.filter((c) => c[0] !== 'get');
const at = (m) => new Date(Date.parse('2026-12-26T16:00:00.000Z') - m * 60_000).toISOString();
const row = (id, m, extra = {}) => ({ id, createdAt: at(m), author: 'ada', body: `post ${id}`, attachedTo: null, ...extra });

test('M1 the catalog has `missed_list`, every argument optional, and no grant a guest holds today reaches it', () => {
  const t = BOARD_TOOLS.find((x) => x.function.name === 'missed_list');
  assert.ok(t, 'missed_list is in the catalog');
  const p = t.function.parameters;
  assert.deepEqual(Object.keys(p.properties).sort(), ['author', 'before', 'id', 'kind']);
  assert.deepEqual(p.required ?? [], [], 'nothing is required: no arguments lists the newest page');
  assert.match(t.function.description, /private/i, 'it says it never opens a private chat or talk');
  assert.equal(new Set(names(BOARD_TOOLS)).size, BOARD_TOOLS.length, 'no duplicate tool names');
  for (const g of [GUEST_A, GUEST_B]) {
    assert.ok(!names(toolsFor({ toolGrants: g })).includes('missed_list'), 'not handed to anyone by default');
    assert.deepEqual(names(toolsFor({ toolGrants: g })), g.filter((x) => BOARD_TOOLS.some((b) => b.function.name === x)), 'the same tools as before');
  }
  assert.deepEqual(names(toolsFor({ toolGrants: ['missed_list'] })), ['missed_list'], 'an explicit grant yields it');
});

test('M2 an executor built without the missed window refuses, and reads nothing', async () => {
  const s = spy(() => []);
  const execute = makeExecutor({ get: s.get, post: s.post, by: 'pip' });
  await assert.rejects(() => execute('missed_list', {}), /not wired/i);
  await assert.rejects(() => execute('missed_list', { id: 'abc' }), /not wired/i);
  assert.deepEqual(s.calls, [], 'nothing was asked of the board');
});

test('M3 a page, newest first: talk posts and the seat\'s own are left out, and `more` / `before` come from the oldest row read', async () => {
  // 21 rows (a page of 20 plus one), newest first, as the board answers; one in a talk, one the seat's own, the oldest a talk post
  const rows = Array.from({ length: 21 }, (_, i) => row(`p${i}`, i));
  rows[3] = row('p3', 3, { conversation: 'talk-1' });
  rows[5] = row('p5', 5, { author: 'pip' });
  rows[19] = row('p19', 19, { conversation: 'talk-2' });   // the 20th row read is one left out: the next page still starts below it
  rows[7] = row('p7', 7, { body: `  a long\n\n post ${'x'.repeat(400)}`, attachedTo: 'card-uuid' });
  // the board answers the newest N oldest-first within them (measured on the live board, 12-26); the stand-in does the same
  const talks = { talks: [{ id: 'talk-1', with: 'pip' }, { id: 'talk-2', with: 'ada' }] };
  const s = spy((p) => (p === '/api/talks' ? talks : rows.slice().reverse()));
  const execute = makeExecutor({ get: s.get, post: s.post, by: 'pip', missed: WINDOW });
  const out = await execute('missed_list', {});
  const [, url] = s.calls.find((c) => String(c[1]).startsWith('/api/conversations'));
  const u = new URL(url, 'http://x');
  assert.equal(u.pathname, '/api/conversations');
  assert.equal(u.searchParams.get('since'), WINDOW.since, 'from where the window opened');
  assert.equal(u.searchParams.get('limit'), '21', 'a page and one more, to know there is more');
  assert.equal(u.searchParams.get('before'), null, 'the first page has no before');
  const ids = out.items.map((x) => x.id);
  assert.ok(ids.includes('p3'), 'a post in a talk WITH this seat was sent to it: listed');
  assert.ok(!ids.includes('p19'), 'a post in a talk between other seats is never listed');
  assert.ok(!ids.includes('p20'), 'the extra row only says there is more; it is not on this page');
  assert.ok(!ids.includes('p5'), 'the seat\'s own post is not news to it');
  assert.deepEqual(ids, rows.slice(0, 20).filter((r) => r.conversation !== 'talk-2' && r.author !== 'pip').map((r) => r.id), 'newest first, whatever order the board answers in');
  const first = out.items[0];
  assert.deepEqual(Object.keys(first).sort(), ['about', 'at', 'author', 'id', 'onCard'].sort());
  const long = out.items.find((x) => x.id === 'p7');
  assert.ok(long.about.length <= 161 && long.about.startsWith('a long post'), `one short line, spaces folded: ${JSON.stringify(long.about)}`);
  assert.equal(long.onCard, true);
  assert.equal(out.more, true);
  assert.equal(out.next.before, rows[19].createdAt, 'the next page starts below the 20th row read, kept or not');
  assert.equal(out.window.since, WINDOW.since);

  const s2 = spy(() => rows.slice(0, 4).reverse());
  const out2 = await makeExecutor({ get: s2.get, by: 'pip', missed: WINDOW })('missed_list', { before: rows[19].createdAt });
  assert.equal(new URL(s2.calls[0][1], 'http://x').searchParams.get('before'), rows[19].createdAt, 'the next page asks below where the last ended');
  assert.equal(out2.more, false); assert.equal(out2.next, null, 'the last page says so');
  assert.deepEqual(writes(s), []); assert.deepEqual(writes(s2), []);
});

test('M4 narrowed by kind and by author; an unknown kind is refused before anything is read', async () => {
  const rows = [row('a', 1), row('b', 2, { author: 'board' }), row('c', 3, { author: 'bo' })];
  // the board narrows by author itself (and by the seat's other spellings), so this stand-in does the same
  const s = spy((p) => { const a = new URL(p, 'http://x').searchParams.get('author'); return a ? rows.filter((r) => r.author === a) : rows; });
  const execute = makeExecutor({ get: s.get, by: 'pip', missed: WINDOW });
  const board = await execute('missed_list', { kind: 'board' });
  assert.equal(new URL(s.calls.at(-1)[1], 'http://x').searchParams.get('author'), 'board', 'the board\'s notices are asked for by author');
  assert.deepEqual(board.items.map((x) => x.id), ['b']);
  const posts = await execute('missed_list', { kind: 'posts' });
  assert.equal(new URL(s.calls.at(-1)[1], 'http://x').searchParams.get('author'), null);
  assert.deepEqual(posts.items.map((x) => x.id), ['a', 'c'], 'posts leaves the board\'s notices out');
  await execute('missed_list', { author: 'bo' });
  assert.equal(new URL(s.calls.at(-1)[1], 'http://x').searchParams.get('author'), 'bo');
  const n = s.calls.length;
  await assert.rejects(() => execute('missed_list', { kind: 'gossip' }), /kind/i);
  assert.equal(s.calls.length, n, 'nothing was read for a kind it does not know');
  assert.deepEqual(writes(s), []);
});

test('M5 open one by id: in full when it is a room post in the window or one the board sent this seat; refused for a talk, an old post never sent to it, an empty or dot id; unknown is found:false', async () => {
  const room = row('r1', 10, { body: 'the whole thing, every word' });
  const talkOwn = row('t1', 10, { conversation: 'talk-with-pip' });
  const talkOther = row('t2', 10, { conversation: 'talk-with-ada', body: 'between two other seats' });
  const old = { ...row('o1', 0), createdAt: '2026-12-25T00:00:00.000Z' };
  const byId = { r1: room, t1: talkOwn, t2: talkOther, o1: old };
  const s = spy((p) => {
    if (p.startsWith('/api/deliveries')) return { deliveries: [], count: 0 };
    if (p === '/api/talks') return { talks: [{ id: 'talk-with-pip', with: 'pip' }, { id: 'talk-with-ada', with: 'ada' }] };
    const id = decodeURIComponent(p.split('/').pop());
    if (byId[id]) return byId[id];
    throw new Error(`GET ${p} → 404`);   // the runner's own get: the status is only in the message
  });
  const execute = makeExecutor({ get: s.get, by: 'pip', missed: WINDOW });
  assert.deepEqual(await execute('missed_list', { id: 'r1' }), room, 'a room post comes back whole');
  assert.deepEqual(await execute('missed_list', { id: 't1' }), talkOwn, 'a talk with this seat was sent to it: it opens');
  const between = await execute('missed_list', { id: 't2' });
  assert.equal(between.found, true); assert.match(between.refused, /between other seats/i);
  assert.ok(!('body' in between) && !('author' in between) && !('conversation' in between), `nothing of a talk between others comes back: ${JSON.stringify(between)}`);
  const noTalks = await makeExecutor({ get: async (p) => { if (p === '/api/talks') throw new Error('GET /api/talks → 503'); return talkOwn; }, by: 'pip', missed: WINDOW })('missed_list', { id: 't1' });
  assert.match(noTalks.refused ?? '', /could not be read/i, 'whose talk it is unreadable: refused, never guessed');
  assert.ok(!('body' in noTalks));
  const unknown = await execute('missed_list', { id: 'chat-message-id' });
  assert.deepEqual(unknown, { id: 'chat-message-id', found: false });
  const statusErr = await makeExecutor({ get: async () => { throw Object.assign(new Error('nope'), { status: 404 }); }, by: 'pip', missed: WINDOW })('missed_list', { id: 'x' });
  assert.deepEqual(statusErr, { id: 'x', found: false }, 'a 404 carried as a status reads the same');
  await assert.rejects(() => makeExecutor({ get: async () => { throw new Error('GET /api/conversations/x → 503'); }, by: 'pip', missed: WINDOW })('missed_list', { id: 'x' }), /503/, 'an unreadable board is an error, never found:false');
  // before the window: it opens only if the board holds a record of sending it to this seat (a delivery), whatever its age
  const tooOld = await execute('missed_list', { id: 'o1' });
  assert.equal(tooOld.found, true); assert.match(tooOld.refused, /before/i); assert.ok(!('body' in tooOld), 'never sent to this seat: nothing of it');
  const dq = s.calls.filter((c) => String(c[1]).startsWith('/api/deliveries')).at(-1);
  assert.ok(dq, 'the board was asked whether it sent this post to the seat');
  const dqu = new URL(dq[1], 'http://x'); assert.equal(dqu.searchParams.get('to'), 'pip'); assert.equal(dqu.searchParams.get('conversation'), 'o1');
  const sent = spy((p) => (p.startsWith('/api/deliveries') ? { deliveries: [{ id: 'd1', to: 'pip', conversation: 'o1', state: 'failed' }], count: 1 } : old));
  assert.deepEqual(await makeExecutor({ get: sent.get, by: 'pip', missed: WINDOW })('missed_list', { id: 'o1' }), old, 'sent to this seat once: it opens, however old');
  const inWindow = s.calls.length; await execute('missed_list', { id: 'r1' });
  assert.ok(!s.calls.slice(inWindow).some((c) => String(c[1]).startsWith('/api/deliveries')), 'a post inside the window needs no delivery read');
  const n = s.calls.length;
  for (const bad of ['', '   ', '.', '..']) await assert.rejects(() => execute('missed_list', { id: bad }), /id/i);
  assert.equal(s.calls.length, n, 'no request for an id that cannot name a post');
  await execute('missed_list', { id: '../cards/1?x=y' });
  assert.equal(s.calls.at(-1)[1], `/api/conversations/${encodeURIComponent('../cards/1?x=y')}`, 'the id is one path segment');
  assert.deepEqual(writes(s), []);
});

test('M7 decisions and card moves come from the board\'s change feed, newest first, a page at a time; nothing else in the feed is listed', async () => {
  // the feed answers a page oldest-first, with posts, memories and refusals mixed in; its own cursor says where the next page starts
  const feed = {
    changes: [
      { kind: 'card', op: 'update', id: 'u1', shortId: 41, title: 'tidy the docs', column: 'planned', by: 'ada', at: at(9) },
      { kind: 'memory', op: 'create', id: 'm1', shortId: null, title: '', column: null, by: 'ada', at: at(8) },
      { kind: 'decision', op: 'create', id: 'https://x/decision/d1', shortId: null, title: 'we ship on Fridays', column: null, by: 'bo', at: at(7) },
      { kind: 'card', op: 'refused', id: 'u2', shortId: 42, title: 'nope', column: null, by: 'ada', at: at(6) },
      { kind: 'conversation', op: 'post', id: 'c1', shortId: null, title: 'a post', column: null, by: 'ada', at: at(5) },
      { kind: 'card', op: 'create', id: 'u3', shortId: 43, title: 'a new card', column: 'backlog', by: 'bo', at: at(4) },
    ],
    truncated: { cards: true, posts: true }, nextBefore: 'cursor-2',
  };
  const s = spy(() => feed);
  const execute = makeExecutor({ get: s.get, by: 'pip', missed: WINDOW });
  const cards = await execute('missed_list', { kind: 'cards' });
  const u = new URL(s.calls.at(-1)[1], 'http://x');
  assert.equal(u.pathname, '/api/changes');
  assert.equal(u.searchParams.get('since'), WINDOW.since);
  assert.equal(u.searchParams.get('order'), 'desc', 'the newest part of the window first');
  assert.equal(u.searchParams.get('limitCards'), '20');
  assert.deepEqual(cards.items.map((x) => x.id), ['#43', '#41'], 'card changes only, newest first; a refusal is not a change');
  assert.match(cards.items[0].about, /a new card/); assert.match(cards.items[0].about, /backlog/);
  assert.equal(cards.more, true); assert.deepEqual(cards.next, { before: 'cursor-2' }, 'the feed\'s own cursor');
  const dec = await execute('missed_list', { kind: 'decisions' });
  assert.deepEqual(dec.items.map((x) => x.about), ['we ship on Fridays']);
  assert.equal(dec.items[0].author, 'bo');
  await execute('missed_list', { kind: 'cards', before: 'cursor-2' });
  assert.equal(new URL(s.calls.at(-1)[1], 'http://x').searchParams.get('before'), 'cursor-2');
  const last = await makeExecutor({ get: async () => ({ ...feed, truncated: { cards: false, posts: true } }), by: 'pip', missed: WINDOW })('missed_list', { kind: 'cards' });
  assert.equal(last.more, false); assert.equal(last.next, null, 'the posts side being cut does not make a card page "more"');
  assert.deepEqual(writes(s), []);
});

test('M8 open blockers that name this seat: one graph read, a line each naming the blocker, oldest first; no age cut', async () => {
  const rows = [
    { card: '2657', kind: 'decision', note: 'Is it all right with you that your thinking is kept?', openedAt: '2026-12-26T15:00:00.000Z', viaOwner: 'false' },
    { card: '2653', kind: 'witness', note: 'Better, worse or no different?', openedAt: '2026-12-01T10:00:00.000Z', viaOwner: 'true' },
  ];
  const s = spy(); s.post = async (...a) => { s.calls.push(['post', ...a]); return { rows }; };
  const execute = makeExecutor({ get: s.get, post: s.post, by: 'pip', missed: WINDOW });
  const out = await execute('missed_list', { kind: 'blockers' });
  const [verb, route, body] = s.calls.at(-1);
  assert.equal(verb, 'post'); assert.equal(route, '/api/graph');
  assert.equal(body.by, 'pip');
  assert.match(body.query, /scrum:status "open"/); assert.match(body.query, /<https:\/\/scrumboard\.local\/person\/pip>/, 'the seat bound by the runner, never an argument');
  assert.match(body.query, /scrum:blockedByPerson/); assert.match(body.query, /scrum:owner/, 'waiting on the seat, or the seat is the one to clear it');
  assert.doesNotMatch(body.query, /2026-12-26T07/, 'no window: a blocker nobody has touched for days is still an ask');
  assert.deepEqual(out.items.map((x) => x.id), ['#2653', '#2657'], 'oldest first');
  assert.match(out.items[0].about, /^open witness blocker: Better, worse/, 'the line names the blocker, not just the card');
  assert.match(out.items[0].open, /card_get.*2653/, 'and says how to open it');
  const n = s.calls.length;
  await assert.rejects(() => makeExecutor({ get: s.get, post: s.post, by: 'p ip"> }', missed: WINDOW })('missed_list', { kind: 'blockers' }), /seat/i);
  assert.equal(s.calls.length, n, 'a seat key that is not a plain key is never spliced into a query');
  await assert.rejects(() => makeExecutor({ get: s.get, post: async () => { throw new Error('POST /api/graph → 503'); }, by: 'pip', missed: WINDOW })('missed_list', { kind: 'blockers' }), /503/, 'unreadable is an error, never "no blockers"');
});

test('M6 it only reads, whatever it is asked', async () => {
  const s = spy((p) => (p.startsWith('/api/changes') ? { changes: [], truncated: {} } : [row('a', 1)]));
  const execute = makeExecutor({ get: s.get, post: s.post, put: s.put, del: s.del, patch: s.patch, by: 'pip', missed: WINDOW });
  for (const a of [{}, { kind: 'board' }, { kind: 'posts' }, { kind: 'cards' }, { kind: 'decisions' }, { author: 'ada' }, { before: at(3) }]) await execute('missed_list', a);
  assert.deepEqual(writes(s), []);
});

test('S1 on a real board: a room post and a talk with the seat are listed; a talk between others is refused when opened; an id nobody has is found:false; a card made and moved is listed under cards', async () => {
  const rosterFile = path.join(os.tmpdir(), `ml2676-roster-${process.pid}.json`);
  fs.writeFileSync(rosterFile, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, pip: { name: 'Pip', glyph: 'p', color: '#c4a07c' }, bo: { name: 'Bo', glyph: 'b', color: '#a07cc4' } } }));
  const srv = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: rosterFile } });
  try {
    const call = async (method, route, body) => {
      const r = await fetch(`${srv.baseUrl}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      const j = await r.json().catch(() => null);
      return { status: r.status, body: j };
    };
    const since = new Date(Date.now() - 60_000).toISOString();
    const talk = await call('POST', '/api/talks', { by: 'ada', with: 'bo', title: 'just us' });
    assert.equal(talk.status, 201, JSON.stringify(talk.body));
    const talkId = talk.body.id ?? talk.body.talk?.id;
    const roomPost = await call('POST', '/api/conversations', { author: 'ada', body: 'for the whole room' });
    const talkPost = await call('POST', '/api/conversations', { author: 'ada', body: 'only for bo', conversation: talkId });
    const pipTalk = await call('POST', '/api/talks', { by: 'ada', with: 'pip', title: 'with pip' });
    assert.equal(pipTalk.status, 201, JSON.stringify(pipTalk.body));
    const pipTalkPost = await call('POST', '/api/conversations', { author: 'ada', body: 'pip, in our talk', conversation: pipTalk.body.id ?? pipTalk.body.talk?.id });
    assert.equal(pipTalkPost.status, 201, JSON.stringify(pipTalkPost.body));
    const own = await call('POST', '/api/conversations', { author: 'pip', body: 'my own' });
    for (const x of [roomPost, talkPost, own]) assert.equal(x.status, 201, JSON.stringify(x.body));
    const get = async (p) => { const r = await fetch(`${srv.baseUrl}${p}`); if (!r.ok) throw new Error(`GET ${p} → ${r.status}`); return r.json(); };
    const execute = makeExecutor({ get, by: 'pip', missed: { since } });
    const list = await execute('missed_list', {});
    assert.deepEqual(list.items.map((x) => x.id).sort(), [roomPost.body.id, pipTalkPost.body.id].sort(), 'the room post and the post in a talk with pip; not the talk between others, not its own');
    const opened = await execute('missed_list', { id: talkPost.body.id });
    assert.match(opened.refused, /between other seats/i); assert.ok(!('body' in opened));
    assert.equal((await execute('missed_list', { id: pipTalkPost.body.id })).body, 'pip, in our talk', 'a talk with pip opens');
    assert.equal((await execute('missed_list', { id: roomPost.body.id })).body, 'for the whole room');
    assert.deepEqual(await execute('missed_list', { id: 'no-such-post' }), { id: 'no-such-post', found: false });
    // the card side, through the real change feed: a card made and moved is listed, newest change first
    const card = await call('POST', '/api/cards', { title: 'a card made while pip was away', by: 'ada' });
    assert.equal(card.status, 201, JSON.stringify(card.body));
    // a post on a card's thread is a room post too: listed, and it opens
    const threadPost = await call('POST', '/api/conversations', { author: 'ada', body: 'pip, a question on this card', attachedTo: card.body.id });
    assert.equal(threadPost.status, 201, JSON.stringify(threadPost.body));
    const withThread = await execute('missed_list', {});
    assert.equal(withThread.items[0].id, threadPost.body.id, 'a card-thread post is listed');
    assert.equal(withThread.items[0].onCard, true);
    assert.equal((await execute('missed_list', { id: threadPost.body.id })).body, 'pip, a question on this card', 'and opens in full');
    const moved = await call('PATCH', `/api/cards/${card.body.shortId}`, { column: 'planned', by: 'ada' });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    const cards = await execute('missed_list', { kind: 'cards' });
    assert.ok(cards.items.length >= 1, JSON.stringify(cards));
    assert.equal(cards.items[0].id, `#${card.body.shortId}`);
    assert.match(cards.items[0].about, /planned/, 'the newest change, the move, comes first');
    assert.ok(cards.items.every((x) => x.id.startsWith('#')), 'nothing but card changes');
  } finally { await srv.stop(); try { fs.unlinkSync(rosterFile); } catch { /* gone */ } }
});

test('S2 a private chat, the seat\'s own or another seat\'s, is never listed and never opened', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)', timeout: 180000 }, async () => {
  const rosterFile = path.join(os.tmpdir(), `ml2676c-roster-${process.pid}.json`);
  fs.writeFileSync(rosterFile, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, pip: { name: 'Pip', glyph: 'p', color: '#c4a07c' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#a07cc4' } } }));
  const store = tmpStore('ml2676-store-');
  const dsid = 'ml2676-chat';
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const srv = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: rosterFile, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1' } });
  try {
    const call = async (method, route, body) => {
      const r = await fetch(`${srv.baseUrl}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const since = new Date(Date.now() - 60_000).toISOString();
    for (const seatKey of ['pip', 'gizmo']) {
      const a = await call('POST', '/api/agents', { by: 'ada', seatKey, prompt: `You are ${seatKey}.`, name: seatKey, model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest' });
      assert.equal(a.status, 201, JSON.stringify(a.body));
      assert.equal((await call('PATCH', `/api/agents/${seatKey}`, { by: 'ada', chatBox: true })).status, 200);
    }
    const own = await call('POST', '/api/seats/pip/chat', { by: 'ada', body: 'PRIVATE-TO-PIP' });
    const other = await call('POST', '/api/seats/gizmo/chat', { by: 'ada', body: 'PRIVATE-TO-GIZMO' });
    assert.equal(own.status, 201, JSON.stringify(own.body)); assert.equal(other.status, 201, JSON.stringify(other.body));
    for (const m of [own, other]) assert.equal((await call('GET', `/api/chat/${m.body.id}`)).status, 200, 'control: the id is real, at its own route');
    const room = await call('POST', '/api/conversations', { author: 'ada', body: 'for the whole room' });
    assert.equal(room.status, 201);
    const get = async (p) => { const r = await fetch(`${srv.baseUrl}${p}`); if (!r.ok) throw new Error(`GET ${p} → ${r.status}`); return r.json(); };
    const execute = makeExecutor({ get, by: 'pip', missed: { since } });
    const list = await execute('missed_list', {});
    assert.deepEqual(list.items.map((x) => x.id), [room.body.id], 'only the room post');
    assert.doesNotMatch(JSON.stringify(list), /PRIVATE-TO/);
    for (const m of [own, other]) {
      const out = await execute('missed_list', { id: m.body.id });
      assert.deepEqual(out, { id: m.body.id, found: false }, `a chat message is not opened: ${JSON.stringify(out)}`);
    }
  } finally { await srv.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); try { fs.unlinkSync(rosterFile); } catch { /* gone */ } }
});
