// #2530 item 2 — a lane's registration names a seat; a session may only name its OWN. `scrum/session/register` took any
// seatId and superseded whatever session held it, so a caller could take another seat's lane, and the replay owed to that
// lane went to the caller. The rule: a session bound to a key registers only its seat (`s` or `s.<lane>`, author `s`);
// a session with no key cannot register a lane of a seat that has one. Seats with no key are untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, startMcpServer, mcpSession, makeBoardFixture, freePort, retryOnPortContention } from './helpers/harness.mjs';

async function boot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reg2530-'));
  const tmpFile = (name, obj) => { const p = path.join(dir, name); fs.writeFileSync(p, JSON.stringify(obj)); return p; };
  const tokens = tmpFile('seat-tokens.json', { tokens: { 'tok-alpha': { seat: 'alpha' }, 'tok-beta': { seat: 'beta' } } });
  const cfg = tmpFile('channel-config.json', { mode: 'off', soft: { minMs: 60000, maxMs: 120000 }, hard: { timeoutMs: 300000 }, tokenRing: { timeoutMs: 90000, bearerSeats: [] } });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // #2746 — MCP's port is chosen up front (REST needs its notify URL first), so another test can take it while REST boots: the
  // whole start is one attempt of retryOnPortContention, and an attempt that loses stops what it started.
  const { rest, mcp } = await retryOnPortContention(async () => {
    const mcpPort = await freePort();
    const r = await startRestServer({ channelConfigFile: cfg, board: makeBoardFixture({ cards: [], conversations: [] }), mcpNotifyUrl: `http://127.0.0.1:${mcpPort}/internal/notify` });
    try { return { rest: r, mcp: await startMcpServer({ port: mcpPort, restApiBase: r.baseUrl, env: { SCRUM_SEAT_TOKENS: tokens, SCRUM_CHANNEL_STAGGER: '' } }) }; }
    catch (e) { await r.stop(); throw e; }
  });
  t.after(async () => { await mcp.stop(); await rest.stop(); });
  const as = (tok) => mcpSession(mcp.mcpUrl, tok ? { headers: { Authorization: `Bearer ${tok}` } } : {});
  const reg = async (s, params) => (await s.rpc('scrum/session/register', params)).result;
  return { as, reg };
}

test('#2530 item 2 R1 a session holding one seat\'s key cannot register another seat\'s lane, and the real lane is not superseded', async (t) => {
  const { as, reg } = await boot(t);
  const beta = await as('tok-beta');
  assert.equal((await reg(beta, { seatId: 'beta' })).ok, true, 'precondition: beta registers its own lane');
  const alpha = await as('tok-alpha');
  const r = await reg(alpha, { seatId: 'beta' });
  assert.equal(r.ok, false, `alpha's key cannot take beta's lane (${JSON.stringify(r)})`);
  const again = await reg(beta, { seatId: 'beta' });
  assert.equal(again.ok, true);
  assert.ok(again.supersededSession === null || again.supersededSession === beta.sessionId, `beta's lane was still beta's own (superseded ${again.supersededSession})`);
});

test('#2530 item 2 R2 a keyed session cannot register its own lane under another seat\'s author', async (t) => {
  const { as, reg } = await boot(t);
  const alpha = await as('tok-alpha');
  const r = await reg(alpha, { seatId: 'alpha.sb', author: 'beta' });
  assert.equal(r.ok, false, `refused (${JSON.stringify(r)})`);
});

test('#2530 item 2 R3 a session with no key cannot register a lane of a seat that has one', async (t) => {
  const { as, reg } = await boot(t);
  const anon = await as(null);
  for (const params of [{ seatId: 'beta' }, { seatId: 'beta.sb' }, { seatId: 'other.sb', author: 'beta' }]) {
    const r = await reg(anon, params);
    assert.equal(r.ok, false, `${JSON.stringify(params)} refused (${JSON.stringify(r)})`);
  }
});

test('#2530 item 2 R4 CONTROLS: a keyed session registers its own lanes; a seat with no key registers as before', async (t) => {
  const { as, reg } = await boot(t);
  const alpha = await as('tok-alpha');
  assert.equal((await reg(alpha, { seatId: 'alpha.sb', author: 'alpha' })).ok, true, 'alpha.sb, author alpha');
  const alpha2 = await as('tok-alpha');
  assert.equal((await reg(alpha2, { seatId: 'alpha' })).ok, true, 'the bare seat id');
  const anon = await as(null);
  assert.equal((await reg(anon, { seatId: 'gamma.sb', author: 'gamma' })).ok, true, 'a seat with no key, from a session with no key');
});
