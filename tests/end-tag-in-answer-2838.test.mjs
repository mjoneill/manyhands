/**
 * #2838 — THINKING THAT COMES BACK AS PART OF THE ANSWER IS NOT POSTED. A provider splits a model's words into thinking and
 * answer at the FIRST end tag. When the thinking itself quotes that tag, the rest of the thinking and the real end tag arrive
 * as the answer. The adapter keeps what comes after the LAST one.
 *
 * The tag is put together here, never written out: a model that reads it may quote it, which is what sets this off.
 *
 *   E1 the last part is the answer, wherever the tag stands   E2 nothing after it: an ordinary empty answer
 *   E3 the call's record says that something was cut and how long it was, never the words, on every way a turn can end
 *   E4 SEAM, the real runner, a room post (a private chat line: G16 in guest-chat-box-2660.test.mjs)   E5 what people write is never touched
 *
 * Made-up seats and a stand-in model only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { callModel } from '../core/model-adapter.mjs';
import { guestOnce } from '../core/guest-loop.mjs';
import { runToolLoop } from '../core/tool-loop.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const END = ['<', 'think>'].join('/');
// the shape that was seen: the split ate the first tag, so the text starts in the middle of a sentence about it
const LEAKED = '` tag, so my own post had one. MUSING: should I say so? Keep it short.\n\nLet me write it.';
const SEEN = `${LEAKED}${END}\n\n**The answer.** Two lines.\n\nThe second line.`;
const ANSWER = '**The answer.** Two lines.\n\nThe second line.';
const CUT = `thinking-cut-from-answer:${LEAKED.length + END.length}`;

const SPEC = { model: 'm', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:9', sampling: {} };
const reply = (content, { finish = 'stop', completion = 9, tool_calls } = {}) => ({ choices: [{ message: { role: 'assistant', content, ...(tool_calls ? { tool_calls } : {}) }, finish_reason: finish }], usage: { prompt_tokens: 50, completion_tokens: completion } });
const given = (body) => ({ transport: async () => ({ status: 200, body, rawBody: JSON.stringify(body) }), maxRetries: 0 });
const ask = (body, spec = SPEC) => callModel(spec, [{ role: 'user', content: 'hello' }], given(body));

test('E1 the last part is the answer, wherever the tag stands', async () => {
  for (const [name, text, want] of [
    ['seen in the room', SEEN, ANSWER],
    ['a first version, then the final one', `First version.${END}Final version.`, 'Final version.'],
    ['three of them', `a${END}b${END}c`, 'c'],
    ['in backticks, which is how it began', `I quote \`${END}\` here, then think.${END}Done.`, 'Done.'],
    ['the last one in backticks: no exception', `MUSING ${END} about \`${END}\` and so on`, '` and so on'],
  ]) { const out = await ask(reply(text)); assert.equal(out.text, want, name); }
  const plain = await ask(reply('  An answer about the end tag, and <b>other</b> tags.\n'));
  assert.equal(plain.text, '  An answer about the end tag, and <b>other</b> tags.\n', 'CONTROL: an answer without one is left exactly as it came'); assert.deepEqual(plain.anomalies, []);
  const ollama = await callModel({ ...SPEC, protocol: 'ollama-native' }, [{ role: 'user', content: 'hello' }], given({ message: { role: 'assistant', content: SEEN }, done: true, done_reason: 'stop', prompt_eval_count: 5, eval_count: 9 }));
  assert.equal(ollama.text, ANSWER, 'a local model too');
  const step = await ask(reply(`MUSING${END}Looking it up.`, { finish: 'tool_calls', tool_calls: [{ id: 't1', type: 'function', function: { name: 'card_get', arguments: '{"id":1}' } }] }));
  assert.equal(step.text, 'Looking it up.'); assert.equal(step.toolCalls.length, 1, 'a step that asks for a tool keeps its call');
});

test('E2 nothing after the tag: an ordinary empty answer', async () => {
  for (const text of [`MUSING${END}`, `MUSING${END} \n `]) await assert.rejects(ask(reply(text)), (e) => e.assertion === 'nonEmpty' && e.usage.completionTokens === 9 && !/MUSING/.test(JSON.stringify(e) + e.message));
});

test('E2b the cut part was generated too: where the provider sends no count, it still counts as a reply that ran away', async () => {
  const body = reply(`${'MUSING on and on. '.repeat(60_000)}${END}short`); delete body.usage;
  await assert.rejects(ask(body), (e) => e.name === 'RunawayGenerationError' && !/MUSING/.test(JSON.stringify(e) + e.message));
});

test('E3 the record says that something was cut and how long it was, never the words, however the turn ends', async () => {
  const out = await ask(reply(SEEN)); assert.deepEqual(out.anomalies, [CUT]);
  const wake = { kind: 'mention', id: 'm1', author: 'ada', body: '@pip hello?', createdAt: '2027-01-02T11:59:00Z' };
  const turn = async (bodies, agent = {}) => {
    const rows = []; const posts = []; let i = 0;
    await guestOnce({ agent: { seatKey: 'pip', name: 'pip', residency: 'guest', toolGrants: [], model: SPEC, ...agent }, wake, now: () => '2027-01-02T12:00:00.000Z', ledgerSink: async (r) => { rows.push(r); return { id: 'r' }; }, ledgerFile: path.join(os.tmpdir(), 'end-tag-2838-unused.jsonl'),
      callModel: (spec, messages, opts) => callModel(spec, messages, { ...opts, ...given(bodies[Math.min(i++, bodies.length - 1)]) }), execute: async () => 'found', post: async (p) => { posts.push(p.body); return { id: 'p1' }; } });
    assert.doesNotMatch(JSON.stringify([rows, posts]), /MUSING/, 'the words are in no record and no post');
    return { rows, posts };
  };
  const ok = await turn([reply(SEEN)]); assert.deepEqual(ok.posts, [ANSWER]); assert.deepEqual(ok.rows.at(-1).anomalies, [CUT]);
  const tooled = await turn([reply(SEEN)], { toolGrants: ['card_get'] }); assert.deepEqual(tooled.posts, [ANSWER]); assert.deepEqual(tooled.rows.at(-1).anomalies, [CUT], 'a seat with lookups, as the real ones have');
  const cutAs = (text) => [`thinking-cut-from-answer:${text.length + END.length}`];
  const empty = await turn([reply(`MUSING${END}`)]); assert.equal(empty.rows.at(-1).ok, false); assert.deepEqual(empty.rows.at(-1).anomalies, cutAs('MUSING'), 'nothing was left');
  const long = await turn([reply(`MUSING${END}half a sen`, { finish: 'length' })]); assert.ok(long.rows.length); for (const r of long.rows) assert.deepEqual(r.anomalies, cutAs('MUSING'), 'stopped at its length');
  const away = await turn([reply(`MUSING${END}on and on`, { completion: 900_000 })]); assert.deepEqual(away.rows.at(-1).anomalies, cutAs('MUSING'), 'ran away');
  const later = await turn([reply(`MUSING${END}Looking.`, { finish: 'tool_calls', tool_calls: [{ id: 't1', type: 'function', function: { name: 'card_get', arguments: '{"id":1}' } }] }), reply('')], { toolGrants: ['card_get'] });
  assert.equal(later.rows.at(-1).ok, false); assert.deepEqual(later.rows.at(-1).anomalies, cutAs('MUSING'), 'cut in one step, and a later one failed');
  const step = (text) => reply(text, { finish: 'tool_calls', tool_calls: [{ id: 't1', type: 'function', function: { name: 'card_get', arguments: '{"id":1}' } }] });
  const nudged = [reply(`MUSING${END}REPLY: Let me check that for you.`)];   // it said it would look and did not: it is asked once more
  const looked = await turn([...nudged, step(`MUSING MORE${END}`), reply('REPLY: Found it.')], { toolGrants: ['card_get'] });
  assert.deepEqual(looked.posts, ['Found it.']); assert.equal(looked.rows.at(-1).narrationRetry.outcome, 'looked', 'CONTROL'); assert.deepEqual(looked.rows.at(-1).anomalies, [...cutAs('MUSING'), ...cutAs('MUSING MORE')]);
  const said = await turn([...nudged, reply('REPLY: I cannot see that.')], { toolGrants: ['card_get'] });
  assert.equal(said.rows.at(-1).narrationRetry.outcome, 'answered-without-looking', 'CONTROL'); assert.deepEqual(said.rows.at(-1).anomalies, cutAs('MUSING'));
  const only = await turn([reply(`MUSING${END}<tool_call>{"name": "card_get"}</tool_call>`)]);
  assert.equal(only.rows.at(-1).withheldReason, 'tool-call-not-run', 'CONTROL'); assert.deepEqual(only.rows.at(-1).anomalies, cutAs('MUSING'));
  const tags = await turn([reply(`MUSING${END}</tool_call>`)]);
  assert.equal(tags.rows.at(-1).error, 'empty reply', 'CONTROL'); assert.deepEqual(tags.rows.at(-1).anomalies, cutAs('MUSING'));
  // the closing call, when the lookups are used up, fails
  let i = 0; const bodies = [step(`MUSING${END}`), step(''), reply('')];
  await assert.rejects(runToolLoop({ agent: SPEC, messages: [], tools: [{ name: 'card_get' }], maxHops: 1, execute: async () => 'found', callModel: (spec, messages, opts) => callModel(spec, messages, { ...opts, ...given(bodies[i++]) }) }),
    (e) => { assert.equal(i, 3, 'CONTROL: it was the closing call'); assert.deepEqual(e.anomalies, cutAs('MUSING')); return true; });
});

// ── the real runner ─────────────────────────────────────────────────────────────────────────────────────────────────
async function bed(t) {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) }); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'end-tag-2838-'));
  const heard = []; const model = http.createServer((req, res) => { let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => { heard.push(raw); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(reply(SEEN))); }); });
  await new Promise((r) => model.listen(0, '127.0.0.1', r));
  t.after(async () => { await new Promise((r) => model.close(r)); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  const api = async (method, p, body) => { const r = await fetch(srv.baseUrl + p, { method, headers: { 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify({ by: 'ada', ...body }) } : {}) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  assert.equal((await api('POST', '/api/models', { key: 'own-m', model: 'own-model', protocol: 'openai-completions', baseUrl: `http://127.0.0.1:${model.address().port}` })).status, 201);
  assert.equal((await api('POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', modelKey: 'own-m', residency: 'guest', toolGrants: ['card_get'] })).status, 201);
  const run = async () => { let out = ''; const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env: { ...process.env, SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') }, stdio: ['ignore', 'pipe', 'pipe'] });
    p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { out += x; }); assert.equal(await new Promise((r) => p.on('close', r)), 0, out); return out; };
  return { api, run, heard };
}

test('E4 SEAM, the real runner: only the answer is posted in the room, and the board\'s record says what was cut', { timeout: 120000 }, async (t) => {
  const b = await bed(t);
  await b.api('POST', '/api/conversations', { author: 'ada', body: '@pip ARE-YOU-THERE' });
  const out = await b.run(); assert.equal(b.heard.length, 1, out);
  assert.ok(JSON.parse(b.heard[0]).tools?.length, 'CONTROL: this seat has lookups');
  const posts = (await b.api('GET', '/api/conversations?limit=50')).body.filter((p) => p.author === 'pip').map((p) => p.body);
  assert.deepEqual(posts, [ANSWER], out);
  const calls = (await b.api('GET', '/api/model-calls?agent=pip&page=1&limit=10')).body.calls;
  assert.deepEqual(calls.map((c) => c.anomalies), [[CUT]]); assert.doesNotMatch(JSON.stringify(calls) + out, /MUSING/);
});

test('E5 what people write is never touched: a post that holds the tag is kept and handed over whole', { timeout: 120000 }, async (t) => {
  const b = await bed(t); const body = `@pip what does ${END} do?`;
  await b.api('POST', '/api/conversations', { author: 'ada', body });
  const out = await b.run();
  assert.ok((await b.api('GET', '/api/conversations?limit=50')).body.some((p) => p.author === 'ada' && p.body === body));
  assert.match(JSON.parse(b.heard[0]).messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n'), new RegExp(`what does ${END} do`), out);
});
