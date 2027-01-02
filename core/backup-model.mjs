/**
 * #2695 — A GUEST WHOSE MODEL PLAN RUNS OUT USES ITS BACKUP BY ITSELF, AND GOES BACK WHEN THE FIRST ONE WORKS AGAIN.
 *
 * 2026-12-26: one guest's monthly plan ran out at 07:12Z and it was silent for about nine hours, while the same model was
 * on sale through another provider whose key its runner already loaded. Nothing could use it without a person.
 *
 * A guest's record may name a backup (a registered model). This module decides, from one failed call:
 *   - a used-up plan or credit (a 402, or a 429 whose words say the allowance is used up or name a wait of more than ten
 *     minutes), or a provider that is down (a call that never connected, or a 502/503/504 after the adapter's retries):
 *     the same wake is answered by the backup;
 *   - a 429 that names a wait of ten minutes or less is a busy minute: no switch, the next wake tries the same message again.
 *     The SECOND in a row for one message goes to the backup (#2844, busyStep); so does one met at the hourly try below;
 *   - a 429 that names no wait was already retried by the adapter: the backup answers;
 *   - a bad request, a refused key, a model that is not found or gone: never a switch, the seat's own problem to fix.
 * While on the backup the seat tries its own model at most once an hour, on a wake it was having anyway, and at once when
 * the provider's own stated time has passed. The episode lives in the seat's state file (`backupEpisode`).
 */
import os from 'node:os';
import { planHoldFromError, statedWaitMs } from './plan-hold.mjs';
import { DEFAULT_OLLAMA_URL } from './model-adapter.mjs';   // #2716 review — a model with no address is called there

export const BUSY_LINE_MS = 10 * 60 * 1000;
export const PRIMARY_RETRY_MS = 60 * 60 * 1000;
/** #2853 — when the backup takes a private conversation outside, the own model is tried sooner, so it stops leaving soon. */
export const PRIVATE_RETRY_MS = 5 * 60 * 1000;
const NEVER_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

/**
 * Does this failure send the wake to the backup? `{ use, why, waitMs }`; `why` is said in the room, in words a guest could
 * repeat. A call that already spent tokens (`usage`) is never redone: it reached the model.
 */
// `ignoreUsage` (review of 987c807a): for a call that had already spent tokens, asking only "is this a failure the backup
// answers?" — the error itself is read, never a copy (a spread drops an Error's `message` and `cause`)
export function backupDecision(error, nowMs = Date.now(), { ignoreUsage = false } = {}) {
  if (!error || (error.usage && !ignoreUsage)) return { use: false };
  if (error.code === 'REFUSED') {
    const s = error.status;
    if (s === 402) return { use: true, why: 'its credit is used up' };
    if (s === 429) {
      const hold = planHoldFromError(error, nowMs);
      const waitMs = statedWaitMs(error);
      if (hold) return { use: true, why: 'its plan is used up', waitMs, resetAround: hold.resetAround };
      if (waitMs != null && waitMs <= BUSY_LINE_MS) return { use: false, waitMs };   // a busy minute: waited out, tried again
      if (waitMs != null) return { use: true, why: 'it asked to wait more than ten minutes', waitMs, resetAround: new Date(nowMs + waitMs).toISOString() };
      return { use: true, why: 'it kept refusing as too busy, and named no time' };   // the adapter's own retries came first
    }
    if (s === 502 || s === 503 || s === 504) return { use: true, why: 'its provider is down' };
    return { use: false };   // a bad request, a refused key, not found, gone: switching would hide a fault that is ours
  }
  const code = typeof error?.cause?.code === 'string' ? error.cause.code : (typeof error?.code === 'string' ? error.code : null);
  if (code && NEVER_CONNECTED.has(code)) return { use: true, why: 'its provider could not be reached' };
  return { use: false };
}

/**
 * #2844 — A SHORT REFUSAL IS WAITED OUT ONCE. `d` is backupDecision's answer. A model that keeps saying "try again in a few
 * seconds" never moved its seat: every wake asked it again, and the message was given up while the backup stood ready. The
 * first one for a message leaves it owed (`busy`); the next, for the same message with no answer in between (`again`), is
 * the backup's. It names no reset: the few seconds it asked for would bring the seat back, and away again, every minute.
 */
export function busyStep(d, again) {
  if (d.use || d.waitMs == null) return d;
  return again ? { use: true, why: 'it was too busy twice in a row' } : { use: false, busy: true };
}
/** The messages a wake is about, as busyStep counts them: a channel wake's posts, else the wake itself. A check-in has a new id each time. */
export const busyKeys = (wake) => (wake?.kind === 'schedule' ? ['schedule'] : Array.isArray(wake?.messageIds) && wake.messageIds.length ? wake.messageIds : [wake?.id]).filter((x) => typeof x === 'string' && x);
/** How many messages' first short refusals are kept: a few turns of a full channel batch. An answer clears them all. */
export const BUSY_KEPT = 200;

/** While on the backup: is this wake one where the seat tries its own model first? */
export function primaryDue(episode, nowMs = Date.now(), everyMs = PRIMARY_RETRY_MS) {
  if (!episode) return true;
  const reset = Date.parse(episode.resetAround ?? '');
  if (Number.isFinite(reset) && nowMs >= reset) return true;
  const last = Date.parse(episode.lastPrimaryTryAt ?? '');
  return !Number.isFinite(last) || nowMs - last >= everyMs;
}

/** What is kept when a seat moves to its backup: one shape, for the answers and for the summaries (#2845). */
export const backupStart = ({ agent, backup, d, at }) => ({ since: at, why: d.why, backupModel: backup.modelKey || backup.model, ownModel: agent.model.model, lastPrimaryTryAt: at, resetAround: d.resetAround ?? null });

/** Is the seat on its backup now? An episode is about ONE own model: one about another is over. */
export const isOnBackup = (agent, episode) => Boolean(episode?.since) && (!episode.ownModel || episode.ownModel === agent.model.model);

const nameOf = (spec) => spec?.modelKey || spec?.model || 'its model';

/** The room's line when the seat moves to its backup. */
export function toBackupLine(agent, primary, backup, why) {
  return `🔀 ${agent.name || agent.seatKey}: my own model (${nameOf(primary)}) isn't answering: ${why}. I'm answering with my backup (${nameOf(backup)}) until it works again.`;
}
/** The room's line when it moves back. */
export function backFromBackupLine(agent, primary, episode, nowIso) {
  return `↩ ${agent.name || agent.seatKey}: I'm back on my own model (${nameOf(primary)}). My backup (${episode?.backupModel ?? 'the backup'}) answered from ${episode?.since ?? 'earlier'} to ${nowIso}.`;
}

// ── #2716 — where a model runs ─────────────────────────────────────────────────────────────────────────────────────────
// An agent whose own model runs on this machine keeps its conversations here, so it is never given a backup that runs
// elsewhere (a backup is used exactly when the own model fails, which is when the conversation would quietly leave).
// #2720 — the question is "is it on a PRIVATE address?", not "is it on this machine?": a model on another computer at
// home or in the office is as private as one on this Mac, and a person would be as surprised to find its conversations at
// a cloud company. Private: loopback (also IPv4-mapped), this machine's own addresses and names, the home/office and
// link-local ranges, the shared carrier range (100.64/10), names with no dot and the private suffixes. Everything else is
// outside. NOT covered, and the settings page says so: a public-looking name that points back at a private machine counts
// as outside (only a location the registrant declares could close that; a separate card).
const PRIVATE_SUFFIXES = ['.localhost', '.local', '.lan', '.internal', '.home.arpa', '.ts.net'];
function ipv4Private(a) {
  const [x, y] = a;
  return x === 127 || x === 10 || x === 0 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168)
    || (x === 169 && y === 254) || (x === 100 && y >= 64 && y <= 127);
}
function parseIpv4(h) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return null;
  const a = m.slice(1).map(Number);
  return a.every((n) => n <= 255) ? a : null;
}
function ipv6Private(h) {
  if (h === '::1' || h === '::') return true;
  // IPv4-mapped, in either spelling URL may give it (::ffff:a.b.c.d or ::ffff:hhhh:hhhh)
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(h);
  if (dotted) { const a = parseIpv4(dotted[1]); return a ? ipv4Private(a) : true; }
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (hex) { const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16); return ipv4Private([hi >> 8, hi & 255, lo >> 8, lo & 255]); }
  const first = parseInt(h.split(':')[0] || '0', 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80;   // fc00::/7 unique-local, fe80::/10 link-local
}
function ownNamesAndAddresses() {
  const out = new Set();
  try { const h = os.hostname().toLowerCase(); out.add(h); out.add(h.replace(/\.local$/, '')); out.add(`${h.replace(/\.local$/, '')}.local`); } catch { /* no name */ }
  try { for (const list of Object.values(os.networkInterfaces())) for (const i of list || []) out.add(String(i.address).toLowerCase().replace(/%.*$/, '')); } catch { /* no interfaces */ }
  return out;
}
/** Where a model spec's address points: 'private', 'outside', or 'unknown' (an address that can't be read). A spec with
 *  no address is called at the adapter's default (`DEFAULT_OLLAMA_URL`, every protocol), so it is judged by that. */
export function placeOf(spec) {
  if (!spec || typeof spec !== 'object') return 'unknown';
  const url = typeof spec.baseUrl === 'string' && spec.baseUrl.trim() ? spec.baseUrl.trim() : DEFAULT_OLLAMA_URL;
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return 'unknown'; }
  if (!host) return 'unknown';
  let bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (bare.endsWith('.')) bare = bare.slice(0, -1);   // review: a fully-qualified name may end in one dot ("localhost."); the URL parser keeps it
  if (!bare) return 'unknown';
  if (bare === 'localhost' || PRIVATE_SUFFIXES.some((s) => bare.endsWith(s))) return 'private';
  if (ownNamesAndAddresses().has(bare)) return 'private';
  const v4 = parseIpv4(bare);
  if (v4) return ipv4Private(v4) ? 'private' : 'outside';
  if (bare.includes(':')) return ipv6Private(bare) ? 'private' : 'outside';
  if (!bare.includes('.')) return 'private';   // a name with no dot is a name on the local network
  return 'outside';
}
/** #2716's name, kept for its callers: true when the own model is on a private address ("can't tell" counts as private). */
export const runsOnThisMachine = (spec) => placeOf(spec) !== 'outside';
/** The refusal, in plain words, when an agent on a private address would be given a backup outside it; null when the pair
 *  is fine. "Can't tell" means no on both sides: an unreadable own address counts as private, an unreadable backup
 *  address as outside. */
export function backupPlaceError(ownSpec, backupSpec, backupKey) {
  if (!ownSpec || !backupSpec) return null;
  if (placeOf(ownSpec) === 'outside' || placeOf(backupSpec) === 'private') return null;
  return `this agent's own model is on a private address (this machine or your own network), so its backup must be on one too; ${backupKey ? JSON.stringify(backupKey) : 'that backup'} is outside it. Choose a backup that is also on a private address, or none.`;
}

/**
 * #2716 — the backup this run may call, or null: set, still registered, not said gone (#838), and — checked HERE, at run
 * time, not only when it was set — still a pair the place rule allows. A registered model's address can be changed after
 * the backup was chosen (PATCH /api/models/:key), so a check made only at set time would go stale. One function, used by
 * the loop and by the runner's hold rule, so the two never disagree about whether a backup will answer.
 * #2853 — or a pair the owner's switch says yes to, as the board read it for this run; each send asks again (backup-switch.mjs).
 */
export function usableBackup(agent, backupEpisode = null) {
  const b = agent?.backupModel;
  if (!b || b.gone || !b.spec?.model) return null;
  if (backupEpisode?.gone === b.spec.model) return null;
  if (backupPlaceError(agent.model, b.spec, b.key) && b.asks?.on !== true) return null;
  return b.spec;
}
