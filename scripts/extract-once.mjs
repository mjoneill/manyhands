#!/usr/bin/env node
/**
 * #1810 — the knowledge-extraction service, ONE TICK per launch. launchd runs this on an interval in guestwake's
 * shape (scripts/launchd/com.scrumboard.extractor.plist.template): the OpenRouter key arrives in the ENVIRONMENT,
 * loaded from the Keychain by the job's own shell line, and nothing here reads it from a file or prints it.
 *
 * A tick: read the commons posts since the cursor, find https links shared by people in posts that ASK for a read (#2374:
 * the post starts with `/extract`; a bare link is never read), and for each new URL fetch the
 * bytes, keep them on disk, and run the extraction as a checkpointed LangGraph job (core/knowledge-extraction.mjs);
 * the job's assertions reach the graph as quoted reifiers, its run record reaches the board, every model call lands
 * in the ledger. Then print one JSON summary on stdout and exit 0. Any failure to START prints one line on stderr
 * naming what is missing (a variable's NAME, never a value) and exits 2, before any network call.
 *
 * #1852: a run that published is then LINKED to our cards (the board's own meaning search, no paid call), and its finish
 * post shows the strongest proposed links. The threshold is read from the tracked knowledge-linking.json at the repo root,
 * never from this environment, and it has no default: a missing or refused file means the run is not linked and the post
 * says so. Linking never fails a run. A run whose search or graph did not answer is tried again by the next ticks (three
 * tries in all, at most two retries per tick): it waits in the state file as `pendingLinks`, and ends with one follow-up
 * post, its links or one line saying they were not made. The JSON line carries `linkRetries` and `pendingLinks`.
 * scripts/link-run.mjs links a run by hand.
 *
 * #2396: `--resume <jobId>` resumes ONE job by hand instead of running a tick: a pending or dropped job (or one in neither
 * list that has a checkpoint) whose checkpoint stops before `publish`. It makes NO model call, and refuses a job whose
 * checkpoint is earlier or that already finished. Stop the launchd job first, so a tick does not resume the same job at once
 * (the publish survives that, #2396 C5, but two finish posts would follow).
 *
 * A link is extracted once. If its job FAILED, a sharer posts `/extract re-run <the link>` (the command, #2374), and the
 * next tick makes one fresh attempt (job id `.r1`, then `.r2`, at most 3) whose summary names the failed run (#1841).
 * A PARTIAL job is re-run the same way, ONCE: that re-run closes the chain whatever it ends, failed included (#1900).
 * A link whose job COMPLETED is never re-run. #2374 slice 2: `/extract` and 📚 default to teach (a Planned research card
 * asking for concept-first teaching for the configured audience, default "the board's owner"); `--teach` is the same,
 * `--visual` adds the configured visual items (diagrams, timelines and concept maps), `--graph` extracts only (graph only,
 * as asked), and `--open` is refused as not available yet. Flags may come before or after the link and on a re-run. Card
 * work is idempotent by the original source job id and survives restarts/retries, with a bounded retry count; a permanent
 * 4xx refusal drops it and says so in the one result post.
 *
 * Environment (names, no values):
 *   OPENROUTER_API_KEY            the key, from the Keychain via the plist      (required, checked FIRST)
 *   SCRUM_EXTRACT_API_KEY_ENV     #2395: names ANOTHER variable to hold the key  (default OPENROUTER_API_KEY; must match
 *                                 the model record's apiKeyRef, or the run is refused before any provider call)
 *   SCRUM_BOARD_URL               REST                                           (default http://127.0.0.1:3141)
 *   SCRUM_SEAT_TOKEN_FILE         this seat's bearer token, one line             (required)
 *   SCRUM_GRAPH_EXECUTOR_URL      the graph executor                             (required)
 *   SCRUM_GRAPH_DATASET_ID        its dataset id                                 (required)
 *   SCRUM_EXTRACT_STATE_FILE      the cursor and its family (commit on a graph-served board, seq on a document-served
 *                                 one; chosen by asking the board). ABSENT on a fresh install: the first tick begins
 *                                 at the head and reads nothing older. Never seed it with "start" (#1837).   (required)
 *   SCRUM_EXTRACT_SOURCES_DIR     where fetched bytes are kept                   (required)
 *   SCRUM_EXTRACT_MODEL_KEY       the registry key of the model to run           (default deepseek-v4-flash, the owner's choice in 49176)
 *   SCRUM_EXTRACT_BACKUP_MODEL_KEY  #2713: the registry key of a BACKUP model      (unset = no backup). A call the first model's
 *                                 provider refuses as used up or down is made on it, by #2695's rule (core/backup-model.mjs);
 *                                 the first model is tried again at most hourly. The episode lives beside the state file.
 *   SCRUM_EXTRACT_BACKUP_API_KEY_ENV  the variable that holds the BACKUP's key     (default OPENROUTER_API_KEY; must match the
 *                                 backup record's apiKeyRef, and must be set when a backup is: checked before any call)
 *   SCRUM_EXTRACT_PROMPT          the extraction prompt text                     (default below)
 *   SCRUM_EXTRACT_SHARERS         comma-separated authors whose links become jobs (required: the PO's ruling, 51192 — the owner's
 *                                 shares, not seats' links; the roster cannot tell a person from a seat, so this is configuration)
 *   SCRUM_EXTRACT_YTDLP           the yt-dlp binary that reads a video's captions (default yt-dlp on PATH; #2256)
 *   SCRUM_EXTRACT_TIMEOUT_MS      one model call's deadline, request and body (default 900000: above the slowest successful call, 683 s; #2259)
 *   SCRUM_EXTRACT_WINDOW_CONCURRENCY  how many windows of one source are extracted at once (default 4; 1 = one at a time; #2273)
 *   SCRUM_EXTRACT_REASONING       the model's reasoning on every call but a failed window's retry, which always has it off:
 *                                 default (send nothing), off, or budget:<n> tokens (a hint to this model, not a bound; #2276)
 *   SCRUM_EXTRACT_ALLOW_HTTP_SOURCES=1     accept http:// links too          (tests on loopback only; never set in production)
 *   SCRUM_EXTRACT_ALLOW_PRIVATE_SOURCES=1  accept loopback/private hosts     (tests on loopback only; never set in production)
 *   SCRUM_EXTRACT_REPORTS=0       do NOT post run reports to the commons (#1862; default: a start and an end post per run)
 *   SCRUM_EXTRACT_TEACHING_AUDIENCE  who concept-first teaching is for, named in the research card, valid-forms reply and
 *                                 result post (default: the board's owner). Never printed in an error.
 */
import '../core/private-umask.mjs';   // #2531 slice C — first, so files this job creates are owner-only
import fs from 'node:fs';
import { createGraphClient } from '../core/graph-client.mjs';
import { createExtractor, extractorRegistry, DEFAULT_PROMPT } from '../core/knowledge-extraction.mjs';
import { createRestBoard, createOpenRouterModel, extractTimeoutMs, extractWindowConcurrency, extractReasoning, extractApiKeyEnv, checkKeyForRecord, extractBackupConfig, modelIriFor } from '../core/knowledge-extraction-adapters.mjs';
import { createBackupModel, fileEpisodes } from '../core/extract-backup-model.mjs';
import { createIntake } from '../core/knowledge-extraction-intake.mjs';
import { DEFAULT_TEACHING_AUDIENCE, teachingAudienceText } from '../core/extract-command.mjs';
import { createSourceFetcher } from '../core/knowledge-extraction-sources.mjs';
import { createAnnouncer, fullReadingCheck } from '../core/knowledge-extraction-report.mjs';
import { createRunLinker } from '../core/knowledge-linking-supply.mjs';

const ACTOR = 'extractor';

function need(name, hint) {
  const v = process.env[name];
  if (typeof v !== 'string' || !v.trim()) {
    console.error(`extract-once: ${name} is not set${hint ? `. ${hint}` : ''}`);
    process.exit(2);
  }
  return v.trim();
}

// ⛔ FIRST, before any network: the key. Its NAME is the only thing ever written anywhere.
// #2395: OPENROUTER_API_KEY unless SCRUM_EXTRACT_API_KEY_ENV names the variable the model record's apiKeyRef names
let KEY_ENV; try { KEY_ENV = extractApiKeyEnv(); } catch (e) { console.error(`extract-once: ${e.message}`); process.exit(2); }
const apiKey = need(KEY_ENV, `The launchd job loads it from the Keychain into the environment (security find-generic-password -s ${KEY_ENV} -w); nothing reads it from a file.`);
const BOARD = (process.env.SCRUM_BOARD_URL || 'http://127.0.0.1:3141').replace(/\/$/, '');
const tokenFile = need('SCRUM_SEAT_TOKEN_FILE', 'The seat\'s bearer token, one line.');
const EXEC_URL = need('SCRUM_GRAPH_EXECUTOR_URL');
const DATASET = need('SCRUM_GRAPH_DATASET_ID');
const STATE_FILE = need('SCRUM_EXTRACT_STATE_FILE');
const SOURCES_DIR = need('SCRUM_EXTRACT_SOURCES_DIR');
const MODEL_KEY = (process.env.SCRUM_EXTRACT_MODEL_KEY || 'deepseek-v4-flash').trim();
// #2713: the backup and ITS key, both before any network call, like the first key
let BACKUP; try { BACKUP = extractBackupConfig(process.env, MODEL_KEY); } catch (e) { console.error(`extract-once: ${e.message}`); process.exit(2); }
const backupApiKey = BACKUP ? need(BACKUP.keyEnv, `The backup model ${BACKUP.modelKey} takes its key from ${BACKUP.keyEnv}; the launchd job loads it from the Keychain (security find-generic-password -s ${BACKUP.keyEnv} -w).`) : null;
const PROMPT = process.env.SCRUM_EXTRACT_PROMPT || DEFAULT_PROMPT;
const ALLOW_HTTP = process.env.SCRUM_EXTRACT_ALLOW_HTTP_SOURCES === '1';
const ALLOW_PRIVATE = process.env.SCRUM_EXTRACT_ALLOW_PRIVATE_SOURCES === '1';
const SHARERS = new Set(need('SCRUM_EXTRACT_SHARERS', 'Comma-separated authors whose shared links become jobs (the owner\'s key). Nothing runs for nobody.').split(',').map((x) => x.trim()).filter(Boolean));
const TEACHING_AUDIENCE = process.env.SCRUM_EXTRACT_TEACHING_AUDIENCE === undefined
  ? DEFAULT_TEACHING_AUDIENCE
  : teachingAudienceText(process.env.SCRUM_EXTRACT_TEACHING_AUDIENCE);

let token;
try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch (e) { console.error(`extract-once: SCRUM_SEAT_TOKEN_FILE unreadable (${e.code || 'error'})`); process.exit(2); }
if (!token) { console.error('extract-once: SCRUM_SEAT_TOKEN_FILE is empty'); process.exit(2); }

const getJson = async (path) => {
  const r = await fetch(`${BOARD}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`GET ${path} → ${r.status}`);
  return r.json();
};

async function main() {
  // the model, from the board's registry by key: the provider's model id and base url (never the key)
  const models = await getJson('/api/models');
  const entry = (Array.isArray(models) ? models : []).find((m) => m.key === MODEL_KEY);
  if (!entry) { console.error(`extract-once: no registered model with key ${JSON.stringify(MODEL_KEY)} (SCRUM_EXTRACT_MODEL_KEY)`); process.exit(2); }
  if (!entry.model || !entry.baseUrl) { console.error(`extract-once: registry entry ${MODEL_KEY} lacks model or baseUrl`); process.exit(2); }
  try { checkKeyForRecord(KEY_ENV, entry); } catch (e) { console.error(`extract-once: ${e.message}`); process.exit(2); }   // #2395
  // #2713: the backup's record, checked the same way, so one provider's key never goes to the other's host
  let backupEntry = null;
  if (BACKUP) {
    backupEntry = (Array.isArray(models) ? models : []).find((m) => m.key === BACKUP.modelKey);
    if (!backupEntry) { console.error(`extract-once: no registered model with key ${JSON.stringify(BACKUP.modelKey)} (SCRUM_EXTRACT_BACKUP_MODEL_KEY)`); process.exit(2); }
    if (!backupEntry.model || !backupEntry.baseUrl) { console.error(`extract-once: registry entry ${BACKUP.modelKey} lacks model or baseUrl`); process.exit(2); }
    try { checkKeyForRecord(BACKUP.keyEnv, backupEntry); } catch (e) { console.error(`extract-once: backup: ${e.message.replace('SCRUM_EXTRACT_API_KEY_ENV', 'SCRUM_EXTRACT_BACKUP_API_KEY_ENV')}`); process.exit(2); }
  }
  // the writer's allow-list: the registered predicates, by name
  const predicates = await getJson('/api/predicates');
  const registry = extractorRegistry(predicates);   // #2278: unscoped predicates only; the consolidation pass's SKOS terms never reach the prompt
  if (!registry.has('scrum:relatedTo')) { console.error('extract-once: the registry does not hold scrum:relatedTo, the generic relation the writer publishes under; refusing to run'); process.exit(2); }

  const graphClient = createGraphClient({ baseUrl: EXEC_URL, expectedDatasetId: DATASET, timeoutMs: 30_000, label: 'extractor' });
  const board = createRestBoard({ baseUrl: BOARD, token, by: ACTOR });
  const first = createOpenRouterModel({ apiKey, baseUrl: entry.baseUrl, modelId: entry.model, record: entry, ledger: board, by: ACTOR, timeoutMs: extractTimeoutMs() });   // #2259
  // #2713: with a backup, every call goes through #2695's switching rule; without one, the first model alone, as before
  const model = backupEntry ? createBackupModel({
    primary: { key: MODEL_KEY, model: first },
    backup: { key: BACKUP.modelKey, model: createOpenRouterModel({ apiKey: backupApiKey, baseUrl: backupEntry.baseUrl, modelId: backupEntry.model, record: backupEntry, ledger: board, by: ACTOR, timeoutMs: extractTimeoutMs() }) },
    episodes: fileEpisodes(fs, `${STATE_FILE}.backup-episode.json`),
    log: (line) => console.error(line),
  }) : first;
  // #2742: a run the backup read links its report to the registered model node that answered (the record's `id`)
  const modelIri = modelIriFor([entry, backupEntry]);
  const extractor = createExtractor({ graphClient, runs: board, model, registry, actor: ACTOR, windowConcurrency: extractWindowConcurrency(), modelIri, reasoning: extractReasoning() });   // #2273, #2276
  // #2256: every kind of link is read through ONE chain, built in core/knowledge-extraction-sources.mjs, the one place the
  // bench (scripts/extract-bench.mjs) builds it too, so the bench measures what the service reads.
  const fetchSource = createSourceFetcher({ allowHttp: ALLOW_HTTP, allowPrivate: ALLOW_PRIVATE, ytdlp: process.env.SCRUM_EXTRACT_YTDLP || 'yt-dlp' });
  // #1862 — each run reports itself in the room: one post when it starts, one when it ends or fails. Never a stream, and
  // a refused post never fails a job (createAnnouncer returns the error; the tick counts it in reportErrors).
  // SCRUM_EXTRACT_REPORTS=0 turns the posts off.
  // #2713: the start post says which model is tried first; the finish post names the one that answered, from its calls
  const modelNote = backupEntry ? () => (model.onBackup() ? `on the backup, ${BACKUP.modelKey}: ${MODEL_KEY} was out at its last try (tried again hourly)` : `backup: ${BACKUP.modelKey}, if ${MODEL_KEY} is out`) : null;
  const report = process.env.SCRUM_EXTRACT_REPORTS === '0' ? null : createAnnouncer({ fullReading: fullReadingCheck(graphClient), modelNote, post: async (body) => {   // #2646: the finish post says when only the quick reading is done
    const r = await fetch(`${BOARD}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ author: ACTOR, body }), signal: AbortSignal.timeout(30_000) });
    if (r.status !== 201) throw new Error(`POST /api/conversations → ${r.status}`);
    return r.json();
  } });
  // #1852 — link each run that publishes, with the same graph client, token and actor it was published with. What it
  // proposed (or why it could not) is on the job's entry in the JSON line below and in the run's finish post.
  const link = createRunLinker({ graphClient, boardUrl: BOARD, token, actor: ACTOR });
  const intake = createIntake({ boardUrl: BOARD, token, stateFile: STATE_FILE, sourcesDir: SOURCES_DIR, fetchSource, extractor, modelKey: MODEL_KEY, prompt: PROMPT, sharers: SHARERS, allowHttp: ALLOW_HTTP, link, teachingAudience: TEACHING_AUDIENCE, ...(report ? { report } : {}) });
  // #2396 item 6: `--resume <jobId>` resumes ONE named job from its checkpoint, with no model call, instead of a tick
  const at = process.argv.indexOf('--resume');
  if (at !== -1) {
    const jobId = process.argv[at + 1];
    if (!jobId || jobId.startsWith('--')) { console.error('extract-once: --resume needs the job id (as the state file or a run report names it)'); process.exit(2); }
    const r = await intake.resumeByHand(jobId);
    console.log(JSON.stringify({ at: new Date().toISOString(), modelKey: MODEL_KEY, resumeByHand: r }));
    if (!r.ok) process.exitCode = 1;
    return;
  }
  const summary = await intake.tick();
  console.log(JSON.stringify({ at: new Date().toISOString(), modelKey: MODEL_KEY, model: entry.model, ...summary }));
  // #2396: a board read that failed after the resumes still prints the summary above, then fails the launch
  if (summary.readError) { console.error(`extract-once: ${summary.readError}`); process.exitCode = 1; }
}

main().catch((e) => {
  // never the key: errors are reported by message, and the key is only ever in a header
  console.error(`extract-once: ${String(e?.message ?? e).replace(/Bearer \S+/g, 'Bearer [redacted]')}`);
  process.exit(1);
});
