/**
 * #2246 (c) SEAM — deploy.sh itself, on a fixture clone, against a real board: no yes, no export; the yes for this
 * sha deploys once and is recorded as used; the same yes a second time exports nothing.
 *
 * The fixture clone carries this tree's deploy.sh and gate, a green tools/ci-verdict.mjs, and `origin` pointing at
 * itself, so `pull --ff-only origin main` is a no-op. `--no-restart` keeps launchctl out of it.
 *
 * ROWS
 *   S1  no --yes → refused before the export, naming --yes and the digest it needs; nothing is served
 *   S2  --yes on a card with the yes for this sha → exported, and the claim is settled succeeded;
 *       the same command again is refused (the yes is used) and leaves what is served alone
 *   S3  ⛔ a gate that exits 0 and prints NO run id is refused: an answer that is not a claim is not a yes (the real
 *       failure this file caught: the CLI skipped main() under a /var vs /private/var path and said nothing)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const HERE = (rel) => fileURLToPath(new URL(rel, import.meta.url));
const ROOT_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'yes-seam-2246-'));
after(() => { spawnSync('chmod', ['-R', 'u+w', ROOT_TMP]); fs.rmSync(ROOT_TMP, { recursive: true, force: true }); });
const ROSTER_FILE = path.join(ROOT_TMP, 'roster.json');
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' },
  gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' },
} }));

function fixtureClone() {
  const dir = fs.mkdtempSync(path.join(ROOT_TMP, 'fx-'));
  const clone = path.join(dir, 'clone'); const serve = path.join(dir, 'serve');
  for (const d of ['tools', 'scripts', path.join('node_modules', 'a')]) fs.mkdirSync(path.join(clone, d), { recursive: true });
  fs.writeFileSync(path.join(clone, 'tools', 'ci-verdict.mjs'), 'process.exit(0);\n');
  for (const f of ['deploy.sh', 'deploy-yes-gate.mjs', 'deploy-deps-check.mjs']) fs.copyFileSync(HERE(`../scripts/${f}`), path.join(clone, 'scripts', f));
  fs.writeFileSync(path.join(clone, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/a': { version: '1.0.0' } } }));
  fs.writeFileSync(path.join(clone, 'node_modules', 'a', 'package.json'), JSON.stringify({ name: 'a', version: '1.0.0' }));
  fs.writeFileSync(path.join(clone, '.gitignore'), 'node_modules/\n');
  const g = (...a) => { const r = spawnSync('git', ['-C', clone, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main'); g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'fixture');
  g('remote', 'add', 'origin', clone);
  return { clone, serve, sha: g('rev-parse', 'HEAD') };
}
const deploy = (fx, board, ...args) => spawnSync('sh', [path.join(fx.clone, 'scripts', 'deploy.sh'), '--no-restart', ...args], {
  env: { PATH: process.env.PATH, DEPLOY_CLONE: fx.clone, DEPLOY_SERVE: fx.serve, DEPLOY_BOARD_API: board, USER: 'gizmo' }, encoding: 'utf8', timeout: 60000 });
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const t = await res.text(); return { status: res.status, body: t ? JSON.parse(t) : null, text: t };
};
const board = () => makeBoardFixture({ cards: [{ id: 's-1', shortId: 7, title: 'ship it', description: '', type: 'task', labels: [], assignees: [],
  column: 'planned', order: 1, createdAt: '2026-12-06T00:00:00.000Z', relationships: {} }], nextShortId: 8 });
const served = (fx) => (fs.existsSync(path.join(fx.serve, 'DEPLOYED-SHA')) ? fs.readFileSync(path.join(fx.serve, 'DEPLOYED-SHA'), 'utf8').trim() : null);

test('#2246 S1 deploy.sh with no --yes is refused before the export, naming what it needs', async () => {
  const s = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const fx = fixtureClone();
    const r = deploy(fx, s.baseUrl);
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr, /--yes <card>/);
    assert.ok(r.stderr.includes(`deploy:prod@${fx.sha}`), r.stderr);
    assert.doesNotMatch(r.stdout, /exporting to the serve directory/);
    assert.equal(served(fx), null, 'nothing was served');
  } finally { await s.stop(); }
});

test('#2246 S2 the yes for this sha deploys once and is settled; the same yes again exports nothing', async () => {
  const s = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const fx = fixtureClone();
    const digest = `deploy:prod@${fx.sha}`;
    assert.equal((await api(s.baseUrl, 'PATCH', '/api/cards/7', { by: 'gizmo', blockersUpsert: [{ person: 'ada', kind: 'permission', status: 'open', object: digest }] })).status, 200);
    assert.equal((await api(s.baseUrl, 'PATCH', '/api/cards/7', { by: 'gizmo', blockersUpsert: [{ person: 'ada', status: 'cleared', object: digest }] })).status, 200);
    const r = deploy(fx, s.baseUrl, '--yes', '7');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(served(fx), fx.sha);
    const runs = (await api(s.baseUrl, 'GET', '/api/runs')).body;
    assert.equal(runs.length, 1, `runs ${JSON.stringify(runs)}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
    assert.equal(runs[0].claimKey, `7:${digest}`);
    assert.equal(runs[0].state, 'succeeded', r.stdout);
    const before = fs.statSync(path.join(fx.serve, 'DEPLOYED-SHA')).mtimeMs;
    const again = deploy(fx, s.baseUrl, '--yes', '7');
    assert.notEqual(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stderr, /already used/);
    assert.doesNotMatch(again.stdout, /exporting to the serve directory/);
    assert.equal(fs.statSync(path.join(fx.serve, 'DEPLOYED-SHA')).mtimeMs, before, 'what is served was not touched');
  } finally { await s.stop(); }
});

test('#2246 S3 a gate that exits 0 without a run id is refused, and nothing is served', async () => {
  const s = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const fx = fixtureClone();
    fs.writeFileSync(path.join(fx.clone, 'scripts', 'deploy-yes-gate.mjs'), 'process.exit(0);\n');
    const c = spawnSync('git', ['-C', fx.clone, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qam', 'a silent gate'], { encoding: 'utf8' });
    assert.equal(c.status, 0, c.stderr);
    const r = deploy(fx, s.baseUrl, '--yes', '7');
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr, /without a run id/);
    assert.equal(served(fx), null, 'nothing was served');
  } finally { await s.stop(); }
});
