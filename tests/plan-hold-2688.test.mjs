/**
 * #2688 — when a guest's model plan runs out, messages to the seat wait instead of being used up.
 *
 * 2026-12-26 07:12:19Z: a weekly plan limit answered every call with a 429 whose words said when it resets ("usage limit
 * reached (weekly, resets in 1d 16h)"). The runner read it as a busy minute: each room post was tried three times, a minute
 * apart, and then closed for good, so 40 hours of posts would be gone before the plan came back.
 *
 * The rule (the card's done-when, as amended by its PO in 8bffc816):
 *   - a 429 that says it is a used-up limit puts the seat ON HOLD for one step: the sooner of the named reset and one hour.
 *     Then one try; refused again, hold again. A step is short so a plan switched back on mid-hold is noticed within the hour
 *   - nothing is used up: the refused turn, and every try that is refused again, records `model-held`, which is not a try
 *   - a plain 429 (no limit named) keeps today's short retry
 *   - the named reset is only for telling people, said as "around"; one that can't be read is "I don't know when it resets"
 *   - one line when the hold starts, and the existing recovery line when calls work again
 *
 *   P1  reading the refusal: a used-up limit with a named reset → a one-hour step, the reset kept for telling
 *   P2  a reset sooner than an hour is the step
 *   P3  a plain 429 is not a hold; neither is any other status
 *   P4  a used-up limit with no readable time is a hold that says it doesn't know when
 *   P5  a hostile or absurd time costs one step at most, and is not repeated as "around"
 *   P6  the turn that hits the limit: held, one line that says so, and an episode carrying the step
 *   P7  a renewed hold in the same episode says nothing new; the first success says the calls work again
 *   P8  `model-held` is not a try: a delivery refused that way any number of times stays open; a plain failure still closes
 *   P9  a held mention is still owed, and a held chat line waits
 *   P10 SEAM — the REAL runner: a 429 at the limit leaves the delivery open, the next run before the step ends calls
 *       nothing and claims nothing, and the run after it answers and says the calls work again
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
import { isOpenDelivery } from '../core/delivery.mjs';
import { planHoldFromError, planHoldActive, PLAN_HOLD_STEP_MS } from '../core/plan-hold.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const NOW = Date.parse('2026-12-26T07:12:19.000Z');
const LIMIT = 'Plan usage limit reached (weekly, resets in 1d 16h)';
const refusal = (status, message) => new ModelRefusedError(status, 'rate limited', { error: { message } });
const HOUR = 3600_000;

test('#2688 P1 a used-up limit with a named reset is a one-hour step; the reset is kept only to tell people', () => {
  const h = planHoldFromError(refusal(429, LIMIT), NOW);
  assert.equal(PLAN_HOLD_STEP_MS, HOUR);
  assert.equal(h.until, new Date(NOW + HOUR).toISOString(), 'the step is an hour, not the 40 hours to the reset');
  assert.equal(h.resetAround, new Date(NOW + 40 * HOUR).toISOString(), '1d 16h from the refusal');
});

test('#2688 P2 a reset sooner than an hour is the step itself', () => {
  const h = planHoldFromError(refusal(429, 'Usage limit reached for this plan; resets in 20 minutes'), NOW);
  assert.equal(h.until, new Date(NOW + 20 * 60_000).toISOString());
  const g = planHoldFromError(refusal(429, 'usage limit reached, try again in 2h 30m'), NOW);
  assert.equal(g.until, new Date(NOW + HOUR).toISOString());
  assert.equal(g.resetAround, new Date(NOW + 2.5 * HOUR).toISOString());
});

test('#2688 P3 a plain 429, or any other status, is not a hold (today\'s short retry stands)', () => {
  assert.equal(planHoldFromError(refusal(429, 'Too many requests'), NOW), null, 'a busy minute');
  assert.equal(planHoldFromError(refusal(429, 'rate limited, try again in 10 seconds'), NOW), null, 'a short wait named with no limit is still a busy minute');
  // review 9cd26fad: providers' busy-minute words, which must not become an hour
  for (const busy of ['Rate limit exceeded', 'Rate limit reached for requests', 'rate limit exceeded: free-models-per-min', 'Resource has been exhausted (e.g. check quota)']) {
    assert.equal(planHoldFromError(refusal(429, busy), NOW), null, busy);
  }
  assert.ok(planHoldFromError(refusal(429, 'You exceeded your current quota, please check your plan'), NOW), 'an exceeded quota on the plan is a hold');
  assert.ok(planHoldFromError(refusal(429, 'Rate limit reached: weekly usage limit used, resets in 2d'), NOW), 'a used-up message that also says "rate limit" still holds');
  // review 967850cd: the GENERAL words hold only with a named reset more than 10 minutes away
  for (const busy of ['Rate-limit exceeded', 'Request limit exceeded, slow down', 'Concurrency limit reached', 'Tokens per minute limit reached', 'Request limit exceeded, retry in 30 seconds', 'Concurrency limit reached, try again in 10 minutes']) {
    assert.equal(planHoldFromError(refusal(429, busy), NOW), null, busy);
  }
  assert.ok(planHoldFromError(refusal(429, 'Limit reached, resets in 3h'), NOW), 'a general word with a far reset holds');
  assert.ok(planHoldFromError(refusal(429, 'Weekly limit reached'), NOW), 'a specific word holds with no time');
  // #2744 replaced #2169's rule for 402: no credit left is a hold too (kind 'credit'); its rows are in credit-hold-2744
  assert.equal(planHoldFromError(refusal(402, LIMIT), NOW)?.kind, 'credit', '402 is a credit hold (#2744), not the plan\'s');
  assert.equal(planHoldFromError(refusal(503, LIMIT), NOW), null);
  const e = new Error('fetch failed'); e.code = 'ECONNREFUSED';
  assert.equal(planHoldFromError(e, NOW), null);
  assert.equal(planHoldFromError(null, NOW), null);
});

test('#2688 P4 a used-up limit with no time it can read is a hold that says it doesn\'t know when it resets', () => {
  const h = planHoldFromError(refusal(429, 'Monthly usage limit reached for your plan'), NOW);
  assert.equal(h.until, new Date(NOW + HOUR).toISOString());
  assert.equal(h.resetAround, null);
});

test('#2688 P5 a hostile or absurd reset costs one step at most, and is never repeated as "around"', () => {
  for (const said of ['usage limit reached, resets in 99999d', 'usage limit reached, resets in -5h', 'usage limit reached, resets in 0m']) {
    const h = planHoldFromError(refusal(429, said), NOW);
    assert.ok(h, said);
    assert.ok(Date.parse(h.until) - NOW <= HOUR && Date.parse(h.until) > NOW, `${said}: the step stays inside an hour (${h.until})`);
    assert.equal(h.resetAround, null, `${said}: not a time worth telling`);
  }
  assert.equal(planHoldActive({ holdUntil: new Date(NOW + 10 * 60_000).toISOString() }, NOW), true);
  assert.equal(planHoldActive({ holdUntil: new Date(NOW - 1).toISOString() }, NOW), false, 'a step that ended is over');
  assert.equal(planHoldActive({ holdUntil: new Date(NOW + 5 * HOUR).toISOString() }, NOW), false, 'a step longer than an hour (a hand-edited or old file) is not obeyed');
  assert.equal(planHoldActive({ holdUntil: 'soon' }, NOW), false);
  assert.equal(planHoldActive(null, NOW), false);
});

// ── the turn ─────────────────────────────────────────────────────────────────
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ph2688-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const agent = { seatKey: 'gizmo', name: 'Gizmo', systemPrompt: 'answer', model: { model: 'm', protocol: 'openai-completions', baseUrl: 'http://provider.test' } };
const wakeOf = (kind = 'channel') => ({ kind, id: `w${++n}`, author: 'bo', body: 'hello room', createdAt: '2026-12-26T07:00:00Z', deliveries: [`d${n}`] });
async function turn({ callModel, failureEpisode = null, kind = 'channel' }) {
  const posts = []; const episodes = [];
  const r = await guestOnce({
    agent, wake: wakeOf(kind), callModel, failureEpisode, now: () => new Date(NOW).toISOString(),
    onFailureEpisode: async (ep) => { episodes.push(ep); },
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
    ledgerFile: path.join(dir, `ledger-${n}.jsonl`),
  });
  return { r, posts, episodes };
}
const atLimit = async () => { throw refusal(429, LIMIT); };
const ok = async () => ({ text: 'hi there', stopReason: 'stop', usage: null });

test('#2688 P6 the turn that hits the limit is held, says so once, and records the step on the episode', async () => {
  const { r, posts, episodes } = await turn({ callModel: atLimit });
  assert.equal(r.held, true);
  assert.equal(posts.length, 1, 'one line');
  assert.match(posts[0].body, /on hold/i);
  assert.match(posts[0].body, /around/i, 'the reset is said as approximate');
  assert.match(posts[0].body, /in about 40 hours/, 'and how far off, so nobody does sums');
  assert.match(posts[0].body, /none (is|are) (lost|used up)/i, 'it says nothing is lost');
  assert.doesNotMatch(posts[0].body, /@/, 'the line wakes nobody');
  assert.equal(episodes[0].holdUntil, new Date(NOW + HOUR).toISOString());
  assert.equal(episodes[0].resetAround, new Date(NOW + 40 * HOUR).toISOString());
  assert.deepEqual(deliveryOutcome(r, ['d1']).reason, 'model-held');
  // control: a plain 429 is not held, and its outcome is today's failure
  const plain = await turn({ callModel: async () => { throw refusal(429, 'Too many requests'); } });
  assert.equal(plain.r.held, undefined);
  assert.notEqual(deliveryOutcome(plain.r, ['d']).reason, 'model-held');
});

test('#2688 P7 a renewed hold in the same episode says nothing new; the first success says the calls work again', async () => {
  const first = await turn({ callModel: atLimit });
  const again = await turn({ callModel: atLimit, failureEpisode: first.episodes[0] });
  assert.equal(again.r.held, true);
  assert.equal(again.posts.length, 0, 'the hourly try that is refused again posts nothing');
  assert.equal(again.episodes[0].holdUntil, new Date(NOW + HOUR).toISOString(), 'the step is renewed');
  const back = await turn({ callModel: ok, failureEpisode: again.episodes[0] });
  assert.equal(back.posts.filter((p) => /work again/.test(p.body)).length, 1, 'one recovery line');
  assert.deepEqual(back.episodes, [null], 'the episode, and with it the hold, is cleared');
});

test('#2688 P8 `model-held` is not a try: held any number of times stays open; plain failures still close at three', () => {
  const ev = (state, extra = {}) => ({ state, at: '2026-12-26T07:00:00Z', ...extra });
  const held = { state: 'failed', events: [ev('offered')] };
  for (let i = 0; i < 6; i++) held.events.push(ev('claimed'), ev('turn-started'), ev('failed', { reason: 'model-held' }));
  assert.equal(isOpenDelivery(held), true, 'six held tries, still open');
  const plain = { state: 'failed', events: [ev('offered')] };
  for (let i = 0; i < 3; i++) plain.events.push(ev('claimed'), ev('turn-started'), ev('failed'));
  assert.equal(isOpenDelivery(plain), false, 'CONTROL: three real tries close it');
  const mixed = { state: 'failed', events: [ev('offered'), ev('claimed'), ev('failed', { reason: 'model-held' }), ev('claimed'), ev('failed'), ev('claimed'), ev('failed', { reason: 'model-held' }), ev('claimed'), ev('failed')] };
  assert.equal(isOpenDelivery(mixed), true, 'two real tries of three');
  mixed.events.push(ev('claimed'), ev('failed'));
  assert.equal(isOpenDelivery(mixed), false, 'the third real try closes it');
});

test('#2688 P9 a held mention is still owed, and a held chat line waits', async () => {
  const m = await turn({ callModel: atLimit, kind: 'mention' });
  assert.equal(m.r.held, true);
  assert.equal(shouldMarkAnswered(m.r), false, 'the mention is found again after the hold');
  const plain = await turn({ callModel: async () => { throw refusal(500, 'boom'); }, kind: 'mention' });
  assert.equal(shouldMarkAnswered(plain.r), true, 'CONTROL: an ordinary failure still settles the mention (#1254)');
  assert.equal(chatOutcomeOf({ posted: false, reason: 'model-failed', held: true }), null);
});

// ── P10, the real runner ─────────────────────────────────────────────────────
function vendor() {
  const calls = []; let mode = 'limit';
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push(raw);
      res.setHeader('content-type', 'application/json');
      if (mode === 'limit') { res.statusCode = 429; return res.end(JSON.stringify({ error: { message: LIMIT } })); }
      res.end(JSON.stringify({ model: 'fake', message: { role: 'assistant', content: 'REPLY: Back, and I read it.' }, done: true, done_reason: 'stop', prompt_eval_count: 40, eval_count: 9 }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, set: (m) => { mode = m; }, stop: () => new Promise((r) => srv.close(r)) })));
}
async function api(base, method, p, body) {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  let parsed = null; try { parsed = await r.json(); } catch { /* none */ }
  return { status: r.status, body: parsed };
}
function runOnce(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'gizmo'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('#2688 P10 SEAM — the real runner holds at the limit, uses nothing up, and answers once the step is over', { timeout: 90000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ph2688-seam-'));
  const stateFile = path.join(sdir, 'gizmo.state.json');
  const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: stateFile };
  try {
    const c = await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: v.baseUrl },
      residency: 'resident', contextPolicy: 'artifact-only', by: 'ada', deliveryMode: 'channel', everyMinutes: 1,
    });
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const m = (await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: 'gizmo, a question for you' })).body;
    assert.equal((await api(srv.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' })).status, 201);
    const open = async () => (await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo&open=1')).body.deliveries;
    const mine = async () => { const r = await api(srv.baseUrl, 'GET', '/api/conversations?attachedTo=null&limit=500'); return (Array.isArray(r.body) ? r.body : r.body.conversations).filter((p) => p.author === 'gizmo'); };

    const r1 = await runOnce(env);
    assert.equal(r1.code, 0, r1.err + r1.out);
    assert.ok(v.calls.length >= 1, 'the model was asked');
    assert.equal((await open()).length, 1, `the refused delivery is still open — ${r1.out}${r1.err}`);
    const held = (await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo')).body.deliveries[0];
    assert.equal(held.events.at(-1).reason, 'model-held');
    const lines = await mine();
    assert.equal(lines.length, 1, 'one line in the room');
    assert.match(lines[0].body, /on hold/i);
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.ok(Date.parse(st.failureEpisode?.holdUntil) > Date.now(), `the step is in the state file: ${JSON.stringify(st.failureEpisode)}`);

    // before the step ends: nothing is called, nothing claimed
    const before = v.calls.length;
    const r2 = await runOnce(env);
    assert.equal(r2.code, 0, r2.err + r2.out);
    assert.equal(v.calls.length, before, `no model call while on hold — ${r2.out}`);
    assert.match(r2.out + r2.err, /on hold/i);
    assert.equal((await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo')).body.deliveries[0].events.length, held.events.length, 'nothing claimed while on hold');

    // the step is over and the plan works again
    fs.writeFileSync(stateFile, JSON.stringify({ ...st, failureEpisode: { ...st.failureEpisode, holdUntil: new Date(Date.now() - 1000).toISOString() } }));
    v.set('ok');
    const r3 = await runOnce(env);
    assert.equal(r3.code, 0, r3.err + r3.out);
    assert.equal((await open()).length, 0, `answered — ${r3.out}${r3.err}`);
    const after = await mine();
    assert.ok(after.some((p) => /work again/.test(p.body)), 'the recovery line');
    assert.ok(after.some((p) => p.body === 'Back, and I read it.'), 'the answer');
  } finally { await v.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
});

// ── P11, the chat page ──────────────────────────────────────────────────────
import { planHoldFromCall } from '../core/plan-hold.mjs';
import { seatStatus } from '../core/seat-chat-view.mjs';

test('#2688 P11 the guest\'s chat page says it is on hold, until around when, and that messages there wait', () => {
  // the shape of a real refused row on the live board (12-26 08:29Z), with the provider's words made generic
  const row = { ok: false, at: '2026-12-26T08:29:25.893Z', error: `model provider refused (429): rate limited — provider said: ${LIMIT}` };
  const t = Date.parse(row.at);
  assert.deepEqual(planHoldFromCall(row, t + 5 * 60_000), { resetAround: new Date(t + 40 * HOUR).toISOString(), kind: 'plan' });   // #2744: and which kind
  const s = seatStatus({ lastCall: row, now: t + 5 * 60_000, fmt: (x) => `<${x}>` });
  assert.equal(s.state, 'on-hold');
  assert.match(s.text, /^On hold until around </);
  assert.match(s.text, /Messages here wait and none is lost/);
  // the step plus a tick has passed with no newer row: the runner stopped, so no hold is claimed
  assert.equal(planHoldFromCall(row, t + HOUR + 11 * 60_000), null);
  assert.equal(seatStatus({ lastCall: row, now: t + 2 * HOUR }).state, 'idle');
  // a working turn outranks the hold; a call that worked, or a plain busy refusal, is no hold
  assert.equal(seatStatus({ lastCall: row, now: t, deliveries: [{ state: 'turn-started' }] }).state, 'working');
  assert.equal(planHoldFromCall({ ...row, ok: true }, t), null);
  assert.equal(planHoldFromCall({ ...row, error: 'model provider refused (429): rate limited — provider said: Too many requests' }, t), null);
  const unknown = seatStatus({ lastCall: { ...row, error: 'model provider refused (429): rate limited — provider said: Monthly usage limit reached' }, now: t });
  assert.match(unknown.text, /not known when it ends/);
});

test('#2688 P12 a failure that BECOMES a hold says so even inside an open episode (a busy minute came first)', async () => {
  const busy = await turn({ callModel: async () => { throw refusal(429, 'Too many requests'); } });
  assert.equal(busy.posts.length, 1, 'PRECONDITION: the busy minute opened an episode with its line');
  const held = await turn({ callModel: atLimit, failureEpisode: busy.episodes[0] });
  assert.equal(held.posts.length, 1, 'the hold line is not swallowed as a repeat of the same 429');
  assert.match(held.posts[0].body, /on hold/i);
  const renewed = await turn({ callModel: atLimit, failureEpisode: held.episodes[0] });
  assert.equal(renewed.posts.length, 0, 'a renewal of the hold says nothing new');
});
