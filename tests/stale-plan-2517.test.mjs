/**
 * #2517 — THE YES MUST NAME WHAT THE SWAP WILL MAKE restart-stale RESTART. A deploy whose changed files touch no running
 * service still restarts REST, the executor and the projector: the swap moves the serve link, so every job running
 * from the current release becomes `previous`, and restart-stale (#1847, #2465) bounces them. `give`'s plan note said
 * only `rest=0 mcp=0` (the changed-files plan, #2477), the approver read "nobody's stream drops", and the deploy
 * bounced REST (#649, 12-21).
 *
 * THE TRAP: the yes is given BEFORE the swap, when serve-cwd-check calls every job `serve`. Asking it "what is stale?"
 * at that moment answers "nothing". The note has to PREDICT the post-swap state, and deploy.sh's post-swap line has to
 * come from the same computation, so the two cannot drift.
 *
 * ROWS
 *   S1  every job on the live release, before the swap → restart-stale restarts graph-executor, rest,
 *       activity-projector; mcp is left (it never restarts mcp)
 *   S2  for several real pre-swap states, the BEFORE-swap prediction equals the AFTER-swap reading of the state the
 *       swap produces (serve → previous). This is the agreement test the card asks for
 *   S3  control: the naive same call, reading the pre-swap state as if it were post-swap, predicts no restarts. S2 is
 *       only worth something because this is different
 *   S4  a job whose folder could not be read makes the whole prediction unknown, never a partial list
 *   S5  `give` writes the prediction into the cleared yes's note, after the changed-files plan
 *   S6  `give` with no serve folder says the prediction is unknown, and why; it is never silently left out
 *   S7  deploy.sh takes its restart-stale list from serve-cwd-check's plan output, not from its own label list
 *   S8  the jobs the prediction names are exactly the jobs restart-stale.mjs kicks
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
// S8 only READS restart-stale.mjs's text and spawns nothing, but the #2176 population check (I3) matches any test
// naming that file, and the helper is harmless here, so it is imported rather than argued with.
import './helpers/isolate-maintenance.mjs';
import { staleRestartPlan, stalePlanText, RESTART_STALE_JOBS } from '../scripts/serve-cwd-check.mjs';
import { askDeploy, giveDeploy } from '../scripts/deploy-yes-gate.mjs';

const P = 'com.scrumboard.';
const rows = (o) => Object.entries(o).map(([k, verdict]) => ({ label: `${P}${k}`, verdict }));
/** What the swap does to a pre-swap reading: everything on the live release is now on an older one. */
const swapped = (rs) => rs.map((r) => ({ ...r, verdict: r.verdict === 'serve' ? 'previous' : r.verdict }));

const ALL_LIVE = rows({ rest: 'serve', mcp: 'serve', 'graph-executor': 'serve', 'activity-projector': 'serve', 'dc-tripwire': 'other' });

test('#2517 S1 every job on the live release, before the swap: executor, REST and projector restart; mcp is left', () => {
  const p = staleRestartPlan(ALL_LIVE, { beforeSwap: true });
  assert.equal(p.known, true);
  assert.deepEqual(p.restart, ['graph-executor', 'rest', 'activity-projector']);
  assert.deepEqual(p.left, ['mcp']);
  assert.equal(stalePlanText(p), 'restart-stale will restart: graph-executor rest activity-projector · left stale: mcp');
});

test('#2517 S2 the before-swap prediction equals the after-swap reading of the state the swap makes', () => {
  const states = [
    ALL_LIVE,
    rows({ rest: 'serve', mcp: 'previous', 'graph-executor': 'serve', 'activity-projector': 'not-running' }),
    rows({ rest: 'previous', mcp: 'serve', 'graph-executor': 'GONE', 'activity-projector': 'serve' }),
    rows({ rest: 'other', mcp: 'other', 'graph-executor': 'other', 'activity-projector': 'other' }),
  ];
  for (const s of states) {
    assert.deepEqual(staleRestartPlan(s, { beforeSwap: true }), staleRestartPlan(swapped(s), { beforeSwap: false }),
      `state ${JSON.stringify(s)}`);
  }
});

test('#2517 S3 control: reading the pre-swap state as if the swap had happened predicts nothing', () => {
  const naive = staleRestartPlan(ALL_LIVE, { beforeSwap: false });
  assert.deepEqual(naive.restart, [], 'this is the misread the card is about');
  assert.notDeepEqual(naive, staleRestartPlan(ALL_LIVE, { beforeSwap: true }));
});

test('#2517 S4 a job that could not be read makes the prediction unknown, never a partial list', () => {
  const p = staleRestartPlan(rows({ rest: 'serve', mcp: 'serve', 'graph-executor': 'unknown' }), { beforeSwap: true });
  assert.equal(p.known, false);
  assert.match(stalePlanText(p), /^restart-stale: unknown \(.*graph-executor/);
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sp2517-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const repo = path.join(tmp, 'repo');
const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
fs.mkdirSync(repo, { recursive: true });
git('init', '-q'); git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'fixture');
fs.writeFileSync(path.join(repo, 'server.js'), '// rest\n'); fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
git('add', '-A'); git('commit', '-qm', 'base');
const BASE = git('rev-parse', 'HEAD');
fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n'); git('commit', '-qam', 'docs only');
const DOCS_SHA = git('rev-parse', 'HEAD');

const ROSTER_FILE = path.join(tmp, 'roster.json');
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' }, zed: { name: 'Zed', glyph: 'z', color: '#a07cc4' } } }));
const board = () => makeBoardFixture({ cards: [{ id: 'g-1', shortId: 7, title: 'ship it', description: '', type: 'task', labels: [], assignees: [],
  column: 'planned', order: 1, createdAt: '2026-12-06T00:00:00.000Z', relationships: {} }], nextShortId: 8 });
async function giveNote(opts) {
  const s = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    await askDeploy({ api: s.baseUrl, card: 7, sha: DOCS_SHA, deployer: 'zed', by: 'zed' });
    const g = await giveDeploy({ api: s.baseUrl, card: 7, sha: DOCS_SHA, by: 'gizmo', repo, readLive: async () => BASE, ...opts });
    return g.stored.note;
  } finally { await s.stop(); }
}

test('#2517 S5 give writes the restart-stale prediction into the yes, after the changed-files plan', async () => {
  const note = await giveNote({ serve: '/fixture/serve', readStaleRows: async (serve) => { assert.equal(serve, '/fixture/serve'); return ALL_LIVE; } });
  assert.match(note, /plan: rest=0 mcp=0 .* · restart-stale will restart: graph-executor rest activity-projector · left stale: mcp$/, `note: ${note}`);
});

test('#2517 S6 give with no serve folder says the prediction is unknown and why', async () => {
  const note = await giveNote({ serve: '', readStaleRows: async () => { throw new Error('must not be called without a serve folder'); } });
  assert.match(note, /plan: rest=0 mcp=0 .* · restart-stale: unknown \(no serve folder/, `note: ${note}`);
});

const read = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('#2517 S7 deploy.sh takes its restart-stale list from serve-cwd-check --plan, not from its own label list', () => {
  const sh = read('scripts/deploy.sh');
  assert.match(sh, /serve-cwd-check\.mjs" --serve "\$SERVE" --plan/, 'deploy.sh asks serve-cwd-check for the plan');
  assert.doesNotMatch(sh, /grep -E '\^\(rest\|graph-executor\|activity-projector\)\$'/, 'the hand-kept label list is gone');
});

test('#2517 S8 the jobs the prediction names are exactly the jobs restart-stale.mjs kicks', () => {
  const kicked = [...read('scripts/restart-stale.mjs').matchAll(/const \w+ = `\$\{P\}([a-z-]+)`/g)].map((m) => m[1]).filter((l) => l !== 'mcp');
  assert.ok(kicked.length >= 2, `found the job constants in restart-stale.mjs: ${kicked}`);
  assert.deepEqual([...kicked].sort(), [...RESTART_STALE_JOBS].sort());
});

// Review of 81c80a59: givers copy the give line the tools print, and seats have no DEPLOY_SERVE. A hint without --serve
// makes every real note say "restart-stale: unknown", which is honest and defeats the card.
test('#2517 S9 the give line the gate prints in a refusal carries --serve', async () => {
  const { claimDeploy } = await import('../scripts/deploy-yes-gate.mjs');
  const s = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    await assert.rejects(claimDeploy({ api: s.baseUrl, card: 7, sha: DOCS_SHA, by: 'zed' }),
      (e) => e.code === 'NO_YES' && /give --card 7 --sha [0-9a-f]{40} --by <seat> --serve <serve dir>/.test(e.message));
  } finally { await s.stop(); }
});

test('#2517 S10 deploy.sh\'s give hint passes the serve folder it was given', () => {
  const sh = read('scripts/deploy.sh');
  assert.match(sh, /… give --api <board> --card <N> --sha \$1 --by <seat> --serve \$\{SERVE:-<serve dir>\}/, 'the printed hint');
  assert.match(sh, /`… give --api URL --card N --sha <40 hex> --by WHO --serve DIR`/, 'the header');
});
