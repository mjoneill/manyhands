#!/usr/bin/env node
/**
 * #664 — the durable fanout watch: a smoke detector for silent deafness.
 *
 * The 2026-08-04 finding (corrected #624): an MCP service restart invalidates
 * every session; broadcastFanout skips closed streams with NO queue, NO
 * replay, NO error — so an idle seat goes deaf indefinitely and cannot know
 * it. ⛔ ~~A working seat self-heals on its next call~~ — FALSE, see below; the
 * fault selects for exactly the seats that won't notice.
 *
 * This script is the mechanical half of the watch, deliberately dumb: read
 * receivers vs sessions from /channel/status; if receivers fall below the
 * configured floor, post ONE plain warning to the commons (as `board`) naming
 * the numbers. Deaf seats can't hear the post — but hearing seats and any
 * human reading the room can. No diagnosis, no recovery attempts, no LLM.
 *
 * ⛔ 2026-08-12 — THE ONE-CALL CURE DOES NOT EXIST, and this header is where the
 * belief came from. It generated the remedy sentences in BOTH warn bodies in
 * fanout-decide.mjs, which have been removed.
 *
 *   openStreamCount is incremented in exactly ONE place — mcp-server.mjs:1779,
 *   inside `if (req.method === 'GET')` — and fanout targets sessions with
 *   openStreamCount > 0 (:1268). An MCP tool call is a POST. ⇒ No number of
 *   tool calls can make a session a fanout target. A seat made dozens across two
 *   hours and stayed push-dead; the mechanism forbids the cure, so that was not
 *   bad luck.
 *
 * ⇒ What this script is FOR, restated honestly: it tells a HUMAN that the room
 *   is degraded. Push readiness after any restart should be read as UNKNOWN until
 *   a probe travels the real push path and gets a sequence-linked acknowledgement
 *   back — which does not exist yet either.
 *   #2175/#2176 (2026-12-02): the old line here said the only measured repair was a
 *   human reconnecting each seat by hand. Measured twice on 2026-12-01 (#624), a
 *   Claude Code seat whose SESSION a restart reaped recovers on its own next MCP
 *   tool call (404 → re-init → new session and stream); a human is the fallback.
 *   The note above still holds for a stream that died under a session that lives.
 *
 * ⚠️ Three copies of one false claim: this header and two warn strings. Fixing
 *   the first one found would have left the room still being told the cure.
 *
 * Designed to run under launchd on an interval (see the plist note on the
 * card). State-change gated so a persistent gap warns once, not every tick.
 *
 * Env:
 *   SCRUM_STATUS_URL   default http://127.0.0.1:3001/channel/status
 *   SCRUM_POST_URL     default http://127.0.0.1:3141/api/conversations
 *   SCRUM_FANOUT_FLOOR default 3 (the number of seats that should be listening)
 *   SCRUM_FANOUT_STATE default /tmp/scrum-fanout-watch.state
 *   SCRUM_FANOUT_DRYRUN=1  print the would-be post instead of posting
 */

import fs from 'node:fs';
// #726 — the decision lives in a pure, tested module. See fanout-decide.mjs for
// why: six production fixes, no test, and the seventh change had a failure mode
// (a watch that stops warning) indistinguishable from a healthy room.
import { maintenanceFromFile, maintenanceFilePath } from './maintenance-declaration.mjs';   // #2176
import { decide, keyStreamsFrom, seatSuffix, seatBracket, staleSeats, staleFacts, stoppedSeats, answeredSeatsFrom, lastWriteBySeatFrom, maintenanceFrom, listeningSeats, cutSeatsFrom, heartbeatSeatsFrom, wakeFactsFrom, presentHeartbeatSeats } from './fanout-decide.mjs';

import { seatBearerHeaders } from '../core/seat-bearer.mjs';   // #310
const AUTH = seatBearerHeaders();   // #310 the board key for REST when SCRUM_SEAT_TOKEN_FILE names one; {} when unset
const STATUS_URL = process.env.SCRUM_STATUS_URL || 'http://127.0.0.1:3001/channel/status';
const POST_URL = process.env.SCRUM_POST_URL || 'http://127.0.0.1:3141/api/conversations';
const FLOOR = Number(process.env.SCRUM_FANOUT_FLOOR || 3);
const STATE_FILE = process.env.SCRUM_FANOUT_STATE || '/tmp/scrum-fanout-watch.state';
const DRYRUN = process.env.SCRUM_FANOUT_DRYRUN === '1';

const now = new Date().toISOString();

let status;
try {
  const r = await fetch(STATUS_URL, { signal: AbortSignal.timeout(5000) });
  status = await r.json();
} catch (e) {
  // The MCP server being down is a louder failure with its own healthcheck;
  // this watch only reports on fanout. Log and exit clean.
  console.log(`${now} status unreachable: ${e.message}`);
  process.exit(0);
}

const receivers = Number(status.receivers ?? NaN);
const sessions = Number(status.sessions ?? NaN);
// #713 — `mode` and `pending` are in the object this watch already fetches, and
// it printed neither. Delivery being SLOW and delivery being BROKEN present to a
// seat identically: messages don't arrive. Measured 2026-08-06 — two posts landed
// ~12m17s and ~12m00s late with `mode=hard, pending=22`; nothing was lost, the
// queue was draining under hard mode's serialized 120s lease. With these two
// fields on screen that reads as a queue at a glance. Without them it reads as a
// fault, and the seat escalates — which is the report this watch exists to prevent.
const mode = String(status.mode ?? 'unknown');
// `?? 0` would have rendered an ABSENT pending as "there is no queue" — a
// measurement that isn't there reading as a healthy one, which is the exact
// failure this watch was extended to prevent. `mode` got this right and this
// line did not. Absent stays absent; it is never used in arithmetic, only
// printed, so a non-numeric sentinel is safe here.
const pending = status.pending == null ? 'unknown' : Number(status.pending);
// #703 — connection identity: name the bound seats and COUNT the unbound in
// this watch's own output. Fail-open's counterweight is visibility HERE (the
// room-vetted Q1 ruling) — an unbound connection in a log line nobody reads
// is admit-silently, which nobody voted for.
// #903 — each name now carries its OPEN STREAM COUNT. `healthcheck` binds as a
// seat (#707) and never opens a stream, so a bare name list put a permanently
// deaf member in the same column as two listening ones. Rendering lives in
// fanout-decide.mjs so it can be tested against the printed line.
const seatPart = seatSuffix(status);
// #713 — name the state file in the tick. Two seats independently mistook the
// DEFAULT path (/tmp/…, a stale artifact of a hand-run three days earlier) for
// the live one and read its mtime as a three-day monitoring outage; the plist
// overrides SCRUM_FANOUT_STATE and the real file was seconds old. A default left
// visible in source and never used in production is a booby-trap for whoever
// finds it next. The tick now says which file it actually writes.
console.log(`${now} receivers=${receivers} sessions=${sessions} floor=${FLOOR} mode=${mode} pending=${pending}${seatPart} state=${STATE_FILE}`);

// #726 — state transition and warning text now live in the pure `decide()`
// module, tested in tests/fanout-decide.test.mjs. This file keeps only I/O:
// read the state file, call decide, write it back, post if it said to.
const COOLDOWN_MS = Number(process.env.SCRUM_FANOUT_COOLDOWN_MS ?? 6 * 3600 * 1000);
let prevState = {};
try { prevState = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { /* first run */ }
// Legacy single-key cooldown fields predate #666's per-signature map.
if (prevState.lastSig && prevState.lastWarnAt) {
  prevState.sigTimes = { [prevState.lastSig]: prevState.lastWarnAt, ...(prevState.sigTimes ?? {}) };
}
delete prevState.lastSig; delete prevState.lastWarnAt;

// #1195 — the seats that are deaf BY NAME, from the same payload. The counters
// above cannot see one deaf seat among hearing ones; this can.
let stale = staleSeats(status);   // #2342 — re-read below once the heartbeat seats' wakes are known
// #717 — STOPPED seats need one more fact than /channel/status has: who holds a
// claim. Fetched from REST once per tick; unreadable → no seat is named stopped
// this tick (fail quiet, say so), because "I could not look" is not "nobody is
// mid-work".
const STOPPED_AFTER_MS = Number(process.env.SCRUM_STOPPED_AFTER_MS ?? 20 * 60 * 1000);
// #1358 — how long an ANSWERED stall stays quiet before it is asked again (three windows).
const STOPPED_REFIRE_MS = Number(process.env.SCRUM_STOPPED_REFIRE_MS ?? 3 * STOPPED_AFTER_MS);
const CARDS_URL = (process.env.SCRUM_POST_URL || 'http://127.0.0.1:3141/api/conversations').replace(/\/api\/conversations$/, '/api/cards');
let claimsBySeat = {};
const waitsByCard = {};   // #2160 — a claim's declared wait, keyed by shortId
try {
  // #2160 — `claimed=1`: every claimed card. The old read was the newest 500 cards, and the board passed 2,000, so a
  // claim on an older card was invisible here (measured 2026-12-01: the page held #1658..#2161).
  // ⛔ And EVERY page of them (review on PR #297): one page of claimed cards is the same truncation one size up, and
  // worse here, because an unread claim with no wait could let a seat's visible waited claims silence it. Page with
  // `before` until cardsTotal is reached; a read that cannot account for every claim is UNREADABLE, never partial.
  const seen = new Set();
  let before = null;
  for (let page = 0; ; page++) {
    if (page >= 20) throw new Error('more than 20 pages of claimed cards');
    const r = await fetch(`${CARDS_URL}?claimed=1&limit=500&fields=claimedBy,shortId,waitingOn,waitingUntil${before != null ? `&before=${before}` : ''}`, { headers: AUTH, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const j = await r.json();
    const cards = Array.isArray(j) ? j : (j?.cards ?? []);
    const total = Array.isArray(j) ? cards.length : Number(j?.cardsTotal);
    if (!Number.isInteger(total)) throw new Error('no cardsTotal: cannot tell whether every claim was read');
    for (const c of cards) {
      if (seen.has(c?.shortId)) continue;
      seen.add(c?.shortId);
      if (!c?.claimedBy) continue;
      (claimsBySeat[c.claimedBy] ??= []).push(c.shortId);
      if (c.waitingOn && c.waitingUntil) waitsByCard[c.shortId] = { what: c.waitingOn, until: c.waitingUntil };
    }
    if (seen.size >= total) break;
    if (!cards.length) throw new Error(`read ${seen.size} of ${total} claimed cards`);
    before = Math.min(...cards.map((c) => c.shortId));
  }
} catch (e) { console.log(`${now} claims unreadable (${e.message}) — no seat can be named STOPPED this tick`); claimsBySeat = null; }
// #717 false positive (2026-09-05): a seat working through REST and shell makes no
// MCP client request and was named STOPPED for 147 minutes of continuous work.
// The second reading is the newest board write ATTRIBUTED to each seat, from
// one /api/changes page over the stale window. Unreadable → no rescue (the
// client reading decides alone, as before), and the tick says so.
const CHANGES_URL = CARDS_URL.replace(/\/api\/cards$/, '/api/changes');
// #1273 — bounded and STATED. An unstated window is how a maintenance mode
// becomes a permanent blindfold; 10 min covers a restart (60-120 s observed)
// with room for a slow one, and nothing longer.
const MAINTENANCE_WINDOW_MS = Number(process.env.SCRUM_MAINTENANCE_WINDOW_MS ?? 10 * 60 * 1000);
let maintenance = null;
let lastWriteBySeat = {};
// #717 (2026-10-05) — UNKNOWN IS NOT NONE. This read used to fall back to `{}`
// when it failed, so a seat that wrote 62 s earlier was named STOPPED "with no
// board write attributed to it in the window read" — of a window nobody read.
// A read that timed out, failed, answered non-2xx (even with a JSON body) or
// answered non-JSON is UNREADABLE, and an unreadable read cannot support STOPPED.
let writesUnreadable = null;
try {
  // #1358 — the page must reach back as far as the re-ask backoff, or a write
  // that answered the episode (24 min old at the 16:52Z firing) is invisible
  // and "no board write in the window read" is true of a window that was too
  // short to hold the answer.
  const since = new Date(Date.now() - Math.max(STOPPED_AFTER_MS, STOPPED_REFIRE_MS) - 60_000).toISOString();
  const r = await fetch(`${CHANGES_URL}?since=${encodeURIComponent(since)}&limit=500`, { headers: AUTH, signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  if (!Array.isArray(j?.changes)) throw new Error('no changes array in the response');
  lastWriteBySeat = lastWriteBySeatFrom(j.changes);
  // #1273 — the maintenance declaration rides the page we already fetched.
  // No new request, no new failure mode: if this fetch fails, `maintenance`
  // stays null and the alarm behaves exactly as it did before this existed —
  // which is the safe direction, because the fallback is SPEAKING, not silence.
  maintenance = maintenanceFrom(j.changes, { now: Date.now(), windowMs: MAINTENANCE_WINDOW_MS });
} catch (e) {
  writesUnreadable = e.message;
  console.log(`${now} attributed writes UNREADABLE (${e.message}) — no seat can be named STOPPED this tick`);
  lastWriteBySeat = {};
}
// #2176 — and the LOCAL declaration the restarting scripts write, read with no REST at all: the service being restarted is
// usually REST, so the page above is least readable exactly when an announced restart needs it (00:24:07Z, 2026-12-02).
// The newer of the two wins. Same window, same anchored marker, a future date refused (maintenance-declaration.mjs).
{
  const local = maintenanceFromFile({ file: maintenanceFilePath(), now: Date.now(), windowMs: MAINTENANCE_WINDOW_MS });
  if (local && (!maintenance || local.at > maintenance.at)) {
    maintenance = local;
    console.log(`${now} maintenance declared locally by ${local.by ?? 'unknown'} at ${new Date(local.at).toISOString()} (#2176)`);
  }
}
// #2342 — seats that run on a schedule are measured by their wakes. Config only (SCRUM_HEARTBEAT_SEATS="<seat>:<min>,…");
// unset ⇒ no fetch and nothing changes. A wake list that cannot be read neither CREDITS nor ACCUSES a heartbeat seat
// (#717: unknown is not none): it is left out of the stopped, deaf and cut readings this tick, and not counted at the floor.
const HEARTBEAT = heartbeatSeatsFrom(process.env.SCRUM_HEARTBEAT_SEATS);
const slackRaw = Number(process.env.SCRUM_HEARTBEAT_SLACK_MS ?? 10 * 60 * 1000);
const HEARTBEAT_SLACK_MS = Number.isFinite(slackRaw) && slackRaw >= 0 ? slackRaw : 10 * 60 * 1000;
const WAKES_URL = CARDS_URL.replace(/\/api\/cards$/, '/api/wakes');
let wakeFacts = null;
let heartbeatUnknown = new Set();
if (Object.keys(HEARTBEAT).length) {
  try {
    const getJson = async (url) => {
      const r = await fetch(url, { headers: AUTH, signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    };
    // Each heartbeat seat's newest wake by its own query, so no other seat's wakes can push it off a shared page.
    const wakes = [];
    for (const seat of Object.keys(HEARTBEAT)) {
      const j = await getJson(`${WAKES_URL}?seat=${encodeURIComponent(seat)}&limit=1`);
      if (!Array.isArray(j)) throw new Error('wake list is not an array');
      wakes.push(...j);
    }
    // The recent page and the roster only serve the "under no seat's name" sentence; either unreadable ⇒ that sentence is skipped.
    let knownSeats = null;
    try {
      const page = await getJson(`${WAKES_URL}?limit=200`);
      const roster = await getJson(CARDS_URL.replace(/\/api\/cards$/, '/api/roster'));
      if (Array.isArray(page) && roster?.seats && typeof roster.seats === 'object') {
        wakes.push(...page);
        knownSeats = Object.entries(roster.seats).flatMap(([k, v]) => [k, ...(Array.isArray(v?.aliases) ? v.aliases : [])]);
      }
    } catch { knownSeats = null; }
    wakeFacts = wakeFactsFrom(wakes, HEARTBEAT, { now: Date.now(), slackMs: HEARTBEAT_SLACK_MS, knownSeats });
    for (const [seat, f] of Object.entries(wakeFacts.seats)) console.log(`${now} heartbeat seat ${seat}: newest wake ${f.lastWakeAt ?? 'none'}, window ${Math.round(f.windowMs / 60000)} min, ${f.present ? 'present' : 'NOT present'}`);
    if (wakeFacts.unattributed.length) console.log(`${now} wakes under no seat's name: ${wakeFacts.unattributed.map((u) => `${u.seat}@${u.at}`).join('; ')}`);
  } catch (e) {
    wakeFacts = null;
    heartbeatUnknown = new Set(Object.keys(HEARTBEAT));
    console.log(`${now} wake list UNREADABLE (${e.message}) — heartbeat seats ${[...heartbeatUnknown].join(', ')} are neither credited nor named this tick (#2342)`);
  }
}
const heartbeatPresent = presentHeartbeatSeats(wakeFacts);
const notAccused = new Set([...heartbeatPresent, ...heartbeatUnknown]);
const scheduledPresent = [...heartbeatPresent].filter((seat) => !(Number(Object.entries(status?.seats ?? {}).find(([k]) => k.toLowerCase() === seat)?.[1]?.streams ?? 0) > 0)).sort();
stale = staleSeats(status, { heartbeatPresent: notAccused });
// On an unreadable tick the client-request reading alone still says who it CANNOT
// confirm; decide() reports them as a degraded observation, never as STOPPED.
const candidates = claimsBySeat ? stoppedSeats(status, { now: Date.now(), staleMs: STOPPED_AFTER_MS, claimsBySeat, lastWriteBySeat, waitsByCard, wakeFacts }).filter((c) => !heartbeatUnknown.has(c.seat.toLowerCase())) : [];
const stopped = writesUnreadable ? [] : candidates;
const unconfirmed = writesUnreadable ? candidates : null;
const answeredSeats = claimsBySeat ? answeredSeatsFrom(status, { now: Date.now(), staleMs: STOPPED_AFTER_MS, claimsBySeat, lastWriteBySeat, wakeFacts }) : [];
if (answeredSeats.length) console.log(`${now} answered stalls (not re-asked inside ${Math.round(STOPPED_REFIRE_MS / 60000)} min): ${answeredSeats.map((a) => `${a.seat} wrote ${a.lastWriteAt} after its request ${a.lastClientRequestAt}`).join('; ')}`);
if (stopped.length) console.log(`${now} stopped seats: ${stopped.map((s) => `${s.seat} since ${s.lastClientRequestAt} holding ${s.claims.map((c) => `#${c}`).join(',')}`).join('; ')}`);
if (stale.length) console.log(`${now} stale seats: ${stale.map((s) => `${s.seat} since ${s.firstAt} (${s.hits} hits)`).join(', ')}`);

const { state: st, warnBody } = decide({
  receivers,
  sessions,
  floor: FLOOR,
  cooldownMs: COOLDOWN_MS,
  now: Date.now(),
  state: prevState,
  staleSeats: stale,
  staleFacts: staleFacts(status),
  stoppedSeats: stopped,
  answeredSeats,            // #1358
  unconfirmedSeats: unconfirmed,   // #717 — non-null only when the attributed-write read was UNREADABLE
  writesUnreadableReason: writesUnreadable,
  stoppedRefireMs: STOPPED_REFIRE_MS,
  maintenance,
  keyStreams: keyStreamsFrom(status),   // #1546 — name the key whose stream count fell
  listening: listeningSeats(status, { present: heartbeatPresent }),
  scheduledPresent,                     // #2342 — named in the floor headline, since they hold no stream    // #731 — the floor counts seats, not streams
  cutSeats: cutSeatsFrom(status, { heartbeatPresent: notAccused }),       // #731 — name who a restart cut and who is not back
});

fs.writeFileSync(STATE_FILE, JSON.stringify(st));

if (st.maintenanceSuppressed && !warnBody) {
  console.log(`${now} floor alarm SUPPRESSED — maintenance declared by ${st.maintenanceSuppressed.by ?? 'unknown'} (#1273); receivers=${st.maintenanceSuppressed.receivers}`);
}
if (!warnBody) process.exit(0);
// #703 — an alarm that can name seats must name them: append who IS bound
// (so the reader can infer who vanished) and the unbound count.
// #903 — `bound=[healthcheck,alpha,beta]` under a headline reading "only 2 of
// 10 hold an open stream (floor: 3)" gave the reader three names against a
// floor of three, so the alarm printed its own all-clear. The stream count is
// now in the bracket: bound=[alpha:1,beta:1,healthcheck:0].
const body = `${warnBody}${seatBracket(status)}`;

if (DRYRUN) {
  console.log(`${now} DRYRUN would post: ${body}`);
  process.exit(0);
}

try {
  const r = await fetch(POST_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...AUTH },
    body: JSON.stringify({ body, author: 'board' }),
    signal: AbortSignal.timeout(5000),
  });
  console.log(`${now} warning posted: HTTP ${r.status}`);
} catch (e) {
  console.log(`${now} post failed: ${e.message}`);
}
