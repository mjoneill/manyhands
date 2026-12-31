/**
 * core/seat-now.mjs — what an agent seat is doing right now, as its runner reports it (#2811).
 *
 * When a seat takes minutes to answer, the room could not tell why. Its runner now says so: a check about once a minute,
 * and a report every ten seconds while it answers or writes notes. The board keeps the last of each IN MEMORY only. Nothing
 * here is written down: it is about this minute, and after a restart the next report brings it back.
 *
 * TWO SLOTS, AND THE ROOM READS ONE. A seat also answers people in its own private chat. Work that began there is reported
 * with `origin: 'private'` and goes to its own slot, which only the seat's page (`seat()`) reads. `room()` never looks at
 * it, so the room's answer is the same, byte for byte, whether or not there is private work: a runner in a private turn
 * keeps sending the same once-a-minute check an idle one sends.
 *
 * ORDER. Every report names its run (the runner's start, in ms) and a number that goes up, counted per slot. Only one runner
 * of a seat works at a time, so a later run means the earlier one is over; an older report, or one that arrives late,
 * changes nothing.
 */

export const LOST_MS = 30_000;        // a turn whose reports stopped is not called "working" after this
export const SILENT_MS = 180_000;     // a runner looks once a minute; three missed looks and the board says so
export const STUCK_MS = 600_000;      // still reporting, and longer than any normal turn
export const SEATS_MAX = 100;         // names that have never checked in; far more than a board runs
export const WAITING_MAX = 200;       // the count stops here; the words say "or more"
const LIST_MAX = 50;                  // messages one report may list
const AHEAD_MS = 60_000;              // how far ahead of this clock a reported time may be

const FIELDS = {
  checked: ['seenTo', 'waiting', 'hold', 'until', 'failedAt'],
  working: ['startedAt', 'about', 'modelSince', 'seenTo', 'waiting'],   // modelSince: its model call waits its turn (#1228)
  notes: ['startedAt', 'modelSince', 'seenTo', 'waiting'],
  ended: ['seenTo', 'waiting', 'failedAt'],
};
const ROOM_ONLY = ['seenTo', 'waiting', 'hold', 'until', 'about', 'failedAt'];
export const HOLDS = ['on-hold', 'stopped'];

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,6})?Z$/;
const isTime = (v) => typeof v === 'string' && ISO.test(v) && Number.isFinite(Date.parse(v));

/** Why a report is refused, in words, or null. Unknown fields are refused, so a report can never carry text. */
function faultIn(b, now) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return 'a report is an object';
  if (!Object.hasOwn(FIELDS, b.state)) return `state must be one of ${Object.keys(FIELDS).join(', ')}`;
  if (b.origin !== 'room' && b.origin !== 'private') return "origin must be 'room' or 'private'";
  const allowed = ['run', 'n', 'origin', 'state', ...FIELDS[b.state]];
  const given = Object.keys(b).filter((k) => b[k] !== undefined);
  const extra = given.find((k) => !allowed.includes(k));
  if (extra !== undefined) return `a '${b.state}' report takes only ${allowed.join(', ')}`;
  if (b.origin === 'private' && (b.state === 'checked' || given.some((k) => ROOM_ONLY.includes(k)))) return 'a private report says nothing about the room';
  if (!Number.isSafeInteger(b.run) || b.run <= 0 || b.run > now + AHEAD_MS) return 'run must be the runner\'s start, in milliseconds';
  if (!Number.isSafeInteger(b.n) || b.n < 0) return 'n must be a whole number';
  if (FIELDS[b.state].includes('startedAt') && (!isTime(b.startedAt) || Date.parse(b.startedAt) > now + AHEAD_MS)) return 'startedAt must be a time, not in the future';
  if (b.modelSince !== undefined && (!isTime(b.modelSince) || Date.parse(b.modelSince) > now + AHEAD_MS)) return 'modelSince must be a time, not in the future';
  if ((b.seenTo === undefined) !== (b.waiting === undefined)) return 'seenTo and waiting go together: how far it read, and what still waits';
  if (b.seenTo !== undefined && !isTime(b.seenTo)) return 'seenTo must be a time';
  if (b.waiting !== undefined && !(Array.isArray(b.waiting) && b.waiting.length <= LIST_MAX && b.waiting.every(isTime))) return `waiting must be a list of at most ${LIST_MAX} times`;
  for (const k of ['about', 'failedAt']) if (b[k] !== undefined && !isTime(b[k])) return `${k} must be a time`;
  if (b.hold !== undefined && !HOLDS.includes(b.hold)) return `hold must be one of ${HOLDS.join(', ')}`;
  if (b.until !== undefined && (b.hold === undefined || !isTime(b.until))) return 'until must be a time, and goes with a hold';
  return null;
}

const later = (a, b) => a.run > b.run || (a.run === b.run && a.n > b.n);
const byTime = (a, b) => Date.parse(a) - Date.parse(b);

export function createSeatNow({ now = () => Date.now() } = {}) {
  /** seat → { room: slot|null, private: slot|null, heard: [ISO…] }; a slot is { run, n, at, turn, hold, reading } */
  const seats = new Map();
  const born = now();   // the board started: nothing before this is known

  function report(seat, b) {
    const t = now();
    const fault = faultIn(b, t);
    if (fault) return { ok: false, code: 'SEAT_NOW_INVALID', error: fault };
    const s = seats.get(seat) ?? { room: null, private: null, heard: [] };
    const was = s[b.origin];
    if (was && !later(b, was)) return { ok: true, kept: false };   // older than what is held
    // a later run starts clean, except for how far the seat has read
    const carried = was && was.run === b.run ? was : { turn: null, hold: null, failedAt: null, reading: was?.reading ?? null };
    const slot = { ...carried, run: b.run, n: b.n, at: t };
    if (b.state === 'working' || b.state === 'notes') slot.turn = { state: b.state, startedAt: b.startedAt, about: b.about ?? null, modelSince: b.modelSince ?? null, at: t };
    if (b.state === 'ended') slot.turn = null;
    // the last answer failed: said by the runner at the end of that turn and in every check after it, until its next turn
    if (b.state === 'ended' || b.state === 'checked') slot.failedAt = b.failedAt ?? null;
    if (b.state === 'working') slot.failedAt = null;
    if (b.state === 'checked') slot.hold = b.hold ? { kind: b.hold, until: b.until ?? null } : null;
    if (b.seenTo !== undefined && !(slot.reading && byTime(b.seenTo, slot.reading.seenTo) < 0)) {
      slot.reading = { seenTo: b.seenTo, waiting: [...b.waiting].sort(byTime) };
      s.heard = s.heard.filter((h) => byTime(h, b.seenTo) > 0);   // what it has read is in its own count now
    }
    s[b.origin] = slot;
    seats.set(seat, s);
    return { ok: true, kept: true };
  }

  /** A room message to a seat the board runs has landed. Counted from that moment, checked in yet or not, until a report says
   *  how far the seat has read. */
  function heard(seat, at) {
    if (!isTime(at)) return;
    const s = seats.get(seat) ?? { room: null, private: null, heard: [] };
    if (s.heard.length >= WAITING_MAX || (!seats.has(seat) && seats.size >= SEATS_MAX)) return;
    if (s.room?.reading && byTime(at, s.room.reading.seenTo) <= 0) return;
    s.heard.push(at);
    seats.set(seat, s);
  }

  /** The seat has posted. One that does not report is there all the same, and what it was asked before is not counted on. */
  function spoke(seat) {
    const s = seats.get(seat);
    if (s && !s.room) s.heard = [];
  }

  function turnView(turn, t) {
    if (t - turn.at > LOST_MS) return { state: 'lost', since: new Date(turn.at).toISOString() };
    const about = turn.about ? { about: turn.about } : {};   // which message: its time, never whose
    // said by a runner that is still reporting: however long it takes, the reason is known, so it isn't "may be stuck"
    if (turn.modelSince) return { state: 'model', since: turn.modelSince, doing: turn.state, ...about };
    const it = { since: turn.startedAt, ...about };
    return t - Date.parse(turn.startedAt) > STUCK_MS ? { state: 'stuck', doing: turn.state, ...it } : { state: turn.state, ...it };
  }

  /** What the ROOM slot says: the only thing the room is told. Null when it is not known. */
  function roomView(s, t) {
    const r = s?.room;
    if (!r) {   // it has not checked in since the board started, but a message to it is known
      if (!s?.heard.length) return null;
      if (t - Date.parse(s.heard[0]) > SILENT_MS) return { state: 'lost', since: new Date(born).toISOString(), waiting: null, waitingSince: null };
      return { state: 'waiting', since: s.heard[0], waiting: s.heard.length, waitingSince: s.heard[0] };
    }
    const list = [...(r.reading?.waiting ?? []), ...s.heard].sort(byTime).slice(0, WAITING_MAX);
    const count = { waiting: r.reading || list.length ? list.length : null, waitingSince: list[0] ?? null };
    if (r.turn) return { ...turnView(r.turn, t), ...count };
    if (t - r.at > SILENT_MS) return { state: 'lost', since: new Date(r.at).toISOString(), ...count };
    if (r.hold) return { state: r.hold.kind, until: r.hold.until, ...count };
    if (list.length) return { state: 'waiting', since: list[0], ...count };
    if (r.failedAt) return { state: 'failed', since: r.failedAt, ...count };
    return r.reading ? { state: 'quiet', ...count } : null;
  }

  return {
    report, heard, spoke,
    /** GET /api/seats/now: every seat whose runner has reported, room work only. */
    room() {
      const t = now(); const out = {};
      for (const [seat, s] of [...seats].sort((a, b) => (a[0] < b[0] ? -1 : 1))) { const v = roomView(s, t); if (v) out[seat] = v; }
      return { seats: out };
    },
    /** GET /api/seats/:seat/now: the same, and the seat's private work too, for the page people open on purpose. */
    seat(seat) {
      const t = now(); const s = seats.get(seat);
      if (!s) return null;
      const room = roomView(s, t);
      const p = s.private;
      if (!p?.turn || (s.room && s.room.run > p.run)) return room;   // a later run: that turn is over
      return { ...turnView(p.turn, t), waiting: room?.waiting ?? null, waitingSince: room?.waitingSince ?? null };
    },
  };
}
