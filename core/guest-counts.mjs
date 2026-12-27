/**
 * #2729 slice 2 — THE NUMBERS AT THE TOP OF A GUEST'S PAGE, aggregated by guest over a FIXED 24-hour window.
 *
 * Pure: call records and delivery records in, a counts view out. Only numbers, ids and times leave here — the same
 * view is shown at the top of the guest page (seat-chat.html) and inside GET /api/seats/attention, so the two cannot
 * disagree.
 *
 * WAKES AND MESSAGES ARE KEPT APART. A wake's numbers are counted AT SAVE TIME (core/call-count.mjs) and read back off
 * its row; a message's "when a wake died" is a delivery whose turn outlived the stale window. They are different
 * records and are never joined: the wake count is not a count of messages, and the message count is not a count of
 * wakes.
 *
 * NO MIGRATION. Rows written before the numbers existed carry none; they are counted separately (wakes.uncounted) and
 * the reader says "earlier wakes weren't counted". They clear themselves as the window moves past them — within a day
 * no such row is in the window.
 */

export const COUNT_WINDOW_HOURS = 24;
export const COUNT_WINDOW_MS = COUNT_WINDOW_HOURS * 60 * 60 * 1000;

export const UNCOUNTED_MEANS = "earlier wakes weren't counted";
export const MESSAGES_MEANS = 'A message whose turn outlived the stale window: the wake that started it is presumed '
  + 'dead. Wakes that ran with no message tagged to them are not covered. Kept apart from the wake count on purpose: '
  + 'a message is a delivery row, not a call record.';
export const UNREADABLE = "couldn't be read";

/** One call row's three numbers, or null when the row predates them (an older record, counted separately). */
export function recordedCounts(row) {
  const n = row?.notesNotKept, f = row?.failedLookups, w = row?.failedWake;
  if (n == null && f == null && w == null) return null;
  const num = (v) => (v == null ? 0 : (Number.isFinite(Number(v)) ? Number(v) : 0));
  return { notesNotKept: num(n), failedLookups: num(f), failedWake: num(w) };
}

const refOf = (row) => ({ id: row?.id ?? null, at: typeof row?.at === 'string' ? row.at : null });
const newerThan = (a, b) => !b || (a.at > b.at) || (a.at === b.at && String(a.id) > String(b.id));

/**
 * The counts for one seat over the fixed window.
 *
 * @param {object}   opts
 * @param {object[]} opts.calls       the seat's call rows (wire shape: at, id, notesNotKept, …)
 * @param {object[]} opts.deliveries  the seat's delivery rows (wire shape: id, events[] with state/at/reason)
 * @param {number}   opts.now         the window's upper edge (a clock, handed in)
 * @param {boolean}  opts.callsUnreadable      the calls could not be read: say so, never zero
 * @param {boolean}  opts.deliveriesUnreadable the deliveries could not be read: say so, never zero
 */
export function guestCounts({ calls = [], deliveries = [], now = Date.now(), windowMs = COUNT_WINDOW_MS,
  callsUnreadable = false, deliveriesUnreadable = false } = {}) {
  const untilMs = now;
  const sinceMs = now - windowMs;
  const since = new Date(sinceMs).toISOString();
  const until = new Date(untilMs).toISOString();
  const inWindow = (at) => typeof at === 'string' && Number.isFinite(Date.parse(at))
    && Date.parse(at) >= sinceMs && Date.parse(at) <= untilMs;

  let wakes;
  if (callsUnreadable) wakes = { unreadable: UNREADABLE };
  else {
    wakes = { counted: 0, uncounted: 0, notesNotKept: 0, failedLookups: 0, failedWake: 0,
      newest: { notesNotKept: null, failedLookups: null, failedWake: null } };
    for (const c of (Array.isArray(calls) ? calls : [])) {
      if (!inWindow(c?.at)) continue;
      const r = recordedCounts(c);
      if (!r) { wakes.uncounted++; continue; }   // an older record: not a zero, an absence of the number
      wakes.counted++;
      wakes.notesNotKept += r.notesNotKept;
      wakes.failedLookups += r.failedLookups;
      wakes.failedWake += r.failedWake;
      for (const k of ['notesNotKept', 'failedLookups', 'failedWake']) {
        if (r[k] <= 0) continue;
        const ref = refOf(c);
        if (newerThan(ref, wakes.newest[k])) wakes.newest[k] = ref;
      }
    }
  }

  let messages;
  if (deliveriesUnreadable) messages = { unreadable: UNREADABLE };
  else {
    messages = { died: 0, newest: null };
    for (const d of (Array.isArray(deliveries) ? deliveries : [])) {
      let newestAt = null;
      for (const e of (Array.isArray(d?.events) ? d.events : [])) {
        if (e?.state === 'failed' && e?.reason === 'stale' && inWindow(e.at)) {
          if (!newestAt || e.at > newestAt) newestAt = e.at;
        }
      }
      if (!newestAt) continue;
      messages.died++;
      const ref = { id: d?.id ?? null, at: newestAt };
      if (newerThan(ref, messages.newest)) messages.newest = ref;
    }
  }

  return { window: { hours: windowMs / 3_600_000, since, until }, wakes, messages,
    means: { uncounted: UNCOUNTED_MEANS, messages: MESSAGES_MEANS } };
}

/**
 * The plain rows the page shows at the top, each with the newest matching turn's id and time (or null). Numbers and
 * times only — never a note's words, an argument, a reason or a reply. This is the ONE source the lines and the links
 * are derived from, so they cannot disagree.
 */
export function countRows(counts) {
  if (!counts) return [];
  const rows = [];
  const w = counts.wakes;
  const m = counts.messages;
  // #2729 slice 2 (decision 8) — "In the last 24 hours:" goes first; then the messages being answered when a wake
  // stopped without finishing; then the wake numbers: wakes that failed, notes not kept, failed lookups. The wake
  // numbers are only shown when at least ONE wake in the window was counted — a row that carries the numbers is the
  // only thing that can be summed. With none counted (every record is older than the numbers, or there are none at
  // all), the wake lines would be zeros the board never measured, so they are left out: an older record is said as
  // "earlier wakes weren't counted", and no record at all says "nothing recorded". A counted record says how many the
  // numbers are over ("Counted across N wakes").
  const hours = Number.isFinite(counts.window?.hours) ? counts.window.hours : COUNT_WINDOW_HOURS;
  const counted = w && !w.unreadable ? (w.counted ?? 0) : 0;
  const uncounted = w && !w.unreadable ? (w.uncounted ?? 0) : 0;
  rows.push({ kind: 'window', text: `In the last ${hours} hours:`, link: null });
  if (w?.unreadable) rows.push({ kind: 'failedWake', text: `failed wakes: ${UNREADABLE}`, link: null });
  else if (w && counted > 0) rows.push({ kind: 'failedWake', text: `${w.failedWake} failed wake${w.failedWake === 1 ? '' : 's'}`,
    link: w.failedWake > 0 ? w.newest?.failedWake ?? null : null });
  if (m?.unreadable) rows.push({ kind: 'messages', text: `messages: ${UNREADABLE}`, link: null });
  else if (m) rows.push({ kind: 'messages', text: `${m.died} message${m.died === 1 ? ' was' : 's were'} being answered when a wake stopped without finishing`, link: null });
  if (w && !w.unreadable) {
    if (counted > 0) {
      rows.push({ kind: 'notesNotKept', text: `${w.notesNotKept} note${w.notesNotKept === 1 ? '' : 's'} not kept`,
        link: w.notesNotKept > 0 ? w.newest?.notesNotKept ?? null : null });
      rows.push({ kind: 'failedLookups', text: `${w.failedLookups} failed lookup${w.failedLookups === 1 ? '' : 's'}`,
        link: w.failedLookups > 0 ? w.newest?.failedLookups ?? null : null });
      rows.push({ kind: 'onRecord', text: `Counted across ${counted} wake${counted === 1 ? '' : 's'}`, link: null });
    }
    if (uncounted > 0) rows.push({ kind: 'uncounted', text: uncounted === 1 ? "1 earlier wake wasn't counted" : `${uncounted} earlier wakes weren't counted`, link: null });
    if (counted === 0 && uncounted === 0) rows.push({ kind: 'onRecord', text: 'nothing recorded', link: null });
  }
  return rows;
}

/** The plain lines alone, for a reader that does not lay out links. */
export function countLines(counts) {
  return countRows(counts).map((r) => r.text);
}

/** One link per wake kind, to the NEWEST turn that matches it (only the kinds that are non-zero). */
export function countLinks(counts) {
  return countRows(counts)
    .filter((r) => r.link?.id)
    .map((r) => ({ kind: r.kind, id: r.link.id, at: r.link.at }));
}

/** The whole read failed: say "couldn't be read" for both halves, never a zero the page did not measure. */
export function unreadableCounts() {
  return { window: null, wakes: { unreadable: UNREADABLE }, messages: { unreadable: UNREADABLE },
    means: { uncounted: UNCOUNTED_MEANS, messages: MESSAGES_MEANS } };
}

/** "couldn't be found" for a link whose turn is not on the page — never a silent nothing. */
export const NOT_FOUND = "couldn't be found";
