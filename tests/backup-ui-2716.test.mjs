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
import { startRestServer, startMcpServer, mcpSession, makeBoardFixture, withBrowserServer, chooseIdentity } from './helpers/harness.mjs';
import { runsOnThisMachine, placeOf } from '../core/backup-model.mjs';
import { guestOnce } from '../core/guest-loop.mjs';
import { ModelRefusedError } from '../core/model-adapter.mjs';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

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
  assert.equal(runsOnThisMachine(null), true, '#2720: a spec that cannot be read counts as private on the own side');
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
    assert.match(r.text, /private address/); assert.match(r.text, /backup must be on one too/);
    assert.equal(await agentOf(base, 'home'), undefined);
    assert.equal((await create(base, 'home', 'near-a', { backupModelKey: 'near-b' })).status, 201, 'a local backup for a local agent is fine');
    r = await api(base, 'PATCH', '/api/agents/home', { by: 'ada', backupModelKey: 'far-a' });
    assert.equal(r.status, 400, r.text); assert.match(r.text, /private address/);
    assert.equal((await agentOf(base, 'home')).backupModel?.key, 'near-b', 'the refused PATCH changed nothing');
    // the other door: the agent's own model moves to this machine while a remote backup is set
    assert.equal((await create(base, 'away', 'far-a', { backupModelKey: 'far-b' })).status, 201);
    r = await api(base, 'PATCH', '/api/agents/away', { by: 'ada', modelKey: 'near-a' });
    assert.equal(r.status, 400, r.text); assert.match(r.text, /private address/);
    assert.equal((await agentOf(base, 'away')).model?.model, 'far-a-1', 'still on its own model');
    r = await api(base, 'PATCH', '/api/agents/away', { by: 'ada', modelKey: 'near-a', backupModelKey: null });
    assert.equal(r.status, 200, `moving home and dropping the backup in one write is fine: ${r.text}`);
    // review of 9777331c: an MLX agent with no address runs here (the adapter's default), so no remote backup
    r = await api(base, 'POST', '/api/agents', { seatKey: 'mlx', prompt: 'You are mlx.', model: { model: 'mlx-1', protocol: 'mlx' }, backupModelKey: 'far-a', by: 'ada' });
    assert.equal(r.status, 400, r.text); assert.match(r.text, /private address/);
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
    await chooseIdentity(page, 'ada');   // #2724 — a save records a person; pick one first
    const row = (s) => `.agent-row[data-agent-seat="${s}"]`;
    await page.waitForSelector(`${row('pip')} [data-agent-backup]`, { timeout: 5000 });
    const hint = await page.$eval(`${row('pip')} [data-agent-backup-hint]`, (e) => e.textContent);
    for (const words of [/used when/i, /goes back/i, /budget/i, /company/i]) assert.match(hint, words, `the hint says it plainly: ${hint}`);
    // #2720: the place rule in plain words, and what it does NOT cover (a public-looking name pointing home counts as outside)
    for (const words of [/private address/i, /home or office network/i, /can.t be read/i, /Not covered: a public-looking name/i]) assert.match(hint, words, `#2720 rule stated: ${hint}`);
    // set
    // CI flake (85404d08): a late line above the button moved it, a position click missed, and the wait read the
    // previous save's "Saved". So the message is emptied first and the button is clicked as an element, not a position.
    const save = async (s) => { await page.$eval(`${row(s)} [data-agent-editor]`, (d) => { d.open = true; }); await page.$eval(`${row(s)} [data-agent-msg]`, (m) => { m.textContent = ''; }); await page.$eval(`${row(s)} [data-agent-save]`, (b) => b.click()); await page.waitForFunction((sel) => { const m = document.querySelector(sel); return m && /Saved|Rejected/.test(m.textContent); }, { timeout: 5000 }, `${row(s)} [data-agent-msg]`); };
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
    assert.match(refusal, /private address/, refusal);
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
    await page.goto('about:blank');   // a hash-only change would not reload the page
    await page.goto(`${base}/settings.html#agent-twin`, { waitUntil: 'networkidle0' });
    await page.waitForFunction((sel) => { const e = document.querySelector(sel); return e && !e.hidden; }, { timeout: 5000 }, `${row('twin')} [data-agent-answering]`);
    const twin = await page.$eval(`${row('twin')} [data-agent-answering]`, (e) => e.textContent);
    assert.match(twin, /can't tell/, twin); assert.doesNotMatch(twin, /its own model, /);
    // #2845: the newest call is a summary its backup wrote, for lack of room; its answers still come from its own model
    assert.equal((await create(base, 'scribe', 'far-a', { backupModelKey: 'far-b' })).status, 201);
    for (const [model, kind] of [['far-a-1', 'mention'], ['far-b-1', 'cut-entry']]) {
      assert.ok((await api(base, 'POST', '/api/model-calls', { by: 'scribe', agent: 'scribe', model, protocol: 'openai-completions', ok: true, tokensIn: 1, tokensOut: 1, latencyMs: 5, wake: { kind, messageId: null } })).status < 300);
    }
    const newest = (await api(base, 'GET', '/api/model-calls?agent=scribe&page=1&limit=10')).body.calls[0];
    assert.deepEqual([newest.model, newest.wake?.kind], ['far-b-1', 'cut-entry'], 'CONTROL: the summary is the newest call');
    const scribeSays = async () => {
      await page.goto('about:blank');
      await page.goto(`${base}/settings.html#agent-scribe`, { waitUntil: 'networkidle0' });
      await page.waitForFunction((sel) => { const e = document.querySelector(sel); return e && !e.hidden; }, { timeout: 5000 }, `${row('scribe')} [data-agent-answering]`);
      return page.$eval(`${row('scribe')} [data-agent-answering]`, (e) => e.textContent);
    };
    assert.match(await scribeSays(), /^Answering now: its own model, far-a \(last answer [^)]+\)\. Its latest conversation summary was written by its backup, far-b\.$/, 'and the page says where the summary came from');
    assert.ok((await api(base, 'POST', '/api/model-calls', { by: 'scribe', agent: 'scribe', model: 'far-a-1', protocol: 'openai-completions', ok: true, tokensIn: 1, tokensOut: 1, latencyMs: 5, wake: { kind: 'cut-entry', messageId: null } })).status < 300);
    assert.match(await scribeSays(), /^Answering now: its own model, far-a \(last answer [^)]+\)\.$/, 'a newer one by its own model: nothing to add');
    // review of 60f681d1: a backup chosen while local, its address then moved elsewhere: the row says it is not used, and why
    assert.equal((await create(base, 'homely', 'near-a', { backupModelKey: 'near-b' })).status, 201);
    assert.equal((await api(base, 'PATCH', '/api/models/near-b', { by: 'ada', baseUrl: 'https://far-b.invalid/v1' })).status, 200);
    await page.goto('about:blank');   // a hash-only change would not reload the page
    await page.goto(`${base}/settings.html#agent-homely`, { waitUntil: 'networkidle0' });
    await page.waitForFunction((sel) => { const e = document.querySelector(sel); return e && !e.hidden; }, { timeout: 5000 }, `${row('homely')} [data-agent-answering]`);
    const notUsed = await page.$eval(`${row('homely')} [data-agent-answering]`, (e) => e.textContent);
    assert.match(notUsed, /near-b is not used/, notUsed); assert.match(notUsed, /private address/, notUsed);
  });
});


// #2845 — the owner's rule: a model chosen as a backup does everything the own model does, so the care belongs where it is
// chosen. Both places say so before anything is picked, for an agent with no backup, in the same words.
test('U6 both places a backup is chosen say, before one is picked, what it does and who gets the conversation', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const base = server.baseUrl; await seedModels(base);
    assert.equal((await create(base, 'pip', 'far-a')).status, 201);
    const page = await browser.newPage();
    await page.goto(`${base}/settings.html#agent-pip`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.agent-row[data-agent-seat="pip"] [data-agent-backup]', { timeout: 5000 });
    await page.$eval('.agent-row[data-agent-seat="pip"] [data-agent-editor]', (d) => { d.open = true; });
    await page.$eval('#agent-create', (b) => { b.closest('details').open = true; });
    const read = (select) => page.$eval(select, (el) => {
      const note = el.closest('label').querySelector('[data-backup-care]');
      return { chosen: el.value, choices: el.options.length, shown: !!note && note.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && note.getBoundingClientRect().height > 0, words: note ? note.textContent.trim() : '' };
    });
    const seen = { 'an agent with no backup': await read('.agent-row[data-agent-seat="pip"] [data-agent-backup]'), 'a new agent': await read('#agent-backup') };
    for (const [where, r] of Object.entries(seen)) {
      assert.equal(r.chosen, '', `CONTROL: nothing is picked yet for ${where}`);
      assert.ok(r.choices > 1, `CONTROL: there is a model to pick for ${where}`);
      assert.ok(r.shown, `the words are on screen for ${where}`);
      for (const words of [/trust with everything this agent sees/, /does everything the agent.s own model does/, /the company that runs it gets the agent.s conversations, private chat included/, /can also write summaries of older messages while the agent.s own model is still answering/]) assert.match(r.words, words, `${where}: ${r.words}`);
    }
    assert.equal(seen['a new agent'].words, seen['an agent with no backup'].words, 'the same words in both places');
  });
});


// ── review of 60f681d1 (12-27): the fourth door ────────────────────────────────────────────────────────────────────────
// A registered model's address can be changed after it was chosen as a backup (PATCH /api/models/:key), and nothing
// looked again. The rule is now checked where the backup is USED, so it does not matter which door it came through.
test('U4 the loop never calls a backup that runs elsewhere for an agent on this machine, however it got there', async () => {
  const calls = [];
  const agent = { seatKey: 'home', name: 'home', residency: 'guest', toolGrants: [],
    model: { model: 'near-a:1b', protocol: 'ollama-native', baseUrl: 'http://localhost:11434', modelKey: 'near-a' },
    backupModel: { key: 'moved', spec: { model: 'moved-1', protocol: 'openai-completions', baseUrl: 'https://far-a.invalid/v1', modelKey: 'moved' } } };
  const errors = [];
  const r = await guestOnce({
    agent, wake: { kind: 'mention', id: 'm1', author: 'ada', body: '@home hi', createdAt: '2026-12-27T02:00:00Z' }, now: () => '2026-12-27T02:00:05Z',
    callModel: async (spec) => { calls.push(spec.model); if (spec.model === 'near-a:1b') throw new ModelRefusedError(402, 'x', JSON.stringify({ error: { message: 'credit used up' } })); return { text: 'FAR-ANSWER', stopReason: 'stop', usage: null }; },
    post: async () => ({ id: 'x' }), ledgerSink: async () => ({ id: 'r' }), ledgerFile: path.join(os.tmpdir(), `u4-2716-${process.pid}.jsonl`),
    onBackupEpisode: async () => {}, onFailureEpisode: async () => {}, onError: (m) => errors.push(m),
  });
  assert.deepEqual(calls, ['near-a:1b'], 'only the own model was called');
  assert.notEqual(r.posted, true);
  assert.ok(errors.some((m) => /is outside its own model's private address/.test(m)), `and the reason is logged: ${errors.join(' | ')}`);
});

// The real runner, end to end: the backup is chosen while it runs here, then its registered address is moved "elsewhere".
// The stand-in for elsewhere is a dotted public-looking name over https, which the rule counts as outside (#2720: every
// loopback form is private now). Test-only, in the RUNNER: a preload resolves that name to 127.0.0.1, a throwaway
// certificate for it is trusted (NODE_EXTRA_CA_CERTS), and the model address list names it. So without the checks the
// call WOULD reach the stand-in (the control in #2720's review shows it does), and nothing leaves this machine. Asserted
// first, so if the rule ever counts the name as private, this test says so.
const STAND_IN = 'far-stand-in.example';
const ELSEWHERE = (port) => `https://${STAND_IN}:${port}/v1`;
const DNS_STAND_IN = new URL('./helpers/dns-stand-in.mjs', import.meta.url).pathname;   // resolves STAND_IN to 127.0.0.1 in the runner only
test('U5 the real runner: a backup moved elsewhere after it was chosen is never called', { timeout: 90000 }, async () => {
  assert.equal(placeOf({ protocol: 'openai-completions', baseUrl: ELSEWHERE(1) }), 'outside', 'PRECONDITION: the stand-in address counts as outside');
  const hits = { own: 0, spare: 0 };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-2716-u5-'));
  const certFile = path.join(dir, 'cert.pem'), keyFile = path.join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', `/CN=${STAND_IN}`,
    '-addext', `subjectAltName=DNS:${STAND_IN},DNS:localhost`, '-keyout', keyFile, '-out', certFile], { stdio: 'ignore' });
  const tls = { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) };
  const stand = (name, answer, secure = false) => new Promise((ok) => { const srv = (secure ? (h) => https.createServer(tls, h) : http.createServer)((q, res) => { let b = ''; q.on('data', (d) => (b += d)); q.on('end', () => { hits[name] += 1; const [st, body] = answer(); res.statusCode = st; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); }); }); srv.listen(0, '127.0.0.1', () => ok({ port: srv.address().port, stop: () => new Promise((r) => srv.close(r)) })); });
  const own = await stand('own', () => [429, { error: { message: 'usage limit reached (weekly, resets in 1d 16h)' } }]);
  const spare = await stand('spare', () => [200, { choices: [{ message: { role: 'assistant', content: 'SPARE-REPLY' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5 } }], true);
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const listFile = path.join(dir, 'model-addresses.json');
  const testList = JSON.parse(fs.readFileSync(new URL('./fixtures/model-addresses-test.json', import.meta.url), 'utf8'));
  fs.writeFileSync(listFile, JSON.stringify({ addresses: [...testList.addresses, { url: `https://${STAND_IN}:${spare.port}` }] }));
  const runnerEnv = { STAND_IN_HOSTS: STAND_IN, NODE_EXTRA_CA_CERTS: certFile, SCRUM_MODEL_ADDRESSES_FILE: listFile };
  try {
    const base = srv.baseUrl;
    assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key: 'own-m', model: 'own-model', protocol: 'openai-completions', baseUrl: `http://127.0.0.1:${own.port}/v1` })).status, 201);
    assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key: 'spare-m', model: 'spare-model', protocol: 'openai-completions', baseUrl: `https://localhost:${spare.port}/v1` })).status, 201);
    assert.equal((await create(base, 'pip', 'own-m', { backupModelKey: 'spare-m', residency: 'guest' })).status, 201, 'chosen while both run here');
    const moved = await api(base, 'PATCH', '/api/models/spare-m', { by: 'ada', baseUrl: ELSEWHERE(spare.port) });
    assert.equal(moved.status, 200, moved.text);
    const wire = (await agentOf(base, 'pip')).backupModel;
    assert.equal(wire?.key, 'spare-m'); assert.equal(wire?.spec, undefined, 'the moved backup is read with no spec, so nothing can call it');
    assert.match(wire?.refused || '', /private address/, 'and the wire says why');
    const ask = (await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip ANYONE' })).body;
    const r = await new Promise((ok) => { const p = spawn(process.execPath, ['--import', DNS_STAND_IN, new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env: { ...process.env, ...runnerEnv, SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') }, stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''; p.stdout.on('data', (c) => (out += c)); p.stderr.on('data', (c) => (out += c)); p.on('close', (code) => ok({ code, out })); });
    assert.equal(r.code, 0, r.out);
    assert.ok(hits.own >= 1, `the own model was tried: ${r.out}`);
    assert.equal(hits.spare, 0, `the moved backup was never called: ${r.out}`);
    // #2720 review — and the message stays waiting: no answer posted (only the hold line), and the runner has not settled it
    const all = (await api(base, 'GET', '/api/conversations?limit=50')).body;
    const list = Array.isArray(all) ? all : (all?.conversations ?? []);
    assert.ok(ask?.id, 'the ask was posted'); const mine = list.filter((p) => p.author === 'pip').map((p) => p.body);
    assert.ok(mine.length === 1 && /^⏸/.test(mine[0]) && /Messages to me wait/.test(mine[0]), `only the hold line, which says the message waits: ${JSON.stringify(mine)}`);
    const st = JSON.parse(fs.readFileSync(path.join(dir, 'pip.state.json'), 'utf8'));
    assert.notEqual(st.lastAnsweredId, ask.id, 'the runner did not mark the message answered');
    // and the runner's hold rule agrees: with no usable backup the own model's hold is KEPT, so the next run makes no
    // call (a runner that still counted the moved backup would pass over the hold and try the own model every run)
    const ownHits = hits.own;
    await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@pip STILL' });
    const r2 = await new Promise((ok) => { const p = spawn(process.execPath, ['--import', DNS_STAND_IN, new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'], { env: { ...process.env, ...runnerEnv, SCRUM_BOARD_URL: base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') }, stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''; p.stdout.on('data', (c) => (out += c)); p.stderr.on('data', (c) => (out += c)); p.on('close', (code) => ok({ code, out })); });
    assert.equal(r2.code, 0, r2.out);
    assert.deepEqual({ own: hits.own, spare: hits.spare }, { own: ownHits, spare: 0 }, `run 2 makes no call: ${r2.out}`);
  } finally { await own.stop(); await spare.stop(); await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
