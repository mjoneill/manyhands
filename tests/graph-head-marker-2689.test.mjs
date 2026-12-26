/**
 * #2689 — a NEW delivery lane reads the executor's head (graphHeadOrNull in server.js) with MARKER_QUERY, an index
 * lookup of the commit marker, not with feedQuery(MAX). feedQuery's receipt branch matches every APPLIED receipt before
 * it filters `?seq > n` (the scan #2681 found): on the live store, 453k receipts on 12-26, about 780 ms to return one row.
 *
 * What is observed is the query text the server SENDS, through the executor meter's log line (`body=` is the sha256
 * prefix of the SPARQL), with the slow threshold at 0 so every call is logged. REAL executor, REAL REST server, the
 * log-born unit on, receipts written through the API first. Synthetic content only.
 *
 *   H1  CONTROL — the meter logs queries for POST /api/cursors/register (else H2's absence would prove nothing)
 *   H2  registering a new lane sends MARKER_QUERY and never feedQuery(MAX)
 *   H3  the head is the same either way: on this store with receipts, MARKER_QUERY and feedQuery(MAX) read to the same
 *       { through, epoch, epochBase, incarnation, incarnationFrom }, and the new lane's stored cursor is that head
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { feedQuery, feedRowsFromBindings, MARKER_QUERY } from '../core/logborn-feed.mjs';
import { loadCursors } from '../core/cursors.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';

const T = { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)', timeout: 90000 };
const DSID = 'head-marker-test';
const sha16 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
const HEAD_FIELDS = ({ through, epoch, epochBase, incarnation, incarnationFrom }) => ({ through, epoch, epochBase, incarnation, incarnationFrom });

let exec = null;
let store = null;
let rest = null;
let eventDir = null;
let tokDir = null;
const TOK = mintToken();
before(async () => {
  if (!HAVE_PY) return;
  store = tmpStore('head-marker-store-');
  eventDir = fs.mkdtempSync(path.join(os.tmpdir(), 'head-marker-events-'));
  tokDir = fs.mkdtempSync(path.join(os.tmpdir(), 'head-marker-tok-'));
  const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  fs.writeFileSync(path.join(tokDir, 'seat-tokens.json'), JSON.stringify({ seats: { ada: { credentials: [{ tokenHash: hashToken(TOK), scope: 'admin',
    issuedAt: at(-1), expiresAt: at(24), issuedBy: 'test', revokedAt: null, note: null }] } } }));
  exec = await startExecutor({ store, datasetId: DSID, create: true });
  rest = await startRestServer({
    env: {
      SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_EVENT_LOG_DIR: eventDir,
      SCRUM_GRAPH_UNIT_LOGBORN: '1', SCRUM_SEAT_TOKENS: path.join(tokDir, 'seat-tokens.json'), SCRUM_AUTH: 'required', SCRUM_EXECUTOR_METER: '1', SCRUM_EXECUTOR_METER_SLOW_MS: '0',
    },
  });
  for (let i = 0; i < 3; i++) {   // receipts in the store, so feedQuery(MAX) has something to scan
    const r = await call('POST', '/api/memories', { owner: 'ada', title: `head marker ${i}`, body: 'synthetic' });
    assert.equal(r.status, 201, JSON.stringify(r.body) + rest.stderr().slice(-1500));
  }
});
after(async () => {
  if (rest) await rest.stop();
  if (exec) await killExecutor(exec);
  for (const d of [store, eventDir, tokDir]) if (d) fs.rmSync(d, { recursive: true, force: true });   // the suite's tmp-leak check
});

async function call(method, route, body) {
  const r = await fetch(`${rest.baseUrl}${route}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${TOK}` }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { json = text; }
  return { status: r.status, body: json };
}
const execQuery = async (sparql) => {
  const r = await fetch(`${exec.baseUrl}/query`, { method: 'POST', headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: sparql });
  assert.equal(r.status, 200, `the executor answered ${r.status}`);
  return (await r.json()).results.bindings;
};
/** body hashes the meter logged for POST /api/cursors/register, as the server's stderr holds them now */
const registerBodies = () => new Set(rest.stderr().split('\n')
  .filter((l) => l.includes('executor-meter slow:') && l.includes('route=POST ^\\/api\\/cursors\\/register$'))
  .map((l) => (l.match(/ body=([0-9a-f]{16}|-)/) || [])[1]).filter(Boolean));

let lane = 0;
const register = async () => {
  const id = `marker2689.t${++lane}`;
  const r = await call('POST', '/api/cursors/register', { registrySeatId: id });
  assert.equal(r.status, 200, JSON.stringify(r.body) + rest.stderr().slice(-1500));
  return `registry:${id}`;
};

test('H1 CONTROL: the meter logs the queries a lane registration sends', T, async () => {
  await register();
  assert.ok(registerBodies().size > 0, `no meter line for /api/cursors/register; stderr tail:\n${rest.stderr().slice(-2000)}`);
});

test('H2 a new lane reads the head with MARKER_QUERY, never the whole-history feedQuery(MAX)', T, async () => {
  await register();
  const seen = registerBodies();
  assert.ok(seen.has(sha16(MARKER_QUERY)), `MARKER_QUERY (${sha16(MARKER_QUERY)}) was not sent; sent: ${[...seen].join(', ')}`);
  assert.ok(!seen.has(sha16(feedQuery(Number.MAX_SAFE_INTEGER))), `feedQuery(MAX) (${sha16(feedQuery(Number.MAX_SAFE_INTEGER))}) was sent`);
});

test('H3 the head is the same either way, and a new lane starts at it', T, async () => {
  const viaMarker = HEAD_FIELDS(feedRowsFromBindings(await execQuery(MARKER_QUERY)));
  const viaFeed = HEAD_FIELDS(feedRowsFromBindings(await execQuery(feedQuery(Number.MAX_SAFE_INTEGER))));
  assert.ok(viaFeed.through >= 3, `the store has receipts (head ${viaFeed.through})`);
  assert.deepEqual(viaMarker, viaFeed);
  const key = await register();
  const s = loadCursors(eventDir).seats[key];
  assert.ok(s, `no cursor stored for ${key}`);
  assert.equal(s.graph_acked, viaMarker.through);
  assert.equal(s.graph_epoch, viaMarker.epoch);
  assert.equal(s.graph_incarnation ?? null, viaMarker.incarnation);
});
