/**
 * #2677 — a guest's answer runs past its length limit.
 *
 * One retry (bounded by time, keeping the guest's own token limit), a plain-words failure notice of what happened,
 * and a one-shot next-wake line saying the last answer was cut off or ran out of time. No cut text is kept anywhere.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guestOnce } from '../core/guest-loop.mjs';
import { settledRoomTurns } from '../core/guest-chat.mjs';
import { ModelAssertionError } from '../core/model-adapter.mjs';

const RETRY_LINE = 'Your answer was cut off because it ran too long, so nobody saw it. Answer again in a few sentences.';
const WAKE = { kind: 'mention', id: 'm1', author: 'author-x', body: '@seat-x what is the board for?', createdAt: '2026-09-06T10:01:00Z' };

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cut-2677-'));   // every file here lives in one folder, gone at the end
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
const tmpFile = (name) => path.join(fs.mkdtempSync(path.join(ROOT, 't-')), name);
const ledgerRows = (f) => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];

const agentWithLimit = (maxTokens) => ({
  seatKey: 'seat-x', systemPrompt: 'Be brief.', residency: 'guest',
  model: { model: 'm', protocol: 'openai-completions', baseUrl: 'http://x', ...(maxTokens === undefined ? {} : { sampling: { maxTokens } }) },
});

const cutError = (usage, text = '') => new ModelAssertionError('stopReason',
  'expected "stop", got "length". A non-stop finish is a configuration failure — the answer is truncated, not complete.',
  { stopReason: 'length', usage, attempts: 1, producedNothing: false, reasoned: false, excerpt: text ? text.slice(0, 200) : null });

const reply = (text, usage) => ({ text, stopReason: 'stop', usage });
const timeoutError = () => Object.assign(new Error('this run has no time left for another model call'), { name: 'TimeoutError' });
const modelTimeoutError = () => Object.assign(new Error('no answer from the model after 180 s, its waiting included (limit 180 s)'),
  { name: 'TimeoutError', code: 'MODEL_TIMEOUT' });
const joinedMessages = (messages) => (messages || []).map((m) => String(m.content ?? '')).join('\n');

test('#2677 (a) the cut answer gets exactly one retry, with no tools, keeping the guest limit and getting the time budget; each row keeps its own usage', async () => {
  const cases = [
    { ownLimit: undefined, expectedLimit: undefined, timeoutOpt: undefined, expectedTimeout: 180_000 },
    { ownLimit: 500, expectedLimit: 500, timeoutOpt: undefined, expectedTimeout: 180_000 },
    { ownLimit: undefined, expectedLimit: undefined, timeoutOpt: 1500, expectedTimeout: 1500 },
    { ownLimit: 500, expectedLimit: 500, timeoutOpt: 1500, expectedTimeout: 1500 },
  ];
  for (const { ownLimit, expectedLimit, timeoutOpt, expectedTimeout } of cases) {
    const ledgerFile = tmpFile(`ledger-${expectedLimit}-${timeoutOpt ?? 'default'}.jsonl`);
    const posts = []; const calls = [];
    const callModel = async (agent, messages, opts) => {
      calls.push({ agent, messages, opts: { ...opts } });
      if (calls.length === 1) throw cutError({ promptTokens: 100, completionTokens: 60, reasoningTokens: 5, cachedPromptTokens: 10 });
      return reply('REPLY: short answer.', { promptTokens: 40, completionTokens: 15 });
    };
    const r = await guestOnce({
      agent: agentWithLimit(ownLimit), wake: WAKE, callModel, ledgerFile,
      ...(timeoutOpt === undefined ? {} : { cutRetryTimeoutMs: timeoutOpt }),
      post: async (p) => { posts.push(p); return { id: 'p1' }; },
    });
    assert.equal(calls.length, 2, `one retry only (own limit ${ownLimit}, timeout ${expectedTimeout})`);
    assert.match(joinedMessages(calls[1].messages), new RegExp(RETRY_LINE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(calls[1].messages.at(-1).role, 'user');
    assert.match(calls[1].messages.at(-1).content, /^Your answer was cut off because it ran too long/);
    if (expectedLimit === undefined) {
      assert.equal('maxTokens' in calls[1].opts, false, 'a guest with no maxTokens is given none on the retry');
      assert.equal(calls[1].opts.maxTokens, undefined);
    } else {
      assert.equal(calls[1].opts.maxTokens, expectedLimit, `the retry keeps the guest's own limit of ${expectedLimit}`);
    }
    assert.equal(calls[1].opts.timeoutMs, expectedTimeout, 'the retry passes the time budget as timeoutMs');
    assert.equal('tools' in calls[1].opts, false, 'the retry is called without tools');
    assert.equal(r.posted, true);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body, 'short answer.');
    const rows = ledgerRows(ledgerFile);
    assert.equal(rows.length, 2, 'the cut try is its own failed row; the retry is its own row');
    assert.equal(rows[0].ok, false); assert.equal(rows[0].stopReason, 'length');
    assert.deepEqual(rows[0].usage, { promptTokens: 100, completionTokens: 60, reasoningTokens: 5, cachedPromptTokens: 10 },
      'the first row carries only its own usage');
    assert.equal(rows[1].ok, true);
    assert.deepEqual(rows[1].usage, { promptTokens: 40, completionTokens: 15 },
      'the retry row carries only its own usage, not the first try re-added');
    assert.equal(rows[0].usage.promptTokens + rows[1].usage.promptTokens, 140, 'the two rows add up to what was used');
    assert.equal(rows[0].usage.completionTokens + rows[1].usage.completionTokens, 75);
  }
});

test('#2677 (b) when both tries are cut there is no third call, the notice says too long in plain words, and the row records tokens', async () => {
  const ledgerFile = tmpFile('ledger.jsonl');
  const posts = []; let calls = 0;
  const r = await guestOnce({
    agent: agentWithLimit(), wake: WAKE, ledgerFile,
    callModel: async () => { calls += 1; throw cutError({ promptTokens: 50, completionTokens: 90 }); },
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
  });
  assert.equal(calls, 2, 'exactly one retry, no third call');
  assert.equal(r.posted, false); assert.equal(r.reason, 'model-failed');
  const rows = ledgerRows(ledgerFile);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.ok === false), 'both tries are failed rows');
  assert.equal(rows.at(-1).stopReason, 'length');
  assert.equal(rows.at(-1).cutRetry.endedBy, 'tokens');
  assert.equal(typeof rows.at(-1).cutRetry.elapsedMs, 'number');
  assert.ok(rows.at(-1).cutRetry.elapsedMs >= 0);
  assert.equal(posts.length, 1, 'one failure notice');
  const notice = posts[0].body;
  assert.match(notice, /ran too long/i);
  assert.match(notice, /nothing was posted/i);
  assert.doesNotMatch(notice, /assertion/i);
  assert.doesNotMatch(notice, /expected stop/i);
  assert.doesNotMatch(notice, /got length/i);
  assert.doesNotMatch(notice, /stopReason/i);
  assert.match(notice, /^⚠️ seat-x: I was named/);
  assert.match(notice, /name me again to retry/);
  assert.match(notice, /won't repeat this notice/);
});

test('#2677 (c) no time left for the retry makes no second call and still says the answer ran too long', async () => {
  const ledgerFile = tmpFile('ledger.jsonl');
  const posts = []; let modelCalls = 0; let invocations = 0;
  const r = await guestOnce({
    agent: agentWithLimit(), wake: WAKE, ledgerFile,
    callModel: async () => {
      invocations += 1;
      if (invocations === 1) { modelCalls += 1; throw cutError({ promptTokens: 30, completionTokens: 70 }); }
      // the clock refuses before the model is asked: this is not a second model call
      throw timeoutError();
    },
    post: async (p) => { posts.push(p); return { id: 'p1' }; },
  });
  assert.equal(modelCalls, 1, 'no second model call: the retry never starts');
  assert.equal(invocations, 2, 'the retry was refused by the clock before its real model call; no third call');
  assert.equal(r.posted, false); assert.equal(r.reason, 'model-failed');
  assert.equal(posts.length, 1);
  const notice = posts[0].body;
  assert.match(notice, /answer ran too long/i);
  assert.match(notice, /nothing was posted/i);
  assert.doesNotMatch(notice, /ran out of time/i);
  assert.doesNotMatch(notice, /assertion|expected stop|got length/i);
  assert.doesNotMatch(notice, /TimeoutError|no time left/i);
  const rows = ledgerRows(ledgerFile);
  assert.equal(rows.length, 1, 'the cut try is the one failed row, and it says the clock refused the retry');
  assert.equal(rows.at(-1).ok, false);
  assert.equal(rows.at(-1).stopReason, 'length');
  assert.equal(rows.at(-1).cutRetry.endedBy, 'no-time');
  assert.equal(typeof rows.at(-1).cutRetry.elapsedMs, 'number');
  assert.ok(rows.at(-1).cutRetry.elapsedMs >= 0);
});

test('#2677 (d) the next wake says its last answer was cut off once, and the wake after does not repeat it', async () => {
  const ledgerFile = tmpFile('ledger.jsonl');
  let cutState = null;
  const posts = [];
  const onCutAnswer = async (shown) => { cutState = shown ?? null; };

  const first = await guestOnce({
    agent: agentWithLimit(), wake: WAKE, ledgerFile, post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
    callModel: async () => { throw cutError({ promptTokens: 10, completionTokens: 10 }); },
    priorCutAnswer: cutState ?? false, onCutAnswer,
  });
  assert.equal(first.posted, false);
  assert.equal(cutState, 'tokens', 'the cut wake records that the next wake must be told');

  const secondCalls = [];
  const second = await guestOnce({
    agent: agentWithLimit(), wake: { ...WAKE, id: 'm2' }, ledgerFile,
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
    callModel: async (agent, messages, opts) => { secondCalls.push({ agent, messages, opts }); return reply('REPLY: here again.', { promptTokens: 20, completionTokens: 5 }); },
    priorCutAnswer: cutState ?? false, onCutAnswer,
  });
  assert.equal(second.posted, true);
  const secondText = joinedMessages(secondCalls[0].messages);
  assert.match(secondText, /Your last answer was cut off because it ran too long/i);
  assert.match(secondText, /nobody saw it/i);
  assert.equal(cutState, null, 'the notice is handed once and cleared');

  const thirdCalls = [];
  await guestOnce({
    agent: agentWithLimit(), wake: { ...WAKE, id: 'm3' }, ledgerFile,
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
    callModel: async (agent, messages, opts) => { thirdCalls.push({ agent, messages, opts }); return reply('REPLY: no cut here.', { promptTokens: 20, completionTokens: 5 }); },
    priorCutAnswer: cutState ?? false, onCutAnswer,
  });
  assert.doesNotMatch(joinedMessages(thirdCalls[0].messages), /last answer was cut off/i, 'a turn with no cut says nothing about one');
});

test('#2677 (e) no cut text is kept: a sentinel in the cut answer appears in no row, state file, log or error output', async () => {
  const dir = fs.mkdtempSync(path.join(ROOT, 'keep-'));
  const ledgerFile = path.join(dir, 'ledger.jsonl');
  const stateFile = path.join(dir, 'seat.state.json');
  const SENTINEL = 'CUT-SENTINEL-2677-NEVER-KEEP-ME';
  let state = {};
  const posts = []; const errors = []; const logs = []; const retryMessages = [];
  let calls = 0;
  const onCutAnswer = async (shown) => {
    const { answerCut: _prev, ...rest } = state;
    state = shown ? { ...rest, answerCut: shown === 'time' ? 'time' : true } : rest;
    fs.writeFileSync(stateFile, JSON.stringify(state));
  };
  const r = await guestOnce({
    agent: agentWithLimit(), wake: WAKE, ledgerFile,
    callModel: async (agent, messages) => {
      calls += 1;
      if (calls === 2) retryMessages.push(...messages);
      throw cutError({ promptTokens: 10, completionTokens: 10 }, `${SENTINEL} this is the cut-off answer text`);
    },
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
    log: (l) => logs.push(l), onError: (l) => errors.push(l),
    priorCutAnswer: false, onCutAnswer,
  });
  assert.equal(calls, 2);
  assert.equal(r.posted, false);
  const surfaces = {
    ledgerRows: fs.readFileSync(ledgerFile, 'utf8'),
    parsedRows: JSON.stringify(ledgerRows(ledgerFile)),
    stateFile: fs.readFileSync(stateFile, 'utf8'),
    errors: errors.join('\n'),
    logs: logs.join('\n'),
    posts: JSON.stringify(posts),
    retryMessages: joinedMessages(retryMessages),
    result: JSON.stringify(r),
  };
  for (const [name, text] of Object.entries(surfaces)) {
    assert.equal(text.includes(SENTINEL), false, `the cut sentinel leaked into ${name}`);
  }
});

test('#2677 (f) the retry ending by the clock says it ran out of time, records time on the row, and tells the next wake', async () => {
  const ledgerFile = tmpFile('ledger.jsonl');
  const posts = []; let invocations = 0; let cutState = null;
  const onCutAnswer = async (shown) => { cutState = shown ?? null; };
  const r = await guestOnce({
    agent: agentWithLimit(), wake: WAKE, ledgerFile,
    callModel: async () => {
      invocations += 1;
      if (invocations === 1) throw cutError({ promptTokens: 25, completionTokens: 45 });
      if (invocations === 2) throw modelTimeoutError();
      throw new Error('no third call is allowed');
    },
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
    priorCutAnswer: cutState ?? false, onCutAnswer,
  });
  assert.equal(invocations, 2, 'one retry only, no third call');
  assert.equal(r.posted, false); assert.equal(r.reason, 'model-failed');
  assert.equal(posts.length, 1, 'one failure notice');
  const notice = posts[0].body;
  assert.match(notice, /ran out of time/i);
  assert.match(notice, /nothing was posted/i);
  assert.doesNotMatch(notice, /too long/i);
  assert.doesNotMatch(notice, /assertion|stopReason|expected stop|got length|MODEL_TIMEOUT|TimeoutError|no answer from the model/i);
  const rows = ledgerRows(ledgerFile);
  assert.equal(rows.length, 2, 'the cut try and the retry that ran out of time are each failed rows');
  assert.equal(rows.at(-1).ok, false);
  assert.equal(rows.at(-1).cutRetry.endedBy, 'time');
  assert.equal(typeof rows.at(-1).cutRetry.elapsedMs, 'number');
  assert.ok(rows.at(-1).cutRetry.elapsedMs >= 0);
  assert.equal(cutState, 'time', 'the next wake is told it ran out of time');

  const nextCalls = [];
  const next = await guestOnce({
    agent: agentWithLimit(), wake: { ...WAKE, id: 'm2' }, ledgerFile,
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
    callModel: async (agent, messages, opts) => { nextCalls.push({ agent, messages, opts }); return reply('REPLY: here again.', { promptTokens: 20, completionTokens: 5 }); },
    priorCutAnswer: cutState ?? false, onCutAnswer,
  });
  assert.equal(next.posted, true);
  const nextText = joinedMessages(nextCalls[0].messages);
  assert.match(nextText, /Your last answer ran out of time/i);
  assert.match(nextText, /nobody saw it/i);
  assert.doesNotMatch(nextText, /cut off because it ran too long/i);
  assert.equal(cutState, null, 'the notice is handed once and cleared');
});

test('#2677 (g) a cut after a tool call retries once with no tools, keeps the tool result and the first try\'s hops/results on the final record', async () => {
  const ledgerFile = tmpFile('ledger.jsonl');
  const posts = []; const calls = []; const rowsSeen = [];
  let toolRuns = 0; let n = 0;
  const agent = { ...agentWithLimit(), toolGrants: ['card_get'] };
  const callModel = async (model, messages, opts) => {
    n += 1;
    calls.push({ model, messages, opts: { ...opts } });
    if (n === 1) {
      return { text: '', toolCalls: [{ id: 'c1', name: 'card_get', arguments: { shortId: 42 } }], stopReason: 'tool_calls',
        usage: { promptTokens: 100, completionTokens: 10 } };
    }
    if (n === 2) throw cutError({ promptTokens: 120, completionTokens: 20 });
    return reply('REPLY: card 42 says the tool result.', { promptTokens: 30, completionTokens: 12 });
  };
  const r = await guestOnce({
    agent, wake: WAKE, ledgerFile, callModel,
    ledgerSink: async (row) => { rowsSeen.push(row); return { id: `row-${rowsSeen.length}` }; },
    execute: async (name, args) => {
      toolRuns += 1;
      assert.equal(name, 'card_get');
      assert.equal(args.shortId, 42);
      return { rows: [{ shortId: 42, title: 'THE-TOOL-RESULT' }] };
    },
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
  });
  assert.equal(toolRuns, 1, 'the tool ran exactly once');
  assert.equal(calls.length, 3, 'tool-turn, cut call, and exactly one retry');
  const retry = calls[2];
  assert.equal('tools' in retry.opts, false, 'the retry call has no tools in its opts');
  assert.ok(retry.messages.some((m) => m.role === 'tool' && String(m.content).includes('THE-TOOL-RESULT')),
    'the retry messages include the tool result from the first try');
  assert.equal(retry.messages.at(-1).role, 'user');
  assert.match(retry.messages.at(-1).content, /^Your answer was cut off because it ran too long/);
  assert.equal(r.posted, true);
  assert.equal(posts.length, 1, 'the final answer is posted once');
  assert.equal(posts[0].body, 'card 42 says the tool result.');
  assert.equal(rowsSeen.length, 2, 'the cut try and the retry each have their own row');
  const cutRow = rowsSeen[0];
  const finalRow = rowsSeen[1];
  assert.equal(cutRow.ok, false);
  assert.equal('toolHops' in cutRow, false, 'the lookups are on the last row only, not the first cut row');
  assert.equal('lookupResults' in cutRow, false);
  assert.equal(finalRow.ok, true);
  assert.equal(finalRow.toolHops.length, 1, 'the final record carries the first try\'s hops');
  assert.equal(finalRow.toolHops[0].name, 'card_get');
  assert.equal(finalRow.toolHops[0].ok, true);
  assert.ok(Array.isArray(finalRow.lookupResults) && finalRow.lookupResults.length === 1, 'and the first try\'s lookup results');
  assert.match(finalRow.lookupResults[0].text, /THE-TOOL-RESULT/);
});

test('#2677 (h) the two cut rows\' tokens add up to what was used, each row carrying only its own', async () => {
  const ledgerFile = tmpFile('ledger.jsonl');
  let calls = 0;
  const r = await guestOnce({
    agent: agentWithLimit(), wake: WAKE, ledgerFile,
    callModel: async () => {
      calls += 1;
      if (calls === 1) throw cutError({ promptTokens: 100, completionTokens: 60, reasoningTokens: 5, cachedPromptTokens: 10 });
      return reply('REPLY: short answer.', { promptTokens: 40, completionTokens: 15, reasoningTokens: 7, cachedPromptTokens: 3 });
    },
    post: async () => ({ id: 'p1' }),
  });
  assert.equal(r.posted, true);
  const rows = ledgerRows(ledgerFile);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].usage, { promptTokens: 100, completionTokens: 60, reasoningTokens: 5, cachedPromptTokens: 10 },
    'the first row carries only the cut try\'s own usage');
  assert.deepEqual(rows[1].usage, { promptTokens: 40, completionTokens: 15, reasoningTokens: 7, cachedPromptTokens: 3 },
    'the second row carries only the retry\'s own usage');
  const sum = (k) => rows[0].usage[k] + rows[1].usage[k];
  assert.deepEqual({ promptTokens: sum('promptTokens'), completionTokens: sum('completionTokens'),
    reasoningTokens: sum('reasoningTokens'), cachedPromptTokens: sum('cachedPromptTokens') },
  { promptTokens: 140, completionTokens: 75, reasoningTokens: 12, cachedPromptTokens: 13 },
  'the two rows add up to what was used, with no double counting');
});

test('#2677 (i) a told guest whose model is down is told again on the wake after; a wake that answers clears the note', async () => {
  const ledgerFile = tmpFile('ledger.jsonl');
  const posts = []; const cutCalls = [];
  let cutState = true;
  const onCutAnswer = async (shown) => { cutCalls.push(shown); cutState = shown ?? null; };
  const first = await guestOnce({
    agent: agentWithLimit(), wake: WAKE, ledgerFile,
    callModel: async () => { throw new Error('model down'); },
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
    priorCutAnswer: cutState, onCutAnswer,
  });
  assert.equal(first.posted, false);
  assert.equal(first.reason, 'model-failed');
  assert.equal(cutCalls.includes(null), false, 'onCutAnswer is not called with null on a failed wake');
  assert.equal(cutState, true, 'the cut note is kept for the wake after');
  const secondCalls = [];
  const second = await guestOnce({
    agent: agentWithLimit(), wake: { ...WAKE, id: 'm2' }, ledgerFile,
    callModel: async (agent, messages, opts) => { secondCalls.push({ agent, messages, opts }); return reply('REPLY: here again.', { promptTokens: 20, completionTokens: 5 }); },
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
    priorCutAnswer: cutState, onCutAnswer,
  });
  assert.equal(second.posted, true);
  assert.match(joinedMessages(secondCalls[0].messages), /Your last answer was cut off because it ran too long/i,
    'the wake after the failed one still gets the notice');
  assert.equal(cutState, null, 'a wake that answers clears the note');
  assert.ok(cutCalls.includes(null), 'clearing was recorded');
  const thirdCalls = [];
  await guestOnce({
    agent: agentWithLimit(), wake: { ...WAKE, id: 'm3' }, ledgerFile,
    callModel: async (agent, messages, opts) => { thirdCalls.push({ agent, messages, opts }); return reply('REPLY: clear now.', { promptTokens: 20, completionTokens: 5 }); },
    post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
    priorCutAnswer: cutState, onCutAnswer,
  });
  assert.doesNotMatch(joinedMessages(thirdCalls[0].messages), /last answer was cut off/i, 'the cleared note is not repeated');
});

test('#2677 (k) a cut whose retry comes back with nothing sets the cut note (empty reply or tool-call-not-run)', async () => {
  for (const [label, retryOut] of [
    ['empty reply', { text: '', stopReason: 'stop', usage: { promptTokens: 10, completionTokens: 0 } }],
    ['tool-call-not-run', { text: '<tool_call>{"name":"card_get"}</tool_call>', stopReason: 'stop', usage: { promptTokens: 10, completionTokens: 2 } }],
  ]) {
    const ledgerFile = tmpFile('ledger.jsonl');
    let calls = 0; const cutCalls = []; let cutState = false; const posts = [];
    const r = await guestOnce({
      agent: agentWithLimit(), wake: WAKE, ledgerFile,
      callModel: async () => {
        calls += 1;
        if (calls === 1) throw cutError({ promptTokens: 30, completionTokens: 20 });
        return retryOut;
      },
      post: async (p) => { posts.push(p); return { id: 'p1' }; },
      priorCutAnswer: false,
      onCutAnswer: async (shown) => { cutCalls.push(shown); cutState = shown ?? null; },
    });
    assert.equal(calls, 2, `${label}: one retry only`);
    assert.equal(r.posted, false);
    assert.equal(posts.length, 0, `${label}: nothing posted`);
    assert.deepEqual(cutCalls, ['tokens'], `${label}: the cut note is set`);
    assert.equal(cutState, 'tokens');
  }
});

test('#2677 (l) an answer that comes back after a cut clears the note: posted, chosen silence, or a saved note', async () => {
  // posted
  {
    const ledgerFile = tmpFile('ledger.jsonl');
    let calls = 0; const cutCalls = []; let cutState = 'tokens'; const posts = [];
    const r = await guestOnce({
      agent: agentWithLimit(), wake: WAKE, ledgerFile,
      callModel: async () => {
        calls += 1;
        if (calls === 1) throw cutError({ promptTokens: 30, completionTokens: 20 });
        return reply('REPLY: here again.', { promptTokens: 20, completionTokens: 5 });
      },
      post: async (p) => { posts.push(p); return { id: 'p1' }; },
      priorCutAnswer: 'tokens',
      onCutAnswer: async (shown) => { cutCalls.push(shown); cutState = shown ?? null; },
    });
    assert.equal(r.posted, true);
    assert.equal(posts.length, 1);
    assert.deepEqual(cutCalls, [null], 'posted: cleared');
    assert.equal(cutState, null);
  }
  // chosen silence: standalone NO_REPLY on the retry
  {
    const ledgerFile = tmpFile('ledger.jsonl');
    let calls = 0; const cutCalls = []; let cutState = 'tokens'; const posts = [];
    const r = await guestOnce({
      agent: agentWithLimit(), wake: WAKE, ledgerFile,
      callModel: async () => {
        calls += 1;
        if (calls === 1) throw cutError({ promptTokens: 30, completionTokens: 20 });
        return reply('NO_REPLY', { promptTokens: 20, completionTokens: 2 });
      },
      post: async (p) => { posts.push(p); return { id: 'p1' }; },
      priorCutAnswer: 'tokens',
      onCutAnswer: async (shown) => { cutCalls.push(shown); cutState = shown ?? null; },
    });
    assert.equal(calls, 2);
    assert.equal(r.posted, false);
    assert.equal(r.declined, true);
    assert.equal(posts.length, 0);
    assert.deepEqual(cutCalls, [null], 'chosen silence: cleared, not set');
    assert.equal(cutState, null);
  }
  // note saved without a post: REMEMBER-only on the retry
  {
    const ledgerFile = tmpFile('ledger.jsonl');
    let calls = 0; const cutCalls = []; let cutState = 'tokens'; const posts = []; const wrote = [];
    const r = await guestOnce({
      agent: { ...agentWithLimit(), residency: 'resident' }, wake: WAKE, ledgerFile,
      callModel: async () => {
        calls += 1;
        if (calls === 1) throw cutError({ promptTokens: 30, completionTokens: 20 });
        return reply('REMEMBER: the room went quiet after midnight.', { promptTokens: 20, completionTokens: 8 });
      },
      writeMemory: async (m) => { wrote.push(m); return { id: 'note-1' }; },
      post: async (p) => { posts.push(p); return { id: 'p1' }; },
      priorCutAnswer: 'tokens',
      onCutAnswer: async (shown) => { cutCalls.push(shown); cutState = shown ?? null; },
    });
    assert.equal(calls, 2);
    assert.equal(r.posted, false);
    assert.equal(r.reason, 'memory-only');
    assert.equal(posts.length, 0, 'no post for a note-only answer');
    assert.equal(wrote.length, 1, 'the note was saved');
    assert.deepEqual(cutCalls, [null], 'note saved: cleared, not set');
    assert.equal(cutState, null);
  }
});

test('#2677 (m) a cut whose retry is a whole answer the board refuses does not set the cut note', async () => {
  for (const prior of [false, 'tokens']) {
    const ledgerFile = tmpFile('ledger.jsonl');
    let calls = 0; const cutCalls = []; let cutState = prior;
    const r = await guestOnce({
      agent: agentWithLimit(), wake: WAKE, ledgerFile,
      callModel: async () => {
        calls += 1;
        if (calls === 1) throw cutError({ promptTokens: 30, completionTokens: 20 });
        return reply('REPLY: whole answer.', { promptTokens: 20, completionTokens: 5 });
      },
      post: async () => { throw new Error('board refused the post'); },
      priorCutAnswer: prior,
      onCutAnswer: async (shown) => { cutCalls.push(shown); cutState = shown ?? null; },
    });
    assert.equal(calls, 2);
    assert.equal(r.posted, false);
    assert.equal(r.reason, 'post-failed');
    assert.equal(cutCalls.some((x) => x !== null && x !== undefined), false, 'onCutAnswer not called with a set value');
    assert.deepEqual(cutCalls, [], 'onCutAnswer not called; the note is left as it was');
    assert.equal(cutState, prior);
  }
});

test('#2677 (n) a model failure with no cut leaves the cut note as it was and makes no onCutAnswer call', async () => {
  for (const prior of [false, 'tokens']) {
    const ledgerFile = tmpFile('ledger.jsonl');
    const cutCalls = []; let cutState = prior;
    const r = await guestOnce({
      agent: agentWithLimit(), wake: WAKE, ledgerFile,
      callModel: async () => { throw new Error('model down'); },
      post: async () => ({ id: 'p1' }),
      priorCutAnswer: prior,
      onCutAnswer: async (shown) => { cutCalls.push(shown); cutState = shown ?? null; },
    });
    assert.equal(r.posted, false);
    assert.equal(r.reason, 'model-failed');
    assert.deepEqual(cutCalls, [], 'onCutAnswer not called');
    assert.equal(cutState, prior, 'the prior cut note is unchanged');
  }
});

test('#2677 (o) a private chat leaves the cut note as it was: onCutAnswer is never called, whatever happened in it', async () => {
  const chatWake = { ...WAKE, kind: 'chat', messageIds: ['m1'] };
  const run = async (callModel, prior = 'tokens') => {
    const ledgerFile = tmpFile('ledger.jsonl');
    const cutCalls = []; const posts = [];
    const r = await guestOnce({
      agent: { ...agentWithLimit(), chatBudgetTokens: 4000 }, wake: chatWake, ledgerFile,
      chat: async () => ({ rows: [], posts: {} }),
      callModel,
      post: async (p) => { posts.push(p); return { id: `p${posts.length}` }; },
      priorCutAnswer: prior,
      onCutAnswer: async (shown) => { cutCalls.push(shown); },
    });
    assert.equal(r.ledger.chat.state, 'read', 'the chat reader ran');
    return { r, cutCalls, posts };
  };

  // 1. the chat model answers normally and the answer is posted
  {
    let calls = 0;
    const { r, cutCalls, posts } = await run(async () => {
      calls += 1;
      return reply('REPLY: private answer.', { promptTokens: 20, completionTokens: 5 });
    });
    assert.equal(calls, 1);
    assert.equal(r.posted, true);
    assert.equal(posts.length, 1);
    assert.deepEqual(cutCalls, [], 'chat answer posted: onCutAnswer never called');
  }

  // 2. the chat answer is cut, then the one retry answers normally
  {
    let calls = 0;
    const { r, cutCalls, posts } = await run(async () => {
      calls += 1;
      if (calls === 1) throw cutError({ promptTokens: 30, completionTokens: 20 });
      return reply('REPLY: retried private answer.', { promptTokens: 20, completionTokens: 5 });
    });
    assert.equal(calls, 2, 'one cut try and one retry');
    assert.equal(r.posted, true);
    assert.equal(posts.length, 1);
    assert.deepEqual(cutCalls, [], 'chat answer cut then retried: onCutAnswer never called');
  }

  // 3. the chat model fails
  {
    const { r, cutCalls } = await run(async () => { throw new Error('model down'); });
    assert.equal(r.posted, false);
    assert.equal(r.reason, 'model-failed');
    assert.deepEqual(cutCalls, [], 'chat model failure: onCutAnswer never called');
  }
});

test('#2677 (j) two rows with the same at, in both id orders, give no failed line', () => {
  const at = '2026-09-06T10:01:05.000Z';
  const wake = { kind: 'mention', messageId: 'm1' };
  const turn = (id) => ({ id, at, ok: true, producedPost: 'p1', postedText: 'REPLY: the answer.', wake });
  const failed = (id) => ({ id, at, ok: false, error: 'model failed', wake });
  for (const [turnId, failId] of [['a-turn', 'z-fail'], ['z-turn', 'a-fail']]) {
    assert.deepEqual(settledRoomTurns([turn(turnId), failed(failId)]), [],
      `a turn and a failed row at the same at give no failed line (${turnId}, ${failId})`);
    assert.deepEqual(settledRoomTurns([failed(failId), turn(turnId)]), [],
      `...and input order does not matter (${turnId}, ${failId})`);
  }
});

test('#2677 (p) the second try keeps the guest\'s thinking setting, and a second try that is cut too counts as one call', async () => {
  for (const thinking of [true, false]) {
    const ledgerFile = tmpFile('ledger.jsonl'); const seen = [];
    await guestOnce({
      agent: { ...agentWithLimit(), thinking }, wake: WAKE, ledgerFile,
      callModel: async (agent, messages, opts) => { seen.push(opts.thinking); throw cutError({ promptTokens: 10, completionTokens: 10 }); },
      post: async () => ({ id: 'p1' }),
    });
    assert.deepEqual(seen, [thinking, thinking], 'both tries carry the setting');
    assert.deepEqual(ledgerRows(ledgerFile).map((row) => row.modelCalls), [1, 1], 'each row counts its own call');
  }
});

test('#2677 (q) a cut on the last answer after the lookups ran out still hands the second try what was found', async () => {
  const calls = [];
  const r = await guestOnce({
    agent: { ...agentWithLimit(), toolGrants: ['card_get'] }, wake: WAKE, ledgerFile: tmpFile('ledger.jsonl'), maxHops: 1,
    callModel: async (model, messages, opts) => {
      calls.push({ messages, tools: 'tools' in opts });
      if (calls.length <= 2) return { text: '', toolCalls: [{ id: `c${calls.length}`, name: 'card_get', arguments: { shortId: 42 } }], stopReason: 'tool_calls', usage: null };
      if (calls.length === 3) throw cutError({ promptTokens: 10, completionTokens: 10 });
      return reply('REPLY: found it.', null);
    },
    execute: async () => ({ rows: [{ title: 'THE-TOOL-RESULT' }] }),
    post: async () => ({ id: 'p1' }),
  });
  assert.equal(r.posted, true);
  assert.deepEqual(calls.map((c) => c.tools), [true, true, false, false], 'the last answer and the second try have no tools');
  assert.match(joinedMessages(calls[3].messages), /THE-TOOL-RESULT/);
});
