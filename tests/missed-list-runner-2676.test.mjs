/**
 * #2676 — THE RUNNER HANDS missed_list THE WINDOW THE SEAT MISSED.
 *
 *   W1  WHERE THE WINDOW OPENS: where the seat last read the board (`chatReadAt`), however long ago: a gap is not capped
 *       at a day here, unlike the page's "what is new". With no read recorded, the news window's own start.
 *   R1  SEAM: the real runner, a seat granted the tool, its last read recorded hours ago. The model asks for the list; what
 *       comes back to it is the board's real answer for that window: a post written during the gap is in it, and the
 *       window starts at the recorded read, not at the page's day-back cap.
 *   R2  SEAM, TWO GAPS (gap, wake, gap, wake), with more asks than fit a quarter of the page: the first page lists some
 *       and counts the rest, and its turn records which; the second page lists none of those again and lists some that
 *       did not fit the first time (each page works through the list instead of repeating it).
 *   R3  SEAM, A GUEST THAT READS THE WHOLE ROOM (a batch of 5): after a finished turn, an ask its page listed has its
 *       delivery settled as `listed`, so the next batch never hands it over in full; an ask that did not fit stays open
 *       and is what the next batch shows. A turn that did not finish (the model failed) settles nothing as listed.
 *   R4  SEAM, THE PAGE'S BUDGET after a gap (the PO's review: the asks once took the whole news quarter and left 0 of
 *       563 changes): an 8,000 page whose earlier turns fill what is left, more asks than fit and more than 20 changes.
 *       The page shows asks AND at least 5 rows of what changed, and the whole page, tools included, is inside 8,000.
 *
 * Synthetic seats only (ada is human, pip is a guest agent).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { missedSince } from '../core/guest-chat.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

test('W1 the window opens where the seat last read the board, however long ago; with no read, at the news window', () => {
  const fallback = '2026-12-26T15:00:00.000Z';
  assert.equal(missedSince({ state: { chatReadAt: '2026-12-20T08:00:00.000Z' }, fallback }), '2026-12-20T08:00:00.000Z', 'six days back is six days back');
  assert.equal(missedSince({ state: {}, fallback }), fallback);
  assert.equal(missedSince({ state: { chatReadAt: 'not a time' }, fallback }), fallback, 'a broken record is not a time');
  assert.equal(missedSince({ state: null, fallback }), fallback);
});

async function api(base, method, p, body) {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await r.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: r.status, body: json, text };
}
// a model that asks for missed_list once, then answers
function vendor() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw); calls.push(body);
      const asked = body.messages.some((m) => m.role === 'tool');
      const message = asked
        ? { role: 'assistant', content: 'PIP-CAUGHT-UP' }
        : { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'missed_list', arguments: '{}' } }] };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message, finish_reason: asked ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
function runOnce(env, seat) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', seat], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('R1 SEAM: the real runner gives a granted missed_list the window from the seat\'s last read, and the board\'s real answer comes back', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const v = await vendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-runner-2676-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', contextPolicy: 'artifact-only', by: 'ada' })).status, 201);
    const g = await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { toolGrants: ['missed_list'], by: 'ada' });
    assert.equal(g.status, 200, g.text);
    assert.deepEqual(g.body.toolGrants, ['missed_list']);
    // the seat last read the board well over a day ago (the page's "what is new" would stop at a day back)
    const lastRead = new Date(Date.now() - 30 * 3600_000).toISOString();
    const stateFile = path.join(dir, 'pip.state.json');
    fs.writeFileSync(stateFile, JSON.stringify({ chatReadAt: lastRead }));
    const during = await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: 'DURING-THE-GAP: the room moved on' });
    assert.equal(during.status, 201);
    await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@pip are you back?' });
    const r = await runOnce({ SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: stateFile }, 'pip');
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(v.calls.length, 2, `the model asked once and then answered: ${r.err.slice(-600)}`);
    assert.deepEqual(v.calls[0].tools.map((t) => t.function.name), ['missed_list'], 'the granted tool, and only it, is offered');
    const result = v.calls[1].messages.find((m) => m.role === 'tool');
    assert.ok(result, 'the tool answered');
    assert.doesNotMatch(result.content, /not wired/i, `the runner wired the window in: ${result.content.slice(0, 300)}`);
    const out = JSON.parse(result.content);
    assert.equal(out.window.since, lastRead, 'the window starts at the recorded read, not at a day back');
    assert.ok(out.items.some((x) => x.id === during.body.id), `the post written during the gap is listed: ${result.content.slice(0, 400)}`);
  } finally { await v.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// a model that answers at once, keeping what it was shown
function plainVendor({ fail = false, reply = 'PIP-HERE' } = {}) {
  const prompts = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw); prompts.push(body.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n'));
      if (fail) { res.statusCode = 500; res.end('{"error":"down"}'); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 5 } }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ prompts, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
const listedOn = (prompt) => {
  const from = prompt.indexOf('Asked of you while you were away');
  if (from < 0) return null;
  const block = prompt.slice(from, prompt.indexOf('\n\n', from) > 0 ? prompt.indexOf('\n\n', from) : undefined);
  return [...block.matchAll(/^- \S+ \w+ ([0-9a-f-]{36}):/gm)].map((m) => m[1]);
};

test('R2 SEAM, two gaps: the second page lists none of the asks the first one listed, and lists some that did not fit', { timeout: 120000 }, async () => {
  const rosterFile = path.join(os.tmpdir(), `mlr2676-roster-${process.pid}.json`);
  fs.writeFileSync(rosterFile, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' }, pip: { name: 'Pip', glyph: 'p', color: '#c4a07c' } } }));
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_ROSTER_FILE: rosterFile } });
  const v = await plainVendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-runner2-2676-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', by: 'ada' })).status, 201);
    const g = await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { toolGrants: ['missed_list'], chatBudgetTokens: 8000, by: 'ada' });
    assert.equal(g.status, 200, g.text);
    const stateFile = path.join(dir, 'pip.state.json');
    fs.writeFileSync(stateFile, JSON.stringify({ chatReadAt: new Date(Date.now() - 6 * 3600_000).toISOString() }));
    const pad = 'a question long enough to take a real line on the page, with its context, the card it is about and what is needed';
    const gap = async (n, tag) => { for (let i = 0; i < n; i++) { const r = await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: `@pip ${tag}-${i}: ${pad}` }); assert.equal(r.status, 201, r.text); } };
    await gap(60, 'first');
    const r1 = await runOnce({ SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: stateFile }, 'pip');
    assert.equal(r1.code, 0, r1.err + r1.out);
    const first = listedOn(v.prompts.at(-1));
    assert.ok(first, `the first page has the asks block: ${r1.err.slice(-800)}`);
    assert.ok(first.length > 0 && first.length < 59, `some listed, the rest counted (${first.length})`);
    assert.match(v.prompts.at(-1), /more are not listed here/);
    const rows = (await api(srv.baseUrl, 'GET', '/api/model-calls?agent=pip&page=1&limit=5')).body.calls;
    assert.deepEqual(rows[0].wake.asksListed, first, 'the turn recorded exactly what its page listed');
    await gap(30, 'second');
    const r2 = await runOnce({ SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: stateFile }, 'pip');
    assert.equal(r2.code, 0, r2.err + r2.out);
    const second = listedOn(v.prompts.at(-1));
    assert.ok(second && second.length > 0, 'the second page lists asks');
    assert.deepEqual(second.filter((id) => first.includes(id)), [], 'nothing the first page listed comes back');
    const firstGap = new Set((await api(srv.baseUrl, 'GET', '/api/conversations?author=ada&limit=200')).body.filter((p) => /@pip first-/.test(p.body)).map((p) => p.id));
    assert.ok(second.some((id) => firstGap.has(id) && !first.includes(id)), 'and some that did not fit the first time get their line now');
    assert.ok(JSON.parse(fs.readFileSync(stateFile, 'utf8')).asksSwitchedOn, 'the runner noted the switch-on day');
  } finally { await v.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(rosterFile, { force: true }); }
});

test('R3 SEAM, a guest that reads the whole room: a listed ask is settled `listed` and never handed in full again; one that did not fit stays open', { timeout: 150000 }, async () => {
  const rosterFile = path.join(os.tmpdir(), `mlr3-2676-roster-${process.pid}.json`);
  fs.writeFileSync(rosterFile, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' }, bo: { name: 'Bo', glyph: 'b', color: '#7c7cc4' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' } } }));
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_ROSTER_FILE: rosterFile } });
  const v = await plainVendor();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-runner3-2676-'));
  const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'gizmo.state.json'), SCRUM_CHANNEL_BATCH: '5' };
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'gizmo', prompt: 'Be brief.', model, residency: 'resident', by: 'ada', deliveryMode: 'channel', everyMinutes: 1 })).status, 201);
    const g = await api(srv.baseUrl, 'PATCH', '/api/agents/gizmo', { toolGrants: ['missed_list'], chatBudgetTokens: 8000, by: 'ada' });
    assert.equal(g.status, 200, g.text);
    const pad = 'a question long enough to take a real line on the page, with its context, the card it is about and what is needed';
    const byText = new Map();
    for (let i = 0; i < 50; i++) {
      const m = (await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: `@gizmo ask-${i}: ${pad}` })).body;
      byText.set(m.id, `ask-${i}:`);
      assert.equal((await api(srv.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' })).status, 201);
    }
    for (let i = 0; i < 30; i++) {
      const m = (await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'bo', body: `room chatter ${i}` })).body;
      assert.equal((await api(srv.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' })).status, 201);
    }
    const r1 = await runOnce(env, 'gizmo');
    assert.equal(r1.code, 0, r1.err + r1.out);
    const listed = listedOn(v.prompts.at(-1)) ?? [];
    assert.ok(listed.length > 0 && listed.length < 45, `the page listed some of the waiting asks and not all (${listed.length}): ${r1.out.slice(-600)}`);
    const all = (await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo')).body.deliveries;
    const last = new Map(all.map((d) => [d.conversation, `${d.events.at(-1).state}/${d.events.at(-1).reason ?? ''}`]));
    for (const id of listed) assert.equal(last.get(id), 'declined/listed', `${byText.get(id)} was listed: settled as listed`);
    const stillOpen = (await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo&open=1')).body.deliveries.map((d) => d.conversation);
    assert.ok(stillOpen.length > 0 && stillOpen.every((id) => byText.has(id) && !listed.includes(id)), 'what did not fit stays open, and only that');
    const r2 = await runOnce(env, 'gizmo');
    assert.equal(r2.code, 0, r2.err + r2.out);
    const second = v.prompts.at(-1);
    for (const id of listed) assert.ok(!second.includes(byText.get(id) + ' '), `${byText.get(id)} is not handed in full again`);
    assert.ok(stillOpen.some((id) => second.includes(byText.get(id) + ' ')), 'the next batch shows asks that did not fit');
  } finally { await v.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(rosterFile, { force: true }); }
});

test('R3b a turn that did not finish settles nothing as listed', { timeout: 120000 }, async () => {
  const rosterFile = path.join(os.tmpdir(), `mlr3b-2676-roster-${process.pid}.json`);
  fs.writeFileSync(rosterFile, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' }, bo: { name: 'Bo', glyph: 'b', color: '#7c7cc4' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' } } }));
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_ROSTER_FILE: rosterFile } });
  const v = await plainVendor({ fail: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-runner3b-2676-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'gizmo', prompt: 'Be brief.', model, residency: 'resident', by: 'ada', deliveryMode: 'channel', everyMinutes: 1 })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/gizmo', { toolGrants: ['missed_list'], chatBudgetTokens: 8000, by: 'ada' })).status, 200);
    for (let i = 0; i < 20; i++) {
      const m = (await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: `@gizmo ask-${i}` })).body;
      await api(srv.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' });
    }
    for (let i = 0; i < 30; i++) {
      const m = (await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'bo', body: `room chatter ${i}` })).body;
      await api(srv.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' });
    }
    await runOnce({ SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'gizmo.state.json'), SCRUM_CHANNEL_BATCH: '5' }, 'gizmo');
    assert.ok((listedOn(v.prompts.at(-1)) ?? []).length > 0, 'the page did list asks');
    const all = (await api(srv.baseUrl, 'GET', '/api/deliveries?to=gizmo')).body.deliveries;
    assert.equal(all.filter((d) => d.events.some((e) => e.reason === 'listed')).length, 0, 'none settled as listed');
  } finally { await v.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(rosterFile, { force: true }); }
});

test('R4 SEAM, the page\'s budget after a gap: asks AND at least 5 rows of what changed, and the whole page inside 8,000', { timeout: 180000 }, async () => {
  const rosterFile = path.join(os.tmpdir(), `mlr4-2676-roster-${process.pid}.json`);
  fs.writeFileSync(rosterFile, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' }, bo: { name: 'Bo', glyph: 'b', color: '#7c7cc4' }, pip: { name: 'Pip', glyph: 'p', color: '#c4a07c' } } }));
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_ROSTER_FILE: rosterFile } });
  // a long reply each turn, so the earlier turns fill what the page leaves them
  const v = await plainVendor({ reply: `PIP-HERE ${'a considered answer with its reasons and what to check next. '.repeat(70)}` });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-runner4-2676-'));
  try {
    const model = { model: 'fake', protocol: 'openai-completions', baseUrl: v.baseUrl };
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', model, residency: 'resident', by: 'ada' })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { toolGrants: ['missed_list'], chatBudgetTokens: 8000, by: 'ada' })).status, 200);
    const stateFile = path.join(dir, 'pip.state.json');
    const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: stateFile };
    for (let k = 0; k < 8; k++) {
      await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: `@pip warm-up ${k}: what do you think of the plan?` });
      const w = await runOnce(env, 'pip');
      assert.equal(w.code, 0, w.err + w.out);
    }
    const pad = 'a question long enough to take a real line on the page, with its context, the card it is about and what is needed';
    for (let i = 0; i < 60; i++) assert.equal((await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: `@pip gap-${i}: ${pad}` })).status, 201);
    for (let i = 0; i < 25; i++) assert.equal((await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'bo', body: `room chatter ${i}: what the room was doing meanwhile` })).status, 201);
    const r = await runOnce(env, 'pip');
    assert.equal(r.code, 0, r.err + r.out);
    const prompt = v.prompts.at(-1);
    const asked = listedOn(prompt) ?? [];
    assert.ok(asked.length >= 3, `at least 3 asks on the page (${asked.length})`);
    const from = prompt.indexOf('What changed on the board while you were away');
    assert.ok(from >= 0, 'what changed is on the page, headed as cut');
    const changeRows = prompt.slice(from).split('\n').slice(1).filter((l) => /^- \S+ conversation /.test(l));
    assert.ok(changeRows.length >= 5, `at least 5 rows of what changed (${changeRows.length})`);
    assert.match(prompt.slice(from), /missed_list/, 'and the line names the call');
    const row = (await api(srv.baseUrl, 'GET', '/api/model-calls?agent=pip&page=1&limit=1')).body.calls[0];
    assert.ok(row.chat.shown >= 1 && row.chat.dropped >= 1, `the earlier turns fill the rest, so some had to make room (${row.chat.shown} shown, ${row.chat.dropped} dropped)`);
    assert.ok(row.chat.pageTokens <= 8000, `the whole page, tools included, is inside 8,000 (${row.chat.pageTokens})`);
    assert.deepEqual(row.wake.asksListed, asked, 'the record names exactly the asks the page showed');
  } finally { await v.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(rosterFile, { force: true }); }
});
