/**
 * #2779 — A LATE REPLY SAYS WHICH MESSAGE IT ANSWERS. A guest takes a minute or two to answer; when someone has asked it
 * something newer by then, a right answer reads as a wrong one. The board says so, from the turn's own record.
 *
 *   R1  THE RULE, on a real board: a reply was overtaken when, in the same place and between the message it answers and the
 *       reply, anyone asked the guest something, or the person being answered posted again. Otherwise it is not named.
 *   R2  WHAT DOES NOT COUNT: talk between others, the guest's own posts, another card's thread, and what came after the reply.
 *   R3  ONE MESSAGE OR NONE: a turn that was handed several messages at once answers no single one; a turn that posted
 *       nothing, or whose message is gone, names nothing.
 *   R4  THE POSTS ARE UNTOUCHED: the reply reads back the same, to the character.
 *   R5  REFUSALS: no ids and too many are 400; an unreadable graph is 503, never an empty answer. A board without the graph
 *       answers with none.
 *   V1  THE LABEL is one link whose text is the whole sentence, with the date when the days differ.
 *   V2  THE PAGE ADDS IT to a late reply and to nothing else; a failed read leaves every post as it was.
 *   V3  ASKED ONCE: a reply is read again only while it is new, since its turn is recorded just after it is posted.
 *   V4  A CLICK goes to the message if it is loaded, looks further back if it is not, and follows the link if it can't be found.
 *   V5  A name that looks like markup is shown as text.
 *
 * Synthetic seats only. Without a python with pyoxigraph the R rows are SKIPPED, and a skip is not a pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { lateRepliesUrls, lateReplyLink, LATE_BATCH_MAX } from '../core/late-reply-view.mjs';
import { mountConversationView } from '../core/conversation-view.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const ROSTER_FILE = path.join(os.tmpdir(), `lr2779-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, bo: { name: 'Bo', glyph: 'b', color: '#a07cc4' }, pip: { name: 'Pip', glyph: 'p', color: '#c4a07c' }, board: { name: 'Board', glyph: 'o', color: '#888888' } } }));
process.on('exit', () => { try { fs.rmSync(ROSTER_FILE, { force: true }); } catch { /* gone */ } });
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
let rq = 0;
async function withBoard(fn) {
  const store = tmpStore('lr2779-'); const dsid = 'lr-2779';
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  let srv = null;
  try {
    srv = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1' } });
    const base = srv.baseUrl;
    const say = async (author, body, extra = {}) => { const r = await api(base, 'POST', '/api/conversations', { author, body, ...extra }); assert.equal(r.status, 201, r.text); return r.body; };
    const turn = async (wake, post) => { const r = await api(base, 'POST', '/api/model-calls', { by: 'pip', agent: 'pip', model: 'lr-model', cost: 0, ok: true, at: new Date().toISOString(), requestId: `lr2779-${process.pid}-${++rq}`, wake, producedPost: post?.id ?? null }); assert.equal(r.status, 201, r.text); };
    const answers = async (...posts) => { const r = await api(base, 'GET', `/api/late-replies?posts=${posts.map((p) => p.id).join(',')}`); assert.equal(r.status, 200, r.text); return r.body.answers; };
    await fn({ base, say, turn, answers, exec, stopExec: () => killExecutor(exec) });
  } finally { if (srv) await srv.stop?.(); await killExecutor(exec).catch(() => {}); fs.rmSync(store, { recursive: true, force: true }); }
}
const mention = (p) => ({ kind: 'mention', messageId: p.id });

test('R1–R4 THE RULE on a real board: overtaken in the same place, by a newer ask or by the same person; nothing else', { skip: SKIP, timeout: 180000 }, () => withBoard(async ({ base, say, turn, answers }) => {
  // in time: nothing came between
  const q1 = await say('ada', '@pip a shanty please'); const a1 = await say('pip', 'heave away'); await turn(mention(q1), a1);
  assert.deepEqual(await answers(a1), {}, 'in time: not named');
  // the same person posted again, without naming the guest
  const q2 = await say('ada', '@pip who is on patrol?'); await say('ada', 'the vegan one'); const a2 = await say('pip', 'you are'); await turn(mention(q2), a2);
  assert.deepEqual(await answers(a2), { [a2.id]: { id: q2.id, author: 'ada', at: q2.createdAt } }, 'the person being answered posted again');
  // somebody else asked the guest something newer
  const q3 = await say('ada', '@pip what time is it?'); await say('bo', '@pip and where is the market?'); const a3 = await say('pip', 'eight'); await turn(mention(q3), a3);
  assert.equal((await answers(a3))[a3.id]?.id, q3.id, 'anyone asking the guest counts');
  // talk between others, the guest's own post and the board's notices don't; nor does what came after the reply
  const q4 = await say('ada', '@pip is it raining?'); await say('bo', 'I had soup'); await say('pip', 'one moment, @pip is looking'); await say('board', 'a card moved'); const a4 = await say('pip', 'no'); await turn(mention(q4), a4);
  await say('ada', '@pip thank you'); await say('bo', '@pip and tomorrow?');
  assert.deepEqual(await answers(a4), {}, 'not overtaken');
  // another card's thread is another place
  const card = async (title) => { const r = await api(base, 'POST', '/api/cards', { title, createdBy: 'ada' }); assert.equal(r.status, 201, r.text); return r.body.id; };
  const c1 = await card('the harbor'); const c2 = await card('the market');
  const q5 = await say('ada', '@pip on this card?', { attachedTo: c1 }); await say('ada', '@pip and here?', { attachedTo: c2 }); await say('ada', '@pip and in the room?'); const a5 = await say('pip', 'yes', { attachedTo: c1 }); await turn(mention(q5), a5);
  assert.deepEqual(await answers(a5), {}, 'the newer asks were elsewhere');
  const q6 = await say('ada', '@pip on this card?', { attachedTo: c1 }); await say('bo', '@pip me too', { attachedTo: c1 }); const a6 = await say('pip', 'yes', { attachedTo: c1 }); await turn(mention(q6), a6);
  assert.equal((await answers(a6))[a6.id]?.id, q6.id, 'the same card is the same place');
  // R3 — a turn handed several messages answers no single one; one handed one of them does
  const q7 = await say('ada', '@pip one'); const q8 = await say('ada', '@pip two'); await say('bo', '@pip three'); const a7 = await say('pip', 'to you both');
  await turn({ kind: 'channel', messageId: `channel:${q8.id}`, messageIds: [q7.id, q8.id] }, a7);
  assert.deepEqual(await answers(a7), {}, 'several messages: no single one is named');
  const q9 = await say('ada', '@pip four'); await say('bo', '@pip five'); const a9 = await say('pip', 'to one'); await turn({ kind: 'channel', messageId: `channel:${q9.id}`, messageIds: [q9.id] }, a9);
  assert.equal((await answers(a9))[a9.id]?.id, q9.id);
  // a turn that failed or posted nothing, a message nobody holds, and a post nobody's turn produced
  await turn(mention(q9), null); const a10 = await say('pip', 'to nobody'); await turn({ kind: 'mention', messageId: 'no-such-post' }, a10);
  assert.deepEqual(await answers(a10, q9), {});
  // many in one read, each with its own
  assert.deepEqual(Object.keys(await answers(a1, a2, a3, a4, a5, a6)).sort(), [a2.id, a3.id, a6.id].sort());
  // R4 — a late reply reads back exactly as it did before anyone asked which message it answers
  const q10 = await say('ada', '@pip last one'); await say('ada', 'really'); const a11 = await say('pip', 'fine'); const before = (await api(base, 'GET', `/api/conversations/${a11.id}`)).text;
  await turn(mention(q10), a11); assert.equal((await answers(a11))[a11.id]?.id, q10.id, 'CONTROL: it is a late one');
  assert.equal((await api(base, 'GET', `/api/conversations/${a11.id}`)).text, before);
}));

test('R5 REFUSALS: no ids and too many are 400; an unreadable graph is 503, never an empty answer', { skip: SKIP, timeout: 120000 }, () => withBoard(async ({ base, stopExec }) => {
  assert.equal((await api(base, 'GET', '/api/late-replies')).status, 400);
  assert.equal((await api(base, 'GET', `/api/late-replies?posts=${Array.from({ length: LATE_BATCH_MAX + 1 }, (_, i) => `p${i}`).join(',')}`)).status, 400);
  assert.deepEqual((await api(base, 'GET', '/api/late-replies?posts=p1,%3Cb%3E,p%22x')).body, { answers: {} }, 'an id that is no id finds nothing and breaks nothing');
  await stopExec();
  const down = await api(base, 'GET', '/api/late-replies?posts=p1');
  assert.equal(down.status, 503, down.text); assert.equal(down.body.code, 'GRAPH_UNAVAILABLE');
}));

test('R5b A BOARD WITHOUT THE GRAPH answers with none', { timeout: 120000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try { const r = await api(srv.baseUrl, 'GET', '/api/late-replies?posts=p1'); assert.equal(r.status, 200, r.text); assert.deepEqual(r.body, { answers: {} }); }
  finally { await srv.stop(); }
});

// ── the page ────────────────────────────────────────────────────────────────────────────────────────────────────────────
const local = (d, h, m) => new Date(2026, 11, d, h, m).toISOString();

test('V1 THE LABEL is one link whose text is the whole sentence, with the date when the days differ', () => {
  const doc = new JSDOM('<!doctype html>').window.document;
  const a = lateReplyLink(doc, { answer: { id: 'q1', author: 'ada', at: local(28, 13, 57) }, replyAt: local(28, 13, 59), name: 'Ada', href: 'x' });
  assert.equal(a.tagName, 'A'); assert.match(a.textContent, /^answers Ada's message from 1:57\sPM$/);
  assert.equal(a.getAttribute('aria-label'), null, 'its own words are its name');
  const old = lateReplyLink(doc, { answer: { id: 'q1', author: 'ada', at: local(27, 23, 58) }, replyAt: local(28, 0, 1), name: 'Ada', href: 'x' });
  assert.match(old.textContent, /^answers Ada's message from Dec 27, 11:58\sPM$/);
  assert.deepEqual(lateRepliesUrls('', ['a', 'b', 'a', null]), ['/api/late-replies?posts=a,b']);
  assert.equal(lateRepliesUrls('', Array.from({ length: LATE_BATCH_MAX + 1 }, (_, i) => `p${i}`)).length, 2);
});

const post = (id, author, at, body = `${id} words`, extra = {}) => ({ id, author, createdAt: at, body, attachedTo: null, attachments: [], mentions: [], ...extra });
async function page({ posts, older = [], answers = {}, late = null, now = null, ...opts }) {
  const dom = new JSDOM('<!doctype html><body><div id="v"></div></body>', { url: 'http://board.test/commons.html', pretendToBeVisual: true });
  const { window } = dom; const doc = window.document; const asked = []; const scrolled = []; let olderReads = 0;
  window.Element.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this.dataset.id); };
  const J = (x, status = 200) => ({ ok: status < 400, status, headers: { get: () => null }, json: async () => x });
  const fetchImpl = async (u) => {
    const url = new URL(String(u), 'http://board.test');
    if (url.pathname === '/api/late-replies') { const ids = url.searchParams.get('posts').split(','); asked.push(ids); if (late) return late(); return J({ answers: Object.fromEntries(ids.filter((i) => answers[i]).map((i) => [i, answers[i]])) }); }
    if (url.pathname === '/api/reactions') return J({ enabled: true, reactions: {} });
    if (url.pathname === '/api/reactions/top') return J({ top: [] });
    if (url.pathname === '/api/conversations') { if (url.searchParams.get('before')) { olderReads += 1; return J(olderReads === 1 ? older : []); } if (url.searchParams.get('afterCommit')) return J({ error: 'off' }, 400); return J(posts); }
    return J([]);
  };
  const view = mountConversationView({ mount: doc.getElementById('v'), fetchImpl, limit: 50, poll: false, ...opts });
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5)); };
  await settle();
  const node = (id) => doc.querySelector(`.cv-msg[data-id="${id}"]`);
  return { doc, window, view, asked, scrolled, settle, node, label: (id) => node(id)?.querySelector('.cv-late') ?? null, reads: () => olderReads };
}
const OLD = [post('q1', 'ada', local(28, 13, 57)), post('q2', 'ada', local(28, 13, 58)), post('r1', 'pip', local(28, 13, 59)), post('r2', 'pip', local(28, 14, 6))];
const LATE = { r1: { id: 'q1', author: 'ada', at: local(28, 13, 57) } };

test('V2 THE PAGE ADDS IT to a late reply and to nothing else; a failed read leaves every post as it was', async () => {
  const plain = await page({ posts: OLD }); const html = (p, id) => p.node(id).outerHTML;
  const p = await page({ posts: OLD, answers: LATE });
  assert.match(p.label('r1').textContent, /^answers ada's message from 1:57\sPM$/i);
  assert.equal(p.label('r1').parentElement.className.split(' ')[0], 'cv-msg-meta', 'on the line with the name and the time');
  assert.equal(p.node('r1').querySelector('.cv-msg-body').outerHTML, plain.node('r1').querySelector('.cv-msg-body').outerHTML, 'the words are the same');
  for (const id of ['q1', 'q2', 'r2']) assert.equal(html(p, id), html(plain, id), `${id} is as it was`);
  for (const late of [() => { throw new Error('offline'); }, () => ({ ok: false, status: 503, json: async () => ({}) }), () => ({ ok: true, status: 200, json: async () => null }), () => ({ ok: true, status: 200, json: async () => ({ answers: { r1: { id: 7 }, r2: 'x' } }) })]) {
    const f = await page({ posts: OLD, late });
    for (const id of ['q1', 'q2', 'r1', 'r2']) assert.equal(html(f, id), html(plain, id), `${id} shows as today`);
  }
  // it stays when the feed is drawn again, and is never added twice
  p.view.setCardPostsInFull(true); assert.equal(p.node('r1').querySelectorAll('.cv-late').length, 1);
});

test('V3 ASKED ONCE: an old post is asked about once; a new one again, until its turn has had time to be recorded', async () => {
  const fresh = post('r9', 'pip', new Date().toISOString());
  const p = await page({ posts: [...OLD, fresh], answers: LATE, poll: true, pollMs: 30 });
  const deadline = Date.now() + 5000; while (p.asked.length < 3 && Date.now() < deadline) await p.settle();
  assert.deepEqual([...p.asked[0]].sort(), ['q1', 'q2', 'r1', 'r2', 'r9']);
  assert.ok(p.asked.length >= 3, 'CONTROL: it asked again');
  for (const ids of p.asked.slice(1)) assert.deepEqual(ids, ['r9'], 'only the new one');
  p.view.destroy();
  const q = await page({ posts: OLD, answers: LATE, poll: true, pollMs: 30 });
  await q.settle(); await q.settle(); assert.equal(q.asked.length, 1, 'nothing new: nothing asked');
  q.view.destroy();
});

test('V4 A CLICK goes to the message: loaded, further back, or by its link', async () => {
  const click = (p) => { const e = new p.window.MouseEvent('click', { cancelable: true }); p.label('r1').dispatchEvent(e); return e; };
  const near = await page({ posts: OLD, answers: LATE });
  assert.equal(click(near).defaultPrevented, true); await near.settle();
  assert.deepEqual(near.scrolled, ['q1']); assert.ok(near.node('q1').classList.contains('cv-msg-arrived')); assert.equal(near.doc.activeElement, near.node('q1'), 'the keyboard goes there too');
  const far = await page({ posts: OLD.slice(1), older: [OLD[0]], answers: LATE });
  click(far); await far.settle();
  assert.equal(far.reads(), 1); assert.deepEqual(far.scrolled, ['q1'], 'found one page back');
  // the link itself opens the right place, for a new tab or when the message can't be found
  assert.equal(near.label('r1').getAttribute('href'), 'commons.html?at=q1');
  const onCard = await page({ posts: OLD.map((x) => ({ ...x, attachedTo: 'card-1' })), answers: LATE, attachedTo: 'card-1' });
  assert.equal(onCard.label('r1').getAttribute('href'), 'commons.html?node=card-1&at=q1');
  const e = new near.window.MouseEvent('click', { cancelable: true, metaKey: true }); near.label('r1').dispatchEvent(e);
  assert.equal(e.defaultPrevented, false, 'a click for a new tab is the browser\'s own');
});

test('V5 SAFE: a name that looks like markup is shown as text', async () => {
  const p = await page({ posts: OLD, answers: { r1: { id: 'q1', author: '<img src=x>', at: local(28, 13, 57) } } });
  assert.equal(p.label('r1').querySelector('img'), null); assert.match(p.label('r1').textContent, /<img src=x>/);
});
