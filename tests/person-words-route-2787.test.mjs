/**
 * #2787 — WHAT A PERSON SAID, READ BACK FROM THE BOARD AFTER A CUT, AND ON THE GUEST'S PAGE. Through the real executor, the
 * real routes and the real runner.
 *
 *   G1  The cut keeps which room post woke which call. GET …/cuts?people=1 gives back the posts by PEOPLE that did, word for
 *       word, with the call and its time. Never a seat's post, a post the turn only looked up, or one it was only told about.
 *   G2  A POST TAKEN OUT is gone from it, words and all.
 *   G3  ONLY THIS SEAT'S, and only when asked for: another seat's cut gives nothing, and the plain read has no `people`.
 *       A cut says whether it kept which posts woke its turns, also when none did, so the page can tell the two apart.
 *   G4  A LONG POST comes with its first 801 characters and its whole length; a post that woke two calls comes once, with both.
 *   G5  SEAM: a person asks, the page is cut, and the next wake's page has the words as a quote.
 *
 * Without a python with pyoxigraph every row is SKIPPED, and a skip is NOT a pass.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const ROSTER_FILE = path.join(os.tmpdir(), `g2787-roster-${process.pid}.json`);
fs.writeFileSync(ROSTER_FILE, JSON.stringify({ seats: { ann: { name: 'Ann', glyph: 'n', color: '#e8b45c', kind: 'human' }, ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' } } }));
after(() => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
let n = 0;
const at = (min) => new Date(Date.now() - 3_600_000 + min * 60_000).toISOString();
const call = (seat, when, extra = {}) => ({ by: seat, agent: seat, model: 'm', protocol: 'openai-completions', at: when, ok: true, cost: 0,
  requestId: `rq-${seat}-${process.pid}-${++n}-${Math.random().toString(36).slice(2, 8)}`, ...extra });

async function world(body) {
  const dsid = `g2787-${process.pid}-${Date.now().toString(36)}`;
  const store = tmpStore('g2787-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const rest = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_ROSTER_FILE: ROSTER_FILE, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' } });
  const base = rest.baseUrl;
  const post = async (author, b) => { const r = await api(base, 'POST', '/api/conversations', { author, body: b }); assert.equal(r.status, 201, r.text); return r.body.id; };
  const record = async (c) => { const r = await api(base, 'POST', '/api/model-calls', c); assert.ok([200, 201].includes(r.status), r.text); return r.body.id; };
  const agent = async (seatKey, model = { model: 'm', protocol: 'openai-completions' }, extra = {}) => { const r = await api(base, 'POST', '/api/agents', { by: 'ada', seatKey, prompt: `You are ${seatKey}.`, name: seatKey, model, residency: 'guest', ...extra }); assert.equal(r.status, 201, r.text); };
  const cutOf = async (seat, calls) => { const r = await api(base, 'POST', `/api/seats/${seat}/cuts`, { calls }); assert.equal(r.status, 201, r.text); return r.body.iri; };
  const kept = async (seat) => (await api(base, 'GET', `/api/seats/${seat}/cuts`)).body.cuts.map((c) => c.keptWakes);
  const people = async (seat) => { const r = await api(base, 'GET', `/api/seats/${seat}/cuts?people=1`); assert.equal(r.status, 200, r.text); return r.body.people; };
  const gc = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid });
  const redact = (id) => gc.update({ kind: 'post.redact', opId: `urn:ex:op/redact/${id}`, actor: 'https://scrumboard.local/person/ada', post: { id }, authorityRef: 'test', occurredAt: new Date().toISOString() });
  try { return await body({ base, post, record, agent, cutOf, people, kept, redact, gc }); }
  finally { await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
}

test('G1 + G2 + G3 what a person said comes back word for word, and nothing that only passed through the turn', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async (w) => {
    await w.agent('pip'); await w.agent('kit');
    const words = 'Could you check the lamp?\n\n  Not before Thursday — "please" \\ 🪔';
    const asked = await w.post('ann', words); const thanks = await w.post('ann', 'thank you');
    const lookedUp = await w.post('ann', 'an old thing Ann said'); const told = await w.post('ann', 'something the page only told');
    const seats = await w.post('ada', 'a seat asks too');
    const c1 = await w.record(call('pip', at(1), { wake: { kind: 'channel', messageId: `channel:${asked}`, messageIds: [asked, seats] }, chat: { told: [{ post: told }] }, lookupResults: [{ index: 0, hopId: 'h0', text: `found ${lookedUp}` }] }));
    const c2 = await w.record(call('pip', at(2), { wake: { kind: 'mention', messageId: thanks } }));
    const k = await w.record(call('kit', at(3), { wake: { kind: 'mention', messageId: seats } }));
    assert.deepEqual(await w.people('pip'), { total: 0, posts: [] }, 'nothing before a cut: those turns are on the page');
    await w.cutOf('pip', [c1, c2]); await w.cutOf('kit', [k]);
    const p = await w.people('pip');
    assert.equal(p.total, 2, JSON.stringify(p));
    assert.deepEqual(p.posts.map((x) => x.post).sort(), [asked, thanks].sort());
    const a = p.posts.find((x) => x.post === asked);
    assert.equal(a.text, words); assert.equal(a.chars, [...words].length); assert.equal(a.by, 'ann'); assert.equal(a.name, 'Ann');
    assert.deepEqual(a.calls.map((c) => c.id), [c1]); assert.ok(Number.isFinite(Date.parse(a.calls[0].at)) && Number.isFinite(Date.parse(a.at)));
    assert.deepEqual(await w.people('kit'), { total: 0, posts: [] }, 'another seat, and a seat\'s post');
    assert.equal((await api(w.base, 'GET', '/api/seats/pip/cuts')).body.people, undefined, 'only when asked for');
    await w.agent('sol'); await w.cutOf('sol', [await w.record(call('sol', at(4)))]);
    assert.deepEqual([await w.kept('pip'), await w.kept('sol')], [[true], [true]], 'said also when no post woke a turn');
    const old = await w.gc.update({ kind: 'cut.record', opId: 'urn:ex:op/old', actor: 'https://scrumboard.local/person/ada', cut: { iri: 'https://scrumboard.local/cut/sol/old', seat: 'sol', from: at(5), to: at(6), turns: 2, at: at(7), posts: [], chats: [] } });
    assert.equal(old.outcome, 'APPLIED', JSON.stringify(old));
    assert.deepEqual((await w.kept('sol')).sort(), [false, true], 'a cut recorded without it says so');
    assert.equal((await w.redact(asked)).outcome, 'APPLIED');
    const after2 = await w.people('pip');
    assert.deepEqual(after2.posts.map((x) => x.post), [thanks]); assert.equal(after2.total, 1);
  });
});

test('G4 a long post comes with its start and its whole length, and once, with every call it woke', { skip: SKIP, timeout: 180000 }, async () => {
  await world(async (w) => {
    await w.agent('pip');
    const long = await w.post('ann', 'lantern '.repeat(300).trim());
    const c1 = await w.record(call('pip', at(1), { wake: { kind: 'mention', messageId: long } }));
    const c2 = await w.record(call('pip', at(2), { wake: { kind: 'mention', messageId: long } }));
    await w.cutOf('pip', [c1, c2]);
    const p = await w.people('pip');
    assert.equal(p.total, 1); assert.equal(p.posts.length, 1);
    assert.equal(p.posts[0].text.length, 801); assert.equal(p.posts[0].chars, 2399);
    assert.deepEqual(p.posts[0].calls.map((c) => c.id), [c1, c2], 'oldest first');
  });
});

test('G5 SEAM: a person asks, the page is cut, and the next page has the words as a quote', { skip: SKIP, timeout: 240000 }, async () => {
  const seen = []; let k = 0;
  const srv = http.createServer((req, res) => { let raw = ''; req.on('data', (c) => { raw += c; }); req.on('end', () => { seen.push(JSON.parse(raw)); k += 1; res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `REPLY-${k} ${'y'.repeat(2400)}` }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } })); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'words-2787-'));
  try {
    await world(async (w) => {
      await w.agent('pip', { model: 'fake', protocol: 'openai-completions', baseUrl: `http://127.0.0.1:${srv.address().port}` }, { residency: 'resident', contextPolicy: 'artifact-only' });
      assert.equal((await api(w.base, 'PATCH', '/api/agents/pip', { chatBudgetTokens: 4000, by: 'ada', entriesSince: '2026-01-01T00:00:00.000Z' })).status, 200);
      const run = () => new Promise((resolve) => { const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', 'pip'],
        { env: { ...process.env, SCRUM_BOARD_URL: w.base, SCRUM_GUEST_STATE_FILE: path.join(dir, 'pip.state.json') }, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = ''; p.stdout.on('data', (x) => { out += x; }); p.stderr.on('data', (x) => { out += x; }); p.on('close', (code) => resolve({ code, out })); });
      const wake = async (author, body) => { const id = await w.post(author, body); const r = await run(); assert.equal(r.code, 0, r.out.slice(-600)); return id; };
      const ask = await wake('ann', '@pip please find the brass lantern\nbefore Thursday');
      let cut = false;
      for (let i = 1; i <= 8 && !cut; i++) { await wake('ada', `@pip QUESTION-${i}`); cut = (await api(w.base, 'GET', '/api/seats/pip/cuts')).body.cuts.length > 0; }
      assert.ok(cut, 'a cut was recorded');
      await wake('ada', '@pip AFTER-THE-CUT');
      const page = seen.filter((b) => !/You are writing one short entry/.test(String(b.messages?.[0]?.content ?? ''))).at(-1).messages.map((m) => String(m.content)).join('\n');
      assert.match(page, new RegExp(`Ann at \\S+ \\(post ${ask}\\):\\n> @pip please find the brass lantern\\n> before Thursday\\n`), page.slice(0, 1800));
      assert.doesNotMatch(page, /^> .*QUESTION-/m, 'a seat\'s post is never copied');
    });
  } finally { await new Promise((r) => srv.close(r)); fs.rmSync(dir, { recursive: true, force: true }); }
});
