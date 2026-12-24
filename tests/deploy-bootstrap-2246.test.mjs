/**
 * #2246 bootstrap — the first deploy that carries the gate. The served (pre-gate) board cannot store a DIGEST ask and
 * cannot hold a claim (its POST /api/runs ignores claimKey), and the board that can arrives only through the gate.
 * PO ruling (2026-12-07, after a review of the shape, and a gap found in it): `deploy.sh --bootstrap` is a one-time
 * path, allowed only while the SERVED tree is detected (not declared) to predate digest asks: its DEPLOYED-SHA stamp is
 * not a descendant of DIGEST_ASK_COMMIT in the deploy clone. Its yes is a cleared permission whose object is exactly the
 * bare full sha being deployed (the shape the old board stores), recorded by a seat other than --as. Before any
 * production write it takes a LOCAL, ATOMIC claim: a file created exclusively beside the operation lock, keyed by the
 * digest, moving claimed → succeeded / failed / unknown (an unknown only by hand, with a note). After the restart the
 * board claim is created from it and the file records the migration. The record says what the yes was.
 *
 * ROWS
 *   B0  DIGEST_ASK_COMMIT is an ancestor of main's merge of #2246 (3606619f): a rebase cannot strand the constant
 *   B1  a served tree that has digest asks → BOOTSTRAP_CLOSED, nothing written; an unreadable stamp → CANNOT_TELL
 *   B2  pre-gate served tree + a bare-sha yes by another seat → a local claim (state claimed, the yes described);
 *       then the process dies before any settle, and a second --bootstrap → LOCAL_CLAIM_HELD (the crash row from review)
 *   B3  a bootstrap yes recorded by the --as seat → SELF_APPROVED, no claim file; a digest-only yes → NO_YES
 *   B4  settle succeeded → the board run exists under the real claimKey, succeeded, its note says what the yes was;
 *       the file records the migration. Afterwards the normal gate refuses: no digest yes → NO_YES; a digest yes added
 *       → YES_USED (the claim is held)
 *   B5  settle unknown → board run unknown; settling it by hand needs a note; with one → succeeded on the board and in
 *       the file
 *   S1  the real deploy.sh: `--bootstrap --yes 7 --as zed` deploys, and the identical command again is refused
 *       (BOOTSTRAP_CLOSED: the serve stamp now has the gate); without --bootstrap it is refused NO_YES
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { DIGEST_ASK_COMMIT, claimBootstrap, settleBootstrap, claimDeploy, deployDigest } from '../scripts/deploy-yes-gate.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const OLD = '04929127b03134c987499ac121403e4b84df78ab';   // served before the gate: has no digest asks
const NEW = '3606619ff1190165ecd4df904147683f259f721c';   // main's merge of #2246
const ROOT_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'boot2246-'));
// the export leaves the serve tree read-only (deploy.sh's chmod), so make it writable before removing it
after(() => { spawnSync('chmod', ['-R', 'u+w', ROOT_TMP]); fs.rmSync(ROOT_TMP, { recursive: true, force: true }); });
const ROSTER_FILE = path.join(ROOT_TMP, 'roster.json');
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' }, gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' } } }));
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
/** A serve dir whose stamp says `served`, and an empty claims dir. */
function place(served) {
  const dir = fs.mkdtempSync(path.join(ROOT_TMP, 'p-'));
  const serve = path.join(dir, 'serve'); fs.mkdirSync(serve);
  if (served !== null) fs.writeFileSync(path.join(serve, 'DEPLOYED-SHA'), `${served}\n`);
  return { serve, claimsDir: path.join(dir, 'deploy-claims') };
}
/** The bootstrap yes: a cleared permission whose object is the bare sha, recorded by `by`. */
const bareYes = (base, sha, by = 'gizmo') => api(base, 'PATCH', '/api/cards/7', { by, blockersUpsert: [{ person: 'ada', kind: 'permission', status: 'cleared', object: sha, note: 'ada said "yes"' }] });
const refused = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected a refusal'); };
const claimFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);

test('#2246 B0 the digest-ask commit is an ancestor of main\'s merge of the gate', () => {
  const r = spawnSync('git', ['-C', REPO, 'merge-base', '--is-ancestor', DIGEST_ASK_COMMIT, NEW]);
  assert.equal(r.status, 0, `${DIGEST_ASK_COMMIT} must be an ancestor of ${NEW}`);
  assert.notEqual(spawnSync('git', ['-C', REPO, 'merge-base', '--is-ancestor', DIGEST_ASK_COMMIT, OLD]).status, 0, 'and not of the pre-gate sha');
});

test('#2246 B1 a served tree that has digest asks closes the bootstrap; an unreadable stamp cannot tell', () => withServer(async (base) => {
  assert.equal((await bareYes(base, NEW)).status, 200);
  const closed = place(NEW);
  const e = await refused(claimBootstrap({ api: base, card: 7, sha: NEW, by: 'zed', clone: REPO, ...closed }));
  assert.equal(e.code, 'BOOTSTRAP_CLOSED', e.message);
  assert.deepEqual(claimFiles(closed.claimsDir), [], 'nothing written');
  for (const stamp of [null, 'not-a-sha']) {
    const p = place(stamp);
    const c = await refused(claimBootstrap({ api: base, card: 7, sha: NEW, by: 'zed', clone: REPO, ...p }));
    assert.equal(c.code, 'CANNOT_TELL', c.message);
  }
}));

test('#2246 B2 a bootstrap claim is local and atomic: a crash before any settle leaves it, and a rerun is refused', () => withServer(async (base) => {
  assert.equal((await bareYes(base, NEW)).status, 200);
  const p = place(OLD);
  const r = await claimBootstrap({ api: base, card: 7, sha: NEW, by: 'zed', clone: REPO, ...p });
  const rec = JSON.parse(fs.readFileSync(r.claimFile, 'utf8'));
  assert.equal(rec.state, 'claimed'); assert.equal(rec.claimKey, `7:${deployDigest(NEW)}`); assert.equal(rec.by, 'zed');
  assert.match(r.describe, new RegExp(`^bare sha ${NEW} on card #7, recorded by gizmo at \\d{4}-`));
  // the process dies here: no settle, no board claim. The same bootstrap again:
  const e = await refused(claimBootstrap({ api: base, card: 7, sha: NEW, by: 'zed', clone: REPO, ...p }));
  assert.equal(e.code, 'LOCAL_CLAIM_HELD', e.message);
  assert.match(e.message, /claimed/);
  assert.equal((await api(base, 'GET', '/api/runs')).body.length, 0, 'no board claim was made');
}));

test('#2246 B3 the bootstrap yes is second-party and is the bare sha', () => withServer(async (base) => {
  assert.equal((await bareYes(base, NEW)).status, 200);
  const p = place(OLD);
  const self = await refused(claimBootstrap({ api: base, card: 7, sha: NEW, by: 'gizmo', clone: REPO, ...p }));
  assert.equal(self.code, 'SELF_APPROVED', self.message);
  assert.deepEqual(claimFiles(p.claimsDir), []);
  const other = await refused(claimBootstrap({ api: base, card: 7, sha: OLD, by: 'zed', clone: REPO, ...p }));
  assert.equal(other.code, 'NO_YES', 'a yes for another sha covers nothing');
}));

test('#2246 B4 the settle creates the board claim from the local one; afterwards the normal gate refuses', () => withServer(async (base) => {
  assert.equal((await bareYes(base, NEW)).status, 200);
  const p = place(OLD);
  const c = await claimBootstrap({ api: base, card: 7, sha: NEW, by: 'zed', clone: REPO, ...p });
  const s = await settleBootstrap({ api: base, claimFile: c.claimFile, state: 'succeeded', by: 'zed' });
  const runs = (await api(base, 'GET', '/api/runs')).body;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].claimKey, `7:${deployDigest(NEW)}`); assert.equal(runs[0].state, 'succeeded'); assert.equal(runs[0].id, s.runId);
  assert.match(runs[0].note ?? '', new RegExp(`bootstrap.*bare sha ${NEW} on card #7, recorded by gizmo at`));
  const rec = JSON.parse(fs.readFileSync(c.claimFile, 'utf8'));
  assert.equal(rec.state, 'succeeded'); assert.equal(rec.migrated?.runId, s.runId);
  const noDigest = await refused(claimDeploy({ api: base, card: 7, sha: NEW, by: 'zed' }));
  assert.equal(noDigest.code, 'NO_YES', noDigest.message);
  for (const status of ['open', 'cleared']) {
    assert.equal((await api(base, 'PATCH', '/api/cards/7', { by: 'gizmo', blockersUpsert: [{ person: 'ada', kind: 'permission', status, object: deployDigest(NEW), note: 'ada said "yes"' }] })).status, 200);
  }
  const used = await refused(claimDeploy({ api: base, card: 7, sha: NEW, by: 'zed' }));
  assert.equal(used.code, 'YES_USED', used.message);
}));

test('#2246 B5 an unknown is settled only by hand, with a note, and the board follows', () => withServer(async (base) => {
  assert.equal((await bareYes(base, NEW)).status, 200);
  const p = place(OLD);
  const c = await claimBootstrap({ api: base, card: 7, sha: NEW, by: 'zed', clone: REPO, ...p });
  await settleBootstrap({ api: base, claimFile: c.claimFile, state: 'unknown', by: 'zed' });
  assert.equal((await api(base, 'GET', '/api/runs')).body[0].state, 'unknown');
  const bare = await refused(settleBootstrap({ api: base, claimFile: c.claimFile, state: 'succeeded', by: 'zed' }));
  assert.equal(bare.code, 'NOTE_REQUIRED', bare.message);
  await settleBootstrap({ api: base, claimFile: c.claimFile, state: 'succeeded', by: 'zed', note: 'checked /api/version: it reports the new sha' });
  const run = (await api(base, 'GET', '/api/runs')).body[0];
  assert.equal(run.state, 'succeeded'); assert.match(run.note, /checked \/api\/version/);
  assert.equal(JSON.parse(fs.readFileSync(c.claimFile, 'utf8')).state, 'succeeded');
}));

/** A deploy clone that shares this repo's history (so ancestry is real), with the fixture's CI and packages on top. */
function historyClone(served) {
  const dir = fs.mkdtempSync(path.join(ROOT_TMP, 'fx-'));
  const clone = path.join(dir, 'clone'); const serve = path.join(dir, 'serve');
  const g = (...a) => { const r = spawnSync('git', ['-C', clone, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  assert.equal(spawnSync('git', ['clone', '-q', '--shared', '--no-checkout', REPO, clone]).status, 0);
  g('checkout', '-q', '-B', 'main', NEW);
  fs.writeFileSync(path.join(clone, 'tools', 'ci-verdict.mjs'), 'process.exit(0);\n');
  for (const f of ['deploy.sh', 'deploy-yes-gate.mjs']) fs.copyFileSync(path.join(REPO, 'scripts', f), path.join(clone, 'scripts', f));
  fs.writeFileSync(path.join(clone, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/a': { version: '1.0.0' } } }));
  fs.mkdirSync(path.join(clone, 'node_modules', 'a'), { recursive: true });
  fs.writeFileSync(path.join(clone, 'node_modules', 'a', 'package.json'), JSON.stringify({ name: 'a', version: '1.0.0' }));
  g('add', '-A', 'tools/ci-verdict.mjs', 'scripts/deploy.sh', 'scripts/deploy-yes-gate.mjs', 'package-lock.json');
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'fixture');
  g('remote', 'set-url', 'origin', clone);
  // #2438: production serves from a release, through a link (a real directory is refused before any export).
  const rel = path.join(`${serve}.releases`, served); fs.mkdirSync(rel, { recursive: true });
  fs.writeFileSync(path.join(rel, 'DEPLOYED-SHA'), `${served}\n`); fs.symlinkSync(rel, serve);
  return { clone, serve, sha: g('rev-parse', 'HEAD'), lock: path.join(dir, 'operation-lock.json'), claimsDir: path.join(dir, 'deploy-claims') };
}
const deploy = (fx, board, ...args) => spawnSync('sh', [path.join(fx.clone, 'scripts', 'deploy.sh'), '--no-restart', ...args], {
  env: { PATH: process.env.PATH, DEPLOY_CLONE: fx.clone, DEPLOY_SERVE: fx.serve, DEPLOY_BOARD_API: board, DEPLOY_LOCK: fx.lock, USER: 'gizmo' }, encoding: 'utf8', timeout: 120000 });

test('#2246 S1 the real deploy.sh bootstraps once, and the same command again is refused', async () => {
  const s = await startRestServer({ board: board(), env: { SCRUM_ROSTER_FILE: ROSTER_FILE } });
  try {
    const fx = historyClone(OLD);
    assert.equal((await bareYes(s.baseUrl, fx.sha)).status, 200);
    const r = deploy(fx, s.baseUrl, '--bootstrap', '--yes', '7', '--as', 'zed');
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(fs.readFileSync(path.join(fx.serve, 'DEPLOYED-SHA'), 'utf8').trim(), fx.sha);
    assert.match(r.stdout + r.stderr, new RegExp(`bootstrap.*bare sha ${fx.sha} on card #7, recorded by gizmo at`));
    const runs = (await api(s.baseUrl, 'GET', '/api/runs')).body;
    assert.equal(runs.length, 1); assert.equal(runs[0].state, 'succeeded'); assert.equal(runs[0].claimKey, `7:${deployDigest(fx.sha)}`);
    const again = deploy(fx, s.baseUrl, '--bootstrap', '--yes', '7', '--as', 'zed');
    assert.notEqual(again.status, 0, again.stdout + again.stderr);
    assert.match(again.stderr, /BOOTSTRAP_CLOSED|has digest asks/);
    const plain = deploy(fx, s.baseUrl, '--yes', '7', '--as', 'zed');
    assert.notEqual(plain.status, 0); assert.match(plain.stderr, /holds no yes for deploy:prod@/);
    assert.equal((await api(s.baseUrl, 'GET', '/api/runs')).body.length, 1, 'no second claim');
  } finally { await s.stop(); }
});
