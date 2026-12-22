/**
 * #2539 — is there a recent backup of the graph store? Asked by the REST server itself, about the backups FOLDER.
 *
 * From 2026-12-19 to 12-22 the scheduled backup, its monitor and its watcher all started, did nothing and exited 0,
 * because one guard was wrong in every script. So this check shares nothing with them: it is imported code on the
 * server's own timer (no script to start, no launchd job), it reads no log, status file or exit code, and it has its own
 * reader of the folder. The server being down is the one thing it cannot report.
 *
 * A GOOD COPY is a directory named exactly graph-store-<YYYYMMDDTHHMMSSZ> (the backup job gives a copy that name only
 * after its full verify passed; one being written is *.partial and one that failed is *-UNVERIFIED) whose manifest lists
 * files that are all present at their recorded sizes. Its age is taken from the name. A stamp in the future is not
 * evidence of a recent backup and is ignored.
 *
 * NOT SET IS A WARNING. A check that is quiet because nobody configured it is the same failure again, so a server with a
 * graph store and no folder configured warns like any other trouble; only the word `off` turns the check off, and
 * /api/health says so.
 */
import fs from 'node:fs';
import path from 'node:path';

const MIN = 60_000, H = 60 * MIN;
export const MAX_AGE_MS = 5 * H;       // the backup job runs every 4 hours
export const REMIND_MS = 12 * H;
export const FUTURE_SLACK_MS = 5 * MIN;
const COPY = /^graph-store-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/;

/** The good copies in `dir`, newest first: [{ name, atMs }]. Throws when the folder itself cannot be read. */
export function goodCopies(dir, nowMs = Date.now()) {
  const named = [];
  for (const name of fs.readdirSync(dir)) {
    const m = COPY.exec(name);
    if (!m) continue;
    const atMs = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    if (atMs <= nowMs + FUTURE_SLACK_MS) named.push({ name, atMs });
  }
  return named.sort((a, b) => b.atMs - a.atMs).filter(({ name }) => {
    try {
      const at = path.join(dir, name);
      if (!fs.lstatSync(at).isDirectory()) return false;
      const { files } = JSON.parse(fs.readFileSync(path.join(at, 'backup-manifest.json'), 'utf8'));
      return Array.isArray(files) && files.length > 0 && files.every((f) => fs.statSync(path.join(at, f.name)).size === f.size);
    } catch { return false; }
  });
}

const hours = (ms) => `${(ms / H).toFixed(1)} hours`;

/** { verdict: OK | STALE | NO-COPY | UNREADABLE | NOT-SET | OFF, alert, newest, ageMs, say }. `say` is for a person. */
export function assessBackups({ dir, nowMs = Date.now(), maxAgeMs = MAX_AGE_MS }) {
  const no = (verdict, say, alert = true) => ({ verdict, alert, newest: null, ageMs: null, say });
  if (dir === 'off') return no('OFF', 'the backup check is turned off (SCRUM_BACKUP_WATCH_DIR=off)', false);
  if (!dir) return no('NOT-SET', 'nobody is checking the database backups: SCRUM_BACKUP_WATCH_DIR is not set. Set it to the folder the backups are written to, or to "off" if you do not want the check');
  let copies;
  try { copies = goodCopies(dir, nowMs); } catch (e) { return no('UNREADABLE', `the backups folder cannot be read (${e.code || 'error'})`); }
  if (!copies.length) return no('NO-COPY', 'there is no good database backup in the backups folder');
  const { name, atMs } = copies[0];
  const ageMs = Math.max(0, nowMs - atMs);
  const old = ageMs > maxAgeMs;
  return { verdict: old ? 'STALE' : 'OK', alert: old, newest: name, ageMs, say: `the newest good database backup is ${hours(ageMs)} old (${name})${old ? `; one is due every 4 hours` : ''}` };
}

/**
 * The watch: tick() assesses, and posts when trouble starts, every remindMs while it lasts, and once when it ends.
 * post(body, requestId) resolves true only when the board stored the post. What was decided is written to stateFile
 * BEFORE it is sent, with a requestId that stays the same on every retry, so a failed post is tried again on the next
 * tick and a restart in the middle neither loses a post nor sends one twice.
 */
export function createBackupAgeWatch({ dir, stateFile, post, now = Date.now, maxAgeMs = MAX_AGE_MS, remindMs = REMIND_MS, log = (m) => console.error(m) }) {
  let state = null, last = null, running = false;
  const load = () => {
    try { const s = JSON.parse(fs.readFileSync(stateFile, 'utf8')); if (s && typeof s === 'object') return s; } catch { /* first run, or unreadable: start again */ }
    return {};
  };
  const save = () => {
    try { fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(state)); fs.renameSync(`${stateFile}.tmp`, stateFile); }
    catch (e) { log(`#2539 backup check: its state could not be saved (${e.code || e.message}); a restart may repeat a post`); }
  };
  async function tick() {
    if (running) return last;
    running = true;
    try {
      const at = now();
      const a = assessBackups({ dir, nowMs: at, maxAgeMs });
      last = { ...a, checkedAt: new Date(at).toISOString() };
      state ??= load();
      const queue = (kind, body) => { state.pending = { requestId: `backup-age-${state.openedAt}-${kind}`, body }; save(); };
      if (!state.pending) {
        if (a.alert && !state.openedAt) { state = { openedAt: at, lastAt: at }; queue('open', `⚠️ Database backups need a look: ${a.say}. (#2539)`); }
        else if (a.alert && at - state.lastAt >= remindMs) { state.lastAt = at; queue(`remind-${at}`, `⚠️ Database backups still need a look, ${hours(at - state.openedAt)} on: ${a.say}. (#2539)`); }
        else if (!a.alert && state.openedAt) { queue('close', `✅ Database backups are ${a.verdict === 'OFF' ? 'no longer checked' : 'fine again'}: ${a.say}. (#2539)`); state.closing = true; save(); }
      }
      if (state.pending) {
        let sent = false;
        try { sent = (await post(state.pending.body, state.pending.requestId)) === true; } catch { sent = false; }
        if (sent) { if (state.closing) state = {}; else delete state.pending; save(); }
        else log('#2539 backup check: its post was not stored; it will be tried again');
      }
      return last;
    } finally { running = false; }
  }
  /** For /api/health: no folder path, only what was found. */
  const status = () => (last ? { verdict: last.verdict, newest: last.newest, ageMinutes: last.ageMs === null ? null : Math.round(last.ageMs / MIN), checkedAt: last.checkedAt } : { verdict: 'NOT-CHECKED-YET' });
  return { tick, status };
}
