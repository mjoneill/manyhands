#!/usr/bin/env node
/**
 * #1574 C3b — the announcement PUBLISHER: a clock, not a decider.
 *
 *   node scripts/announce-publisher.mjs --board URL --key-file FILE --status FILE [--once] [--batch N]
 *        [--scan-every-ms N] [--audit-every-ms N] [--now ISO-8601]
 *
 * A scan reads the board's pending obligations (GET /api/outbox?status=pending) and makes at most N publish
 * ATTEMPTS (POST /api/outbox/:id/publish), one at a time. Every decision — verify a legacy proof, write a post,
 * block — is the SERVER's, under its lock; this process only says "now". An audit reads the outbox SUMMARY and
 * records its blocked and integrity-failure counts (GET /api/outbox/summary, #1751).
 *
 * Fairness and backoff (#1574 gate 12):
 *   - An attempt FAILS when /publish answers >= 500, cannot be reached or parsed, or answers 200 {status:'pending'}.
 *     A failure never aborts the scan; the entry enters BACKOFF and is attempted at most once per scan.
 *   - An entry in backoff is skipped (no call, not counted against --batch) until now >= its nextAttemptAt. The
 *     window is 60 s after the first failure, doubling per consecutive failure, never more than 24 h.
 *   - Candidates are ordered by the scan in which this publisher FIRST SAW them pending, then oldest first by the
 *     frozen payload's occurredAt. With nothing failing that is plain oldest-first; under a stream of fresh
 *     failures, an entry that has been waiting longer outranks every newcomer, so newcomers cannot starve it.
 *   - An entry leaves backoff when it is published, blocked, or no longer pending in the outbox.
 *   - --now replaces the wall clock for backoff decisions (requires --once). It must be a full, calendar-valid
 *     ISO-8601 timestamp with a zone, or the arguments are rejected.
 *
 * --once   one scan, then one audit. With --audit-every-ms given (#1775), the audit runs only when that long has passed
 *          since the last audit attempt, read back from the status file. Exit 0 when everything attempted completed. A per-entry failure (a BLOCKED entry, a 5xx on one
 *          /publish, an unreachable or unparseable answer) is data, not an exit status. Exit 1 only when the
 *          outbox listing could not be obtained; exit 2 when the arguments are rejected.
 * default  loop forever on the nextActions() schedule (scan every 5 s, audit every 60 s).
 *
 * The status file is rewritten on every run/tick:
 *   {checkedAt, lastScanCompletedAt, pendingCount, oldestPendingAt, pendingObservedAt, lastKnownPendingCount,
 *    lastKnownPendingAt, blockedCount, lastError, auditIntegrityFailures, lastAuditAt, lastAuditAttemptAt, attempted,
 *    deferred, publishErrors, backoff, firstSeenScan, scanCount}
 * pendingCount and oldestPendingAt are THIS RUN'S SCAN'S OBSERVED REMAINDER: the entries its pending listing returned
 * minus the ones that scan settled, stamped pendingObservedAt (wall clock). They are an observation, not the board's
 * pending count, since other writers act concurrently. A run whose scan fails sets all three to null (UNKNOWN); the
 * last observed value is kept apart as lastKnownPendingCount/lastKnownPendingAt. blockedCount and auditIntegrityFailures come from the last
 * SUCCESSFUL audit (lastAuditAt), carried between runs. ⚠️ null means UNKNOWN, never zero: measured 2026-10-27, the
 * unfiltered survey (and even ?status=blocked, 36 s) outlasts the client's 15 s timeout on the live board until #1751
 * makes origin reads cheap, so those two stay null and lastError names the audit.
 * attempted/deferred/publishErrors describe the last scan (null when its listing failed). backoff, firstSeenScan
 * and scanCount are the publisher's only state: they are read back from this same file at start, so they persist
 * between --once runs. It ENABLES detection of a dead publisher (a stale checkedAt); nothing consumes it yet.
 *
 * The key file holds the board bearer token. It is sent as `Authorization: Bearer …` and never printed.
 */
import '../core/private-umask.mjs';   // #2625 — first, so the status file this job writes is owner-only
import { isMain } from '../core/is-main.mjs';
import fs from 'node:fs';
import path from 'node:path';

/**
 * PURE schedule. A side that has never run is due; otherwise it is due when now - last >= every.
 * The two sides are independent.
 */
export function nextActions({ nowMs, lastScanAt, lastAuditAt, scanEveryMs, auditEveryMs }) {
  const due = (last, every) => last == null || nowMs - last >= every;
  return { scan: due(lastScanAt, scanEveryMs), audit: due(lastAuditAt, auditEveryMs) };
}

const occurredAtOf = (e) => {
  const t = Date.parse(e?.payload?.occurredAt);
  return Number.isFinite(t) ? t : Number.POSITIVE_INFINITY;
};
/** Oldest first; ties broken by obligationId so the order is total. */
export const oldestFirst = (entries) => [...entries].sort((a, b) => (occurredAtOf(a) - occurredAtOf(b))
  || String(a.obligationId).localeCompare(String(b.obligationId)));

/** Backoff schedule: 60 s after the first failure, doubling, capped at 24 h. */
export const BACKOFF_FLOOR_MS = 60_000;
export const BACKOFF_CEILING_MS = 24 * 3_600_000;
export const backoffWindowMs = (failures) =>
  Math.min(BACKOFF_CEILING_MS, BACKOFF_FLOOR_MS * 2 ** Math.min(Math.max(0, failures - 1), 30));

/**
 * The same rule as parseIsoStrict in scripts/graph-store-backup-watch.mjs (kept local so the publisher does not
 * load the backup modules): a full date and time, Z or ±hh:mm, and a real day of a real month. NaN otherwise.
 */
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?(Z|([+-])(\d{2}):(\d{2}))$/;
export function parseIsoStrict(s) {
  if (typeof s !== 'string') return NaN;
  const m = ISO_RE.exec(s);
  if (!m) return NaN;
  const [y, mo, d, h, mi, se] = [m[1], m[2], m[3], m[4], m[5], m[6]].map(Number);
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || se > 59) return NaN;
  const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (d > dim) return NaN;
  if (m[8] !== 'Z' && (Number(m[10]) > 23 || Number(m[11]) > 59)) return NaN;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : NaN;
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The persisted state, read from a previous status file. Anything malformed is dropped, never trusted. */
export function stateFromStatus(prev) {
  const state = { backoff: {}, firstSeenScan: {}, scanCount: 0 };
  if (!isPlainObject(prev)) return state;
  if (Number.isSafeInteger(prev.scanCount) && prev.scanCount >= 0) state.scanCount = prev.scanCount;
  if (isPlainObject(prev.backoff)) {
    for (const [id, b] of Object.entries(prev.backoff)) {
      if (!isPlainObject(b) || !Number.isFinite(Date.parse(b.nextAttemptAt))) continue;
      const failures = Number.isSafeInteger(b.failures) && b.failures >= 1 ? b.failures : 1;
      state.backoff[id] = { ...b, failures };
    }
  }
  if (isPlainObject(prev.firstSeenScan)) {
    for (const [id, n] of Object.entries(prev.firstSeenScan)) {
      if (Number.isSafeInteger(n) && n >= 0 && n <= state.scanCount) state.firstSeenScan[id] = n;
    }
  }
  return state;
}

/** #1775 — the audit's schedule and last results, read back from the status file so --once runs keep them. */
export function auditFromStatus(prev) {
  const ms = (v) => { const t = Date.parse(v); return typeof v === 'string' && Number.isFinite(t) ? t : null; };
  const num = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
  const p = isPlainObject(prev) ? prev : {};
  const str = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);
  return {
    lastAuditAt: ms(p.lastAuditAt), lastAuditAttemptAt: ms(p.lastAuditAttemptAt),
    // carried only as LAST KNOWN: a run whose scan fails must never present these as current (see tick)
    lastKnownPendingCount: num(p.lastKnownPendingCount), lastKnownPendingAt: str(p.lastKnownPendingAt),
    counts: { pendingCount: num(p.pendingCount), oldestPendingAt: typeof p.oldestPendingAt === 'string' ? p.oldestPendingAt : null,
      pendingObservedAt: str(p.pendingObservedAt),
      blockedCount: num(p.blockedCount), auditIntegrityFailures: num(p.auditIntegrityFailures) },
  };
}

function readPrevStatus(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function parseArgs(argv) {
  const out = { once: false, batch: 50, scanEveryMs: 5000, auditEveryMs: 60000, nowMs: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    if (a === '--board') out.board = val().replace(/\/$/, '');
    else if (a === '--key-file') out.keyFile = val();
    else if (a === '--status') out.status = val();
    else if (a === '--once') out.once = true;
    else if (a === '--batch') out.batch = Number(val());
    else if (a === '--scan-every-ms') out.scanEveryMs = Number(val());
    else if (a === '--audit-every-ms') { out.auditEveryMs = Number(val()); out.auditEverySet = true; }
    else if (a === '--now') {
      const v = val();
      out.nowMs = parseIsoStrict(v);
      if (!Number.isFinite(out.nowMs)) throw new Error(`--now must be a full, calendar-valid ISO-8601 timestamp with a zone: ${JSON.stringify(v)}`);
    }
    else throw new Error(`unknown argument ${a}`);
  }
  if (out.nowMs !== null && !out.once) throw new Error('--now requires --once (a fixed instant would freeze every backoff in the loop)');
  if (!out.board || !out.keyFile || !out.status) throw new Error('--board, --key-file and --status are required');
  if (!Number.isInteger(out.batch) || out.batch < 1) throw new Error('--batch must be a positive integer');
  if (!Number.isSafeInteger(out.auditEveryMs) || out.auditEveryMs < 0) throw new Error('--audit-every-ms must be a non-negative integer');
  return out;
}

function makeClient(board, key) {
  return async function call(method, route) {
    let res;
    try {
      res = await fetch(`${board}${route}`, {
        method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        ...(method === 'POST' ? { body: '{}' } : {}), signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      throw new Error(`board unreachable: ${method} ${route}: ${e?.cause?.code || e?.name || e?.message || e}`);
    }
    const text = await res.text();
    let body = null; try { body = text ? JSON.parse(text) : null; } catch { /* not json */ }
    return { status: res.status, body };
  };
}

async function readOutbox(call, query = '') {
  const r = await call('GET', `/api/outbox${query}`);
  if (r.status !== 200 || !r.body || !Array.isArray(r.body.entries) || !Array.isArray(r.body.origins)) {
    throw new Error(`GET /api/outbox${query}: HTTP ${r.status}`);
  }
  return r.body;
}

/**
 * One scan. Throws ONLY when the pending listing can't be obtained; every per-entry failure is recorded in the
 * returned counts and in `state` (mutated), and the scan goes on to the next entry.
 */
export async function scan(call, batch, state, nowMs) {
  const { entries } = await readOutbox(call, '?status=pending');
  const observedAt = new Date().toISOString();   // wall clock, never --now: this stamps an observation, not a backoff decision
  const listedPending = entries.filter((e) => e && e.status === 'pending');
  const pending = entries.filter((e) => e && typeof e.obligationId === 'string');
  const pendingIds = new Set(pending.map((e) => e.obligationId));
  // An entry that is no longer pending (published, blocked, gone) leaves the state.
  for (const id of Object.keys(state.backoff)) if (!pendingIds.has(id)) delete state.backoff[id];
  for (const id of Object.keys(state.firstSeenScan)) if (!pendingIds.has(id)) delete state.firstSeenScan[id];
  state.scanCount += 1;
  for (const id of pendingIds) if (!(id in state.firstSeenScan)) state.firstSeenScan[id] = state.scanCount;

  const byAge = oldestFirst(pending);
  const rank = new Map(byAge.map((e, i) => [e.obligationId, i]));
  const ordered = byAge.sort((a, b) => (state.firstSeenScan[a.obligationId] - state.firstSeenScan[b.obligationId])
    || (rank.get(a.obligationId) - rank.get(b.obligationId)));

  // #1775 — the pending counts come from THIS filtered read; the unfiltered survey is the audit's alone
  const counts = { attempted: 0, deferred: 0, publishErrors: 0, lastError: null };
  const settled = new Set();
  const settle = (id) => { delete state.backoff[id]; delete state.firstSeenScan[id]; settled.add(id); };
  const fail = (id, reason, isError) => {
    const failures = (state.backoff[id]?.failures ?? 0) + 1;
    state.backoff[id] = {
      nextAttemptAt: new Date(nowMs + backoffWindowMs(failures)).toISOString(),
      failures, lastFailedAt: new Date(nowMs).toISOString(), reason,
    };
    if (isError) { counts.publishErrors += 1; counts.lastError = `publish ${id}: ${reason}`; }
  };

  for (const e of ordered) {
    const id = e.obligationId;
    const b = state.backoff[id];
    if (b && nowMs < Date.parse(b.nextAttemptAt)) { counts.deferred += 1; continue; }
    if (counts.attempted >= batch) continue;
    counts.attempted += 1;
    let r;
    try { r = await call('POST', `/api/outbox/${encodeURIComponent(id)}/publish`); } catch (err) {
      fail(id, String(err?.message || err), true); continue;
    }
    if (r.status === 404) { settle(id); continue; }   // gone since the read: nothing to do
    if (r.status >= 500) { fail(id, `HTTP ${r.status}`, true); continue; }
    const outcome = r.body && typeof r.body.status === 'string' ? r.body.status : null;
    if (outcome === 'published' || outcome === 'blocked' || outcome === 'retired') { settle(id); continue; }
    // #1749 A8 — a HELD obligation is never dispatched: logged by name, backed off like a pending, and not an error
    if (outcome === 'pending' && r.body.code === 'DISPATCH_HELD') {
      console.error(`announce-publisher: ${id} DISPATCH_HELD: held after a restore; not dispatched (only an executor --dispose-obligation settles it)`);
      fail(id, 'DISPATCH_HELD', false); continue;
    }
    // #1629 s3 — an integrity fault is an ERROR, so it is reported (stderr, lastError); a plain pending is just a retry
    if (outcome === 'pending') { fail(id, `pending${r.body.reason ? `: ${r.body.reason}` : ''}`, r.body.integrity === true); continue; }
    fail(id, `HTTP ${r.status}: unparseable answer`, true);
  }
  // #1775 — THIS SCAN'S OBSERVED REMAINDER: every pending entry the listing returned, minus the ones this scan settled.
  // A malformed entry (no string obligationId) is never attempted and so always remains, visible in the count (A5).
  // It is an observation stamped observedAt, not the board's pending count: other writers act concurrently.
  const remainder = listedPending.filter((e) => !(typeof e.obligationId === 'string' && settled.has(e.obligationId)));
  counts.pendingCount = remainder.length;
  counts.oldestPendingAt = remainder.length ? (oldestFirst(remainder)[0].payload?.occurredAt ?? null) : null;
  counts.pendingObservedAt = observedAt;
  return counts;
}

/**
 * The audit and the counts only it can see (blocked, integrity failures), from ONE read of the board's outbox SUMMARY
 * (#1751). It used to read the whole unfiltered outbox, which on an executor-owned board validates every stored origin:
 * ~8.5k executor calls a run, ~1.2 M a day at a 10-minute cadence. The summary does the structural audit in a few
 * queries and deep-checks only the origins still pending.
 */
async function survey(call) {
  const r = await call('GET', '/api/outbox/summary');
  const s = r.body;
  if (r.status !== 200 || !s || typeof s.counts?.byStatus !== 'object' || !Number.isSafeInteger(s.integrityFailures)) {
    throw new Error(`GET /api/outbox/summary: HTTP ${r.status}`);
  }
  // #1775: no pending counts here. Those are the scan's alone (its observed remainder), so the audit has nothing that
  // could overwrite them (review post 49004: an Object.assign of this result used to replace the scan's numbers).
  return {
    blockedCount: s.counts.byStatus.blocked ?? 0,
    auditIntegrityFailures: s.integrityFailures,
  };
}

function writeStatus(file, status) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(status, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

async function tick(opts, call, mem, { doScan, doAudit }) {
  // #1775 — the scan and the audit fail SEPARATELY. A failed audit (the unfiltered survey reads every imported origin,
  // one executor read each) never undoes or delays a scan, and the survey runs only when the audit is DUE, never as a
  // side effect of every scan: before this, each --once run did the whole survey (about 10k executor calls a burst).
  let scanFatal = null, auditFatal = null;
  let scanCounts = mem.scanCounts;
  if (doScan) {
    try {
      scanCounts = null;
      const nowMs = opts.nowMs ?? Date.now();
      scanCounts = await scan(call, opts.batch, mem.state, nowMs);
      mem.lastScanCompletedAt = new Date().toISOString(); mem.lastScanAt = Date.now();
      mem.counts.pendingCount = scanCounts.pendingCount;
      mem.counts.oldestPendingAt = scanCounts.oldestPendingAt;
      mem.counts.pendingObservedAt = scanCounts.pendingObservedAt;
      mem.lastKnownPendingCount = scanCounts.pendingCount;
      mem.lastKnownPendingAt = scanCounts.pendingObservedAt;
    } catch (e) {
      scanFatal = String(e?.message || e);
      // UNKNOWN, never the carried number beside a fresh checkedAt; the last known value stays in its own fields
      mem.counts.pendingCount = null; mem.counts.oldestPendingAt = null; mem.counts.pendingObservedAt = null;
    }
  }
  if (doAudit) {
    mem.lastAuditAttemptAt = Date.now();   // an audit that fails is not retried on every loop tick
    try {
      const s = await survey(call);
      // the survey reads AFTER the scan; it owns only the counts the scan cannot see (review finding 1, post 48336)
      mem.counts.blockedCount = s.blockedCount;
      mem.counts.auditIntegrityFailures = s.auditIntegrityFailures;
      mem.lastAuditAt = mem.lastAuditAttemptAt;
    } catch (e) {
      auditFatal = `audit: ${String(e?.message || e)}`;
    }
  }
  const fatal = scanFatal ?? auditFatal;
  mem.scanCounts = scanCounts;
  const lastError = fatal ?? scanCounts?.lastError ?? null;
  const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());
  writeStatus(opts.status, {
    checkedAt: new Date().toISOString(),
    lastScanCompletedAt: mem.lastScanCompletedAt,
    pendingCount: mem.counts.pendingCount,
    oldestPendingAt: mem.counts.oldestPendingAt,
    pendingObservedAt: mem.counts.pendingObservedAt,
    lastKnownPendingCount: mem.lastKnownPendingCount,
    lastKnownPendingAt: mem.lastKnownPendingAt,
    blockedCount: mem.counts.blockedCount,
    lastError,
    auditIntegrityFailures: mem.counts.auditIntegrityFailures,
    lastAuditAt: iso(mem.lastAuditAt),
    lastAuditAttemptAt: iso(mem.lastAuditAttemptAt),
    attempted: scanCounts?.attempted ?? null,
    deferred: scanCounts?.deferred ?? null,
    publishErrors: scanCounts?.publishErrors ?? null,
    backoff: mem.state.backoff,
    firstSeenScan: mem.state.firstSeenScan,
    scanCount: mem.state.scanCount,
  });
  return { fatal, lastError, scanFatal };
}

async function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) { console.error(`announce-publisher: ${e.message}`); return 2; }
  const prev = readPrevStatus(opts.status);
  const mem = { lastScanAt: null, lastScanCompletedAt: null, scanCounts: null, state: stateFromStatus(prev), ...auditFromStatus(prev) };
  let key;
  try { key = fs.readFileSync(opts.keyFile, 'utf8').trim(); } catch (e) {
    const msg = `key file unreadable: ${e.code || e.message}`;
    try { writeStatus(opts.status, { checkedAt: new Date().toISOString(), lastScanCompletedAt: null, pendingCount: null, oldestPendingAt: null, pendingObservedAt: null,
      lastKnownPendingCount: mem.lastKnownPendingCount, lastKnownPendingAt: mem.lastKnownPendingAt, blockedCount: null, lastError: msg, auditIntegrityFailures: null,
      attempted: null, deferred: null, publishErrors: null, backoff: mem.state.backoff, firstSeenScan: mem.state.firstSeenScan, scanCount: mem.state.scanCount }); } catch { /* nowhere to say it */ }
    console.error(`announce-publisher: ${msg}`);
    return 2;
  }
  const call = makeClient(opts.board, key);
  if (opts.once) {
    // #1775 — one scan always; the audit only when --audit-every-ms has passed since the last attempt (from the status file)
    // without the flag, --once audits on every run, as it always has: the schedule is an explicit opt-in
    const audit = !opts.auditEverySet || nextActions({ nowMs: Date.now(), lastScanAt: null, lastAuditAt: mem.lastAuditAttemptAt, scanEveryMs: opts.scanEveryMs, auditEveryMs: opts.auditEveryMs }).audit;
    const { fatal, lastError } = await tick(opts, call, mem, { doScan: true, doAudit: audit });
    if (lastError) console.error(`announce-publisher: ${lastError}`);
    return fatal ? 1 : 0;
  }
  for (;;) {
    const due = nextActions({ nowMs: Date.now(), lastScanAt: mem.lastScanAt, lastAuditAt: mem.lastAuditAttemptAt, scanEveryMs: opts.scanEveryMs, auditEveryMs: opts.auditEveryMs });
    if (due.scan || due.audit) {
      const { lastError, scanFatal } = await tick(opts, call, mem, { doScan: due.scan, doAudit: due.audit });
      if (lastError) console.error(`${new Date().toISOString()} announce-publisher: ${lastError}`);
      if (scanFatal) mem.lastScanAt = Date.now();   // #1775 — only a failed SCAN waits a scan interval; a failed audit never moves it
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(`announce-publisher: ${e?.stack || e}`); process.exit(1); });
}
