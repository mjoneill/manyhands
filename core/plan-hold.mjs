/**
 * #2688 — A USED-UP MODEL PLAN IS A HOLD, NOT A BUSY MINUTE.
 *
 * 2026-12-26 07:12:19Z: a weekly plan limit answered every call with a 429 that said, in words, when it resets
 * ("usage limit reached (weekly, resets in 1d 16h)"). The runner treated it as a busy moment, so every room post was tried
 * three times and closed for good. This module reads such a refusal into a HOLD:
 *
 *   until        the end of this step: the sooner of the named reset and one hour. A step is short on purpose: the plan
 *                can be switched back on (pay-as-you-go) at any time, and a refused call costs nothing, so the seat tries
 *                once an hour. A wrong or hostile time can therefore cost one hour at most.
 *   resetAround  the named reset, ONLY for telling people ("around ..."): providers round it, and it is untrusted text.
 *                null when it cannot be read, or reads as nothing sensible (not in the future, or more than 31 days out).
 *
 * A 429 that names no used-up limit is a busy minute: null here, and today's short retry stands.
 *
 * #2744 — a 402 (no credit left on the account) is a hold too, `kind: 'credit'`. It has no reset time to name: it ends when
 * someone adds credit, and the hourly try notices within the hour. It used to be #2169's fail-fast: one try, then the
 * message was closed for good, even after the credit came back. Any other status is someone else's rule (a refused key, a
 * bad request or a missing model stays final).
 */
export const PLAN_HOLD_STEP_MS = 60 * 60 * 1000;
const RESET_TELL_MAX_MS = 31 * 24 * 3600 * 1000;
// the words that make a 429 a used-up allowance rather than a busy minute. SPECIFIC words hold with or without a time. A bare
// "quota" is too loose ("Resource has been exhausted (e.g. check quota)"). Nothing vetoes a hold: a used-up message that also
// says "rate" somewhere (our own wrapper writes "rate limited — provider said:" before the provider's words) still holds.
const LIMIT_WORDS = /\b(?:usage limit|(?:daily|weekly|monthly) limit|exceeded your (?:current )?quota|insufficient quota|plan (?:limit|allowance)|allowance (?:reached|used|exhausted)|credits? (?:exhausted|used up)|out of (?:credits|quota))\b/i;
// GENERAL words ("limit reached", "limit exceeded") name every busy-minute wording there will ever be ("Rate-limit exceeded",
// "Concurrency limit reached", "Tokens per minute limit reached"), so they hold ONLY with a named reset more than 10
// minutes away. Unsure falls back to today's short retry.
const GENERAL_WORDS = /\blimit (?:reached|exceeded)\b/i;
const GENERAL_MIN_RESET_MS = 10 * 60 * 1000;
// "resets in 1d 16h", "try again in 2h 30m", "retry in 20 minutes", "reset in 3600 seconds"
const AFTER = /\b(?:resets?|try again|retry)\s+(?:in|after)\s+((?:[-+]?\d+(?:\.\d+)?\s*(?:d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)\b[\s,]*(?:and\s+)?)+)/i;
const UNIT_MS = { d: 86400_000, h: 3600_000, m: 60_000, s: 1000 };

function providerText(error) {
  const b = error?.body;
  const body = typeof b === 'string' ? b : (b == null ? '' : JSON.stringify(b));
  return `${body} ${typeof error?.message === 'string' ? error.message : ''}`;
}
function durationMs(spec) {
  let total = 0, seen = 0;
  for (const m of spec.matchAll(/([-+]?\d+(?:\.\d+)?)\s*(d|h|m|s)/gi)) { total += Number(m[1]) * UNIT_MS[m[2].toLowerCase()]; seen++; }
  return seen ? total : NaN;
}

/** #2695 — how long the provider's own words say to wait, in ms, or null when they name no sensible wait. */
export function statedWaitMs(error) {
  const m = AFTER.exec(providerText(error));
  const ms = m ? durationMs(m[1]) : NaN;
  return Number.isFinite(ms) && ms > 0 && ms <= RESET_TELL_MAX_MS ? ms : null;
}
/** The hold a refusal asks for, or null when it is not a used-up limit. `nowMs` is the time of the refusal. */
export function planHoldFromError(error, nowMs = Date.now()) {
  if (error?.code !== 'REFUSED') return null;
  return planHoldFromText(error?.status, providerText(error), nowMs);
}
/** The same rule over a status and the provider's words: both readers (the runner's refusal, the page's ledger row) use it. */
function planHoldFromText(status, text, nowMs) {
  if (status === 402) return { until: new Date(nowMs + PLAN_HOLD_STEP_MS).toISOString(), resetAround: null, kind: 'credit' };   // #2744
  if (status !== 429) return null;
  const specific = LIMIT_WORDS.test(text);
  if (!specific && !GENERAL_WORDS.test(text)) return null;
  const m = AFTER.exec(text);
  const ms = m ? durationMs(m[1]) : NaN;
  const sensible = Number.isFinite(ms) && ms > 0 && ms <= RESET_TELL_MAX_MS;
  if (!specific && !(sensible && ms > GENERAL_MIN_RESET_MS)) return null;
  const step = sensible ? Math.min(ms, PLAN_HOLD_STEP_MS) : PLAN_HOLD_STEP_MS;
  return {
    until: new Date(nowMs + step).toISOString(),
    resetAround: sensible ? new Date(nowMs + ms).toISOString() : null,
    kind: 'plan',
  };
}

/**
 * #2854 — A MODEL THAT IS DOWN IS A HOLD TOO, `kind: 'down'`: it can't be reached, or it answers "not available right now"
 * (the caller decides which failures those are). Nothing says when it comes back, and it is often minutes, so the first five
 * minutes of an outage hold nothing (`until` null: every run tries); after that it is one try every five minutes. Every try
 * writes to the board, so a try a minute for a night would be hundreds of writes for one message.
 * `episode` is the failure so far: its `since` is the outage's start when it is already a `down` one.
 */
export const DOWN_STEP_MS = 5 * 60 * 1000;
export function downHold(episode, nowMs = Date.now()) {
  const since = episode?.holdKind === 'down' ? Date.parse(episode.since ?? '') : NaN;
  const long = Number.isFinite(since) && nowMs - since >= DOWN_STEP_MS;
  return { until: long ? new Date(nowMs + DOWN_STEP_MS).toISOString() : null, resetAround: null, kind: 'down' };
}

/** Is the seat on hold now? Only a step that is still running and no longer than one step (a file is not trusted further). */
export function planHoldActive(episode, nowMs = Date.now()) {
  const t = Date.parse(episode?.holdUntil ?? '');
  return Number.isFinite(t) && t > nowMs && t - nowMs <= PLAN_HOLD_STEP_MS;
}

/** The provider a model spec calls: the same key failure episodes already use (address, else protocol, else unknown). */
export function modelProvider(spec) {
  return spec?.baseUrl || spec?.protocol || 'unknown';
}
function currentBackupSpec(agent) {
  const b = agent?.backupModel;
  if (!b || b.gone) return null;
  return b.spec ?? (b.model ? b : null);
}
function currentOwnSpec(agent) {
  const m = agent?.model;
  if (m && typeof m === 'object') return m;
  if (agent && typeof m === 'string' && (agent.baseUrl || agent.protocol)) return agent;   // a spec handed in directly
  return null;
}
/**
 * #2753 — a hold made by a model follows that model's provider. The record says which provider answered when the hold
 * started (`holdProvider`); an own hold lasts while the seat's own model still uses that provider, and a backup hold
 * while the current backup still uses it. A changed provider ends it; a known backup removal ends a backup hold.
 *
 * Only a real provider address (http/https) can be compared. Pre-#2753 own holds recorded the provider in `provider`,
 * so an own hold falls back to that field when `holdProvider` is absent. That fallback is NOT used for a backup hold:
 * failureEpisodeKey was still keyed by the primary agent even when the backup refused, so `provider` cannot say who
 * caused a backup hold. A missing, unknown or bare-protocol old provider keeps the old time-only hold rather than
 * guessing. If the current corresponding model has no address either, the hold is also kept; only a known different
 * address (or a backup that is gone) ends it. `nowMs === null` asks only whether a stored hold still follows (the
 * runner's one-delivery hourly-try rule uses this on a step that has run out).
 */
export function planHoldApplies(episode, agent, nowMs = Date.now()) {
  if (nowMs === null) { if (!episode?.holdUntil) return false; }
  else if (!planHoldActive(episode, nowMs)) return false;
  const isBackup = episode?.holdOf === 'backup';
  const oldAddress = providerAddress(episode?.holdProvider) ?? (isBackup ? null : providerAddress(episode?.provider));
  if (!oldAddress) return true;   // no confident old address: keep the time-only hold
  const currentSpec = isBackup ? currentBackupSpec(agent) : currentOwnSpec(agent);
  if (isBackup && !currentSpec) return false;   // a known backup removal ends its hold
  const currentAddress = providerAddress(currentSpec?.baseUrl);
  if (!currentAddress) return true;   // current address missing: cannot name a switch
  return currentAddress === oldAddress;
}
// The only provider identity compared is a real http(s) address. The `unknown` sentinel and bare protocols are not.
function providerAddress(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null;
}

// #2688 done-when 6 — the guest's own chat page says it is on hold. The page already reads the seat's model-call rows, and
// a refused call's row keeps the provider's words (`error`) and its time (`at`), so the page reads the hold from the NEWEST
// row with the same rule the runner used. A hold is shown while its step plus one runner tick has not passed: the next try
// writes a newer row, so a seat whose runner stopped stops showing a hold within the hour.
// #2753 — the row also names the provider that refused (`provider`) and whether it was a backup call (`backupFor`,
// preserved on the board row), and the page hands the seat's current record to the same guard as the runner. A row with
// no real provider address (missing, unknown or protocol-only) keeps the old time-only hold. A legacy row with no
// `backupFor` marker can only be read from its provider; when the own and backup providers coincide its origin cannot be
// known, so that legacy row keeps the old best-effort rule.
const SHOW_GRACE_MS = 10 * 60 * 1000;
/** The hold a model-call row says the seat is in, or null: { resetAround, kind } (resetAround null when unknown, or credit). */
export function planHoldFromCall(row, nowMs = Date.now(), agent = null) {
  if (!row || row.ok !== false || typeof row.error !== 'string') return null;
  const m = /refused \((\d{3})\)/.exec(row.error);
  const at = Date.parse(row.at ?? '');
  if (!m || !Number.isFinite(at)) return null;
  const hold = planHoldFromText(Number(m[1]), row.error, at);
  if (!hold || nowMs > Date.parse(hold.until) + SHOW_GRACE_MS) return null;
  const oldAddress = providerAddress(row?.provider);
  if (agent && oldAddress) {
    const hasOrigin = Object.prototype.hasOwnProperty.call(row, 'backupFor');
    const ownAddress = providerAddress(currentOwnSpec(agent)?.baseUrl);
    const backupAddress = providerAddress(currentBackupSpec(agent)?.baseUrl);
    // New rows say explicitly whether the call was the backup's (null means own, a string is the own model it stood
    // for). Only a legacy row with no such field falls back to the provider address — and never invents backup origin
    // when the provider matches the own seat or is unknown.
    const holdOf = hasOrigin
      ? (row.backupFor != null ? 'backup' : 'own')
      : (oldAddress !== ownAddress && oldAddress === backupAddress ? 'backup' : 'own');
    const synthetic = { holdUntil: hold.until, holdOf, holdProvider: oldAddress };
    if (!planHoldApplies(synthetic, agent, at)) return null;
  }
  return { resetAround: hold.resetAround, kind: hold.kind };
}
