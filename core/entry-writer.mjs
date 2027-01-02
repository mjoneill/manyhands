/**
 * #1438 — THE ENTRY WRITER: one entry for one cut, written once from that cut's own turns.
 *
 * The page, the cut record and the check are built elsewhere (core/cut-entries.mjs, core/cut-record.mjs,
 * core/cut-entries-read.mjs). This is the step that spends: it decides whether an entry may be written now, rebuilds the
 * cut's turns from the seat's record, hands them to the seat's own model, checks what comes back, and records either the
 * entry or why none was kept. Every outside call is handed in, so the tests run it with a stand-in model and no board.
 *
 * The rules, as settled on the card:
 *   - TURNS COME FIRST. The runner calls this after the wake's reply is posted and its state saved, at most one entry a
 *     wake, so an entry never makes a turn wait or be refused.
 *   - AT MOST ENTRY_DAY_CAP CALLS A DAY (cut-entries-read.mjs), counted by the board: at the cap a cut waits for a later day.
 *     The dollar limit below never moves on a plan whose calls are recorded at $0.
 *   - ON THE SEAT'S OWN DAILY LIMIT. Above ENTRY_STOP_AT of the day's limit, or during a hold, no entry is tried; the
 *     plain marker stands in, and the entry is written later from the same turns, oldest first, once there's room.
 *   - ONLY CUTS MADE AT OR AFTER `entriesSince` (when the seat's writer was switched on). No writer: nothing is written.
 *   - THE CUT'S OWN TURNS, CHECKED. The turns are rebuilt from the record with the page's own picker, and the cut's
 *     address is a hash of exactly its calls, so a rebuilt set that is not the cut is caught before any paid call.
 *   - ONE TRY. A refused entry is recorded as skipped with checkEntry's code; it is never tried again. A call that
 *     fails (the provider, the network) records nothing, so the cut stays pending and is tried on a later wake.
 *   - THE SEAT'S BACKUP WRITES IT (#2845) when the own model is used up or down, or allows less room than it asks for.
 */
import { pageTurnRows, wakeUnit } from './guest-chat.mjs';
import { checkEntry, writerMessages, renderEntry } from './cut-entries.mjs';
import { cutIriOf } from './cut-record.mjs';
import { writable } from './cut-entries-read.mjs';
import { backupDecision } from './backup-model.mjs';   // #2845

/** Entries stop above this share of the seat's day's limit (the card's starting number). */
export const ENTRY_STOP_AT = 0.8;
/** How many of the newest written entries the writer reads for context. */
export const ENTRY_RECENT = 3;
/** How long a cut whose writer call got no answer waits before it is tried again. */
export const ENTRY_RETRY_MS = 3600_000;
/**
 * The summary call's own room, whatever the seat's turns have. Six in one night used 4,031 to 32,662 of the 32,768 tokens a
 * turn's call had, nearly all of it thinking, and a seventh ran out (2026-12-29). The time holds all of it at the slowest speed
 * seen (165 tokens a second), and ends before node's fetch gives up on a silent answer (300 s) and well before another run may
 * take the seat's lock (600 s): nobody is answered meanwhile. A model that allows less output than this refuses the call.
 */
export const ENTRY_CALL = Object.freeze({ maxTokens: 46_080, timeoutMs: 290_000 });
/**
 * What the call adds when the one before it for the same cut RAN OUT of that room: ask the model to think less. Without it a
 * busy cut was tried again every hour at the same setting and the full price, and could run out every time.
 */
export const ENTRY_LESS = Object.freeze({ effort: 'low' });
/** Did a call end because its room ran out? The model adapter throws on that, and the error carries the stop reason. */
export const ranOut = (e) => ['length', 'max_tokens'].includes(e?.stopReason);
/** Did a call end because its TIME ran out (ENTRY_CALL.timeoutMs)? Less thinking is less time, too. */
export const timedOut = (e) => [e, e?.cause].some((x) => x?.name === 'TimeoutError');
/** Is this cut's next call the one that asks for less thinking? `lastTry` is the runner's saved {cut, at, ranOut?, less?}. */
export const lessNext = ({ lastTry = null, cut } = {}) => lastTry?.cut === cut?.iri && Boolean(lastTry?.ranOut || lastTry?.less);
/**
 * #2845 — the room a refused call was told it may have, as a number, or null when the refusal is about anything else. A summary
 * asks for more than a turn, so a model can refuse it while the seat's answers work; "fewer max_tokens, you can only afford N"
 * (a 402) is that too. The number is the largest one in the refusal below what was asked; words that name none are not a limit.
 * A model whose whole room, page and answer together, is too small says so as its "maximum context length": that number.
 */
export function roomAllowed(e, asked = ENTRY_CALL.maxTokens) {
  const words = String(e?.message ?? '');
  if (e?.code !== 'REFUSED' || ![400, 402, 413, 422].includes(e.status)) return null;
  const whole = /\bmaximum context length (?:is|of) (\d[\d,]*)/i.exec(words);
  if (whole) return Number(whole[1].replace(/,/g, ''));
  if (!/\bmax_(?:completion_|output_)?tokens\b/i.test(words)) return null;
  const said = (words.match(/\d[\d,]*/g) ?? []).map((x) => Number(x.replace(/,/g, ''))).filter((n) => n >= 1000 && n < asked);
  return said.length ? Math.max(...said) : null;
}
/**
 * #2845 — ONE SUMMARY, FROM THE OWN MODEL OR THE BACKUP. The backup answers the failures it answers for a turn (#2695's rule,
 * backupDecision), in the same run; and a summary the own model has no room for. While the seat is on its backup it is asked
 * first, and the own model not at all: the answers try that once an hour.
 * `ask(spec)` makes and records one call. `clear()` is the last look, taken again before the second call: the first may have
 * been retried for a while. `moved(d)` is called once the backup HAS answered a failure that means the seat moved; no room is
 * not one. `note` gets what the log says: {by: 'backup' when the last call was the backup's, ownRoom, backupRoom, stopped}.
 */
export async function askWriter({ own, backup = null, onBackup = false, ask, clear = async () => true, moved = async () => {}, note = {} }) {
  const fromBackup = async () => {
    note.by = 'backup';
    try { return await ask(backup); }
    catch (e) { const room = roomAllowed(e); if (room !== null) note.backupRoom = room; throw e; }
  };
  if (backup && onBackup) return fromBackup();
  try { return await ask(own); }
  catch (e) {
    const room = roomAllowed(e);
    if (room !== null) note.ownRoom = room;
    const d = room === null ? backupDecision(e) : { use: true };
    if (!backup || !d.use) throw e;
    let look; try { look = await clear(); } catch { look = 'last-look-unreadable'; }
    if (look !== true) { note.stopped = look; throw e; }
    const reply = await fromBackup();
    if (room === null) await moved(d);
    return reply;
  }
}
/** What `note` adds to the run's log line: codes and numbers only, never a provider's words. */
export const noteText = (n) => [n.by && `by=${n.by}`, (n.ownRoom || n.backupRoom) && `asked=${ENTRY_CALL.maxTokens}`, n.ownRoom && `own-allows=${n.ownRoom}`, n.backupRoom && `backup-allows=${n.backupRoom}`,
  n.stopped && `backup-not-asked=${n.stopped}`].filter(Boolean).map((x) => ` ${x}`).join('');
/** How many times one wake tries to save a paid-for entry (or its skip) before giving up. */
export const ENTRY_SAVE_TRIES = 3;
/** The reasons a cut is skipped for good, as recorded on the cut (the page's wording for each is in cut-entries.mjs). */
export const SKIP_CODES = Object.freeze(['too-long', 'check-refused', 'turns-unmatched', 'no-answer']);

const time = (t) => (typeof t === 'string' ? Date.parse(t) : NaN);

/**
 * May an entry be tried now? `budget` is budgetCheck's answer for this seat today; `held` is whether a hold is on.
 * @returns {{go: boolean, why: string}}
 */
export function entryAllowed({ entriesSince = null, budget = null, held = false, waiting = false } = {}) {
  if (!Number.isFinite(time(entriesSince))) return { go: false, why: 'no-writer' };
  if (held) return { go: false, why: 'hold' };
  // TURNS FIRST, for real: a call takes 15 s to a minute and the runner answers nobody meanwhile (review of 446846c5)
  if (waiting) return { go: false, why: 'message-waiting' };
  if (!budget || budget.allowed !== true) return { go: false, why: budget?.reason ?? 'budget-unreadable' };
  if (budget.reason === 'no-budget') return { go: true, why: 'no-budget' };
  const spent = Number(budget.spent); const limit = Number(budget.budget);
  if (!Number.isFinite(spent) || !Number.isFinite(limit)) return { go: false, why: 'budget-unreadable' };
  if (spent >= limit * ENTRY_STOP_AT) return { go: false, why: 'over-stop-share' };
  return { go: true, why: 'within-budget' };
}

/**
 * The day's cap, as the board says it on the cut itself (cut-entries-read.mjs waitingFor): null when the cut may go, else the
 * code that stops it. Anything but 'turn' stops it, so a board that does not say, or could not count, means nothing is paid.
 */
export const dayStop = (cut) => (cut?.waiting === 'turn' ? null : cut?.waiting === 'day-cap' ? 'day-cap' : 'day-count-unread');

/** The oldest cut the writer may write: pending, and made at or after the writer was switched on. */
export function nextCut(cuts = [], entriesSince = null) {
  const since = time(entriesSince);
  if (!Number.isFinite(since)) return null;
  return (Array.isArray(cuts) ? cuts : []).filter((c) => writable(c) && time(c.at) >= since)
    .sort((a, b) => time(a.at) - time(b.at) || String(a.iri).localeCompare(String(b.iri)))[0] ?? null;
}

/** The newest written entries before this cut, oldest of them first, for the writer's context. */
export function recentEntries(cuts = [], cut, n = ENTRY_RECENT) {
  return (Array.isArray(cuts) ? cuts : []).filter((c) => c.state === 'written' && c.text && time(c.at) < time(cut?.at))
    .sort((a, b) => time(a.at) - time(b.at)).slice(-n).map((c) => ({ from: c.from, to: c.to, text: c.text }));
}

/**
 * The cut's turns, rebuilt from the seat's record with the page's own picker: the turns between the cut's first and last
 * call, built as the page builds them but without kept lookup text (the writer writes from the turns). They must be the
 * cut's calls exactly: the cut's address is a hash of them.
 * @returns {{ok: true, units} | {ok: false, why: 'turns-unmatched', detail}}
 */
export function cutTurns({ seat, cut, rows = [], posts = {} }) {
  const from = time(cut?.from); const to = time(cut?.to);
  const inside = (Array.isArray(rows) ? rows : []).filter((r) => time(r?.at) >= from && time(r?.at) <= to)
    .map((r) => { if (!r || !Object.prototype.hasOwnProperty.call(r, 'lookups')) return r; const { lookups: _l, ...rest } = r; return rest; });
  const picked = pageTurnRows({ rows: inside, posts });
  const ids = picked.map((r) => r.id);
  if (!ids.length || cutIriOf(seat, ids) !== cut?.iri) {
    return { ok: false, why: 'turns-unmatched', detail: `${ids.length} turns found between ${cut?.from} and ${cut?.to}; the cut has ${cut?.turns}` };
  }
  return { ok: true, units: picked.map((r) => wakeUnit(r, posts)) };
}

/**
 * Write the entry for one cut, or record why none was kept.
 * @param {object} o
 * @param {Function} o.callModel  (messages) => {text}: the seat's own model (a stand-in in tests)
 * @param {Function} o.write      ({cut, text}) => any: records the entry on the board
 * @param {Function} o.skip       ({cut, because}) => any: records that the cut gets no entry, and why
 * @returns {Promise<{done: 'written'|'skipped'|'not-now', why: string, cut?: string}>}
 */
/**
 * THE LAST LOOK, right before the paid call: is anyone waiting for the seat now? True, or the code of what stops it.
 * Anything waiting counts, whenever it arrived: a run does ONE wake, so a room message already open when a chat wake
 * starts (or a chat line when the room went first) is still waiting after it. A channel seat counts its open
 * deliveries; any seat its unanswered chat lines (a seat with no chat box, 404 or 400, has none); a mention seat the
 * mentions posted since the run began (`mentions()` → {complete, count}), since the ones it already owed are in its
 * saved state and stopped the writer earlier. A read that fails throws, and the writer counts that as someone waiting.
 */
// A stop says WHERE and HOW MANY, and the oldest one's time, naming only the places it read: `message-waiting
// deliveries=1 chat=0 oldest=<time>` for a channel seat, `message-waiting mentions=1 chat=0 …` for a mention seat. So a
// busy room (a new one each wake) and a stuck message (the same oldest time every wake) look different in the log.
export async function lastLook({ seat, channelMode, get, mentions }) {
  const counts = []; const times = [];
  if (channelMode) {
    const open = (await get(`/api/deliveries?to=${encodeURIComponent(seat)}&open=1`))?.deliveries ?? [];
    counts.push(['deliveries', open.length]); for (const d of open) times.push(d?.offeredAt);
  } else {
    const m = await mentions();
    if (!m?.complete) return 'mention-scan-incomplete';
    counts.push(['mentions', Number(m.count) || 0]); times.push(...(Array.isArray(m.times) ? m.times : []));
  }
  let chat = [];
  try { chat = (await get(`/api/seats/${encodeURIComponent(seat)}/chat?unanswered=1&limit=200`))?.messages ?? []; }
  catch (e) { if (!/→ (404|400)\b/.test(String(e?.message ?? e))) throw e; }
  counts.push(['chat', chat.length]); for (const m of chat) times.push(m?.at);
  if (counts.every(([, n]) => n === 0)) return true;
  const ts = times.map((t) => Date.parse(t)).filter(Number.isFinite);
  const oldest = ts.length ? ` oldest=${new Date(Math.min(...ts)).toISOString()}` : '';
  return `message-waiting ${counts.map(([k, n]) => `${k}=${n}`).join(' ')}${oldest}`;
}

/**
 * Write down the try in the runner's state file, keeping everything else in it. A file that is there but can't be read
 * as an object THROWS, never becomes {}: writing {} back would erase the seat's saved place, owed mentions and pending
 * cuts. writeEntry turns the throw into 'try-unrecorded', and nothing is paid. A file that isn't there yet holds
 * nothing to lose, so it starts empty.
 */
export function noteTry({ read, write, cut, less = false, at = new Date().toISOString() }) {
  let text = null;
  try { text = read(); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
  const st = text == null ? {} : JSON.parse(text);
  if (!st || typeof st !== 'object' || Array.isArray(st)) throw new Error('the state file does not hold an object');
  write({ ...st, entryTry: { cut, at, ...(less ? { less: true } : {}) } });
}

export async function writeEntry({ seat, cut, rows = [], posts = {}, unreadable = [], recent = [], callModel, write, skip, stillClear = null, beforeCall = null, less = false,
  saveTries = ENTRY_SAVE_TRIES, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  // a post or message that could not be read (not one that is gone): nothing this wake, so nothing is written from a part
  if (Array.isArray(unreadable) && unreadable.length) return { done: 'not-now', why: 'posts-unreadable', cut: cut.iri, detail: `${unreadable.length} could not be read` };
  // what is recorded after a paid call is tried again in this wake, so a busy board does not make the next wake pay again
  const save = async (fn, body) => {
    for (let i = 1; ; i++) {
      try { return await fn(body); } catch (e) { if (i >= saveTries) throw e; await wait(1000 * i); }
    }
  };
  const turns = cutTurns({ seat, cut, rows, posts });
  if (!turns.ok) {
    await save(skip, { cut: cut.iri, because: turns.why });
    return { done: 'skipped', why: turns.why, cut: cut.iri, detail: turns.detail };
  }
  const messages = writerMessages({ cutTurns: turns.units, recent });
  // TURNS FIRST, AT THE LAST MOMENT: a fresh read right before the paid call, since a message can arrive while the cut's
  // turns are read. A read that fails counts as someone waiting. Nothing is recorded: the cut stays pending, with no wait.
  // `stillClear` answers true, or the code of what stopped it ('message-waiting', 'mention-scan-incomplete', …); a throw
  // is 'last-look-unreadable', and anything else 'message-waiting'.
  if (typeof stillClear === 'function') {
    let r; try { r = await stillClear(); } catch { r = 'last-look-unreadable'; }
    if (r !== true) return { done: 'not-now', why: typeof r === 'string' && r ? r : 'message-waiting', cut: cut.iri };
  }
  // the try is written down BEFORE paying, so a wake whose saves all fail (or a runner stopped mid-call) waits its hour
  // instead of paying again on the next wake; nothing written down, nothing paid
  if (typeof beforeCall === 'function') {
    try { await beforeCall(); } catch { return { done: 'not-now', why: 'try-unrecorded', cut: cut.iri }; }
  }
  let reply;
  try { reply = await callModel(messages); }
  catch (e) {
    const why = ranOut(e) ? 'ran-out' : timedOut(e) ? 'ran-out-of-time' : null;
    if (!why) return { done: 'not-now', why: `call-failed: ${e?.message ?? e}`, cut: cut.iri };
    // out of room or of time: the cut's next call asks for less thinking. When that one runs out of EITHER, nothing more is
    // paid for this cut: it would be the same call every hour
    if (!less) return { done: 'not-now', why, cut: cut.iri };
    await save(skip, { cut: cut.iri, because: 'no-answer' });
    return { done: 'skipped', why: 'no-answer', cut: cut.iri };
  }
  // A PAID CALL WITH NO USABLE ANSWER WAS ITS ONE TRY: nothing, or cut off by its length. Only a call that never got an
  // answer (above) leaves the cut pending.
  if (!String(reply?.text ?? '').trim() || ['length', 'max_tokens'].includes(reply?.stopReason)) {
    await save(skip, { cut: cut.iri, because: 'no-answer' });
    return { done: 'skipped', why: 'no-answer', cut: cut.iri };
  }
  const checked = checkEntry(reply.text, { cutTurns: turns.units });
  if (!checked.ok) {
    // a refused entry's numbers, on the cut's record and in the log: a too-long one's size, or which rule another one broke
    const said = { ...(checked.size ? { size: checked.size } : {}), ...(checked.fault ? { fault: checked.fault } : {}) };
    await save(skip, { cut: cut.iri, because: checked.code, ...said });
    return { done: 'skipped', why: checked.code, cut: cut.iri, detail: checked.reason, ...said };
  }
  await save(write, { cut: cut.iri, text: renderEntry(checked.lines) });
  return { done: 'written', why: 'written', cut: cut.iri, lines: checked.lines.length };
}
/**
 * What the runner writes down after a try that left its cut pending, or null when the try is over. One that ran out asks for
 * less from here on, never the same call again: at once when its room ran out, after the hour when its time did (a slow
 * provider may be all it was).
 */
export function tryAfter({ cut, why, less = false, at = new Date().toISOString() }) {
  if (!['call-failed', 'ran-out', 'ran-out-of-time'].includes(why)) return null;
  return { cut, at, ...(why === 'ran-out' ? { ranOut: true } : {}), ...(less || why === 'ran-out-of-time' ? { less: true } : {}) };
}

/**
 * A call that never got an answer leaves its cut pending; the same cut is tried again only an hour later. `lastTry` is the
 * runner's saved {cut, at} (its state file, which outlives a restart). One that RAN OUT does not wait: its next call is a
 * different one (ENTRY_LESS), and waiting would not change what the first one does.
 */
export function retryDue({ lastTry = null, cut, now = Date.now() } = {}) {
  if (!lastTry || lastTry.cut !== cut?.iri || (lastTry.ranOut && !lastTry.less)) return true;
  const t = time(lastTry.at);
  return !Number.isFinite(t) || now - t >= ENTRY_RETRY_MS;
}
