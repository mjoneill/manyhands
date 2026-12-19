/**
 * #310 — two MCP background callers that were still anonymous after the service bearer was wired:
 *
 *   A  the ceremony bell's REST store / recorder / opener read (restBellStore, restRecorder, restOpenerPosts)
 *      used bare fetch, so the MCP's own bell tick would be refused under `required` even with SCRUM_SEAT_TOKEN_FILE set.
 *      The helpers now default to a fetch that carries seatBearerHeaders() (unset = plain fetch, unchanged).
 *   B  attachment_get fetched the bytes with bare fetch instead of the session's bearer; under `required` it returned
 *      "attachment not found (HTTP 401)".
 *
 * Both rows would fail against a required-mode REST before the fix and pass after it.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mintToken, hashToken } from '../core/credentials.mjs';
import { startRestServer, startMcpServer, makeBoardFixture, mcpSession } from './helpers/harness.mjs';
import { restBellStore, restRecorder, restOpenerPosts } from '../core/ceremony-bell.mjs';

const inH = (h) => new Date(Date.now() + h * 3600_000).toISOString();
const cred = (plain) => ({ tokenHash: hashToken(plain), scope: 'act', issuedAt: inH(-1), expiresAt: inH(24 * 30), issuedBy: 'test', revokedAt: null, note: null });
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-auth-gaps-310-'));
const t = { ada: mintToken(), svc: mintToken() };
const TOKENS = path.join(T, 'seat-tokens.json');
fs.writeFileSync(TOKENS, JSON.stringify({ seats: { ada: { credentials: [cred(t.ada)] }, svc: { credentials: [cred(t.svc)] } } }));
const SVC_FILE = path.join(T, 'svc.key');
fs.writeFileSync(SVC_FILE, t.svc + '\n', { mode: 0o600 });
after(() => fs.rmSync(T, { recursive: true, force: true }));

test('#310 A — the ceremony bell REST helpers send the service seat bearer in required mode', async () => {
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [] }), env: { SCRUM_SEAT_TOKENS: TOKENS, SCRUM_AUTH: 'required' } });
  const hadFile = process.env.SCRUM_SEAT_TOKEN_FILE;
  process.env.SCRUM_SEAT_TOKEN_FILE = SVC_FILE;
  try {
    const store = restBellStore({ base: rest.baseUrl });
    assert.equal(await store.get('review@2026-12-20T16:06:00.000Z'), undefined, 'a missing bell reads as undefined (a 401 would throw)');
    assert.equal(await store.reserve('review@2026-12-20T16:06:00.000Z', { state: 'attempted', at: '2026-12-20T16:06:30.000Z' }), true, 'the reservation lands through required');
    const logged = [];
    const record = restRecorder({ base: rest.baseUrl, bootId: 'boot-310', bootAt: new Date().toISOString(), log: (m) => logged.push(m) });
    record({ type: 'fired', key: 'review@2026-12-20T16:06:00.000Z', outcome: 'posted' });
    await record.flush();
    assert.deepEqual(logged, [], 'the diary write landed (a refusal would be logged, not thrown)');
    const opener = restOpenerPosts({ base: rest.baseUrl });
    assert.equal(await opener({ seat: 'ada', after: new Date(Date.now() - 60000).toISOString(), before: new Date(Date.now() + 60000).toISOString() }), null, 'the opener read answers through required');
  } finally {
    if (hadFile === undefined) delete process.env.SCRUM_SEAT_TOKEN_FILE; else process.env.SCRUM_SEAT_TOKEN_FILE = hadFile;
    await rest.stop();
  }
});

test('#310 B — attachment_get carries the session bearer through a required-mode REST', async () => {
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [] }), env: { SCRUM_SEAT_TOKENS: TOKENS, SCRUM_AUTH: 'required' } });
  let mcp;
  try {
    const meta = await fetch(`${rest.baseUrl}/api/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t.ada}` },
      body: JSON.stringify({ name: 'pic.png', mime: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' }),
    }).then((r) => r.json());
    assert.ok(meta?.id, `PRECONDITION: the attachment uploaded (${JSON.stringify(meta).slice(0, 160)})`);
    mcp = await startMcpServer({ restApiBase: rest.baseUrl, env: { SCRUM_SEAT_TOKENS: TOKENS, SCRUM_AUTH: 'required' } });
    const session = await mcpSession(mcp.mcpUrl, { headers: { Authorization: `Bearer ${t.ada}` } });
    const res = await session.callTool('attachment_get', { id: meta.id });
    assert.notEqual(res.result?.isError, true, `attachment_get must not be a 401: ${JSON.stringify(res).slice(0, 300)}`);
    assert.ok((res.result?.content || []).length > 0, 'the bytes came back');
  } finally {
    if (mcp) await mcp.stop();
    await rest.stop();
  }
});
