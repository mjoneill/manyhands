/**
 * #2246 (c) — a deploy acts only on a yes for THIS act, and uses it once.
 *
 * `scripts/deploy-yes-gate.mjs claim` is what deploy.sh runs before it exports anything: it reads the card named by
 * `--yes`, finds a cleared permission whose object is exactly `deploy:prod@<the sha being deployed>`, and claims
 * `<card>:deploy:prod@<sha>` as a run (#2246 a). `settle` moves that run to succeeded, failed or unknown afterwards.
 * Every refusal names what it expected beside what it found. Rows run against a real REST server.
 *
 * ROWS
 *   G1  a cleared yes for deploy:prod@SHA → the claim is made: a run in state claimed, keyed <card>:deploy:prod@SHA
 *   G2  the same yes a second time → refused, naming the run that used it, its state and the digest
 *   G3  a deploy of a DIFFERENT sha under that yes → refused, naming the digest it needed and what the card holds
 *   G4  a yes recorded for push:origin/main@SHA (the same commit) → the deploy is refused
 *   G5  an ask that is still open (the right digest, no yes yet) → refused: an ask is not a yes
 *   G6  settle: succeeded is recorded; the yes stays used
 *   G7  the CLI: claim prints the run id and exits 0; a refusal exits 1 with a ⛔ line naming the digest; a short sha or
 *       a missing card exits 2 before any board write *   G8  (review MUST) an ask opened WITHOUT a digest and then cleared with one is not a yes: the clearing is refused, so
 *       the gate finds nothing
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { claimDeploy, settleRun, deployDigest } from '../scripts/deploy-yes-gate.mjs';

const GATE = fileURLToPath(new URL('../scripts/deploy-yes-gate.mjs', import.meta.url));
const ROSTER_FILE = path.join(os.tmpdir(), `dyg2246-roster-${process.pid}.json`);
after(() => fs.rmSync(ROSTER_FILE, { force: true }));
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' },
  gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' },
} }));
const SHA = 'ef4e050bf2658eae00605f11761909751681f87e';
const SHA2 = '0123456789abcdef0123456789abcdef01234567';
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
/** The ask is opened with `asked`; the yes, when given, is recorded with `answered` (the relay copies the ask's digest). */
async function askAndAnswer(base, asked, answered = asked) {
  const open = await api(base, 'PATCH', '/api/cards/7', { by: 'gizmo', blockersUpsert: [{ person: 'ada', kind: 'permission', status: 'open', object: asked }] });
  assert.equal(open.status, 200, open.text);
  if (answered === null) return;
  const yes = await api(base, 'PATCH', '/api/cards/7', { by: 'gizmo', blockersUpsert: [{ person: 'ada', status: 'cleared', object: answered, note: 'ada said "yes"' }] });
  assert.equal(yes.status, 200, yes.text);
}
const refused = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected a refusal'); };

test('#2246 G1 a cleared yes for deploy:prod@SHA lets the deploy claim it', () => withServer(async (base) => {
  await askAndAnswer(base, deployDigest(SHA));
  const r = await claimDeploy({ api: base, card: 7, sha: SHA, by: 'zed' });
  assert.equal(r.claimKey, `7:deploy:prod@${SHA}`);
  assert.equal(r.yes.recordedBy, 'gizmo', 'the claim says whose yes it used');
  assert.match(r.yes.recordedAt, /^\d{4}-\d\d-\d\dT/);
  const run = (await api(base, 'GET', '/api/runs')).body.find((x) => x.id === r.runId);
  assert.equal(run?.state, 'claimed');
  assert.equal(run?.claimKey, r.claimKey);
}));

test('#2246 G2 the same yes a second time is refused, naming the run that used it', () => withServer(async (base) => {
  await askAndAnswer(base, deployDigest(SHA));
  const first = await claimDeploy({ api: base, card: 7, sha: SHA, by: 'zed' });
  const e = await refused(claimDeploy({ api: base, card: 7, sha: SHA, by: 'zed' }));
  assert.equal(e.code, 'YES_USED');
  assert.ok(e.message.includes(first.runId) && e.message.includes(deployDigest(SHA)) && /claimed/.test(e.message), e.message);
}));

test('#2246 G3 a deploy of a different sha under that yes is refused, naming the digest it needed and what the card holds', () => withServer(async (base) => {
  await askAndAnswer(base, deployDigest(SHA));
  const e = await refused(claimDeploy({ api: base, card: 7, sha: SHA2, by: 'zed' }));
  assert.equal(e.code, 'NO_YES');
  assert.ok(e.message.includes(deployDigest(SHA2)), `names what it needed: ${e.message}`);
  assert.ok(e.message.includes(deployDigest(SHA)), `names what the card holds: ${e.message}`);
  assert.equal((await api(base, 'GET', '/api/runs')).body.length, 0, 'nothing was claimed');
}));

test('#2246 G4 a yes to PUSH the same commit does not let it be deployed', () => withServer(async (base) => {
  await askAndAnswer(base, `push:origin/main@${SHA}`);
  const e = await refused(claimDeploy({ api: base, card: 7, sha: SHA, by: 'zed' }));
  assert.equal(e.code, 'NO_YES');
  assert.ok(e.message.includes(`push:origin/main@${SHA}`), e.message);
}));

test('#2246 G5 an ask that is still open is not a yes', () => withServer(async (base) => {
  await askAndAnswer(base, deployDigest(SHA), null);
  const e = await refused(claimDeploy({ api: base, card: 7, sha: SHA, by: 'zed' }));
  assert.equal(e.code, 'NO_YES');
  assert.match(e.message, /open/);
}));

test('#2246 G6 settle records the outcome, and the yes stays used', () => withServer(async (base) => {
  await askAndAnswer(base, deployDigest(SHA));
  const { runId } = await claimDeploy({ api: base, card: 7, sha: SHA, by: 'zed' });
  const s = await settleRun({ api: base, runId, state: 'succeeded', by: 'gizmo' });
  assert.equal(s.state, 'succeeded');
  const e = await refused(claimDeploy({ api: base, card: 7, sha: SHA, by: 'zed' }));
  assert.equal(e.code, 'YES_USED');
  assert.match(e.message, /succeeded/);
}));

test('#2246 G7 the CLI: run id and exit 0; a refusal exits 1 naming the digest; bad input exits 2 before any write', () => withServer(async (base) => {
  await askAndAnswer(base, deployDigest(SHA));
  const cli = (...a) => spawnSync('node', [GATE, ...a], { encoding: 'utf8', timeout: 30000 });
  const ok = cli('claim', '--api', base, '--card', '7', '--sha', SHA, '--by', 'zed');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout.trim(), /^https:\/\/scrumboard\.local\/activity\/run-[0-9a-f]{40}$/);
  const again = cli('claim', '--api', base, '--card', '7', '--sha', SHA, '--by', 'zed');
  assert.equal(again.status, 1);
  assert.match(again.stderr, /⛔/);
  assert.ok(again.stderr.includes(deployDigest(SHA)), again.stderr);
  const short = cli('claim', '--api', base, '--card', '7', '--sha', SHA.slice(0, 7), '--by', 'gizmo');
  assert.equal(short.status, 2, short.stderr);
  const noCard = cli('claim', '--api', base, '--sha', SHA, '--by', 'zed');
  assert.equal(noCard.status, 2, noCard.stderr);
  assert.equal((await api(base, 'GET', '/api/runs')).body.length, 1, 'only the first claim wrote');
  const settled = cli('settle', '--api', base, '--run', ok.stdout.trim(), '--state', 'succeeded', '--by', 'gizmo');
  assert.equal(settled.status, 0, settled.stderr);
}));

test('#2246 G8 a digest added only at clearing time gives the gate nothing', () => withServer(async (base) => {
  const open = await api(base, 'PATCH', '/api/cards/7', { by: 'gizmo', blockersUpsert: [{ person: 'gizmo', kind: 'permission', status: 'open', note: 'a seat ask, no digest' }] });
  assert.equal(open.status, 200, open.text);
  const minted = await api(base, 'PATCH', '/api/cards/7', { by: 'gizmo', blockersUpsert: [{ person: 'gizmo', status: 'cleared', object: deployDigest(SHA) }] });
  assert.equal(minted.status, 400, minted.text);
  const e = await refused(claimDeploy({ api: base, card: 7, sha: SHA, by: 'zed' }));
  assert.equal(e.code, 'NO_YES');
}));

test('#2246 G9 a yes recorded by the seat that is deploying is refused, naming both, and claims nothing', () => withServer(async (base) => {
  await askAndAnswer(base, deployDigest(SHA));   // the answer is recorded by gizmo
  const e = await refused(claimDeploy({ api: base, card: 7, sha: SHA, by: 'gizmo' }));
  assert.equal(e.code, 'SELF_APPROVED', e.message);
  assert.ok(e.message.includes('gizmo') && e.message.includes(deployDigest(SHA)), e.message);
  assert.equal((await api(base, 'GET', '/api/runs')).body.length, 0, 'nothing was claimed');
  const ok = await claimDeploy({ api: base, card: 7, sha: SHA, by: 'zed' });
  assert.match(ok.runId, /\/activity\/run-[0-9a-f]{40}$/, 'CONTROL: another seat deploys on the same yes');
}));
