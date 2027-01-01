/**
 * core/seat-now-view.mjs — the words for what a seat is doing (#2811). The room and the seat's own page both use these, so
 * they cannot say different things about the same state. Pure, no imports: pages load it as it is.
 */
const COUNT_STOPS_AT = 200;   // the board stops counting here (WAITING_MAX in core/seat-now.mjs)
const DOING = { working: 'working', notes: 'writing notes' };

/** A time as both pages write it: "5:12 AM" today, "Sun 11:50 PM" on another day. */
export function nowTime(t, now = Date.now()) {
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return 'an unknown time';
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${time}`;
}

function messages(n, more) {
  const many = n >= COUNT_STOPS_AT ? `${COUNT_STOPS_AT} or more` : String(n);
  return `${many} ${more ? 'more ' : ''}message${n === 1 ? '' : 's'} waiting`;
}

/**
 * `view` is one seat from GET /api/seats/now, or GET /api/seats/:seat/now. `fmt` writes a time. `place` is 'room' or 'page':
 * only the seat's own page may say "idle", because the room is never told about private work.
 */
export function nowWords(view, { fmt = nowTime, place = 'room' } = {}) {
  const v = view ?? {};
  const on = v.about ? ` on the message from ${fmt(v.about)}` : '';
  const also = (more) => (v.waiting > 0 ? `, ${messages(v.waiting, more)}` : '');
  switch (v.state) {
    case 'working': case 'notes': return `${DOING[v.state]} since ${fmt(v.since)}${on}${also(true)}`;
    case 'model': return `waiting for the model${v.doing === 'notes' ? ' to write notes' : ''} since ${fmt(v.since)}${v.about ? `, for the message from ${fmt(v.about)}` : ''}${also(true)}`;
    case 'stuck': return `${DOING[v.doing] ?? DOING.working} since ${fmt(v.since)}${on}, may be stuck${also(true)}`;
    case 'waiting': return `${messages(v.waiting, false)} since ${fmt(v.since)}`;
    case 'failed': return `the last answer failed at ${fmt(v.since)}, ask again`;
    case 'lost': return `hasn't checked in since ${fmt(v.since)}${also(false)}`;
    case 'on-hold': return `on hold${v.until ? ` until about ${fmt(v.until)}` : ''}${also(false)}`;
    case 'stopped': return `${v.until ? `stopped until about ${fmt(v.until)}, today's budget is used up` : 'stopped, its spending can\'t be read'}${also(false)}`;
    case 'quiet': return place === 'page' ? 'idle' : 'nothing waiting in the room';
    default: return 'not known yet';
  }
}

/**
 * The seat's own page: { state, text }. `old` is what that page worked out before there were reports; it still stands where
 * there is no report (a board that has just restarted, a runner of an older version), and its longer words about a hold stay.
 */
export function pageStatus(view, old, { fmt = nowTime } = {}) {
  if (!view) return old;
  const held = ['on-hold', 'stopped'];
  if (held.includes(view.state) && held.includes(old?.state)) return { state: view.state, text: old.text };
  return { state: view.state, text: nowWords(view, { fmt, place: 'page' }) };
}

/**
 * The ring around a seat's dot (#2819), for a glance from across the room; the words are in `nowWords`. Only 'busy' turns.
 * 'trouble' is a state somebody may have to look at, so it never looks like 'busy'; 'unknown' is a board that did not say.
 */
const RINGS = { working: 'busy', notes: 'busy', model: 'busy', waiting: 'waiting', quiet: 'none',
  stuck: 'trouble', failed: 'trouble', lost: 'trouble', 'on-hold': 'trouble', stopped: 'trouble' };
export const ringOf = (view) => RINGS[view?.state] ?? 'unknown';

/** Whether a seat has something to say, so the room shows it even when it has not posted for a while. */
export const hasNews = (view) => Boolean(view) && view.state !== 'quiet';
