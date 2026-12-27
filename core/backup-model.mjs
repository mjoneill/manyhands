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
 *   - a 429 that names a wait of ten minutes or less is a busy minute: no switch, the next wake tries again;
 *   - a 429 that names no wait was already retried by the adapter: the backup answers;
 *   - a bad request, a refused key, a model that is not found or gone: never a switch, the seat's own problem to fix.
 * While on the backup the seat tries its own model at most once an hour, on a wake it was having anyway, and at once when
 * the provider's own stated time has passed. The episode lives in the seat's state file (`backupEpisode`).
 */
import { planHoldFromError, statedWaitMs } from './plan-hold.mjs';
import { DEFAULT_OLLAMA_URL } from './model-adapter.mjs';   // #2716 review — a model with no address is called there

export const BUSY_LINE_MS = 10 * 60 * 1000;
export const PRIMARY_RETRY_MS = 60 * 60 * 1000;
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

/** While on the backup: is this wake one where the seat tries its own model first? */
export function primaryDue(episode, nowMs = Date.now()) {
  if (!episode) return true;
  const reset = Date.parse(episode.resetAround ?? '');
  if (Number.isFinite(reset) && nowMs >= reset) return true;
  const last = Date.parse(episode.lastPrimaryTryAt ?? '');
  return !Number.isFinite(last) || nowMs - last >= PRIMARY_RETRY_MS;
}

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
const LOCAL_HOST = (h) => h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(h) || h === '0.0.0.0';
/** Does this model spec run on this machine? Its address is local. A spec with no address is called at the adapter's
 * default (`agent.baseUrl || DEFAULT_OLLAMA_URL`, every protocol), so it is judged by that address (review of 9777331c). */
export function runsOnThisMachine(spec) {
  if (!spec || typeof spec !== 'object') return false;
  const url = typeof spec.baseUrl === 'string' && spec.baseUrl.trim() ? spec.baseUrl.trim() : DEFAULT_OLLAMA_URL;
  let host;
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return LOCAL_HOST(host);
}
/** The refusal, in plain words, when an agent on this machine would be given a backup elsewhere; null when the pair is fine. */
export function backupPlaceError(ownSpec, backupSpec, backupKey) {
  if (!ownSpec || !backupSpec) return null;
  if (!runsOnThisMachine(ownSpec) || runsOnThisMachine(backupSpec)) return null;
  return `this agent's own model runs on this machine, so its conversations stay here; ${backupKey ? JSON.stringify(backupKey) : 'that backup'} runs elsewhere, and using it would send them away. Choose a backup that also runs on this machine, or none.`;
}

/**
 * #2716 — the backup this run may call, or null: set, still registered, not said gone (#838), and — checked HERE, at run
 * time, not only when it was set — still a pair the place rule allows. A registered model's address can be changed after
 * the backup was chosen (PATCH /api/models/:key), so a check made only at set time would go stale. One function, used by
 * the loop and by the runner's hold rule, so the two never disagree about whether a backup will answer.
 */
export function usableBackup(agent, backupEpisode = null) {
  const b = agent?.backupModel;
  if (!b || b.gone || !b.spec?.model) return null;
  if (backupEpisode?.gone === b.spec.model) return null;
  if (backupPlaceError(agent.model, b.spec, b.key)) return null;
  return b.spec;
}
