/**
 * #2634 — the digest remembers recent room activity between ticks.
 *
 * A tick that finds a qualifying post inside the quiet window can keep answering "active" from memory instead of
 * reading the room again every minute. The memory is forgotten as soon as the kept time is quiet-enough, and a
 * failed read is never remembered.
 *
 * ROWS:
 *   A  a post 5 minutes old: 20 one-minute ticks make one read and the digest holds each time
 *   B  at the first tick where the kept time is 30 minutes old the read is made again; a quiet room posts that tick
 *   C  a newer post found by that read holds the digest again
 *   D  a failed read is not remembered; the next tick reads again
 *   E  createActivityMemory().stillActive edge cases
 *   M1 mcp-server.mjs asks the memory before the activity GET
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { digestTick } from '../core/digest.mjs';
import { createActivityMemory, lastQualifyingActivity } from '../core/tending-tick.mjs';

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-2634-')); dirs.push(d); return path.join(d, 'digest-state.json'); };
process.on('exit', () => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const FAILING = { id: 'phantom-block', claim: 'a blocker names a card that does not exist', rows: [{ card: '7' }] };

function harness({ file, standing = [FAILING], quietAfterMinutes = 30, read }) {
  const memory = createActivityMemory();
  const posts = [];
  let reads = 0;
  let tickNow = null;
  return {
    posts,
    reads: () => reads,
    tick: (now) => {
      tickNow = now;
      return digestTick({
        now, file,
        standing: () => standing,
        post: async (b) => { posts.push(b); },
        quietAfterMinutes,
        readLastActivity: async () => {
          const remembered = memory.stillActive(tickNow, quietAfterMinutes);
          if (remembered != null) return () => remembered;
          let activityAt = null;
          let unreadable = false;
          try {
            reads += 1;
            const recent = await read(tickNow);
            activityAt = lastQualifyingActivity(Array.isArray(recent) ? recent : []);
            memory.note(activityAt);
          } catch { unreadable = true; }
          return () => {
            if (unreadable) throw new Error('activity unreadable');
            return activityAt;
          };
        },
      });
    },
  };
}

test('#2634 A a post 5 minutes old: 20 one-minute ticks make one read and the digest holds each time', async () => {
  const file = tmp();
  const h = harness({
    file,
    read: () => [{ author: 'participant', createdAt: '2026-12-24T07:55:00Z' }],
  });
  const start = Date.parse('2026-12-24T08:00:00Z');
  for (let i = 0; i < 20; i += 1) {
    const r = await h.tick(new Date(start + i * 60_000).toISOString());
    assert.equal(r.minted, false, `tick ${i} holds`);
    assert.match(r.reason, /room-active/);
  }
  assert.equal(h.reads(), 1, 'only the first tick read the room');
  assert.equal(h.posts.length, 0);
});

test('#2634 B the kept time expiring at 30 minutes makes the read again and a quiet room posts on that tick', async () => {
  const file = tmp();
  let calls = 0;
  const h = harness({
    file,
    read: () => {
      calls += 1;
      return calls === 1 ? [{ author: 'participant', createdAt: '2026-12-24T07:55:00Z' }] : [];
    },
  });
  const first = await h.tick('2026-12-24T08:00:00.000Z');
  assert.equal(first.minted, false);
  assert.equal(h.reads(), 1);

  const before = await h.tick('2026-12-24T08:24:00.000Z');
  assert.equal(before.minted, false, '29 minutes old is still active');
  assert.equal(h.reads(), 1, 'still answered from memory');

  const due = await h.tick('2026-12-24T08:25:00.000Z');
  assert.equal(h.reads(), 2, '30 minutes old: the read is made again');
  assert.equal(due.minted, true, 'and a quiet room posts on that tick');
  assert.equal(h.posts.length, 1);
});

test('#2634 C a newer post found by the fresh read holds the digest again', async () => {
  const file = tmp();
  let calls = 0;
  const h = harness({
    file,
    read: () => {
      calls += 1;
      return calls === 1
        ? [{ author: 'participant', createdAt: '2026-12-24T07:55:00Z' }]
        : [{ author: 'participant', createdAt: '2026-12-24T08:24:00Z' }];
    },
  });
  await h.tick('2026-12-24T08:00:00.000Z');
  const fresh = await h.tick('2026-12-24T08:25:00.000Z');
  assert.equal(h.reads(), 2);
  assert.equal(fresh.minted, false, 'the newer post is 1 minute old');
  assert.match(fresh.reason, /room-active/);

  const next = await h.tick('2026-12-24T08:26:00.000Z');
  assert.equal(h.reads(), 2, 'the newer post is remembered, so no GET');
  assert.equal(next.minted, false);
  assert.match(next.reason, /room-active/);
  assert.equal(h.posts.length, 0);
});

test('#2634 D a failed read is not remembered, so the next tick reads again', async () => {
  const file = tmp();
  let calls = 0;
  const h = harness({
    file,
    read: () => {
      calls += 1;
      if (calls === 1) throw new Error('activity unreadable');
      return [];
    },
  });
  const failed = await h.tick('2026-12-24T08:00:00.000Z');
  assert.equal(failed.minted, false);
  assert.equal(failed.reason, 'activity-unknown');
  assert.equal(h.reads(), 1);
  assert.equal(h.posts.length, 0);

  const next = await h.tick('2026-12-24T08:01:00.000Z');
  assert.equal(h.reads(), 2, 'the failed read left nothing to skip the GET with');
  assert.equal(next.minted, true, 'and the quiet room posts on the next tick');
});

test('#2634 E stillActive edge cases', () => {
  const memory = createActivityMemory();
  const kept = '2026-12-24T08:00:00.000Z';
  assert.equal(memory.stillActive('2026-12-24T08:10:00.000Z', 30), null, 'nothing kept');

  memory.note(kept);
  assert.equal(memory.stillActive('2026-12-24T08:29:59.999Z', 30), kept, 'less than the threshold');
  assert.equal(memory.stillActive('2026-12-24T08:30:00.000Z', 30), null, 'equal is not less than');
  assert.equal(memory.stillActive('2026-12-24T08:31:00.000Z', 30), null, 'past the threshold');
  assert.equal(memory.stillActive('2026-12-24T08:00:00.000Z', 30), kept, 'same instant is active');
  assert.equal(memory.stillActive('2026-12-24T08:10:00.000Z', null), null, 'minutes null');
  assert.equal(memory.stillActive('2026-12-24T08:10:00.000Z', undefined), null, 'minutes undefined');
  assert.equal(memory.stillActive('2026-12-24T08:10:00.000Z', '30'), null, 'minutes string is not a number');
  assert.equal(memory.stillActive('2026-12-24T08:10:00.000Z', NaN), null, 'minutes NaN');
  assert.equal(memory.stillActive('2026-12-24T07:59:59.999Z', 30), null, 'kept time later than now');

  memory.note(null);
  memory.note(Symbol('ignored'));
  memory.note('not a date');
  memory.note(undefined);
  memory.note('2026-12-24T07:00:00.000Z');
  assert.equal(memory.stillActive('2026-12-24T08:10:00.000Z', 30), kept, 'invalid and older notes are ignored');

  const newer = '2026-12-24T08:05:00.000Z';
  memory.note(newer);
  assert.equal(memory.stillActive('2026-12-24T08:10:00.000Z', 30), newer, 'the newest valid time is kept');
});

test('#2634 M1 mcp-server.mjs asks the memory before the activity GET', () => {
  const src = fs.readFileSync(new URL('../mcp-server.mjs', import.meta.url), 'utf8');
  assert.match(src, /import \{[^}]*\bcreateActivityMemory\b[^}]*\} from '\.\/core\/tending-tick\.mjs'/, 'the memory helper is imported');
  const s = src.indexOf('const digestTickOnce = async');
  assert.ok(s >= 0, 'the consumer exists');
  const decl = /const (\w+) = createActivityMemory\(\);/.exec(src);
  assert.ok(decl, 'one memory is made');
  assert.ok(decl.index < s, 'made once next to digestTickOnce, not per tick');
  const body = src.slice(s, src.indexOf('\n};', s));
  const ask = body.indexOf(`${decl[1]}.stillActive(`);
  const get = body.indexOf("'/api/conversations?attachedTo=null&limit=40'");
  const note = body.indexOf(`${decl[1]}.note(`);
  assert.ok(ask >= 0, 'readLastActivity asks the memory');
  assert.ok(get >= 0, 'the consumer still reads the room');
  assert.ok(ask < get, 'the memory is asked before the GET');
  assert.ok(note > get, 'a successful read is noted after the GET');
});
