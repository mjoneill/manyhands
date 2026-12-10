/**
 * #2337 — the deploy yes is WRITTEN by two verbs, so no seat hand-types `deploy:prod@…` or reads a write back by hand.
 *
 * Measured 2026-12-10: on #2325 the digest went into the note and the bare sha into `object`, and the gate refused; every
 * deploy that day was three hand writes (open the ask with the exact object, clear it as another seat, read it back).
 * `deploy-yes-gate.mjs claim` already CHECKS a yes; nothing wrote one. Rows run against a real REST server, so the
 * server's own rules (a yes only on an ask that named it, #2246 b) stay in force underneath.
 *
 * ROWS
 *   Y1  ask writes ONE open permission of anyoneBut:<deployer> whose object is deployDigest(sha), and reads it back
 *   Y2  asking again for the same digest is a no-op that says so (no second write)
 *   Y3  give clears THAT ask with the same digest; recordedBy is the giver; claim then accepts the yes
 *   Y4  give with no ask for this digest refuses, naming the digest and what the card holds — a hand-written bare-sha
 *       object is not an ask for the digest
 *   Y5  give by the deployer, or by one of the deployer's aliases, refuses before any write (#2267)
 *   Y6  ask refuses while the same deployer has an OPEN ask for a different digest on the card (two acts, one slot)
 *   Y7  a read-back that does not show the write is exit 1, never "done"
 *   Y8  CLI: ask and give exit 0 and print the stored blocker; a short sha exits 2 before any board write
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { askDeploy, giveDeploy, claimDeploy, deployDigest } from '../scripts/deploy-yes-gate.mjs';

const GATE = fileURLToPath(new URL('../scripts/deploy-yes-gate.mjs', import.meta.url));
const ROSTER_FILE = path.join(os.tmpdir(), `dyv2337-roster-${process.pid}.json`);
after(() => fs.rmSync(ROSTER_FILE, { force: true }));
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0', kind: 'human' },
  gizmo: { name: 'Gizmo', glyph: 'g', color: '#c4a07c' },
  zed: { name: 'Zed', glyph: 'z', color: '#a07cc4', aliases: ['zd'] },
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
const perms = async (base) => ((await api(base, 'GET', '/api/cards/7')).body.blockers || []).filter((b) => b.kind === 'permission');
const refused = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected a refusal'); };

test('#2337 Y1 ask writes one open permission of anyoneBut:<deployer> carrying the digest, and reads it back', () => withServer(async (base) => {
  const r = await askDeploy({ api: base, card: 7, sha: SHA, deployer: 'zed', by: 'zed' });
  const p = await perms(base);
  assert.equal(p.length, 1);
  assert.equal(p[0].status, 'open');
  assert.equal(p[0].anyoneBut, 'zed');
  assert.equal(p[0].object, deployDigest(SHA), 'the digest is written by the code, whole');
  assert.equal(p[0].openedBy, 'zed');
  assert.equal(r.stored.object, deployDigest(SHA), 'the result is the READ-BACK, not the request');
  assert.equal(r.already, false);
}));

test('#2337 Y2 asking again for the same digest is a no-op that says so', () => withServer(async (base) => {
  await askDeploy({ api: base, card: 7, sha: SHA, deployer: 'zed', by: 'zed' });
  const v1 = (await api(base, 'GET', '/api/cards/7')).body.version;
  const r = await askDeploy({ api: base, card: 7, sha: SHA, deployer: 'zed', by: 'zed' });
  assert.equal(r.already, true);
  assert.equal((await api(base, 'GET', '/api/cards/7')).body.version, v1, 'no second write');
}));

test('#2337 Y3 give clears that ask with the same digest; the giver is recorded; claim accepts the yes', () => withServer(async (base) => {
  await askDeploy({ api: base, card: 7, sha: SHA, deployer: 'zed', by: 'zed' });
  const g = await giveDeploy({ api: base, card: 7, sha: SHA, by: 'gizmo' });
  assert.equal(g.stored.status, 'cleared');
  assert.equal(g.stored.object, deployDigest(SHA));
  assert.equal(g.stored.recordedBy, 'gizmo');
  const c = await claimDeploy({ api: base, card: 7, sha: SHA, by: 'zed' });
  assert.equal(c.yes.recordedBy, 'gizmo', 'the gate that acts accepts the yes the verb wrote');
}));

test('#2337 Y4 give with no ask for this digest refuses, naming it; a hand-written bare-sha object is not that ask', () => withServer(async (base) => {
  let e = await refused(giveDeploy({ api: base, card: 7, sha: SHA, by: 'gizmo' }));
  assert.equal(e.code, 'NO_ASK');
  assert.ok(e.message.includes(deployDigest(SHA)) && /no permission asks at all/.test(e.message), e.message);
  // the 12-10 #2325 shape: the bare sha in object
  const hand = await api(base, 'PATCH', '/api/cards/7', { by: 'zed', blockersUpsert: [{ anyoneBut: 'zed', kind: 'permission', status: 'open', object: SHA }] });
  assert.equal(hand.status, 200, hand.text);
  e = await refused(giveDeploy({ api: base, card: 7, sha: SHA, by: 'gizmo' }));
  assert.equal(e.code, 'NO_ASK');
  assert.ok(e.message.includes(JSON.stringify(SHA)), `names what the card holds\n${e.message}`);
  assert.equal((await perms(base))[0].status, 'open', 'nothing was cleared');
}));

test('#2337 Y5 the deployer, or the deployer under an alias, cannot give their own yes; nothing is written', () => withServer(async (base) => {
  await askDeploy({ api: base, card: 7, sha: SHA, deployer: 'zed', by: 'gizmo' });
  for (const who of ['zed', 'zd']) {
    const e = await refused(giveDeploy({ api: base, card: 7, sha: SHA, by: who }));
    assert.equal(e.code, 'SELF_APPROVED', who);
  }
  assert.equal((await perms(base))[0].status, 'open');
}));

test('#2337 Y6 ask refuses while the same deployer has an open ask for a different digest on the card', () => withServer(async (base) => {
  await askDeploy({ api: base, card: 7, sha: SHA, deployer: 'zed', by: 'zed' });
  const e = await refused(askDeploy({ api: base, card: 7, sha: SHA2, deployer: 'zed', by: 'zed' }));
  assert.equal(e.code, 'ASK_PENDING');
  assert.ok(e.message.includes(deployDigest(SHA)) && e.message.includes(deployDigest(SHA2)), e.message);
  assert.equal((await perms(base))[0].object, deployDigest(SHA), 'the first ask is untouched');
}));

test('#2337 Y9 (review of ae33e0de): give answers only a SEAT ask; a person\'s permission is theirs to give, never written for them', () => withServer(async (base) => {
  const ask = await api(base, 'PATCH', '/api/cards/7', { by: 'zed', blockersUpsert: [{ person: 'ada', kind: 'permission', status: 'open', object: deployDigest(SHA) }] });
  assert.equal(ask.status, 200, ask.text);
  const e = await refused(giveDeploy({ api: base, card: 7, sha: SHA, by: 'gizmo' }));
  assert.equal(e.code, 'NOT_A_SEAT_ASK');
  assert.ok(e.message.includes('ada') && e.message.includes(deployDigest(SHA)), e.message);
  const p = await perms(base);
  assert.equal(p.length, 1);
  assert.equal(p[0].status, 'open', 'the person\'s ask is untouched');
  assert.equal(p[0].recordedBy, undefined);
}));

test('#2337 Y10: with a person ask listed FIRST and a seat ask for the same digest, give clears only the seat ask', () => withServer(async (base) => {
  const a = await api(base, 'PATCH', '/api/cards/7', { by: 'zed', blockersUpsert: [{ person: 'ada', kind: 'permission', status: 'open', object: deployDigest(SHA) }] });
  assert.equal(a.status, 200, a.text);
  await askDeploy({ api: base, card: 7, sha: SHA, deployer: 'zed', by: 'zed' });
  assert.equal((await perms(base))[0].person, 'ada', 'CONTROL: the person ask is listed first');
  const g = await giveDeploy({ api: base, card: 7, sha: SHA, by: 'gizmo' });
  assert.equal(g.stored.anyoneBut, 'zed', 'the read-back is the entry that was written');
  const p = await perms(base);
  assert.equal(p.find((b) => b.person === 'ada').status, 'open', 'the person ask is untouched');
  assert.equal(p.find((b) => b.anyoneBut === 'zed').status, 'cleared');
}));

test('#2337 Y7 a read-back that does not show the write is a failure, never done', async () => {
  // a board that accepts the PATCH and then reads back a card without it
  const card = { shortId: 7, version: 3, blockers: [] };
  const fetchImpl = async (url, init = {}) => {
    const body = (s, j) => ({ status: s, text: async () => JSON.stringify(j) });
    if ((init.method || 'GET') === 'PATCH') return body(200, { ...card, version: 4 });
    return body(200, card);
  };
  const e = await refused(askDeploy({ api: 'http://stub', card: 7, sha: SHA, deployer: 'zed', by: 'zed', fetchImpl }));
  assert.equal(e.code, 'NOT_STORED');
  assert.ok(e.message.includes(deployDigest(SHA)), e.message);
});

/** Run the CLI ASYNC: the REST server answering it must keep its event loop free. */
const cli = (...a) => new Promise((resolve) => {
  const c = spawn(process.execPath, [GATE, ...a]);
  let out = ''; let err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  c.on('close', (status) => resolve({ status, out, err }));
});

test('#2337 Y8 CLI: ask and give exit 0 and print the stored blocker; a short sha exits 2 before any write', () => withServer(async (base) => {
  let r = await cli('ask', '--api', base, '--card', '7', '--sha', SHA.slice(0, 8), '--deployer', 'zed', '--by', 'zed');
  assert.equal(r.status, 2, r.err);
  assert.equal((await perms(base)).length, 0, 'nothing written');
  r = await cli('ask', '--api', base, '--card', '7', '--sha', SHA, '--deployer', 'zed', '--by', 'zed');
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, new RegExp(`open permission .*${deployDigest(SHA)}`));
  r = await cli('give', '--api', base, '--card', '7', '--sha', SHA, '--by', 'gizmo');
  assert.equal(r.status, 0, r.err);
  assert.match(r.out, new RegExp(`cleared permission .*${deployDigest(SHA)}.*recorded by gizmo`));
  r = await cli('give', '--api', base, '--card', '7', '--sha', SHA2, '--by', 'gizmo');
  assert.equal(r.status, 1, 'a refusal is exit 1');
  assert.match(r.err, /⛔ .*no ask/i);
}));
