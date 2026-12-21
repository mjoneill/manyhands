/**
 * #2515 — A CARD BLOCK THE SERVER DATES ITSELF. Seats typed times into description blocks that had not happened yet
 * when the write landed: 7 in one day, from two careful seats, each holding the rule "run `date -u` first". A card
 * block has no timestamp of its own, so the fix is a write option: `descriptionPrepend` / `descriptionAppend` with
 * `stamp: true` put the server's own commit time at the head of the block, with the AUTHENTICATED seat (never the
 * declared `by`, or a typed name would look server-verified). The text itself is never rewritten.
 *
 * ROWS
 *   T1  a stamped prepend from a bound seat reads back headed `**<minute>Z (<bound seat>):**`, the minute equal to
 *       the card's updatedAt for that write, and the text after the head byte for byte
 *   T2  a declared `by` that differs from the bound seat never appears in the head; with no credential, the head
 *       carries the time and no name
 *   T3  a stamped append puts the head at the start of the BLOCK: after the leading blank lines and after a `> `
 *   T4  a literal `{{now}}` is stored byte for byte, at the very start of the text, with and without `stamp`
 *   T5  `stamp` must be a boolean and needs a prepend or append to stamp; otherwise the write is refused, not ignored
 *   T6  an MCP seat can ask for the stamp through card_update
 *   T7  an MCP session with NO bearer gets a head with the time and no name, even while the MCP process itself holds a
 *       service token (here bound to an ordinary seat, so a leak would show as that seat's name): the session never
 *       inherits the relay's identity
 *   T8  a REST write authenticated AS a seat the roster marks `kind: "system"` (a relay, such as the board's own
 *       service credential) gets a head with the time and no name: the relay authenticates itself, not the writer.
 *       LIMIT, by design: a relay running on an ORDINARY seat's key is indistinguishable from that seat writing, and
 *       its head names that seat; relays get system seats.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, startMcpServer, mcpSession, makeBoardFixture } from './helpers/harness.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'stamp-2515-'));
const TOKENS = path.join(TMP, 'seat-tokens.json');
const KEY = mintToken();
const SVC_KEY = mintToken();
const ROSTER = path.join(TMP, 'roster.json');
const KEY_FILE = path.join(TMP, 'service-token');
{
  const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  const cred = (k) => ({ credentials: [{ tokenHash: hashToken(k), scope: 'act', issuedAt: at(-1), expiresAt: at(24), issuedBy: 'test', revokedAt: null, note: null }] });
  fs.writeFileSync(TOKENS, JSON.stringify({ seats: { ada: cred(KEY), board: cred(SVC_KEY) } }));
  fs.writeFileSync(ROSTER, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
  fs.writeFileSync(KEY_FILE, KEY, { mode: 0o600 });
}
const ORIGINAL = 'body with "quotes", a \\backslash and `code`\n';
const card = (shortId) => ({ id: `c-${shortId}`, shortId, title: `card ${shortId}`, description: ORIGINAL, type: 'task', labels: [], assignees: [],
  column: 'backlog', order: shortId, createdAt: '2026-12-01T00:00:00.000Z', relationships: {} });
let rest;
before(async () => {
  rest = await startRestServer({ board: makeBoardFixture({ cards: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(card), nextShortId: 11 }),
    env: { SCRUM_SEAT_TOKENS: TOKENS, SCRUM_ROSTER_FILE: ROSTER, SCRUM_AUTH: '' } });
});
after(async () => { if (rest) await rest.stop(); fs.rmSync(TMP, { recursive: true, force: true }); });

const patch = async (n, body, { key } = {}) => {
  const r = await fetch(`${rest.baseUrl}/api/cards/${n}`, { method: 'PATCH',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) };
};
const read = async (n) => (await fetch(`${rest.baseUrl}/api/cards/${n}`)).json();
const minuteOf = (iso) => `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z`;

test('#2515 T1 a stamped prepend from a bound seat is headed with the server minute and that seat', async () => {
  const r = await patch(1, { by: 'ada', descriptionPrepend: 'a correction\n\n', stamp: true }, { key: KEY });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const c = await read(1);
  const head = `**${minuteOf(c.updatedAt)} (ada):** `;
  assert.ok(c.description.startsWith(head), `head ${JSON.stringify(head)} on ${JSON.stringify(c.description.slice(0, 60))}`);
  assert.equal(c.description, `${head}a correction\n\n${ORIGINAL}`, 'the text and the original are byte for byte');
});

test('#2515 T2 a declared by never reaches the head; with no credential the head has the time and no name', async () => {
  await patch(2, { by: 'zed', descriptionPrepend: 'x\n', stamp: true }, { key: KEY });
  const bound = await read(2);
  assert.ok(bound.description.startsWith(`**${minuteOf(bound.updatedAt)} (ada):** x\n`), bound.description.slice(0, 60));
  assert.doesNotMatch(bound.description, /zed/, 'the declared seat is not stamped');
  const r = await patch(3, { by: 'zed', descriptionPrepend: 'y\n', stamp: true });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const anon = await read(3);
  assert.ok(anon.description.startsWith(`**${minuteOf(anon.updatedAt)}:** y\n`), anon.description.slice(0, 60));
  assert.doesNotMatch(anon.description.split('\n')[0], /zed|\(/, 'no name at all without a credential');
});

test('#2515 T3 a stamped append heads the block, after its leading blank lines and a quote marker', async () => {
  await patch(4, { by: 'ada', descriptionAppend: '\n\n> a later note', stamp: true }, { key: KEY });
  const c = await read(4);
  assert.equal(c.description, `${ORIGINAL}\n\n> **${minuteOf(c.updatedAt)} (ada):** a later note`);
});

test('#2515 T4 a literal {{now}} is stored byte for byte, with and without stamp', async () => {
  await patch(5, { by: 'ada', descriptionPrepend: '{{now}} is the old idea\n' });
  assert.equal((await read(5)).description, `{{now}} is the old idea\n${ORIGINAL}`);
  await patch(6, { by: 'ada', descriptionPrepend: '{{now}} stays\n', stamp: true }, { key: KEY });
  const c = await read(6);
  assert.equal(c.description, `**${minuteOf(c.updatedAt)} (ada):** {{now}} stays\n${ORIGINAL}`);
});

test('#2515 T5 a stamp that is not a boolean, or has nothing to stamp, is refused', async () => {
  const notBool = await patch(7, { by: 'ada', descriptionPrepend: 'z', stamp: 'yes' }, { key: KEY });
  assert.equal(notBool.status, 400, JSON.stringify(notBool.json));
  const nothing = await patch(7, { by: 'ada', title: 'renamed', stamp: true }, { key: KEY });
  assert.equal(nothing.status, 400, JSON.stringify(nothing.json));
  assert.equal((await read(7)).description, ORIGINAL, 'a refused write changed nothing');
});

test('#2515 T6 an MCP seat asks for the stamp through card_update', async () => {
  const mcp = await startMcpServer({ restApiBase: rest.baseUrl });
  try {
    const s = await mcpSession(mcp.mcpUrl, { headers: { Authorization: `Bearer ${KEY}` } });
    const res = await s.callTool('card_update', { id: '8', by: 'ada', descriptionPrepend: 'via mcp\n', stamp: true });
    assert.ok(res.result?.content?.[0]?.text, JSON.stringify(res).slice(0, 300));
    const c = await read(8);
    assert.ok(c.description.startsWith(`**${minuteOf(c.updatedAt)} (ada):** via mcp\n`), c.description.slice(0, 80));
  } finally { await mcp.stop(); }
});

test('#2515 T7 an MCP session with no bearer is stamped with no name, though the MCP process holds a service token', async () => {
  const mcp = await startMcpServer({ restApiBase: rest.baseUrl, env: { SCRUM_SEAT_TOKEN_FILE: KEY_FILE } });
  try {
    const s = await mcpSession(mcp.mcpUrl);
    const res = await s.callTool('card_update', { id: '9', by: 'ada', descriptionPrepend: 'unbound\n', stamp: true });
    assert.ok(res.result?.content?.[0]?.text, JSON.stringify(res).slice(0, 300));
    const c = await read(9);
    assert.equal(c.description, `**${minuteOf(c.updatedAt)}:** unbound\n${ORIGINAL}`, 'time only: the session did not inherit the process token');
  } finally { await mcp.stop(); }
});

test('#2515 T8 a write authenticated as a system seat (a relay) is stamped with no name', async () => {
  const r = await patch(10, { by: 'board', descriptionPrepend: 'relayed\n', stamp: true }, { key: SVC_KEY });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const c = await read(10);
  assert.equal(c.description, `**${minuteOf(c.updatedAt)}:** relayed\n${ORIGINAL}`, 'the relay is not named as the writer');
});
