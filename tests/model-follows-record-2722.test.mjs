/**
 * #2722 — an agent that uses a registered model follows that model's record, as its backup already does (#2695).
 *
 * Until now the agent's own model was COPIED onto the agent when it was chosen. Moving the model to a new address with
 * PATCH /api/models/:key changed the record and not the copies, so the settings page showed the new model's name while
 * the agent kept calling the old address. Saving the row again did not help (the page sends modelKey only on a change).
 *
 * The rule: the agent's model is the registered record, read on every read of the agent. The agent's own sampling
 * settings stay its own. An agent with a model typed in directly is not affected.
 *
 *   M1  (done-when 1) PATCH the model's address, name, protocol and key reference, and nobody touches the agent: the
 *       agent's model is the new one; its own sampling is kept. An inline agent is unchanged. The test first shows the
 *       stored copy and the record differ.
 *   M2  (done-when 1) SEAM — the real runner: the next turn calls the NEW address, and the old one gets nothing.
 *   M3  (done-when 2) a move that puts the agent and its backup in a pair the place rule (#2720) refuses: the backup is
 *       not used, and says why.
 *   M4  (done-when 3) a registered model that is gone, or can't be read: the agent's row says so, and which address it
 *       is still calling.
 *   M5  (done-when 3) the settings page shows that line in the agent's row.
 *   M6  (review of 7202c28d) the room's address warning (#2530) on an agent's model switch compares the addresses it
 *       really calls: a switch from a moved record back to the copy's old address is said, and one that changes
 *       nothing real is not.
 *   M7  (review of 7202c28d) moving a model names the agents that follow it, not a retired one; nothing when none does.
 *   Made-up agents and models throughout (done-when 4).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { startRestServer, makeBoardFixture, withBrowserServer } from './helpers/harness.mjs';

async function api(base, method, p, body) {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, body: json, text };
}
const agentOf = async (base, seat) => (await api(base, 'GET', '/api/agents')).body.find((a) => a.seatKey === seat);
const storedCopy = (srv, seat) => {
  const g = JSON.parse(fs.readFileSync(srv.boardFile, 'utf8'))['@graph'] ?? [];
  return g.find((n) => n['@type'] === 'scrum:Agent' && n['scrum:seatKey'] === seat)?.['scrum:modelSpec'];
};

test('#2722 M1 moving a registered model reaches the agent that uses it; its own sampling stays; an inline agent is untouched', async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    assert.equal((await api(srv.baseUrl, 'POST', '/api/models', { key: 'far-a', model: 'far-a-1', protocol: 'openai-completions', baseUrl: 'https://far-a.invalid/v1', apiKeyRef: 'FAR_A_KEY', by: 'ada' })).status, 201);
    const made = await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', modelKey: 'far-a', by: 'ada' }); assert.equal(made.status, 201, made.text);
    const sampled = await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { by: 'ada', sampling: { temperature: 0.3 } }); assert.equal(sampled.status, 200, sampled.text);
    const inline = { model: 'own-1', protocol: 'openai-completions', baseUrl: 'https://own.invalid/v1' };
    const inl = await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'bo', prompt: 'You are bo.', model: inline, by: 'ada' }); assert.equal(inl.status, 201, inl.text);

    const moved = await api(srv.baseUrl, 'PATCH', '/api/models/far-a', { by: 'ada', baseUrl: 'https://far-a-new.invalid/v2', model: 'far-a-2', protocol: 'ollama-native', apiKeyRef: 'FAR_A_KEY_NEW' });
    assert.equal(moved.status, 200, moved.text);
    // the test first shows the two differ: the copy on the agent still holds the old address
    assert.equal(storedCopy(srv, 'pip').baseUrl, 'https://far-a.invalid/v1', 'the stored copy is the old address');
    assert.notEqual(storedCopy(srv, 'pip').baseUrl, moved.body.baseUrl, 'and the record is a different one');

    const a = await agentOf(srv.baseUrl, 'pip');
    assert.equal(a.model.baseUrl, 'https://far-a-new.invalid/v2', 'the address it will call is the record\'s');
    assert.equal(a.model.model, 'far-a-2', 'the model name');
    assert.equal(a.model.protocol, 'ollama-native', 'the protocol');
    assert.equal(a.model.apiKeyRef, 'FAR_A_KEY_NEW', 'the key reference');
    assert.deepEqual(a.model.sampling, { temperature: 0.3 }, 'its own sampling is its own');
    assert.equal(a.modelRecord?.state, 'follows');
    const b = await agentOf(srv.baseUrl, 'bo');
    assert.deepEqual({ baseUrl: b.model.baseUrl, model: b.model.model }, { baseUrl: inline.baseUrl, model: inline.model }, 'an inline agent is untouched');
    assert.equal(b.modelRecord ?? null, null);
  } finally { await srv.stop(); }
});

test('#2722 M3 a move that makes the agent and its backup a refused pair: the backup is not used, and says why', async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    for (const m of [{ key: 'far-a', model: 'far-a-1', baseUrl: 'https://far-a.invalid/v1' }, { key: 'far-b', model: 'far-b-1', baseUrl: 'https://far-b.invalid/v1' }]) {
      assert.equal((await api(srv.baseUrl, 'POST', '/api/models', { ...m, protocol: 'openai-completions', by: 'ada' })).status, 201);
    }
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', modelKey: 'far-a', backupModelKey: 'far-b', by: 'ada' })).status, 201);
    assert.ok((await agentOf(srv.baseUrl, 'pip')).backupModel.spec, 'CONTROL: two remote models are an allowed pair');
    // the agent's own model moves onto this machine: a remote backup would take its conversations elsewhere
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/models/far-a', { by: 'ada', baseUrl: 'http://127.0.0.1:8080/v1' })).status, 200);
    const a = await agentOf(srv.baseUrl, 'pip');
    assert.equal(a.model.baseUrl, 'http://127.0.0.1:8080/v1');
    assert.equal(a.backupModel.spec, undefined, 'the backup is not used');
    assert.match(a.backupModel.refused ?? '', /\S/, 'and the reason is on the wire, where the row reads it');
  } finally { await srv.stop(); }
});

// ── M4/M5: a record that is gone, or can't be read ──────────────────────────
const at = '2026-12-27T00:00:00.000Z';
const OLD = { model: 'far-a-1', protocol: 'openai-completions', baseUrl: 'https://far-a-old.invalid/v1' };
const agentNode = (seat, usesModel) => ({
  '@id': `https://scrumboard.local/agent/${seat}`, '@type': 'scrum:Agent', 'scrum:seatKey': seat, name: seat,
  'scrum:model': OLD.model, 'scrum:modelSpec': { ...OLD }, 'scrum:usesModel': usesModel, 'scrum:importedAt': at,
});
const badModel = {
  '@id': 'https://scrumboard.local/model/broken', '@type': 'scrum:Model', 'scrum:modelKey': 'broken', name: 'broken',
  'scrum:model': 'far-a-2', 'scrum:protocol': 'openai-completions', 'scrum:baseUrl': 'https://far-a-new.invalid/v1', 'scrum:capability': [],
  'scrum:headers': { Authorization: 'Bearer not-a-real-value' }, 'scrum:importedAt': at,
};
const fixture = () => makeBoardFixture({ cards: [], nextShortId: 1, models: [badModel],
  agents: [agentNode('gone-seat', 'https://scrumboard.local/model/taken-out'), agentNode('broken-seat', badModel['@id'])] });

test('#2722 M4 a registered model that is gone or can\'t be read: the agent\'s record says so, and which address it still calls', async () => {
  const srv = await startRestServer({ board: fixture() });
  try {
    const gone = await agentOf(srv.baseUrl, 'gone-seat');
    assert.equal(gone.modelRecord?.state, 'gone');
    assert.match(gone.modelRecord.why, /far-a-old\.invalid/, 'it names the address still being called');
    const broken = await agentOf(srv.baseUrl, 'broken-seat');
    assert.equal(broken.modelRecord?.state, 'unreadable');
    assert.equal(broken.modelRecord.key, 'broken');
    assert.match(broken.modelRecord.why, /far-a-old\.invalid/);
    assert.doesNotMatch(JSON.stringify(broken), /not-a-real-value/, 'the stored header value is never echoed');
  } finally { await srv.stop(); }
});

test('#2722 M5 the settings page shows it in the agent\'s row', { timeout: 60000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const page = await browser.newPage();
    await page.goto(`${server.baseUrl}/settings.html`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-agent-seat="gone-seat"]');
    const text = async (seat) => page.$eval(`[data-agent-seat="${seat}"] [data-agent-model-record]`, (el) => (el.hidden ? '' : el.textContent));
    assert.match(await text('gone-seat'), /far-a-old\.invalid/);
    assert.match(await text('broken-seat'), /broken/);
  }, { server: { board: fixture() } });
});

// ── M2, the real runner ─────────────────────────────────────────────────────
function vendor(reply) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push(raw);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ model: 'fake', message: { role: 'assistant', content: `REPLY: ${reply}` }, done: true, done_reason: 'stop', prompt_eval_count: 40, eval_count: 9 }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ calls, baseUrl: `http://127.0.0.1:${srv.address().port}`, stop: () => new Promise((r) => srv.close(r)) })));
}
function runOnce(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'gizmo'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; }); p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('#2722 M2 SEAM — the real runner calls the model\'s NEW address on its next turn, and the old one gets nothing', { timeout: 90000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const oldV = await vendor('from the old address'); const newV = await vendor('from the new address');
  const sdir = fs.mkdtempSync(path.join(os.tmpdir(), 'mf2722-'));
  const env = { SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(sdir, 'gizmo.state.json') };
  try {
    assert.equal((await api(srv.baseUrl, 'POST', '/api/models', { key: 'near-x', model: 'fake', protocol: 'ollama-native', baseUrl: oldV.baseUrl, by: 'ada' })).status, 201);
    assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: 'gizmo', prompt: 'Be brief.', modelKey: 'near-x', residency: 'resident', contextPolicy: 'artifact-only', by: 'ada', deliveryMode: 'channel', everyMinutes: 1,
    })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/models/near-x', { by: 'ada', baseUrl: newV.baseUrl })).status, 200);
    assert.notEqual(storedCopy(srv, 'gizmo').baseUrl, newV.baseUrl, 'the copy still holds the old address');
    const m = (await api(srv.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: 'gizmo, a question' })).body;
    assert.equal((await api(srv.baseUrl, 'POST', '/api/deliveries', { to: 'gizmo', conversation: m.id, source: 'fanout', by: 'board' })).status, 201);
    const r = await runOnce(env);
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(oldV.calls.length, 0, `nothing goes to the old address — ${r.out}${r.err}`);
    assert.ok(newV.calls.length >= 1, 'the new address is called');
    const posts = (await api(srv.baseUrl, 'GET', '/api/conversations?limit=500')).body;
    assert.ok((Array.isArray(posts) ? posts : posts.conversations).some((p) => p.author === 'gizmo' && p.body === 'from the new address'));
  } finally { await oldV.stop(); await newV.stop(); await srv.stop(); fs.rmSync(sdir, { recursive: true, force: true }); }
});

// ── M6/M7: what the room is told ────────────────────────────────────────────
async function said(srv, n) {
  const read = async () => ((await api(srv.baseUrl, 'GET', '/api/conversations?limit=500')).body || []).filter((p) => p.author === 'board' && /#2530/.test(p.body || ''));
  const end = Date.now() + 3000; while (Date.now() < end && (await read()).length < n) await new Promise((r) => setTimeout(r, 30));
  await new Promise((r) => setTimeout(r, 150));
  return read();
}

test('#2722 M6 the address warning on an agent\'s model switch compares the addresses it really calls', async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    for (const m of [{ key: 'm-a', model: 'a-1', baseUrl: 'https://x.invalid/v1' }, { key: 'm-b', model: 'b-1', baseUrl: 'https://x.invalid/v1' }, { key: 'm-c', model: 'c-1', baseUrl: 'https://y.invalid/v1' }]) {
      assert.equal((await api(srv.baseUrl, 'POST', '/api/models', { ...m, protocol: 'openai-completions', by: 'ada' })).status, 201);
    }
    for (const seat of ['pip', 'bo']) assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: seat, prompt: `You are ${seat}.`, modelKey: 'm-a', by: 'ada' })).status, 201);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/models/m-a', { by: 'ada', baseUrl: 'https://y.invalid/v1' })).status, 200);   // both now call y; their copies say x
    const base = (await said(srv, 1)).length;
    // missed case: pip really goes from y to x, while its copies read x to x
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/pip', { by: 'ada', modelKey: 'm-b' })).status, 200);
    const afterB = await said(srv, base + 1);
    const line = afterB.find((p) => /pip's model/.test(p.body));
    assert.ok(line, `a real move from y to x is said: ${JSON.stringify(afterB.map((p) => p.body))}`);
    assert.match(line.body, /from `https:\/\/y\.invalid\/v1` to `https:\/\/x\.invalid\/v1`/);
    // false warning: bo really calls y, and m-c is at y, so nothing real changes, while its copies read x to y
    const n2 = afterB.length;
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/agents/bo', { by: 'ada', modelKey: 'm-c' })).status, 200);
    const n3 = await said(srv, n2 + 1);
    assert.equal(n3.length, n2, `a switch between two models at the same real address says nothing: ${JSON.stringify(n3.slice(n2).map((p) => p.body))}`);
  } finally { await srv.stop(); }
});

test('#2722 M7 moving a model names the agents that follow it; nothing when none does', async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    for (const m of [{ key: 'used', model: 'u-1', baseUrl: 'https://u.invalid/v1' }, { key: 'unused', model: 'n-1', baseUrl: 'https://n.invalid/v1' }]) {
      assert.equal((await api(srv.baseUrl, 'POST', '/api/models', { ...m, protocol: 'openai-completions', by: 'ada' })).status, 201);
    }
    for (const seat of ['pip', 'bo', 'old']) assert.equal((await api(srv.baseUrl, 'POST', '/api/agents', { seatKey: seat, prompt: `You are ${seat}.`, modelKey: 'used', by: 'ada' })).status, 201);
    const retire = await api(srv.baseUrl, 'PATCH', '/api/agents/old', { by: 'ada', state: 'retired' }); assert.equal(retire.status, 200, retire.text);   // review of 59cc4b76
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/models/used', { by: 'ada', baseUrl: 'https://u2.invalid/v1' })).status, 200);
    assert.equal((await api(srv.baseUrl, 'PATCH', '/api/models/unused', { by: 'ada', baseUrl: 'https://n2.invalid/v1' })).status, 200);
    const posts = await said(srv, 2);
    const used = posts.find((p) => /model "used"/.test(p.body)); const unused = posts.find((p) => /model "unused"/.test(p.body));
    assert.ok(used && unused, JSON.stringify(posts.map((p) => p.body)));
    assert.match(used.body, /Used by (pip and bo|bo and pip): their next call goes there/);
    assert.doesNotMatch(used.body, /\bold\b/, 'a retired agent makes no calls, so it is not named');
    assert.doesNotMatch(unused.body, /Used by/, 'nothing when no agent uses it');
  } finally { await srv.stop(); }
});
