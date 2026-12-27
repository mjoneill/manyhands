/**
 * #2716 — anyone can give a remote agent a backup model, from the agent settings page and when the agent is created,
 * with no developer needed. #2695 built the backup as a general setting, but only a direct PATCH could set it.
 *
 * One rule comes with it: an agent whose own model runs on this machine keeps its conversations here, so it is never
 * given a backup that runs elsewhere. The refusal says so in plain words, at every door (create, PATCH of either model).
 *
 * U1 create with a backup: REST and MCP agent_create; a bad key and the own model are refused.
 * U2 the place rule, at create and at PATCH (backup changed, or own model changed under a remote backup); the allowed
 *    pairs still save (local+local, remote+local, remote+remote).
 * U3 the page: set, change and remove a backup from the agent row, saved; a new agent created with one; the local
 *    agent's refusal shown in the row; the row says which model answered last, and that it was the backup.
 * Made-up seats and models throughout.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startRestServer, startMcpServer, mcpSession, makeBoardFixture, withBrowserServer } from './helpers/harness.mjs';
import { runsOnThisMachine } from '../core/backup-model.mjs';

async function api(base, method, p, body) {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, body: json, text };
}
const MODELS = [
  { key: 'far-a', model: 'far-a-1', protocol: 'openai-completions', baseUrl: 'https://far-a.invalid/v1' },
  { key: 'far-b', model: 'far-b-1', protocol: 'openai-completions', baseUrl: 'https://far-b.invalid/v1' },
  { key: 'near-a', model: 'near-a:1b', protocol: 'ollama-native', baseUrl: 'http://localhost:11434' },
  { key: 'near-b', model: 'near-b:1b', protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:8080/v1' },
];
async function seedModels(base) {
  for (const m of MODELS) { const r = await api(base, 'POST', '/api/models', { ...m, by: 'ada' }); assert.equal(r.status, 201, r.text); }
}
const agentOf = async (base, seat) => (await api(base, 'GET', '/api/agents')).body.find((a) => a.seatKey === seat);
const create = (base, seat, modelKey, extra = {}) => api(base, 'POST', '/api/agents', { seatKey: seat, prompt: `You are ${seat}.`, modelKey, by: 'ada', ...extra });

test('U0 which models run on this machine: a local address or a local engine, never a remote one', () => {
  assert.equal(runsOnThisMachine({ protocol: 'ollama-native', baseUrl: 'http://localhost:11434' }), true);
  assert.equal(runsOnThisMachine({ protocol: 'openai-completions', baseUrl: 'http://127.0.0.1:8080/v1' }), true);
  assert.equal(runsOnThisMachine({ protocol: 'openai-completions', baseUrl: 'http://[::1]:8080/v1' }), true);
  assert.equal(runsOnThisMachine({ protocol: 'ollama-native' }), true, 'an engine with no address is the local default');
  assert.equal(runsOnThisMachine({ protocol: 'mlx', model: 'x' }), true, 'review: ANY protocol with no address is called at the local default');
  assert.equal(runsOnThisMachine({ protocol: 'openai-completions', model: 'x' }), true, 'review: the adapter has no hosted default');
  assert.equal(runsOnThisMachine({ protocol: 'openai-completions', baseUrl: 'https://far-a.invalid/v1' }), false);
  assert.equal(runsOnThisMachine({ protocol: 'openai-completions', baseUrl: 'https://localhost.far.invalid/v1' }), false, 'a name that only starts like localhost is remote');
  assert.equal(runsOnThisMachine({ protocol: 'ollama-native', baseUrl: 'https://ollama.far.invalid' }), false, 'a local engine on a remote address is remote');
  assert.equal(runsOnThisMachine(null), false);
});

test('U1 an agent can be created with a backup, by REST and by MCP agent_create; a bad key and its own model are refused', async () => {
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const mcp = await startMcpServer({ restApiBase: rest.baseUrl });
  try {
    await seedModels(rest.baseUrl);
    let r = await create(rest.baseUrl, 'pip', 'far-a', { backupModelKey: 'far-b' });
    assert.equal(r.status, 201, r.text);
    assert.equal((await agentOf(rest.baseUrl, 'pip')).backupModel?.key, 'far-b', 'created with its backup');
    r = await create(rest.baseUrl, 'pop', 'far-a', { backupModelKey: 'no-such' });
    assert.equal(r.status, 400); assert.match(r.text, /not a registered model/);
    r = await create(rest.baseUrl, 'pop', 'far-a', { backupModelKey: 'far-a' });
    assert.equal(r.status, 400); assert.match(r.text, /own model/);
    assert.equal(await agentOf(rest.baseUrl, 'pop'), undefined, 'a refused create stores nothing');
    const session = await mcpSession(mcp.mcpUrl);
    const made = await session.callTool('agent_create', { seatKey: 'mo', prompt: 'You are mo.', modelKey: 'far-a', backupModelKey: 'far-b', by: 'ada' });
    assert.ok(!made.error && !made.result?.isError, JSON.stringify(made).slice(0, 300));
    assert.equal((await agentOf(rest.baseUrl, 'mo')).backupModel?.key, 'far-b', 'MCP agent_create carries the backup');
  } finally { await mcp.stop(); await rest.stop(); }
});

test('U2 an agent on this machine is never given a backup elsewhere: refused in plain words at create and at PATCH', async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    const base = srv.baseUrl; await seedModels(base);
    let r = await create(base, 'home', 'near-a', { backupModelKey: 'far-a' });
    assert.equal(r.status, 400, r.text);
    assert.match(r.text, /runs on this machine/); assert.match(r.text, /conversations/);
    assert.equal(await agentOf(base, 'home'), undefined);
    assert.equal((await create(base, 'home', 'near-a', { backupModelKey: 'near-b' })).status, 201, 'a local backup for a local agent is fine');
    r = await api(base, 'PATCH', '/api/agents/home', { by: 'ada', backupModelKey: 'far-a' });
    assert.equal(r.status, 400, r.text); assert.match(r.text, /runs on this machine/);
    assert.equal((await agentOf(base, 'home')).backupModel?.key, 'near-b', 'the refused PATCH changed nothing');
    // the other door: the agent's own model moves to this machine while a remote backup is set
    assert.equal((await create(base, 'away', 'far-a', { backupModelKey: 'far-b' })).status, 201);
    r = await api(base, 'PATCH', '/api/agents/away', { by: 'ada', modelKey: 'near-a' });
    assert.equal(r.status, 400, r.text); assert.match(r.text, /runs on this machine/);
    assert.equal((await agentOf(base, 'away')).model?.model, 'far-a-1', 'still on its own model');
    r = await api(base, 'PATCH', '/api/agents/away', { by: 'ada', modelKey: 'near-a', backupModelKey: null });
    assert.equal(r.status, 200, `moving home and dropping the backup in one write is fine: ${r.text}`);
    // review of 9777331c: an MLX agent with no address runs here (the adapter's default), so no remote backup
    r = await api(base, 'POST', '/api/agents', { seatKey: 'mlx', prompt: 'You are mlx.', model: { model: 'mlx-1', protocol: 'mlx' }, backupModelKey: 'far-a', by: 'ada' });
    assert.equal(r.status, 400, r.text); assert.match(r.text, /runs on this machine/);
    // a remote agent may have a local backup: nothing leaves the machine that was not already leaving
    assert.equal((await create(base, 'mixed', 'far-a', { backupModelKey: 'near-a' })).status, 201);
  } finally { await srv.stop(); }
});

test('U3 the settings page: set, change and remove a backup; create with one; the local refusal shown; who answered last', { timeout: 120000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const base = server.baseUrl; await seedModels(base);
    assert.equal((await create(base, 'pip', 'far-a')).status, 201);
    assert.equal((await create(base, 'home', 'near-a')).status, 201);
    // pip's last call was answered by its backup
    const call = await api(base, 'POST', '/api/model-calls', { by: 'pip', agent: 'pip', model: 'far-b-1', protocol: 'openai-completions', ok: true, tokensIn: 1, tokensOut: 1, latencyMs: 5 });
    assert.ok(call.status < 300, call.text);
    const page = await browser.newPage();
    await page.goto(`${base}/settings.html#agent-pip`, { waitUntil: 'networkidle0' });
    const row = (s) => `.agent-row[data-agent-seat="${s}"]`;
    await page.waitForSelector(`${row('pip')} [data-agent-backup]`, { timeout: 5000 });
    const hint = await page.$eval(`${row('pip')} [data-agent-backup-hint]`, (e) => e.textContent);
    for (const words of [/used when/i, /goes back/i, /budget/i, /company/i]) assert.match(hint, words, `the hint says it plainly: ${hint}`);
    // set
    const save = async (s) => { await page.$eval(`${row(s)} [data-agent-editor]`, (d) => { d.open = true; }); await page.click(`${row(s)} [data-agent-save]`); await page.waitForFunction((sel) => { const m = document.querySelector(sel); return m && /Saved|Rejected/.test(m.textContent); }, { timeout: 5000 }, `${row(s)} [data-agent-msg]`); };
    await page.select(`${row('pip')} [data-agent-backup]`, 'far-b'); await save('pip');
    assert.equal((await agentOf(base, 'pip')).backupModel?.key, 'far-b', 'set from the page');
    // the page shows who answered last, and that it was the backup
    await page.waitForSelector(`${row('pip')} [data-agent-answering]`, { timeout: 5000 });
    const answering = await page.$eval(`${row('pip')} [data-agent-answering]`, (e) => e.textContent);
    assert.match(answering, /far-b/); assert.match(answering, /backup/i);
    // change, then remove
    await page.select(`${row('pip')} [data-agent-backup]`, 'near-a'); await save('pip');
    assert.equal((await agentOf(base, 'pip')).backupModel?.key, 'near-a', 'changed from the page');
    await page.select(`${row('pip')} [data-agent-backup]`, ''); await save('pip');
    assert.equal((await agentOf(base, 'pip')).backupModel, null, 'removed from the page');
    // a saved row that did not touch the backup leaves it alone
    await page.select(`${row('pip')} [data-agent-backup]`, 'far-b'); await save('pip');
    await page.$eval(`${row('pip')} [data-agent-temperature]`, (i) => { i.value = '0.4'; }); await save('pip');
    assert.equal((await agentOf(base, 'pip')).backupModel?.key, 'far-b', 'an unrelated save keeps the backup');
    // the local agent: refused, and the row says why
    await page.select(`${row('home')} [data-agent-backup]`, 'far-a'); await save('home');
    const refusal = await page.$eval(`${row('home')} [data-agent-msg]`, (e) => e.textContent);
    assert.match(refusal, /runs on this machine/, refusal);
    assert.equal((await agentOf(base, 'home')).backupModel, null);
    // create with a backup, from the page
    await page.$eval('#agent-create', (b) => { b.closest('details').open = true; });   // the form sits in a closed <details>
    await page.$eval('#agent-seat', (i) => { i.value = 'newbie'; });
    await page.$eval('#agent-prompt', (i) => { i.value = 'You are newbie.'; });
    await page.$eval('#agent-modelkey', (i) => { i.value = 'far-a'; });
    await page.select('#agent-backup', 'far-b');
    await page.click('#agent-create');
    const deadline = Date.now() + 5000; let made;
    while (Date.now() < deadline && !(made = await agentOf(base, 'newbie'))) await new Promise((r) => setTimeout(r, 100));
    assert.equal(made?.backupModel?.key, 'far-b', 'created from the page with its backup');
    // review of 9777331c: the same model id under two keys — the page says it cannot tell, never "its own model"
    assert.equal((await api(base, 'POST', '/api/models', { key: 'far-a-twin', model: 'far-a-1', protocol: 'openai-completions', baseUrl: 'https://twin.invalid/v1', by: 'ada' })).status, 201);
    assert.equal((await create(base, 'twin', 'far-a', { backupModelKey: 'far-a-twin' })).status, 201);
    assert.ok((await api(base, 'POST', '/api/model-calls', { by: 'twin', agent: 'twin', model: 'far-a-1', protocol: 'openai-completions', ok: true, tokensIn: 1, tokensOut: 1, latencyMs: 5 })).status < 300);
    await page.goto(`${base}/settings.html#agent-twin`, { waitUntil: 'networkidle0' });
    await page.waitForFunction((sel) => { const e = document.querySelector(sel); return e && !e.hidden; }, { timeout: 5000 }, `${row('twin')} [data-agent-answering]`);
    const twin = await page.$eval(`${row('twin')} [data-agent-answering]`, (e) => e.textContent);
    assert.match(twin, /can't tell/, twin); assert.doesNotMatch(twin, /its own model, /);
  });
});
