/**
 * #2184, second half — the `since=` floor must reach the path a store WITHOUT a history frontier takes.
 *
 * The first fix (d61daf53) bounded both feed queries in handleChangesFromGraph, the path a VALID frontier selects. A store
 * with no frontier falls through to the older path in handleChanges, which still sent `feedQuery(after)` and
 * `postFeedQuery(after)` with no floor. Measured on the live board 2026-12-08 18:58Z: every slow posts query on
 * `GET /api/changes` hashed to the UNBOUNDED `postFeedQuery(0)` text (meter body 340879649789ec67), so the deployed fix
 * never ran there, and a `since=` read still fetched every post ever committed.
 *
 * What is observed here is the query text the server SENDS, through the executor meter's own log line (its `body=` field
 * is the sha256 prefix of the SPARQL), with the slow threshold at 0 so every call is logged. REAL executor, REAL REST
 * server, conversations unit on, a fresh store (no frontier). Synthetic content only.
 *
 *   N1  CONTROL — the meter logs posts-label queries for `GET /api/changes` (else N2's absence would prove nothing)
 *   N2  a `since=<ISO>` read sends the BOUNDED post feed (notBefore = windowFloor(since)) and never the unbounded one
 *   N3  the same holds for the receipt feed (feedQuery)
 *   N4  the window still answers: a post written now is a row of a `since=<a minute ago>` read
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { feedQuery, postFeedQuery, windowFloor } from '../core/logborn-feed.mjs';

const T = { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)', timeout: 90000 };
const DSID = 'chg-floor-test';
const sha16 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);

const ROSTER_FILE = path.join(os.tmpdir(), `chg-floor-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' },
  board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));

let exec = null;
let store = null;
let rest = null;
before(async () => {
  if (!HAVE_PY) return;
  store = tmpStore('chg-floor-store-');
  exec = await startExecutor({ store, datasetId: DSID, create: true });
  rest = await startRestServer({
    board: makeBoardFixture({ conversations: [], postSeqEpoch: '11111111-2222-4333-8444-555555555555', nextPostSeq: 1 }),
    env: {
      SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
      SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_EXECUTOR_METER: '1', SCRUM_EXECUTOR_METER_SLOW_MS: '0',
    },
  });
});
after(async () => {
  if (rest) await rest.stop();
  if (exec) await killExecutor(exec);
  if (store) fs.rmSync(store, { recursive: true, force: true });   // the suite's tmp-leak check fails a run that leaves it
  try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ }
});

const get = async (route) => {
  const res = await fetch(`${rest.baseUrl}${route}`, { signal: AbortSignal.timeout(30000) });
  return { status: res.status, body: await res.json().catch(() => null) };
};
/** body hashes the meter logged for GET /api/changes, as the server's stderr holds them now */
const changesBodies = () => new Set(rest.stderr().split('\n')
  .filter((l) => l.includes('executor-meter slow:') && l.includes('route=GET ^\\/api\\/changes$'))
  .map((l) => (l.match(/ body=([0-9a-f]{16}|-)/) || [])[1]).filter(Boolean));

test('N1 CONTROL: the meter logs the queries a since= read of /api/changes sends', T, async () => {
  const r = await get(`/api/changes?since=${encodeURIComponent(new Date(Date.now() - 60_000).toISOString())}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(changesBodies().size > 0, `no meter line for /api/changes; stderr tail:\n${rest.stderr().slice(-2000)}`);
});

test('N2 a since= read on a store with no frontier sends the BOUNDED post feed, never the unbounded one', T, async () => {
  const since = new Date(Date.now() - 5 * 60_000).toISOString();
  const r = await get(`/api/changes?since=${encodeURIComponent(since)}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const seen = changesBodies();
  assert.ok(seen.has(sha16(postFeedQuery(0, { notBefore: windowFloor(since) }))), `bounded post feed not sent; saw ${[...seen].join(' ')}`);
  assert.ok(!seen.has(sha16(postFeedQuery(0))), 'the unbounded post feed (every post ever committed) was sent');
});

test('N3 the receipt feed is bounded the same way', T, async () => {
  const since = new Date(Date.now() - 7 * 60_000).toISOString();
  const r = await get(`/api/changes?since=${encodeURIComponent(since)}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const seen = changesBodies();
  assert.ok(seen.has(sha16(feedQuery(0, { notBefore: windowFloor(since) }))), `bounded receipt feed not sent; saw ${[...seen].join(' ')}`);
  assert.ok(!seen.has(sha16(feedQuery(0))), 'the unbounded receipt feed was sent');
});

test('N4 the window still answers: a post written now is a row of a since= read', T, async () => {
  const since = new Date(Date.now() - 60_000).toISOString();
  const res = await fetch(`${rest.baseUrl}/api/conversations`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ author: 'ada', body: 'floor row N4 synthetic' }), signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  assert.equal(res.status, 201, text);
  const posted = JSON.parse(text);
  const r = await get(`/api/changes?since=${encodeURIComponent(since)}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ids = (r.body.changes || []).filter((x) => x.kind === 'conversation').map((x) => x.id ?? x.entity?.id);
  assert.ok(ids.includes(posted.id), `post ${posted.id} missing from ${JSON.stringify(r.body.changes)}`);
});
