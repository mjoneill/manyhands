/**
 * #2633 — the digest reads "when was the room last active" only on a tick that can still post.
 *
 * The MCP tick fed the digest every minute, and every minute its consumer read the last 40 room posts to know whether
 * the room was quiet. Measured 2026-12-24: that one request is two parallel executor reads of about 600 ms each, 8.4%
 * of an hour's graph time. But the digest posts at most once a day. Once today's window is minted, or when nothing is
 * failing, it returns before it looks at activity, so nearly every read was thrown away.
 *
 * `readLastActivity` is the async read. digestTick awaits it only after those early returns, and hands the result to
 * the quiet rule exactly as `lastActivityAt` was handed before.
 *
 * ROWS:
 *   L1  today's digest already went out ⇒ the activity read is not made
 *   L2  nothing is failing ⇒ the activity read is not made
 *   L3  (PO's row) a day whose digest has not gone out, with something to say ⇒ the read is made once and the digest posts
 *   L4  the read fails ⇒ the digest holds (activity unknown) and does not burn the window; the next tick reads again
 *   L5  an active room ⇒ the read is made and the digest defers, as the quiet rule says
 *   W1  mcp-server.mjs makes the GET inside `readLastActivity`, not before calling digestTick
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { digestTick } from '../core/digest.mjs';

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-2633-')); dirs.push(d); return path.join(d, 'digest-state.json'); };
process.on('exit', () => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const FAILING = { id: 'phantom-block', claim: 'a blocker names a card that does not exist', rows: [{ card: '7' }] };

function harness({ file, standing, read }) {
  const posts = [];
  let reads = 0;
  return {
    posts,
    reads: () => reads,
    tick: (now) => digestTick({
      now, file,
      standing: () => standing,
      post: async (b) => { posts.push(b); },
      quietAfterMinutes: 30,
      readLastActivity: async () => { reads += 1; return read(); },
    }),
  };
}

test('#2633 L3 a day whose digest has not gone out still reads activity and posts', async () => {
  const h = harness({ file: tmp(), standing: [FAILING], read: () => () => null });
  const r = await h.tick('2026-12-24T08:00:30Z');
  assert.equal(h.reads(), 1, 'the activity read was made');
  assert.equal(r.minted, true);
  assert.equal(h.posts.length, 1, 'and the digest went out');
});

test('#2633 L1 once today\'s digest has gone out, no activity read is made', async () => {
  const h = harness({ file: tmp(), standing: [FAILING], read: () => () => null });
  await h.tick('2026-12-24T08:00:30Z');
  assert.equal(h.reads(), 1, 'precondition: the first tick read and posted');
  for (const now of ['2026-12-24T08:01:30Z', '2026-12-24T12:00:00Z', '2026-12-25T07:59:00Z']) {
    const r = await h.tick(now);
    assert.equal(r.reason, 'already-minted');
  }
  assert.equal(h.reads(), 1, 'three more ticks in the same window: no read');
  assert.equal(h.posts.length, 1);
});

test('#2633 L2 nothing failing: no activity read is made', async () => {
  const h = harness({ file: tmp(), standing: [{ id: 'phantom-block', claim: 'x', rows: [] }], read: () => () => null });
  const r = await h.tick('2026-12-24T08:00:30Z');
  assert.equal(r.reason, 'nothing-to-say');
  assert.equal(h.reads(), 0);
});

test('#2633 L4 a failed read holds the digest without burning the window; the next tick reads again', async () => {
  let fail = true;
  const h = harness({ file: tmp(), standing: [FAILING], read: () => () => { if (fail) throw new Error('activity unreadable'); return null; } });
  const r1 = await h.tick('2026-12-24T08:00:30Z');
  assert.equal(r1.minted, false);
  assert.equal(r1.reason, 'activity-unknown', 'blind, so it holds, as before');
  assert.equal(h.posts.length, 0);
  fail = false;
  const r2 = await h.tick('2026-12-24T08:01:30Z');
  assert.equal(h.reads(), 2, 'the next tick read again');
  assert.equal(r2.minted, true, 'the window was not burned');
});

test('#2633 L5 an active room: the read is made and the digest defers', async () => {
  const h = harness({ file: tmp(), standing: [FAILING], read: () => () => '2026-12-24T08:00:00Z' });
  const r = await h.tick('2026-12-24T08:00:30Z');
  assert.equal(h.reads(), 1);
  assert.equal(r.minted, false, 'posted 30 s ago ⇒ not quiet');
  assert.equal(h.posts.length, 0);
});

test('#2633 W1 mcp-server.mjs makes the activity GET inside readLastActivity', () => {
  const src = fs.readFileSync(new URL('../mcp-server.mjs', import.meta.url), 'utf8');
  const s = src.indexOf('const digestTickOnce = async');
  assert.ok(s >= 0, 'the consumer exists');
  const body = src.slice(s, src.indexOf('\n};', s));
  const get = body.indexOf("'/api/conversations?attachedTo=null&limit=40'");
  const lazy = body.indexOf('const readLastActivity = async () =>');
  const call = body.indexOf('return digestTick({');
  assert.ok(get >= 0, 'the consumer still reads the room');
  assert.ok(lazy >= 0 && get > lazy && get < call, 'and the read sits inside readLastActivity, before digestTick is called');
  assert.match(body.slice(call), /\n\s*readLastActivity,/, 'which is handed to digestTick');
  assert.doesNotMatch(body, /lastActivityAt:/, 'the eager form is gone');
});
