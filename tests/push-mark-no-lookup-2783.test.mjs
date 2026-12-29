/**
 * #2783 — a delivered post is not looked up in a log that posts no longer go into.
 *
 *   P1  POSTS IN THE GRAPH: the mark answers at once, says why, and changes nothing, even with an event of that name in the
 *       log (so the log is not read) and with the graph gone (so it is not asked).
 *   P2  POSTS IN THE BOARD'S FILE: the mark is found and kept, as before (the rest is #1460's and #782's own rows).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, PY } from './helpers/graph-executor-proc.mjs';
import { world } from './helpers/ready-world-1644.mjs';
import { appendEvent } from '../core/event-log.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY} (pip install -r graph-executor/requirements.txt)`;
const send = async (base, route, body) => { const r = await fetch(`${base}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) }); return { status: r.status, body: await r.json() }; };

test('P1 POSTS IN THE GRAPH: the mark reads no log, asks no graph, changes nothing, and says why', { skip: SKIP, timeout: 120_000 }, async () => {
  await world(makeBoardFixture({ cards: [], conversations: [] }), async (w) => {
    await w.start();
    const reg = await send(w.base, '/api/cursors/register', { bearerSeat: 'ada' }); assert.equal(reg.status, 200, JSON.stringify(reg.body));
    const identity = reg.body.identity.key;
    const post = await send(w.base, '/api/conversations', { author: 'bo', body: 'a lantern' }); assert.equal(post.status, 201, JSON.stringify(post.body));
    const events = path.join(path.dirname(w.boardFile), `${path.basename(w.boardFile, '.json')}-events`); const cursors = path.join(events, 'cursors.json');
    const planted = appendEvent(events, { op: 'post', entity: { kind: 'conversation', id: post.body.id }, actor: 'bo', state: { body: 'a lantern' } });
    assert.ok(planted.seq > 0); const before = fs.readFileSync(cursors, 'utf8'); assert.match(before, /"acked"/, 'CONTROL: this is the lanes’ own file');
    await w.proxy.down();
    const r = await send(w.base, '/api/cursors/served', { identity, conversationId: post.body.id });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual([r.body.served, r.body.advanced, r.body.code, r.body.identity], [false, false, 'POSTS_NOT_IN_LOG', identity]);
    assert.equal(fs.readFileSync(cursors, 'utf8'), before);
    assert.equal((await send(w.base, '/api/cursors/served', { identity })).body.code, 'NO_CONVERSATION', 'a call that names no post is still refused');
  });
});

test('P2 POSTS IN THE BOARD’S FILE: the mark is found and kept, as before', { timeout: 60_000 }, async () => {
  const s = await startRestServer({ board: makeBoardFixture({ cards: [], conversations: [] }) });
  try {
    const identity = (await send(s.baseUrl, '/api/cursors/register', { bearerSeat: 'ada' })).body.identity.key;
    const post = await send(s.baseUrl, '/api/conversations', { author: 'bo', body: 'a lantern' });
    const r = await send(s.baseUrl, '/api/cursors/served', { identity, conversationId: post.body.id });
    assert.deepEqual([r.body.served, r.body.advanced, r.body.last_pushed_seq], [true, true, r.body.seq], JSON.stringify(r.body));
  } finally { await s.stop(); }
});
