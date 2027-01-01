/**
 * #2696 — A GUEST THAT STOPS ON ITS BUDGET SAYS SO, ONCE. When a guest reached its daily limit (or its spending could not
 * be read), it stopped, which is right (#987), but in two places nobody was told: a guest that gets every room post (its
 * runner checks before taking any delivery, and exits with a line in its own log), and a private chat (the line stays
 * "waiting" with no reason). A guest woken by mentions had the opposite fault: the "HALTED" post was made on every run,
 * a minute apart, while the mention stayed owed.
 *
 * The rule, kept in the seat's own state file (`budgetStop`), so a run never repeats what an earlier run said:
 *   - The limit reached: one room line, the first time.
 *   - The spending can't be read: one room line on the SECOND run in a row that can't read it. A single failed read that
 *     clears on the next run says nothing.
 *   - Allowed again after a line was said: one line that it is running again, and a notice for the seat's next turn.
 *   - Allowed again after a failed read that was never said: nothing.
 * The lines are the seat's own (it posts them), name nobody, and never promise that each waiting message was answered.
 */

const USD = (n) => { const v = Number(n); return Number.isFinite(v) ? `$${Number.isInteger(v) ? v : v.toFixed(2)}` : 'its limit'; };

/** Why a budget check stopped the seat: 'limit' | 'unreadable', or null when it did not. */
export function budgetStopReason(check) {
  if (!check || check.allowed) return null;
  return check.reason === 'budget-breached' ? 'limit' : 'unreadable';
}

/** The words for a reason, as the seat says them. */
export function stopWords(reason, budget) {
  return reason === 'limit' ? `today's limit of ${USD(budget)} is used up` : "I couldn't get today's spending from the board, so I can't check my limit";
}

/** #2696 review — how long, in words: "2 hours 56 minutes", "1 minute", "under a minute". */
export function spanWords(ms) {
  const m = Math.floor(Math.max(0, Number(ms) || 0) / 60_000);
  if (m < 1) return 'under a minute';
  const h = Math.floor(m / 60); const mm = m % 60;
  const part = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  return [h ? part(h, 'hour') : '', mm ? part(mm, 'minute') : ''].filter(Boolean).join(' ');
}
/** The next midnight UTC after `nowIso`: when a day's spending starts again from nothing (the runner and the page both count from it). */
export function nextMidnightUtc(nowIso) {
  const d = new Date(nowIso); d.setUTCHours(24, 0, 0, 0); return d.toISOString();
}
/** #2696 review — when it starts again, said plainly. */
export function whenWords(reason, nowIso) {
  if (reason === 'limit') return `I'll start again at midnight UTC, in ${spanWords(Date.parse(nextMidnightUtc(nowIso)) - Date.parse(nowIso))}, or sooner if the limit is raised`;
  return 'I check again every minute';
}
/** The room line when the seat stops. */
export function stopLine(reason, budget, nowIso = new Date().toISOString()) {
  return `⏸ I've stopped: ${stopWords(reason, budget)}. ${whenWords(reason, nowIso)}. Messages to me stay waiting and nothing is lost; I'll pick them up when I start again.`;
}

/** The room line when it starts again. It never says that each waiting message was answered. */
export function startLine(prior, nowIso) {
  const was = prior?.reason === 'limit' ? "today's limit was used up" : "I couldn't read what I'd spent";
  const span = Number.isFinite(Date.parse(prior?.since ?? '')) ? `stopped for ${spanWords(Date.parse(nowIso) - Date.parse(prior.since))}` : 'stopped for a while';
  return `▶ I'm running again (${span}: ${was}). I'm picking up the messages that waited, in turn.`;
}

/**
 * One budget check's step.
 * @param {object} o
 * @param {object|null} o.prior  state.budgetStop: { since, reason, said, misses, budget } or null
 * @param {object} o.check       budgetCheck's answer: { allowed, reason, spent, budget }
 * @param {string} o.nowIso      the time of this check
 * @returns {{ next: object|null, line: string|null, notice: {from, to, reason}|null }}
 *   next    what to keep in state.budgetStop (null: running)
 *   line    the room line to post now, or null
 *   notice  for the seat's next turn, when it starts again after a stop that was said
 */
export function budgetStopStep({ prior = null, check, nowIso }) {
  const reason = budgetStopReason(check);
  if (!reason) {
    if (prior?.said) return { next: null, line: startLine(prior, nowIso), notice: { from: prior.since, to: nowIso, reason: prior.reason, budget: prior.budget ?? null } };
    return { next: null, line: null, notice: null };   // running, or a failed read that cleared before it was said
  }
  const since = prior?.since ?? nowIso;
  if (prior?.said) return { next: { ...prior, reason: prior.reason, misses: 0 }, line: null, notice: null };   // already said: never once per run
  if (reason === 'limit') return { next: { since, reason, said: true, misses: 0, budget: check.budget ?? null }, line: stopLine(reason, check.budget, nowIso), notice: null };
  const misses = (prior?.reason === 'unreadable' ? prior.misses ?? 0 : 0) + 1;
  if (misses < 2) return { next: { since, reason, said: false, misses, budget: check.budget ?? null }, line: null, notice: null };
  return { next: { since, reason, said: true, misses, budget: check.budget ?? null }, line: stopLine(reason, check.budget, nowIso), notice: null };
}

/** The guest's own notice on its next turn after a stop (done-when 5): from when to when, and why. */
export function stopNoticeText(notice) {
  if (!notice?.from || !notice?.to) return '';
  const why = notice.reason === 'limit' ? `today's spending limit${notice.budget != null ? ` of ${USD(notice.budget)}` : ''} was used up` : 'what you had spent could not be read, so your limit could not be checked';
  const n = Number.isInteger(notice.waited) ? ` ${notice.waited} message${notice.waited === 1 ? '' : 's'} waited for you while you were stopped, board notices included (a count of what was sent to you, not of what asks you anything).` : '';
  return `(The board: you were stopped from ${notice.from} to ${notice.to}, because ${why}. Nothing sent to you meanwhile was answered then; it is still waiting, and the room was told you had stopped and that you are back.${n})`;
}

/** The chat page's status line while the seat is stopped (done-when 2), from what the board can read. null: not stopped. */
export function stoppedStatus({ budgetPerDay = null, spent = null, calls = 0, unreadable = false, now = new Date().toISOString() } = {}) {
  if (budgetPerDay == null) return null;
  if (unreadable) return { state: 'stopped', text: "Stopped: what it has spent today can't be read, so its limit can't be checked. It checks again every minute. Messages written here wait until it can." };
  if (Number(calls) >= 1 && Number.isFinite(Number(spent)) && Number(spent) >= Number(budgetPerDay)) {
    const left = spanWords(Date.parse(nextMidnightUtc(now)) - Date.parse(now));
    return { state: 'stopped', text: `Stopped for today: today's limit of ${USD(budgetPerDay)} is used up. It starts again at midnight UTC, in ${left}, or sooner if the limit is raised. Messages written here wait until then.` };
  }
  return null;
}
