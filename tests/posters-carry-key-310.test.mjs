/**
 * #310 — the scheduled posters survive `SCRUM_AUTH=required`: given SCRUM_SEAT_TOKEN_FILE, each sends that key.
 *
 * #310's 12-04 list: ceremony-fallback, fanout-watch and suite-watch POST to the board with no credential, so the day
 * the board enforces, each is refused 401 and the room loses the warning it exists to give. They now read the key the
 * guest runners and the extractor already use (core/seat-bearer.mjs). Unset, nothing changes.
 *
 * ROWS
 *   K1  ceremony-fallback against a REAL board in `required`, given the board key: it reads the room and posts
 *   K2  CONTROL: the same job with no key file is refused, and nothing is posted (so K1 passing means the key did it)
 *   K3  fanout-watch sends the key on every board request it makes when the file is set, and none when it is not
 *   K4  the reader: unset → no header; unreadable or empty → it throws, naming the variable and never the content
 */
import './helpers/isolate-maintenance.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { startRestServer, makeBoardFixture, PROJECT_DIR } from './helpers/harness.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';
import { seatBearerHeaders } from '../core/seat-bearer.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'posters-key-310-'));
const KEY = mintToken();
const KEY_FILE = path.join(TMP, 'board.key');
fs.writeFileSync(KEY_FILE, `${KEY}\n`, { mode: 0o600 });
const TOKENS = path.join(TMP, 'seat-tokens.json');
{
  const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  fs.writeFileSync(TOKENS, JSON.stringify({ seats: { board: { credentials: [{ tokenHash: hashToken(KEY), scope: 'act', issuedAt: at(-1), expiresAt: at(24), issuedBy: 'test', revokedAt: null, note: null }] } } }));
}
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

function runScript(script, env, ms = 40000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(PROJECT_DIR, 'scripts', script)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, ms);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
}
function scheduleSevenMinutesAgo() {
  const slot = new Date(Math.floor((Date.now() - 7 * 60 * 1000) / 60000) * 60000);
  const file = path.join(TMP, `sched-${crypto.randomUUID()}.json`);
  fs.writeFileSync(file, JSON.stringify({ enabled: true, ceremonies: [{ kind: 'review', weekday: slot.getUTCDay(), time: slot.toISOString().slice(11, 16) }] }));
  return file;
}
const baseEnv = () => { const e = { ...process.env }; delete e.SCRUM_SEAT_TOKEN_FILE; return e; };

let rest;
before(async () => { rest = await startRestServer({ board: makeBoardFixture({ cards: [] }), env: { SCRUM_SEAT_TOKENS: TOKENS, SCRUM_AUTH: 'required' } }); });
after(async () => { if (rest) await rest.stop(); });
const fallbacks = async () => {
  const r = await fetch(`${rest.baseUrl}/api/conversations?author=board&limit=50`, { headers: { authorization: `Bearer ${KEY}` } });
  assert.equal(r.status, 200);
  return (await r.json()).filter((p) => p.body.startsWith('⏰'));
};

test('#310 K2 CONTROL: ceremony-fallback with no key is refused by a board in `required`, and posts nothing', async () => {
  const r = await runScript('ceremony-fallback.mjs', { ...baseEnv(), SCRUM_REST_URL: rest.baseUrl, SCRUM_CEREMONY_SCHEDULE_FILE: scheduleSevenMinutesAgo(), CEREMONY_FALLBACK_SEATS: 'seat-one' });
  assert.notEqual(r.code, 0, `it fails loudly: ${r.out}${r.err}`);
  assert.match(r.out + r.err, /401/, 'and says it was refused');
  assert.equal((await fallbacks()).length, 0);
});

test('#310 K1 ceremony-fallback with SCRUM_SEAT_TOKEN_FILE reads the room and posts through `required`', async () => {
  const r = await runScript('ceremony-fallback.mjs', { ...baseEnv(), SCRUM_SEAT_TOKEN_FILE: KEY_FILE, SCRUM_REST_URL: rest.baseUrl, SCRUM_CEREMONY_SCHEDULE_FILE: scheduleSevenMinutesAgo(), CEREMONY_FALLBACK_SEATS: 'seat-one' });
  assert.equal(r.code, 0, `${r.out}${r.err}`);
  assert.match(r.out, /posted /);
  const f = await fallbacks();
  assert.equal(f.length, 1);
  assert.equal(f[0].author, 'board');
});

/** a stub board + MCP status that records the Authorization of every /api request */
async function recorder() {
  const s = { seen: [] };
  s.server = http.createServer((req, res) => {
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    const url = req.url.split('?')[0];
    if (url.startsWith('/api/')) s.seen.push({ method: req.method, url, auth: req.headers.authorization ?? null });
    if (url === '/channel/status') return json(200, { seats: {}, listeners: 0, streams: [] });
    if (url === '/api/conversations' && req.method === 'POST') { req.resume(); return req.on('end', () => json(201, { id: 'p' })); }
    if (url === '/api/cards') return json(200, []);
    if (url === '/api/changes') return json(200, { changes: [] });
    return json(200, []);
  });
  await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
  s.base = `http://127.0.0.1:${s.server.address().port}`;
  s.stop = () => new Promise((r) => s.server.close(() => r()));
  return s;
}

test('#310 K3 fanout-watch sends the key on every board request when the file is set, and none when it is not', async () => {
  for (const withKey of [true, false]) {
    const s = await recorder();
    try {
      const env = { ...baseEnv(), SCRUM_STATUS_URL: `${s.base}/channel/status`, SCRUM_POST_URL: `${s.base}/api/conversations`,
        SCRUM_FANOUT_STATE: path.join(TMP, `fanout-${withKey}.state`), SCRUM_FANOUT_FLOOR: '3', ...(withKey ? { SCRUM_SEAT_TOKEN_FILE: KEY_FILE } : {}) };
      const r = await runScript('fanout-watch.mjs', env);
      assert.ok(s.seen.length > 0, `the tick made at least one board request (so this row tests something): ${r.out}${r.err}`);
      for (const x of s.seen) assert.equal(x.auth, withKey ? `Bearer ${KEY}` : null, `${x.method} ${x.url} with key=${withKey}`);
    } finally { await s.stop(); }
  }
});

test('#310 K4 the reader: unset gives no header; unreadable or empty throws, naming the variable and not the content', () => {
  assert.deepEqual(seatBearerHeaders({}), {});
  assert.deepEqual(seatBearerHeaders({ SCRUM_SEAT_TOKEN_FILE: KEY_FILE }), { Authorization: `Bearer ${KEY}` });
  assert.throws(() => seatBearerHeaders({ SCRUM_SEAT_TOKEN_FILE: path.join(TMP, 'absent.key') }), /SCRUM_SEAT_TOKEN_FILE.*cannot be read/);
  const empty = path.join(TMP, 'empty.key'); fs.writeFileSync(empty, '\n');
  assert.throws(() => seatBearerHeaders({ SCRUM_SEAT_TOKEN_FILE: empty }), /SCRUM_SEAT_TOKEN_FILE.*empty/);
  const two = path.join(TMP, 'two.key'); fs.writeFileSync(two, `${KEY} ${KEY}\n`);
  assert.throws(() => seatBearerHeaders({ SCRUM_SEAT_TOKEN_FILE: two }), (e) => !e.message.includes(KEY));
});
