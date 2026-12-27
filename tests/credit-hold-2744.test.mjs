/**
 * #2744 — when a guest's model account has no credit left (a 402), messages to the seat WAIT, as they do for a used-up plan
 * (#2688), instead of being tried once and dropped for good (#2169's fail-fast, which this card replaces for 402).
 *
 *   C1  (done-when 1) a 402 holds: the delivery stays open (`model-held`), the room gets ONE line saying the credit is used
 *       up, naming no reset time, and saying what ends the wait: an hourly try, so it is back within an hour of credit
 *   C2  (done-when 2) SEAM — the real runner: held at a 402 with two messages waiting, nothing used up; once credit is back,
 *       the hourly try answers one (#2688's rule while a hold stands) and the next run the rest. Nothing is dropped
 *   C3  (done-when 3) a 402 on a chat-box message: the chat line waits, and the room still gets its one line
 *   C4  (done-when 4) with a backup set, a 402 still goes to the backup (#2695's rule, unchanged)
 *   C5  (done-when 5) a refused key (401/403), a bad request (400) and a missing model (404) are not holds: still final
 *   C6  (done-when 6) the guest's chat page shows the hold for a 402, in the credit's own words
 *   C8  (done-when 8) in the asks list, a message waiting on a hold says so; "never reached you" is only for one dropped;
 *       one given up after two dead wakes (#2475) reached the seat, so it says "no answer was recorded"
 *   (done-when 7, the rows for 1-3 failing on the old code, is shown by running them against it, not by a row)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { guestOnce, deliveryOutcome } from '../core/guest-loop.mjs';
import { chatOutcomeOf } from '../core/guest-chat.mjs';
import { ModelRefusedError } from '../core/model-adapter.mjs';
import { isOpenDelivery } from '../core/delivery.mjs';
import { planHoldFromError, planHoldFromCall, PLAN_HOLD_STEP_MS } from '../core/plan-hold.mjs';
import { backupDecision } from '../core/backup-model.mjs';
import { seatStatus } from '../core/seat-chat-view.mjs';
import { askDeliveryStatus } from '../core/board-tools.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const NOW = Date.parse('2026-12-27T13:37:00.000Z');
const NO_CREDIT = 'Insufficient credits. Add more using https://provider.test/credits';
const refusal = (status, message) => new ModelRefusedError(status, 'refused', { error: { message } });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2744-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
let n = 0;
const agent = { seatKey: 'gizmo', name: 'Gizmo', systemPrompt: 'answer', model: { model: 'm', protocol: 'openai-completions', baseUrl: 'http://provider.test' } };
const wakeOf = (kind = 'channel') => ({ kind, id: `w${++n}`, author: 'bo', body: 'hello room', createdAt: '2026-12-27T13:30:00Z', deliveries: [`d${n}`], ...(kind === 'chat' ? { messages: [{ id: `c${n}`, body: 'a note in my chat box' }] } : {}) });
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
const noCredit = async () => { throw refusal(402, NO_CREDIT); };

test('#2744 C1 a 402 holds: the delivery stays open, and one line says the credit is used up and what ends the wait', async () => {
  const hold = planHoldFromError(refusal(402, NO_CREDIT), NOW);
  assert.ok(hold, 'a 402 is a hold');
  assert.equal(hold.until, new Date(NOW + PLAN_HOLD_STEP_MS).toISOString(), 'one step: tried again within the hour');
  assert.equal(hold.resetAround, null, 'no reset time: credit has none');
  const { r, posts, episodes } = await turn({ callModel: noCredit });
  assert.equal(r.held, true);
  assert.equal(deliveryOutcome(r, ['d']).reason, 'model-held', 'not fail-fast');
  const after = { state: 'failed', events: [{ state: 'offered' }, { state: 'claimed' }, { state: 'turn-started' }, { state: 'failed', reason: 'model-held' }] };
  assert.equal(isOpenDelivery(after), true, 'the delivery stays open');
  assert.equal(posts.length, 1, `one line: ${JSON.stringify(posts.map((p) => p.body))}`);
  const line = posts[0].body;
  assert.match(line, /credit/i, 'it says the credit is used up');
  assert.doesNotMatch(line, /plan is used up/i, 'not the plan\'s words');
  assert.doesNotMatch(line, /resets? around|don't know when it resets/i, 'no reset time, and no pretending there is one');
  assert.match(line, /every hour/i, 'the hourly try');
  assert.match(line, /within an hour of (the )?credit being added/i, 'what ends the wait');
  assert.match(line, /none is lost/i);
  assert.doesNotMatch(line, /@/, 'wakes nobody');
  assert.equal(episodes[0].holdUntil, hold.until);
  // the hourly try that is refused again says nothing new
  const again = await turn({ callModel: noCredit, failureEpisode: episodes[0] });
  assert.equal(again.r.held, true); assert.equal(again.posts.length, 0, 'said once');
});

test('#2744 C3 a 402 on a chat-box message: the chat line waits, and the room still gets its one line', async () => {
  const { r, posts } = await turn({ callModel: noCredit, kind: 'chat' });
  assert.equal(r.held, true);
  assert.equal(chatOutcomeOf(r), null, 'the chat line waits: no outcome, so it is not used up');
  assert.equal(posts.length, 1, `the room's one line goes out from the chat door too: ${JSON.stringify(posts)}`);
  assert.match(posts[0].body, /credit/i);
  assert.equal(posts[0].chat, undefined, 'to the room, not into the chat');
  // CONTROL: an ordinary chat failure still says nothing in the room (#2660)
  const plain = await turn({ callModel: async () => { throw refusal(500, 'boom'); }, kind: 'chat' });
  assert.equal(plain.posts.length, 0);
});

test('#2744 C4 with a backup set, a 402 still goes to the backup', () => {
  const d = backupDecision(refusal(402, NO_CREDIT), NOW);
  assert.equal(d.use, true); assert.equal(d.why, 'its credit is used up');
});

test('#2744 C5 a refused key, a bad request and a missing model are not holds: still final', async () => {
  for (const s of [401, 403, 400, 404]) {
    assert.equal(planHoldFromError(refusal(s, NO_CREDIT), NOW), null, `${s} with credit words is still no hold`);
    const { r } = await turn({ callModel: async () => { throw refusal(s, 'no'); } });
    assert.equal(r.held, undefined, `${s} is not held`);
    const out = deliveryOutcome(r, ['d']);
    assert.equal(out.reason, 'fail-fast', `${s} stays final`);
    assert.equal(isOpenDelivery({ state: 'failed', events: [{ state: 'claimed' }, { state: 'failed', reason: out.reason }] }), false);
  }
});

test('#2744 C6 the guest\'s chat page shows the hold for a 402, in the credit\'s own words', () => {
  const row = { ok: false, at: new Date(NOW).toISOString(), error: `model provider refused (402): refused — provider said: ${NO_CREDIT}` };
  const hold = planHoldFromCall(row, NOW + 5 * 60_000);
  assert.ok(hold, 'the page reads a hold from the 402 row');
  assert.equal(hold.resetAround, null);
  const s = seatStatus({ lastCall: row, now: NOW + 5 * 60_000 });
  assert.equal(s.state, 'on-hold');
  assert.match(s.text, /credit/i); assert.doesNotMatch(s.text, /plan is used up/i);
  assert.match(s.text, /every hour|within an hour/i);
  assert.match(s.text, /Messages here wait and none is lost/);
  // CONTROL: the plan's own words are unchanged
  const plan = seatStatus({ lastCall: { ...row, error: 'model provider refused (429): rate limited — provider said: Weekly limit reached' }, now: NOW });
  assert.match(plan.text, /model plan is used up/);
});

test('#2744 C8 in the asks list, a message waiting on a hold says so; "never reached you" is only for one dropped', () => {
  const ev = (...xs) => xs.map((x) => (typeof x === 'string' ? { state: x } : x));
  const held = { state: 'failed', events: ev('offered', 'claimed', 'turn-started', { state: 'failed', reason: 'model-held' }) };
  const dropped = { state: 'failed', events: ev('offered', 'claimed', { state: 'failed', reason: 'fail-fast' }) };
  const open = { state: 'offered', events: ev('offered') };
  assert.match(askDeliveryStatus([held]), /^waiting/, 'held is still waiting');
  assert.match(askDeliveryStatus([held]), /hold/, 'and says it is on hold, so it is not read as plainly waiting');
  assert.equal(askDeliveryStatus([dropped]), 'never reached you');
  // review of c84b906b: given up after two dead wakes (#2475) it DID reach the seat; no answer was recorded
  const givenUp = { state: 'failed', events: ev('offered', 'claimed', 'turn-started', { state: 'failed', reason: 'runner-ended' }, 'claimed', 'turn-started', { state: 'failed', reason: 'not-recovered' }) };
  assert.equal(askDeliveryStatus([givenUp]), 'no answer was recorded');
  assert.equal(askDeliveryStatus([open]), 'waiting');
  assert.equal(askDeliveryStatus([]), 'not sent to you as a delivery');
});

// ── C2, the real runner ─────────────────────────────────────────────────────
function vendor() {
  const calls = []; let mode = 'no-credit';
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push(raw);
      res.setHeader('content-type', 'application/json');
      if (mode === 'no-credit') { res.statusCode = 402; return res.end(JSON.stringify({ error: { message: NO_CREDIT } })); }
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

test('#2744 C2 SEAM — the real runner holds at a 402, drops nothing, and answers everything once credit is back', { timeout: 120000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2744-seam-'));
  const stateFile = path.join(sdir, 'gizmo.state.json');
  const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: stateFile };
  try {
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: v.baseUrl },
      residency: 'resident', contextPolicy: 'artifact-only', by: 'ada', deliveryMode: 'channel', everyMinutes: 1,
    })).status, 201);
    for (const body of ['gizmo, the first question', 'gizmo, the second question']) {
      const m = (await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body })).body;
      assert.equal((await api(srv.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' })).status, 201);
      await new Promise((r) => setTimeout(r, 20));
    }
    const all = async () => (await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo&all=1')).body.deliveries;
    const open = async () => (await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo&open=1')).body.deliveries;
    const mine = async () => { const r = await api(srv.baseUrl, 'GET', '/api/conversations?limit=500'); return (Array.isArray(r.body) ? r.body : r.body.conversations).filter((p) => p.author === 'gizmo'); };

    const r1 = await runOnce(env);
    assert.equal(r1.code, 0, r1.err + r1.out);
    assert.equal((await open()).length, 2, `both messages still open after the 402 — ${r1.out}${r1.err}`);
    for (const d of await all()) assert.notEqual(d.events.at(-1).reason, 'fail-fast', 'nothing is dropped as fail-fast');
    assert.equal((await mine()).filter((p) => /credit/i.test(p.body)).length, 1, 'one line in the room');
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.ok(Date.parse(st.failureEpisode?.holdUntil) > Date.now(), 'on hold in the state file');

    // credit is added; the step is over. The hourly try answers one (a hold still stands), the next run the rest.
    fs.writeFileSync(stateFile, JSON.stringify({ ...st, failureEpisode: { ...st.failureEpisode, holdUntil: new Date(Date.now() - 1000).toISOString() } }));
    v.set('ok');
    for (let i = 0; i < 3 && (await open()).length; i++) { const r = await runOnce(env); assert.equal(r.code, 0, r.err + r.out); }
    assert.equal((await open()).length, 0, 'everything was answered');
    for (const d of await all()) assert.equal(d.events.at(-1).state, 'published', `answered, not dropped: ${JSON.stringify(d.events.map((e) => [e.state, e.reason]))}`);
    assert.ok((await mine()).some((p) => /work again/.test(p.body)), 'the recovery line');
  } finally { await v.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
});
