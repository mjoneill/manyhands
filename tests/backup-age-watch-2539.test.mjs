/**
 * #2539 — the server's own check that the graph store has a recent backup.
 *   B1  what counts as a good copy: only a verified name with every listed file present; a copy being written, one that
 *       failed its verify, one with a file missing or short, a plain file and a future stamp never count. The backup
 *       job's own reader (scanDest) agrees on the same folder.
 *   B2  the verdicts: fresh is quiet; old, none, unreadable and NOT SET warn; `off` is quiet and says so
 *   B3  posts: one when trouble starts, a reminder after 12 h and not before, one when it ends
 *   B4  a post that fails is retried with the same requestId; a restart in the middle neither repeats nor loses one
 *   B5  a REAL server: an old copy, a missing or unreadable folder and an unset one each put one post on the board; a fresh copy and `off` put none, and
 *       /api/health says which, without naming the folder
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { goodCopies, assessBackups, createBackupAgeWatch, MAX_AGE_MS, REMIND_MS } from '../core/backup-age-watch.mjs';
import { scanDest } from '../scripts/graph-store-backup-schedule.mjs';
import { startRestServer } from './helpers/harness.mjs';

const H = 3_600_000;
const NOW = Date.UTC(2026, 0, 10, 12, 0, 0);
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-age-')); t.after(() => { fs.chmodSync(d, 0o700); fs.rmSync(d, { recursive: true, force: true }); }); return d; };
function copy(dir, ms, { suffix = '', size = 5, drop = false } = {}) {
  const d = path.join(dir, `graph-store-${stamp(ms)}${suffix}`);
  fs.mkdirSync(d, { recursive: true });
  if (!drop) fs.writeFileSync(path.join(d, 'a.sst'), 'x'.repeat(size));
  fs.writeFileSync(path.join(d, 'backup-manifest.json'), JSON.stringify({ files: [{ name: 'a.sst', size: 5 }] }));
  return path.basename(d);
}

test('#2539 B1 — only a finished, complete copy counts, and the backup job\'s own reader agrees', (t) => {
  const d = tmp(t);
  const good = copy(d, NOW - 9 * H);
  copy(d, NOW, { suffix: '.partial' });
  copy(d, NOW - 60_000, { suffix: '-UNVERIFIED' });
  copy(d, NOW - 120_000, { drop: true });
  copy(d, NOW - 180_000, { size: 4 });
  fs.writeFileSync(path.join(d, `graph-store-${stamp(NOW - 240_000)}`), 'a file, not a copy');
  assert.deepEqual(goodCopies(d, NOW).map((c) => c.name), [good]);
  assert.deepEqual(scanDest(d).filter((c) => c.state === 'verified').map((c) => c.name), [good]);
  assert.equal(assessBackups({ dir: d, nowMs: NOW }).verdict, 'STALE', 'today\'s unfinished copies do not hide the old one');
  copy(d, NOW + 48 * H);
  assert.deepEqual(goodCopies(d, NOW).map((c) => c.name), [good], 'a future stamp is not a recent backup');
});

test('#2539 B2 — the verdicts', (t) => {
  const d = tmp(t);
  const at = (dir) => { const a = assessBackups({ dir, nowMs: NOW }); return [a.verdict, a.alert]; };
  assert.deepEqual(at(d), ['NO-COPY', true]);
  copy(d, NOW - MAX_AGE_MS - 1000); assert.deepEqual(at(d), ['STALE', true]);
  copy(d, NOW - MAX_AGE_MS + 1000); assert.deepEqual(at(d), ['OK', false]);
  assert.deepEqual(at(path.join(d, 'missing')), ['UNREADABLE', true]);
  fs.chmodSync(d, 0o000); assert.deepEqual(at(d), ['UNREADABLE', true]); fs.chmodSync(d, 0o700);
  assert.deepEqual(at(undefined), ['NOT-SET', true]); assert.deepEqual(at(''), ['NOT-SET', true]);
  assert.deepEqual(at('off'), ['OFF', false]);
});

function world(t, dir) {
  const w = { now: NOW, posts: [], fail: false, stateFile: path.join(tmp(t), 'state.json') };
  w.start = () => createBackupAgeWatch({ dir, stateFile: w.stateFile, now: () => w.now, log: () => {},
    post: async (body, id) => { if (w.fail) return false; if (!w.posts.some((p) => p.id === id)) w.posts.push({ body, id }); return true; } });
  return w;
}

test('#2539 B3 — one post when trouble starts, a reminder every 12 hours, one when it ends', async (t) => {
  const d = tmp(t); copy(d, NOW - H);
  const w = world(t, d); const watch = w.start();
  await watch.tick(); assert.equal(w.posts.length, 0, 'fresh: quiet');
  w.now += 6 * H; await watch.tick(); await watch.tick();
  assert.equal(w.posts.length, 1); assert.match(w.posts[0].body, /need a look: the newest good database backup is 7\.0 hours old/);
  w.now += REMIND_MS - 1000; await watch.tick(); assert.equal(w.posts.length, 1, 'no reminder before 12 h');
  w.now += 1000; await watch.tick(); await watch.tick(); assert.equal(w.posts.length, 2); assert.match(w.posts[1].body, /still need a look, 12\.0 hours on/);
  copy(d, w.now - 1000); await watch.tick(); await watch.tick();
  assert.equal(w.posts.length, 3); assert.match(w.posts[2].body, /fine again/);
  w.now += 6 * H; await watch.tick(); assert.equal(w.posts.length, 4, 'a second episode is announced as its own');
});

test('#2539 B4 — a failed post is retried, and a restart neither repeats nor loses one', async (t) => {
  const d = tmp(t); const w = world(t, d); w.fail = true;
  await w.start().tick(); assert.equal(w.posts.length, 0);
  const saved = JSON.parse(fs.readFileSync(w.stateFile, 'utf8')).pending.requestId;
  w.fail = false; w.now += 600_000;
  await w.start().tick(); assert.deepEqual(w.posts.map((p) => p.id), [saved], 'delivered after the restart, under the same id');
  await w.start().tick(); assert.equal(w.posts.length, 1, 'not repeated after another restart');
  copy(d, w.now); w.fail = true; await w.start().tick(); w.fail = false; await w.start().tick(); await w.start().tick();
  assert.equal(w.posts.length, 2); assert.match(w.posts[1].body, /fine again/);
  // the board stored the post, but the process died before it could note that
  const w2 = world(t, tmp(t)); const ids = [];
  const dies = createBackupAgeWatch({ dir: path.join(w2.stateFile, 'nowhere'), stateFile: w2.stateFile, now: () => w2.now, log: () => {}, post: async (b, id) => { ids.push(id); throw new Error('gone'); } });
  await dies.tick();
  const after = createBackupAgeWatch({ dir: path.join(w2.stateFile, 'nowhere'), stateFile: w2.stateFile, now: () => w2.now + 60_000, log: () => {}, post: async (b, id) => { ids.push(id); return true; } });
  await after.tick(); await after.tick();
  assert.equal(ids.length, 2); assert.equal(ids[0], ids[1], 'sent again under the same id, which the board answers with the post it already has');
});

const boardPosts = async (srv) => (await (await fetch(`${srv.baseUrl}/api/conversations`)).json()).filter((p) => /#2539/.test(p.body || ''));
async function served(t, dir, env = {}) {
  const srv = await startRestServer({ env: { SCRUM_BACKUP_WATCH_DIR: dir, SCRUM_BACKUP_WATCH_FIRST_MS: '50', SCRUM_BACKUP_WATCH_EVERY_MS: '150', ...env } });
  t.after(() => srv.stop());
  const health = async () => (await (await fetch(`${srv.baseUrl}/api/health`)).json()).backups;
  const end = Date.now() + 8000;
  while (Date.now() < end && (await health())?.verdict === 'NOT-CHECKED-YET') await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 700));   // several more checks: a repeat would show
  return { posts: await boardPosts(srv), health: await health() };
}

test('#2539 B5 — a real server posts for an old copy and for a missing, unreadable or unset folder, and stays quiet for a fresh one', async (t) => {
  const old = tmp(t); copy(old, Date.now() - 9 * H);
  const a = await served(t, old);
  assert.equal(a.posts.length, 1); assert.equal(a.posts[0].author, 'board'); assert.match(a.posts[0].body, /9\.0 hours old/);
  assert.equal(a.health.verdict, 'STALE'); assert.ok(!JSON.stringify(a).includes(old), 'the folder path is in neither the post nor health');
  const fresh = tmp(t); copy(fresh, Date.now() - H);
  const b = await served(t, fresh);
  assert.equal(b.posts.length, 0); assert.equal(b.health.verdict, 'OK'); assert.ok(b.health.ageMinutes >= 59 && b.health.ageMinutes <= 61);
  const c = await served(t, '', { SCRUM_GRAPH_EXECUTOR_URL: 'http://127.0.0.1:9', SCRUM_GRAPH_DATASET_ID: 'none' });
  assert.equal(c.posts.length, 1); assert.match(c.posts[0].body, /SCRUM_BACKUP_WATCH_DIR is not set/); assert.equal(c.health.verdict, 'NOT-SET');
  const gone = path.join(tmp(t), 'missing');
  const locked = tmp(t); copy(locked, Date.now()); fs.chmodSync(locked, 0o000);
  for (const dir of [gone, locked]) {
    const x = await served(t, dir);
    assert.equal(x.posts.length, 1); assert.match(x.posts[0].body, /the backups folder cannot be read \((ENOENT|EACCES)\)/);
    assert.equal(x.health.verdict, 'UNREADABLE'); assert.ok(!JSON.stringify(x).includes(dir));
  }
  const e = await served(t, 'off');
  assert.equal(e.posts.length, 0); assert.equal(e.health.verdict, 'OFF', 'turned off on purpose, and visible');
});
