/**
 * #2711 — the seat report (GET /api/seats/attention) sorted or listed everything to answer one number, and took the live
 * board's graph 11 to 19 s. Its answers must be the same from the cheap reads (core/seat-report.mjs).
 *
 *   Q1  the newest room post and each person's last post are right at every window size: found in the window, found by a read
 *       of their own when older than it, and null for someone who never posted. A post on a card is not the room's newest
 *   Q2  a channel resident's counts equal classifyDeliveries over its whole list, for every state a delivery can be in; a
 *       failure of either read says "observable: false" and why, never a zero
 *   Q3  SEAM: the report lists no day of deliveries, sorts no room posts and counts no unretrieved rows; ?unretrieved=1
 *       counts them; without it the report says how to ask; a value the route does not know is refused
 *
 * Made-up seats: ada and bo post, cy never does, gizmo is the channel resident.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { newestPosts, runnerCounts } from '../core/seat-report.mjs';
import { classifyDeliveries } from '../core/delivery.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const PERSON = 'https://scrumboard.local/person/', ENTITY = 'https://scrumboard.local/entity/';
const seat = (name) => ({ name, glyph: name[0].toLowerCase(), color: '#7cc4a0' });

/** A board on a real store, behind a proxy that keeps every query it passes on. */
async function world(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q2711-')); const roster = path.join(dir, 'roster.json');
  fs.writeFileSync(roster, JSON.stringify({ seats: { ada: seat('Ada'), bo: seat('Bo'), cy: seat('Cy'), gizmo: seat('Gizmo'), board: { ...seat('Board'), kind: 'system' } } }));
  const dsid = `q2711-${process.pid}-${Date.now().toString(36)}`; const store = tmpStore('q2711-store-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  const queries = [];
  const front = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const b = Buffer.concat(chunks); if (req.url.startsWith('/query')) queries.push(b.toString());
      const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'connection', 'content-length'].includes(k)));
      try {
        const f = await fetch(`${exec.baseUrl}${req.url}`, { method: req.method, headers, body: req.method === 'GET' ? undefined : b }); const t = await f.text();
        res.writeHead(f.status, { 'content-type': f.headers.get('content-type') || 'application/json' }); res.end(t);
      } catch { req.socket.destroy(); }
    });
  });
  await new Promise((r) => front.listen(0, '127.0.0.1', r));
  let rest = null;
  try {
    rest = await startRestServer({ board: makeBoardFixture({ cards: [], conversations: [] }), env: { SCRUM_ROSTER_FILE: roster, SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: `http://127.0.0.1:${front.address().port}`,
      SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_ATTENTION_MIN_MS: '0', SCRUM_SEAT_INBOX: '0' } });
    const api = async (method, route, payload) => {
      const r = await fetch(`${rest.baseUrl}${route}`, { method, headers: { 'content-type': 'application/json' }, ...(payload ? { body: JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(60000) });
      const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ } return { status: r.status, json, text };
    };
    const made = async (route, payload) => { const r = await api('POST', route, payload); assert.ok([200, 201].includes(r.status), `${route}: ${r.status} ${r.text.slice(0, 200)}`); return r.json; };
    const gc = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: dsid });
    const sel = async (q) => { const r = await gc.query(q); if (!r.ok) throw new Error(r.reason); return r.rows; };
    return await body({ api, made, sel, queries });
  } finally {
    if (rest) await rest.stop(); front.closeAllConnections?.(); await new Promise((r) => front.close(() => r()));
    await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true });
  }
}
const idOf = (row) => (row ? row.p.value.slice(ENTITY.length) : null);

test('Q1 the newest room post and each last post are right at every window size', { skip: SKIP, timeout: 240000 }, async () => {
  await world(async ({ made, sel }) => {
    const people = ['ada', 'bo', 'cy'].map((k) => PERSON + k);
    assert.deepEqual(await newestPosts({ sel, people }), { room: null, lastOf: [null, null, null] }, 'a board with no posts');
    const card = await made('/api/cards', { title: 'a card', createdBy: 'ada' });
    const say = async (author, attachedTo) => (await made('/api/conversations', { author, body: `${author} says something`, ...(attachedTo ? { attachedTo } : {}) })).id;
    const bo = await say('bo');                        // bo's last post is the oldest here
    await say('ada'); const room = await say('ada');   // the newest in the room
    await say('ada', card.id); const ada = await say('ada', card.id);   // ada's last is on a card, and newer than the room's
    for (const window of [1, 2, 3, 4, 5, 400]) {
      const r = await newestPosts({ sel, people, window });
      assert.deepEqual([idOf(r.room), ...r.lastOf.map(idOf)], [room, ada, bo, null], `window ${window}`);
      assert.ok(Number(r.room.ps.value) > 0 && r.room.at.value, 'the number and the time come with it');
    }
  });
});

test('Q2 a resident\'s counts equal the whole list\'s, for every state; a read that fails is not a zero', { skip: SKIP, timeout: 300000 }, async () => {
  await world(async ({ api, made, sel, queries }) => {
    await made('/api/agents', { seatKey: 'gizmo', prompt: 'You are gizmo.', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest', deliveryMode: 'channel', by: 'ada' });
    let n = 0;
    const walk = async (...states) => {
      const post = await made('/api/conversations', { author: 'ada', body: `message ${++n} for the resident` });
      const d = await made('/api/deliveries', { to: 'gizmo', conversation: post.id, source: 'fanout', by: 'board' });
      for (const [state, extra] of states) await made(`/api/deliveries/${encodeURIComponent(d.id)}/events`, { by: 'gizmo', source: 'guest-runner', state, requestId: `q2-${process.pid}-${n}-${state}-${Math.random().toString(36).slice(2, 8)}`, ...extra });
    };
    const claim = ['runner-claimed', {}], start = ['turn-started', {}], fail = ['failed', { note: 'model timeout' }];
    await walk(); await walk();                                               // offered: open, two of them
    await walk(claim); await walk(claim, start); await walk(claim, start);    // in a turn, three
    await walk(claim, start, ['published', {}]);                              // done
    await walk(claim, start, fail);                                           // failed with tries left: open again
    await walk(claim, fail, claim, fail, claim, fail);                        // out of tries: neither
    const whole = classifyDeliveries((await api('GET', '/api/deliveries?to=gizmo&all=1')).json.deliveries);
    assert.deepEqual(whole, { open: 3, inTurn: 3, stuck: 0 }, 'CONTROL: the list, counted by the board\'s own rule');
    queries.length = 0;
    const r = await api('GET', '/api/seats/attention');
    assert.equal(r.status, 200, r.text);
    const { means, ...counts } = r.json.seats.gizmo.runner;
    assert.deepEqual(counts, whole);
    assert.match(means, /open, in-turn and stuck/);
    // stuck: the same rows, read as if two hours had passed
    const listInTurn = async () => ({ status: 200, wire: (await api('GET', '/api/deliveries?to=gizmo&inTurn=1')).json });
    assert.deepEqual(await runnerCounts({ sel, seat: 'gizmo', listInTurn, now: Date.now() + 2 * 3600_000 }), { open: 3, inTurn: 0, stuck: 3 });
    const noCount = await runnerCounts({ sel: async () => { throw new Error('the store is away'); }, seat: 'gizmo', listInTurn });
    assert.equal(noCount.observable, false); assert.match(noCount.why, /the store is away/); assert.equal('open' in noCount, false);
    const noList = await runnerCounts({ sel, seat: 'gizmo', listInTurn: async () => ({ status: 503, wire: { error: 'no answer in time' } }) });
    assert.equal(noList.observable, false); assert.match(noList.why, /no answer in time/);

    // Q3 — what that report asked the store
    const sent = queries.join('\n');
    assert.match(sent, /openFor/, 'CONTROL: the proxy saw the report\'s queries');
    assert.doesNotMatch(sent, /"published", "declined"/, 'no day of deliveries was listed');
    assert.doesNotMatch(sent, /schema\.org\/Comment> \. [\s\S]{0,200}ORDER BY DESC\(\?ps\)/, 'the room\'s posts were not sorted');
    assert.doesNotMatch(sent, /MIN\(\?oa\)/, 'the unretrieved rows were not counted');
    assert.equal(r.json.seats.gizmo.unretrieved, undefined);
    assert.match(r.json.unretrieved, /\?unretrieved=1/, 'and the report says how to ask for them');
    queries.length = 0;
    const u = await api('GET', '/api/seats/attention?unretrieved=1');
    assert.equal(u.json.seats.gizmo.unretrieved.count, 8, 'every row: none was fetched with the seat\'s key');
    assert.match(queries.join('\n'), /MIN\(\?oa\)/);
    for (const qs of ['unretrieved=yes', 'unretrieved=', 'only=waiting&unretrieved=1']) assert.equal((await api('GET', `/api/seats/attention?${qs}`)).status, 400, qs);
  });
});
