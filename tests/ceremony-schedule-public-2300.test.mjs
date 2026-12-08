/**
 * #2300 — a fresh clone rings nobody's ceremonies. The public tree used to track the room's own
 * ceremony-schedule.json, enabled, so a newcomer's MCP adapter (bell on by default, schedule read
 * beside mcp-server.mjs) would post that room's Review, Retro and Planning openers into their board,
 * even with no seat holding the role.
 *
 * ROWS:
 *   P1  the tree tracks no ceremony-schedule.json, and git ignores one an operator writes
 *   P2  the tracked example is a valid schedule, disabled, and names no card
 *   P3  the bell over the example, made due this minute, posts nothing; CONTROL: the same document
 *       with enabled: true posts exactly one opener, with nobody holding the role (the newcomer case)
 *   P4  the bell with no schedule file posts nothing and records the refusal
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ceremonyBellTick, fileBellStore, scheduleSource, validateSchedule } from '../core/ceremony-bell.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = path.join(ROOT, 'ceremony-schedule.example.json');
const NOW = '2026-12-09T16:00:30.000Z'; // a Wednesday, 30 s into a 16:00 slot

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-2300-')); dirs.push(d); return d; };

/** One bell tick over a schedule file, nobody holding any role. */
async function ring(file) {
  const d = tmp();
  const posts = [];
  const events = [];
  await ceremonyBellTick({
    now: NOW,
    schedule: scheduleSource(file),
    seatState: () => ({ seats: {} }),
    store: fileBellStore(path.join(d, 'bell-state.json')),
    post: async (body) => { posts.push(body); return { id: `p${posts.length}`, createdAt: NOW }; },
    record: (e) => events.push(e),
  });
  return { posts, events };
}

/** The example with its first ceremony moved onto NOW's slot, and `enabled` as given. */
function dueCopy(enabled) {
  const doc = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
  doc.ceremonies[0] = { ...doc.ceremonies[0], weekday: 3, time: '16:00' };
  doc.enabled = enabled;
  const file = path.join(tmp(), 'ceremony-schedule.json');
  fs.writeFileSync(file, JSON.stringify(doc));
  return file;
}

test('#2300 P1 the tree tracks no ceremony-schedule.json, and git ignores one an operator writes', () => {
  const tracked = execFileSync('git', ['-C', ROOT, 'ls-files', '--', 'ceremony-schedule.json'], { encoding: 'utf8' });
  assert.equal(tracked.trim(), '', 'a tracked schedule ships to every clone and rings in every newcomer\'s board');
  execFileSync('git', ['-C', ROOT, 'check-ignore', '-q', '--no-index', 'ceremony-schedule.json']); // throws when not ignored
});

test('#2300 P2 the tracked example is a valid schedule, disabled, and names no card', () => {
  const tracked = execFileSync('git', ['-C', ROOT, 'ls-files', '--', 'ceremony-schedule.example.json'], { encoding: 'utf8' });
  assert.equal(tracked.trim(), 'ceremony-schedule.example.json', 'the example is tracked, so a newcomer has something to copy');
  const doc = JSON.parse(fs.readFileSync(EXAMPLE, 'utf8'));
  const v = validateSchedule(doc);
  assert.ok(v.ok, `the example validates: ${v.error}`);
  assert.ok(v.entries.length > 0, 'it shows the shape: at least one ceremony');
  assert.equal(doc.enabled, false, 'copying it turns nothing on until the operator says so');
  for (const c of doc.ceremonies) {
    assert.equal(c.preRead, undefined, 'a pre-read names a card on SOME board, and a newcomer\'s has none of ours');
    assert.equal(c.note, undefined, 'a note is one room\'s process, not an example');
  }
});

test('#2300 P3 the bell over the example, due now, posts nothing; CONTROL: enabled, it posts one opener', async () => {
  const off = await ring(dueCopy(false));
  assert.equal(off.posts.length, 0, 'the disabled example rings nobody');
  const on = await ring(dueCopy(true));
  assert.equal(on.posts.length, 1, 'CONTROL: the same slot, enabled, does post: the tick and the slot are live, so the zero above means disabled');
});

test('#2300 P4 the bell with no schedule file posts nothing and records the refusal', async () => {
  const r = await ring(path.join(tmp(), 'ceremony-schedule.json'));
  assert.equal(r.posts.length, 0);
  assert.ok(r.events.some((e) => e.type === 'schedule-refused'), `the refusal is recorded (${JSON.stringify(r.events)})`);
});
