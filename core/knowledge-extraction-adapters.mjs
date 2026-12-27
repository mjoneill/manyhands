/**
 * #1810 PR B — the service's adapters: the board's run record over REST, and the OpenRouter model with the
 * model-call ledger. Both are the REAL ends of the seams core/knowledge-extraction.mjs injects (`runs`, `model`).
 *
 * createRestBoard: runs and procedures are document-born on the board (POST /api/runs, /api/procedures,
 *   /api/procedure-versions), written with the service's bearer seat token and `by`. A missing token or actor refuses
 *   to construct: this service never writes anonymously. `generated` is a documented no-op: REST's
 *   /api/runs/generated records ARTIFACTS (pointer + hash), and the run↔assertion link lives in the graph as
 *   scrum:ofRun on each assertion.
 *
 * createOpenRouterModel: POST {baseUrl}/chat/completions with the key in the Authorization header and the request body
 *   passed through, so the per-request ZDR fields (provider.zdr, provider.data_collection) reach the wire exactly as the
 *   extractor set them. The registry key on the body is translated to the provider's model id. The reply's
 *   choices[0].message.content is parsed as JSON; a non-200 is returned as its status with json null and never thrown.
 *   EVERY call, refused ones included, lands one model-call row through the board adapter (#1202: the one place that
 *   can record a call is the place that made it). The key is read into the header and nowhere else: never logged,
 *   never on the ledger row, never in an error message.
 */
import { authorizeModelCall } from './model-addresses.mjs';   // #2530
import crypto from 'node:crypto';
import { modelRequestHeaders } from './model-adapter.mjs';

const need = (v, what) => { if (typeof v !== 'string' || !v.trim()) throw new Error(`${what} is required`); return v.trim(); };

export function createRestBoard({ baseUrl, token, by, fetchImpl = fetch } = {}) {
  const base = need(baseUrl, 'baseUrl').replace(/\/$/, '');
  const bearer = need(token, 'token: this service never writes to the board anonymously');
  const actor = need(by, 'by: the service actor');

  async function call(method, path, body) {
    const res = await fetchImpl(`${base}${path}`, {
      method, headers: { 'content-type': 'application/json', Authorization: `Bearer ${bearer}` },
      ...(body === undefined ? {} : { body: JSON.stringify({ ...body, by: actor }) }),
    });
    const text = await res.text();
    let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${json?.error ?? text.slice(0, 200)}`);
    return json;
  }

  const procedureName = (chain) => `kx:${chain}`;
  const versionBody = ({ chain, modelKey, promptSha }) => `chain=${chain} model=${modelKey} prompt=sha256:${promptSha}`;

  /** One ProcedureVersion per (chain, model key, prompt sha): found by name and body, created when absent. */
  async function ensureProcedureVersion({ chain, modelKey, promptSha }) {
    need(chain, 'chain'); need(modelKey, 'modelKey'); need(promptSha, 'promptSha');
    const name = procedureName(chain), body = versionBody({ chain, modelKey, promptSha });
    const procs = await call('GET', '/api/procedures');
    const proc = (Array.isArray(procs) ? procs : []).find((p) => p.name === name);
    if (proc) {
      const have = (proc.versions || []).find((v) => v.body === body);
      if (have) return have.id;
      const v = await call('POST', '/api/procedure-versions', { procedure: proc.id, body });
      return v.id;
    }
    const created = await call('POST', '/api/procedures', { name, body });
    if (!created?.version?.id) throw new Error('POST /api/procedures answered without a version id');
    return created.version.id;
  }

  async function createRun({ op, performedUsing, used }) {
    const r = await call('POST', '/api/runs', { op: need(op, 'op'), performedUsing, used: [...(used || [])] });
    if (!r?.id) throw new Error('POST /api/runs answered without an id');
    return r.id;
  }

  async function generated({ run, iris }) {
    return { recorded: false, run, count: (iris || []).length,
      reason: 'REST\'s /api/runs/generated records artifacts (pointer + hash), not assertions; the run↔assertion link is scrum:ofRun on each assertion in the graph' };
  }

  async function recordModelCall(row) {
    return call('POST', '/api/model-calls', row);
  }

  return { ensureProcedureVersion, createRun, generated, recordModelCall, actor };
}

/**
 * #2259 — the deadline for ONE provider call, the request and the reading of its body together. A call with no deadline
 * held the paid bench at 0% CPU on one open connection for 24 min, twice on the same PDF. The default is above the slowest
 * SUCCESSFUL extractor call in the model-call ledger (683 s on 2026-11-17: 28k tokens out; latency follows the answer's
 * length), so no call that would have finished is cut off. SCRUM_EXTRACT_TIMEOUT_MS overrides it.
 */
export const EXTRACT_TIMEOUT_DEFAULT_MS = 15 * 60 * 1000;
export function extractTimeoutMs(env = process.env) {
  const raw = env?.SCRUM_EXTRACT_TIMEOUT_MS;
  if (raw === undefined || raw === '') return EXTRACT_TIMEOUT_DEFAULT_MS;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`SCRUM_EXTRACT_TIMEOUT_MS must be a positive whole number of milliseconds (got ${JSON.stringify(raw)})`);
  return n;
}

/** #2276: SCRUM_EXTRACT_REASONING sets the reasoning of every extractor call but a failed window's retry (which is always
 *  off): unset, empty or `default` = send nothing (unchanged); `off` = {enabled:false}; `budget:<n>` = {max_tokens:n}. */
export function extractReasoning(env = process.env) {
  const raw = env?.SCRUM_EXTRACT_REASONING;
  if (raw === undefined || raw === '' || raw === 'default') return null;
  if (raw === 'off') return { enabled: false };
  const m = /^budget:([1-9][0-9]*)$/.exec(raw);
  if (m && Number.isSafeInteger(Number(m[1]))) return { max_tokens: Number(m[1]) };
  throw new Error(`SCRUM_EXTRACT_REASONING must be default, off or budget:<positive whole number> (got ${JSON.stringify(raw)})`);
}

/** #2273: how many windows of one source are extracted at once (default 4, the card's starting bound; 1 = one at a time). */
export const EXTRACT_WINDOW_CONCURRENCY_DEFAULT = 4;
export function extractWindowConcurrency(env = process.env) {
  const raw = env?.SCRUM_EXTRACT_WINDOW_CONCURRENCY;
  if (raw === undefined || raw === '') return EXTRACT_WINDOW_CONCURRENCY_DEFAULT;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`SCRUM_EXTRACT_WINDOW_CONCURRENCY must be a positive whole number (got ${JSON.stringify(raw)})`);
  return n;
}

/**
 * #2395 — which environment variable holds the provider key. OPENROUTER_API_KEY unless SCRUM_EXTRACT_API_KEY_ENV names
 * another (the plist sets both: the name here, the value from the Keychain). Only a NAME is read here, never a value.
 */
export function extractApiKeyEnv(env = process.env) {
  const raw = (env?.SCRUM_EXTRACT_API_KEY_ENV ?? '').trim();
  if (!raw) return 'OPENROUTER_API_KEY';
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(raw)) throw new Error('SCRUM_EXTRACT_API_KEY_ENV must name an environment variable (capitals, digits and _), not hold a value');
  return raw;
}

/**
 * #2742 — key → registered model node, from the records this run uses (the /api/models entries, each with its `id`).
 * A key with no record, or a record with no `id`, answers null: the report then leaves that reader out rather than guess.
 */
export function modelIriFor(records) {
  const byKey = new Map();
  for (const m of records ?? []) if (m && typeof m.key === 'string' && typeof m.id === 'string' && /^https?:\/\//.test(m.id)) byKey.set(m.key, m.id);
  return (key) => byKey.get(key) ?? null;
}

/**
 * #2713 — the BACKUP model, read from the environment by NAME only: `SCRUM_EXTRACT_BACKUP_MODEL_KEY` (a registry key; unset
 * = no backup, as before) and `SCRUM_EXTRACT_BACKUP_API_KEY_ENV` (the variable that holds ITS key; default
 * OPENROUTER_API_KEY). `null` when no backup is set. A backup equal to the first choice is refused: it could never help.
 */
export function extractBackupConfig(env = process.env, primaryKey = null) {
  const key = (env?.SCRUM_EXTRACT_BACKUP_MODEL_KEY ?? '').trim();
  if (!key) return null;
  if (primaryKey && key === primaryKey) throw new Error('SCRUM_EXTRACT_BACKUP_MODEL_KEY names the same model as SCRUM_EXTRACT_MODEL_KEY; a backup must be another model');
  const raw = (env?.SCRUM_EXTRACT_BACKUP_API_KEY_ENV ?? '').trim();
  if (raw && !/^[A-Z][A-Z0-9_]{0,63}$/.test(raw)) throw new Error('SCRUM_EXTRACT_BACKUP_API_KEY_ENV must name an environment variable (capitals, digits and _), not hold a value');
  return { modelKey: key, keyEnv: raw || 'OPENROUTER_API_KEY' };
}

/**
 * #2395 — the key must be the one the model record names. A record says which variable holds its key (apiKeyRef); a
 * different variable is a different provider's key, and sending it would hand that key to this record's host. Refused,
 * naming both VARIABLES and never a value. A record with no apiKeyRef keeps the old behaviour.
 */
export function checkKeyForRecord(keyEnv, record) {
  const ref = typeof record?.apiKeyRef === 'string' ? record.apiKeyRef.trim() : '';
  if (ref && ref !== keyEnv) throw new Error(`model ${JSON.stringify(record?.key ?? record?.model ?? '?')} takes its key from ${ref}, but this run holds ${keyEnv}; refusing to send one provider's key to another (set SCRUM_EXTRACT_API_KEY_ENV=${ref})`);
}

export function createOpenRouterModel({ apiKey, apiKeyRef = null, modelAddresses = null, baseUrl = 'https://openrouter.ai/api/v1', modelId, record = null, fetchImpl = fetch, ledger = null, by = 'extractor', now = () => new Date().toISOString(), timeoutMs = EXTRACT_TIMEOUT_DEFAULT_MS } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error(`timeoutMs must be a positive whole number of milliseconds (got ${JSON.stringify(timeoutMs)})`);
  // #2530 — on the real network the machine's model address list decides, on every call (send(), below): the address must
  // be listed, the key is read from the environment there, by the name the list allows for it, and the value handed in
  // here is not used. An injected fetchImpl never leaves this process (tests), so it keeps taking `apiKey`.
  const realNetwork = fetchImpl === fetch;
  const keyRef = apiKeyRef ?? (typeof record?.apiKeyRef === 'string' ? record.apiKeyRef : null);
  const key = realNetwork ? null : need(apiKey, 'apiKey: set the provider key in the service\'s environment (never in a file)');
  const id = need(modelId, 'modelId: the provider\'s model id for the registry key');
  const base = need(baseUrl, 'baseUrl').replace(/\/$/, '');
  // #2395: this adapter speaks OpenAI chat completions only; a record for any other wire is refused before any call
  if (record?.protocol && record.protocol !== 'openai-completions') throw new Error(`model ${JSON.stringify(record.key ?? id)} speaks ${record.protocol}; the extractor's adapter speaks openai-completions only`);
  const provider = typeof record?.provider === 'string' && record.provider.trim() ? record.provider.trim() : 'openrouter';
  // #2395: every header from the ONE builder #2385 added (static User-Agent, Go's session, the bearer last). The
  // session is derived from the record's key, so every call of this adapter carries the same one.
  const headersWith = (k) => modelRequestHeaders({ ...(record || {}), protocol: 'openai-completions', modelKey: record?.key ?? id }, { apiKey: k, seatKey: by });
  if (realNetwork) authorizeModelCall({ baseUrl: base, apiKeyRef: keyRef }, modelAddresses ? { list: modelAddresses } : {});   // refuse at creation too
  const headersNow = () => (realNetwork
    ? headersWith(authorizeModelCall({ baseUrl: base, apiKeyRef: keyRef }, modelAddresses ? { list: modelAddresses } : {}).apiKey)
    : headersWith(key));

  async function ledgerRow(row) {
    if (!ledger?.recordModelCall) return;
    try { await ledger.recordModelCall(row); } catch (e) { console.error(`[#1810] model-call row not recorded: ${e?.message ?? e}`); }
  }

  async function send(body) {
    const t0 = Date.now();
    // #1843: ONE id per call, on every row this call writes. The graph ledger (#1582) refuses a row without one.
    const requestId = `kx-${crypto.randomUUID()}`;
    const wire = { ...body, model: id };
    const payload = JSON.stringify(wire);
    // #2264: the ledger records what this call was ALLOWED and how it sampled, so a capped or retried call is visible
    const sampling = Object.fromEntries([['maxTokens', body?.max_tokens], ['seed', body?.seed], ['temperature', body?.temperature], ['reasoning', body?.reasoning]]
      .filter(([, v]) => v !== undefined && v !== null));
    const smp = Object.keys(sampling).length ? { sampling } : {};
    // #2259 — ONE deadline over the request AND the body. The signal closes a real socket; the race rejects even when a
    // fetch (or a body read) ignores the signal, so no provider can hold the extractor past it.
    const ac = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const e = new Error(`timed out after ${timeoutMs} ms (request ${Buffer.byteLength(payload)} bytes)`);
        e.code = 'EXTRACT_TIMEOUT';
        ac.abort(e);
        reject(e);
      }, timeoutMs);
    });
    let res, text = '';
    let callHeaders;
    try { callHeaders = headersNow(); }   // #2530 — refused before the call, never recorded as a transport failure
    catch (e) { clearTimeout(timer); await ledgerRow({ requestId, by, agent: by, model: id, provider, protocol: 'openai-completions', ...smp, ok: false, error: `refused: ${e.message}`.slice(0, 300), latencyMs: 0, at: now() }); throw e; }
    try {
      text = await Promise.race([deadline, (async () => {
        res = await fetchImpl(`${base}/chat/completions`, { method: 'POST', headers: callHeaders, body: payload, signal: ac.signal, redirect: 'error' });
        return res.text();
      })()]);
    } catch (e) {
      const m = ac.signal.aborted && ac.signal.reason?.code === 'EXTRACT_TIMEOUT' ? ac.signal.reason.message : (e?.message ?? String(e));
      if (ac.signal.aborted) console.error(`[#2259] extractor call ${requestId} to ${id}: ${m}`);
      await ledgerRow({ requestId, by, agent: by, model: id, provider, protocol: 'openai-completions', ...smp, ok: false, error: `transport: ${m}`.slice(0, 300), latencyMs: Date.now() - t0, at: now() });
      throw ac.signal.aborted && ac.signal.reason?.code === 'EXTRACT_TIMEOUT' ? ac.signal.reason : e;
    } finally { clearTimeout(timer); }
    const latencyMs = Date.now() - t0;
    let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
    if (res.status !== 200) {
      await ledgerRow({ requestId, by, agent: by, model: id, provider, protocol: 'openai-completions', ...smp, ok: false, error: `http ${res.status}: ${(json?.error?.message ?? text).slice(0, 200)}`, latencyMs, at: now() });
      // #2713: the provider's own words come back too (bounded), so the backup rule (core/backup-model.mjs) can tell a
      // used-up plan from a busy minute; they are never posted as they are, only read by that rule
      return { status: res.status, json: null, errorText: String(json?.error?.message ?? text ?? '').slice(0, 500) };
    }
    const content = json?.choices?.[0]?.message?.content;
    let parsed = null; try { parsed = typeof content === 'string' ? JSON.parse(content) : content ?? null; } catch { parsed = null; }
    // #1870: an HTTP 200 is not a finished answer. ok is true only on finish_reason "stop"; a missing one is an
    // unproven completion, so ok:false too. Scoped to THIS adapter: OpenRouter normally sends a finish_reason, and a
    // provider that never sends one needs its own rule. The 200 stays visible in `error`.
    const stopReason = json?.choices?.[0]?.finish_reason ?? null;
    const finished = stopReason === 'stop';
    await ledgerRow({ requestId, by, agent: by, model: id, provider, protocol: 'openai-completions', ...smp, ok: finished,
      ...(finished ? {} : { error: stopReason === null ? 'http 200 with no finish_reason: completion unproven' : `http 200 with finish_reason "${stopReason}": the model did not finish` }),
      tokensIn: json?.usage?.prompt_tokens ?? null, tokensOut: json?.usage?.completion_tokens ?? null,
      stopReason, latencyMs, at: now() });
    // #1867 + #1870 (commons ruling 52071): the caller gets the finish reason AND the same `finished` verdict the
    // ledger recorded, so the ledger's ok and the extractor's output gate are ONE decision that cannot drift.
    return { status: 200, json: parsed, stopReason, finished };
  }

  return { send, modelId: id };
}
