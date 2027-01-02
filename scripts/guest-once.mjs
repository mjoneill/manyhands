#!/usr/bin/env node
/**
 * scripts/guest-once.mjs — #1201 slice 1, the runnable form.
 *
 *   node scripts/guest-once.mjs --agent agents/gizmo.json [--dry-run] [--once-id <messageId>]
 *
 * Wakes a GUEST agent exactly once: scans the board-level commons for new
 * @-mentions of its seat key (since the last one it answered, kept in a state
 * file), hands it bounded context, makes ONE model call through the adapter,
 * posts the reply as the agent, and appends a pre-ledger row. No daemon: run it
 * from a schedule or by hand. That is the restart-to-invite constraint this
 * slice proves the loop under; P4 (roster as a query) removes it.
 *
 * The agent file:
 *   { "seatKey": "gizmo", "name": "Gizmo", "systemPrompt": "…", "contextPolicy": "thread",
 *     "model": { "model": "gemma4:26b", "protocol": "ollama-native", "baseUrl": "http://localhost:11434" } }
 *
 * ⛔ Never a key in the file: `model.apiKeyRef` names an env var; the value is
 * read at call time and never written anywhere (#1197's rule).
 */
import fs from 'node:fs';
import { planHoldActive, planHoldApplies } from '../core/plan-hold.mjs';   // #2688, #2753
import { budgetStopStep, stopNoticeText, nextMidnightUtc } from '../core/budget-stop.mjs';   // #2696
import { usableBackup, backupDecision, toBackupLine, backupStart, isOnBackup } from '../core/backup-model.mjs';   // #2716, #2845
import { createBackupDoor } from '../core/backup-switch.mjs';   // #2853
import { planBacklog, channelBatchSize, settledOutcome } from '../core/channel-backlog.mjs';   // #2688
import path from 'node:path';
import crypto from 'node:crypto';
import { callModel } from '../core/model-adapter.mjs';
import { deliveryStaleMs, isStaleDelivery } from '../core/delivery.mjs';   // #1346
import { keepOutcomes, afterWrite, keptIds, markInFlight, recoverInFlight, notRecoveredLine, ENDED_REASON, NOT_RECOVERED_REASON } from '../core/delivery-outcome-keep.mjs';   // #2475
import { rowToBoard, refusalsSince } from '../core/model-call-row.mjs';
import { handBackFromState, defaultWithheldStatePath } from '../core/withheld-state.mjs';   // #1428 — private per-seat withheld recovery
import { defaultWithheldLogPath } from '../core/withheld-log.mjs';   // #1952 — bounded local record of every withheld reply
import { annotateTalks, contextHoldDecision, usesBoardContext } from '../core/guest-loop.mjs';   // #1446; #2288
import { wakePostOf } from '../core/guest-loop.mjs';   // #2615
import { findMentions, findWakes, pairCapSuppressed, DEFAULT_PAIR_CAP_PER_HOUR, guestOnce, fetchBoundedChanges, shouldMarkAnswered, mentionScanPath, fetchMentionWindow, advanceScan, settlePending, sweepDue, sweepSince, captureSweep, withSweepAttempt, acquireLock, releaseLock, effectiveWakeOn, budgetCheck, deliveryOutcome, bindingRulings, reactionsWindow, advanceReactionsCursor } from '../core/guest-loop.mjs';
import { scanWindowSince, fetchCommitWindow, COMMIT_TIP_PATH, mergeRecent } from '../core/guest-loop.mjs';   // #2627
import { makeExecutor, readMissedAsks, toolsFor } from '../core/board-tools.mjs';
import { makeHandedCapture } from '../core/handed-dump.mjs';   // #1567 PC5
import util from 'node:util';
import { openGoalsOf, allGoalCards } from '../core/goal-command.mjs';   // #2448
import { chatSettings, newsSince, seenWindow, seenRows, nextReadAt, chatOutcomeOf, missedSince, asksWindow, asksSwitchedOn } from '../core/guest-chat.mjs';   // #2653, #2672, #2676
import { retryPendingCuts, trimPending } from '../core/cut-record.mjs';   // #1438
import { createSeatReporter, turnEnding } from '../core/seat-reporter.mjs';   // #2811
import { runClock } from '../core/guest-loop.mjs';   // #1228
import { modelQueueFor, sayingModelWait } from '../core/model-wait.mjs';   // #1228
import { makePatientGet } from '../core/patient-get.mjs';   // #2671
import { dayStop, entryAllowed, nextCut, recentEntries, writeEntry, retryDue, lastLook, noteTry, lessNext, tryAfter, ENTRY_CALL, ENTRY_LESS, askWriter, noteText } from '../core/entry-writer.mjs';   // #1438
import { recordLedger, postsOfCalls } from '../core/guest-loop.mjs';   // #1438 — the entry call's own ledger row; the posts a cut's calls carried

// #2289 — every line this runner writes starts with an ISO-8601 UTC time. launchd sends stdout and stderr to one log
// file, and without a time on each line a streak (holds, unreadable context, deliveries 503s) could be counted but not
// placed. Every line of a multi-line write is stamped, because a reader greps lines, not writes.
for (const k of ['log', 'error', 'warn', 'info']) {
  const write = console[k].bind(console);
  console[k] = (...a) => { const at = new Date().toISOString(); write(util.format(...a).split('\n').map((l) => `${at} ${l}`).join('\n')); };
}
const handedCapture = process.env.SCRUM_HANDED_DUMP
  ? makeHandedCapture({ file: process.env.SCRUM_HANDED_DUMP, wakeId: process.env.SCRUM_HANDED_WAKE_ID || null })
  : (fn) => fn;

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const has = (k) => args.includes(k);
const BOARD = process.env.SCRUM_BOARD_URL || 'http://127.0.0.1:3141';
// #1561 launch — this seat's own board key, read from SCRUM_SEAT_TOKEN_FILE (the MCP
// server's convention). The unit's write routes (memories, decisions, seat state) refuse a
// keyless write. It is sent ONLY to BOARD: this module-local fetch shadows the global one for
// the board calls below; core/model-adapter.mjs calls the model provider with the GLOBAL
// fetch, so the key never leaves for it.
const SEAT_BEARER = (() => {
  const f = process.env.SCRUM_SEAT_TOKEN_FILE;
  if (!f) return null;
  try { return fs.readFileSync(f, 'utf8').trim() || null; } catch (e) { console.error(`[#1561] SCRUM_SEAT_TOKEN_FILE unreadable (${e.code || e.message}) — memory, decision and seat writes will be refused`); return null; }
})();
// #1650 — every board request names this runner and its seat, so the REST meter's callers line can count one guest's
// requests per wake. The seat is the run-time --seat value, never written here.
const RUNNER_UA = () => `manyhands-guest-once/${String(opt('--seat') || 'agent-file').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 32)}`;
const fetch = (url, opts = {}) => {
  const u = String(url);
  if (!(u === BOARD || u.startsWith(`${BOARD}/`))) return globalThis.fetch(url, opts);
  const headers = { ...(opts.headers || {}), 'User-Agent': RUNNER_UA(), ...(SEAT_BEARER ? { Authorization: `Bearer ${SEAT_BEARER}` } : {}) };
  return globalThis.fetch(url, { ...opts, headers });
};
const agentFile = opt('--agent');
const seatArg = opt('--seat');
if (!agentFile && !seatArg) { console.error('usage: guest-once.mjs (--agent <file.json> | --seat <seatKey>) [--dry-run] [--once-id <messageId>]'); process.exit(2); }
const dry = has('--dry-run');
// #1199 — the agent can be a BOARD ENTITY rather than a file: `--seat gizmo`
// reads /api/agents?seat=gizmo and runs its CURRENT prompt version, whose id
// goes into the model-call ledger row so "which prompt wrote that post" holds.
let agent;
if (seatArg) {
  const r = await fetch(`${BOARD}/api/agents?seat=${encodeURIComponent(seatArg)}`);
  const list = r.ok ? await r.json() : [];
  if (!list.length) { console.error(`no agent with seatKey "${seatArg}" on ${BOARD} — agent_create it, or pass --agent <file>`); process.exit(2); }
  const a = list[0];
  if (a.state === 'retired') { console.error(`${seatArg} is retired; not waking it`); process.exit(2); }
  // #2385 — the wire omits invalid stored headers so one bad record cannot take
  // the listing down; the affected seat still fails loudly at call time.
  if (a.headersError) { console.error(`${seatArg}: ${a.headersError} — refusing to wake this seat`); process.exit(2); }
  agent = { seatKey: a.seatKey, name: a.name, systemPrompt: a.prompt?.body ?? '', promptVersion: a.prompt?.id ?? null,
    contextPolicy: a.contextPolicy, residency: a.residency, budgetPerDay: a.budgetPerDay ?? undefined,
    noteKeys: a.aliases ?? [], toolGrants: a.toolGrants ?? [], wakeOn: a.wakeOn ?? ['mention'], everyMinutes: a.everyMinutes ?? undefined,
    deliveryMode: a.deliveryMode ?? 'wake',   // #1346 — the wire carries it; a runner that drops it runs the seat in wake mode whatever the board says
    // #1473 — the memory budget. A runner that drops it wakes the seat on the
    // newest-ten slice whatever the board says (found by the seam test: this
    // hand-picked list is where a new agent field silently goes missing).
    ...(a.memoryBudgetBytes ? { memoryBudgetBytes: a.memoryBudgetBytes } : {}),
    // #2502 — the desk card. Same seam as the budget: a runner that drops it wakes her with no desk whatever the board says.
    ...(Number.isInteger(a.deskCard) ? { deskCard: a.deskCard } : {}),
    // #2653 — the conversation setting. Same seam: a runner that drops it wakes the seat on a fresh page whatever the board says.
    ...(Number.isInteger(a.chatBudgetTokens) ? { chatBudgetTokens: a.chatBudgetTokens } : {}),
    ...(typeof a.chatFreshFrom === 'string' ? { chatFreshFrom: a.chatFreshFrom } : {}),
    ...(typeof a.entriesSince === 'string' ? { entriesSince: a.entriesSince } : {}),   // #1438 — same seam: dropped, the seat has no writer
    // #1196 — the seat's own hop ceiling. Carried from the board or left off
    // entirely: `undefined` lets the loop keep its default, where a `null` would
    // read as "a ceiling of nothing" one layer down.
    ...(a.maxHops == null ? {} : { maxHops: a.maxHops }),
    // #2695 — the backup model. Same seam: a runner that drops it never uses the backup whatever the board says. The
    // role's reasoning setting rides on it as on the own model.
    ...(a.backupModel ? { backupModel: a.backupModel.spec ? { ...a.backupModel, spec: a.thinking == null ? a.backupModel.spec : { ...a.backupModel.spec, thinking: a.thinking } } : a.backupModel } : {}),
    // #1196 — the role's reasoning setting rides to the adapter on the MODEL
    // spec, because that is the object callModel is handed. Left off entirely
    // when the board says nothing, so a model with no such flag is sent none.
    model: a.thinking == null ? a.model : { ...a.model, thinking: a.thinking } };   // #1226
} else {
  agent = JSON.parse(fs.readFileSync(agentFile, 'utf8'));
}
// #1376 — the ROLE this seat holds on the board rides into the prompt as
// state, read at wake from the live declaration; '' when none. A dead
// endpoint is logged and the wake proceeds without a section (never a guess).
try {
  const rs = await fetch(`${BOARD}/api/seats/${encodeURIComponent(agent.seatKey)}/role-section`);
  const rj = rs.ok ? await rs.json() : null;
  agent.roleSection = rj && typeof rj.section === 'string' ? rj.section : '';
  agent.roleKey = rj?.role?.key ?? null;   // #1436 — the held role's key, for the rulings match
  console.log(`[#1376] role: ${rj?.role?.key ?? 'none'}${rj?.role?.key ? ` — section ${agent.roleSection.split('\n')[0].slice(0, 80)}` : ''}`);
} catch (e) { agent.roleSection = ''; console.error(`[#1376] role section unreadable (${e?.message ?? e}) — waking without one`); }
// #1631 — the state file now carries the pending mentions, so it is replaced whole (temp file + rename), never truncated
// and rewritten in place: a run killed mid-write must not leave a half file that reads as "no state" and forgets them.
function writeStateAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}
const stateFile = process.env.SCRUM_GUEST_STATE_FILE || (agentFile ? path.join(path.dirname(agentFile), `.${agent.seatKey}.guest-state.json`) : path.join(process.cwd(), `.${agent.seatKey}.guest-state.json`));

// #2671 — the retry wait is a seam for tests: a preload installs the hook so a wait is recorded, not waited; production
// uses a real timer. pageGet (the page reads below) and boardGet (the tools' reads, #2764) use it; the runner's earlier
// reads stay plain get.
const sleep = typeof globalThis.__SCRUM_PATIENT_GET_SLEEP__ === 'function'
  ? globalThis.__SCRUM_PATIENT_GET_SLEEP__
  : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const get = async (p) => { const r = await fetch(`${BOARD}${p}`); if (!r.ok) throw new Error(`GET ${p} → ${r.status}`); return r.json(); };
// #2671 — page reads wait out 503s/no answer (2, 5 and 10s), once per run; logging names only the path, try and wait.
// They have their own state: the tools' boardGet instance below does not share their tries (#2764).
const pageGet = makePatientGet({ fetch: (p) => fetch(`${BOARD}${p}`), sleep, log: (line) => console.log(line) });
const post = async (body) => {
  // #2660 — a chat wake's reply goes to the seat's own chat, naming what it answers; never to the room. Its text is not logged.
  if (body.chat) {
    if (dry) { console.log(`[dry-run] would answer ${body.answers.length} chat line(s) as ${body.author}`); return { id: null }; }
    const r = await fetch(`${BOARD}/api/seats/${encodeURIComponent(body.author)}/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ by: body.author, body: body.body, answers: body.answers }) });
    if (!r.ok) throw new Error(`POST /api/seats/:seat/chat → ${r.status}`);
    return r.json();
  }
  if (dry) { console.log(`[dry-run] would post as ${body.author}:\n${body.body}`); return { id: null }; }
  const r = await fetch(`${BOARD}/api/conversations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`POST /api/conversations → ${r.status}`);
  return r.json();
};

// #1438 — record a cut of this seat's conversation on the board: the calls it dropped. The board reads what they carried.
// A refusal no retry can fix (a 4xx other than 429) is marked permanent, so it is not kept to try again.
const recordCut = async (seat, calls) => {
  if (dry) { console.log(`[dry-run] would record a cut of ${calls.length} turn(s) for ${seat}`); return { recorded: false }; }
  const r = await fetch(`${BOARD}/api/seats/${encodeURIComponent(seat)}/cuts`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ by: seat, calls }), signal: AbortSignal.timeout(10_000) });
  if (!r.ok) {
    const code = (await r.json().catch(() => null))?.code ?? null;
    throw Object.assign(new Error(`POST /api/seats/:seat/cuts → ${r.status}${code ? ` ${code}` : ''}`), { permanent: r.status >= 400 && r.status < 500 && r.status !== 429, noCutsKept: code === 'NO_CUTS_KEPT' });
  }
  return r.json();
};

// #1237 — one run at a time per seat: the launchd tick and a hand run must not
// both answer one mention. The lock sits beside the state file.
const lockPath = `${stateFile}.lock`;
const began = Date.now();   // before the lock is taken, so never later than the time written in it
const lock = dry ? { acquired: true } : acquireLock(lockPath);
const clock = runClock({ startedAt: began, runMs: Number(process.env.SCRUM_GUEST_RUN_MS) || undefined });   // #1228 — started with the lock; the setting can only shorten it
if (!lock.acquired) { console.log(`${agent.seatKey}: lock held by another run (pid ${lock.holder?.pid ?? '?'} since ${lock.holder?.at ?? '?'}) — doing nothing`); process.exit(0); }
if (lock.broke) console.error(`[#1237] ${agent.seatKey}: broke a STALE lock (pid ${lock.broke.pid}, held ${Math.round(lock.heldMs / 1000)}s) — a run died mid-wake; check the log above this line`);
if (!dry) { const done = () => releaseLock(lockPath, lock.id); process.on('exit', done); for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { done(); process.exit(1); }); }
// #1228 — the whole run has an end, not only its model calls: a board that is slow or silent does not keep it going until
// its lock is old (runClock says what is left). The next run finds what this one saved, as it does after a run that died.
if (!dry) setTimeout(() => { console.error(`[#1228] ${agent.seatKey}: this run did not finish in ${Math.round((Date.now() - began) / 1000)} s and ended itself; the next run goes on from what it saved`); process.exit(1); }, Math.max(0, clock.end())).unref();
let state = {};   // read once the lock is held (#1228): a copy from before it could be older than what the last run saved
try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first wake */ }
// #2811 — WHAT THE SEAT IS DOING, told to the board so the room can say why an answer is slow (core/seat-reporter.mjs). Made
// after the lock, so a later run always has the higher number. Nothing waits for it: a report has 3 s, and is never retried.
// It carries times and counts only. Without the seat's own key nothing is sent: the board takes these from that key alone.
const doing = dry || !SEAT_BEARER ? { check() {}, start() {}, modelWait() {}, end() {}, async flush() {} } : createSeatReporter({
  send: async (body) => {
    const r = await fetch(`${BOARD}/api/seats/${encodeURIComponent(agent.seatKey)}/now`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(3_000) });
    await r.arrayBuffer();
    return { status: r.status };
  },
  reread: () => rereadRoom(),
  log: (l) => console.error(`${l} (${agent.seatKey})`),
});
// #2853 — the one door to a backup that would take a private conversation outside: every model call of this run goes through
// callSaying below, and every send of it is asked about here, at that moment.
const agentPath = `/api/agents/${encodeURIComponent(agent.seatKey)}`;
const door = createBackupDoor({ agent, owed: state.outageOver === true, log: (l) => console.error(`[#2853] ${agent.seatKey}: ${l}`),
  read: async () => { const r = await fetch(`${BOARD}/api/agents?seat=${encodeURIComponent(agent.seatKey)}`, { signal: AbortSignal.timeout(5_000) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return (await r.json())[0] ?? null; },
  tell: async (body) => {
    if (dry) return;
    const r = await fetch(`${BOARD}${agentPath}/model-outage`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5_000) });
    await r.arrayBuffer(); if (!r.ok) throw new Error(`HTTP ${r.status}`);
  },
  // merged into the file as it stands: the notes at the end of a run write it too, past this run's own copy
  keepOwed: (v) => {
    if (dry) return;
    let saved = {}; try { saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first wake */ }
    const put = ({ outageOver: _prev, ...rest }) => (v ? { ...rest, outageOver: true } : rest);
    state = put(state); writeStateAtomic(stateFile, put(saved));
  } });
const isOwnModel = (m) => m.model === agent.model.model && m.baseUrl === agent.model.baseUrl;
/** A model call, inside what this run has left, with its wait for its turn said while it is open (#1228). A model without a
 *  gate is simply called. `forMessage: false` is a summary: only an answered message ends an outage (#2853). No run gets
 *  there today, as a summary follows an answered message; it is said here so that it stays so if that order ever changes. */
const callSaying = async (model, messages, opts = {}, { forMessage = true } = {}) => {
  const timeoutMs = clock.limit(opts.timeoutMs);   // with no time left it throws, and the model is not asked
  return sayingModelWait(modelQueueFor(model), { say: (since) => doing.modelWait(since) },
    async () => {
      const began = new Date().toISOString();
      try {
        const out = await callModel(model, messages, { ...opts, timeoutMs, beforeSend: () => door.beforeSend(model) });
        if (isOwnModel(model) && forMessage && !out.toolCalls.length) await door.ownAnswered();   // a step that asks for a tool is not the answer yet
        return out;
      } catch (e) {
        if (isOwnModel(model)) await (e?.usage ? (forMessage ? door.ownAnswered() : null) : backupDecision(e).use ? door.ownDown(began) : null);   // an answer that was cut is still an answer
        throw e;
      }
    });
};
/** Every early end of a run goes through here, so the last report can land (2 s at most). */
const leave = async () => { await doing.flush(); process.exit(0); };
const isoOf = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : undefined);
const newestOf = (times) => times.filter((x) => typeof x === 'string').sort().at(-1);
/** One look at the room, with whether the last answer in it failed (kept in the seat's state file until its next turn there). */
const look = (x = {}) => doing.check({ ...x, ...(state.roomFailedAt ? { failedAt: state.roomFailedAt } : {}) });
let roomRead = {};   // how far this run has read the room, and which messages to the seat still wait: { seenTo, waiting }
const getPage = async (p) => {
  const r = await fetch(`${BOARD}${p}`);
  if (!r.ok) throw new Error(`GET ${p} → ${r.status}`);
  const body = await r.json();
  const rows = Array.isArray(body) ? body : (body?.conversations ?? []);
  const total = r.headers.get('x-total-count');   // #1010's count, taken BEFORE the limit
  return { rows, total: total == null ? null : Number(total) };
};
// #2627 — the commit-order feed answers refusals with a code the scan acts on (resync), so it is read whole, not thrown.
const getFeed = async (p) => {
  const r = await fetch(`${BOARD}${p}`);
  let body = null; try { body = await r.json(); } catch { /* not json */ }
  return { status: r.status, body };
};
// #1631 — settling a mention: its own pending entry leaves (settlePending) and the answer cursor moves only FORWARD.
function settleMention(st, wakeId, createdAt) {
  const next = { ...st };
  if (!(typeof next.lastAnsweredAt === 'string' && typeof createdAt === 'string' && createdAt < next.lastAnsweredAt)) {
    next.lastAnsweredId = wakeId; next.lastAnsweredAt = createdAt ?? next.lastAnsweredAt ?? null;
  }
  return settlePending(next, wakeId, { at: createdAt ?? null });
}
// #1631 — THE OUTBOX IS DRAINED FIRST. A reply prepared by an earlier run (stored before its POST) is re-sent exactly as
// stored, with the same requestId (the board creates it or replays the existing post), BEFORE any new model turn. Only a
// confirmed publication settles the mention and clears the outbox, in one atomic write. A refused or ambiguous POST keeps
// it, and this run ends without starting another turn. A REQUEST_ID_CONFLICT means the stored payload and the board
// disagree: kept, reported loudly, never regenerated.
// The drain runs for EVERY run, a manual --once-id included: a new turn must never overwrite a prepared, unconfirmed
// publication (review 2026-10-07T21:32Z). A manual run that finds one drains it and ends; run it again afterwards.
if (state.outbox && !dry) {
  const ob = state.outbox;
  try {
    // The re-POST carries the STORED requestId: on a board whose post route is idempotent by requestId (the conversations
    // unit's graph path, which production runs) it creates the post or replays the one already published. A board that
    // ignores requestId (the document path) cannot give that guarantee: exactly-once publication is NOT claimed there.
    const r = await fetch(`${BOARD}/api/conversations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(ob.payload), signal: AbortSignal.timeout(60_000) });
    const b = await r.json().catch(() => null);
    if (r.status >= 200 && r.status < 300) {
      state = { ...settleMention(state, ob.wakeId, ob.wakeCreatedAt ?? null), outbox: null, outboxBlocked: null };
      writeStateAtomic(stateFile, state);
      console.log(`[#1631] ${agent.seatKey}: outbox drained, reply ${b?.id ?? '?'} for mention ${ob.wakeId} confirmed (${r.status}); no model call`);
      console.log(JSON.stringify({ posted: true, reason: 'outbox-drained', postId: b?.id ?? null, wake: ob.wakeId }));
    } else if (r.status >= 400 && r.status < 500 && r.status !== 429) {
      // PERMANENT refusal (REQUEST_ID_CONFLICT or another 4xx): FAIL CLOSED for this release (review 2026-10-07T21:32:20Z).
      // The outbox is kept, untouched and never regenerated, and an explicit BLOCKED record is written so the state file
      // says why the seat is not answering. Operator recovery: inspect `outbox` and `outboxBlocked`, fix the cause, and let
      // the next run re-POST the SAME payload and key. Never delete the entry: if it must be set aside, move it (payload, key
      // and failure metadata intact) into a disposition record with the reason and who decided — an audited disposition.
      // --once-id regenerates content and is NOT a recovery of this prepared publication.
      state = { ...state, outboxBlocked: { at: new Date().toISOString(), status: r.status, code: b?.code ?? null, wakeId: ob.wakeId, requestId: ob.requestId } };
      writeStateAtomic(stateFile, state);
      console.error(`[#1631] ${agent.seatKey}: OUTBOX BLOCKED — ${b?.code ?? 'http ' + r.status} on the re-POST for mention ${ob.wakeId} (requestId ${ob.requestId}); kept, not regenerated; the seat answers nothing until an operator resolves it (state: outbox + outboxBlocked)`);
    } else {
      console.error(`[#1631] ${agent.seatKey}: outbox POST not confirmed (${r.status}) for mention ${ob.wakeId} — kept for the next run; no new turn this run`);
    }
  } catch (e) {
    console.error(`[#1631] ${agent.seatKey}: outbox POST failed (${e.message}) for mention ${ob.wakeId} — kept for the next run; no new turn this run`);
  }
  look();   // #2811
  await leave();   // one publication per run; a new turn waits for the next run
}
// #2688 — ON HOLD: the model plan is used up. Until this step ends nothing is claimed, no mention is scanned and no model is
// called, so nothing sent to the seat is used up. The step is an hour at most; the next run after it makes one try.
// #2695 review — a seat with a usable backup does not sit out a hold: the backup answers (a hold open from before the backup
// was set is passed over the same way)
const backupUsable = Boolean(usableBackup(agent, state.backupEpisode));   // #2716 — the same rule the loop uses
// #2753 — a hold belongs to the provider that caused it. Switching provider (or changing/removing the backup) ends it on
// this decision: clear only the hold fields, keeping the failure episode's own fields. A legacy hold with no recorded
// provider is unchanged (planHoldApplies returns true for it).
if (state.failureEpisode?.holdUntil && !planHoldApplies(state.failureEpisode, agent, null)) {
  const { holdUntil: _h, resetAround: _r, holdOf: _o, holdKind: _k, holdProvider: _p, ...rest } = state.failureEpisode;
  state = { ...state, failureEpisode: rest };
  if (!dry) { try { writeStateAtomic(stateFile, state); } catch (e) { console.error(`[#2753] ${agent.seatKey}: could not record that the old hold ended: ${e.message}`); } }
  console.log(`[#2753] ${agent.seatKey}: the old model hold ended — its provider is no longer the one this seat uses`);
}
// review of 987c807a — only the OWN model's hold is passed over; one the backup caused (both used up) is kept. A hold with
// no mark is from before the mark existed, so it is the own model's
const holdPassedOver = backupUsable && state.failureEpisode?.holdOf !== 'backup';
if (planHoldActive(state.failureEpisode) && planHoldApplies(state.failureEpisode, agent) && !opt('--once-id') && !holdPassedOver) {
  const ep = state.failureEpisode;
  const why = ep.holdKind === 'down' ? 'the model isn\'t answering' : ep.holdKind === 'credit' ? 'the model account has no credit left' : `the model plan is used up${ep.resetAround ? `; it resets around ${ep.resetAround}` : ''}`;   // #2744
  console.log(`[#2688] ${agent.seatKey}: on hold until ${ep.holdUntil} (${why}) — nothing claimed, nothing called`);
  look({ hold: 'on-hold', until: isoOf(ep.resetAround) });   // #2811
  await leave();
}
// #1237 — scan by SINCE cursor, not the newest 60: a mention buried under a busy
// night was invisible for good. mentionScanPath is tested.
// #1274 — and the scan's OWN ceiling: the server clamps that limit to 200 and
// returns the NEWEST 200, silently. On a busy stretch the rows nearest the
// cursor — the unanswered ones — were the rows dropped. fetchMentionWindow
// pages backward with `before` until the window is whole; a quiet tick still
// costs exactly one request. (getPage itself is defined above, before the #1631 outbox drain that uses it.)
// #1608 — A SEAT THAT CANNOT BE WOKEN BY A MENTION DOES NOT SCAN FOR MENTIONS. In channel mode effectiveWakeOn drops
// `mention` (#1346): every post addressed to the seat arrives as a DELIVERY, a durable per-post record whose outcome
// (published / declined / failed, claimable again) is the obligation ledger. The scan's rows were read and discarded:
// measured 2026-10-06, one channel-mode seat's cursor (advanced only by mention wakes it can never take) had frozen at
// 09-13 and it read 25 pages × 200 posts every minute, 5,996 incomplete scans in its log. `--once-id` still scans.
const scansMentions = effectiveWakeOn(agent).includes('mention') || Boolean(opt('--once-id'));
// #1631 — the time every scan decision is made at. SCRUM_GUEST_NOW (an ISO instant) is the test seam for the clock: it
// moves the runner's own time decisions (window, rewind, sweep due, sweep window), never the board's stamps.
const NOW = (() => { const v = process.env.SCRUM_GUEST_NOW; if (v && Number.isFinite(Date.parse(v))) return new Date(Date.parse(v)).toISOString(); return new Date().toISOString(); })();
// #2627 — AN ORDINARY WAKE READS BY COMMIT ORDER. With a cursor, the scan is the posts committed after it (3–68 ms on the
// live store, against about 3.5 s for each time window, two a wake). Without one — a first wake, or one the board refused
// (another store, the unit off) — the wake reads the TIP first and then the time window once, as before, so a post
// committed between the two is in the window and after the cursor both (deduped by id); the cursor is kept only if that
// window was complete. `--once-id` scans by time, unchanged.
let scanMode = 'time';
let commitNext = null;
let commitRedacted = [];
let recentSeed = null;
let window_ = { messages: [], complete: true, pages: 0, truncated: null };
if (scansMentions && !opt('--once-id') && typeof state.scanCursor === 'string') {
  const cw = await fetchCommitWindow(getFeed, state.scanCursor);
  if (cw.status === 'ok') {
    window_ = cw; scanMode = 'commit'; commitNext = cw.next; commitRedacted = cw.redacted;
    console.log(`[#2627] ${agent.seatKey}: scanned by commit order: ${cw.messages.length} new post(s) in ${cw.pages} read(s)${cw.more ? ' — more committed than one wake reads; the rest is the next wake\'s, from this cursor' : ''}`);
  } else console.error(`[#2627] ${agent.seatKey}: the scan cursor was refused (${cw.code}) — starting again from the tip`);
}
if (scansMentions && scanMode === 'time') {
  if (!opt('--once-id')) {
    const tip = await getFeed(COMMIT_TIP_PATH);
    if (tip.status === 200 && typeof tip.body?.nextAfterCommit === 'string') commitNext = tip.body.nextAfterCommit;
    else console.log(`[#2627] ${agent.seatKey}: no commit cursor (${tip.body?.code ?? `http ${tip.status}`}) — scanning by time`);
  }
  window_ = await fetchMentionWindow(getPage, state, NOW);
  // The pair cap's hour, read once here to seed what later wakes carry (mergeRecent): the window itself when it already
  // reaches back an hour, else the hour read as before.
  if (commitNext && window_.complete) {
    const hourAgo = new Date(Date.parse(NOW) - 3600_000).toISOString();
    if (scanWindowSince(state, NOW) <= hourAgo) recentSeed = window_.messages;
    else {
      try { const h = await fetchMentionWindow(getPage, { lastAnsweredAt: hourAgo }, NOW); recentSeed = h.complete ? h.messages : null; }
      catch (e) { console.error(`[#2627] ${agent.seatKey}: could not seed the pair cap's hour (${e.message}) — no cursor kept this wake`); }
    }
    if (!recentSeed) commitNext = null;
  }
}
if (!scansMentions) console.log(`[#1608] ${agent.seatKey}: no mention scan (wakeOn has no mention in ${agent.deliveryMode ?? 'wake'} mode; deliveries carry the obligations)`);
const messages = window_.messages;
if (!window_.complete) {
  // ⛔ Reported, never absorbed: the seat cannot see this and nobody else is looking.
  console.error(`[#1274] ${agent.seatKey}: SCAN INCOMPLETE — read ${window_.truncated.seen} of ${window_.truncated.total} posts since ${window_.truncated.since} in ${window_.truncated.pages} pages. Mentions older than the oldest row read were NOT scanned.`);
  // …and kept, because a line in a launchd log is not somewhere the seat can
  // look. The state file is the one artifact the seat carries between wakes.
  state.lastScanIncomplete = { at: new Date().toISOString(), ...window_.truncated };
  // Written NOW, not at the end: the run that finds nothing to wake for exits
  // before the state write, and that is exactly the run whose silence needs
  // explaining.
  if (!dry) { try { writeStateAtomic(stateFile, state); } catch (e) { console.error(`[#1274] could not record the incomplete scan: ${e.message}`); } }   // #1631 — whole-file replace: it holds owed mentions
} else if (state.lastScanIncomplete) {
  state.lastScanIncomplete = null;
}
// #1631 — capture every unsettled mention the scan found into `pending`, and move `scannedThrough` to the newest post
// read, in ONE atomic state write BEFORE anything else this wake does: the next wake then reads only what is new, and a
// mention this wake fails to answer (a refused reply post, a killed run) is still owed from `pending`.
if (scansMentions && window_.complete && !opt('--once-id')) {
  const before = { n: (state.pending || []).length, through: state.scannedThrough ?? null, cursor: state.scanCursor ?? null, recent: JSON.stringify(state.recent ?? null) };
  state = advanceScan(state, window_, agent.seatKey, { now: NOW });
  // #2627 — the cursor and the carried hour land in the SAME write as the captures: the cursor never moves past a mention
  // that was not captured (over capacity, advanceScan moves nothing, and neither does the cursor).
  if (commitNext) {
    state.recent = mergeRecent(scanMode === 'commit' ? state.recent : recentSeed, window_.messages, { seatKey: agent.seatKey, now: NOW, redacted: commitRedacted });
    if (!state.pendingOverflow) state.scanCursor = commitNext;
  } else { delete state.scanCursor; delete state.recent; }
  if (state.pendingOverflow) console.error(`[#1631] ${agent.seatKey}: PENDING FULL — ${state.pendingOverflow.owed} owed mentions over the ${state.pendingOverflow.max} cap; the scan cursor is NOT moved (no mention is dropped; the window stays wide until some are settled)`);
  if (!dry && ((state.pending || []).length !== before.n || (state.scannedThrough ?? null) !== before.through
    || (state.scanCursor ?? null) !== before.cursor || JSON.stringify(state.recent ?? null) !== before.recent)) writeStateAtomic(stateFile, state);
}
// #1631 — THE RECOVERY SWEEP (contract item 2): at most hourly, or now with --sweep-now. Its progress moves only on a
// complete sweep whose captures were written; anything else leaves the interval to grow for the next one.
if (scansMentions && !opt('--once-id') && sweepDue(state, NOW, { force: args.includes('--sweep-now') })) {
  const sweepStart = NOW;
  // BEFORE attempting: pin the first sweep's lower bound (a failed first sweep cannot let it slide) and record the attempt
  // (a failed sweep is retried no sooner than SWEEP_RETRY_MS), in one atomic write.
  state = withSweepAttempt(state, NOW);
  if (!dry) writeStateAtomic(stateFile, state);
  const sweepFrom = sweepSince(state, NOW);
  let swept = null;
  try { swept = await fetchMentionWindow(getPage, { lastAnsweredAt: sweepFrom }, NOW, { maxPages: 100 }); }
  catch (e) { console.error(`[#1631] ${agent.seatKey}: recovery sweep failed (${e.message}) — progress NOT moved; the next sweep covers this interval too`); }
  if (swept && !swept.complete) console.error(`[#1631] ${agent.seatKey}: recovery sweep INCOMPLETE (${swept.truncated?.seen ?? '?'} of ${swept.truncated?.total ?? '?'} posts) — progress NOT moved`);
  if (swept && swept.complete) {
    const n0 = (state.pending || []).length;
    const next = captureSweep(state, swept, agent.seatKey, { sweepStart });
    if (next.pendingOverflow) console.error(`[#1631] ${agent.seatKey}: recovery sweep found more owed mentions than pending can hold — progress NOT moved`);
    else {
      state = next;
      if (!dry) writeStateAtomic(stateFile, state);
      console.log(`[#1631] ${agent.seatKey}: recovery sweep complete (${swept.pages} page(s), ${swept.messages.length} posts since ${sweepFrom}, ${state.pending.length - n0} newly captured)`);
    }
  }
}
// #1226 — wake sources are the agent's data. Cards are fetched only when a
// kind needs them; a mention-only agent costs what slice 1 cost.
let cards = [];
if ((agent.wakeOn || []).includes('assignment')) {
  try { const c = await get('/api/cards?limit=500&fields=id,shortId,title,assignees,claimedBy,updatedAt,createdAt'); cards = Array.isArray(c) ? c : (c?.cards ?? []); }
  catch (e) { console.error(`[#1226] cards unreadable — no assignment wakes this run: ${e.message}`); }
}
// The board's REST blocks for tens of seconds during a graph sync under load
// (measured 20–66 s on 2026-09-05). A budget read that gives up at the first
// stall halts the loop for a reason that has nothing to do with the budget, so:
// a bounded wait, and one retry, before "unreadable" is allowed to mean halt.
const spentToday = async (seat) => {
  const since = new Date(); since.setUTCHours(0, 0, 0, 0);
  // #2770 — ask for the compact totals (count and spend only). A board that predates `totals` ignores the param and still
  // answers its full list, whose spent/count are all this budget check reads; an unreadable answer still stops the guest.
  const url = `${BOARD}/api/model-calls?agent=${encodeURIComponent(seat)}&since=${since.toISOString()}&totals=1`;
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(90_000) });
      if (!r.ok) throw new Error(`GET /api/model-calls → ${r.status}`);
      return r.json();
    } catch (e) { last = e; if (attempt === 0) await new Promise((res) => setTimeout(res, 5_000)); }
  }
  throw last;
};

// #1411 — the seats with a runner, so a resident's reply naming only residents
// is reply-to-reply and does not wake this one. Read from the board's agent
// records (every seat a runner serves is one); unreadable ⇒ the rule is off and
// the run says so, rather than a silent stricter or looser scan.
let residents = null;
try {
  const ar = await fetch(`${BOARD}/api/agents`);
  if (ar.ok) residents = new Set((await ar.json()).filter((a) => a && a.seatKey && a.state !== 'retired').map((a) => String(a.seatKey).toLowerCase()));
  else console.error(`[#1411] ${agent.seatKey}: could not read /api/agents (${ar.status}) — resident-echo rule OFF this run`);
} catch (e) { console.error(`[#1411] ${agent.seatKey}: could not read /api/agents (${e.message}) — resident-echo rule OFF this run`); }
// #1411 slice 2 — the PAIR CAP: reply-wakes a pair of residents may spend on
// each other per hour, a Settings-page number (channel config
// `residents.replyWakesPerPairPerHour`, default 3; 0 = residents never wake
// residents). Read live so an owner's edit applies at the next tick.
let perHour = DEFAULT_PAIR_CAP_PER_HOUR;
try { const cfg = await get('/api/config'); if (Number.isFinite(Number(cfg?.residents?.replyWakesPerPairPerHour))) perHour = Number(cfg.residents.replyWakesPerPairPerHour); }
catch (e) { console.error(`[#1411] ${agent.seatKey}: could not read /api/config (${e.message}) — pair cap at the default ${perHour}`); }
// The spend is counted over the LAST HOUR of the commons, not the scan window
// (which starts at this seat's last answer and so forgets the pair's earlier
// posts). Same pager, a fixed one-hour cursor.
let history = messages;
if (residents && scansMentions) {   // #1608 — the pair cap only governs mention wakes
  // #2627 — with a commit cursor the hour is carried in state (mergeRecent, written with the cursor), not read again.
  if (typeof state.scanCursor === 'string' && Array.isArray(state.recent) && !opt('--once-id')) history = state.recent;
  else {
    try { history = (await fetchMentionWindow(getPage, { lastAnsweredAt: new Date(Date.now() - 3600_000).toISOString() })).messages; }
    catch (e) { console.error(`[#1411] ${agent.seatKey}: could not read the last hour for the pair cap (${e.message}) — counting over the scan window`); }
  }
}
let wakes = findWakes({ agent, messages, cards, state, residents, perHour, history, pending: scansMentions && !opt('--once-id') ? (state.pending || []) : [] });   // #1631 — window ∪ pending
// A capped mention is SAID ONCE, not silently dropped: one line from this seat
// per hour, naming nobody (so it wakes nobody), so a reader of the commons can
// see why a resident went quiet on another. The cap re-arms when the hour
// slides or when a human or terminal seat names her.
if (residents && !opt('--once-id')) {
  const held = pairCapSuppressed(messages, agent.seatKey, { residents, perHour, sinceId: state.lastAnsweredId ?? null, history });
  if (held.length) {
    const hourAgo = new Date(Date.now() - 3600_000).toISOString();
    const saidAlready = history.some((m) => String(m.author || '').toLowerCase() === agent.seatKey.toLowerCase() && /reply cap reached/.test(m.body || '') && m.createdAt > hourAgo);
    const others = [...new Set(held.map((m) => m.author))].join(', ');
    if (saidAlready) console.log(`[#1411] ${agent.seatKey}: ${held.length} mention(s) from ${others} held by the pair cap (${perHour}/h); already said this hour`);
    else if (dry) console.log(`[dry-run] would post the pair-cap line (${others})`);
    else {
      try {
        await fetch(`${BOARD}/api/conversations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ author: agent.seatKey, body: `⏸ ${agent.name || agent.seatKey}: reply cap reached with ${others} (${perHour} reply-wakes per pair per hour) — quiet on that thread until the hour passes or a human or terminal seat names me.` }) });
        console.log(`[#1411] ${agent.seatKey}: pair cap (${perHour}/h) held ${held.length} mention(s) from ${others}; said so once`);
      } catch (e) { console.error(`[#1411] ${agent.seatKey}: pair-cap line failed to post: ${e.message}`); }
    }
  }
}
if (opt('--once-id')) wakes = messages.filter((m) => m.id === opt('--once-id')).map((m) => ({ kind: 'mention', ...m }));
// #2811 — a run that scans for mentions knows what waits now; one that reads deliveries knows it further down
if (scansMentions && window_.complete && !opt('--once-id')) {
  roomRead = { seenTo: newestOf([state.scannedThrough, ...messages.map((m) => m.createdAt)]) ?? NOW, waiting: wakes.filter((w) => w.kind === 'mention').map((w) => w.createdAt) };
}

// #2696 — STOPPED ON ITS BUDGET: one check, before anything is claimed or any chat line is read, for every kind of wake.
// What the seat has already said lives in this state file (`budgetStop`), so the room hears one line when it stops and one
// when it starts again, never one a run. Everything sent to the seat stays open: nothing is claimed, no cursor moves.
// On the run that starts again, the seat's next page is told it was stopped (`budgetNotice`, cleared once a turn has it).
// #2696 review — read only when it matters: a wake is waiting (a mention here; a chat line or a delivery where those are
// read), or the seat is already stopped and may start again. An idle run reads nothing (a day's calls were 10.9 MB).
let budgetGated = false;
async function budgetGate() {
  if (budgetGated || agent.budgetPerDay == null || opt('--once-id')) return;
  budgetGated = true;
  const nowIso = new Date().toISOString();
  const check = await budgetCheck({ agent, spentToday });
  const step = budgetStopStep({ prior: state.budgetStop ?? null, check, nowIso });
  let next = step.next;
  if (step.line) {
    let said = dry;
    if (!dry) { try { await post({ author: agent.seatKey, body: step.line }); said = true; } catch (e) { console.error(`[#2696] ${agent.seatKey}: the room line was not posted (${e.message}); the next run tries again`); } }
    if (!said && next) next = { ...next, said: false };   // a stop line that did not go up is tried again; a start line is not
  }
  let notice = step.notice;
  if (notice && channelMode0()) {
    // #2696 done-when 5 — the count is the delivery records', the same ones the page's asks come from, and says what it counts
    try {
      const open = (await get(`/api/deliveries?to=${encodeURIComponent(agent.seatKey)}&open=1`)).deliveries ?? [];
      notice = { ...notice, waited: open.filter((d) => typeof d?.offeredAt === 'string' && d.offeredAt <= notice.to).length };   // every one still open: it waited
    } catch (e) { console.error(`[#2696] ${agent.seatKey}: the waiting messages could not be counted (${e.message}); the notice says no number`); }
  }
  const { budgetStop: _b, ...rest } = state;
  state = { ...rest, ...(next ? { budgetStop: next } : {}), ...(notice ? { budgetNotice: notice } : {}) };
  if (!dry && (next || step.line || notice || _b)) writeStateAtomic(stateFile, state);
  if (next) {
    console.log(`[#2696] ${agent.seatKey}: stopped since ${next.since} (${check.reason}${check.spent != null ? `, spent ${check.spent} of ${check.budget}` : ''}) — nothing claimed, nothing called`);
    look({ ...roomRead, hold: 'stopped', until: check.reason === 'budget-breached' ? nextMidnightUtc(nowIso) : undefined });   // #2811
    await leave();
  }
}
if (state.budgetStop || wakes.length) await budgetGate();
if (scansMentions) look(roomRead);   // #2811 — before any chat line is looked at, so it is the same whatever is found there
function channelMode0() { return agent.deliveryMode === 'channel'; }

// #2660 — A LINE IN THE SEAT'S OWN CHAT COMES FIRST: someone wrote to it from its page, and it is woken with no @mention.
// Every line still waiting is handed in ONE wake, and one answer settles them all. A mention found above stays owed (it is
// not settled by this run), so the room is answered on the next tick. A line that keeps failing is closed after three tries
// by the board, so it cannot hold the room off for good. A spent budget leaves the lines waiting and says nothing anywhere.
async function chatWake() {
  const seat = encodeURIComponent(agent.seatKey);
  const read = async (q) => { const r = await fetch(`${BOARD}/api/seats/${seat}/chat${q}`); if (r.status === 404 || r.status === 400) return null; if (!r.ok) throw new Error(`GET /api/seats/:seat/chat → ${r.status}`); return r.json(); };
  const open = await read('?unanswered=1&limit=20');
  const lines = Array.isArray(open?.messages) ? open.messages : [];
  if (!lines.length) return null;
  await budgetGate();   // #2696 — a line is waiting: a stopped seat says so once and stops here
  const budget = await budgetCheck({ agent, spentToday });
  if (!budget.allowed) { console.log(`[#2660] ${agent.seatKey}: ${lines.length} chat line(s) waiting, left for later — ${budget.reason}`); return null; }
  // "sent before your last reply arrived": a line older than the seat's newest reply was written while it was answering
  const recent = await read('?limit=50').catch(() => null);
  const lastReplyAt = (recent?.messages ?? []).filter((m) => m.author === agent.seatKey).map((m) => m.at).sort().at(-1) ?? null;
  const posts = lines.map((m) => ({ id: m.id, author: m.author, body: m.redacted ? '(this message was taken out)' : m.body, createdAt: m.at, ...(lastReplyAt && m.at < lastReplyAt ? { sentBeforeReply: true } : {}) }));
  const newest = posts.at(-1);
  return { kind: 'chat', id: `chat:${newest.id}`, createdAt: newest.createdAt, author: null, body: '', posts, messageIds: posts.map((m) => m.id) };
}
// #2660 review — after a chat wake that used no try (a model that could not be reached, or said it would clear), the
// room goes first on the next run: whatever the error, a line that is never charged cannot hold the room off for good.
if (!opt('--once-id') && state.chatYield) {
  console.log(`[#2660] ${agent.seatKey}: the last chat wake used no try; the room goes first this run`);
  const { chatYield: _y, ...rest } = state; state = rest;
  if (!dry) writeStateAtomic(stateFile, state);
} else if (!opt('--once-id')) {
  try { const w = await chatWake(); if (w) wakes = [w]; }
  catch (e) { console.error(`[#2660] ${agent.seatKey}: the chat could not be read (${e.message}); the room's wakes go ahead`); }
}

// #1346 slice 3 — CHANNEL MODE: the room reaches this seat as delivery records
// (offered by the fanout, one per post). Drain "offered to me, not yet
// claimed" into ONE digest turn. Assignment wakes (above) come first — an
// obligation before the room — so a busy room cannot starve an assigned card.
// #1617 — every delivery step of one loop in ONE request: the batch route applies them in order under one lock with one
// document write (one per step was 3N full-document writes per digest turn). The answer is per entry, in order, each the
// single route's own status and body. A server without the route (404/405) gets the per-id requests, as before.
/** #2811 — a channel seat's look at the room: nothing open means nothing waits. A post of the last seconds may not have its
 *  delivery yet, so it counts as read only up to five seconds ago. */
async function openDeliveries() {
  const upTo = new Date(Date.now() - 5_000).toISOString();
  const list = (await get(`/api/deliveries?to=${encodeURIComponent(agent.seatKey)}&open=1`)).deliveries ?? [];
  if (!list.length) roomRead = { seenTo: upTo, waiting: [] };
  return list;
}
/** #2811 — the look a turn takes once a minute, as an idle run would. It reads; it takes nothing and moves no cursor. */
let rereadFrom = null;
async function rereadRoom() {
  if (channelMode0()) await openDeliveries();
  else if (scansMentions && (rereadFrom ??= commitNext)) {
    const w = await fetchCommitWindow(getFeed, rereadFrom);
    if (w.status === 'ok' && roomRead.seenTo) {
      rereadFrom = w.next;
      const found = findMentions(w.messages, agent.seatKey, { residents, perHour, history });
      roomRead = { seenTo: newestOf([roomRead.seenTo, ...w.messages.map((m) => m.createdAt)]), waiting: [...roomRead.waiting, ...found.map((m) => m.createdAt)] };
    }
  }
  return roomRead;
}
async function deliverySteps(entries) {
  if (!entries.length) return [];
  // #1582 — every step carries its own requestId: a board with deliveries in the graph requires one (and a resend of the
  // same step must reuse it, which this loop never does: one request per step); a board without the unit ignores it.
  const full = entries.map((e) => ({ source: 'guest-runner', by: agent.seatKey, requestId: crypto.randomUUID(), ...e }));
  if (dry) { for (const e of full) console.log(`[dry-run] would mark delivery ${e.id} ${e.state}`); return full.map((e) => ({ id: e.id, status: 201, body: null })); }
  try {
    const r = await fetch(`${BOARD}/api/deliveries/events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(full) });
    if (r.status !== 404 && r.status !== 405) {
      const b = await r.json().catch(() => null);
      if (r.ok && b && Array.isArray(b.results)) return b.results;
      return full.map((e) => ({ id: e.id, status: r.status, body: b }));
    }
  } catch (e) { return full.map((x) => ({ id: x.id, status: 0, body: { error: e.message } })); }
  const out = [];
  for (const { id, ...body } of full) {
    try {
      const r = await fetch(`${BOARD}/api/deliveries/${encodeURIComponent(id)}/events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      out.push({ id, status: r.status, body: await r.json().catch(() => null) });
    } catch (e) { out.push({ id, status: 0, body: { error: e.message } }); }
  }
  return out;
}
// #2288 — the board's recent context is read BEFORE anything is claimed, and when it can't be read the wake HOLDS for
// the next tick (up to CONTEXT_HOLD_MAX in a row) instead of answering blind. A held mention is not settled, so it is still
// owed; a held channel wake never claimed, so no delivery attempt is spent. Past the bound it answers, and the reply says so.
const getRaw = async (p) => { const r = await fetch(`${BOARD}${p}`); let body = null; try { body = await r.json(); } catch { /* none */ } return { status: r.status, body }; };
async function readContext(since) {
  try { return { rows: await fetchBoundedChanges(getRaw, since), error: null }; }
  catch (e) { return { rows: [], error: e }; }
}
async function holdOrGo(ctx) {
  if (!usesBoardContext(agent)) return;
  const prior = state.contextHolds ?? 0;
  const d = contextHoldDecision({ unreadable: !!ctx.error, holds: prior });
  if (d.hold) {
    if (!dry) writeStateAtomic(stateFile, { ...state, contextHolds: d.holds });
    console.error(`[#2288] ${agent.seatKey}: board context unreadable (${ctx.error.message}) — holding this wake for the next tick (${d.holds} in a row); nothing claimed, nothing answered`);
    await leave();
  }
  if (ctx.error) console.error(`[#2288] ${agent.seatKey}: board context unreadable ${prior} ticks in a row — answering now, and the reply says so`);
  if (prior !== d.holds) { state = { ...state, contextHolds: d.holds }; if (!dry) writeStateAtomic(stateFile, state); }
}
let earlyContext = null;
let contextReadAt = null;   // #2653
const channelMode = agent.deliveryMode === 'channel' && !opt('--once-id');
let claimed = [];
let settledIds = new Set(); let summarized = null; const prefetched = new Map();   // #2688
let waitingDeliveries = [];   // #2676 — asks #2688 left open: one the page lists is settled `listed` after a finished turn
// #2475 — FIRST, any outcome a previous wake could not record: the seat answered, the board did not take the write. It is
// written now, with its own requestId, so the seat is never woken again for a post it has answered.
async function writeKept(label) {
  const k = state.keptOutcomes ?? [];
  if (dry || !k.length) return;
  const results = await deliverySteps(k.map((x) => x.entry));
  const w = afterWrite(state, results);
  state = w.state;
  try { writeStateAtomic(stateFile, state); } catch (e) { console.error(`[#2475] ${agent.seatKey}: could not save the kept outcomes: ${e.message}`); }
  for (const x of w.written) console.log(`[#2475] ${agent.seatKey}: delivery ${x.id}: the outcome ${label} is recorded now (${x.status})`);
  for (const x of w.refused) console.error(`[#2475] ${agent.seatKey}: delivery ${x.id}: the board refused the kept outcome (${x.status}); not sent again`);
  for (const x of w.expired) console.error(`[#2475] ${agent.seatKey}: delivery ${x.id}: kept outcome older than a day, dropped (${x.status ?? 'not sent'})`);
  for (const x of w.kept) console.error(`[#2475] ${agent.seatKey}: delivery ${x.entry.id}: outcome ${x.entry.state} still NOT recorded (${results.find((r) => r.id === x.entry.id)?.status ?? '?'}); kept for the next wake`);
}
await writeKept('a previous wake kept');
if (channelMode && wakes.length) {   // #2811 — a wake that came before the room (a chat line, a card): the room is still looked at
  try { await openDeliveries(); } catch { /* said as a check with no reading */ }
  look(roomRead);
}
if (channelMode && !wakes.length) {
  let openList = [];
  try {
    // THE STALE SWEEP (slice 3 review): a runner that claimed, started its
    // turn and died leaves a record no producer can move. Older than the
    // window ⇒ failed (reason: stale), which makes it claimable again below
    // at attempt +1. Inside the window it is somebody's turn — untouched.
    const staleMs = deliveryStaleMs();
    // #2380 (2) — the sweep asks only for deliveries IN A TURN (`inTurn=1`), the only ones it can mark stale. It used to read
    // the default list, which keeps every closed failure forever: 656 deliveries / 7.19 s for one seat on 2026-12-16, all
    // closed, and one sweep read 503'd. The history below is why it also runs at most once per interval.
    // #2380 — the sweep reads the seat's whole 24 h list, which for a seat with a long history cost the executor 8.2 s
    // (measured 2026-12-15), on top of the `open` read, against REST's 10 s limit, on EVERY tick. It only finds work when a
    // runner died mid-turn, so it runs at most once per SWEEP interval. The interval defaults to the stale window itself
    // (10 min): a turn cannot be stale before that, so sweeping more often finds nothing new. It is time, not a run count,
    // so it means the same whatever the tick cadence. Nominal worst case, with a wake every minute and reads that succeed: a
    // stuck delivery is reclaimed after the stale window plus one interval (20 min by default) instead of the stale window
    // plus one tick (~11 min). A failed sweep read, a stopped wake or load extends it. SCRUM_DELIVERY_SWEEP_MS overrides.
    // The sweep has its OWN try: a refused sweep read must not cost the open drain below (it did, before #2380). The attempt
    // is recorded whether or not the read worked, so a seat whose list keeps failing pays for it once per interval, not
    // once per tick; a stuck delivery cannot be swept while the read fails anyway.
    // #2475 — the previous wake left an in-flight mark, so it ended without an outcome for what it claimed. Each one still
    // in a turn is handed out again now (first time) or given up with one line in the room (second time), on THIS wake,
    // not after the stale window. A list that cannot be read keeps the mark for the next wake; the sweep stays the backstop.
    if (!dry && state.inFlight?.ids?.length) {
      try {
        const inTurn = (await get(`/api/deliveries?to=${encodeURIComponent(agent.seatKey)}&inTurn=1`)).deliveries ?? [];
        const { again, giveUp } = recoverInFlight(state, inTurn);
        const steps = [...again.map((d) => ({ id: d.id, state: 'failed', reason: ENDED_REASON, note: 'the wake that held it ended without an outcome; handed out again' })),
          ...giveUp.map((d) => ({ id: d.id, state: 'failed', reason: NOT_RECOVERED_REASON, note: 'the wake that held it ended without an outcome, twice' }))];
        const res = await deliverySteps(steps);
        for (const [i, d] of [...again, ...giveUp].entries()) console.log(`[#2475] ${agent.seatKey}: delivery ${d.id} was left in a turn by a wake that ended without an outcome — ${i < again.length ? 'handed out again' : 'given up'} (${res[i]?.status})`);
        // one line for the whole wake, naming every post it gave up (only the ones the board marked)
        const givenUp = giveUp.filter((_, i) => res[again.length + i]?.status >= 200 && res[again.length + i]?.status < 300).map((d) => d.conversation);
        if (givenUp.length) {
          try { await post({ author: agent.seatKey, body: notRecoveredLine(agent.name || agent.seatKey, givenUp) }); }
          catch (e) { console.error(`[#2475] ${agent.seatKey}: the line about post(s) ${givenUp.join(', ')} was not posted: ${e.message}`); }
        }
        const { inFlight: _gone, ...rest } = state; state = rest;
        writeStateAtomic(stateFile, state);
      } catch (e) { console.error(`[#2475] ${agent.seatKey}: the in-turn list could not be read (${e.message}); the previous wake's deliveries are looked at next wake`); }
    }
    const sweepMs = Number(process.env.SCRUM_DELIVERY_SWEEP_MS) > 0 ? Number(process.env.SCRUM_DELIVERY_SWEEP_MS) : staleMs;
    const lastSweep = Date.parse(state.staleSweepAt ?? '') || 0;
    if (Date.now() - lastSweep >= sweepMs) {
      try {
        const mine = (await get(`/api/deliveries?to=${encodeURIComponent(agent.seatKey)}&inTurn=1`)).deliveries ?? [];
        const answered = keptIds(state);   // #2475 — answered, its outcome not yet recorded: never handed out again
        const stale = mine.filter((x) => isStaleDelivery(x, { staleMs }) && !answered.has(x.id));
        const staleResults = await deliverySteps(stale.map((d) => ({ id: d.id, state: 'failed', reason: 'stale', note: `no outcome ${Math.round(staleMs / 1000)}s after ${d.state}` })));
        for (const [i, d] of stale.entries()) console.log(`[#1346] ${agent.seatKey}: delivery ${d.id} was ${d.state} past the stale window — marked failed (${staleResults[i]?.status}); reclaimable`);
      } catch (e) { console.error(`[#2380] ${agent.seatKey}: the stale sweep could not read the delivery list (${e.message}); next sweep in ${Math.round(sweepMs / 1000)}s, the open drain goes ahead`); }
      state = { ...state, staleSweepAt: new Date().toISOString() };
      if (!dry) writeStateAtomic(stateFile, state);
    }
    openList = await openDeliveries();
  }
  catch (e) { console.error(`[#1346] ${agent.seatKey}: deliveries unreadable — nothing drained this run: ${e.message}`); }
  look(roomRead);   // #2811
  if (openList.length) {
    // The budget is read BEFORE any claim. A breached budget must leave the
    // deliveries open and unclaimed — a claim-then-halt every tick would burn
    // an attempt a minute and turn the record into noise.
    await budgetGate();   // #2696 — deliveries are waiting: a stopped seat says so once and stops here
    const budget = await budgetCheck({ agent, spentToday });
    if (!budget.allowed) {
      console.log(`[#1346] ${agent.seatKey}: ${openList.length} deliver${openList.length === 1 ? 'y' : 'ies'} open, left unclaimed — ${budget.reason}${budget.spent != null ? ` (spent ${budget.spent} of ${budget.budget})` : ''}`);
      look({ hold: 'stopped', until: budget.reason === 'budget-breached' ? nextMidnightUtc(new Date().toISOString()) : undefined });   // #2811
      await leave();
    }
    contextReadAt = new Date().toISOString();   // #2653 — when this wake read the board: the next wake's news starts here
    earlyContext = await readContext(newsSince({ on: chatSettings(agent).on, state, wakeCreatedAt: null }));   // #2288 — before the claim; #2653 — a channel seat's news starts at its last read too
    await holdOrGo(earlyContext);
    // #2688 — over the batch, the asks go first and the rest is settled with a count (core/channel-backlog.mjs). The posts
    // are read BEFORE the claim, so an ask beyond the batch is never claimed: it stays open for the next turn.
    const batch = channelBatchSize();
    if (state.failureEpisode?.holdUntil && openList.length > 1 && !holdPassedOver) {   // #2695 review — a usable backup takes the backlog
      // #2688 review — the hourly try while a hold stands claims ONE delivery, the newest, and reads and settles nothing: a
      // claim, a start and a failure written to every open message each hour is ~15,000 commits over a 40-hour hold. Once a
      // call works the episode is cleared, and the next run takes the backlog (asks first).
      const newestOpen = [...openList].sort((a, b) => String(a.offeredAt ?? '').localeCompare(String(b.offeredAt ?? ''))).at(-1);
      console.log(`[#2688] ${agent.seatKey}: a hold stands — this try takes 1 of ${openList.length} open deliveries; the rest wait`);
      openList = [newestOpen];
    } else if (openList.length > batch) {
      // who counts as asking: the seat's own names, and every person (core/channel-backlog.mjs isAskOf)
      let who = {};
      try {
        const roster = await get('/api/roster');
        const seats = roster?.seats ?? roster ?? {};
        const me = seats[agent.seatKey] ?? {};
        who = { names: [agent.name, me.name, ...(Array.isArray(me.aliases) ? me.aliases : [])], humans: new Set(Object.entries(seats).filter(([, v]) => v?.kind === 'human').map(([k]) => k.toLowerCase())) };
      } catch (e) { who = { unknown: true }; console.error(`[#2688] ${agent.seatKey}: the roster could not be read (${e.message}); nothing is settled this run, only the batch is shown`); }
      const items = [];
      for (const d of openList) {
        let post = null;
        try { post = await get(`/api/conversations/${encodeURIComponent(d.conversation)}`); } catch { /* read again below, delivered as unreadable */ }
        items.push(post ? { delivery: d, post } : { delivery: d, post: { id: d.conversation, createdAt: d.offeredAt }, unread: true });
        if (post) prefetched.set(d.conversation, post);
      }
      const plan = planBacklog(items, agent.seatKey, batch, who);
      settledIds = new Set(plan.settled.map((x) => x.delivery.id));
      summarized = plan.settled.length ? { count: plan.settled.length, from: plan.settled[0].post.createdAt ?? null, to: plan.settled.at(-1).post.createdAt ?? null } : null;
      console.log(`[#2688] ${agent.seatKey}: ${openList.length} open, over the batch of ${batch}: ${plan.shown.length} shown, ${plan.waiting.length} asks left open, ${plan.settled.length} settled with a count`);
      waitingDeliveries = plan.waiting.map((x) => x.delivery);
      openList = [...plan.shown, ...plan.settled].map((x) => x.delivery);
    }
    const claims = await deliverySteps(openList.map((d) => ({ id: d.id, state: 'runner-claimed' })));
    for (const [i, d] of openList.entries()) {
      const r = claims[i] || { status: 0 };
      if (r.status === 201) claimed.push(d);
      else console.log(`[#1346] ${agent.seatKey}: delivery ${d.id} not claimed (${r.status}${r.body?.state ? ` — ${r.body.state}` : ''})`);
    }
    if (claimed.length) {
      const posts = [];
      for (const d of claimed) {
        if (settledIds.has(d.id)) continue;   // #2688 — counted, not shown
        try {
          const m = prefetched.get(d.conversation) ?? await get(`/api/conversations/${encodeURIComponent(d.conversation)}`);
          // #1600 — a post redacted before this read answers as a tombstone ({id, postSeq, redacted: true, body: null}). It is
          // handed over as what it is, a redaction marker, never as `undefined: null` and never with anything it said.
          // #2615 — a live post keeps its attachment metadata for the wake note; a redacted tombstone keeps none.
          posts.push(wakePostOf(m));
        }
        catch (e) { console.error(`[#1346] ${agent.seatKey}: message ${d.conversation} unreadable, delivered as such: ${e.message}`); posts.push({ id: d.conversation, author: '?', body: '(message unreadable)', createdAt: d.offeredAt }); }
      }
      posts.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
      const newest = posts.at(-1);
      // #1368 — REPLY WHERE ASKED. A digest whose posts all sit in ONE card
      // thread (a grooming ask) is answered IN that thread, not on the commons:
      // "the owner's questions and the PO's answers are on the record" means
      // on the card's record. Mixed or board-level posts answer board-level.
      const threads = new Set(posts.map((m) => m.attachedTo || null));
      const attachedTo = threads.size === 1 ? [...threads][0] : null;
      // #1401 — same rule for the talk tag: a digest whose posts all carry ONE
      // tag is answered into that talk; mixed or untagged answers untagged.
      const talks = new Set(posts.map((m) => m.conversation || null));
      const conversation = talks.size === 1 ? [...talks][0] : null;
      wakes = [{ kind: 'channel', id: `channel:${newest?.id ?? new Date().toISOString()}`, createdAt: newest?.createdAt ?? new Date().toISOString(), author: null, body: '', posts, messageIds: posts.map((m) => m.id), deliveries: claimed.filter((d) => !settledIds.has(d.id)).map((d) => d.id), settledDeliveries: claimed.filter((d) => settledIds.has(d.id)).map((d) => d.id), ...(summarized ? { summarized } : {}), attachedTo, conversation }];
      await deliverySteps(claimed.map((d) => ({ id: d.id, state: 'turn-started' })));
      // #2475 — what this wake holds, until its outcome is saved: a wake that ends first leaves this for the next one
      state = markInFlight(state, claimed.map((d) => d.id));
      try { writeStateAtomic(stateFile, state); } catch (e) { console.error(`[#2475] ${agent.seatKey}: could not mark the wake in flight: ${e.message}`); }
    }
  }
}
if (!wakes.length) { console.log(`${agent.seatKey}: nothing to wake for (${channelMode ? 'channel' : effectiveWakeOn(agent).join(', ')})`); await leave(); }

const wake = wakes[0];   // ONE wake per run — guest-once means once
// #1446 — whose talk is it? Stamp the wake (and each post) with the seat the
// talk is WITH, so the reply is filed into a talk only when it is this seat's
// own, and the wake shows which posts belong to someone else's talk. If the
// lookup fails, answer in the ROOM (the contract's safe side), never a guess.
if ((typeof wake.conversation === 'string' && wake.conversation) || (Array.isArray(wake.posts) && wake.posts.some((m) => m.conversation))) {
  try {
    const t = await get('/api/talks');
    annotateTalks(wake, Array.isArray(t) ? t : (t?.talks ?? []));
  } catch (e) {
    console.error(`[#1446] ${agent.seatKey}: talks unreadable (${e.message}) — answering in the room`);
    annotateTalks(wake, []);
  }
}
// #2653 — in a conversation, "what is new" runs from where the seat's last wake READ the board (at most a day back).
// #2705 — and the rest of the hour before the message comes in a second read below (seenWindow), marked.
const sinceIso = newsSince({ on: chatSettings(agent).on, state, wakeCreatedAt: wake.createdAt || null });
if (!earlyContext) contextReadAt = new Date().toISOString();
// #1561 — an unreadable list is rethrown through changes() so the wake says "could not be read", never shows it empty
const ctx = earlyContext ?? await readContext(sinceIso);
if (!earlyContext) await holdOrGo(ctx);   // #2288 — a channel wake already decided before its claim
const rows = ctx.rows; const changesError = ctx.error;
// #2705 — in a conversation, the earlier part of the hour before the message: a second, small read, from the start of the
// hour to the last read, so "what is new" keeps its own window and its own counts. A failed read only leaves it out.
let seenNews = null;
const sw = changesError ? null : seenWindow({ on: chatSettings(agent).on, state, wakeCreatedAt: wake.createdAt || null });
if (sw) {
  try { seenNews = seenRows(await fetchBoundedChanges(getRaw, sw.from), { until: sw.until, fresh: rows }); }
  catch (e) { console.error(`[#2705] ${agent.seatKey}: the earlier part of the hour could not be read (${e.message}); the page shows only what is new`); }
}
if (changesError) console.error(`[#1201] changes unreadable — answering without the board's recent context: ${changesError.message}`);
// #1202 — the ledger row goes to the board as a scrum:ModelCall node; the JSONL
// file is the fallback if the board refuses, and the row says which happened.
// #1441 — the builder lives in core/model-call-row.mjs so tests exercise the real one.

const ledgerFile = process.env.SCRUM_MODEL_LEDGER_FILE || `${stateFile}.ledger.jsonl`;
const ledgerSink = dry ? null : async (row) => {
  // #1582 — one requestId per ledger row, so a board with model calls in the graph records it once.
  const r = await fetch(`${BOARD}/api/model-calls`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...rowToBoard(row, agent), requestId: crypto.randomUUID() }) });
  if (!r.ok) throw new Error(`POST /api/model-calls → ${r.status}`);
  return r.json();
};
// #1226 — the resident's memory: read by OWNER (its seat), written as a memory
// row under that owner. The mentioning human hands nothing.
// #1441 — refused REMEMBER lines since the seat last wrote memory, read from
// its recent board rows (newest first); the rule lives in core/model-call-row.mjs.
// #1428 PRIVACY — WITHHELD-REPLY HAND-BACK reads the resident's PRIVATE per-seat
// file (core/withheld-state.mjs). The recoverable body never reaches the board,
// so the runner does not fetch /api/model-calls for the text — it walks the file
// next to the state file.
const priorRefusals = async (seat) => {
  // #2693 — page=1: a limited read without it totals every call the seat ever made (2.4 s for one guest on 12-26)
  const j = await pageGet(`/api/model-calls?agent=${encodeURIComponent(seat)}&page=1&limit=10`);
  return refusalsSince(j?.calls);
};
const priorWithheld = async (seat) => {
  // The default file path mirrors the guest-state file convention.
  const file = `${stateFile}.withheld-state.json`;
  return handBackFromState(file, { cap: 5 });
};
const withheldStateFile = defaultWithheldStatePath(stateFile);
// #1952 — the bounded local record beside it (last 10 / 7 days, 0600). Read by the owner with
// scripts/withheld-log.mjs; never fed to the prompt, never sent to the board.
const withheldLogFile = defaultWithheldLogPath(stateFile);
const memories = async (seat) => {
  // #1473 — a declared budget means the wake reads the ASSEMBLY: her
  // `agent-memory` memories, priority first then newest, inside the budget,
  // with what did not fit named. Unset keeps the newest-ten slice below.
  if (agent?.memoryBudgetBytes) {
    const a = await pageGet(`/api/memories/assemble?owner=${encodeURIComponent(seat)}&budget=${encodeURIComponent(agent.memoryBudgetBytes)}&tag=agent-memory`);
    return { assembled: true, ...a };
  }
  const j = await pageGet(`/api/memories?owner=${encodeURIComponent(seat)}&limit=50&tag=agent-memory`);
  const list = Array.isArray(j) ? j : (j?.memories ?? []);
  const notes = list.filter((m) => (m.tags || []).includes('agent-memory'))
    .sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')));
  const shown = notes.slice(-10);
  // #2770 — a whole-number total is the full filtered count before the limit, so older notes are what it leaves
  // beyond the ones actually shown. Without a valid total the count stays unknown rather than invented.
  if (Number.isInteger(j?.total) && j.total >= 0) {
    const older = j.total - shown.length;
    if (older > 0) shown.olderNotes = older;
  } else if (notes.length > shown.length) {
    shown.olderNotes = 'unknown';
  }
  return shown;
};
// #2502 — the desk is one card read whole; a failed read throws, and the loop reports it as unreadable, never empty.
const desk = async (n) => pageGet(`/api/cards/${n}`);
const writeMemory = dry ? async (m) => { console.log(`[dry-run] would remember as ${m.owner}: ${m.body}`); return { id: null }; } : async (m) => {
  const r = await fetch(`${BOARD}/api/memories`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: String(m.title ?? m.body).slice(0, 80), body: m.body, owner: m.owner, by: m.owner, tags: ['agent-memory', m.owner] }) });
  if (!r.ok) throw new Error(`POST /api/memories → ${r.status}`);
  return r.json();
};
const claimCard = dry ? async (n, seat) => console.log(`[dry-run] would claim #${n} as ${seat}`) : async (n, seat) => {
  const r = await fetch(`${BOARD}/api/cards/${n}/claim`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ by: seat }) });
  if (!r.ok) throw new Error(`claim #${n} → ${r.status}`);
};

// #1196 / #2676 — this board, as this seat: the executor's reads, also used for the asks a page lists after a gap
// #2764 — tool reads wait out 503s/no answer (2 and 5s), once per run on their own instance, each fetch capped at 90s;
// logging names only the path, try and wait, as pageGet does.
const boardGet = makePatientGet({
  fetch: (p) => fetch(`${BOARD}${p}`, { signal: AbortSignal.timeout(90_000) }),
  sleep,
  log: (line) => console.log(`[#2764] tool read: ${line}`),
  delaysMs: [2_000, 5_000],
});
const boardPost = async (p, body) => {
  const r = await fetch(`${BOARD}${p}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(90_000),
  });
  // #1895 - the route's own sentence goes back to the model, as put/del/patch already do: link_decide's refusals (a confirm
  // naming no card, an unknown link, links unavailable) are useless to a model as a bare status.
  // #2440 - and the board's hint after it, as the MCP adapter does: a made-up class is answered with the real name there.
  if (!r.ok) { const j = await r.json().catch(() => null); throw new Error(`POST ${p} → ${r.status}${j && j.error ? `: ${j.error}` : ''}${j && j.hint ? `\nhint: ${j.hint}` : ''}`); }
  return r.json();
};
// #2676 — WHAT WAS ASKED OF IT WHILE IT WAS AWAY. The window: the last turn or seven days, whichever is further back,
// never before the day the lookup was switched on for this guest (noted here, on the first wake that holds it). The
// window is read once, lazily, and shared by the page and by the lookup the model may call.
const holdsLookup = toolsFor(agent).some((t) => t.function.name === 'missed_list');
const asksOn = asksSwitchedOn({ prev: state.asksSwitchedOn ?? null, holdsLookup, now: new Date().toISOString() });
if (asksOn !== (state.asksSwitchedOn ?? null) && !dry) { state = { ...state, asksSwitchedOn: asksOn }; try { writeStateAtomic(stateFile, state); } catch (e) { console.error(`[#2676] could not note the switch-on day: ${e.message}`); } }
let asksWindowRead = null;
const asksWindowOf = () => (asksWindowRead ??= (async () => {
  let lastTurnAt = null;
  try {
    const recent = await boardGet(`/api/model-calls?${new URLSearchParams({ agent: agent.seatKey, page: '1', limit: '20' })}`);
    lastTurnAt = (Array.isArray(recent?.calls) ? recent.calls : []).find((c) => c?.ok === true && typeof c.at === 'string')?.at ?? null;
  } catch (e) { console.error(`[#2676] ${agent.seatKey}: last turn unreadable (${e.message}); the asks go back seven days`); }
  return { since: asksWindow({ now: new Date().toISOString(), lastTurnAt, switchedOn: asksOn }), lastTurnAt };
})());
const missedFor = () => ({ since: missedSince({ state, fallback: sinceIso }), asksSince: async () => (await asksWindowOf()).since });
let handedReactions = null;   // #2029 — what this wake was handed, for the checkpoint below
await budgetGate();   // #2696 — any other wake (an assignment, a schedule) is checked the same way, once
// #2811 — THE TURN, from here to its end however it ends. What this turn answers no longer waits while it runs; a turn that
// leaves its message owed gives it back below. A chat line's turn is private: it is reported apart, and the room is not told.
const turnOrigin = wake.kind === 'chat' ? 'private' : 'room';
const owedByTurn = wake.kind === 'mention' ? [wake.createdAt] : wake.kind === 'channel' ? findMentions(wake.posts, agent.seatKey).map((m) => m.createdAt) : [];
if (wake.kind === 'channel') roomRead = { seenTo: newestOf(wake.posts.map((m) => m.createdAt)), waiting: waitingDeliveries.map((d) => d.offeredAt).filter((x) => typeof x === 'string') };
else if (wake.kind === 'mention' && roomRead.waiting) { const i = roomRead.waiting.indexOf(wake.createdAt); if (i >= 0) roomRead = { ...roomRead, waiting: roomRead.waiting.toSpliced(i, 1) }; }
doing.start(turnOrigin, 'working', { ...roomRead, about: owedByTurn.length === 1 ? owedByTurn[0] : null });   // several at once: none is named
const r = await guestOnce({
  // #1631 — a mention's reply is made durable BEFORE its POST: the exact payload and a requestId derived from the mention
  // go into the state file's outbox (atomic), so a run killed after or during the POST re-sends THIS payload (drained
  // at the top of the next run) instead of regenerating a different reply under the same key.
  preparePost: (wake.kind === 'mention' && !dry) ? async (payload) => {
    // Belt to the drain-first rule: never overwrite another mention's prepared, unconfirmed publication.
    if (state.outbox && state.outbox.wakeId !== wake.id) throw new Error(`outbox holds an unconfirmed reply for mention ${state.outbox.wakeId}; refusing to prepare one for ${wake.id}`);
    const requestId = `${agent.seatKey}-reply-${wake.id}`.replace(/[^A-Za-z0-9-]/g, '-').slice(0, 64);
    const prepared = { ...payload, requestId };
    state = { ...state, outbox: { wakeId: wake.id, wakeCreatedAt: wake.createdAt ?? null, requestId, payload: prepared, preparedAt: new Date().toISOString() } };
    writeStateAtomic(stateFile, state);
    return prepared;
  } : null,
  // #2169 — the failure EPISODE (provider, code, since, withheld) lives in this seat's state file, so a repeat of the same
  // refusal on the next wake is withheld instead of posted again, and the first success posts one recovery line.
  failureEpisode: state.failureEpisode ?? null,
  stopNotice: stopNoticeText(state.budgetNotice),   // #2696 — told on the next turn after a budget stop
  // #2677 — the next wake is told once that its last answer was cut off (or ran out of time); no cut text is kept, only why
  priorCutAnswer: state.answerCut ?? false,
  onCutAnswer: dry ? null : async (shown) => {
    const { answerCut: _prev, ...rest } = state;
    state = shown ? { ...rest, answerCut: shown === 'time' ? 'time' : true } : rest;
    writeStateAtomic(stateFile, state);
  },
  // #2695 — on the backup model since when, and when the seat's own model was last tried; in this seat's state file
  backupEpisode: state.backupEpisode ?? null,
  onBackupEpisode: dry ? null : async (ep) => {
    const { backupEpisode: _prev, ...rest } = state;
    state = ep ? { ...rest, backupEpisode: ep } : rest;
    writeStateAtomic(stateFile, state);
  },
  // #2844 — the messages whose last try met a short "I'm busy", since the last call that worked
  busyTries: state.busyTries ?? null,
  onBusyTries: dry ? null : async (ids) => {
    const { busyTries: _prev, ...rest } = state;
    state = ids ? { ...rest, busyTries: ids } : rest;
    writeStateAtomic(stateFile, state);
  },
  onFailureEpisode: dry ? null : async (ep) => {
    const { failureEpisode: _prev, ...rest } = state;
    state = ep ? { ...rest, failureEpisode: ep } : rest;
    writeStateAtomic(stateFile, state);
  },
  agent, wake, changes: () => { if (changesError) throw changesError; return rows; }, ledgerSink, spentToday, memories, desk, priorRefusals, priorWithheld, withheldStateFile, withheldLogFile, writeMemory, claimCard,
  // #2029 — the reactions given since this seat's last settled wake (its own checkpoint, its own receive setting). The read
  // is kept in `handedReactions` so the checkpoint moves only past what this wake was actually handed.
  reactions: async () => {
    const w = reactionsWindow(state, agent);
    if (!w) return null;
    try {
      const j = await pageGet(`/api/reactions/recent?since=${encodeURIComponent(w.since)}${w.author ? `&author=${encodeURIComponent(w.author)}` : ''}`);
      if (j && j.enabled === false) return null;   // the board has reactions off: nothing to say, nothing to move
      handedReactions = Array.isArray(j?.reactions) ? { ok: true, reactions: j.reactions, truncated: !!j.truncated } : { ok: false, reactions: [] };
    } catch { handedReactions = { ok: false, reactions: [] }; }
    return handedReactions;
  },
  seen: seenNews,   // #2705 — the earlier part of the hour, marked on the page as possibly already shown
  // #2653 — the record a conversation is built from: this seat's call records after its recorded cut (or fresh start),
  // and the posts they answered. Pure reads; a failure throws, and guestOnce says the record could not be read.
  chat: chatSettings(agent).on ? async (seat) => {
    const set = chatSettings(agent);
    const cut = state.chatCut && typeof state.chatCut.at === 'string' ? state.chatCut : null;
    const lookupCut = state.lookupCut && typeof state.lookupCut.at === 'string' ? state.lookupCut : null;
    const after = [cut?.at, set.freshFrom].filter(Boolean).sort().at(-1) ?? null;
    const j = await pageGet(`/api/model-calls?agent=${encodeURIComponent(seat)}&page=1&limit=200${after ? `&since=${encodeURIComponent(after)}` : ''}`);   // #2693
    const calls = Array.isArray(j?.calls) ? j.calls : [];
    // #2671 — the page's reads wait out a brief 503 (pageGet); the writer's reads and its last look stay plain get
    const { posts } = await postsOfCalls({ get: pageGet, calls });
    // #2657 — what this seat's lookups returned, when the board kept it: attached to each call by its id, so a lookup is
    // handed back with its text (or why it is gone). A board that keeps none, or a read that fails, leaves today's lines.
    try {
      const k = await pageGet(`/api/seats/${encodeURIComponent(seat)}/lookups?limit=500${after ? `&since=${encodeURIComponent(after)}` : ''}`);
      const byCall = new Map();
      for (const r of Array.isArray(k?.results) ? k.results : []) {
        if (!byCall.has(r.call)) byCall.set(r.call, []);
        byCall.get(r.call).push({ index: r.index, text: r.text ?? null, removed: r.removed ? { ...r.removed, keepDays: k.keepDays } : null });
      }
      for (const c of calls) if (byCall.has(c.id)) c.lookups = byCall.get(c.id);
    } catch { /* no kept lookups: the lines say the text isn't kept */ }
    // #1438 — what the board recorded of this seat's earlier cuts, for the page's block. A read that fails is said on the
    // page (never read as "no cuts"); the count of cuts the board never recorded comes from this runner's own state.
    let record = { cuts: [], lost: Number.isInteger(state.cutsLost) ? state.cutsLost : 0, unreadable: false };
    try {
      const c = await pageGet(`/api/seats/${encodeURIComponent(seat)}/cuts?limit=200&people=1`);   // #2787: and what people said in them
      record = { ...record, cuts: Array.isArray(c?.cuts) ? c.cuts : [], people: c?.people ?? null };
    } catch (e) { record = { ...record, unreadable: true }; console.error(`[#1438] ${seat}: the board's record of earlier cuts could not be read (${e?.message ?? e}); the page says so`); }
    return { rows: calls, posts, cut, lookupCut, record };
  } : null,
  // #2448 — the open `/goal` goals, the same filter and line every wake uses. A failed read throws, and guestOnce
  // wakes without the line and logs it.
  openGoals: async () => {
    return openGoalsOf(await allGoalCards(pageGet));   // every page: one page drops the oldest (G10)
  },
  // #1436 — the live decisions that name this seat, its held role, or its display name
  rulings: async (seatKey) => {
    const all = (await pageGet('/api/decisions?live=1'));
    const list = Array.isArray(all) ? all : (all?.decisions ?? all?.rows ?? []);
    // Old seat keys are left out on purpose: an old key can be an ordinary word (#2652).
    return bindingRulings(list, { seatKey, roleKey: agent.roleKey ?? null, displayName: agent.name ?? null, aliases: agent.aliases ?? [] });   // #2258
  },
  // #1237 — the file ledger (dry runs; the fallback when the board sink refuses)
  // lives BESIDE THE STATE FILE, which is always writable. The default is next
  // to the module, and the serve copy is read-only: a refused sink there threw
  // EACCES and lost the row.
  ledgerFile,
  // #1567 PC5 — harness-only: SCRUM_HANDED_DUMP records every dispatch's exact
  // messages and tools BEFORE the key is added (core/handed-dump.mjs). Off by default.
  // #2530 — no key is read here: callModel takes it from the machine's model address list, for a listed address only.
  callModel: handedCapture((a, m, o) => callSaying(a, m, o)),
  mayUseBackup: (spec) => door.allows(spec),   // #2853
  // #1196 — the executor, bound to THIS board and acting AS this seat. Without
  // it the loop has tools it cannot run, which is indistinguishable from having
  // no tools at all: guestOnce takes the single-call path and a grant on the
  // agent quietly means nothing. What it may reach is still decided by the
  // agent's grants, not by this wiring.
  execute: makeExecutor({
    get: boardGet,
    post: boardPost,
    // #1383 - the seat's own declaration; the route's refusal text is worth
    // handing back to the model (an expiry too far out, a role not minted).
    put: async (p, body) => {
      const r = await fetch(`${BOARD}${p}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(`PUT ${p} -> ${r.status}${j && j.error ? `: ${j.error}` : ''}`);
      return j;
    },
    del: async (p) => {
      const r = await fetch(`${BOARD}${p}`, { method: 'DELETE', signal: AbortSignal.timeout(90_000) });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(`DELETE ${p} -> ${r.status}${j && j.error ? `: ${j.error}` : ''}`);
      return j ?? { cleared: true };
    },
    // #1470 - revise one of the seat's OWN memories (the executor checks the
    // owner before calling this). The route's refusal text goes back to the
    // model, e.g. a stale ifVersion.
    patch: async (p, body) => {
      const r = await fetch(`${BOARD}${p}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(90_000) });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error(`PATCH ${p} -> ${r.status}${j && j.error ? `: ${j.error}` : ''}`);
      return j;
    },
    by: agent.seatKey,
    // #2502 — desk_rewrite writes only this card: bound here from the agent record, never from the model's arguments.
    desk: Number.isInteger(agent.deskCard) ? agent.deskCard : null,
    // #2676 — missed_list looks back from where this seat last read the board (not capped at a day, as the page's news is)
    missed: missedFor(),
  }),
  // #2676 — read by guestOnce only after a gap, and only for a seat that holds the lookup
  asks: async (seat) => {
    const w = await asksWindowOf();
    const out = await readMissedAsks({ get: boardGet, post: boardPost, by: seat, missed: { ...missedFor(), asksSince: w.since } }, { limit: 500 });
    return { ...out, lastTurnAt: w.lastTurnAt };
  },
  post,
  log: (l) => console.log(l), onError: (l) => console.error(l),
});
if (turnOrigin === 'room') {   // #2811
  const ending = turnEnding(r, { kind: wake.kind, asked: owedByTurn.length > 0, deliveries: claimed });
  if (ending === 'again' && roomRead.waiting) roomRead = { ...roomRead, waiting: [...roomRead.waiting, ...owedByTurn] };
  const { roomFailedAt: _f, ...rest } = state;   // written with the rest of the state, below
  state = ending === 'failed' ? { ...rest, roomFailedAt: new Date().toISOString() } : rest;
}
doing.end({ ...roomRead, failedAt: turnOrigin === 'room' ? state.roomFailedAt ?? null : null });
// #1346 — the outcome goes on EVERY delivery this turn drained. published |
// declined (the seat's own NO, reason: explicit) | failed (claimable again next
// tick, attempt +1). A halt after the claim is a failure too — recorded, not
// silently left as a claim that never resolves.
if (wake.kind === 'channel' && !dry) {
  const outcome = deliveryOutcome(r, wake.deliveries);   // #1372 — batch-ambiguous + modelCall
  const settled = settledOutcome(outcome);   // #2688 — the posts counted, not shown
  // #2475 — saved BEFORE the write, so an outcome the board does not take is written by the next wake, never lost
  const kept = keepOutcomes(state, [...wake.deliveries.map((id) => ({ id, ...outcome })), ...(wake.settledDeliveries ?? []).map((id) => ({ id, ...settled }))]);
  state = kept.state;
  try { writeStateAtomic(stateFile, state); } catch (e) { console.error(`[#2475] ${agent.seatKey}: could not save the outcome before writing it: ${e.message}`); }
  const recorded = await deliverySteps(kept.entries);
  for (const x of recorded) {
    if (!(x.status >= 200 && x.status < 300)) console.error(`[#1346] ${agent.seatKey}: delivery ${x.id} outcome ${outcome.state} NOT recorded → ${x.status}${x.body?.error ? ` (${x.body.error})` : ''}`);
  }
  const w = afterWrite(state, recorded);
  state = w.state;
  try { writeStateAtomic(stateFile, state); } catch (e) { console.error(`[#2475] ${agent.seatKey}: could not update the kept outcomes: ${e.message}`); }
  if (w.kept.length) console.error(`[#2475] ${agent.seatKey}: ${w.kept.length} outcome(s) kept for the next wake`);
}
// #2676 — AN ASK THAT GOT ITS LINE IS DONE. A guest that reads the whole room has the asks #2688 left open as open
// deliveries; one this page listed is settled `listed` once the turn has finished (its record says ok), so a later batch
// never hands it over in full. The same turn's record names the same ids (wake.asksListed). One that did not fit stays open.
{
  const listedNow = new Set(Array.isArray(r?.ledger?.wake?.asksListed) ? r.ledger.wake.asksListed : []);
  const toSettle = !dry && r?.ledger?.ok === true ? waitingDeliveries.filter((d) => listedNow.has(d.conversation)) : [];
  if (toSettle.length) {
    const claimedL = await deliverySteps(toSettle.map((d) => ({ id: d.id, state: 'runner-claimed' })));
    const mine = toSettle.filter((_, i) => claimedL[i]?.status === 201);
    const settledL = await deliverySteps(mine.map((d) => ({ id: d.id, state: 'declined', reason: 'listed' })));
    const bad = settledL.filter((x) => !(x.status >= 200 && x.status < 300)).length + (toSettle.length - mine.length);
    console.log(`[#2676] ${agent.seatKey}: ${mine.length - settledL.filter((x) => !(x.status >= 200 && x.status < 300)).length} listed ask(s) settled as listed${bad ? `; ${bad} not settled (left open)` : ''}`);
  }
}
// #2660 — what became of a chat wake's lines. A reply already settled them (it names them). The seat's own NO_REPLY settles
// them as a chosen silence. A try that ended badly counts (the board closes a line after three); a spent budget or a model
// that could not be reached does not (the lines wait, and nothing is said anywhere).
if (wake.kind === 'chat' && !dry) {
  const outcome = chatOutcomeOf(r);
  if (!outcome && !r.posted) { state = { ...state, chatYield: true }; try { writeStateAtomic(stateFile, state); } catch (e) { console.error(`[#2660] ${agent.seatKey}: could not record that the room goes next: ${e.message}`); } }
  if (outcome) {
    try {
      const x = await fetch(`${BOARD}/api/seats/${encodeURIComponent(agent.seatKey)}/chat/outcomes`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ by: agent.seatKey, answers: wake.messageIds, outcome, reason: outcome === 'failed' ? String(r.reason ?? 'failed') : null }) });
      if (!x.ok) console.error(`[#2660] ${agent.seatKey}: the chat outcome (${outcome}) was NOT recorded → ${x.status}`);
    } catch (e) { console.error(`[#2660] ${agent.seatKey}: the chat outcome (${outcome}) was NOT recorded: ${e.message}`); }
  }
}
// #2696 — the stop notice rode a page that was answered: it is not handed again. A failed wake keeps it. (#2677's cut
// note is decided by guestOnce alone, through onCutAnswer, so the runner never wipes it here.)
if (!dry && state.budgetNotice && !r.halted && r.reason !== 'model-failed') {
  const { budgetNotice: _n, ...rest } = state; state = rest;
  try { writeStateAtomic(stateFile, state); } catch (e) { console.error(`[#2696] the stop notice was not cleared: ${e.message}`); }
}
// Advance the cursor only on an outcome that settles the mention; a halt leaves
// it owed, so the next run finds it again (shouldMarkAnswered, tested).
if (!dry && shouldMarkAnswered(r)) {
  const next = { ...state, at: new Date().toISOString(), posted: r.posted, reason: r.reason ?? null };
  // #1237 the cursor. #1631 — it never moves BACKWARD: answering an older pending mention after a newer one (a cap-held or
  // late-visible mention) keeps the later stamp and its id, so a rollback to a runner that wakes everything after the
  // cursor cannot re-answer the newer one (row S28). This build reads `settled` and the cutover line, not this order.
  if (wake.kind === 'mention' && !(typeof next.lastAnsweredAt === 'string' && typeof wake.createdAt === 'string' && wake.createdAt < next.lastAnsweredAt)) {
    next.lastAnsweredId = wake.id; next.lastAnsweredAt = wake.createdAt ?? next.lastAnsweredAt ?? null;
  }
  if (wake.kind === 'assignment') next.assignmentsSeen = [...new Set([...(state.assignmentsSeen || []), wake.cardId])].slice(-200);
  if (wake.kind === 'schedule') next.lastScheduledAt = wake.createdAt;
  if (wake.kind === 'channel') next.lastChannelDrainAt = new Date().toISOString();   // #1346
  if (r.ledger?.chat?.cut) next.chatCut = r.ledger.chat.cut;
  // #1438 — THE CUT IS OWED IN THE SAME WRITE THAT SAVES ITS PLACE: this wake's dropped calls join cutPending here, so the
  // place and the debt are saved together or not at all. A wake that isn't settled saves neither, and the next one cuts
  // again from the old place: one cut, not two with different turns. They are sent after the write (below).
  const dropped = r.ledger?.chat?.droppedCalls;
  const pendingNow = trimPending([...(Array.isArray(state.cutPending) ? state.cutPending : []), ...(Array.isArray(dropped) && dropped.length ? [dropped] : [])], agent.seatKey, (m) => console.error(m));
  next.cutPending = [...pendingNow];
  // what was dropped past the limit, counted for good (said as it happened), so a day's count can show it
  if (pendingNow.lost) next.cutsLost = (Number.isInteger(state.cutsLost) ? state.cutsLost : 0) + pendingNow.lost;
  if (r.ledger?.chat && Object.prototype.hasOwnProperty.call(r.ledger.chat, 'lookupCut')) next.lookupCut = r.ledger.chat.lookupCut ?? null;
  if (r.ledger?.chat) { const at = nextReadAt(state.chatReadAt, contextReadAt, Boolean(changesError)); if (at) next.chatReadAt = at; }   // #2653 audit — where the next wake's news starts; a failed read leaves it   // #2653 — the cut is recorded where it happened, and moves only in a jump
  Object.assign(next, advanceReactionsCursor(next, handedReactions));   // #2029 — only past what was handed, only on a settled wake
  writeStateAtomic(stateFile, wake.kind === 'mention' ? { ...settlePending(next, wake.id, { at: wake.createdAt ?? null }), outbox: null } : next);   // #1631 — settled leaves pending; a confirmed or settled publication clears the outbox
}
else if (!dry) console.log(`[#1201] ${agent.seatKey}: mention ${wake.id} still owed (${r.reason ?? 'halted'}) — cursor not advanced`);
// #1438 — SEND WHAT IS OWED, after the seat has answered and its state is saved: every cut in cutPending, through the one
// retry function, within its time budget; what's left is saved for the next wake. A runner stopped before this sends it
// next time, because the debt was already on disk.
if (!dry && chatSettings(agent).on) {
  let saved = null; try { saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { saved = null; }
  if (saved && Array.isArray(saved.cutPending) && saved.cutPending.length) {
    const left = await retryPendingCuts({ seat: agent.seatKey, pending: saved.cutPending, recordCut, onError: (m) => console.error(m) });
    if (left.length !== saved.cutPending.length || JSON.stringify(left) !== JSON.stringify(saved.cutPending)) writeStateAtomic(stateFile, { ...saved, cutPending: [...left] });
  }
}
// #1438 — THE ENTRY WRITER, after the seat has answered, its state is saved and its cuts are sent: turns come first, so
// an entry never makes a turn wait or be refused. At most ONE entry a wake, the oldest pending cut made since the writer
// was switched on (`entriesSince`), on the seat's model or its backup (#2845) and its own daily limit (core/entry-writer.mjs). Its call is
// recorded as its own kind ('cut-entry', no text), so its cost shows apart from turns.
if (!dry && chatSettings(agent).on && typeof agent.entriesSince === 'string') {
  try { await writeOneEntry(); } catch (e) { console.error(`[#1438] ${agent.seatKey}: the entry writer stopped (${e?.message ?? e}); the cut stays as it was`); }
}
console.log(JSON.stringify({ posted: r.posted, reason: r.reason ?? 'delivered', postId: r.postId ?? null, wake: wake.id }));

async function writeOneEntry() {
  const seat = agent.seatKey;
  let saved = null; try { saved = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { saved = null; }
  // Every stop that writes nothing logs ONE line: the cut's id and a fixed code, never anyone's words (review of
  // 446846c5). A cut pending for a day can then be counted, with why, from this log alone.
  const stop = (c, why) => console.log(`[#1438] ${seat}: cut ${c.iri.split('/').pop()}: no entry this wake (${why})`);
  if (!Number.isFinite(Date.parse(agent.entriesSince))) return;
  const c = await get(`/api/seats/${encodeURIComponent(seat)}/cuts?limit=200`);
  const cuts = Array.isArray(c?.cuts) ? c.cuts : [];
  const cut = nextCut(cuts, agent.entriesSince);
  if (!cut) return;
  const held = Boolean(saved && planHoldActive(saved.failureEpisode) && planHoldApplies(saved.failureEpisode, agent));
  // TURNS FIRST: a mention the runner still owes means no entry this wake. This early check reads only the saved state.
  // Open deliveries and unanswered chat lines are counted by the last look below, whenever they arrived.
  const waiting = Array.isArray(saved?.pending) && saved.pending.length > 0;
  const budget = held || waiting ? null : await budgetCheck({ agent, spentToday });
  const gate = entryAllowed({ entriesSince: agent.entriesSince, budget, held, waiting });
  // the early stop says how many mentions the seat still owes (codes and numbers only)
  if (!gate.go) return stop(cut, gate.why === 'message-waiting' ? `message-waiting owed=${saved.pending.length}` : gate.why);
  // the day's cap on summary calls, counted by the board; a cut it stops stays pending and is written on a later day
  const day = dayStop(cut);
  if (day) return stop(cut, day === 'day-cap' ? `day-cap calls=${c.entryCallsToday} cap=${c.entryDayCap}` : day);
  if (!retryDue({ lastTry: saved?.entryTry ?? null, cut })) return stop(cut, 'retry-wait');
  const less = lessNext({ lastTry: saved?.entryTry ?? null, cut });   // the last call for this cut ran out
  // the cut's own calls, by its first and last call's time (inclusive); the writer checks they are exactly the cut
  const before = new Date(Date.parse(cut.to) + 1).toISOString();
  const j = await get(`/api/model-calls?agent=${encodeURIComponent(seat)}&page=1&limit=500&since=${encodeURIComponent(cut.from)}&before=${encodeURIComponent(before)}`);
  const rows = Array.isArray(j?.calls) ? j.calls : [];
  const { posts, unreadable } = await postsOfCalls({ get, calls: rows });
  const send = (which) => async (body) => {
    const r = await fetch(`${BOARD}/api/seats/${encodeURIComponent(seat)}/cuts/${which}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ by: seat, ...body }), signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`POST /api/seats/:seat/cuts/${which} → ${r.status} ${(await r.json().catch(() => null))?.code ?? ''}`.trim());
  };
  const ask = async (spec, messages) => {
    const started = Date.now();
    const row = { ledger: 'pre-P6', agent: seat, model: spec.model, protocol: spec.protocol, provider: spec.baseUrl || null, backupFor: spec === agent.model ? null : agent.model.model,
      promptVersion: agent.promptVersion ?? null, wake: { kind: 'cut-entry', messageId: null, cut: cut.iri }, postId: null, postedText: null };
    try {
      // #2811 — after a private turn the notes are private work too: the room is told of notes only after a room turn
      doing.start(turnOrigin, 'notes');
      const out = await callSaying(spec, messages, { ...ENTRY_CALL, ...(less ? ENTRY_LESS : {}) }, { forMessage: false }).finally(() => doing.end());
      await recordLedger({ sink: ledgerSink, file: ledgerFile, row: { ...row, ok: true, error: null, stopReason: out?.stopReason ?? null, usage: out?.usage ?? null, anomalies: out?.anomalies ?? [], latencyMs: Date.now() - started, at: new Date().toISOString() }, onError: (m) => console.error(m) });
      return out;
    } catch (e) {
      await recordLedger({ sink: ledgerSink, file: ledgerFile, row: { ...row, ok: false, error: String(e?.message ?? e).slice(0, 200), usage: e?.usage ?? null, anomalies: e?.anomalies ?? [], stopReason: e?.stopReason ?? null, latencyMs: Date.now() - started, at: new Date().toISOString() }, onError: (m) => console.error(m) });
      throw e;
    }
  };
  // the last look before paying (core/entry-writer.mjs lastLook): whatever waits for the seat now, by fresh reads, never
  // the page this wake already built. Every open delivery and unanswered chat line; mentions posted since this run began.
  // #1228 — notes that may not end before this run must are left for a later one
  const stillClear = async () => (clock.fits(ENTRY_CALL.timeoutMs) ? lastLook({ seat, channelMode, get, mentions: async () => {
    const w = await fetchMentionWindow(getPage, { lastAnsweredAt: NOW }, new Date().toISOString(), { maxPages: 2 });
    const found = w.complete ? findMentions(w.messages, seat, { since: NOW, residents }) : [];
    return { complete: w.complete, count: found.length, times: found.map((m) => m.createdAt) };
  } }) : 'no-time-left');
  // #2845 — the backup writes it when the own model can't (askWriter)
  const backup = usableBackup(agent, saved?.backupEpisode ?? null);
  const note = {};
  // the summary was the first call to find the own model used up: said and kept as an answer would say and keep it
  const moved = async (d) => {
    const nowIso = new Date().toISOString();
    try { await post({ author: seat, body: toBackupLine(agent, agent.model, backup, d.why) }); } catch (x) { console.error(`[#2695] ${seat}: the backup line was not posted (${x?.message ?? x})`); }
    try { writeStateAtomic(stateFile, { ...JSON.parse(fs.readFileSync(stateFile, 'utf8')), backupEpisode: backupStart({ agent, backup, d, at: nowIso }) }); } catch (x) { console.error(`[#2695] ${seat}: the backup episode was not recorded (${x?.message ?? x})`); }
  };
  const call = (messages) => askWriter({ own: agent.model, backup, onBackup: isOnBackup(agent, saved?.backupEpisode), ask: (spec) => ask(spec, messages), clear: stillClear, moved, note });
  const beforeCall = () => noteTry({ read: () => fs.readFileSync(stateFile, 'utf8'), write: (v) => writeStateAtomic(stateFile, v), cut: cut.iri, less });
  const done = await writeEntry({ seat, cut, rows, posts, unreadable, recent: recentEntries(cuts, cut), callModel: call, write: send('entry'), skip: send('skip'), stillClear, beforeCall, less });
  // which cut and how it went, by code and numbers only: a refusal's detail quotes the entry, and the log is not private
  const why = String(done.why).startsWith('call-failed') ? 'call-failed' : done.why;
  const numbers = done.why === 'turns-unmatched' || done.why === 'posts-unreadable' ? `: ${done.detail}`
    : done.size ? `: ${['tokens', 'words', 'lines', 'cited'].filter((k) => done.size[k] != null).map((k) => `${k}=${done.size[k]}`).join(' ')}`
      : done.fault ? `: fault=${done.fault.code} ${['line', 'lines', 'bad', 'words', 'turn', 'turns'].filter((k) => done.fault[k] != null).map((k) => `${k}=${done.fault[k]}`).join(' ')}` : '';
  console.log(`[#1438] ${seat}: cut ${cut.iri.split('/').pop()}: ${done.done} (${why})${numbers}${less ? ' effort=low' : ''}${noteText(note)}`);
  // a call that never got an answer: this cut waits an hour (kept in the state file, which outlives a restart)
  let now = null; try { now = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { now = null; }
  if (now) {
    const next = tryAfter({ cut: cut.iri, why, less });
    if (next) writeStateAtomic(stateFile, { ...now, entryTry: next });
    // written or skipped: the cut is done, so its try goes (a not-now before the call never set one)
    else if (now.entryTry?.cut === cut.iri && done.done !== 'not-now') { const { entryTry: _t, ...rest } = now; writeStateAtomic(stateFile, rest); }
  }
}
