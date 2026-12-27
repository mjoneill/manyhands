/**
 * #2713 — THE EXTRACTOR KEEPS READING WHEN ITS FIRST PROVIDER IS OUT: one call that the first provider refuses because
 * its plan or credit is used up, or because it is down, is made on the backup instead.
 *
 * 2026-12-27 00:13:41Z: an `/extract` of a file failed with "provider failures 2" and saved nothing, most likely because
 * the first provider's plan was used up until the next day. The owner asked for a first choice with a backup behind it.
 *
 * The switching rule is NOT copied here: it is #2695's, `backupDecision` / `primaryDue` in core/backup-model.mjs, the one a
 * guest seat uses. So a short "busy" wait is waited out, a used-up plan or a provider that is down goes to the backup, a
 * bad request or a refused key never switches (switching would hide a fault that is ours), and while on the backup the
 * first provider is tried again at most once an hour, or at once when its own stated reset time has passed.
 *
 * This is a model client with the same contract as the one it wraps: `send(body) → { status, json, stopReason, finished }`,
 * a thrown error for a call that never got an answer. A call the first provider ANSWERED is never sent again, whatever it
 * said: only a failure the rule names goes to the backup, and only that one call.
 *
 * What ran is recorded on every call (`calls`), so a run can say which model actually answered (done-when 3) and, when both
 * fail, why each one did, in plain words (done-when 2). The episode (on the backup since when, and why) lives in a small
 * store the caller gives, so the once-an-hour rule holds across the service's ticks.
 */
import { backupDecision, primaryDue } from './backup-model.mjs';
import { ModelRefusedError } from './model-adapter.mjs';

/** Plain words for a failure the rule does not switch on: what the person reading the post can act on. */
export function plainFailure(err) {
  if (!err) return 'it gave no answer';
  if (err.code === 'REFUSED') {
    const s = err.status;
    if (s === 401 || s === 403) return `it refused the key (${s})`;
    if (s === 404 || s === 410) return `it does not have this model (${s})`;
    if (s === 400 || s === 422) return `it refused the request as malformed (${s})`;
    if (s === 429) return 'it was too busy';
    if (s >= 500) return `it failed on its side (${s})`;
    return `it refused (${s})`;
  }
  if (err.code === 'EXTRACT_TIMEOUT') return 'it did not answer in time';
  const code = typeof err?.cause?.code === 'string' ? err.cause.code : (typeof err?.code === 'string' ? err.code : null);
  return code ? `the call failed (${code})` : 'the call failed';
}

/**
 * The words for any failure, the first model's or the backup's: the rule's own when it names one ("its credit is used up",
 * "its plan is used up", "its provider could not be reached"), plain words otherwise. Review of 673121f6: the backup's
 * failures read "it refused (402)" and "it was too busy" while the first model's said what was wrong.
 */
const wordsFor = (err, t) => { const d = backupDecision(err, t); return d.use ? d.why : plainFailure(err); };

/** A non-200 answer, in the shape the rule reads: the status, and the provider's own words where the adapter kept them. */
const refusalOf = (r) => new ModelRefusedError(r.status, `http ${r.status}`, typeof r.errorText === 'string' ? r.errorText : '');

/**
 * @param {{ primary: {key: string, model: {send: Function}}, backup: {key: string, model: {send: Function}},
 *           episodes?: {load: () => object|null, save: (e: object|null) => void}, now?: () => number,
 *           log?: (line: string) => void }} p
 */
export function createBackupModel({ primary, backup, episodes = null, now = () => Date.now(), log = () => {} }) {
  for (const [name, v] of [['primary', primary], ['backup', backup]]) {
    if (!v?.key || typeof v?.model?.send !== 'function') throw new Error(`createBackupModel needs ${name}: { key, model }`);
  }
  let episode = null;
  try { episode = episodes?.load?.() ?? null; } catch (e) { log(`#2713: the backup episode could not be read (${e?.message ?? e}); starting on the first choice`); }
  const save = () => { try { episodes?.save?.(episode); } catch (e) { log(`#2713: the backup episode could not be saved (${e?.message ?? e})`); } };
  /** every call this client made: `{ key, ok, why }`; `ok` = an HTTP 200 came back from that model */
  const calls = [];

  async function viaBackup(body, t) {
    let r;
    try { r = await backup.model.send(body); } catch (e) { calls.push({ key: backup.key, ok: false, why: wordsFor(e, t) }); throw e; }
    calls.push(r?.status === 200 ? { key: backup.key, ok: true } : { key: backup.key, ok: false, why: wordsFor(refusalOf(r ?? { status: 0 }), t) });
    return r;
  }

  async function send(body) {
    const t = now();
    // not asked inside the hour: the call log still says why, so a later run's post names both models (review of 673121f6)
    if (episode && !primaryDue(episode, t)) { calls.push({ key: primary.key, ok: false, why: episode.why, notAsked: true }); return viaBackup(body, t); }
    if (episode) { episode = { ...episode, lastPrimaryTryAt: new Date(t).toISOString() }; save(); }
    let r = null; let err = null;
    try { r = await primary.model.send(body); } catch (e) { err = e; }
    if (!err && r?.status === 200) {
      calls.push({ key: primary.key, ok: true });
      if (episode) { log(`#2713: ${primary.key} answered again; back on it (it was out since ${episode.since}: ${episode.why})`); episode = null; save(); }
      return r;
    }
    const failure = err ?? refusalOf(r ?? { status: 0 });
    const d = backupDecision(failure, t);
    calls.push({ key: primary.key, ok: false, why: d.use ? d.why : plainFailure(failure) });
    if (!d.use) { if (err) throw err; return r; }
    if (!episode) log(`#2713: ${primary.key} is out (${d.why}); reading on ${backup.key}`);
    episode = { since: episode?.since ?? new Date(t).toISOString(), why: d.why, resetAround: d.resetAround ?? null, lastPrimaryTryAt: new Date(t).toISOString() };
    save();
    return viaBackup(body, t);
  }

  return { send, calls, primaryKey: primary.key, backupKey: backup.key, onBackup: () => episode !== null };
}

/**
 * What a run's calls say about the models, for its posts: `{ answered: [key…], failed: [{key, why}…] }`. A key that answered
 * at least once is in `answered`; a key that never answered is in `failed`, with the words of its LAST failure.
 */
export function modelsOfCalls(calls) {
  const answered = []; const lastWhy = new Map();
  for (const c of calls ?? []) {
    if (c.ok) { if (!answered.includes(c.key)) answered.push(c.key); } else lastWhy.set(c.key, c.why ?? 'it gave no answer');
  }
  const failed = [...lastWhy].filter(([k]) => !answered.includes(k)).map(([key, why]) => ({ key, why }));
  return { answered, failed };
}

/** The episode store: one small JSON file beside the service's state. A missing file is "on the first choice". */
export function fileEpisodes(fs, file) {
  return {
    load() { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e?.code === 'ENOENT') return null; throw e; } },
    save(e) {
      if (e === null) { try { fs.unlinkSync(file); } catch (x) { if (x?.code !== 'ENOENT') throw x; } return; }
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(e), { mode: 0o600 });
      fs.renameSync(tmp, file);
    },
  };
}
