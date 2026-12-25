/**
 * #2639 — tell a guest how many lookups are left, before the last one.
 *
 * The budget line comes from the same maxHops the loop enforces; the warning
 * rides on the third tool result (two left of five), no extra model call.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runToolLoop } from '../core/tool-loop.mjs';

const TOOLS = [{ type: 'function', function: { name: 'card_get', description: 'read', parameters: { type: 'object', properties: {} } } }];

function scripted(n, turns) {
  const seen = [];
  let i = 0;
  return {
    seen,
    callModel: async (_a, messages) => {
      seen.push(messages.map((m) => ({ role: m.role, content: m.content })));
      const t = turns[i++] ?? { text: 'done', toolCalls: [] };
      return { text: t.text ?? '', toolCalls: i <= n ? [{ id: 'c' + i, name: 'card_get', arguments: {} }] : [], usage: { promptTokens: 1, completionTokens: 1 } };
    },
  };
}

test('#2639 start notice and the two-left warning ride the existing result', async () => {
  const m = scripted(5, []);
  await runToolLoop({
    agent: {}, messages: [{ role: 'user', content: 'q' }], tools: TOOLS,
    execute: async () => ({ rows: [] }), callModel: m.callModel, maxHops: 5, desk: true,
  });
  assert.equal(m.seen[0][0].role, 'system');
  const first = m.seen[0][0].content;
  assert.match(first, /You have 5 lookups this wake/);
  assert.match(first, /saving your desk counts/);
  assert.match(first, /Your reply doesn't use one/);
  assert.equal(m.seen[0].at(-1).role, 'user');
  assert.equal(m.seen[0].at(-1).content, 'q');
  const toolMsgs = (turn) => m.seen[turn].filter((x) => x.role === 'tool').map((x) => String(x.content)).join('\n');
  const third = m.seen[3]; // after the 3rd hop, 2 remain
  const thirdTool = third.filter((x) => x.role === 'tool').at(-1);
  assert.match(String(thirdTool.content), /2 of your 5 lookups remain/);
  assert.match(String(thirdTool.content), /desk_rewrite/);
  assert.match(String(thirdTool.content), /your reply doesn't/);
  const secondTool = m.seen[2].filter((x) => x.role === 'tool').at(-1);
  assert.doesNotMatch(String(secondTool.content), /lookups remain/);
});

test('#2639 a seat with no tools sees neither line', async () => {
  const m = scripted(0, [{ text: 'hi' }]);
  await runToolLoop({ agent: {}, messages: [{ role: 'user', content: 'hi' }], tools: [], callModel: m.callModel, maxHops: 5 });
  const all = JSON.stringify(m.seen);
  assert.doesNotMatch(all, /lookups/);
});

test('#2639 tools but no desk: no desk mention, system line still there', async () => {
  const m = scripted(0, [{ text: 'ok' }]);
  await runToolLoop({ agent: {}, messages: [{ role: 'user', content: 'q' }], tools: TOOLS, execute: async () => ({ rows: [] }), callModel: m.callModel, maxHops: 5 });
  assert.match(m.seen[0][0].content, /You have 5 lookups this wake/);
  assert.doesNotMatch(m.seen[0][0].content, /desk/i);
});
