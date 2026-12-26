/**
 * #2688 done-when 4 — coming back from a hold must not become one enormous turn, or hundreds of them.
 *
 * A channel-mode seat is handed every room post. After a 40-hour hold that is hundreds of open deliveries, and the drain
 * took them ALL into one digest: a prompt no page holds. The rule (PO, 8bffc816): what was asked of the seat goes first,
 * oldest first, in a batch its page can hold; the rest is settled together, with a count the seat is told.
 *
 *   B1  inside the batch nothing changes: every open post is shown, nothing is settled
 *   B2  over it: the asks are shown oldest first, the spare room goes to the newest other posts, and the rest is settled
 *   B3  more asks than the batch: the oldest are shown, and the others stay open, never settled
 *   B4  an ask is a post that names the seat (the board's resolved mentions, or @key) or is in a talk with it
 *   B5  the settled posts' outcome: a turn that answered settles them as `declined` / `summarized`; a turn that failed
 *       gives them the same outcome as the shown posts (a held try stays held, so nothing is used up)
 *   B6  the turn is told how many it was not shown, from when to when, and that they are settled
 *   B7  SEAM — the real runner: 30 open deliveries, 3 asks, a batch of 5: one turn, the asks and the 2 newest shown,
 *       25 settled, nothing left open, and the prompt says 25
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { planBacklog, isAskOf, settledOutcome, CHANNEL_BATCH_DEFAULT, channelBatchSize } from '../core/channel-backlog.mjs';
import { guestOnce } from '../core/guest-loop.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const at = (i) => new Date(Date.parse('2026-12-26T08:00:00Z') + i * 60_000).toISOString();
const item = (i, extra = {}) => ({ delivery: { id: `d${i}` }, post: { id: `p${i}`, author: 'ada', body: `post ${i}`, createdAt: at(i), ...extra } });
const ids = (xs) => xs.map((x) => x.post.id);

test('#2688 B1 inside the batch every open post is shown and nothing is settled', () => {
  assert.equal(CHANNEL_BATCH_DEFAULT, 40);
  const items = [item(2), item(0), item(1)];
  const p = planBacklog(items, 'gizmo', 5);
  assert.deepEqual(ids(p.shown), ['p0', 'p1', 'p2'], 'oldest first');
  assert.deepEqual(p.settled, []);
  assert.deepEqual(p.waiting, []);
});

test('#2688 B2 over the batch: asks first oldest first, then the newest others, and the rest settled', () => {
  const items = Array.from({ length: 12 }, (_, i) => item(i, i === 3 || i === 7 ? { mentions: ['gizmo'] } : {}));
  const p = planBacklog(items, 'gizmo', 5);
  assert.deepEqual(ids(p.shown), ['p3', 'p7', 'p9', 'p10', 'p11'], 'the two asks, then the three newest others, oldest first');
  assert.deepEqual(ids(p.settled), ['p0', 'p1', 'p2', 'p4', 'p5', 'p6', 'p8']);
  assert.deepEqual(p.waiting, []);
});

test('#2688 B3 more asks than the batch: the oldest are shown, the rest stay open', () => {
  const items = Array.from({ length: 10 }, (_, i) => item(i, i % 2 === 0 ? { body: `@gizmo question ${i}` } : {}));
  const p = planBacklog(items, 'gizmo', 3);
  assert.deepEqual(ids(p.shown), ['p0', 'p2', 'p4']);
  assert.deepEqual(ids(p.waiting), ['p6', 'p8'], 'asks never settled');
  assert.deepEqual(ids(p.settled), ['p1', 'p3', 'p5', 'p7', 'p9']);
});

test('#2688 B4 what counts as an ask', () => {
  assert.equal(isAskOf({ mentions: ['gizmo'], body: 'hello Gizmo' }, 'gizmo'), true, 'the board resolved the name');
  assert.equal(isAskOf({ body: 'over to @Gizmo.' }, 'gizmo'), true, '@key, any case');
  assert.equal(isAskOf({ body: 'about @gizmoid' }, 'gizmo'), false, 'not a longer key');
  assert.equal(isAskOf({ conversation: 't1', talkWith: 'gizmo', body: 'hi' }, 'gizmo'), true, 'a talk with the seat');
  assert.equal(isAskOf({ conversation: 't1', talkWith: 'bo', body: 'hi' }, 'gizmo'), false);
  assert.equal(isAskOf({ body: 'nothing for anyone' }, 'gizmo'), false);
  // review 9cd26fad: the room names a seat without the @, and a person's post is always an ask
  const who = { names: ['Gizmo', 'gz'], humans: new Set(['mira']) };
  assert.equal(isAskOf({ author: 'bo', body: 'Gizmo, would you check this?' }, 'gizmo', who), true, 'the name, no @');
  assert.equal(isAskOf({ author: 'bo', body: 'over to gz for the numbers' }, 'gizmo', who), true, 'an alias');
  assert.equal(isAskOf({ author: 'bo', body: 'the gizmos are fine' }, 'gizmo', who), false, 'not a word that contains the name');
  assert.equal(isAskOf({ author: 'Mira', body: 'anyone around?' }, 'gizmo', who), true, 'a person wrote it');
  assert.equal(isAskOf({ author: 'bo', body: 'anyone around?' }, 'gizmo', who), false, 'CONTROL: a seat\'s chatter naming nobody');
  assert.equal(channelBatchSize({ SCRUM_CHANNEL_BATCH: '7' }), 7);
  assert.equal(channelBatchSize({ SCRUM_CHANNEL_BATCH: 'lots' }), CHANNEL_BATCH_DEFAULT);
  assert.equal(channelBatchSize({}), CHANNEL_BATCH_DEFAULT);
});

test('#2688 B5 the settled posts take the turn\'s outcome: answered → summarized; failed or held → the same as the shown', () => {
  assert.deepEqual(settledOutcome({ state: 'published', reason: 'batch-ambiguous', modelCall: 'm1' }), { state: 'declined', reason: 'summarized', modelCall: 'm1' });
  assert.deepEqual(settledOutcome({ state: 'declined', reason: 'explicit' }), { state: 'declined', reason: 'summarized' });
  const held = { state: 'failed', reason: 'model-held', note: 'model-failed' };
  assert.deepEqual(settledOutcome(held), held, 'a held try leaves them open, as it leaves the shown ones');
  const failed = { state: 'failed', note: 'halted' };
  assert.deepEqual(settledOutcome(failed), failed);
});

test('#2688 B6 the turn is told how many posts it was not shown, from when to when, and that they are settled', async () => {
  let prompt = '';
  const ldir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb2688-'));
  try { await guestOnce({
    agent: { seatKey: 'gizmo', name: 'Gizmo', systemPrompt: 'answer', model: { model: 'm', protocol: 'openai-completions', baseUrl: 'http://provider.test' } },
    wake: { kind: 'channel', id: 'w', createdAt: at(30), author: null, body: '', posts: [item(29).post, item(30).post], messageIds: ['p29', 'p30'], deliveries: ['d29', 'd30'],
      summarized: { count: 25, from: at(1), to: at(28) } },
    callModel: async (_m, messages) => { prompt = messages.map((x) => x.content).join('\n'); return { text: 'ok', stopReason: 'stop', usage: null }; },
    post: async () => ({ id: 'x' }),
    ledgerFile: path.join(ldir, 'l.jsonl'),
  }); } finally { fs.rmSync(ldir, { recursive: true, force: true }); }
  assert.match(prompt, /25 other room posts/);
  assert.ok(prompt.includes(at(1)) && prompt.includes(at(28)), 'the span is named');
  assert.match(prompt, /asked you nothing/i);
});

// ── B7, the real runner ──────────────────────────────────────────────────────
function vendor() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push(raw);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: 'fake', message: { role: 'assistant', content: 'REPLY: Answered the three.' }, done: true, done_reason: 'stop', prompt_eval_count: 40, eval_count: 9 }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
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

test('#2688 B7 SEAM — 30 open deliveries with 3 asks and a batch of 5: one turn, 5 shown, 25 settled, none left open', { timeout: 90000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb2688-seam-'));
  const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(sdir, 'gizmo.state.json'), SCRUM_CHANNEL_BATCH: '5' };
  try {
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: v.baseUrl },
      residency: 'resident', contextPolicy: 'artifact-only', by: 'ada', deliveryMode: 'channel', everyMinutes: 1,
    })).status, 201);
    const asks = new Set([4, 11, 20]);
    for (let i = 0; i < 30; i++) {
      const m = (await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: asks.has(i) ? `@gizmo question ${i}` : `room chatter ${i}` })).body;
      assert.equal((await api(srv.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' })).status, 201);
    }
    const r = await runOnce(env);
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(v.calls.length, 1, `one turn — ${r.out}${r.err}`);
    const prompt = v.calls[0];
    for (const i of asks) assert.ok(prompt.includes(`question ${i}`), `ask ${i} is shown`);
    for (const i of [28, 29]) assert.ok(prompt.includes(`room chatter ${i}`), `the newest other post ${i} is shown`);
    assert.ok(!prompt.includes('room chatter 27'), 'an older post is not shown');
    assert.match(prompt, /25 other room posts/);
    const all = (await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo')).body.deliveries;
    const last = all.map((d) => [d.events.at(-1).state, d.events.at(-1).reason ?? null].join('/'));
    assert.equal(last.filter((s) => s === 'declined/summarized').length, 25, JSON.stringify(last));
    assert.equal(last.filter((s) => s.startsWith('published')).length, 5);
    assert.equal((await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo&open=1')).body.deliveries.length, 0);
  } finally { await v.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
});

test('#2688 B8 SEAM — more asks than the batch: the oldest are answered, the others stay open and unclaimed for the next turn', { timeout: 90000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb2688-seam8-'));
  const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(sdir, 'gizmo.state.json'), SCRUM_CHANNEL_BATCH: '5' };
  try {
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: v.baseUrl },
      residency: 'resident', contextPolicy: 'artifact-only', by: 'ada', deliveryMode: 'channel', everyMinutes: 1,
    })).status, 201);
    for (let i = 0; i < 8; i++) {
      const m = (await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: `@gizmo question ${i}` })).body;
      assert.equal((await api(srv.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' })).status, 201);
    }
    const r = await runOnce(env);
    assert.equal(r.code, 0, r.err + r.out);
    for (const i of [0, 1, 2, 3, 4]) assert.ok(v.calls[0].includes(`question ${i}`), `ask ${i} answered`);
    for (const i of [5, 6, 7]) assert.ok(!v.calls[0].includes(`question ${i}`), `ask ${i} waits`);
    const open = (await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo&open=1')).body.deliveries;
    assert.equal(open.length, 3, 'three asks still open');
    assert.ok(open.every((d) => d.events.length === 1), `never claimed: ${JSON.stringify(open.map((d) => d.events.map((e) => e.state)))}`);
    const r2 = await runOnce(env);
    assert.equal(r2.code, 0, r2.err + r2.out);
    for (const i of [5, 6, 7]) assert.ok(v.calls[1].includes(`question ${i}`), `ask ${i} answered on the next turn`);
  } finally { await v.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
});

test('#2688 B9 SEAM — while a hold stands, the hourly try claims ONE delivery, the newest, and leaves the rest untouched', { timeout: 90000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const calls = [];
  const limit = await new Promise((resolve) => { const s2 = http.createServer((req, res) => { let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => { calls.push(raw); res.statusCode = 429; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ error: { message: 'Plan usage limit reached (weekly, resets in 1d 16h)' } })); }); }); s2.listen(0, '127.0.0.1', () => resolve({ baseUrl: `http://127.0.0.1:${s2.address().port}`, stop: () => new Promise((r) => s2.close(r)) })); });
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb2688-probe-'));
  const stateFile = path.join(sdir, 'gizmo.state.json');
  // a hold whose step has ended, never cleared by a call that worked
  fs.writeFileSync(stateFile, JSON.stringify({ failureEpisode: { provider: 'x', code: '429', since: new Date(Date.now() - 2 * 3600_000).toISOString(), withheld: 3, holdUntil: new Date(Date.now() - 1000).toISOString(), resetAround: null } }));
  const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: stateFile };
  try {
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: limit.baseUrl },
      residency: 'resident', contextPolicy: 'artifact-only', by: 'ada', deliveryMode: 'channel', everyMinutes: 1,
    })).status, 201);
    const ids = [];
    for (let i = 0; i < 4; i++) {
      const m = (await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: `post ${i}` })).body;
      const d = (await api(srv.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' })).body;
      ids.push(d.id);
    }
    const r = await runOnce(env);
    assert.equal(r.code, 0, r.err + r.out);
    const all = (await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo')).body.deliveries;
    const touched = all.filter((d) => d.events.length > 1);
    assert.equal(touched.length, 1, `one delivery claimed — ${r.out}${r.err}`);
    assert.equal(touched[0].id, ids.at(-1), 'the newest');
    assert.equal(touched[0].events.at(-1).reason, 'model-held');
    assert.equal((await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo&open=1')).body.deliveries.length, 4, 'all four still open');
  } finally { await limit.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
});

test('#2688 B10 never settle what could not be judged: an unread post waits; with no roster nothing is settled', () => {
  const ids = (xs) => xs.map((x) => x.delivery.id);
  // review 967850cd: a read that failed leaves only a placeholder, which must not be settled unseen
  const items = Array.from({ length: 12 }, (_, i) => item(i));
  items[2] = { delivery: { id: 'd2' }, post: { id: 'p2', createdAt: at(2) }, unread: true };
  const p = planBacklog(items, 'gizmo', 5, { names: ['Gizmo'], humans: new Set() });
  assert.ok(!ids(p.settled).includes('d2') && !ids(p.shown).includes('d2'), 'the unread post is neither settled nor shown');
  assert.ok(ids(p.waiting).includes('d2'), 'it waits for a later turn');
  assert.equal(p.settled.length, 6, 'CONTROL: the readable rest is still settled (12 - 5 shown - 1 unread)');
  // with the roster unreadable, a person's open question cannot be told from chatter: settle nothing
  const q = planBacklog(Array.from({ length: 12 }, (_, i) => item(i, i === 1 ? { author: 'mira', body: 'what does everyone think?' } : {})), 'gizmo', 5, { unknown: true });
  assert.equal(q.settled.length, 0, 'nothing settled');
  assert.equal(q.shown.length, 5, 'the batch is still shown');
  assert.equal(q.waiting.length, 7, 'everything else stays open');
  assert.ok(ids(q.waiting).includes('d1'), "the person's question waits");
});

// ── B11/B12, a real failing read (adapted from the PO's review seam, 2026-12-26) ──
// A proxy in front of the board answers 503 to the reads chosen, and passes everything else through.
function refusingProxy(base, deny) {
  const srv = http.createServer(async (req, res) => {
    if (deny(req.method, req.url)) { res.statusCode = 503; res.setHeader('content-type', 'application/json'); return res.end('{"error":"busy"}'); }
    const chunks = []; for await (const c of req) chunks.push(c);
    const r = await fetch(base + req.url, { method: req.method, headers: { 'content-type': req.headers['content-type'] || 'application/json' }, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
    res.statusCode = r.status;
    for (const h of ['content-type', 'x-total-count']) if (r.headers.get(h)) res.setHeader(h, r.headers.get(h));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }) })));
}
async function backlogWorld(fn) {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb2688-fail-'));
  try {
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'gizmo', prompt: 'Be brief.', model: { model: 'fake', protocol: 'ollama-native', baseUrl: v.baseUrl },
      residency: 'resident', contextPolicy: 'artifact-only', by: 'ada', deliveryMode: 'channel', everyMinutes: 1,
    })).status, 201);
    const ids = [];
    for (let i = 0; i < 12; i++) {
      const m = (await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: `chatter ${i}` })).body;
      assert.equal((await api(srv.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' })).status, 201);
      ids.push(m.id);
    }
    await fn({ srv, v, ids, env: { SCRUM_GUEST_STATE_FILE: path.join(sdir, 'gizmo.state.json'), SCRUM_CHANNEL_BATCH: '5' } });
  } finally { await v.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
}

test('#2688 B11 SEAM — one post cannot be read: it stays open and unclaimed, and the readable rest is settled with a count', { timeout: 90000 }, () => backlogWorld(async ({ srv, v, ids, env }) => {
  const p = await refusingProxy(srv.baseUrl, (m, u) => m === 'GET' && u.startsWith(`/api/conversations/${ids[2]}`));
  try {
    const r = await runOnce({ ...env, SCRUM_BOARD_URL: p.url });
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(v.calls.length, 1, r.err + r.out);
    const open = (await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo&open=1')).body.deliveries;
    assert.deepEqual(open.map((d) => d.conversation), [ids[2]], 'only the unread post is open');
    assert.ok(!open[0].events.some((e) => /claimed/.test(e.state)), 'and it was never claimed');
    assert.match(v.calls[0], /6 other room posts/, '12 - 5 shown - 1 unread');
  } finally { await p.stop(); }
}));

test('#2688 B12 SEAM — the roster cannot be read: nothing is settled, the batch is answered, the rest stays open', { timeout: 90000 }, () => backlogWorld(async ({ srv, v, env }) => {
  const p = await refusingProxy(srv.baseUrl, (m, u) => m === 'GET' && u.startsWith('/api/roster'));
  try {
    const r = await runOnce({ ...env, SCRUM_BOARD_URL: p.url });
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(v.calls.length, 1, r.err + r.out);
    assert.equal((await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo&open=1')).body.deliveries.length, 7, 'seven stay open');
    const all = (await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo&all=1')).body.deliveries;
    assert.equal(all.filter((d) => d.events.at(-1).reason === 'summarized').length, 0, 'none settled');
    assert.doesNotMatch(v.calls[0], /other room post/);
  } finally { await p.stop(); }
}));
