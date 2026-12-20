/**
 * #2477 — CLEARING A DEPLOY YES RECORDS WHAT THAT DEPLOY WILL RESTART. Before this, whether a cleared deploy was a
 * `rest=1` run (#2465's proof needs one flagged in advance) depended on the PO remembering to run
 * `deploy-restart-plan.mjs` by hand before every clear. Now `give` computes the plan for live → ask sha with the SAME
 * function deploy.sh prints (`planLine`), and writes it into the cleared blocker's note.
 *
 * ROWS (a real REST server for the board; a real throwaway git repo for the plan)
 *   P1  an ask whose sha changes REST's code is cleared with `plan: rest=1 …` in the blocker's note
 *   P2  an ask whose sha changes nothing a service loads is cleared with `plan: rest=0 mcp=0 …`
 *   P3  the note's plan line is byte-identical to what `deploy-restart-plan.mjs <repo> <live> <ask>` prints
 *   P4  an unreadable live sha still gives the yes, and the note says `plan: unknown (…)` — never silence, never a refusal
 *   P5  an ask sha the repo doesn't hold gives the yes with `plan: unknown (…)` naming the fetch, not a made-up rest=1
 *   P6  a note the giver typed is kept, with the plan after it
 *   P7  with no giver note, the ASKER's note survives the clear (it often says what restarts and why), plan after it
 *   P8  #2478: a yes cleared BY HAND (no plan line) is re-cleared by `give` with the plan added, and claim then accepts it;
 *       a yes that already carries a plan line stays a no-op
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { askDeploy, giveDeploy, claimDeploy } from '../scripts/deploy-yes-gate.mjs';

const PLAN_CLI = fileURLToPath(new URL('../scripts/deploy-restart-plan.mjs', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dyp2477-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// A tiny repo shaped like the product: server.js imports core/a.mjs; a README nothing loads.
const repo = path.join(tmp, 'repo');
const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
fs.mkdirSync(path.join(repo, 'core'), { recursive: true });
git('init', '-q');
git('config', 'user.email', 'fixture@example.invalid'); git('config', 'user.name', 'fixture');
const write = (rel, text) => fs.writeFileSync(path.join(repo, rel), text);
write('server.js', "import './core/a.mjs';\n"); write('core/a.mjs', 'export const a = 1;\n');
write('mcp-server.mjs', '// mcp\n'); write('README.md', 'hi\n');
git('add', '-A'); git('commit', '-qm', 'base');
const BASE = git('rev-parse', 'HEAD');
write('core/a.mjs', 'export const a = 2;\n'); git('commit', '-qam', 'touch REST');
const REST_SHA = git('rev-parse', 'HEAD');
write('README.md', 'hello\n'); git('commit', '-qam', 'touch docs');
const DOCS_SHA = git('rev-parse', 'HEAD');

const ROSTER_FILE = path.join(tmp, 'roster.json');
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' }, zed: { name: 'Zed', glyph: 'z', color: '#a07cc4' } } }));
const board = () => makeBoardFixture({ cards: [{ id: 'g-1', shortId: 7, title: 'ship it', description: '', type: 'task', labels: [], assignees: [],
  column: 'planned', order: 1, createdAt: '2026-12-06T00:00:00.000Z', relationships: {} }], nextShortId: 8 });
async function withServer(fn) {
  const s = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try { return await fn(s.baseUrl); } finally { await s.stop(); }
}
const cleared = async (base) => {
  const r = await fetch(`${base}/api/cards/7`); const c = await r.json();
  return (c.blockers || []).find((b) => b.kind === 'permission' && b.status === 'cleared');
};
const cli = (prev, next) => execFileSync(process.execPath, [PLAN_CLI, repo, prev, next], { encoding: 'utf8' }).trim();

async function askThenGive(base, sha, opts) {
  await askDeploy({ api: base, card: 7, sha, deployer: 'zed', by: 'zed' });
  await giveDeploy({ api: base, card: 7, sha, by: 'gizmo', repo, ...opts });
  return cleared(base);
}

test('#2477 P1 a sha that changes REST code is cleared with plan: rest=1 in the note', () => withServer(async (base) => {
  const b = await askThenGive(base, REST_SHA, { readLive: async () => BASE });
  assert.match(b.note, /plan: rest=1 /, `note: ${b.note}`);
  assert.match(b.note, /reason\.rest=core\/a\.mjs/);
}));

test('#2477 P2 a sha that changes nothing a service loads is cleared with plan: rest=0 mcp=0', () => withServer(async (base) => {
  const b = await askThenGive(base, DOCS_SHA, { readLive: async () => REST_SHA });
  assert.match(b.note, /plan: rest=0 mcp=0 /, `note: ${b.note}`);
}));

test('#2477 P3 the recorded line is exactly what deploy-restart-plan.mjs prints for the same pair', () => withServer(async (base) => {
  const b = await askThenGive(base, REST_SHA, { readLive: async () => BASE });
  assert.ok(b.note.includes(`plan: ${cli(BASE, REST_SHA)}`), `note: ${b.note}\ncli: ${cli(BASE, REST_SHA)}`);
}));

test('#2477 P4 an unreadable live sha still gives the yes and says plan: unknown', () => withServer(async (base) => {
  const b = await askThenGive(base, REST_SHA, { readLive: async () => { throw new Error('version endpoint down'); } });
  assert.ok(b, 'the yes was still given');
  assert.match(b.note, /plan: unknown \(.*version endpoint down/, `note: ${b.note}`);
}));

test('#2477 P5 an ask sha the repo does not hold gives plan: unknown naming the fetch, not a made-up rest=1', () => withServer(async (base) => {
  const ghost = 'a'.repeat(40);
  const b = await askThenGive(base, ghost, { readLive: async () => BASE });
  assert.match(b.note, /plan: unknown \(.*not in .*fetch/, `note: ${b.note}`);
  assert.doesNotMatch(b.note, /rest=1/);
}));

test('#2477 P6 a typed note is kept, with the plan after it', () => withServer(async (base) => {
  const b = await askThenGive(base, DOCS_SHA, { readLive: async () => REST_SHA, note: 'CI green on that sha' });
  assert.match(b.note, /^CI green on that sha · plan: rest=0 /, `note: ${b.note}`);
}));

test('#2477 P7 with no giver note, the asker\'s note survives the clear, with the plan after it', () => withServer(async (base) => {
  await askDeploy({ api: base, card: 7, sha: DOCS_SHA, deployer: 'zed', by: 'zed', note: 'includes an MCP restart' });
  await giveDeploy({ api: base, card: 7, sha: DOCS_SHA, by: 'gizmo', repo, readLive: async () => REST_SHA });
  const b = await cleared(base);
  assert.match(b.note, /^includes an MCP restart · plan: rest=0 /, `note: ${b.note}`);
}));

test('#2477 P8 (#2478) give adds the plan to a yes cleared by hand, and claim then accepts it; a planned yes stays a no-op', () => withServer(async (base) => {
  await askDeploy({ api: base, card: 7, sha: DOCS_SHA, deployer: 'zed', by: 'zed', note: 'asked' });
  const digest = (await fetch(`${base}/api/cards/7`).then((r) => r.json())).blockers.find((b) => b.kind === 'permission').object;
  const raw = await fetch(`${base}/api/cards/7`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ by: 'gizmo', blockersUpsert: [{ anyoneBut: 'zed', kind: 'permission', status: 'cleared', object: digest, note: 'by hand' }] }) });
  assert.equal(raw.status, 200, 'the hand clear itself is allowed');
  await assert.rejects(claimDeploy({ api: base, card: 7, sha: DOCS_SHA, by: 'zed' }), (e) => e.code === 'PLAN_MISSING');
  const g = await giveDeploy({ api: base, card: 7, sha: DOCS_SHA, by: 'gizmo', repo, readLive: async () => REST_SHA });
  assert.equal(g.already, false, 'a yes with no plan line is not "already given"');
  assert.match(g.stored.note, /^by hand · plan: rest=0 /, `note: ${g.stored.note}`);
  const again = await giveDeploy({ api: base, card: 7, sha: DOCS_SHA, by: 'gizmo', repo, readLive: async () => REST_SHA });
  assert.equal(again.already, true, 'a planned yes is a no-op');
  assert.ok((await claimDeploy({ api: base, card: 7, sha: DOCS_SHA, by: 'zed' })).runId);
}));
