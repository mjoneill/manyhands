/**
 * #2554 — the commons conversation view's automatic post poll is single-flight, bounded by a deadline, and backs off
 * after a failed tick.
 *
 * The real `mountConversationView` runs in jsdom with a fake fetch and captured window timers. Every failing-before row
 * below is RED against the product code before this card: that code started a new poll for every tick / visibility wake
 * even while the previous one was held, passed no AbortSignal to any automatic fetch, and never waited longer after a
 * failed or timed-out tick.
 *
 *   T1  NO OVERLAP: a held poll is not overlapped by later scheduled ticks or a visibility wake; hidden ticks do not
 *       run; becoming visible runs an eligible catch-up at once.
 *   T2  DEADLINE + ABORT + RECOVERY: a poll whose fetch never settles times out with its AbortSignal aborted; after the
 *       backoff, a poll whose response BODY never settles also times out and aborts its signal; a late stale body does
 *       not change the feed; the next eligible tick succeeds and resets the delay.
 *   T3  BACKOFF + RESET: non-OK and rejection both count; waits double 10 s → 20 s → 40 s and cap at 60 s; one
 *       successful empty response resets to the base delay.
 *   T4  FEED PATHS: each validated commit-feed page applies its filtered rows and advances the cursor together (a later
 *       page failure/timeout keeps earlier progress; empty/duplicate rows still advance); a 409 resync commits a fresh
 *       tip only when its list read succeeds; a failed resync does not skip the gap; the null-cursor fallback retries
 *       `tip`, adopts it only when the `since` read succeeds, and moves onto the feed.
 *   T4b NO-NEW-ROWS CURSOR: duplicate-only and empty pages commit their cursor before a later page fails; the retry
 *       resumes from that cursor.
 *   T4c PER-PAGE DEADLINE: pages whose individual waits fit but whose total crosses the deadline apply as they arrive;
 *       first two land once, retry starts at page three, the expired attempt's late page changes nothing, no gaps/repeats.
 *   T5  REACTIONS: reactions have their own bounded retry/backoff and AbortSignal — its non-OK / rejection / timeout
 *       neither backs off post polls nor retries reactions at full speed; a stale late body is ignored and it recovers.
 *   T6  DISPOSE: destroy stops the timer/listener and aborts an in-flight tick's signal.
 *   T7  INDEPENDENT REACTIONS: failing and hung reactions neither delay the next eligible post read nor drive post
 *       backoff, reaction retries back off independently, and both recover.
 *   T8  DISPOSE REACTIONS: destroy aborts an in-flight reactions read and stops its retry.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { mountConversationView } from '../core/conversation-view.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 1000, step = 2) => {
  const end = performance.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (performance.now() > end) return v;
    await sleep(step);
  }
};
const settle = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise((r) => setImmediate(r));
};
const jsonResponse = (body, { status = 200, ok = status >= 200 && status < 300 } = {}) => ({
  ok, status, json: async () => body,
});
const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

function mountHarness({ handler, pollMs = 60_000, pollTimeoutMs = 25, feed = false, onMessages } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>', { pretendToBeVisual: true });
  const { window } = dom;
  const doc = window.document;
  Object.defineProperty(window, '__SCRUM_COMMIT_FEED__', { configurable: true, value: feed });
  let visibility = 'visible';
  Object.defineProperty(doc, 'visibilityState', { configurable: true, get: () => visibility });
  const intervals = new Map();
  let nextId = 1;
  window.setInterval = (fn, ms) => { const id = nextId++; intervals.set(id, { fn, ms }); return id; };
  window.clearInterval = (id) => { intervals.delete(id); };
  const calls = [];
  const h = {
    dom, window, doc, intervals, calls,
    handler: handler || (async () => jsonResponse([])),
    visibility: () => visibility,
    tick() { for (const { fn } of [...intervals.values()]) fn(); },
    setVisibility(next, fire = true) {
      visibility = next;
      if (fire) doc.dispatchEvent(new window.Event('visibilitychange'));
    },
    async ready() {
      assert.ok(await until(() => intervals.size === 1, 1000), 'the view installed its poll timer after load');
      await settle();
      calls.length = 0;
    },
  };
  const fetchImpl = (url, init) => {
    const call = {
      url: String(url), init, signal: init && init.signal,
      at: Date.now(),
    };
    calls.push(call);
    return h.handler(call);
  };
  h.view = mountConversationView({
    mount: doc.getElementById('mount'),
    fetchImpl,
    actors: ['ada'],
    poll: true,
    pollMs,
    pollTimeoutMs,
    onMessages,
  });
  h.destroy = () => {
    try { h.view.destroy(); } catch { /* already gone */ }
    try { dom.window.close(); } catch { /* jsdom teardown */ }
  };
  return h;
}

const convCalls = (h) => h.calls.filter((c) => c.url.includes('/api/conversations'));

test('#2554 T1 — a held poll is not overlapped across ticks or a visibility wake; hidden pauses and visible catch-up at once', async () => {
  const held = deferred();
  const h = mountHarness({ pollMs: 60_000 });
  try {
    let polls = 0;
    await h.ready();
    h.handler = async (c) => {
      if (c.url.includes('/api/reactions/top')) return jsonResponse({ top: [] });
      if (c.url.includes('/api/reactions')) return jsonResponse({ enabled: false, reactions: {} });
      polls += 1;
      if (polls === 1) return held.promise;
      return jsonResponse([]);
    };

    h.tick();   // first poll is held
    await until(() => polls === 1);
    assert.equal(polls, 1, 'CONTROL: the first tick started one poll');

    h.tick(); h.tick();          // scheduled ticks while the first is waiting
    h.setVisibility('visible');  // a visibility wake while it is still waiting
    await settle();
    assert.equal(polls, 1, 'no tick or visibility wake starts a second poll while the first is in flight');

    h.setVisibility('hidden');
    h.tick(); h.tick();
    await settle();
    assert.equal(polls, 1, 'a hidden tab does not poll');

    held.resolve(jsonResponse([]));
    await settle();
    h.setVisibility('hidden');   // still hidden
    const afterRelease = polls;
    h.tick();
    await settle();
    assert.equal(polls, afterRelease, 'still no poll while hidden after the held one settled');

    h.setVisibility('visible');  // eligible wake: runs at once, not at the 60 s interval
    await until(() => polls === afterRelease + 1, 150);
    assert.equal(polls, afterRelease + 1, 'becoming visible runs an eligible catch-up immediately');
  } finally {
    held.resolve(jsonResponse([]));
    h.destroy();
  }
});

test('#2554 T2 — never-resolving fetch and body time out with AbortSignal; stale late body ignored; recovery resets delay', async () => {
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  const heldFetch = deferred();
  const heldBody = deferred();
  const messagesSeen = [];
  const h = mountHarness({ pollMs: 20, pollTimeoutMs: 25, onMessages: (m) => messagesSeen.push(m.map((x) => x.id).join(',')) });
  try {
    await h.ready();
    messagesSeen.length = 0;
    let call = 0;
    h.handler = async (c) => {
      if (c.url.includes('/api/reactions/top')) return jsonResponse({ top: [] });
      if (c.url.includes('/api/reactions')) return jsonResponse({ enabled: false, reactions: {} });
      call += 1;
      if (call === 1) return heldFetch.promise;   // the fetch itself never resolves
      if (call === 2) return { ok: true, status: 200, json: () => heldBody.promise };   // headers arrive, body never resolves
      if (call === 3) return jsonResponse([]);   // successful empty read
      return jsonResponse([{ id: 'recovered', author: 'ada', body: 'after backoff', createdAt: '2026-12-22T01:02:03.000Z' }]);
    };

    h.tick();
    await until(() => convCalls(h)[0]?.signal?.aborted === true, 500);
    const first = convCalls(h)[0];
    assert.ok(first && first.signal, 'the automatic poll passed an AbortSignal to fetch');
    assert.equal(first.signal.aborted, true, 'the never-resolving fetch is aborted at the deadline');

    // The failed tick waits at least one doubled backoff; an immediate tick is skipped.
    await settle();
    h.tick();
    await settle();
    assert.equal(call, 1, 'a tick during failure backoff starts nothing');
    now += 40;   // 20 s base × 2^1 = 40 ms
    h.tick();
    await until(() => convCalls(h)[1]?.signal?.aborted === true, 500);
    const second = convCalls(h)[1];
    assert.ok(second && second.signal, 'the next tick carries its own AbortSignal');
    assert.equal(second.signal.aborted, true, 'a never-resolving response body is cancelled by aborting the signal');

    // A response that lands after the timeout must not change the feed or call onMessages.
    heldBody.resolve([{ id: 'stale-late', author: 'ada', body: 'stale late body', createdAt: '2026-12-22T01:01:01.000Z' }]);
    await settle();
    assert.equal(h.doc.body.textContent.includes('stale late body'), false, 'a stale late body does not render');
    assert.equal(messagesSeen.some((ids) => ids.includes('stale-late')), false, 'a stale late body does not reach onMessages');

    await settle();
    now += 80;   // 20 s base × 2^2 = 80 ms
    h.tick();
    await until(() => call === 3, 500);
    await settle();
    assert.equal(convCalls(h)[2]?.signal?.aborted, false, 'the recovered tick is not aborted');
    assert.equal(h.doc.body.textContent.includes('No messages yet'), true, 'CONTROL: successful empty response kept the empty feed');

    // The empty success reset the delay, so another tick is immediately eligible at the same clock.
    h.tick();
    await until(() => call === 4, 500);
    await settle();
    assert.equal(h.doc.body.textContent.includes('after backoff'), true, 'after backoff a normal tick recovers and renders new posts');
  } finally {
    heldFetch.resolve(jsonResponse([]));
    heldBody.resolve([]);
    Date.now = realNow;
    h.destroy();
  }
});

test('#2554 T3 — failures double 10 s → 20 s → 40 s and cap at 60 s; an empty success resets the delay', async () => {
  const realNow = Date.now;
  let now = 2_000_000;
  Date.now = () => now;
  const h = mountHarness({ pollMs: 5000, pollTimeoutMs: 10_000 });
  try {
    await h.ready();
    const sequence = [
      () => jsonResponse({ error: 'busy' }, { status: 503 }),
      async () => { throw new TypeError('network down'); },
      () => jsonResponse({ error: 'busy' }, { status: 503 }),
      async () => { throw new Error('rejected'); },
      () => jsonResponse([]),
      () => jsonResponse({ error: 'busy' }, { status: 503 }),
      () => jsonResponse([]),
    ];
    h.handler = async (c) => {
      if (c.url.includes('/api/reactions')) return jsonResponse({ enabled: false, reactions: {} });
      const next = sequence.shift();
      assert.ok(next, 'unexpected extra poll request');
      return next();
    };
    const tick = async (delta) => { now += delta; h.tick(); await settle(); };
    const n = () => convCalls(h).length;

    await tick(0);
    assert.equal(n(), 1, 'first non-OK is a failure');
    await tick(0);
    assert.equal(n(), 1, 'same-time tick is inside the first backoff');
    await tick(9999);
    assert.equal(n(), 1, 'one ms before 10 s does nothing');
    await tick(1);
    assert.equal(n(), 2, 'at 10 s the first failure backoff expires');
    await tick(19_999);
    assert.equal(n(), 2, 'one ms before 20 s does nothing');
    await tick(1);
    assert.equal(n(), 3, 'a rejection doubled the wait to 20 s');
    await tick(39_999);
    assert.equal(n(), 3);
    await tick(1);
    assert.equal(n(), 4, 'the next wait is 40 s');
    await tick(59_999);
    assert.equal(n(), 4, '80 s would be next, capped to 60 s');
    await tick(1);
    assert.equal(n(), 5, 'the cap lets it run at 60 s');
    await tick(0);
    assert.equal(n(), 6, 'a successful empty response resets the delay so the next tick is eligible at once');
    await tick(9999);
    assert.equal(n(), 6, 'after reset the first failure again waits 10 s, not 60 s');
    await tick(1);
    assert.equal(n(), 7, 'and recovers at 10 s');
    assert.ok(convCalls(h).every((c) => c.signal && !c.signal.aborted), 'every automatic fetch carries its tick AbortSignal');
  } finally {
    Date.now = realNow;
    h.destroy();
  }
});

test('#2554 T4 — feed rows, 409 resync continuity, and null-cursor tip fallback', async () => {
  const realNow = Date.now;
  let now = 3_000_000;
  Date.now = () => now;
  const h = mountHarness({
    feed: true, pollMs: 5000, pollTimeoutMs: 10_000,
    handler: async (c) => {
      if (c.url.includes('/api/reactions')) return jsonResponse({ enabled: false, reactions: {} });
      if (c.url.includes('/api/conversations?afterCommit=tip')) return jsonResponse({ nextAfterCommit: 'gc1.initial', conversations: [] });
      return jsonResponse([]);
    },
  });
  try {
    await h.ready();
    const tick = async (delta = 0) => { now += delta; h.tick(); await settle(); };
    let phase = 'rows';
    h.handler = async (c) => {
      if (c.url.includes('/api/reactions/top')) return jsonResponse({ top: [] });
      if (c.url.includes('/api/reactions?')) return jsonResponse({ enabled: false, reactions: {} });
      if (c.url.includes('afterCommit=tip')) {
        return jsonResponse({ nextAfterCommit: phase === 'resync-ok' ? 'gc1.after-resync' : 'gc1.fresh', conversations: [] });
      }
      if (c.url.includes('/api/conversations?limit=50')) {
        if (phase === 'resync-fail') return jsonResponse({ error: 'busy' }, { status: 503 });
        if (phase === 'resync-ok') return jsonResponse([{ id: 'm3', author: 'ada', body: 'from resync list', createdAt: '2026-12-22T02:01:00.000Z' }]);
      }
      if (c.url.includes('afterCommit=gc1.initial')) return jsonResponse({ phase: 'catching-up', conversations: [{ id: 'm2', author: 'ada', body: 'row from feed', createdAt: '2026-12-22T02:00:00.000Z' }], nextAfterCommit: 'gc1.next' });
      if (c.url.includes('afterCommit=gc1.next')) return jsonResponse({ phase: 'live', conversations: [], nextAfterCommit: 'gc1.latest' });
      if (c.url.includes('afterCommit=gc1.latest')) {
        if (phase === 'rows') return jsonResponse({ error: 'busy' }, { status: 503 });
        return jsonResponse({}, { status: 409 });
      }
      return jsonResponse([], { status: 500 });
    };
    h.calls.length = 0;

    // Two feed pages, the second holding an empty live page: both apply and the cursor reaches gc1.latest.
    await tick();
    assert.ok(h.calls.some((c) => c.url.includes('afterCommit=gc1.initial')), 'first frame reads from the load cursor');
    assert.ok(h.calls.some((c) => c.url.includes('afterCommit=gc1.next')), 'second page follows the returned cursor');
    assert.equal(h.doc.body.textContent.includes('row from feed'), true, 'feed rows render');

    // A non-OK rows read is a failure and keeps the cursor.
    h.calls.length = 0;
    await tick();
    assert.ok(h.calls.some((c) => c.url.includes('afterCommit=gc1.latest')), 'failed rows read asked from the committed cursor');
    h.calls.length = 0;
    await tick(0);
    assert.equal(convCalls(h).length, 0, 'while backing off no new feed read starts');
    await tick(9999);
    assert.equal(convCalls(h).length, 0, 'just before 10 s still backed off');

    // At the first backoff's end, 409 resync: a failed list read must not commit the fresh tip or skip the gap.
    phase = 'resync-fail';
    await tick(1);
    assert.ok(h.calls.some((c) => c.url.includes('afterCommit=gc1.latest')), '409 asks from the old committed cursor');
    assert.ok(h.calls.some((c) => c.url.includes('afterCommit=tip')), 'the 409 resync reads a fresh tip');
    assert.ok(h.calls.some((c) => c.url === '/api/conversations?limit=50'), 'and then the list');
    h.calls.length = 0;
    await tick(0);
    assert.equal(convCalls(h).length, 0, 'failed resync counts as a failure and backs off');
    await tick(19_999);
    assert.equal(convCalls(h).length, 0);
    // second failure wait = 20 s; now eligible, retry resync successfully
    phase = 'resync-ok';
    await tick(1);
    assert.ok(h.calls.some((c) => c.url.includes('afterCommit=gc1.latest')), 'the failed fresh tip was not committed; old cursor is retried');
    assert.ok(h.calls.some((c) => c.url.includes('afterCommit=tip')), 'a fresh tip is read again');
    assert.equal(h.calls.some((c) => c.url.includes('afterCommit=gc1.fresh')), false, 'the failed resync cursor was never polled');
    assert.equal(h.doc.body.textContent.includes('from resync list'), true, 'successful resync merges the list');
    h.calls.length = 0;
    h.handler = async (c) => {
      if (c.url.includes('/api/reactions')) return jsonResponse({ enabled: false, reactions: {} });
      if (c.url.includes('/api/conversations') && c.url.includes('afterCommit=gc1.after-resync')) {
        assert.equal(c.signal?.aborted, false);
        return jsonResponse({ phase: 'live', conversations: [], nextAfterCommit: 'gc1.after-resync' });
      }
      return jsonResponse([], { status: 500 });
    };
    await tick(0);
    assert.ok(h.calls.some((c) => c.url.includes('afterCommit=gc1.after-resync')), 'the successful resync cursor is used by the next tick');
  } finally {
    Date.now = realNow;
    h.destroy();
  }

  // Null-cursor fallback under the feed flag: retry tip, adopt only when since answered.
  const realNow2 = Date.now;
  let now2 = 4_000_000;
  Date.now = () => now2;
  const f = mountHarness({
    feed: true, pollMs: 5000, pollTimeoutMs: 10_000,
    handler: async (c) => {
      if (c.url.includes('/api/reactions')) return jsonResponse({ enabled: false, reactions: {} });
      if (c.url.includes('/api/conversations?afterCommit=tip')) return jsonResponse({ error: 'busy' }, { status: 503 });
      return jsonResponse([]);
    },
  });
  try {
    await f.ready();
    const tick = async (delta = 0) => { now2 += delta; f.tick(); await settle(); };
    let step = 0;
    f.handler = async (c) => {
      if (c.url.includes('/api/reactions/top')) return jsonResponse({ top: [] });
      if (c.url.includes('/api/reactions?')) return jsonResponse({ enabled: false, reactions: {} });
      if (c.url.includes('afterCommit=tip')) {
        step += 1;
        if (step === 1) return jsonResponse({ error: 'busy' }, { status: 503 });
        if (step === 2) return jsonResponse({ nextAfterCommit: 'gc1.adopt', conversations: [] });
        return jsonResponse({ nextAfterCommit: 'gc1.adopted', conversations: [] });
      }
      if (c.url.includes('/api/conversations?since=') || c.url === '/api/conversations?limit=50') {
        // Step 2's since read is non-OK; step 3's is a success with a row; later is feed.
        if (step === 2) return jsonResponse({ error: 'busy' }, { status: 503 });
        if (step === 3) return jsonResponse([{ id: 'm4', author: 'ada', body: 'from since fallback', createdAt: '2026-12-22T03:00:00.000Z' }]);
        return jsonResponse([]);
      }
      if (c.url.includes('afterCommit=gc1.adopted')) {
        assert.equal(step, 3, 'the retried tip was adopted only after since answered');
        return jsonResponse({ phase: 'live', conversations: [], nextAfterCommit: 'gc1.adopted' });
      }
      return jsonResponse([], { status: 500 });
    };
    f.calls.length = 0;

    await tick();
    assert.equal(step, 1, 'a failed tip retry counts as a failure');
    await tick(0);
    assert.equal(step, 1, 'the pointer stays on the backoff');
    await tick(9999);
    assert.equal(step, 1);
    await tick(1);
    assert.equal(step, 2, 'after the first backoff the tip is retried');
    await tick(0);
    assert.equal(step, 2, 'a non-OK since read counts as a failure even when the tip answered');
    await tick(19_999);
    assert.equal(step, 2);
    await tick(1);
    assert.equal(step, 3, 'the third tip retry is eligible after doubling');
    await tick(0);
    assert.ok(f.calls.some((c) => c.url.includes('afterCommit=gc1.adopted')), 'after since succeeds the cursor moves onto the commit feed');
    assert.equal(f.doc.body.textContent.includes('from since fallback'), true, 'the fallback since rows still arrive');
  } finally {
    Date.now = realNow2;
    f.destroy();
  }
});

test('#2554 T5 — reactions have independent retry/backoff and signal; posts keep reading; stale late body ignored and recovery works', async () => {
  const realNow = Date.now;
  let now = 5_000_000;
  Date.now = () => now;
  const held = deferred();
  let initial = true;
  const h = mountHarness({
    pollMs: 20, pollTimeoutMs: 25,
    handler: async (c) => {
      if (c.url.includes('/api/reactions/top')) return jsonResponse({ top: [] });
      if (c.url.includes('/api/reactions?')) return jsonResponse({ enabled: true, reactions: {} });
      if (c.url.includes('/api/conversations')) {
        if (initial) return jsonResponse([{ id: 'm1', author: 'ada', body: 'reactable post', createdAt: '2026-12-22T04:00:00.000Z' }]);
        return jsonResponse([]);
      }
      return jsonResponse([]);
    },
  });
  try {
    // Wait for load to install the poll timer, then switch off the initial marker.
    await until(() => h.intervals.size === 1, 1000);
    initial = false;
    await settle();
    h.calls.length = 0;
    const reaction = () => h.calls.find((c) => c.url.includes('/api/reactions?'));
    let mode = 'non-ok';
    h.handler = async (c) => {
      if (c.url.includes('/api/reactions/top')) return jsonResponse({ top: [] });
      if (c.url.includes('/api/reactions?')) {
        if (mode === 'non-ok') return jsonResponse({ error: 'busy' }, { status: 503 });
        if (mode === 'reject') throw new TypeError('reaction network down');
        if (mode === 'hang') return { ok: true, status: 200, json: () => held.promise };
        if (mode === 'ok') return jsonResponse({ enabled: true, reactions: { m1: [{ emoji: '🔥', by: ['ada'] }] } });
      }
      return jsonResponse([]);
    };
    const tick = async (delta = 0) => { now += delta; h.tick(); await settle(); };

    await tick();
    await tick(0);
    assert.equal(h.calls.filter((c) => c.url.includes('/api/reactions?')).length, 1, 'non-OK reactions read backs off');
    assert.equal(convCalls(h).length, 2, 'the failing reactions read does not put post reads into backoff');
    await tick(39);
    assert.equal(h.calls.filter((c) => c.url.includes('/api/reactions?')).length, 1);
    assert.equal(convCalls(h).length, 3, 'posts still read while reaction retry waits');
    assert.ok(reaction()?.signal, 'the reactions read carries its own AbortSignal');

    mode = 'reject';
    await tick(1);   // at 40 ms (base 20 ms x 2) it retries; rejection doubles the wait to 80 ms
    assert.equal(h.calls.filter((c) => c.url.includes('/api/reactions?')).length, 2);
    await tick(79);
    assert.equal(h.calls.filter((c) => c.url.includes('/api/reactions?')).length, 2);

    mode = 'hang';
    await tick(1);   // at 80 ms; the body hangs and times out after the real deadline
    assert.equal(h.calls.filter((c) => c.url.includes('/api/reactions?')).length, 3);
    const r3 = h.calls.filter((c) => c.url.includes('/api/reactions?')).at(-1);
    await until(() => r3.signal?.aborted === true, 500);
    assert.equal(r3.signal.aborted, true, 'a hanging reactions body is aborted at its deadline');
    held.resolve({ enabled: true, reactions: { m1: [{ emoji: '👎', by: ['ada'] }] } });
    await settle();
    assert.equal(h.doc.body.textContent.includes('👎'), false, 'a stale late reactions body does not paint');

    mode = 'ok';
    await tick(159);
    assert.equal(h.calls.filter((c) => c.url.includes('/api/reactions?')).length, 3, 'just before 160 ms still backed off');
    await tick(1);   // 20 x 2^3 = 160 ms
    assert.equal(h.calls.filter((c) => c.url.includes('/api/reactions?')).length, 4, 'the next eligible tick asks again');
    assert.equal(h.doc.body.textContent.includes('🔥'), true, 'a successful reactions response recovers and paints');
  } finally {
    held.resolve({ enabled: true, reactions: {} });
    Date.now = realNow;
    h.destroy();
  }
});

test('#2554 T6 — destroy stops polling and aborts an in-flight tick', async () => {
  const held = deferred();
  const h = mountHarness({ pollMs: 60_000, pollTimeoutMs: 10_000 });
  try {
    await h.ready();
    h.handler = async (c) => {
      if (c.url.includes('/api/reactions')) return jsonResponse({ enabled: false, reactions: {} });
      return held.promise;
    };
    h.tick();
    await until(() => h.calls.some((c) => c.signal), 500);
    const call = h.calls.find((c) => c.signal);
    assert.equal(call.signal.aborted, false, 'CONTROL: the held poll is pending before destroy');
    h.view.destroy();
    await until(() => call.signal.aborted === true, 500);
    assert.equal(call.signal.aborted, true, 'destroy aborts the pending fetch/body signal');
    assert.equal(h.intervals.size, 0, 'destroy removed the interval');
    const before = h.calls.length;
    h.setVisibility('visible');
    h.tick();
    await settle();
    assert.equal(h.calls.length, before, 'no wake or tick starts work after destroy');
  } finally {
    held.resolve(jsonResponse([]));
    try { h.dom.window.close(); } catch { /* gone */ }
  }
});

test('#2554 T4b — duplicate-only and empty commit-feed pages still commit their cursor before a later page fails', async () => {
  const realNow = Date.now;
  let now = 7_000_000;
  Date.now = () => now;
  const h = mountHarness({
    feed: true, pollMs: 5000, pollTimeoutMs: 10_000,
    handler: async (c) => {
      if (c.url.includes('/api/reactions')) return jsonResponse({ enabled: false, reactions: {} });
      if (c.url.includes('/api/conversations?afterCommit=tip')) return jsonResponse({ nextAfterCommit: 'gc1.initial', conversations: [] });
      return jsonResponse([]);
    },
  });
  try {
    await h.ready();
    const pageM1 = { id: 'm1', author: 'ada', body: 'page one post', createdAt: '2026-12-22T04:00:00.000Z' };
    const pageM2 = { id: 'm2', author: 'ada', body: 'later page post', createdAt: '2026-12-22T04:01:00.000Z' };
    let afterEmptyAttempts = 0;
    h.handler = async (c) => {
      if (c.url.includes('/api/reactions/top')) return jsonResponse({ top: [] });
      if (c.url.includes('/api/reactions?')) return jsonResponse({ enabled: false, reactions: {} });
      if (c.url.includes('afterCommit=gc1.initial')) return jsonResponse({ phase: 'catching-up', conversations: [pageM1], nextAfterCommit: 'gc1.dup' });
      if (c.url.includes('afterCommit=gc1.dup')) return jsonResponse({ phase: 'catching-up', conversations: [pageM1], nextAfterCommit: 'gc1.empty' });
      if (c.url.includes('afterCommit=gc1.empty')) return jsonResponse({ phase: 'catching-up', conversations: [], nextAfterCommit: 'gc1.after-empty' });
      if (c.url.includes('afterCommit=gc1.after-empty')) {
        afterEmptyAttempts += 1;
        if (afterEmptyAttempts === 1) return jsonResponse({ error: 'busy' }, { status: 503 });
        return jsonResponse({ phase: 'live', conversations: [pageM2], nextAfterCommit: 'gc1.live' });
      }
      if (c.url.includes('afterCommit=gc1.live')) return jsonResponse({ phase: 'live', conversations: [], nextAfterCommit: 'gc1.live' });
      return jsonResponse([], { status: 500 });
    };
    h.calls.length = 0;
    h.tick();
    await until(() => afterEmptyAttempts === 1, 500);
    await settle();
    const urls = convCalls(h).map((c) => c.url);
    for (const cursor of ['gc1.initial', 'gc1.dup', 'gc1.empty', 'gc1.after-empty']) {
      assert.ok(urls.some((u) => u.includes('afterCommit=' + cursor)), `cursor ${cursor} was followed: ${urls.join(' , ')}`);
    }
    assert.deepEqual([...h.doc.querySelectorAll('.cv-msg')].map((e) => e.dataset.id), ['m1'],
      'the earlier page landed before the later failure, and the duplicate/empty pages added nothing twice');
    // The failure backed the tick off; the cursor from the duplicate and empty pages is already committed.
    h.calls.length = 0;
    now += 9999;
    h.tick();
    await settle();
    assert.equal(convCalls(h).length, 0, 'no post read starts before the failure backoff');
    h.calls.length = 0;
    now += 1;
    h.tick();
    await until(() => h.doc.body.textContent.includes('later page post'), 500);
    await settle();
    assert.equal(convCalls(h)[0]?.url, '/api/conversations?afterCommit=gc1.after-empty&limit=200',
      'the retry resumes from the no-new-rows pages\' committed cursor');
    assert.deepEqual([...h.doc.querySelectorAll('.cv-msg')].map((e) => e.dataset.id), ['m1', 'm2'],
      'the retried later page lands once and earlier rows stay once');
  } finally {
    Date.now = realNow;
    h.destroy();
  }
});

test('#2554 T4c — commit-feed pages apply per page before the tick deadline: first two land once, retry resumes at page three, late page ignored, no gaps or repeats', async () => {
  const realNow = Date.now;
  let now = 9_000_000;
  Date.now = () => now;
  const PAGE_WAIT = 160;   // each page's wait fits the 400 ms deadline on its own...
  const DEADLINE = 400;    // ...first two land at ~320 ms, the third would land at ~480 ms past it
  const h = mountHarness({
    feed: true, pollMs: 5000, pollTimeoutMs: DEADLINE,
    handler: async (c) => {
      if (c.url.includes('/api/reactions/top')) return jsonResponse({ top: [] });
      if (c.url.includes('/api/reactions?')) return jsonResponse({ enabled: false, reactions: {} });
      if (c.url.includes('/api/conversations?afterCommit=tip')) return jsonResponse({ nextAfterCommit: 'gc1.initial', conversations: [] });
      return jsonResponse([]);
    },
  });
  try {
    await h.ready();
    const post = (id, n) => ({ id, author: 'ada', body: `post ${n}`, createdAt: `2026-12-22T08:00:0${n}.000Z` });
    let p3Calls = 0;
    h.handler = async (c) => {
      if (c.url.includes('/api/reactions/top')) return jsonResponse({ top: [] });
      if (c.url.includes('/api/reactions?')) return jsonResponse({ enabled: false, reactions: {} });
      if (c.url.includes('afterCommit=gc1.initial')) {
        await sleep(PAGE_WAIT);
        return jsonResponse({ phase: 'catching-up', conversations: [post('m1', 1)], nextAfterCommit: 'gc1.p2' });
      }
      if (c.url.includes('afterCommit=gc1.p2')) {
        await sleep(PAGE_WAIT);
        return jsonResponse({ phase: 'catching-up', conversations: [post('m2', 2)], nextAfterCommit: 'gc1.p3' });
      }
      if (c.url.includes('afterCommit=gc1.p3')) {
        p3Calls += 1;
        if (p3Calls === 1) {
          await sleep(PAGE_WAIT);   // first attempt's page three resolves after the tick expired
          return jsonResponse({ phase: 'catching-up', conversations: [post('late-only', 99), post('m3', 3)], nextAfterCommit: 'gc1.p4' });
        }
        return jsonResponse({ phase: 'catching-up', conversations: [post('m3', 3)], nextAfterCommit: 'gc1.p4' });
      }
      if (c.url.includes('afterCommit=gc1.p4')) {
        return jsonResponse({ phase: 'live', conversations: [post('m4', 4)], nextAfterCommit: 'gc1.live' });
      }
      if (c.url.includes('afterCommit=gc1.live')) {
        return jsonResponse({ phase: 'live', conversations: [], nextAfterCommit: 'gc1.live' });
      }
      return jsonResponse([], { status: 500 });
    };
    const ids = () => [...h.doc.querySelectorAll('.cv-msg')].map((e) => e.dataset.id);
    h.calls.length = 0;
    h.tick();
    await until(() => p3Calls === 1 && convCalls(h).some((c) => c.url.includes('afterCommit=gc1.p3') && c.signal?.aborted === true), 1000);
    // Let the expired attempt's late page-three body arrive and settle.
    await sleep(PAGE_WAIT + 80);
    await settle();
    assert.deepEqual(ids(), ['m1', 'm2'], 'the first two pages applied once each before the deadline');
    assert.equal(h.doc.body.textContent.includes('late-only'), false, 'the late response from the expired attempt changed nothing');
    assert.equal(h.doc.body.textContent.includes('post 3'), false, 'page three did not apply after expiry');

    // One failure backs the post poll off: base 5000 x 2 = 10000; no retry before it.
    h.calls.length = 0;
    now += 9999;
    h.tick();
    await settle();
    assert.equal(p3Calls, 1, 'inside the failure backoff the expired attempt is not retried');
    assert.equal(convCalls(h).length, 0, 'no post read starts while backed off');

    // At the backoff boundary the retry resumes from the committed page-three cursor.
    h.calls.length = 0;
    now += 1;
    h.tick();
    await until(() => p3Calls === 2, 500);
    await settle();
    const retryUrls = convCalls(h).map((c) => c.url);
    assert.ok(retryUrls[0]?.includes('afterCommit=gc1.p3'), `the retry starts at page three: ${retryUrls.join(' , ')}`);
    assert.equal(retryUrls.some((u) => u.includes('gc1.initial') || u.includes('gc1.p2')), false,
      `the already-committed first two pages are not re-read: ${retryUrls.join(' , ')}`);
    assert.deepEqual(ids(), ['m1', 'm2', 'm3', 'm4'], 'all posts appear once, in order, with no gaps or repeats');
    assert.equal(h.doc.body.textContent.includes('late-only'), false, 'the stale row from the expired attempt never appears');
    assert.equal(h.doc.body.textContent.split('post 1').length - 1, 1, 'post 1 is rendered once');
    assert.equal(h.doc.body.textContent.split('post 2').length - 1, 1, 'post 2 is rendered once');
    assert.equal(h.doc.body.textContent.split('post 3').length - 1, 1, 'post 3 is rendered once');
    assert.equal(h.doc.body.textContent.split('post 4').length - 1, 1, 'post 4 is rendered once');
  } finally {
    Date.now = realNow;
    h.destroy();
  }
});

test('#2554 T7 — failing and hung reactions back off independently without delaying the next eligible post read; both recover', async () => {
  const realNow = Date.now;
  let now = 8_000_000;
  Date.now = () => now;
  const held = deferred();
  let initial = true;
  const h = mountHarness({
    pollMs: 5000, pollTimeoutMs: 120,
    handler: async (c) => {
      if (c.url.includes('/api/reactions/top')) return jsonResponse({ top: [] });
      if (c.url.includes('/api/reactions?')) return jsonResponse({ enabled: true, reactions: {} });
      if (c.url.includes('/api/conversations')) {
        if (initial) return jsonResponse([{ id: 'm1', author: 'ada', body: 'initial post', createdAt: '2026-12-22T06:00:00.000Z' }]);
        return jsonResponse([]);
      }
      return jsonResponse([]);
    },
  });
  try {
    await until(() => h.intervals.size === 1, 1000);
    initial = false;
    await settle();
    h.calls.length = 0;
    const reactions = () => h.calls.filter((c) => c.url.includes('/api/reactions?'));
    const posts = () => convCalls(h);
    let postSeq = 1;
    let reactionMode = 'fail';
    h.handler = async (c) => {
      if (c.url.includes('/api/reactions/top')) return jsonResponse({ top: [] });
      if (c.url.includes('/api/reactions?')) {
        if (reactionMode === 'fail') return jsonResponse({ error: 'busy' }, { status: 503 });
        if (reactionMode === 'hang') return { ok: true, status: 200, json: () => held.promise };
        return jsonResponse({ enabled: true, reactions: { m1: [{ emoji: '🔥', by: ['ada'] }] } });
      }
      postSeq += 1;
      return jsonResponse([{ id: `m${postSeq}`, author: 'ada', body: `post ${postSeq}`, createdAt: `2026-12-22T06:00:0${postSeq}.000Z` }]);
    };
    const tick = async (delta = 0) => { now += delta; h.tick(); await settle(); };

    // Tick 1: post read succeeds and renders; reaction read 503s and backs off (base 5000 x 2^1 = 10000).
    await tick();
    assert.equal(posts().length, 1, 'the post read ran');
    assert.equal(reactions().length, 1, 'the reaction read ran once');
    assert.equal(h.doc.body.textContent.includes('post 2'), true, 'the post rendered');

    // Next eligible post tick at +pollMs: it must run even though reactions are still in backoff.
    await tick(5000);
    assert.equal(posts().length, 2, 'a failing reaction read did not back off the post poll');
    assert.equal(h.doc.body.textContent.includes('post 3'), true, 'the next post rendered while reactions waited');
    assert.equal(reactions().length, 1, 'the failing reaction read did not retry at full speed');

    await tick(4999);   // 9999 ms after the reaction failure: still inside its 10000 ms wait
    assert.equal(posts().length, 3, 'posts still read at the next tick');
    assert.equal(reactions().length, 1, 'still no early reaction retry');

    // At exactly +10000 the reaction retries, now hanging; the post read on the same tick lands independently.
    reactionMode = 'hang';
    await tick(1);
    assert.equal(posts().length, 4, 'the post read ran on the tick the hung reaction started');
    assert.equal(reactions().length, 2, 'the reaction retried at its boundary');
    const hung = reactions()[1];
    assert.ok(hung && hung.signal, 'the hung reaction read carries its own AbortSignal');
    assert.equal(h.doc.body.textContent.includes('post 5'), true, 'the post did not wait for the hung reaction');

    // Another eligible post tick while the reaction is still hung must not be delayed by it.
    await tick();
    assert.equal(posts().length, 5, 'the next eligible post read is not delayed by the hung reaction');
    assert.equal(reactions().length, 2, 'the hung reaction is single-flight, not stacked');

    // The reaction deadline aborts its own signal; its late body changes nothing.
    await until(() => hung.signal?.aborted === true, 500);
    assert.equal(hung.signal.aborted, true, 'the hung reaction is aborted at its deadline');
    held.resolve({ enabled: true, reactions: { m1: [{ emoji: '👎', by: ['ada'] }] } });
    await settle();
    assert.equal(h.doc.body.textContent.includes('👎'), false, 'the stale late reaction body is ignored');

    // Timeout failure #2 doubles the reaction wait to 5000 x 2^2 = 20000 from the timeout (fake now unchanged).
    reactionMode = 'ok';
    await tick(5000);
    assert.equal(posts().length, 6, 'posts keep reading during the reaction backoff');
    assert.equal(reactions().length, 2, 'the timed-out reaction is backed off, not retried every tick');
    await tick(14_999);
    assert.equal(posts().length, 7, 'posts still read just before the reaction retry');
    assert.equal(reactions().length, 2, 'one ms before the doubled reaction wait nothing retries');
    await tick(1);
    assert.equal(posts().length, 8, 'the post read recovers on the same tick');
    assert.equal(reactions().length, 3, 'the reaction read retries when its own backoff expires');
    assert.equal(h.doc.body.textContent.includes('🔥'), true, 'the successful reaction repaints and recovers');

    // Success reset the reaction backoff too: the next tick reads both again.
    await tick();
    assert.equal(posts().length, 9, 'posts continue after recovery');
    assert.equal(reactions().length, 4, 'the successful reaction reset its backoff');
  } finally {
    held.resolve({ enabled: true, reactions: {} });
    Date.now = realNow;
    h.destroy();
  }
});

test('#2554 T8 — destroy aborts an in-flight reactions read and stops its retry', async () => {
  const held = deferred();
  let initial = true;
  const h = mountHarness({
    pollMs: 60_000, pollTimeoutMs: 10_000,
    handler: async (c) => {
      if (c.url.includes('/api/reactions/top')) return jsonResponse({ top: [] });
      if (c.url.includes('/api/reactions?')) {
        return initial ? jsonResponse({ enabled: true, reactions: {} }) : { ok: true, status: 200, json: () => held.promise };
      }
      if (c.url.includes('/api/conversations')) {
        return initial
          ? jsonResponse([{ id: 'm1', author: 'ada', body: 'reactable post', createdAt: '2026-12-22T07:00:00.000Z' }])
          : jsonResponse([]);
      }
      return jsonResponse([]);
    },
  });
  try {
    await h.ready();
    initial = false;
    h.calls.length = 0;
    h.tick();
    const reactionCall = await until(() => {
      const c = h.calls.find((x) => x.url.includes('/api/reactions?'));
      return c && c.signal ? c : null;
    }, 500);
    assert.ok(reactionCall, 'the reaction read started with an AbortSignal');
    await until(() => h.doc.body.textContent.includes('reactable post'), 500);
    h.view.destroy();
    await until(() => reactionCall.signal.aborted === true, 500);
    assert.equal(reactionCall.signal.aborted, true, 'destroy aborts the hanging reactions read');
    assert.equal(h.intervals.size, 0, 'destroy removed the automatic timer');
    const before = h.calls.length;
    held.resolve({ enabled: true, reactions: { m1: [{ emoji: '💎', by: ['ada'] }] } });
    await settle();
    assert.equal(h.doc.body.textContent.includes('💎'), false, 'the late reaction body after destroy paints nothing');
    h.setVisibility('visible');
    h.tick();
    await settle();
    assert.equal(h.calls.length, before, 'no wake or tick starts reaction or post work after destroy');
  } finally {
    held.resolve({ enabled: true, reactions: {} });
    h.destroy();
  }
});
