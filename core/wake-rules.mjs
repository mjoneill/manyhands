/**
 * #2308 — the wake rules in force for a resident seat, in a module of their own so that the runner (core/guest-loop.mjs)
 * and the board's wake nudge (core/wake-nudge.mjs) read ONE rule. Moved unchanged from guest-loop, which re-exports it.
 */

/**
 * #1346 — which wake rules are IN FORCE for this agent. In channel mode every
 * post reaches the seat through its delivery record, so a mention wake would
 * answer the same message twice and a schedule wake has no job — the room is
 * the clock. Assignment stays: a card assigned to a resident is an obligation,
 * never enters the fanout, and would otherwise wait for the next unrelated
 * post to drain the inbox. Wake mode is untouched.
 */
export function effectiveWakeOn(agent) {
  // #1363 — an explicit empty list is an explicit choice: not woken. Only a
  // record that carries no list at all gets the default. Decision fc4cfeef.
  const on = Array.isArray(agent?.wakeOn) ? agent.wakeOn : ['mention'];
  return agent?.deliveryMode === 'channel' ? on.filter((k) => k === 'assignment') : on;
}
