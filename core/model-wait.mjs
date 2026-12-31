/**
 * core/model-wait.mjs — is this model call being answered, or is it waiting its turn? (#1228)
 *
 * A model on this machine may sit behind a gate that takes one call at a time and holds the rest without a word. While a
 * call is open the runner asks the gate who waits, so the room can be told "waiting for the model" and not "working".
 *
 * WHICH GATE is this machine's own setting, in the model address list (core/model-addresses.mjs), never a record's:
 *
 *   { "url": "http://127.0.0.1:9001", "queueAt": "/gate/health" }
 *
 * and only for a model on this machine. A GET there answers
 *
 *   { "running": "<job>" or null, "queue": [ { "job": "<job>", "waiting_s": 12.5 }, … ] }
 *
 * where the job is the first part of the model's own address: http://127.0.0.1:9001/<job>/v1. One caller per job.
 *
 * THE CALL NEVER DEPENDS ON THIS. A list without the setting, a wrong one, or a gate that doesn't answer means only that
 * the wait isn't said.
 */
import { authorizeModelCall, modelAddressesFile, readModelAddresses } from './model-addresses.mjs';

export const LOOK_MS = 5_000;      // between two looks
const FIRST_LOOK_MS = 1_000;       // the call has to reach the gate first
const MISSES = 3;                  // looks without an answer before a wait isn't claimed any more

/** Where to ask about calls to this model, and under which name: { url, job }, or null when there is nothing to ask. */
export function modelQueueFor(model, { env = process.env, file = modelAddressesFile(env) } = {}) {
  try {
    const list = readModelAddresses(file);
    const { origin } = authorizeModelCall({ baseUrl: model.baseUrl }, { env, list });
    const at = list.find((e) => e.origin === origin && e.loopback)?.queueAt;
    if (typeof at !== 'string' || !at.startsWith('/')) return null;
    const url = new URL(at, origin);
    const [job, more] = new URL(model.baseUrl).pathname.split('/').filter(Boolean);
    return url.origin === origin && job && more ? { url: url.href, job } : null;
  } catch { return null; }
}

/** { running, waiting_s } for one job, or null when the answer isn't one. */
function readQueue(a, job) {
  if (!a || typeof a !== 'object' || !Array.isArray(a.queue)) return null;
  const mine = a.queue.find((q) => q?.job === job);
  if (mine && !(Number.isFinite(mine.waiting_s) && mine.waiting_s >= 0)) return null;
  return { running: a.running === job, waiting_s: mine ? mine.waiting_s : null };
}

async function getJson(url) {
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(2_000) });
  return r.ok ? r.json() : null;
}
const inTime = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return () => clearTimeout(t); };

/**
 * Watch one open call. `say(since)` when it is found waiting, `say(null)` when that is over; nothing is said twice. Returns
 * the end of the watch. A gate may turn a call away and take it again seconds later: in between it neither waits nor runs,
 * and that is still the same wait.
 */
export function watchModelWait({ url, job }, { say, get = getJson, now = () => Date.now(), later = inTime }) {
  let since = null; let ranAt = 0; let misses = 0; let over = false; let undo = null;
  const tell = (v) => { if (v !== since) { since = v; say(v); } };
  async function look() {
    let q = null;
    try { q = readQueue(await get(url), job); } catch { /* no answer */ }
    if (over) return;
    if (!q) { if (++misses >= MISSES) tell(null); }
    else {
      misses = 0;
      if (q.running) { ranAt = now(); tell(null); }
      else if (q.waiting_s !== null && since === null) tell(new Date(Math.max(now() - q.waiting_s * 1000, ranAt)).toISOString());
    }
    undo = later(look, LOOK_MS);
  }
  undo = later(look, FIRST_LOOK_MS);
  return () => { over = true; undo?.(); tell(null); };
}

/** Make the call, watched from its start to its end, however it ends. `at` null: simply make it. */
export async function sayingModelWait(at, how, call) {
  const stop = at ? watchModelWait(at, how) : () => {};
  try { return await call(); } finally { stop(); }
}
