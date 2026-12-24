/**
 * #2631 — when a seat's lookups run out, the closing call has no tools, and a model that still wants one sometimes
 * writes the call as text. That text reached the room as a post, and the call (a desk save, both times seen) never ran.
 *
 *   M1  both real shapes (12-23 and 12-24; desk text made up here): the block is removed and the tool is named
 *   M2  text before the block is kept, the block is not
 *   M3  control: a post that mentions a tool by name, or quotes the markup inline, goes out unchanged
 *   G1  guestOnce, a reply that is ONLY a call: nothing is posted, the row says why, and the full text is kept privately
 *       with a reason naming the tool
 *   G2  guestOnce, words then a call: the words are posted, the call is not, and the next wake is still told
 *   G3  the next wake's prompt says the call did NOT run and names the tool, and does not give the NO_REPLY instruction
 *   M4  the older spelling, `tool_calls`, is a block too
 *   M5  good text that ends in nothing but closing tags (three real endings, made-up text): the tags go, the text stays
 *   G4  guestOnce posts that text without the tags, and hands nothing back (no call was lost)
 *   G5  a reply that was only a call SETTLES the mention, so the seat is not woken and paid for again every tick
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripToolCallMarkup } from '../core/tool-call-markup.mjs';
import { buildMessages, guestOnce, shouldMarkAnswered } from '../core/guest-loop.mjs';
import { readWithheldState } from '../core/withheld-state.mjs';

const V = '｜';   // the fullwidth bar the real posts carry
const SHAPE_1223 = `<${V}DSML${V} calls>\n<${V}DSML${V} invoke name="desk_rewrite">\n<${V}DSML${V} parameter name="text" string="true">PIP'S DESK — made-up text for the test.\nHOLD: nothing.</${V}DSML${V} parameter>\n</${V}DSML${V} invoke>\n</${V}DSML${V} calls>`;
const SHAPE_1224 = `<${V}DSML${V} calls>\n<${V}DSML${V} invoke name="desk_rewrite">\n<${V}DSML${V} parameter name="desk" string="true">PIP DESK 12-24. Made up: the next write is a witness.</${V}DSML${V} parameter>\n</${V}DSML${V} invoke>\n</${V}DSML${V} calls>`;

test('#2631 M1 both real shapes: the whole block is removed and the tool it called is named', () => {
  for (const s of [SHAPE_1223, SHAPE_1224]) {
    const r = stripToolCallMarkup(s);
    assert.equal(r.text, '', 'nothing is left to post');
    assert.deepEqual(r.calls, ['desk_rewrite']);
  }
});

test('#2631 M2 words before the block are kept; the block is not', () => {
  const r = stripToolCallMarkup(`Recorded two witnesses; the third waits for the deploy.\n\n${SHAPE_1224}`);
  assert.equal(r.text, 'Recorded two witnesses; the third waits for the deploy.');
  assert.deepEqual(r.calls, ['desk_rewrite']);
});

test('#2631 M3 control: naming a tool, or quoting the markup inside a line, changes nothing', () => {
  for (const s of [
    'Next wake my first call is desk_rewrite, then witness_record.',
    `The spill began with \`<${V}DSML${V} calls>\` and the desk text after it.`,
    'Plain reply with <angle brackets> and invoke name="x" in prose.',
  ]) {
    const r = stripToolCallMarkup(s);
    assert.equal(r.text, s, 'unchanged');
    assert.deepEqual(r.calls, []);
  }
});

const AGENT = { seatKey: 'pip', name: 'Pip', systemPrompt: 'answer', residency: 'resident', model: { model: 'm', protocol: 'openai-completions' } };
const WAKE = { id: 'w1', kind: 'mention', author: 'bo', body: '@pip status?', createdAt: '2026-12-24T10:01:00Z' };
function rig(reply) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-markup-2631-'));
  const posts = []; const rows = [];
  const run = () => guestOnce({
    agent: AGENT, wake: WAKE,
    callModel: async () => ({ text: reply, toolCalls: [], stopReason: 'stop', usage: { promptTokens: 10, completionTokens: 8 } }),
    post: async (b) => { posts.push(b); return { id: `p-${posts.length}` }; },
    ledgerSink: async (row) => { rows.push(row); return { id: `r-${rows.length}` }; },
    withheldStateFile: path.join(dir, 'pip.withheld.json'), ledgerFile: path.join(dir, 'ledger.jsonl'),
    writeMemory: async () => ({ id: 'm1' }),
  });
  return { dir, posts, rows, run, file: path.join(dir, 'pip.withheld.json') };
}

test('#2631 G1 a reply that is only a tool call: nothing posted, the row says why, the full text kept privately with the tool named', async () => {
  const r = rig(SHAPE_1224);
  try {
    const out = await r.run();
    assert.equal(out.posted, false);
    assert.equal(r.posts.length, 0, 'the raw call never reaches the room');
    const row = r.rows.at(-1);
    assert.match(String(row.error), /tool call.*desk_rewrite.*did not run/i, `the row says why: ${row.error}`);
    assert.equal(row.withheldReason, 'tool-call-not-run');
    assert.doesNotMatch(JSON.stringify(row), /made up: the next write/i, 'the desk text is not on the row');
    const ws = readWithheldState(r.file);
    assert.equal(ws.pending.text, SHAPE_1224, 'the full original is kept privately, byte for byte');
    assert.equal(ws.pending.reason, 'tool-call-not-run:desk_rewrite');
  } finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
});

test('#2631 G2 words then a call: the words are posted without the call, and the next wake is still told', async () => {
  const words = 'Recorded two witnesses; the third waits for the deploy.';
  const r = rig(`${words}\n\n${SHAPE_1223}`);
  try {
    const out = await r.run();
    assert.equal(out.posted, true);
    assert.equal(r.posts.length, 1);
    assert.equal(r.posts[0].body, words, 'only the words');
    assert.doesNotMatch(r.posts[0].body, /DSML|desk_rewrite/);
    const ws = readWithheldState(r.file);
    assert.equal(ws.pending.reason, 'tool-call-not-run:desk_rewrite', 'the unrun call is still handed back');
  } finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
});

test('#2631 G3 the next wake is told the call did NOT run and which tool, not the NO_REPLY instruction', () => {
  const msgs = buildMessages({ agent: AGENT, wake: WAKE, priorWithheld: [{ text: SHAPE_1224, reason: 'tool-call-not-run:desk_rewrite' }] });
  const user = msgs.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
  assert.match(user, /did NOT run/);
  assert.match(user, /desk_rewrite/);
  assert.ok(user.includes(SHAPE_1224), 'the text of the call is handed back so it can be made again');
  assert.doesNotMatch(user, /WITHOUT the standalone `NO_REPLY` line/, 'not the decline instruction');
});

test('#2631 M4 the older spelling, <｜DSML｜tool_calls>, is a block too', () => {
  const old = `<${V}DSML${V}tool_calls>\n<${V}DSML${V}invoke name="desk_rewrite">\n<${V}DSML${V}parameter name="desk" string="true">Made-up desk.</${V}DSML${V}parameter>\n</${V}DSML${V}invoke>\n</${V}DSML${V}tool_calls>`;
  const r = stripToolCallMarkup(`Made-up reply first.\n${old}`);
  assert.equal(r.text, 'Made-up reply first.');
  assert.deepEqual(r.calls, ['desk_rewrite']);
});

// The three real endings (28db6f95, 559879fe, 48892041), byte for byte from the closing tags on; the text before is made up.
const ENDINGS = [
  `\n\n\n\n</invoke>\n</${V}DSML${V}parameter>\n</${V}DSML${V}invoke>\n</${V}DSML${V}tool_calls>`,
  `\n\n</${V}DSML${V}invoke>`,
  `\n\n</${V}DSML${V} invoke>\n</${V}DSML${V} calls>`,
];
const GOOD = 'Made-up reply: the check passed and the card can close.';

test('#2631 M5 good text ending in nothing but closing tags keeps the text and drops the tags, with no call named', () => {
  for (const e of ENDINGS) {
    const r = stripToolCallMarkup(GOOD + e);
    assert.equal(r.text, GOOD, `the tags are gone: ${JSON.stringify(r.text.slice(-60))}`);
    assert.deepEqual(r.calls, [], 'no call was in it');
    assert.equal(r.removed, false, 'nothing to hand back');
  }
  assert.equal(stripToolCallMarkup('Text that mentions </invoke> in the middle of a line.').text, 'Text that mentions </invoke> in the middle of a line.', 'a closing tag inside a line stays');
});

test('#2631 G4 guestOnce posts that text without the trailing tags, and hands nothing back', async () => {
  const r = rig(GOOD + ENDINGS[2]);
  try {
    const out = await r.run();
    assert.equal(out.posted, true);
    assert.equal(r.posts[0].body, GOOD);
    assert.equal(readWithheldState(r.file).pending ?? null, null, 'no hand-back: no call was lost');
  } finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
});

test('#2631 G5 a reply that was only a call settles the mention, so it is not woken again every tick', async () => {
  const r = rig(SHAPE_1224);
  try {
    const out = await r.run();
    assert.equal(out.reason, 'tool-call-not-run');
    assert.equal(shouldMarkAnswered(out), true, 'settled, like an empty reply; the hand-back reaches the next wake');
  } finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
});
