/**
 * #2267 — "a seat does not approve its own deploy" compared names as written, so one seat under two of its roster names
 * (a key and an alias, e.g. a renamed seat's old key) passed. Both names are now resolved to the seat they belong to, by
 * the board's own roster (GET /api/roster, core/identity canonicalKey) before they are compared: in the deploy gate's two
 * self-approval checks, and in the board's own rule that the seat a review blocker excludes cannot clear it.
 *
 *   A1  a yes recorded under the alias, deployed --as the key (and the reverse, any case) → SELF_APPROVED, no claim
 *   A2  CONTROL: a yes recorded by another seat is still claimed
 *   A3  the bootstrap path refuses the same alias pair
 *   A4  a roster that cannot be read refuses the deploy rather than comparing unresolved names
 *   A5  the board: the seat a review excludes cannot clear it under its alias either; another seat can
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { claimDeploy, claimBootstrap, deployDigest, DIGEST_ASK_COMMIT } from '../scripts/deploy-yes-gate.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'alias-2267-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const ROSTER_FILE = path.join(TMP, 'roster.json');
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' },
  gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c', aliases: ['gz'] },
} }));
const SHA = 'ef4e050bf2658eae00605f11761909751681f87e';
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const board = () => makeBoardFixture({ cards: [{ id: 'g-1', shortId: 7, title: 'ship it', description: '', type: 'task', labels: [], assignees: [],
  column: 'planned', order: 1, createdAt: '2026-12-06T00:00:00.000Z', relationships: {} }], nextShortId: 8 });
async function withServer(fn) {
  const s = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try { return await fn(s.baseUrl); } finally { await s.stop(); }
}
/** An ask for `digest`, answered by `by`. */
async function yes(base, by, digest = deployDigest(SHA)) {
  assert.equal((await api(base, 'PATCH', '/api/cards/7', { by: 'ada', blockersUpsert: [{ person: 'ada', kind: 'permission', status: 'open', object: digest }] })).status, 200);
  const r = await api(base, 'PATCH', '/api/cards/7', { by, blockersUpsert: [{ person: 'ada', kind: 'permission', status: 'cleared', object: digest, note: 'ada said "yes"' }] });
  assert.equal(r.status, 200, r.text);
}
const refused = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected a refusal'); };
const runs = async (base) => (await api(base, 'GET', '/api/runs')).body.filter((r) => r.claimKey);

test('#2267 A1 one seat under its key and its alias cannot approve its own deploy', async () => {
  for (const [recorder, deployer] of [['gz', 'gizmo'], ['gizmo', 'GZ']]) {
    await withServer(async (base) => {
      await yes(base, recorder);
      const e = await refused(claimDeploy({ api: base, card: 7, sha: SHA, by: deployer }));
      assert.equal(e.code, 'SELF_APPROVED', `${recorder} / ${deployer}: ${e.message}`);
      assert.ok(e.message.includes(recorder) && e.message.includes(deployer), 'names both spellings');
      assert.equal((await runs(base)).length, 0, 'nothing claimed');
    });
  }
});

test('#2267 A2 CONTROL: a yes recorded by another seat is claimed', () => withServer(async (base) => {
  await yes(base, 'ada');
  const c = await claimDeploy({ api: base, card: 7, sha: SHA, by: 'gz' });
  assert.ok(c.runId);
}));

test('#2267 A3 the bootstrap path refuses the same alias pair', () => withServer(async (base) => {
  assert.equal((await api(base, 'PATCH', '/api/cards/7', { by: 'gz', blockersUpsert: [{ person: 'ada', kind: 'permission', status: 'cleared', object: SHA, note: 'ada said "yes"' }] })).status, 200);
  const old = spawnSync('git', ['-C', REPO, 'rev-parse', `${DIGEST_ASK_COMMIT}^`], { encoding: 'utf8' }).stdout.trim();
  const serve = path.join(TMP, `serve-${Date.now()}`); fs.mkdirSync(serve); fs.writeFileSync(path.join(serve, 'DEPLOYED-SHA'), `${old}\n`);
  const e = await refused(claimBootstrap({ api: base, card: 7, sha: SHA, by: 'gizmo', clone: REPO, serve, claimsDir: path.join(serve, 'claims') }));
  assert.equal(e.code, 'SELF_APPROVED', e.message);
  assert.ok(!fs.existsSync(path.join(serve, 'claims')) || fs.readdirSync(path.join(serve, 'claims')).length === 0, 'no local claim');
}));

test('#2267 A4 a roster that cannot be read refuses the deploy', () => withServer(async (base) => {
  await yes(base, 'ada');
  const noRoster = (url, init) => (String(url).endsWith('/api/roster') ? Promise.resolve(new Response('down', { status: 503 })) : fetch(url, init));
  const e = await refused(claimDeploy({ api: base, card: 7, sha: SHA, by: 'gizmo', fetchImpl: noRoster }));
  assert.equal(e.code, 'CANNOT_TELL', e.message);
  assert.match(e.message, /roster/);
  assert.equal((await runs(base)).length, 0);
}));

test('#2267 A5 the seat a review excludes cannot clear it under its alias; another seat can', () => withServer(async (base) => {
  assert.equal((await api(base, 'PATCH', '/api/cards/7', { by: 'gizmo', blockersUpsert: [{ anyoneBut: 'gizmo', kind: 'review', status: 'open' }] })).status, 200);
  const self = await api(base, 'PATCH', '/api/cards/7', { by: 'gz', blockersUpsert: [{ anyoneBut: 'gizmo', kind: 'review', status: 'cleared', object: SHA }] });
  assert.equal(self.status, 400, self.text);
  assert.match(self.text, /excludes/);
  const other = await api(base, 'PATCH', '/api/cards/7', { by: 'ada', blockersUpsert: [{ anyoneBut: 'gizmo', kind: 'review', status: 'cleared', object: SHA }] });
  assert.equal(other.status, 200, other.text);
}));
