/**
 * #2319 — THE COMMONS BADGE'S STATUS READ NEVER TOUCHES THE BOARD. `pollDelivery` polls `/api/channel-status` every 4 s
 * per visible tab, and that proxies to MCP's `/channel/status`, which reads each channel resident's inbox
 * (`/api/deliveries?to=…`, ~13 s on the executor on 12-09) and `/api/seats/state`. The badge shows only `mode`,
 * `receivers` and `pending`, all held in MCP's memory. `?brief=1` answers with just those.
 *
 *   S1  BRIEF: `/channel/status?brief=1` makes 0 requests to REST, and carries mode / receivers / pending.
 *   S2  FULL UNCHANGED: `/channel/status` still reads REST (agents, seat states) and still carries residents{}.
 *   S3  THE PAGE: commons.html's badge poll asks `/api/channel-status?brief=1`, and REST passes the flag through,
 *       so a page poll makes MCP read nothing upstream.
 *
 * MCP is pointed at a counting proxy in front of a real REST server, so "0 upstream reads" is observed, not inferred.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startRestServer, startMcpServer, makeBoardFixture, withBrowserServer } from './helpers/harness.mjs';

function countingProxy(target) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    const up = http.request(new URL(req.url, target), { method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers); r.pipe(res);
    });
    up.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((r) => server.close(r)),
  })));
}

test('#2319 S1/S2 brief status reads nothing upstream; the full status is unchanged', { timeout: 60000 }, async () => {
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [], conversations: [] }) });
  const proxy = await countingProxy(rest.baseUrl);
  const mcp = await startMcpServer({ restApiBase: proxy.url });
  const origin = new URL(mcp.mcpUrl).origin;
  try {
    const before = proxy.seen.length;
    const brief = await (await fetch(`${origin}/channel/status?brief=1`)).json();
    const briefReads = proxy.seen.slice(before);
    assert.deepEqual(briefReads, [], `S1: the brief status made no REST request — saw ${JSON.stringify(briefReads)}`);
    assert.equal(typeof brief.pending, 'number', 'S1: pending');
    assert.equal(typeof brief.mode, 'string', 'S1: mode');
    assert.equal(typeof brief.receivers, 'number', 'S1: receivers');
    assert.equal(brief.residents, undefined, 'S1: no residents{} — that is the full read');

    const mark = proxy.seen.length;
    const full = await (await fetch(`${origin}/channel/status`)).json();
    const fullReads = proxy.seen.slice(mark);
    assert.ok(fullReads.some((u) => u.startsWith('/api/agents')), `S2: the full status still reads the agents — saw ${JSON.stringify(fullReads)}`);
    assert.ok(fullReads.some((u) => u.startsWith('/api/seats/state')), `S2: and the seat states — saw ${JSON.stringify(fullReads)}`);
    assert.ok('residents' in full && 'seats' in full && 'blindTo' in full, 'S2: the full payload keeps residents, seats and blindTo');
    assert.equal(full.mode, brief.mode, 'S2: the same mode either way');
  } finally { await mcp.stop(); await proxy.close(); await rest.stop(); }
});

test('#2319 S3 the commons badge polls the brief status, and REST passes the flag to MCP', { timeout: 60000 }, async () => {
  let mcpUrlSeen = null;
  const fakeMcp = http.createServer((req, res) => {
    mcpUrlSeen = mcpUrlSeen ?? req.url;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ pending: 0, mode: 'soft', receivers: 2 }));
  });
  await new Promise((r) => fakeMcp.listen(0, '127.0.0.1', r));
  const notify = `http://127.0.0.1:${fakeMcp.address().port}/internal/notify`;
  try {
    await withBrowserServer(async ({ server, browser }) => {
      const page = await browser.newPage();
      const asked = [];
      page.on('request', (req) => { const u = new URL(req.url()); if (u.pathname === '/api/channel-status') asked.push(u.search); });
      await page.goto(`${server.baseUrl}/commons.html`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => /2 listening/.test(document.getElementById('delivery-status')?.textContent || ''), { timeout: 15000, polling: 250 });
      assert.ok(asked.length >= 1 && asked.every((q) => new URLSearchParams(q).get('brief') === '1'),
        `S3: every badge poll asks for the brief status — saw ${JSON.stringify(asked)}`);
      assert.match(mcpUrlSeen || '', /^\/channel\/status\?brief=1$/, `S3: REST asked MCP for the brief status — saw ${mcpUrlSeen}`);
    }, { server: { mcpNotifyUrl: notify } });
  } finally { await new Promise((r) => fakeMcp.close(r)); }
});
