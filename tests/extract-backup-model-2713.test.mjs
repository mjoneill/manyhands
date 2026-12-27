/**
 * #2713 — the extractor's backup model (core/extract-backup-model.mjs), on scripted providers. No network, no graph.
 *
 *   B1  a used-up plan (402) on the first provider: the SAME call is made on the backup, which answers
 *   B2  a 429 naming a short wait is a busy minute: no switch, the first provider's answer comes back as it was
 *   B3  a refused key (401) or a bad request (400) never switches: the fault is ours to fix
 *   B4  a first provider that cannot be reached (ECONNREFUSED) goes to the backup; a TIMEOUT does not (the call may have
 *       reached the model, and a reading that worked is never done again)
 *   B5  while on the backup, later calls go straight to it; after an hour one call tries the first provider again, and an
 *       answer there ends the episode
 *   B6  an answer from the first provider never calls the backup
 *   B7  the episode survives a new client on the same store (the service's next tick); a store that cannot be read starts
 *       on the first choice
 *   B8  modelsOfCalls: which model answered, and why each that never answered failed
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBackupModel, modelsOfCalls, fileEpisodes } from '../core/extract-backup-model.mjs';
import { modelsLine } from '../core/knowledge-extraction-report.mjs';
import { createOpenRouterModel } from '../core/knowledge-extraction-adapters.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ok = (n = 1) => ({ status: 200, json: { items: [] }, stopReason: 'stop', finished: true, n });
function scripted(steps) {
  const bodies = []; let i = 0;
  return { bodies, async send(body) { bodies.push(body); const s = steps[Math.min(i++, steps.length - 1)]; if (s instanceof Error) throw s; return s; } };
}
const plan402 = { status: 402, json: null, errorText: 'Insufficient credits' };
const memEpisodes = (start = null) => { let e = start; return { load: () => e, save: (x) => { e = x; }, get: () => e }; };
const conn = () => Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });

test('#2713 B1 a used-up plan on the first provider: the same call is made on the backup, which answers', async () => {
  const a = scripted([plan402]); const b = scripted([ok()]);
  const m = createBackupModel({ primary: { key: 'go', model: a }, backup: { key: 'or', model: b } });
  const r = await m.send({ q: 1 });
  assert.equal(r.status, 200);
  assert.deepEqual(b.bodies, [{ q: 1 }], 'the backup got the same body');
  assert.deepEqual(m.calls, [{ key: 'go', ok: false, why: 'its credit is used up' }, { key: 'or', ok: true }]);
  assert.equal(m.onBackup(), true);
});

test('#2713 B2 a 429 naming a short wait is a busy minute: no switch, the answer comes back as it was', async () => {
  const busy = { status: 429, json: null, errorText: 'Rate limited. Please retry after 30 seconds' };
  const a = scripted([busy]); const b = scripted([ok()]);
  const m = createBackupModel({ primary: { key: 'go', model: a }, backup: { key: 'or', model: b } });
  const r = await m.send({ q: 1 });
  assert.equal(r.status, 429);
  assert.equal(b.bodies.length, 0, 'the backup was called for a busy minute');
  assert.equal(m.onBackup(), false);
});

test('#2713 B3 a refused key or a bad request never switches', async () => {
  for (const s of [401, 400]) {
    const a = scripted([{ status: s, json: null, errorText: 'no' }]); const b = scripted([ok()]);
    const m = createBackupModel({ primary: { key: 'go', model: a }, backup: { key: 'or', model: b } });
    const r = await m.send({});
    assert.equal(r.status, s);
    assert.equal(b.bodies.length, 0, `switched on ${s}`);
    assert.match(m.calls[0].why, s === 401 ? /refused the key \(401\)/ : /malformed \(400\)/);
  }
});

test('#2713 B4 a first provider that cannot be reached goes to the backup; a timeout does not', async () => {
  const a = scripted([conn()]); const b = scripted([ok()]);
  const m = createBackupModel({ primary: { key: 'go', model: a }, backup: { key: 'or', model: b } });
  assert.equal((await m.send({})).status, 200);
  assert.equal(b.bodies.length, 1);
  const tmo = Object.assign(new Error('timed out after 900000 ms'), { code: 'EXTRACT_TIMEOUT' });
  const a2 = scripted([tmo]); const b2 = scripted([ok()]);
  const m2 = createBackupModel({ primary: { key: 'go', model: a2 }, backup: { key: 'or', model: b2 } });
  await assert.rejects(m2.send({}), (e) => e.code === 'EXTRACT_TIMEOUT');
  assert.equal(b2.bodies.length, 0, 'a timed-out call was made again on the backup');
});

test('#2713 B5 on the backup, calls go straight to it; after an hour one call tries the first provider, and an answer there ends the episode', async () => {
  let t = Date.parse('2026-12-27T00:00:00Z');
  const a = scripted([plan402, ok()]); const b = scripted([ok()]);
  const m = createBackupModel({ primary: { key: 'go', model: a }, backup: { key: 'or', model: b }, now: () => t });
  await m.send({ n: 1 });
  t += 10 * 60_000; await m.send({ n: 2 });
  t += 10 * 60_000; await m.send({ n: 3 });
  assert.equal(a.bodies.length, 1, 'the first provider was tried again inside the hour');
  assert.equal(b.bodies.length, 3);
  t = Date.parse('2026-12-27T01:00:01Z'); await m.send({ n: 4 });
  assert.equal(a.bodies.length, 2, 'not tried again after the hour');
  assert.equal(m.onBackup(), false, 'an answer from the first provider did not end the episode');
  await m.send({ n: 5 });
  assert.equal(a.bodies.length, 3);
  assert.equal(b.bodies.length, 3, 'still on the backup after the first provider answered');
});

test('#2713 B6 an answer from the first provider never calls the backup', async () => {
  const a = scripted([ok()]); const b = scripted([ok()]);
  const m = createBackupModel({ primary: { key: 'go', model: a }, backup: { key: 'or', model: b } });
  for (let i = 0; i < 3; i++) await m.send({});
  assert.equal(b.bodies.length, 0);
  assert.deepEqual(m.calls.map((c) => c.key), ['go', 'go', 'go']);
});

test('#2713 B7 the episode survives a new client on the same store (the next tick); an unreadable store starts on the first choice', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-2713-'));
  try {
    const file = path.join(dir, 'model-episode.json');
    let t = Date.parse('2026-12-27T00:00:00Z');
    const m1 = createBackupModel({ primary: { key: 'go', model: scripted([plan402]) }, backup: { key: 'or', model: scripted([ok()]) }, episodes: fileEpisodes(fs, file), now: () => t });
    await m1.send({});
    assert.ok(fs.existsSync(file), 'no episode saved');
    assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600', 'the episode file is not owner-only');
    t += 20 * 60_000;
    const a = scripted([ok()]); const b = scripted([ok()]);
    const m2 = createBackupModel({ primary: { key: 'go', model: a }, backup: { key: 'or', model: b }, episodes: fileEpisodes(fs, file), now: () => t });
    await m2.send({});
    assert.equal(a.bodies.length, 0, 'the next tick tried the first provider inside the hour');
    assert.equal(b.bodies.length, 1);
    // an answer ends it, and the file goes
    t += 61 * 60_000; await m2.send({});
    assert.equal(fs.existsSync(file), false, 'the ended episode was left on disk');
    // CONTROL: a store that throws on load starts on the first choice and says so
    const lines = [];
    const a3 = scripted([ok()]);
    const m3 = createBackupModel({ primary: { key: 'go', model: a3 }, backup: { key: 'or', model: scripted([ok()]) }, episodes: { load: () => { throw new Error('EACCES'); }, save() {} }, log: (l) => lines.push(l) });
    await m3.send({});
    assert.equal(a3.bodies.length, 1);
    assert.match(lines.join('\n'), /could not be read/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2713 B8 modelsOfCalls: who answered, and why each model that never answered failed', () => {
  assert.deepEqual(modelsOfCalls([{ key: 'go', ok: false, why: 'its plan is used up' }, { key: 'or', ok: true }, { key: 'or', ok: true }]),
    { answered: ['or'], failed: [{ key: 'go', why: 'its plan is used up' }] });
  assert.deepEqual(modelsOfCalls([{ key: 'go', ok: false, why: 'its plan is used up' }, { key: 'or', ok: false, why: 'it refused the key (401)' }]),
    { answered: [], failed: [{ key: 'go', why: 'its plan is used up' }, { key: 'or', why: 'it refused the key (401)' }] });
  assert.deepEqual(modelsOfCalls([{ key: 'go', ok: false, why: 'x' }, { key: 'go', ok: true }]), { answered: ['go'], failed: [] }, 'a model that answered once is not failed');
  assert.deepEqual(modelsOfCalls([]), { answered: [], failed: [] });
});

test('#2713 B9 the real adapter hands back the provider\'s words, so a used-up plan behind a 429 switches and a busy one does not', async () => {
  const adapter = (text) => createOpenRouterModel({ apiKey: 'sk-test-not-a-real-key', baseUrl: 'https://provider.test/v1', modelId: 'm/x',
    fetchImpl: async () => ({ status: 429, text: async () => JSON.stringify({ error: { message: text } }) }) });
  const used = await adapter('Monthly usage limit reached. Your plan resets in 14 hours.').send({ messages: [] });
  assert.equal(used.status, 429);
  assert.match(used.errorText, /usage limit reached/, 'the provider\'s words were not handed back');
  for (const [text, want] of [['Monthly usage limit reached. Your plan resets in 14 hours.', 1], ['Rate limited. Please retry after 20 seconds', 0]]) {
    const b = scripted([ok()]);
    const m = createBackupModel({ primary: { key: 'go', model: adapter(text) }, backup: { key: 'or', model: b } });
    await m.send({ messages: [] });
    assert.equal(b.bodies.length, want, `"${text}" -> backup calls`);
  }
});

test('#2713 B10 extract-once refuses a backup with no key, or one that is the first model, before any network call', () => {
  const script = fileURLToPath(new URL('../scripts/extract-once.mjs', import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-2713-once-'));
  try {
    const tok = path.join(dir, 'token'); fs.writeFileSync(tok, 'not-a-real-token\n', { mode: 0o600 });
    const base = { PATH: process.env.PATH, HOME: dir, OPENROUTER_API_KEY: 'sk-test-not-a-real-key', SCRUM_BOARD_URL: 'http://127.0.0.1:9', SCRUM_SEAT_TOKEN_FILE: tok,
      SCRUM_GRAPH_EXECUTOR_URL: 'http://127.0.0.1:9', SCRUM_GRAPH_DATASET_ID: 'd', SCRUM_EXTRACT_STATE_FILE: path.join(dir, 's.json'), SCRUM_EXTRACT_SOURCES_DIR: dir,
      SCRUM_EXTRACT_SHARERS: 'someone', SCRUM_EXTRACT_MODEL_KEY: 'go-model' };
    const run = (env) => spawnSync(process.execPath, [script], { env: { ...base, ...env }, encoding: 'utf8', timeout: 30000 });
    const same = run({ SCRUM_EXTRACT_BACKUP_MODEL_KEY: 'go-model' });
    assert.equal(same.status, 2, same.stderr);
    assert.match(same.stderr, /same model as SCRUM_EXTRACT_MODEL_KEY/);
    const noKey = run({ SCRUM_EXTRACT_BACKUP_MODEL_KEY: 'or-model', SCRUM_EXTRACT_BACKUP_API_KEY_ENV: 'OTHER_PROVIDER_KEY' });
    assert.equal(noKey.status, 2, noKey.stderr);
    assert.match(noKey.stderr, /OTHER_PROVIDER_KEY is not set/);
    assert.doesNotMatch(noKey.stderr + noKey.stdout, /sk-test-not-a-real-key|not-a-real-token/, 'a key or token value was printed');
    // CONTROL: the key set, so both checks pass and the run goes on to the board, which refuses differently (exit 1)
    const ok = run({ SCRUM_EXTRACT_BACKUP_MODEL_KEY: 'or-model', SCRUM_EXTRACT_BACKUP_API_KEY_ENV: 'OTHER_PROVIDER_KEY', OTHER_PROVIDER_KEY: 'sk-test-other-not-real' });
    assert.equal(ok.status, 1, `expected the board read to fail with 1, got ${ok.status}: ${ok.stderr}`);
    assert.doesNotMatch(ok.stderr, /is not set|same model/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2713 B11 the backup\'s failures are told in the rule\'s words: credit used up, plan used up, provider not reached', async () => {
  const plan429 = { status: 429, json: null, errorText: 'Monthly usage limit reached. Your plan resets in 2d 1h.' };
  const offline = Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  for (const [step, want] of [[plan402, 'its credit is used up'], [plan429, 'its plan is used up'], [offline, 'its provider could not be reached'], [{ status: 401, json: null, errorText: 'no' }, 'it refused the key (401)']]) {
    const m = createBackupModel({ primary: { key: 'go', model: scripted([plan402]) }, backup: { key: 'or', model: scripted([step]) } });
    try { await m.send({}); } catch { /* the offline backup throws, as the adapter does */ }
    assert.deepEqual(modelsOfCalls(m.calls).failed, [{ key: 'go', why: 'its credit is used up' }, { key: 'or', why: want }]);
  }
});

test('#2713 B12 a second run inside the hour, the first model not asked: both failing still names both', async () => {
  let t = Date.parse('2026-12-27T13:00:00Z');
  const go = scripted([plan402]);
  const m = createBackupModel({ primary: { key: 'go', model: go }, backup: { key: 'or', model: scripted([plan402]) }, now: () => t });
  await m.send({ run: 1 });
  t += 20 * 60_000;
  const mark = m.calls.length;
  await m.send({ run: 2 });
  assert.equal(go.bodies.length, 1, 'the first model was asked again inside the hour');
  const second = modelsOfCalls(m.calls.slice(mark));
  assert.deepEqual(second, { answered: [], failed: [{ key: 'go', why: 'its credit is used up' }, { key: 'or', why: 'its credit is used up' }] });
  assert.equal(modelsLine(second), 'no model answered. Both failed: go: its credit is used up; or: its credit is used up.');
});
