/**
 * #2681 — /api/changes reads a since= window by index, and a guest away for days still wakes.
 *
 * REAL REST server, REAL executor, conversations unit on, a fresh store with no history frontier (the path the live board
 * takes). The executor meter logs every query's sha256 prefix (slow threshold 0), so the rows below see what was SENT.
 * The cut limit is lowered to 500 commits for the test (SCRUM_CHANGES_WINDOW_MAX_COMMITS); the store holds 3,000.
 *
 *   S1  a since= read sends neither whole-history scan, and answers the window's newest posts
 *   S2  a guest's read from 10 days ago answers 200 (not the slow scan that fails), and says it was cut
 *   S3  walking nextBefore from that reply serves every post of the window exactly once, then stops
 *   S4  the guest's "left out" line says the list was cut, instead of quoting totals it cannot know
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { WRITE_PROTOCOL, WRITE_PROTOCOL_HEADER } from '../core/graph-client.mjs';
import { feedQuery, postFeedQuery, windowFloor } from '../core/logborn-feed.mjs';
import { fetchBoundedChanges } from '../core/guest-loop.mjs';
import { changesCutLine } from '../core/guest-chat.mjs';

const T = { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)', timeout: 180000 };
const DSID = 'chg-index-test';
const sha16 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
const BK = 'urn:scrum:bookkeeping:executor';
const X = 'urn:ex:', XSD = 'http://www.w3.org/2001/XMLSchema#dateTime';
const ENTITY = 'https://scrumboard.local/entity/';
const RECBY = 'urn:ex:recordedBy', POSTSEQ = 'https://scrumboard.local/ns#postSeq', TEXT = 'https://schema.org/text';
const N = 3000, CAP = 500, STEP_MS = 10 * 60_000;        // a commit every 10 minutes: 3,000 commits ≈ 21 days
const NOW = Date.now();
const atOf = (seq) => new Date(NOW - (N - seq) * STEP_MS - 60_000).toISOString();

const ROSTER_FILE = path.join(os.tmpdir(), `chg-index-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' },
  board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));

let exec = null;
let store = null;
let rest = null;
const update = async (sparql) => {
  const health = await (await fetch(`${exec.baseUrl}/health`)).json();
  const r = await fetch(`${exec.baseUrl}/update`, { method: 'POST', headers: { 'content-type': 'application/sparql-update', 'x-op-id': `${X}op/test/2681s/${crypto.randomUUID()}`, 'x-epoch': String(health.epoch), [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL }, body: sparql });
  assert.equal(r.status, 200, `a planted update applied (${r.status} ${(await r.text()).slice(0, 300)})`);
};
before(async () => {
  if (!HAVE_PY) return;
  store = tmpStore('chg-index-store-');
  exec = await startExecutor({ store, datasetId: DSID, create: true });
  for (let a = 1; a <= N; a += 400) {
    const seqs = Array.from({ length: Math.min(400, N - a + 1) }, (_, i) => a + i);
    const bk = seqs.map((s) => `<${X}op/post/s${s}> <${X}outcome> <${X}APPLIED> ; <${X}commitSeq> ${s} ; <${X}at> "${atOf(s)}"^^<${XSD}> ; <${X}actor> <${X}seat/ada> . <${ENTITY}s${s}> <${RECBY}> <${X}op/post/s${s}> .`).join('\n');
    const dflt = seqs.map((s) => `<${ENTITY}s${s}> <${POSTSEQ}> ${s} ; <${TEXT}> "synthetic post ${s}" .`).join('\n');
    await update(`INSERT DATA { GRAPH <${BK}> { ${bk} } ${dflt} }`);
  }
  await update(`DELETE { GRAPH <${BK}> { <${X}dataset> <${X}commitSeq> ?s } } INSERT { GRAPH <${BK}> { <${X}dataset> <${X}commitSeq> ${N} } } WHERE { GRAPH <${BK}> { <${X}dataset> <${X}commitSeq> ?s } }`);
  rest = await startRestServer({
    board: makeBoardFixture({ conversations: [], postSeqEpoch: '11111111-2222-4333-8444-555555555555', nextPostSeq: N + 1 }),
    env: {
      SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
      SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_EXECUTOR_METER: '1', SCRUM_EXECUTOR_METER_SLOW_MS: '0',
      SCRUM_CHANGES_WINDOW_MAX_COMMITS: String(CAP),
    },
  });
});
after(async () => {
  if (rest) await rest.stop();
  if (exec) await killExecutor(exec);
  if (store) fs.rmSync(store, { recursive: true, force: true });
  try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ }
});

const get = async (route) => {
  const res = await fetch(`${rest.baseUrl}${route}`, { signal: AbortSignal.timeout(60000) });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const changesBodies = () => new Set(rest.stderr().split('\n')
  .filter((l) => l.includes('executor-meter slow:') && l.includes('route=GET ^\\/api\\/changes$'))
  .map((l) => (l.match(/ body=([0-9a-f]{16}|-)/) || [])[1]).filter(Boolean));
const postIds = (body) => (body.changes || []).filter((c) => c.kind === 'conversation').map((c) => c.id);

test('#2681 S1 a since= read sends neither whole-history scan, and answers the window\'s newest posts', T, async () => {
  const since = atOf(N - 20);
  const r = await get(`/api/changes?since=${encodeURIComponent(since)}&limitPosts=5`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const seen = changesBodies();
  assert.ok(seen.size > 0, 'CONTROL: the meter logged the queries /api/changes sent');
  for (const scan of [feedQuery(0, { notBefore: windowFloor(since) }), postFeedQuery(0, { notBefore: windowFloor(since) })]) {
    assert.ok(!seen.has(sha16(scan)), 'a whole-history scan was sent for a 20-commit window');
  }
  assert.deepEqual(postIds(r.body), ['s2996', 's2997', 's2998', 's2999', 's3000']);
  assert.equal(r.body.totals.posts, 21, 'the window holds commits 2980..3000 (since is inclusive)');
  assert.equal(r.body.windowCut, undefined, 'a window inside the limit is not cut');
});

test('#2681 S2 a guest away 10 days still gets its page: 200, the newest posts, and a reply that says it was cut', T, async () => {
  const since = new Date(NOW - 10 * 24 * 3600_000).toISOString();
  const r = await get(`/api/changes?since=${encodeURIComponent(since)}&limitCards=20&limitPosts=20`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(postIds(r.body).at(-1), 's3000', 'the newest post is served');
  assert.equal(postIds(r.body).length, 20);
  assert.deepEqual(r.body.windowCut?.fromCommit, N - CAP + 1, 'the reply names the first commit it read');
  assert.equal(r.body.truncated.posts, true, 'and confesses the posts were cut');
  assert.ok(typeof r.body.nextBefore === 'string', 'and offers the next page back');
  const rows = await fetchBoundedChanges((p) => get(p), since);
  assert.equal(rows.length, 20, 'the guest\'s own read of the same window answers');
  assert.ok(rows.windowCut, 'and carries the cut to the guest');
});

test('#2681 S3 walking nextBefore through the cut window serves every post in it exactly once', T, async () => {
  const since = new Date(NOW - 10 * 24 * 3600_000).toISOString();
  const want = [];
  for (let s = 1; s <= N; s++) if (Date.parse(atOf(s)) >= Date.parse(since)) want.push(`s${s}`);
  assert.ok(want.length > 2 * CAP, `PRECONDITION: the window spans several cuts (${want.length} posts)`);
  const got = [];
  let tok = null, pages = 0;
  do {
    const r = await get(`/api/changes?since=${encodeURIComponent(since)}&limitPosts=300&limitCards=0${tok ? `&before=${encodeURIComponent(tok)}` : ''}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    got.unshift(...postIds(r.body));
    tok = r.body.nextBefore;
    assert.ok(++pages < 40, 'the walk ends');
  } while (tok);
  assert.equal(new Set(got).size, got.length, 'no post is served twice');
  assert.deepEqual(got, want, 'every post of the window, oldest to newest');
});

test('#2681 S4 the guest\'s "left out" line says the list was cut, not a total it never counted', () => {
  const rows = Object.defineProperties([{ kind: 'conversation', id: 'a' }], {
    totals: { value: { posts: 40, cards: 0 } }, truncated: { value: { posts: true, cards: false } }, windowCut: { value: { fromCommit: 900 } },
  });
  const line = changesCutLine(rows);
  assert.match(line, /older/i, line);
  assert.doesNotMatch(line, /of 40 posts/, `a cut window's total is a floor, not the window: ${line}`);
  const whole = Object.defineProperties([{ kind: 'conversation', id: 'a' }], { totals: { value: { posts: 40, cards: 0 } }, truncated: { value: { posts: true, cards: false } } });
  assert.match(changesCutLine(whole), /39 of 40 posts/, 'CONTROL: an uncut window still quotes its count');
});

test('#2681 S3b a page that serves every row it read still offers the next page, until the window\'s real start', T, async () => {
  const since = new Date(NOW - 10 * 24 * 3600_000).toISOString();
  const want = [];
  for (let s = 1; s <= N; s++) if (Date.parse(atOf(s)) >= Date.parse(since)) want.push(`s${s}`);
  const got = [];
  let tok = null, pages = 0;
  do {   // a quota above the cut: each page serves its whole band, so only the cut says there is more
    const r = await get(`/api/changes?since=${encodeURIComponent(since)}&limitPosts=${2 * CAP}&limitCards=0${tok ? `&before=${encodeURIComponent(tok)}` : ''}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    if (pages === 0) assert.equal(r.body.truncated.posts, true, 'a cut page says its posts were cut even when it served every row it read');
    got.unshift(...postIds(r.body));
    tok = r.body.nextBefore;
    assert.ok(++pages < 40, 'the walk ends');
  } while (tok);
  assert.deepEqual(got, want, 'every post of the window, oldest to newest, none twice');
  assert.ok(pages >= Math.ceil(want.length / CAP), `PRECONDITION: the walk crossed every cut (${pages} pages)`);
});
