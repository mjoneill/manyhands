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

/** Is the seat on hold now? Only a step that is still running and no longer than one step (a file is not trusted further). */
export function planHoldActive(episode, nowMs = Date.now()) {
  const t = Date.parse(episode?.holdUntil ?? '');
  return Number.isFinite(t) && t > nowMs && t - nowMs <= PLAN_HOLD_STEP_MS;
}

// #2688 done-when 6 — the guest's own chat page says it is on hold. The page already reads the seat's model-call rows, and
// a refused call's row keeps the provider's words (`error`) and its time (`at`), so the page reads the hold from the NEWEST
// row with the same rule the runner used. A hold is shown while its step plus one runner tick has not passed: the next try
// writes a newer row, so a seat whose runner stopped stops showing a hold within the hour.
const SHOW_GRACE_MS = 10 * 60 * 1000;
/** The hold a model-call row says the seat is in, or null: { resetAround, kind } (resetAround null when unknown, or credit). */
export function planHoldFromCall(row, nowMs = Date.now()) {
  if (!row || row.ok !== false || typeof row.error !== 'string') return null;
  const m = /refused \((\d{3})\)/.exec(row.error);
  const at = Date.parse(row.at ?? '');
  if (!m || !Number.isFinite(at)) return null;
  const hold = planHoldFromText(Number(m[1]), row.error, at);
  if (!hold || nowMs > Date.parse(hold.until) + SHOW_GRACE_MS) return null;
  return { resetAround: hold.resetAround, kind: hold.kind };
}
