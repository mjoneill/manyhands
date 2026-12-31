/**
 * #2530 slice A — which model addresses this machine may call, and which key each may receive.
 *
 * A model record (on the board, in an agent, or handed to the extractor) names an address (`baseUrl`) and the NAME of
 * an environment variable that holds its key (`apiKeyRef`). Both are written by callers, so on their own they decide
 * nothing: a record that named another address, or another variable, would send this machine's key — or, with no key
 * at all, everything the agent is reading — wherever it pointed. The decision lives here instead, in a list kept ON THE
 * MACHINE (never on the board), and it is taken on every call, at the moment the key is read.
 *
 *   { "addresses": [ { "url": "https://openrouter.ai", "key": "OPENROUTER_API_KEY" },
 *                    { "url": "http://127.0.0.1:11434" } ] }
 *
 * Rules, each a refusal before any byte is sent:
 *   - the address must be on the list: scheme, host and port exactly (the path is free; the key goes to a HOST);
 *   - https, except a model on this machine (localhost, 127.0.0.1, [::1]), which may be http and never gets a key;
 *   - no user name or password in the address;
 *   - a record that names a key may only name the one its address is listed with;
 *   - an address that is not listed is not called at all, with or without a key;
 *   - no list, an unreadable one, or one that is not this shape: every call is refused, and the reason names the file.
 * One loosening, for this machine only: an entry `{ "url": "http://127.0.0.1", "anyPort": true }` lists every port on
 * that loopback host. It is refused on any other host, and it can never carry a key. It exists for test servers, whose
 * stand-in models listen on a port chosen at start; a production list names its local model's port.
 * An entry for a model on this machine may also carry `"queueAt": "/path"`: where its gate says who is waiting (#1228,
 * core/model-wait.mjs). It decides nothing here, so a wrong one never stops a call.
 * Redirects are refused by the callers' fetch (`redirect: 'error'`), so a listed host cannot pass the call on.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MODEL_ADDRESSES_ENV = 'SCRUM_MODEL_ADDRESSES_FILE';
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const KEY_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;

export class ModelAddressRefused extends Error {
  constructor(code, message) { super(message); this.name = 'ModelAddressRefused'; this.code = code; }
}

/** The list's path: SCRUM_MODEL_ADDRESSES_FILE, else ~/.config/manyhands/model-addresses.json. */
export function modelAddressesFile(env = process.env) {
  const set = typeof env?.[MODEL_ADDRESSES_ENV] === 'string' ? env[MODEL_ADDRESSES_ENV].trim() : '';
  return set || path.join(os.homedir(), '.config', 'manyhands', 'model-addresses.json');
}

/** Parse an address into { origin, loopback, protocol }. Throws ModelAddressRefused('BAD_ADDRESS'). */
function addressOf(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { throw new ModelAddressRefused('BAD_ADDRESS', `${JSON.stringify(String(raw).slice(0, 120))} is not an address`); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ModelAddressRefused('BAD_ADDRESS', `${u.protocol} is not a model address scheme (https, or http on this machine)`);
  if (u.username || u.password) throw new ModelAddressRefused('BAD_ADDRESS', 'a model address may not carry a user name or password');
  const loopback = LOOPBACK.has(u.hostname);
  if (u.protocol === 'http:' && !loopback) throw new ModelAddressRefused('NOT_HTTPS', `${u.origin} is not https; only a model on this machine may be called over http`);
  return { origin: u.origin, loopback, protocol: u.protocol };
}

/**
 * Read and check the list. Returns [{ origin, loopback, key }]. Throws ModelAddressRefused with code LIST_MISSING,
 * LIST_UNREADABLE or LIST_INVALID; the message names the file, never a key's value (the list holds only NAMES).
 */
export function readModelAddresses(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) {
    if (e?.code === 'ENOENT') throw new ModelAddressRefused('LIST_MISSING', `no model address list at ${file}: no model is called until it exists (set ${MODEL_ADDRESSES_ENV} or create it)`);
    throw new ModelAddressRefused('LIST_UNREADABLE', `the model address list at ${file} cannot be read (${e?.code || 'error'}): no model is called`);
  }
  let doc;
  try { doc = JSON.parse(text); } catch { throw new ModelAddressRefused('LIST_INVALID', `the model address list at ${file} is not JSON: no model is called`); }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.addresses)) throw new ModelAddressRefused('LIST_INVALID', `the model address list at ${file} needs an "addresses" array: no model is called`);
  const out = [];
  for (const [i, entry] of doc.addresses.entries()) {
    const where = `${file}, entry ${i + 1}`;
    if (!entry || typeof entry !== 'object' || typeof entry.url !== 'string') throw new ModelAddressRefused('LIST_INVALID', `${where}: each entry needs a "url"`);
    let a;
    try { a = addressOf(entry.url); } catch (e) { throw new ModelAddressRefused('LIST_INVALID', `${where}: ${e.message}`); }
    const key = entry.key ?? null;
    if (key !== null && (typeof key !== 'string' || !KEY_NAME.test(key))) throw new ModelAddressRefused('LIST_INVALID', `${where}: "key" must be an environment variable NAME (A-Z, 0-9, _), never a value`);
    if (key !== null && a.loopback) throw new ModelAddressRefused('LIST_INVALID', `${where}: a model on this machine is never given a key`);
    const anyPort = entry.anyPort === true;
    if (entry.anyPort !== undefined && typeof entry.anyPort !== 'boolean') throw new ModelAddressRefused('LIST_INVALID', `${where}: "anyPort" is true or false`);
    if (anyPort && !a.loopback) throw new ModelAddressRefused('LIST_INVALID', `${where}: "anyPort" is only for a model on this machine`);
    if (anyPort && new URL(entry.url).port) throw new ModelAddressRefused('LIST_INVALID', `${where}: "anyPort" lists every port, so the url names none`);
    out.push({ origin: a.origin, loopback: a.loopback, key, ...(anyPort ? { anyPortOf: `${new URL(entry.url).protocol}//${new URL(entry.url).hostname}` } : {}), ...(entry.queueAt !== undefined ? { queueAt: entry.queueAt } : {}) });
  }
  return out;
}

/**
 * THE decision, taken on every call. `record` is { baseUrl, apiKeyRef } as the caller holds it right now.
 * Returns { origin, apiKey } — apiKey read from `env` only here, and only when the list allows it for this address;
 * undefined when the record names no key. Throws ModelAddressRefused (NOT_LISTED, KEY_NOT_ALLOWED, KEY_TO_LOCAL,
 * NOT_HTTPS, BAD_ADDRESS, or a LIST_* code) before anything is sent.
 *
 * `list` is a test seam: an array already in readModelAddresses' shape. Production passes nothing and the file is read
 * again on every call, so a list edited while a process runs takes effect on its next call.
 */
export function authorizeModelCall(record, { env = process.env, file = modelAddressesFile(env), list = null } = {}) {
  const entries = list ?? readModelAddresses(file);
  const a = addressOf(record?.baseUrl);
  const host = `${a.protocol}//${new URL(a.origin).hostname}`;
  const entry = entries.find((e) => e.origin === a.origin) ?? entries.find((e) => e.anyPortOf && a.loopback && e.anyPortOf === host);
  if (!entry) throw new ModelAddressRefused('NOT_LISTED', `${a.origin} is not on this machine's model address list (${list ? 'the given list' : file}); it is not called, with or without a key`);
  const ref = record?.apiKeyRef ?? null;
  if (ref === null || ref === undefined || ref === '') return { origin: a.origin, apiKey: undefined };
  if (typeof ref !== 'string' || !KEY_NAME.test(ref)) throw new ModelAddressRefused('KEY_NOT_ALLOWED', 'apiKeyRef must be an environment variable NAME');
  if (a.loopback) throw new ModelAddressRefused('KEY_TO_LOCAL', `${a.origin} is a model on this machine, and a model on this machine is never given a key (the record names ${ref})`);
  if (entry.key !== ref) throw new ModelAddressRefused('KEY_NOT_ALLOWED', `${a.origin} is listed ${entry.key ? `for ${entry.key}` : 'with no key'}, not ${ref}; this machine does not send ${ref} there`);
  const v = env?.[ref];
  return { origin: a.origin, apiKey: typeof v === 'string' && v ? v : undefined };
}
