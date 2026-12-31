/**
 * #1228 — A SLOW ANSWER FROM A MODEL ON THIS MACHINE IS NOT THROWN AWAY. The cause: Node's own fetch gives up when a server
 * has sent nothing for 300 seconds, and nothing in our code said so. Waiting that long in a test is no use, so M1 shortens
 * fetch's own limit to one second and shows the same failure; the calls to a local model must not depend on that limit.
 *
 *   M1 the cause, and the cure beside it: same server, same shortened limit
 *   M2 silence in the middle of the answer · M3 the call's own limit: it ends there, says so, tries and pauses included
 *   M4 fetch's limit, where it still counts, is named too · M5 a call turned away keeps its status and body
 *   M6 a redirect is still refused · M7 a model that isn't there still counts as one that can't be reached
 *   M8 what one run may take: under the lock's ten minutes, and what is left of it
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { callModel, LOCAL_LIMIT_MS } from '../core/model-adapter.mjs';
import { isModelDown, LOCK_STALE_MS, LOCK_TAKEN_ANYWAY_MS, runClock, acquireLock, releaseLock } from '../core/guest-loop.mjs';
import { timedOut } from '../core/entry-writer.mjs';

const T = { timeout: 60_000 };
const ANSWER = JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'late, and here' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } });
async function served(t, handler) {
  const seen = []; const srv = http.createServer((q, s) => { let b = ''; q.on('data', (c) => { b += c; }); q.on('end', () => { seen.push({ url: q.url, body: b }); handler(q, s, seen.length); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r)); t.after(() => { srv.closeAllConnections(); srv.close(); });
  const url = `http://127.0.0.1:${srv.address().port}`;
  return { url, seen, call: (opts = {}) => callModel({ model: 'm', protocol: 'openai-completions', baseUrl: `${url}/pip/v1` }, [{ role: 'user', content: 'hi é' }], { modelAddresses: [{ origin: url, loopback: true, key: null }], ...opts }) };
}
/** Node's fetch with its 300 s limits at one second, for this test only. */
async function shortFetch(t) {
  await fetch('data:,x'); const key = Symbol.for('undici.globalDispatcher.1'); const was = globalThis[key]; assert.ok(was, 'the control: fetch has a dispatcher to shorten');
  globalThis[key] = new was.constructor({ headersTimeout: 1_000, bodyTimeout: 1_000 }); t.after(() => { globalThis[key] = was; });
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('#1228 M1 a first byte later than fetch\'s own limit: fetch fails as the lost answers did, and the model call arrives', T, async (t) => {
  await shortFetch(t); const m = await served(t, async (_q, s) => { await wait(4_000); s.end(ANSWER); });
  await assert.rejects(fetch(m.url, { method: 'POST', body: '{}' }), (e) => e.message === 'fetch failed' && e.cause?.code === 'UND_ERR_HEADERS_TIMEOUT', 'the cause');
  const out = await m.call(); assert.equal(out.text, 'late, and here');
  assert.equal(m.seen[1].url, '/pip/v1/chat/completions'); assert.equal(JSON.parse(m.seen[1].body).messages[0].content, 'hi é');
});

test('#1228 M2 silence halfway through the answer is waited out too', T, async (t) => {
  await shortFetch(t); const m = await served(t, async (_q, s) => { s.write(ANSWER.slice(0, 40)); await wait(4_000); s.end(ANSWER.slice(40)); });
  assert.equal((await m.call()).text, 'late, and here');
});

test('#1228 M3 the call\'s own limit ends it, tries and pauses included, and the error says how long it waited', T, async (t) => {
  const m = await served(t, (_q, s, n) => { if (n === 1) { s.statusCode = 503; s.end('busy'); } });   // turned away once, then silence
  const t0 = Date.now(); const e = await m.call({ timeoutMs: 1_500, backoffMs: 200 }).then(() => null, (x) => x);
  assert.ok(e); assert.equal(m.seen.length, 2); assert.ok(Date.now() - t0 >= 1_400);
  assert.equal(e.name, 'TimeoutError'); assert.equal(e.code, 'MODEL_TIMEOUT'); assert.ok(e.waitedMs >= 1_400);
  assert.match(e.message, /^no answer from the model after \d+ s, its waiting included \(limit 2 s\)$/); assert.equal(timedOut(e), true); assert.equal(isModelDown(e), false, 'it reached the model: a try');
  const half = await served(t, (_q, s) => { s.write('{'); });
  await assert.rejects(half.call({ timeoutMs: 1_000 }), (x) => x.code === 'MODEL_TIMEOUT');
});

test('#1228 M4 where fetch\'s own limit still counts, its end is named the same way', T, async () => {
  for (const code of ['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']) {
    const transport = async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code }) }); };
    const e = await callModel({ model: 'm', protocol: 'openai-completions', baseUrl: 'https://models.example/v1' }, [{ role: 'user', content: 'hi' }], { transport, timeoutMs: 50_000 }).then(() => null, (x) => x);
    assert.equal(e.code, 'MODEL_TIMEOUT'); assert.match(e.message, /^no answer from the model after \d+ s, its waiting included \(the connection's own limit\)$/); assert.equal(e.cause.cause.code, code);
  }
  const other = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
  await assert.rejects(callModel({ model: 'm', protocol: 'openai-completions', baseUrl: 'https://models.example/v1' }, [{ role: 'user', content: 'hi' }], { transport: async () => { throw other; } }), (e) => e === other, 'any other failure is passed on as it is');
});

test('#1228 M5 turned away for good: the status and the body come through as before', T, async (t) => {
  const m = await served(t, (_q, s) => { s.statusCode = 503; s.end('{"error":"notes-due"}'); });
  await assert.rejects(m.call({ retries: 1, backoffMs: 1 }), (e) => e.status === 503 && JSON.stringify([e.message, e.body, e.rawBody]).includes('notes-due') && isModelDown(e)); assert.equal(m.seen.length, 2);
});

test('#1228 M6 a redirect is refused, and the other address is never called', T, async (t) => {
  const other = await served(t, (_q, s) => s.end(ANSWER)); const m = await served(t, (_q, s) => { s.writeHead(307, { location: `${other.url}/v1/chat/completions` }); s.end(); });
  await assert.rejects(m.call({ retries: 0 }), /redirect/); assert.equal(other.seen.length, 0);
});

test('#1228 M7 a model that isn\'t there: one that can\'t be reached, as before', T, async (t) => {
  const m = await served(t, () => {}); const url = m.url; const srv = http.createServer(); await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const gone = `http://127.0.0.1:${srv.address().port}`; await new Promise((r) => srv.close(r)); assert.notEqual(gone, url);
  const e = await callModel({ model: 'm', protocol: 'openai-completions', baseUrl: `${gone}/v1` }, [{ role: 'user', content: 'hi' }], { modelAddresses: [{ origin: gone, loopback: true, key: null }], retries: 0 }).then(() => null, (x) => x);
  assert.equal(isModelDown(e), true); assert.match(e.message, /ECONNREFUSED/);
});

test('#1228 M8 a run\'s clock: under the lock, shared by its calls, and never above a call\'s own limit', () => {
  let t = 1_000; const c = runClock({ startedAt: 1_000, now: () => t });
  assert.ok(c.left() <= LOCK_STALE_MS - 60_000, 'room is left to post the answer before another run may take the lock'); assert.ok(c.left() >= 540_000, 'and nearly all of it is the model\'s');
  assert.equal(c.limit(290_000), 290_000); const all = c.limit(); t += 400_000; assert.equal(c.limit(), all - 400_000); assert.equal(c.limit(290_000), all - 400_000);
  assert.equal(c.fits(100_000), true); assert.equal(c.fits(290_000), false); t += 400_000; assert.throws(() => c.limit(), (e) => /no time left/.test(e.message) && !isModelDown(e), 'with none left nothing is asked, and the model is not called down');
  assert.ok(LOCAL_LIMIT_MS >= 1_800_000, 'without a limit from the caller there is still an end');
});

// ── the lock a run's time is measured against ───────────────────────────────
const MIN = 60_000; const NOON = Date.parse('2026-01-01T12:00:00Z');
const withLock = (body) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-1228-')); try { return body(path.join(dir, 'guest.lock')); } finally { fs.rmSync(dir, { recursive: true, force: true }); } };
const holderOf = (lock) => JSON.parse(fs.readFileSync(`${lock}/holder.json`, 'utf8')).pid;

test('#1228 M9 a run ends itself before its lock is old enough to be taken, and after its last model call had to', () => {
  const c = runClock({ startedAt: NOON, now: () => NOON });
  assert.ok(c.end() < LOCK_STALE_MS, 'over before another may start'); assert.ok(c.end() > c.left(), 'with time after the model to post and save');
  const short = runClock({ startedAt: NOON, now: () => NOON, runMs: 70_000 }); assert.ok(short.end() < 70_000 && short.end() > short.left());
  assert.equal(runClock({ startedAt: NOON, now: () => NOON, runMs: 99 * MIN }).end(), c.end(), 'a setting cannot make it longer');
});

test('#1228 M10 a run removes its own lock and nobody else\'s', () => withLock((lock) => {
  const old = acquireLock(lock, { pid: 111, now: NOON, alive: () => false }); const next = acquireLock(lock, { pid: 222, now: NOON + 11 * MIN, alive: () => false });
  assert.equal(next.acquired, true); assert.equal(next.broke.pid, 111);
  releaseLock(lock, old.id); assert.equal(holderOf(lock), 222, 'the older run ends, and the newer one keeps its lock');
  releaseLock(lock); assert.equal(holderOf(lock), 222, 'no id, nothing removed');
  releaseLock(lock, next.id); assert.equal(fs.existsSync(lock), false);
}));

test('#1228 M11 an old lock is not taken from a run that is still alive, but not kept for ever: a dead run\'s number can be given to another program', () => withLock((lock) => {
  acquireLock(lock, { pid: 111, now: NOON }); const seen = [];
  const at = (min, alive) => acquireLock(lock, { pid: 222, now: NOON + min * MIN, alive: (pid) => { seen.push(pid); return alive; } });
  assert.equal(at(9, false).acquired, false, 'young: not taken, dead or alive'); assert.equal(at(11, true).acquired, false); assert.deepEqual(seen, [111], 'it asks about the holder');
  assert.equal(at(LOCK_TAKEN_ANYWAY_MS / MIN - 1, true).acquired, false); assert.ok(LOCK_TAKEN_ANYWAY_MS > 2 * LOCK_STALE_MS);
  const taken = at(LOCK_TAKEN_ANYWAY_MS / MIN, true); assert.equal(taken.acquired, true); assert.equal(taken.broke.pid, 111);
}));

test('#1228 M12 alive is asked of the machine itself: this process is, so is one of another user\'s, and one that has ended is not', async () => {
  const gone = spawn(process.execPath, ['-e', '0']); await new Promise((r) => gone.on('close', r));
  for (const pid of [process.pid, 1]) withLock((lock) => { acquireLock(lock, { pid, now: NOON }); assert.equal(acquireLock(lock, { pid: 222, now: NOON + 11 * MIN }).acquired, false); });
  withLock((lock) => { acquireLock(lock, { pid: gone.pid, now: NOON }); assert.equal(acquireLock(lock, { pid: 222, now: NOON + 11 * MIN }).acquired, true); });
});

test('#1228 M13 two runs that find the same old lock: one gets it', () => withLock((lock) => {
  acquireLock(lock, { pid: 111, now: NOON, alive: () => false }); const now = NOON + 11 * MIN; let first;
  // the other run takes the lock between this run's look at it and its taking
  const second = acquireLock(lock, { pid: 333, now, alive: () => { first ??= acquireLock(lock, { pid: 222, now, alive: () => false }); return false; } });
  assert.equal(first.acquired, true); assert.equal(second.acquired, false); assert.equal(second.holder.pid, 222); assert.equal(holderOf(lock), 222);
}));
