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
 *   T4  FEED PATHS: commit-feed rows advance the cursor atomically; a failed rows read backs off; a 409 resync commits
 *       a fresh tip only when its list read succeeds; a failed resync does not skip the gap; the null-cursor fallback
 *       retries `tip`, adopts it only when the `since` read succeeds, and moves onto the feed.
 *   T5  REACTIONS: a reactions read is part of the tick — its non-OK / rejection / timeout counts, carries the signal,
 *       ignores a late body after timeout, and recovers.
 *   T6  DISPOSE: destroy stops the timer/listener and aborts an in-flight tick's signal.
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

    // Two pages of feed rows: cursor advances only after both succeed.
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

test('#2554 T5 — reactions reads share the tick signal and count failure/timeout; stale late body is ignored and it recovers', async () => {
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
    await tick(39);
    assert.equal(h.calls.filter((c) => c.url.includes('/api/reactions?')).length, 1);
    assert.ok(reaction()?.signal, 'the reactions read carries the tick AbortSignal');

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
    assert.equal(r3.signal.aborted, true, 'a hanging reactions body is aborted at the deadline');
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
