/**
 * core/model-adapter.mjs — #1198 (piece 2 of #1196). THE ONLY PLACE MANYHANDS
 * TALKS TO A MODEL.
 *
 * The board owner ruled on 2026-09-05 (#1196, #1218) that manyhands driving a
 * model directly is the thing to build, and that standing up another agent in a
 * different harness is not: borrowing that harness's gateway would have tested
 * the other harness. This file is that ruling carried out.
 *
 * ── VENDORED, NOT DESIGNED ──────────────────────────────────────────────────
 * The shape is ported, not reinvented, from a 424-line model abstraction in a
 * sibling project on this machine that has been in daily use: the backend dispatch,
 * the runaway budget with its measured constants, the courtesy unload, and the
 * `streamGenerate` indirection that exists so the loop is testable. #1067 §6
 * called it vendorable, not designable, and re-deriving it would have cost the
 * lesson that produced it.
 *
 * ⛔ THE RUNAWAY BUDGET IS NOT `maxTokens`, and the distinction is the whole
 * point. `maxTokens` is sized for the LARGEST LEGITIMATE ANSWER, so a
 * repetition loop stays under it and runs to ~32,000 tokens before anything
 * notices (#58, measured on out-of-distribution input). The budget is sized for
 * THIS PROMPT: 3× the prompt, floor 2000. A runaway is a property of the INPUT
 * and recurs identically on retry, which is why it is a distinct typed error
 * from a malformed answer — one is worth retrying and the other never is.
 *
 * ── SAMPLING BELONGS TO THE ROLE, NOT THE MODEL ─────────────────────────────
 * A judging agent runs at temperature 0 with a pinned seed so a run can be
 * re-run; a challenging agent runs warm. Same model, different knobs. ⭐ `seed`
 * is what makes #1203's decorrelation experiment an experiment rather than an
 * anecdote — without it, "we ran it twice and got different answers" says
 * nothing about the models.
 */

import { authorizeModelCall, ModelAddressRefused } from './model-addresses.mjs';   // #2530
import crypto from 'node:crypto';
import http from 'node:http';

/** Measured in #58, kept verbatim from the vendored source. */
export const RUNAWAY_RATIO = 3.0;
export const RUNAWAY_FLOOR_TOKENS = 2000;
export const DEFAULT_MAX_TOKENS = 32768;
export const DEFAULT_NUM_CTX = 32768;
export const DEFAULT_OLLAMA_URL = 'http://localhost:11434';

/**
 * Largest plausible output for a prompt of this size, in tokens.
 * Ported unchanged — the constants are evidence, not preferences.
 * `most` is the cap; #1438 — a call that asked for more room than the default gets that much, or its answer is thrown away.
 */
export function runawayBudget(promptTokens, most = DEFAULT_MAX_TOKENS) {
  return Math.min(
    most,
    Math.max(RUNAWAY_FLOOR_TOKENS, Math.floor(RUNAWAY_RATIO * promptTokens)),
  );
}

/**
 * Rough token count. Deliberately crude and deliberately NOT a tokenizer: the
 * budget is an order-of-magnitude guard against a repetition loop, and a real
 * tokenizer would add a dependency and a per-model branch to a number that
 * only has to be roughly right. Named so nobody mistakes it for precision.
 */
export const approxTokens = (s) => Math.ceil(String(s ?? '').length / 4);

/**
 * Generation aborted for exceeding its plausible-output budget.
 *
 * Distinct from a parse failure ON PURPOSE: the caller needs to tell "the model
 * rambled and we stopped it" apart from "the model answered and the answer was
 * malformed". A runaway is a property of the input and will recur identically
 * on retry; a malformed answer may not.
 */
export class RunawayGenerationError extends Error {
  constructor(produced, budget, promptTokens) {
    super(`runaway generation aborted: produced ${produced} tokens against a budget of ${budget} `
      + `for a ${promptTokens}-token prompt (ratio ${RUNAWAY_RATIO}, floor ${RUNAWAY_FLOOR_TOKENS}). `
      + 'This input is pathological, not merely large.');
    this.name = 'RunawayGenerationError';
    this.code = 'RUNAWAY';
    this.produced = produced; this.budget = budget; this.promptTokens = promptTokens;
  }
}

/**
 * An assertion about the RESPONSE failed — the call succeeded at the transport
 * level and the result is still not usable. Carries which assertion, so the
 * caller is never left inferring it from a message.
 */
export class ModelAssertionError extends Error {
  constructor(assertion, detail, meta = {}) {
    super(`model response failed assertion "${assertion}": ${detail}`);
    this.name = 'ModelAssertionError';
    this.code = 'ASSERTION';
    this.assertion = assertion;
    Object.assign(this, meta);
  }
}

/**
 * The provider refused, and the refusal is FINAL — retrying cannot help.
 *
 * ⛔ `body` is always carried. #838/#840: a dead provider returned 410 Gone
 * thirteen times with a dated plain-English end-of-life notice in the body, and
 * the retry logic consumed it as if it were 429 Busy. Nobody read the body for
 * weeks because nothing kept it. A status code without its body is a refusal
 * with its explanation thrown away.
 */
/**
 * ⚠️ THE PROVIDER'S OWN WORDS BELONG IN THE MESSAGE. Carried on `.body` alone
 * they are invisible: what gets read is what gets printed, and a reader shown
 * "refused (400): client error 400" learns nothing and goes looking in the
 * wrong place. Found live when a tools-bearing request met a model with no
 * tools capability — the 400's body said precisely that and the message did
 * not. Fixed here rather than per protocol so every one of them gains it.
 */
function refusalDetail(body) {
  const raw = typeof body === 'string' ? body : (body == null ? '' : JSON.stringify(body));
  const text = raw.trim();
  if (!text) return '';
  // Prefer the provider's own message field when there is one; the rest of a
  // JSON envelope is noise in an error line.
  let said = text;
  try {
    const o = JSON.parse(text);
    said = o?.error?.message ?? o?.error ?? o?.message ?? o?.detail ?? o?.title ?? text;
    if (typeof said !== 'string') said = JSON.stringify(said);
  } catch { /* not JSON: the text IS the message */ }
  said = String(said).replace(/\s+/g, ' ').trim();
  return said ? ` — provider said: ${said.slice(0, 300)}${said.length > 300 ? '…' : ''}` : '';
}

export class ModelRefusedError extends Error {
  constructor(status, reason, body, meta = {}) {
    super(`model provider refused (${status}): ${reason}${refusalDetail(body)}`);
    this.name = 'ModelRefusedError';
    this.code = 'REFUSED';
    this.status = status; this.reason = reason; this.body = body;
    Object.assign(this, meta);
  }
}

/**
 * What to do about a status, as data rather than as a chain of ifs — so the
 * policy can be read, tested and cited without executing it (#838/#840).
 *
 *   retry   — transient; back off and try again
 *   retire  — the MODEL is gone. Mark it retired in the registry and refuse;
 *             retrying a 410 forever is what #838 actually did.
 *   refuse  — final, and the message must name WHICH failure it was
 */
export function classifyStatus(status) {
  if (status === 429) {
    return { action: 'retry', reason: 'rate limited' };
  }
  if (status >= 500 && status <= 599) {
    return { action: 'retry', reason: `provider error ${status}` };
  }
  if (status === 410) {
    return {
      action: 'retire', reason: 'the model is GONE (410). Retiring it in the registry rather than '
        + 'retrying: a 410 body is an end-of-life notice, and this exact case was consumed as a '
        + 'busy signal thirteen times (#838)',
    };
  }
  if (status === 404) {
    return {
      action: 'refuse', reason: 'not found — say WHICH: an unknown model name, or a wrong base '
        + 'URL/path. Both return 404 and they need different fixes',
    };
  }
  if (status === 401 || status === 403) {
    return { action: 'refuse', reason: 'not authorised — name the key REFERENCE that was used, never the key' };
  }
  if (status >= 400) return { action: 'refuse', reason: `client error ${status}` };
  return { action: 'ok', reason: '' };
}

/**
 * #2385 — STATIC HEADERS LIVE ON THE MODEL RECORD, AND ONLY User-Agent IS ALLOWED.
 *
 * The model record is snapshotted on every board write, so a header record is
 * a place a credential would live forever. The allowlist and validation below
 * refuse every other header name and secret-shaped values outright; apiKeyRef
 * remains the only way to name a key, and the resolved key is never stored.
 */
export const MODEL_STATIC_HEADER_ALLOWLIST = Object.freeze(['User-Agent']);
const SECRET_SHAPED_HEADER_VALUE = [
  /\b(?:bearer|basic)\s+\S+/i,
  /\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{4,}/i,
  /\b(?:api[_-]?key|token|secret|password|passwd|authorization|cookie)\b\s*[:=]/i,
  /\b(?:secret|password|passwd|token|api[_-]?key)\b/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./,
  /[A-Za-z0-9_-]{32,}/,
];

/** Parse and validate a model record's static `headers` field. */
export function parseModelHeaders(value) {
  if (value === undefined) return { value: undefined, error: null };
  if (value === null) return { value: null, error: null };
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { error: 'headers must be an object with User-Agent (static header); credentials use apiKeyRef and are never stored in a header record' };
  }
  const out = {};
  for (const [name, raw] of Object.entries(value)) {
    if (name.toLowerCase() !== 'user-agent') {
      return { error: `header ${JSON.stringify(name)} is not supported — model records may set only the static User-Agent header; credentials use apiKeyRef and are never stored in a header record` };
    }
    if (out['User-Agent'] !== undefined) return { error: 'User-Agent header was given twice (header names are case-insensitive)' };
    if (typeof raw !== 'string') return { error: 'User-Agent header must be a string' };
    const v = raw.trim();
    if (!v) return { error: 'User-Agent header must not be empty' };
    if (v.length > 256) return { error: 'User-Agent header must be at most 256 characters' };
    if (!/^[\x20-\x7E]+$/.test(v)) return { error: 'User-Agent header must contain only printable ASCII (no control characters or newlines)' };
    if (SECRET_SHAPED_HEADER_VALUE.some((re) => re.test(v))) {
      return { error: 'User-Agent header must not carry a secret or credential — use apiKeyRef (an env var NAME), never a value' };
    }
    out['User-Agent'] = v;
  }
  return { value: Object.keys(out).length ? out : null, error: null };
}

/**
 * #2385 — a stable session identifier for one wake or conversation. Derived
 * deterministically from seat + context so tool hops, retries and separate
 * calls in the same wake/conversation carry the same x-opencode-session.
 */
export function opencodeSessionId({ seatKey = null, wake = null, wakeId = null, conversation = null } = {}) {
  const wakeObj = wake && typeof wake === 'object' ? wake : null;
  const conv = typeof conversation === 'string' && conversation.trim()
    ? conversation.trim()
    : (typeof wakeObj?.conversation === 'string' && wakeObj.conversation.trim() ? wakeObj.conversation.trim() : null);
  const id = wakeObj && wakeObj.id != null ? String(wakeObj.id)
    : (typeof wake === 'string' || typeof wake === 'number' ? String(wake)
      : (wakeId != null ? String(wakeId) : null));
  const key = conv ?? (id && id.trim() ? id.trim() : null);
  if (!key) return null;
  const seat = String(seatKey ?? 'unknown').trim() || 'unknown';
  const digest = crypto.createHash('sha256').update(`manyhands\0${seat}\0${key}`).digest('hex').slice(0, 32);
  return `manyhands-${digest}`;
}

function normalizedSession(value, opts = {}) {
  let s = value;
  if (s && typeof s === 'object') s = opencodeSessionId(s);
  if ((typeof s !== 'string' || !s.trim()) && (opts.wake !== undefined || opts.wakeId != null || opts.conversation != null)) {
    s = opencodeSessionId({ seatKey: opts.seatKey ?? opts.seat, wake: opts.wake, wakeId: opts.wakeId, conversation: opts.conversation });
  }
  if (typeof s !== 'string') return null;
  const v = s.trim();
  if (!v || v.length > 128 || !/^[\x21-\x7E]+$/.test(v)) return null;
  return v;
}

/**
 * #2385 — ONLY an explicitly opted-in OpenCode Go model gets the session
 * header. The model record opts in by naming its provider `opencode-go` and
 * using the OpenAI-completions protocol Go speaks; every other provider keeps
 * its existing request headers, even if a caller passes a session.
 */
export function isOpencodeGoModel(agent) {
  const provider = typeof agent?.provider === 'string' ? agent.provider.trim().toLowerCase() : '';
  return provider === 'opencode-go' && agent?.protocol === 'openai-completions';
}

function modelSession(agent, opts = {}) {
  if (!isOpencodeGoModel(agent)) return null;
  const given = normalizedSession(opts.session, opts);
  if (given) return given;
  // A direct call or probe may not have a wake/conversation. Go still requires
  // a stable session, so derive one from the model identity instead of sending
  // a request Go will reject with MissingSessionID.
  const key = agent?.modelKey ?? agent?.model;
  if (typeof key !== 'string' || !key.trim()) return null;
  return opencodeSessionId({ seatKey: opts.seatKey ?? opts.seat ?? 'model', wakeId: key });
}

function staticHeadersOf(agent) {
  const parsed = parseModelHeaders(agent?.headers);
  if (parsed.error) throw new ModelAssertionError('headers', parsed.error);
  return parsed.value || {};
}

/**
 * Build every provider request header in ONE place: static User-Agent from the
 * model record, the stable per-wake/conversation x-opencode-session ONLY for
 * an opted-in Go model, and the resolved bearer key last so a stored header
 * can never override it. Ollama requests keep their original headers (#2385
 * approval covers Go only; no Ollama headers are added).
 */
export function modelRequestHeaders(agent, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const staticHeaders = staticHeadersOf(agent);
  if (agent?.protocol !== 'ollama-native' && staticHeaders['User-Agent']) headers['User-Agent'] = staticHeaders['User-Agent'];
  const session = modelSession(agent, opts);
  if (session) headers['x-opencode-session'] = session;
  if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
  return headers;
}

/** Sampling knobs, per call. Absent keys are left to the provider's default. */
const SAMPLING = ['temperature', 'topP', 'topK', 'repetitionPenalty', 'seed', 'stop', 'maxTokens', 'keepAlive'];

/** Ollama's option names differ from ours; map explicitly rather than guess. */
const OLLAMA_OPTION = {
  temperature: 'temperature', topP: 'top_p', topK: 'top_k',
  repetitionPenalty: 'repeat_penalty', seed: 'seed', stop: 'stop', maxTokens: 'num_predict',
};

function samplingOf(opts = {}) {
  const out = {};
  for (const k of SAMPLING) if (opts[k] !== undefined && opts[k] !== null) out[k] = opts[k];
  return out;
}

/**
 * ⚠️ INDIRECTION ON PURPOSE, ported from the vendored source's `_stream_generate`
 * comment: "so the loop is testable". Every network call goes through here, so a
 * test drives all three protocols against a stub without a live model, a mock
 * library, or a running GPU. Replaceable per call via `opts.transport`.
 */
// #2530 — module-private: the only way to it is senderFor(), after the model address decision.
async function defaultTransport(request) {
  if (new URL(request.url).protocol === 'http:') return localTransport(request);   // the address list allows http on this machine only
  const res = await fetch(request.url, {
    method: 'POST',
    redirect: 'error',   // #2530 — a listed host may not pass the call (and its key) on to another
    headers: request.headers,
    body: JSON.stringify(request.body),
    signal: request.signal,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* keep the raw body */ }
  return { status: res.status, body: json, rawBody: text };
}

/**
 * #1228 — A MODEL ON THIS MACHINE, without fetch. Node's fetch gives up when a server has sent nothing for 300 s, and a model
 * that is busy, loading or thinking sends nothing for longer: finished answers were thrown away. node:http has no such limit;
 * the call ends when its own does (`request.signal`, always set by callModel). A connection of its own each time, so none is
 * reused after the model restarted.
 */
async function localTransport(request) {
  const payload = Buffer.from(JSON.stringify(request.body));
  const res = await new Promise((resolve, reject) => {
    const q = http.request(request.url, { method: 'POST', agent: false, signal: request.signal, headers: { ...request.headers, 'content-length': payload.length } }, resolve);
    // the shape fetch gives a failure, so its readers (isModelDown) find the code where they look; and the code is said
    q.on('error', (e) => reject(new TypeError(`fetch failed${e?.code ? ` (${e.code})` : ''}`, { cause: e })));
    q.end(payload);
  });
  if (res.statusCode >= 300 && res.statusCode < 400) { res.destroy(); throw new TypeError('fetch failed: the model answered with a redirect, which is refused'); }   // #2530
  const chunks = []; for await (const c of res) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* keep the raw body */ }
  return { status: res.statusCode, body: json, rawBody: text };
}

/** How long a call to a model on this machine may take when the caller names no limit: a stuck server still ends it. */
export const LOCAL_LIMIT_MS = 30 * 60_000;

/** #1228 — the call ran out of time. Its name is the one AbortSignal.timeout uses, which the entry writer looks for. */
export class ModelTimeoutError extends Error {
  constructor({ waitedMs, limitMs, cause }) {
    super(`no answer from the model after ${Math.round(waitedMs / 1000)} s, its waiting included (${limitMs ? `limit ${Math.round(limitMs / 1000)} s` : 'the connection\'s own limit'})`, { cause });
    this.name = 'TimeoutError'; this.code = 'MODEL_TIMEOUT'; this.waitedMs = waitedMs;
  }
}
const FETCH_GAVE_UP = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

/** ─── protocol adapters ────────────────────────────────────────────────────
 * Each one only knows how to SHAPE a request and READ a response. None of them
 * decides retries, assertions or budgets — one policy, applied once, below.
 */
/**
 * #1196 slice A — TOOL CALLS, normalised across protocols.
 *
 * The wire shapes disagree: Ollama hands back `arguments` as an object, the
 * OpenAI shape as a JSON STRING. A caller that has to know which one it is
 * talking to in order to read a tool call has no tool channel, it has two.
 *
 * ⛔ Unparseable arguments are REPORTED, never dropped. A tool call quietly
 * discarded reads downstream as a call the model never made, which is the one
 * failure that cannot be noticed from the outside.
 */
function readToolCalls(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((c, i) => {
    const fn = c?.function ?? c ?? {};
    const a = fn.arguments;
    let args = null; let argumentsError = null;
    if (a === undefined || a === null) args = {};
    else if (typeof a === 'object') args = a;
    else {
      try { args = JSON.parse(a); }
      catch (e) { args = null; argumentsError = `arguments are not valid JSON: ${e.message}`; }
    }
    return {
      id: c?.id ?? `call_${i}`,
      name: fn.name ?? null,
      arguments: args,
      ...(argumentsError ? { argumentsError } : {}),
    };
  });
}

/**
 * #1447 — the tool loop keeps an assistant's calls in OUR normalised shape
 * ({id, name, arguments}, from readToolCalls) and hands the transcript back.
 * The wire shape belongs to the protocol: OpenAI's schema wants
 * {id, type:'function', function:{name, arguments:"<json string>"}}, Ollama the
 * same with OBJECT arguments. Lenient providers accepted ours; the first strict
 * one refused every multi-hop wake and returned the refusal AS CONTENT. An
 * entry already carrying `function` is wire-shaped and passes through. The
 * caller's transcript is never mutated.
 */
function toWireMessages(messages, { stringArgs }) {
  return messages.map((m) => {
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls)) return m;
    return {
      ...m,
      tool_calls: m.tool_calls.map((c) => {
        if (c && typeof c.function === 'object' && c.function) return c;
        const args = c?.arguments ?? {};
        return {
          id: c?.id ?? null,
          type: 'function',
          function: { name: c?.name ?? null, arguments: stringArgs ? JSON.stringify(args) : args },
        };
      }),
    };
  });
}

const PROTOCOLS = {
  /** Ollama's native /api/chat. */
  'ollama-native': {
    request(model, messages, s, grants = {}) {
      const options = { num_ctx: DEFAULT_NUM_CTX };
      for (const [ours, theirs] of Object.entries(OLLAMA_OPTION)) {
        if (s[ours] !== undefined) options[theirs] = s[ours];
      }
      const body = { model, messages: toWireMessages(messages, { stringArgs: false }), stream: false, options };
      // A grant is data on the agent. NO KEY when nothing is granted: an empty
      // array is a different claim from "this colleague has no tools", and some
      // servers act on the difference.
      if (Array.isArray(grants.tools) && grants.tools.length) body.tools = grants.tools;
      // The GPU on this box is shared with another local process (#1067 §4), so
      // how long a model stays resident is a NEIGHBOURLY choice, not a tuning one.
      if (s.keepAlive !== undefined) body.keep_alive = s.keepAlive;
      // #1196 — THINKING IS A PER-ROLE CHOICE, and until now the adapter's own
      // error advised "turn thinking off for this role" while offering no way
      // to do it. Measured here: a 9B thinking model asked "are you there?"
      // spent 800 tokens reasoning and returned NOTHING; with reasoning off it
      // answered in 1.3 s and 11 tokens. A conversational wake does not need
      // the reasoning; a tool-using one may. Absent stays absent — sending
      // think:true to a model with no such flag is a different request from
      // sending none.
      if (grants.thinking === true || grants.thinking === false) body.think = grants.thinking;
      return { path: '/api/chat', body };
    },
    read(body) {
      // ⚠️ `message.thinking` IS A SEPARATE FIELD, and missing it cost the first
      // live call this adapter ever made. qwen3.5-fast spent all 300 permitted
      // tokens reasoning and returned `content: ""` with `done_reason: "length"`
      // — a thinking model can burn its ENTIRE budget before writing one
      // character of answer. Reading only `content` reports that as "the model
      // returned nothing", which is true and useless: the model returned 300
      // tokens, none of them for us.
      const msg = body?.message ?? {};
      const thinking = msg.thinking ?? '';
      return {
        text: msg.content ?? '',
        thinking,
        toolCalls: readToolCalls(msg.tool_calls),
        // Ollama says done_reason: "stop" | "length" | "load" …
        stopReason: body?.done_reason ?? (body?.done ? 'stop' : null),
        usage: {
          promptTokens: body?.prompt_eval_count ?? null,
          completionTokens: body?.eval_count ?? null,
          // Ollama does not itemise reasoning tokens, so this is APPROXIMATE and
          // named as such at its only use. It is enough to answer the question
          // the registry's `thinking: true` actually asks: did it reason at all.
          reasoningTokens: thinking ? approxTokens(thinking) : (thinking === '' && 'thinking' in msg ? 0 : null),
        },
      };
    },
  },

  /** The OpenAI chat-completions shape — OpenRouter and most hosted providers. */
  'openai-completions': {
    request(model, messages, s, grants = {}) {
      const body = { model, messages: toWireMessages(messages, { stringArgs: true }), stream: false };
      if (Array.isArray(grants.tools) && grants.tools.length) body.tools = grants.tools;
      if (s.temperature !== undefined) body.temperature = s.temperature;
      if (s.topP !== undefined) body.top_p = s.topP;
      if (s.maxTokens !== undefined) body.max_tokens = s.maxTokens;
      if (s.stop !== undefined) body.stop = s.stop;
      if (s.seed !== undefined) body.seed = s.seed;
      if (grants.effort) body.reasoning_effort = grants.effort;   // #1438 — only a call that asks for it: another host may not know the field
      return { path: '/chat/completions', body };
    },
    read(body) {
      const choice = body?.choices?.[0];
      return {
        text: choice?.message?.content ?? '',
        toolCalls: readToolCalls(choice?.message?.tool_calls),
        // finish_reason: "stop" | "length" | "content_filter" | "tool_calls"
        stopReason: choice?.finish_reason ?? null,
        usage: {
          promptTokens: body?.usage?.prompt_tokens ?? null,
          completionTokens: body?.usage?.completion_tokens ?? null,
          reasoningTokens: body?.usage?.completion_tokens_details?.reasoning_tokens ?? null,
          // #1296 — the cache lever's gauge. A SUBSET of promptTokens, not a
          // fourth addend: OpenAI-shaped providers report cached_tokens as the
          // portion of prompt_tokens that was served from cache. Summing a
          // subset across hops is still a subset, so it rides the same path.
          cachedPromptTokens: body?.usage?.prompt_tokens_details?.cached_tokens ?? null,
        },
      };
    },
  },

  /**
   * MLX, through a local server speaking the same generate shape the vendored
   * Python used. Kept as its own protocol rather than aliased to the OpenAI one
   * because the runtime distinction (lm vs vlm) is real and will matter.
   */
  mlx: {
    request(model, messages, s) {
      const body = { model, messages, max_tokens: s.maxTokens ?? DEFAULT_MAX_TOKENS };
      if (s.temperature !== undefined) body.temperature = s.temperature;
      if (s.topP !== undefined) body.top_p = s.topP;
      if (s.seed !== undefined) body.seed = s.seed;
      if (s.stop !== undefined) body.stop = s.stop;
      return { path: '/v1/generate', body };
    },
    read(body) {
      return {
        text: body?.text ?? body?.choices?.[0]?.text ?? '',
        stopReason: body?.stop_reason ?? body?.finish_reason ?? null,
        usage: {
          promptTokens: body?.usage?.prompt_tokens ?? null,
          completionTokens: body?.usage?.completion_tokens ?? null,
        },
      };
    },
  },
};

// Put together here, never written out: a model that reads the tag may quote it, which is what sets #2838 off.
const END_TAG = ['<', 'think>'].join('/');
/**
 * #2838 — A provider splits a model's words into thinking and answer at the first end tag. When the thinking itself quotes
 * that tag, the rest of it and the real end tag arrive as the answer, and were posted. What comes after the LAST tag is the
 * answer, in backticks or not. An answer without the tag is returned exactly as it came. `cut` counts characters.
 */
function afterLastEndTag(text) {
  const at = typeof text === 'string' ? text.lastIndexOf(END_TAG) : -1;
  if (at < 0) return { text, cut: 0 };
  const from = at + END_TAG.length;
  return { text: text.slice(from).trimStart(), cut: from };
}

export const PROTOCOL_NAMES = Object.freeze(Object.keys(PROTOCOLS));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Call a model. The ONE call shape.
 *
 * @param {object} agent   {model, protocol, baseUrl, apiKeyRef, thinking, sampling}
 *                         — an entry from the model registry (#1197). `apiKeyRef`
 *                         is a REFERENCE; the key itself is resolved at call
 *                         time and never stored, logged or returned.
 * @param {Array}  messages [{role, content}]
 * @param {object} opts    per-call sampling + {transport, retries, apiKey, now}
 * @returns {Promise<{text, stopReason, usage, raw, attempts}>}
 */
/**
 * #1197 — THE PROBE: does this model id answer, and with which status CLASS?
 * Sends a one-token request through the same protocol shaping as a real call
 * and returns the class without asserting on the body — a probe MEASURES; it
 * does not decide. The body's head travels back because the gateway that
 * discarded 410 bodies is how "retired" got read as "busy" thirteen times
 * (#838). Semantics verified on #840: 401 = exists, auth is the gate · 410 =
 * retired, body carries the EOL date · plain-text 404 = no such id ·
 * problem+json 404 = entitlement. Run a deliberately fake id in the SAME
 * probe run as a control, or a 404 cannot be read.
 */
/**
 * #2530 — the one way any function here reaches a model: it returns the sender and the key together, after the model
 * address decision. On the real network the machine's model address list decides: an unlisted address is refused with
 * or without a key, and the key is read from the environment there, by the name the list allows, never taken from the
 * caller. An injected `opts.transport` (tests) never leaves the process, so it keeps the caller's key and skips the list.
 * `opts.modelAddresses` is the list as a test seam. Throws ModelAddressRefused.
 */
function senderFor(agent, opts) {
  if (opts.transport) return { transport: opts.transport, apiKey: opts.apiKey };
  const { apiKey } = authorizeModelCall({ baseUrl: agent?.baseUrl || DEFAULT_OLLAMA_URL, apiKeyRef: agent?.apiKeyRef ?? null },
    { env: opts.env ?? process.env, ...(opts.modelAddresses ? { list: opts.modelAddresses } : {}) });
  return { transport: defaultTransport, apiKey };
}

export async function probeModel(agent, opts = {}) {
  const protocol = PROTOCOLS[agent?.protocol];
  if (!protocol) return { status: null, klass: 'unknown-protocol', reason: `unknown protocol ${JSON.stringify(agent?.protocol)}`, bodyHead: null };
  let transport, apiKey;
  try { ({ transport, apiKey } = senderFor(agent, opts)); }
  catch (e) { if (e instanceof ModelAddressRefused) return { status: null, klass: 'refused-address', reason: e.message, code: e.code, latencyMs: 0 }; throw e; }
  const { path, body } = protocol.request(agent.model, [{ role: 'user', content: 'ping' }], { maxTokens: 1 });
  const headers = modelRequestHeaders(agent, {
    apiKey, session: opts.session, seatKey: opts.seatKey, wake: opts.wake, wakeId: opts.wakeId, conversation: opts.conversation,
  });
  const base = String(agent.baseUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/, '');
  withDataPolicy(base, body);   // #1447 — probe under the policy the live calls run under
  const started = Date.now();
  let res;
  try { res = await transport({ url: base + path, headers, body, signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000) }); }
  catch (e) { return { status: null, klass: 'unreachable', reason: e?.message ?? String(e), latencyMs: Date.now() - started }; }
  const k = classifyStatus(res.status);
  // #2530 — the reply is READ to classify it and never returned: a probe pointed at an address it should not reach must
  // not carry that address's answer back to whoever asked. What the room needs from it travels as fields instead.
  const bodyHead = (res.rawBody ?? '').slice(0, 400);
  const contentType = /problem\+json/i.test(bodyHead) || (res.body && typeof res.body === 'object' && ('title' in res.body || 'detail' in res.body)) ? 'problem+json' : (res.body && typeof res.body === 'object' ? 'json' : 'text');
  let klass = k.action === 'ok' ? 'answers' : k.reason;
  if (res.status === 401 || res.status === 403) klass = 'exists-auth-gated';
  else if (res.status === 410) klass = 'retired';
  else if (res.status === 404) klass = contentType === 'problem+json' ? 'entitlement' : 'no-such-id';
  // First live hosted reading, 2026-09-06 (#1203 via #1197): OpenRouter answers a
  // fake id with 400 `{"error":{"message":"<id> is not a valid model ID"}}`, not a
  // 404. A 400 whose body SAYS the model does not exist is no-such-id; a 400 that
  // says anything else stays a client error, because a malformed request must not
  // read as a missing model.
  else if (res.status === 400 && /not a valid model|model not found|no such model|does not exist|unknown model/i.test(bodyHead)) klass = 'no-such-id';
  // #838 — a retired model's reply carries its end-of-life date; only the date travels.
  const retiredOn = klass === 'retired' ? (bodyHead.match(/\b(\d{4}-\d{2}-\d{2})\b/)?.[1] ?? null) : null;
  return { status: res.status, klass, reason: k.reason, contentType, bodyChars: (res.rawBody ?? '').length, ...(klass === 'retired' ? { retiredOn } : {}), latencyMs: Date.now() - started };
}

/** #1447 — true for openrouter.ai and its subdomains, by parsed HOST, never by substring. */
function isOpenRouter(base) {
  try { const h = new URL(base).hostname; return h === 'openrouter.ai' || h.endsWith('.openrouter.ai'); }
  catch { return false; }
}

/** #1447 — one policy for every request that leaves for OpenRouter: real calls AND probes. */
function withDataPolicy(base, body) {
  if (isOpenRouter(base)) body.provider = { ...(body.provider || {}), data_collection: 'deny' };
  return body;
}

export async function callModel(agent, messages, opts = {}) {
  const protocol = PROTOCOLS[agent?.protocol];
  if (!protocol) {
    throw new ModelAssertionError('protocol', `unknown protocol ${JSON.stringify(agent?.protocol)} — `
      + `known: ${PROTOCOL_NAMES.join(', ')}`);
  }
  if (!Array.isArray(messages) || !messages.length) {
    throw new ModelAssertionError('messages', 'at least one message is required');
  }

  // Role sampling first, per-call on top: the ROLE owns the defaults and the
  // call may override one knob without restating the rest.
  const sampling = { ...samplingOf(agent.sampling || {}), ...samplingOf(opts) };
  const maxRetries = opts.retries ?? 3;

  const promptTokens = approxTokens(messages.map((m) => m.content).join('\n'));
  const budget = runawayBudget(promptTokens, Math.max(DEFAULT_MAX_TOKENS, Number(opts.maxTokens) || 0));

  // #1196 — TOOL GRANTS are deliberately NOT part of `sampling`. Sampling is a
  // whitelist of generation knobs, and a capability that rode through it could be
  // widened by an agent's own sampling block. What a colleague may reach is a
  // grant, decided where agents are defined, and it travels on its own channel.
  const grants = { tools: opts.tools ?? agent.tools ?? null, thinking: opts.thinking ?? agent.thinking, ...(opts.effort ? { effort: opts.effort } : {}) };
  const { transport, apiKey } = senderFor(agent, opts);   // #2530 — refused here, before anything is shaped or sent, if the address is not listed
  const { path, body } = protocol.request(agent.model, messages, sampling, grants);
  const headers = modelRequestHeaders(agent, {
    apiKey, session: opts.session, seatKey: opts.seatKey, wake: opts.wake, wakeId: opts.wakeId, conversation: opts.conversation,
  });

  const base = String(agent.baseUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/, '');
  // #1447 — OpenRouter's "no providers that retain or train on prompts" is an
  // ACCOUNT toggle, and it gets turned off to evaluate models. The room's own
  // traffic carries its policy per request instead of inheriting that switch.
  // OpenRouter hosts only: the field is theirs, and another OpenAI-shaped host
  // may reject a parameter it does not know.
  withDataPolicy(base, body);
  // #1438 — `opts.timeoutMs`: how long the whole call may take, its tries included. Without it there is no limit here,
  // except for a model on this machine (LOCAL_LIMIT_MS, #1228).
  const limitMs = opts.timeoutMs || (base.startsWith('http:') ? LOCAL_LIMIT_MS : null);
  const request = { url: base + path, headers, body, ...(limitMs ? { signal: AbortSignal.timeout(limitMs) } : {}) };
  const startedAt = Date.now();
  const send = async () => {
    if (opts.beforeSend) await opts.beforeSend();   // #2853 — each try sends the conversation again, so each is asked about
    try { return await transport(request); }
    catch (e) {
      const ranOut = request.signal?.aborted === true;
      if (!ranOut && !FETCH_GAVE_UP.has(e?.cause?.code)) throw e;
      throw new ModelTimeoutError({ waitedMs: Date.now() - startedAt, limitMs: ranOut ? limitMs : null, cause: e });
    }
  };

  let attempt = 0; let lastRetryable = null;
  for (;;) {
    attempt += 1;
    const res = await send();
    const klass = classifyStatus(res.status);

    if (klass.action === 'retry') {
      // ⛔ The body travels with every 4xx/5xx, retried or not. See ModelRefusedError.
      lastRetryable = new ModelRefusedError(res.status, klass.reason, res.rawBody, { attempts: attempt });
      if (attempt > maxRetries) throw lastRetryable;
      await sleep(opts.backoffMs ?? Math.min(8000, 250 * 2 ** (attempt - 1)));
      continue;
    }
    if (klass.action === 'retire') {
      throw new ModelRefusedError(res.status, klass.reason, res.rawBody, { retire: agent.model, attempts: attempt });
    }
    if (klass.action === 'refuse') {
      throw new ModelRefusedError(res.status, klass.reason, res.rawBody, {
        attempts: attempt,
        // The REFERENCE, never the key. A log line is a place a secret goes to live forever.
        apiKeyRef: agent.apiKeyRef ?? null,
      });
    }

    const out = protocol.read(res.body);
    // #1196 — every protocol answers the same question the same way. A caller
    // that must branch on `undefined` to ask "did it call a tool" will forget to,
    // and a forgotten branch here loses the call silently.
    if (!Array.isArray(out.toolCalls)) out.toolCalls = [];
    // #2838 — before every check below, so a reply with nothing after the tag is an ordinary empty one. The record says how
    // much was cut, on a turn that fails too, and never the words.
    const anomalies = [];
    const came = out.text; const answer = afterLastEndTag(came);
    if (answer.cut) { out.text = answer.text; anomalies.push(`thinking-cut-from-answer:${answer.cut}`); }

    // ── ASSERTIONS, in the order that makes the failure most informative ──

    // 1. A `length` stop is a CONFIGURATION failure, not a model verdict
    //    (#1067 §5, reproduced by two seats). Returning the truncated text as
    //    if it were an answer is how a cut-off sentence becomes a finding.
    // #1196 — a TOOL CALL is a complete turn, not a cut-off one. Before the tool
    // channel existed, every non-stop finish meant a spent budget, so this guard
    // correctly rejected them all. `tool_calls` with calls in hand is the model
    // doing exactly what it was granted; treating it as a failed generation is
    // how a working channel would look broken on its first live call.
    const calledTools = out.toolCalls.length > 0;
    if (out.stopReason && out.stopReason !== 'stop' && !(out.stopReason === 'tool_calls' && calledTools)) {
      // ⚠️ TWO DIFFERENT FAILURES WEAR THIS ONE NAME, and they need opposite
      // fixes. Found on this adapter's first live call: a thinking model spent
      // its whole budget reasoning and returned `content: ""` — raising the
      // budget is right. A model cut off mid-sentence with text in hand is the
      // other one. Reporting both as "truncated" sends the reader to the wrong
      // fix half the time, so the error says WHICH.
      const producedNothing = !String(out.text).trim();
      const reasoned = !!String(out.thinking ?? '').trim();
      const detail = producedNothing && reasoned
        ? `expected "stop", got ${JSON.stringify(out.stopReason)}, and the model produced NO ANSWER `
          + 'AT ALL — the entire budget went into reasoning before it began replying. Raise the token '
          + 'budget or turn thinking off for this role; the answer is not truncated, it never started.'
        : producedNothing
          ? `expected "stop", got ${JSON.stringify(out.stopReason)}, and the response carries no text. `
            + 'The budget was spent before any answer was written.'
          : `expected "stop", got ${JSON.stringify(out.stopReason)}. A non-stop finish is a `
            + 'configuration failure — the answer is truncated, not complete.';
      throw new ModelAssertionError('stopReason', detail, {
        stopReason: out.stopReason, usage: out.usage, attempts: attempt, anomalies,
        producedNothing, reasoned,
        // A truncated answer is EVIDENCE, not garbage: carry an excerpt so the
        // caller can see where it stopped without re-running a 46-second call.
        excerpt: String(out.text).slice(0, 200) || null,
      });
    }

    // 2. The runaway guard, applied to what actually came back. The budget is
    //    sized to THIS prompt, which is why it catches a repetition loop that
    //    maxTokens sails past.
    const produced = out.usage.completionTokens ?? approxTokens(came);   // #2838 — all of it was generated, the cut part too
    if (produced > budget) {
      // #1435 — a failed call still spent tokens; the row must be able to say how many.
      const err = new RunawayGenerationError(produced, budget, promptTokens);
      err.usage = out.usage; err.stopReason = out.stopReason ?? null; err.attempts = attempt; err.anomalies = anomalies;
      throw err;
    }

    // 3. A thinking model that reports ZERO reasoning tokens is an ANOMALY ON
    //    THE ROW, not a reason to throw the answer away. #1352: this used to be
    //    an assertion, and it discarded 9 of 378 resident turns after 80–516 s
    //    of generation each — eight and a half minutes of text once — every one
    //    reading, from the room, as a seat that never woke. The guard was
    //    written for cost accounting (#1294: a thinking model that reports no
    //    reasoning is a fact the ledger needs); the remedy chosen punished the
    //    reader for the ledger's problem. The answer text is the answer. The
    //    missing count is a fact about the usage row, so that is where it goes:
    //    `anomalies: ['zero-reasoning-tokens']`, carried to the ledger by the
    //    callers, so "how often does this provider skip reasoning" is one query
    //    and the answer still reached the room.
    //    ⛔ Refuse only what is actually unusable — empty text (below) or a
    //    provider error (above). A refusal must never fire on a row that has
    //    an answer in it.
    if (agent.thinking && out.usage.reasoningTokens === 0) anomalies.push('zero-reasoning-tokens');

    // 4. Empty text is a failure with a name, not an empty string handed on.
    //    ⛔ An empty result and a failed call must never look identical.
    //    #1196 — EXCEPT when the turn is a tool call. A colleague that answers
    //    "let me look that up" in prose AND calls the tool has said nothing
    //    useful twice; silence plus a call is the correct shape, and rejecting
    //    it would make the well-behaved case the failing one.
    if (!String(out.text).trim() && !calledTools) {
      throw new ModelAssertionError('nonEmpty',
        'the provider returned success and no text. An empty answer and a failed call are '
        + 'different facts and the caller must be able to tell them apart.',
        // #1435 — the finish reason too: "empty with stop" and "empty at length" are different facts.
        { usage: out.usage, attempts: attempt, stopReason: out.stopReason ?? null, anomalies });
    }

    return { ...out, raw: res.body, attempts: attempt, anomalies };
  }
}

/**
 * Ask Ollama to drop a model from VRAM. The GPU on this machine is shared with
 * another local process (#1067 §4), so this is a courtesy to a NEIGHBOUR, not
 * an optimisation — and it is best-effort by design: failing to unload must
 * never fail the work that just succeeded.
 */
export async function courtesyUnload(agent, opts = {}) {
  if (agent?.protocol !== 'ollama-native') return { unloaded: false, reason: 'not an Ollama model' };
  try {
    // #2530 — the same decision as every other call; a refusal is an answer here too, since this never throws
    const { transport } = senderFor(agent, opts);
    const base = String(agent.baseUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/, '');
    const res = await transport({
      url: `${base}/api/generate`,
      headers: { 'Content-Type': 'application/json' },
      body: { model: agent.model, prompt: '', keep_alive: 0 },
    });
    return { unloaded: res.status >= 200 && res.status < 300, status: res.status };
  } catch (e) {
    return { unloaded: false, reason: e.message };
  }
}
