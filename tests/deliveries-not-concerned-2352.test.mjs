/**
 * #2352 — THE RECEIPT READ SAYS WHEN A POST IS NOT FOR YOU. A seat's connector closes each post it saw by reading its
 * receipt row: GET /api/deliveries?to=<seat>&conversation=<postId>. The board (#1902) offers a row only to the seats a post
 * CONCERNS (core/seat-inbox.mjs concernedSeats: named by key, name or alias, in `mentions`, or a talk participant; never
 * the author). So an empty answer meant two different things — "your row is not written yet" and "there will never be a
 * row" — and a connector could not tell them apart, so it retried the second kind for 24 hours.
 *
 * INTERFACE PINNED HERE: when BOTH `to` and `conversation` are given, the answer holds no rows, and the board can read the
 * post and finds it does not concern `to`, the answer adds `notConcerned: true`. Otherwise the key is absent: a post that
 * concerns the seat but has no row yet, a post the board cannot find, a list without both filters. Rows, when present,
 * are answered exactly as before.
 *
 * Every test boots with the reconciler OFF (SCRUM_SEAT_INBOX=0), so no row is ever written and the flag is the only thing
 * that differs between a concerned and an unconcerned post.
 *
 *   N1 a post that names nobody: notConcerned for any seat
 *   N2 a post that names the seat by key, by display name, or by alias: no flag, though there is no row yet
 *   N3 a talk post: its participants get no flag, a seat outside the talk does
 *   N4 the author's own post, naming herself: notConcerned for her
 *   N5 a post the board does not hold, and a list without both filters: no flag
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const T = { skip: SKIP, timeout: 120000 };
const DSID = 'nc-2352';
const KEYED = ['ada', 'gizmo', 'kit'];
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-2352-'));
const DATA = path.join(TMP, 'data'); fs.mkdirSync(DATA);
const ROSTER = path.join(TMP, 'roster.json');
fs.writeFileSync(ROSTER, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' },
  gizmo: { name: 'Gizmondo', glyph: 'g', color: '#c4a07c', aliases: ['Giz'] },
  kit: { name: 'Kit', glyph: 'k', color: '#a07cc4' },
  board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' },
} }));
const TOK = Object.fromEntries(KEYED.map((s) => [s, mintToken()]));
const TOKENS = path.join(TMP, 'seat-tokens.json');
{
  const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  fs.writeFileSync(TOKENS, JSON.stringify({ seats: Object.fromEntries(KEYED.map((s) => [s, { credentials: [{ tokenHash: hashToken(TOK[s]), scope: 'act', issuedAt: at(-1), expiresAt: at(24), issuedBy: 'test', revokedAt: null, note: null }] }])) }));
}

let exec, rest;
const EXEC_STORE = SKIP ? null : tmpStore('nc-2352-store-');
before(async () => {
  if (SKIP) return;
  exec = await startExecutor({ store: EXEC_STORE, datasetId: DSID, create: true });
  rest = await startRestServer({ board: makeBoardFixture(), env: {
    SCRUM_ROSTER_FILE: ROSTER, SCRUM_SEAT_TOKENS: TOKENS, SCRUM_AUTH: '', SCRUM_DATA_DIR: DATA,
    SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_GRAPH_UNIT_LOGBORN: '1',
    SCRUM_SEAT_INBOX: '0',
  } });
});
after(async () => {
  if (rest) await rest.stop();
  if (exec) await killExecutor(exec);
  for (const d of [TMP, EXEC_STORE]) if (d) fs.rmSync(d, { recursive: true, force: true });
});

const call = async (method, route, payload, seat = null) => {
  const headers = { ...(seat ? { authorization: `Bearer ${TOK[seat]}` } : {}), ...(payload ? { 'content-type': 'application/json' } : {}) };
  const r = await fetch(`${rest.baseUrl}${route}`, { method, headers, ...(payload ? { body: JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(60000) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, text, json };
};
const say = async (author, body, extra = {}) => { const r = await call('POST', '/api/conversations', { author, body, ...extra }, author); assert.equal(r.status, 201, r.text); return r.json; };
/** the connector's exact close read-back */
async function receipt(seat, postId) {
  const r = await call('GET', `/api/deliveries?to=${encodeURIComponent(seat)}&conversation=${encodeURIComponent(postId)}`, null, seat);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.deliveries, [], `PRECONDITION: no row (the reconciler is off) for ${seat} on ${postId}`);
  return r.json;
}

test('N1 a post that names nobody answers notConcerned, for every seat', T, async () => {
  const p = await say('ada', `a note for the room, naming no one ${crypto.randomUUID()}`);
  for (const seat of ['gizmo', 'kit']) assert.equal((await receipt(seat, p.id)).notConcerned, true, `${seat} is not concerned`);
});

test('N2 a post that names the seat by key, by display name, or by alias carries no flag, though it has no row yet', T, async () => {
  for (const body of ['hello @gizmo', 'and Gizmondo again', 'and giz once more']) {
    const p = await say('ada', `${body} ${crypto.randomUUID()}`);
    const r = await receipt('gizmo', p.id);
    assert.equal(r.notConcerned, undefined, `"${body}" concerns gizmo: an empty answer here means "not written yet", so no flag`);
    assert.equal((await receipt('kit', p.id)).notConcerned, true, `"${body}" does not concern kit`);
  }
});

test('N3 a talk post concerns its participants, not a seat outside the talk', T, async () => {
  const t = await call('POST', '/api/talks', { by: 'ada', title: `nc-${crypto.randomUUID()}`, with: 'gizmo' }, 'ada');
  assert.equal(t.status, 201, t.text);
  const talkId = t.json.id ?? t.json.talk?.id;
  assert.ok(talkId, `the talk has an id: ${t.text.slice(0, 200)}`);
  const p = await say('ada', `a talk post naming no one ${crypto.randomUUID()}`, { conversation: talkId });
  assert.equal(p.conversation, talkId, 'PRECONDITION: the post is in the talk');
  assert.equal((await receipt('gizmo', p.id)).notConcerned, undefined, 'the talk\'s other participant is concerned');
  assert.equal((await receipt('kit', p.id)).notConcerned, true, 'a seat outside the talk is not');
});

test('N4 the author is never concerned by her own post, even when it names her', T, async () => {
  const p = await say('ada', `@ada a note to self ${crypto.randomUUID()}`);
  assert.equal((await receipt('ada', p.id)).notConcerned, true);
});

test('N5 a post the board does not hold, and a list without both filters, carry no flag', T, async () => {
  const missing = crypto.randomUUID();
  assert.equal((await receipt('gizmo', missing)).notConcerned, undefined, 'an unknown post: the board cannot say, so it says nothing');
  const p = await say('ada', `naming no one ${crypto.randomUUID()}`);
  const byPost = await call('GET', `/api/deliveries?conversation=${encodeURIComponent(p.id)}`);
  assert.equal(byPost.status, 200); assert.equal(byPost.json.notConcerned, undefined, 'no `to`: no flag');
  const bySeat = await call('GET', '/api/deliveries?to=gizmo', null, 'gizmo');
  assert.equal(bySeat.status, 200); assert.equal(bySeat.json.notConcerned, undefined, 'no `conversation`: no flag');
});
