/**
 * #2854 — a room message to a guest WAITS while the guest's model is down; it used to be given up after three tries.
 *
 * A model that can't be reached, or answers "not available right now" (503), was a real try each time. A guest runs about
 * once a minute, so an outage of five minutes closed the message for good. The guest's private chat already let such a line
 * wait (#2660), and a used-up plan already put the seat on hold (#2688). This is the same hold, for a model that is down.
 *
 *   D1  one failed turn is held: the message stays open, and one line says what is happening and that nothing is lost
 *   D2  the same outage says nothing more, whatever shape the next failure takes; the first success says it works again
 *   D3  for the first five minutes every run tries; after that, one try every five minutes
 *   D4  what is NOT a model that is down keeps its three tries: a 500, a busy minute, a call that spent something, a timeout
 *   D5  a mention is still owed; a private chat line waits as before, and the room hears nothing of it
 *   D6  SEAM — the real runner: five failed tries by a 503 and by a closed port, two messages still open, both answered after
 *   D7  SEAM — the real runner, a long outage: between tries nothing is called or claimed, a try takes one message, and
 *       once a try works the rest are handed over together
 *   D8  SEAM CONTROL — a model that answers 500 still closes the message after three tries
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { guestOnce, deliveryOutcome, shouldMarkAnswered } from '../core/guest-loop.mjs';
import { chatOutcomeOf } from '../core/guest-chat.mjs';
import { ModelRefusedError } from '../core/model-adapter.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const NOW = Date.parse('2026-12-28T03:37:15.000Z');
const MIN = 60_000;
const down503 = () => new ModelRefusedError(503, 'unavailable', { error: { message: 'not available right now' } });
const noConnection = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'down2854-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const agent = { seatKey: 'gizmo', name: 'Gizmo', systemPrompt: 'answer', model: { model: 'm', protocol: 'openai-completions', baseUrl: 'http://provider.test' } };
async function turn({ error = null, failureEpisode = null, kind = 'channel', at = NOW }) {
  const posts = []; const episodes = []; n += 1;
  const r = await guestOnce({
    agent, wake: { kind, id: `w${n}`, author: 'bo', body: 'hello room', createdAt: '2026-12-28T03:30:00Z', deliveries: [`d${n}`] },
    callModel: async () => { if (error) throw error; return { text: 'hi there', stopReason: 'stop', usage: null }; },
    failureEpisode, now: () => new Date(at).toISOString(),
    onFailureEpisode: async (ep) => { episodes.push(ep); },
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
    ledgerFile: path.join(dir, `ledger-${n}.jsonl`),
  });
  return { r, posts, episodes };
}

test('#2854 D1 a model that is down holds the message: not a try, and one line says it waits', async () => {
  for (const [what, error] of [['a 503', down503()], ['no connection', noConnection()]]) {
    const { r, posts } = await turn({ error });
    assert.equal(deliveryOutcome(r, ['d']).reason, 'model-held', `${what}: recorded as not a try`);
    assert.equal(posts.length, 1, `${what}: one line`);
    assert.match(posts[0].body, /my model isn't answering right now/, what);
    assert.match(posts[0].body, /Messages to me wait, and none is lost/, what);
    assert.doesNotMatch(posts[0].body, /plan|credit|no answer this time|name me again|@/, `${what}: no other failure's words`);
  }
});

test('#2854 D2 one outage is one line, whatever shape the next failure takes, and one line when calls work again', async () => {
  const first = await turn({ error: down503() });
  const second = await turn({ error: noConnection(), failureEpisode: first.episodes[0], at: NOW + MIN });
  const third = await turn({ error: down503(), failureEpisode: second.episodes[0], at: NOW + 2 * MIN });
  assert.deepEqual([first.posts.length, second.posts.length, third.posts.length], [1, 0, 0]);
  assert.equal(third.episodes[0].since, first.episodes[0].since, 'still the same outage');
  const back = await turn({ failureEpisode: third.episodes[0], at: NOW + 3 * MIN });
  assert.equal(back.posts.filter((p) => /work again/.test(p.body)).length, 1);
  assert.deepEqual(back.episodes, [null], 'the outage is over');
});

test('#2854 D3 every run tries for the first five minutes of an outage, then one try every five minutes', async () => {
  const first = await turn({ error: down503() });
  assert.equal(first.episodes[0].holdUntil, undefined, 'the next run tries again');
  const early = await turn({ error: down503(), failureEpisode: first.episodes[0], at: NOW + 5 * MIN - 1000 });
  assert.equal(early.episodes[0].holdUntil, undefined, 'still inside the first five minutes');
  const later = await turn({ error: down503(), failureEpisode: early.episodes[0], at: NOW + 5 * MIN });
  assert.equal(later.episodes[0].holdUntil, new Date(NOW + 10 * MIN).toISOString(), 'then a wait of five minutes');
  assert.equal(later.posts.length, 0, 'and the room hears nothing new');
  // an older failure of another kind is not this outage's start
  const other = await turn({ error: new ModelRefusedError(500, 'x', { error: { message: 'boom' } }), at: NOW - 60 * MIN });
  const fresh = await turn({ error: down503(), failureEpisode: other.episodes[0] });
  assert.equal(fresh.episodes[0].holdUntil, undefined, 'its first five minutes are its own');
  assert.match(fresh.posts[0]?.body ?? '', /isn't answering right now/, 'and the room hears that it is down');
});

test('#2854 D4 a failure that is not a model that is down keeps its three tries', async () => {
  const spent = Object.assign(down503(), { usage: { tokensIn: 10, tokensOut: 2 } });
  const late = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('headers'), { code: 'UND_ERR_HEADERS_TIMEOUT' }) });
  for (const [what, error] of [['a 500', new ModelRefusedError(500, 'x', { error: { message: 'boom' } })], ['a busy minute', new ModelRefusedError(429, 'x', { error: { message: 'Too many requests' } })], ['a call that spent something', spent], ['a call that ran out of time', late]]) {
    const { r, posts } = await turn({ error });
    assert.equal(deliveryOutcome(r, ['d']).state, 'failed', what);
    assert.notEqual(deliveryOutcome(r, ['d']).reason, 'model-held', `${what} is a try`);
    assert.doesNotMatch(posts[0].body, /on hold/, what);
  }
});

test('#2854 D5 a mention is still owed, and a private chat line waits without a word in the room', async () => {
  const m = await turn({ error: down503(), kind: 'mention' });
  assert.equal(shouldMarkAnswered(m.r), false, 'found again on the next run');
  const chat = await turn({ error: down503(), kind: 'chat' });
  assert.equal(chatOutcomeOf(chat.r), null, 'the line waits, no try used');
  assert.deepEqual(chat.posts, [], 'and the room hears nothing of a private chat');
});

// ── the real runner ──────────────────────────────────────────────────────────
function vendor() {
  let mode = 503; let calls = 0; let port = 0; let srv = null;
  const answer = (req, res) => { req.resume(); req.on('end', () => {
    calls += 1; res.setHeader('content-type', 'application/json');
    if (mode !== 'ok') { res.statusCode = mode; return res.end(JSON.stringify({ error: { message: mode === 503 ? 'not available right now' : 'boom' } })); }
    res.end(JSON.stringify({ model: 'fake', message: { role: 'assistant', content: 'REPLY: Back, and I read it.' }, done: true, done_reason: 'stop', prompt_eval_count: 40, eval_count: 9 }));
  }); };
  const open = () => new Promise((ok) => { srv = http.createServer(answer); srv.listen(port, '127.0.0.1', () => { port = srv.address().port; ok(); }); });
  const close = () => new Promise((ok) => { srv.closeAllConnections(); srv.close(ok); });
  return { open, close, set: (m) => { mode = m; }, calls: () => calls, url: () => `http://127.0.0.1:${port}` };
}
async function world(fn) {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = vendor(); await v.open();
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'down2854-seam-'));
  const stateFile = path.join(sdir, 'gizmo.state.json');
  const api = async (method, p, body) => { const r = await fetch(`${srv.baseUrl}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  const run = async () => {
    const r = await new Promise((ok) => { const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'gizmo'], { env: { ...process.env, SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: stateFile }, stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''; p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { out += c; }); p.on('close', (code) => ok({ code, out })); });
    assert.equal(r.code, 0, r.out); return r.out;
  };
  const say = async (body) => { const m = (await api('POST', '/api/conversations', { author: 'ada', body })).body; assert.equal((await api('POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' })).status, 201); return m.id; };
  const deliveries = async () => (await api('GET', '/api/deliveries?to=gizmo')).body.deliveries;
  const open = async () => (await api('GET', '/api/deliveries?to=gizmo&open=1')).body.deliveries;
  const mine = async () => { const r = (await api('GET', '/api/conversations?attachedTo=null&limit=500')).body; return (Array.isArray(r) ? r : r.conversations).filter((p) => p.author === 'gizmo').map((p) => p.body); };
  const state = { read: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')), write: (s) => fs.writeFileSync(stateFile, JSON.stringify(s)) };
  try {
    assert.equal((await api('POST', '/api/agents', { seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: v.url() }, residency: 'resident', contextPolicy: 'artifact-only', by: 'ada', deliveryMode: 'channel', everyMinutes: 1 })).status, 201);
    await fn({ v, run, say, deliveries, open, mine, state });
  } finally { await v.close().catch(() => {}); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
}
const claims = (d) => d.events.filter((e) => e.state === 'claimed' || e.state === 'runner-claimed').length;

test('#2854 D6 SEAM — five failed tries, by a 503 and by a closed port, and both messages are still answered', { timeout: 120000 }, () => world(async ({ v, run, say, deliveries, open, mine }) => {
  await say('gizmo, a question for you');
  await say('gizmo, and a second one');
  for (let i = 0; i < 3; i++) await run();
  assert.ok(v.calls() >= 3, 'CONTROL: the model was asked on each run');
  await v.close();
  for (let i = 0; i < 2; i++) await run();
  const tried = await deliveries();
  assert.deepEqual(tried.map(claims), [5, 5], 'each message was tried all five times, not given up after three');
  assert.equal((await open()).length, 2, 'both are still waiting');
  const heard = await mine();
  assert.equal(heard.length, 1, `the room heard about the outage once: ${heard.join(' | ')}`);
  assert.match(heard[0], /^⏸ .*isn't answering right now/);
  v.set('ok'); await v.open();
  await run();
  assert.equal((await open()).length, 0, 'answered when the model came back');
  const said = await mine();
  assert.equal(said.filter((b) => /^✅ .*work again/.test(b)).length, 1, 'and it said so once');
  assert.equal(said.filter((b) => b === 'Back, and I read it.').length, 1);
}));

test('#2854 D7 SEAM — a long outage: nothing is called or claimed between tries, a try takes one message, and the rest come together after', { timeout: 120000 }, () => world(async ({ v, run, say, deliveries, open, state }) => {
  for (const b of ['gizmo, one', 'gizmo, two', 'gizmo, three']) await say(b);
  await run();
  const back = (s, ms) => ({ ...s, failureEpisode: { ...s.failureEpisode, since: new Date(Date.parse(s.failureEpisode.since) - ms).toISOString() } });
  state.write(back(state.read(), 6 * MIN));   // the outage began six minutes ago
  await run();
  const calls = v.calls(); const before = (await deliveries()).map(claims);
  assert.ok(Date.parse(state.read().failureEpisode.holdUntil) > Date.now(), 'now it waits between tries');
  v.set('ok');
  assert.match(await run(), /on hold until .*the model isn't answering/);
  assert.deepEqual([v.calls(), (await deliveries()).map(claims)], [calls, before], 'nothing was called or claimed');
  v.set(503);
  const stepOver = () => { const s = state.read(); state.write({ ...s, failureEpisode: { ...s.failureEpisode, holdUntil: new Date(Date.now() - 1000).toISOString() } }); };
  stepOver();
  await run();
  const sum = (xs) => xs.reduce((a, b) => a + b, 0);
  assert.equal(sum((await deliveries()).map(claims)) - sum(before), 1, 'the next try took one message of three');
  assert.equal((await open()).length, 3, 'and all three still wait');
  // the model is back: the first try that works takes one, and the next run takes all the rest in one turn
  v.set('ok'); stepOver();
  await run();
  assert.equal((await open()).length, 2, 'the try that worked answered one');
  const callsThen = v.calls();
  await run();
  assert.equal((await open()).length, 0, 'the rest were handed over together');
  assert.equal(v.calls() - callsThen, 1, 'in one turn');
}));

test('#2854 D8 SEAM CONTROL — a model that answers 500 still closes the message after three tries', { timeout: 120000 }, () => world(async ({ v, run, say, open }) => {
  v.set(500);
  await say('gizmo, a question for you');
  for (let i = 0; i < 2; i++) { await run(); assert.equal((await open()).length, 1, `open after try ${i + 1}`); }
  await run();
  assert.equal((await open()).length, 0, 'closed after the third');
}));
