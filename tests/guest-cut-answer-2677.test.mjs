/**
 * #2677 — a guest's answer runs past its length limit.
 *
 * One retry (bounded by time, keeping the guest's own token limit), a plain-words failure notice of what happened,
 * and a one-shot next-wake line saying the last answer was cut off or ran out of time. No cut text is kept anywhere.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guestOnce, CUT_RETRY_TIMEOUT_MS } from '../core/guest-loop.mjs';
import { ModelAssertionError } from '../core/model-adapter.mjs';

const RETRY_LINE = 'Your answer was cut off because it ran too long, so nobody saw it. Answer again in a few sentences.';
const WAKE = { kind: 'mention', id: 'm1', author: 'author-x', body: '@seat-x what is the board for?', createdAt: '2026-09-06T10:01:00Z' };

const tmpFile = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cut-2677-')), name);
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

test('#2677 (a) the cut answer gets exactly one retry that keeps the guest limit and gets the time budget; usage is the sum', async () => {
  assert.equal(CUT_RETRY_TIMEOUT_MS, 180_000);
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
    assert.equal(r.posted, true);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body, 'short answer.');
    const rows = ledgerRows(ledgerFile);
    assert.equal(rows.length, 2, 'the cut try is its own failed row; the retry is its own row');
    assert.equal(rows[0].ok, false); assert.equal(rows[0].stopReason, 'length');
    assert.equal(rows[0].usage.promptTokens, 100); assert.equal(rows[0].usage.completionTokens, 60);
    assert.equal(rows[1].ok, true);
    assert.equal(rows[1].usage.promptTokens, 140, 'wake usage is both calls summed');
    assert.equal(rows[1].usage.completionTokens, 75);
    assert.equal(rows[1].usage.reasoningTokens, 5);
    assert.equal(rows[1].usage.cachedPromptTokens, 10);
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
  assert.match(notice, /too long/i);
  assert.match(notice, /nothing was posted/i);
  assert.doesNotMatch(notice, /assertion/i);
  assert.doesNotMatch(notice, /expected stop/i);
  assert.doesNotMatch(notice, /got length/i);
  assert.doesNotMatch(notice, /stopReason/i);
  assert.match(notice, /^⚠️ seat-x: I was named/);
  assert.match(notice, /name me again to retry/);
  assert.match(notice, /won't repeat this notice/);
});

test('#2677 (c) no time left for the retry makes no second call and still says the answer was too long', async () => {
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
  assert.match(notice, /answer was too long/i);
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cut-2677-keep-'));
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
