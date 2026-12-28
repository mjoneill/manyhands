/**
 * #2657 — THE LOOP KEEPS WHAT EACH LOOKUP RETURNED, BESIDE THE HOPS, NEVER ON THEM.
 *
 * A hop says what was asked and how many rows came back; it is serialised into the call row's `toolHops`, which is public
 * (REST, the graph's entityJson, the local ledger file). The text a lookup returned is a guest's private record, so it comes
 * back as its own list, `results`, which a caller must choose to forward, and never as a field of a hop.
 *
 *   T1  each tool call that ran gives one result: its hop index, the call id, and exactly the text the model was handed,
 *       the "lookups remain" note included (it is what the model saw);
 *   T2  a refused call, and a call whose tool threw, give a result too: the model was handed that text;
 *   T3  no hop carries the text: JSON of the hops does not contain it;
 *   T4  a call the ceiling skipped gives no result (nothing ran, and the model was told only that it was skipped).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runToolLoop } from '../core/tool-loop.mjs';

const AGENT = { seatKey: 'ada', model: { model: 'm', protocol: 'openai-completions' } };
const TOOLS = [{ name: 'card_get' }, { name: 'search_all' }];
const seq = (turns) => { let i = 0; return async () => turns[Math.min(i++, turns.length - 1)]; };
const ask = (...calls) => ({ text: '', toolCalls: calls, usage: null });
const done = { text: 'the answer', toolCalls: [], usage: null };

test('T1 one result per lookup that ran: its index, call id, and the text the model was handed', async () => {
  const out = await runToolLoop({ agent: AGENT, messages: [], tools: TOOLS, maxHops: 8,
    execute: async (name, args) => (name === 'card_get' ? { rows: [{ id: args.id, title: `curlew-feather ${args.id}` }] } : 'plain text answer'),
    callModel: seq([ask({ id: 'c1', name: 'card_get', arguments: { id: 7 } }, { id: 'c2', name: 'search_all', arguments: { q: 'x' } }), done]) });
  assert.ok(Array.isArray(out.results), 'the loop returns results');
  assert.deepEqual(out.results.map((r) => [r.index, r.hopId]), [[0, 'c1'], [1, 'c2']]);
  const handed = out.messages.filter((m) => m.role === 'tool').map((m) => m.content);
  assert.deepEqual(out.results.map((r) => r.text), handed, 'each text is exactly what the model was handed');
  assert.match(out.results[0].text, /curlew-feather 7/);
});

test('T2 a refused call and a failed call give a result: the model was handed that text', async () => {
  const out = await runToolLoop({ agent: AGENT, messages: [], tools: TOOLS, maxHops: 8,
    execute: async () => { throw new Error('the store is down'); },
    callModel: seq([ask({ id: 'r1', name: 'not_granted', arguments: {} }, { id: 'f1', name: 'card_get', arguments: { id: 1 } }), done]) });
  assert.deepEqual(out.results.map((r) => r.hopId), ['r1', 'f1']);
  assert.match(out.results[0].text, /^refused: /);
  assert.match(out.results[1].text, /^error: the store is down/);
});

test('T3 no hop carries the text', async () => {
  const out = await runToolLoop({ agent: AGENT, messages: [], tools: TOOLS, maxHops: 8,
    execute: async () => 'heron-quill-secret-ish body',
    callModel: seq([ask({ id: 'h1', name: 'card_get', arguments: { id: 2 } }), done]) });
  assert.equal(out.results.length, 1, 'CONTROL: the result is kept');
  assert.ok(!JSON.stringify(out.hops).includes('heron-quill'), 'the hops do not hold it');
});

test('T4 a call the ceiling skipped gives no result', async () => {
  const out = await runToolLoop({ agent: AGENT, messages: [], tools: TOOLS, maxHops: 1,
    execute: async () => 'ran',
    callModel: seq([ask({ id: 'a', name: 'card_get', arguments: { id: 1 } }, { id: 'b', name: 'card_get', arguments: { id: 2 } }), done]) });
  assert.deepEqual(out.results.map((r) => r.hopId), ['a'], 'only the call that ran');
});
