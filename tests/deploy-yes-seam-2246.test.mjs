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
 *   S4  (review SHOULD) a read-only refusal does not spend the yes: installed packages that do not match the lockfile
 *       stop the deploy BEFORE the claim, so no run exists and the same yes deploys once the tree is fixed
 *   S5  (review ruling) `export` with the clone's HEAD equal to the served sha needs no yes (a refresh); with any other
 *       HEAD it needs --yes for deploy:prod@<HEAD>, exactly like a deploy
 *   S6  `export` with NO serve directory at all is a bootstrap and needs no yes (a first install has no board to hold
 *       one); a serve directory missing only its stamp is not a bootstrap and still needs the yes
 *   S7  (PO ruling, 01:17Z) a deploy names the seat deploying, `--as <seat>`, because every seat on one machine shares
 *       $USER. Without it, refused before anything. A yes recorded BY that seat is refused: the seat that deploys does
 *       not approve its own deploy. Nothing is claimed or served. CONTROL: another seat deploys on the same yes.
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

function fixtureClone({ installed = '1.0.0' } = {}) {
  const dir = fs.mkdtempSync(path.join(ROOT_TMP, 'fx-'));
  const clone = path.join(dir, 'clone'); const serve = path.join(dir, 'serve');
  for (const d of ['tools', 'scripts', path.join('node_modules', 'a')]) fs.mkdirSync(path.join(clone, d), { recursive: true });
  fs.writeFileSync(path.join(clone, 'tools', 'ci-verdict.mjs'), 'process.exit(0);\n');
  for (const f of ['deploy.sh', 'deploy-yes-gate.mjs', 'deploy-deps-check.mjs']) fs.copyFileSync(HERE(`../scripts/${f}`), path.join(clone, 'scripts', f));
  fs.mkdirSync(path.join(clone, 'core'), { recursive: true });   // #2267: the gate resolves seat names with core/identity.mjs
  fs.copyFileSync(HERE('../core/identity.mjs'), path.join(clone, 'core', 'identity.mjs'));
  fs.writeFileSync(path.join(clone, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/a': { version: '1.0.0' } } }));
  fs.writeFileSync(path.join(clone, 'node_modules', 'a', 'package.json'), JSON.stringify({ name: 'a', version: installed }));
  fs.writeFileSync(path.join(clone, '.gitignore'), 'node_modules/\n');
  const g = (...a) => { const r = spawnSync('git', ['-C', clone, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  g('init', '-q', '-b', 'main'); g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'fixture');
  g('remote', 'add', 'origin', clone);
  return { clone, serve, sha: g('rev-parse', 'HEAD') };
}
const run = (fx, board, ...args) => spawnSync('sh', [path.join(fx.clone, 'scripts', 'deploy.sh'), ...args], {
  env: { PATH: process.env.PATH, DEPLOY_CLONE: fx.clone, DEPLOY_SERVE: fx.serve, DEPLOY_BOARD_API: board, USER: 'gizmo' }, encoding: 'utf8', timeout: 60000 });
const deploy = (fx, board, ...args) => run(fx, board, '--no-restart', ...args);
/** Card #7 gets an ask for `digest`, answered yes by the human. */
async function yesFor(base, digest) {
  for (const status of ['open', 'cleared']) {
    const r = await api(base, 'PATCH', '/api/cards/7', { by: 'gizmo', blockersUpsert: [{ person: 'ada', kind: 'permission', status, object: digest, note: 'ada said "yes"' }] });
    assert.equal(r.status, 200, r.text);
  }
}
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
    assert.equal((await api(s.baseUrl, 'PATCH', '/api/cards/7', { by: 'gizmo', blockersUpsert: [{ person: 'ada', status: 'cleared', object: digest, note: 'ada said "yes"' }] })).status, 200);
    const r = deploy(fx, s.baseUrl, '--yes', '7', '--as', 'zed');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(served(fx), fx.sha);
    const runs = (await api(s.baseUrl, 'GET', '/api/runs')).body;
    assert.equal(runs.length, 1, `runs ${JSON.stringify(runs)}\n--- stdout\n${r.stdout}\n--- stderr\n${r.stderr}`);
    assert.equal(runs[0].claimKey, `7:${digest}`);
    assert.equal(runs[0].state, 'succeeded', r.stdout);
    assert.match(r.stderr, /yes recorded by gizmo at \d{4}-\d\d-\d\dT/, 'the deploy log says whose yes it was, and when');
    const before = fs.statSync(path.join(fx.serve, 'DEPLOYED-SHA')).mtimeMs;
    const again = deploy(fx, s.baseUrl, '--yes', '7', '--as', 'zed');
    assert.notEqual(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stderr, /already used/);
    // the read-only checks run before the claim now (review SHOULD), so the export line appears; the served tree's
    // mtime below is what proves the refusal changed nothing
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
    const r = deploy(fx, s.baseUrl, '--yes', '7', '--as', 'zed');
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr, /without a run id/);
    assert.equal(served(fx), null, 'nothing was served');
  } finally { await s.stop(); }
});

test('#2246 S4 a read-only refusal does not spend the yes: a lockfile mismatch stops before the claim', async () => {
  const s = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const fx = fixtureClone({ installed: '0.9.0' });
    await yesFor(s.baseUrl, `deploy:prod@${fx.sha}`);
    const r = deploy(fx, s.baseUrl, '--yes', '7', '--as', 'zed');
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr, /production untouched/);
    assert.equal(served(fx), null);
    assert.deepEqual((await api(s.baseUrl, 'GET', '/api/runs')).body, [], 'no claim was made, so the yes is unspent');
    fs.writeFileSync(path.join(fx.clone, 'node_modules', 'a', 'package.json'), JSON.stringify({ name: 'a', version: '1.0.0' }));
    const again = deploy(fx, s.baseUrl, '--yes', '7', '--as', 'zed');
    assert.equal(again.status, 0, again.stdout + again.stderr);
    assert.equal(served(fx), fx.sha, 'the same yes deploys once the tree is fixed');
  } finally { await s.stop(); }
});

test('#2246 S5 export of the served sha is a free refresh; export of any other HEAD needs the yes for it', async () => {
  const s = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const fx = fixtureClone();
    await yesFor(s.baseUrl, `deploy:prod@${fx.sha}`);
    assert.equal(deploy(fx, s.baseUrl, '--yes', '7', '--as', 'zed').status, 0);
    const refresh = run(fx, s.baseUrl, 'export');
    assert.equal(refresh.status, 0, refresh.stdout + refresh.stderr);
    assert.equal(served(fx), fx.sha);
    fs.writeFileSync(path.join(fx.clone, 'NEW.md'), 'a new commit\n');
    const g = (...a) => spawnSync('git', ['-C', fx.clone, ...a], { encoding: 'utf8' });
    g('add', 'NEW.md'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'moved');
    const sha2 = g('rev-parse', 'HEAD').stdout.trim();
    const blocked = run(fx, s.baseUrl, 'export');
    assert.notEqual(blocked.status, 0, blocked.stdout + blocked.stderr);
    assert.ok(blocked.stderr.includes(`deploy:prod@${sha2}`), blocked.stderr);
    assert.equal(served(fx), fx.sha, 'the served tree did not move');
    // the yes for the NEW head lets export serve it, and is used once
    const ask = await api(s.baseUrl, 'PATCH', '/api/cards/7', { by: 'gizmo', blockersUpsert: [{ person: 'ada', status: 'open', object: `deploy:prod@${sha2}` }] });
    assert.equal(ask.status, 200, ask.text);
    assert.equal((await api(s.baseUrl, 'PATCH', '/api/cards/7', { by: 'gizmo', blockersUpsert: [{ person: 'ada', status: 'cleared', object: `deploy:prod@${sha2}`, note: 'ada said "yes"' }] })).status, 200);
    const ok = run(fx, s.baseUrl, 'export', '--yes', '7', '--as', 'zed');
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(served(fx), sha2);
    const runs = (await api(s.baseUrl, 'GET', '/api/runs')).body;
    assert.deepEqual(runs.map((x) => [x.claimKey, x.state]).sort(), [[`7:deploy:prod@${fx.sha}`, 'succeeded'], [`7:deploy:prod@${sha2}`, 'succeeded']].sort());
  } finally { await s.stop(); }
});

test('#2246 S6 a bootstrap export needs no yes; a serve tree missing only its stamp still does', async () => {
  const s = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const fx = fixtureClone();
    const boot = run(fx, s.baseUrl, 'export');
    assert.equal(boot.status, 0, boot.stdout + boot.stderr);
    assert.match(boot.stdout, /bootstrap/);
    assert.equal(served(fx), fx.sha);
    spawnSync('chmod', ['-R', 'u+w', `${fx.serve}/`]);   // #2438: the served path is a link; `/` makes chmod act on its release
    fs.rmSync(path.join(fx.serve, 'DEPLOYED-SHA'));
    const stampless = run(fx, s.baseUrl, 'export');
    assert.notEqual(stampless.status, 0, stampless.stdout + stampless.stderr);
    assert.ok(stampless.stderr.includes(`deploy:prod@${fx.sha}`), stampless.stderr);
    assert.deepEqual((await api(s.baseUrl, 'GET', '/api/runs')).body, []);
  } finally { await s.stop(); }
});

test('#2246 S7 a deploy names who is deploying, and a seat cannot deploy on its own yes', async () => {
  const s = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const fx = fixtureClone();
    await yesFor(s.baseUrl, `deploy:prod@${fx.sha}`);   // recorded by gizmo
    const noAs = deploy(fx, s.baseUrl, '--yes', '7');
    assert.notEqual(noAs.status, 0, noAs.stdout + noAs.stderr);
    assert.match(noAs.stderr, /--as <seat>/);
    const self = deploy(fx, s.baseUrl, '--yes', '7', '--as', 'gizmo');
    assert.notEqual(self.status, 0, self.stdout + self.stderr);
    assert.match(self.stderr, /SELF_APPROVED|its own/);
    assert.equal((await api(s.baseUrl, 'GET', '/api/runs')).body.length, 0, 'nothing was claimed');
    assert.equal(served(fx), null, 'nothing was served');
    const ok = deploy(fx, s.baseUrl, '--yes', '7', '--as', 'zed');
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(served(fx), fx.sha);
    const runs = (await api(s.baseUrl, 'GET', '/api/runs')).body;
    assert.equal(runs.length, 1); assert.equal(runs[0].state, 'succeeded');
  } finally { await s.stop(); }
});
