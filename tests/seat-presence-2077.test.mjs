/**
 * #2077 — each seat's record says how it reaches the board, and /channel/status stops leaving a seat with no stream as a
 * silent gap.
 *
 * THE CONTRACT (PO, card #2077, 12:44Z–12:46Z, with the room's corrections):
 *   (a) a roster seat may carry `reachesBy` (free text: the harness), `opensWhen` (`human`: someone has to open it;
 *       `always`: its transport promises a persistent stream; `asked`: pull-only, it holds no stream and reads when asked),
 *       and `dependsOn` (credential LABELS, never an account, email or token). Each is optional: a seat that has not
 *       confirmed a value leaves it unset, and nothing is inferred.
 *   (b) a configured seat with no stream gets a `presence` row, never a missing key. It reads `unknown` (with its transport
 *       named) unless something says otherwise: `expected-absent` only on the seat's own declaration (`resting`),
 *       `missing` only on a declared always-on transport, `reads-when-asked` for a pull-only seat.
 *   (c) no row ever reads as normal, and an `unknown` row says that deafness is not detectable from here.
 *   The credential question is one graph query: the seats whose `scrum:dependsOnCredential` is X.
 *
 * ROWS:
 *   V1  validation carries the three fields, trims them, and refuses a bad opensWhen and a dependsOn that is not a label
 *       (an email-shaped value included); an unset field stays absent
 *   V2  rosterEntities ⇄ seatsFrom round-trips the fields
 *   P1  seatPresence: one row per configured, non-system seat without a stream, each state on its own evidence; no row is
 *       ever "normal"; a seat with a stream has no presence row
 *   P2  seatPresence with the declarations unreadable: nobody is expected-absent, and the result says the declarations
 *       were not read
 *   G1  (executor) POST /api/roster with the fields: GET carries them, /api/people/:key carries them, and one SPARQL answers
 *       "which seats depend on credential X" with exactly those seats (the falsifier seats, one with another label and one
 *       with none, are absent)
 *   M1  (executor + MCP) /channel/status carries presence{} for the configured seats with no stream, a declared-resting seat
 *       reads expected-absent, and a seat holding a stream has no presence row
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateRoster } from '../core/roster-config.mjs';
import { rosterEntities, seatsFrom } from '../core/roster-graph.mjs';
import { seatPresence, PRESENCE_STATES } from '../core/seat-presence.mjs';
import { makeBoardFixture, startRestServer, startMcpServer, mcpSession, openChannelStream } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const T = { skip: SKIP, timeout: 300000 };
const DSID = 'presence-2077';
const RS = 'https://scrumboard.local/ns#';

const C = '#123456';
const SEATS = {
  ada: { name: 'Ada', color: C, reachesBy: '  a desktop app  ', opensWhen: 'human', dependsOn: ['vendor-signin'] },
  bo: { name: 'Bo', color: C, reachesBy: 'a service', opensWhen: 'always', dependsOn: ['vendor-signin', 'other-key'] },
  cy: { name: 'Cy', color: C, reachesBy: 'a desktop app', opensWhen: 'asked' },
  olwen: { name: 'Olwen', color: C, reachesBy: 'a gateway' },   // confirmed transport only: opensWhen and dependsOn unset
  ursa: { name: 'Ursa', color: C, reachesBy: 'a terminal', opensWhen: 'human', dependsOn: ['other-key'] },
  pirro: { name: 'Pirro', color: C, reachesBy: 'a terminal', opensWhen: 'human' },
  board: { name: 'Board', color: C, kind: 'system' },
};

test('#2077 V1 — validation carries reachesBy / opensWhen / dependsOn, trimmed; an unset field stays absent; bad values are refused', () => {
  const clean = validateRoster({ seats: SEATS });
  assert.equal(clean.ada.reachesBy, 'a desktop app', 'reachesBy is trimmed');
  assert.equal(clean.ada.opensWhen, 'human');
  assert.deepEqual(clean.bo.dependsOn, ['vendor-signin', 'other-key'], 'dependsOn keeps its labels in order');
  assert.equal(clean.cy.opensWhen, 'asked');
  assert.deepEqual(Object.keys(clean.olwen).sort(), ['color', 'name', 'reachesBy'], 'an unconfirmed field is not invented');
  assert.equal(clean.board.reachesBy, undefined);

  const bad = (seat, re) => assert.throws(() => validateRoster({ seats: { ada: { name: 'Ada', color: C, ...seat } } }), re);
  bad({ opensWhen: 'sometimes' }, /opensWhen/);
  bad({ dependsOn: 'vendor-signin' }, /dependsOn/);
  bad({ dependsOn: ['someone@example.com'] }, /dependsOn/);
  bad({ dependsOn: ['Has Spaces'] }, /dependsOn/);
  bad({ reachesBy: 'x'.repeat(121) }, /reachesBy/);
  bad({ reachesBy: 'desktop app for someone@example.com' }, /reachesBy/);   // an account cannot ride in the harness name
  // CONTROL: the same shapes, valid, pass
  assert.doesNotThrow(() => validateRoster({ seats: { ada: { name: 'Ada', color: C, opensWhen: 'always', dependsOn: ['a.b_c-1'], reachesBy: 'x'.repeat(120) } } }));
});

test('#2077 V2 — the graph entities carry the fields and read back as the same seats', () => {
  const clean = validateRoster({ seats: SEATS });
  const ents = rosterEntities(clean, {});
  const ada = ents.find((e) => e['scrum:seatKey'] === 'ada');
  assert.equal(ada['scrum:reachesBy'], 'a desktop app');
  assert.equal(ada['scrum:opensWhen'], 'human');
  assert.deepEqual(ada['scrum:dependsOnCredential'], ['vendor-signin']);
  assert.equal(ents.find((e) => e['scrum:seatKey'] === 'olwen')['scrum:opensWhen'], undefined, 'unset stays unset in the graph');
  assert.deepEqual(seatsFrom(ents), clean, 'round trip');
});

test('#2077 P1 — seatPresence: a row per configured seat without a stream, each state on its own evidence, never "normal"', () => {
  const roster = validateRoster({ seats: SEATS });
  const decls = [
    { seat: 'ursa', mode: 'resting', expiresAt: '2026-12-01T00:00:00Z', expired: false },
    { seat: 'ada', mode: 'available', expired: false },
    { seat: 'olwen', mode: 'resting', expired: true },   // an expired declaration says nothing now
  ];
  const { presence, declarationsRead } = seatPresence({ roster, streamed: new Set(['pirro']), decls });
  assert.equal(declarationsRead, true);
  assert.deepEqual(Object.keys(presence).sort(), ['ada', 'bo', 'cy', 'olwen', 'ursa'], 'no row for the seat with a stream, none for a system seat');
  assert.equal(presence.ada.state, 'unknown', 'declared available but no stream: unknown, not normal');
  assert.equal(presence.ada.reachesBy, 'a desktop app', 'the transport is named on the row');
  assert.equal(presence.ada.deafnessDetectable, false, 'an unknown row says it cannot detect deafness');
  assert.equal(presence.bo.state, 'missing', 'a declared always-on seat with no stream is missing');
  assert.match(presence.bo.basis, /always/);
  assert.equal(presence.cy.state, 'reads-when-asked', 'a pull-only seat has no presence to show');
  assert.equal(presence.olwen.state, 'unknown', 'no opensWhen and an EXPIRED declaration: unknown, nothing inferred');
  assert.equal(presence.olwen.opensWhen, null);
  assert.equal(presence.ursa.state, 'expected-absent', 'the seat declared itself resting');
  assert.match(presence.ursa.basis, /resting/);
  for (const [k, r] of Object.entries(presence)) assert.ok(PRESENCE_STATES.includes(r.state) && r.state !== 'normal', `${k}: ${r.state}`);
  assert.ok(!PRESENCE_STATES.includes('normal'), 'there is no normal state for a seat with no stream');
  // CONTROL: the always-on seat with a stream has no row, and when bo declares resting it is expected-absent, not missing
  const r2 = seatPresence({ roster, streamed: new Set(['bo']), decls: [{ seat: 'cy', mode: 'resting', expired: false }] });
  assert.equal(r2.presence.bo, undefined);
  assert.equal(r2.presence.cy.state, 'reads-when-asked', 'pull-only wins over a declaration: it still reads when asked');
  const r3 = seatPresence({ roster, streamed: new Set(), decls: [{ seat: 'bo', mode: 'resting', expired: false }] });
  assert.equal(r3.presence.bo.state, 'expected-absent', 'a declaration beats always-on');
});

test('#2077 P2 — declarations unreadable: nobody is expected-absent, and the result says the declarations were not read', () => {
  const roster = validateRoster({ seats: SEATS });
  const { presence, declarationsRead } = seatPresence({ roster, streamed: new Set(), decls: null });
  assert.equal(declarationsRead, false);
  assert.equal(presence.ursa.state, 'unknown', 'without the declaration, ursa is unknown, not expected-absent');
  assert.equal(presence.bo.state, 'missing', 'always-on rests on the roster, not the declarations');
});

async function world(body) {
  const store = tmpStore('presence-2077-');
  const exec = await startExecutor({ store, datasetId: DSID, create: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'presence-2077-'));
  const file = path.join(dir, 'roster.json');
  const env = { SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_ROSTER_FILE: file };
  const gc = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: DSID, timeoutMs: 30000, label: 'presence-2077' });
  const q = async (s) => { const r = await gc.query(s); assert.ok(r.ok, r.reason); return r.rows; };
  let rest = null;   // started inside the try, so a REST that fails to start still has its executor killed
  const call = async (method, route, payload) => {
    const x = await fetch(`${rest.baseUrl}${route}`, { method, ...(payload ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(30000) });
    const t = await x.text(); let j = null; try { j = JSON.parse(t); } catch { /* not json */ } return { status: x.status, text: t, json: j };
  };
  try {
    rest = await startRestServer({ board: makeBoardFixture({ cards: [], conversations: [] }), env });
    await body({ q, call, rest, dir });
  } finally { if (rest) await rest.stop().catch(() => {}); await killExecutor(exec); fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(store, { recursive: true, force: true }); }
}

test('#2077 G1 — the fields reach the roster, the person record and the graph; one query answers "which seats depend on credential X"', T, async () => {
  await world(async ({ q, call }) => {
    const p = await call('POST', '/api/roster', { seats: SEATS });
    assert.equal(p.status, 200, `POST (${p.status} ${p.text.slice(0, 200)})`);
    const g = await call('GET', '/api/roster');
    assert.equal(g.json.seats.ada.reachesBy, 'a desktop app');
    assert.equal(g.json.seats.cy.opensWhen, 'asked');
    assert.deepEqual(g.json.seats.bo.dependsOn, ['vendor-signin', 'other-key']);
    // a person record exists for a seat that has done something on the board (#619's closed source list), so each speaks once
    for (const a of ['ada', 'olwen']) assert.equal((await call('POST', '/api/conversations', { author: a, body: `hello from ${a}` })).status, 201, `${a} posts`);
    const person = await call('GET', '/api/people/ada');
    assert.equal(person.status, 200, `person (${person.status})`);
    assert.equal(person.json.reachesBy, 'a desktop app', 'the person record says how the seat reaches the board');
    assert.equal(person.json.opensWhen, 'human');
    assert.deepEqual(person.json.dependsOn, ['vendor-signin']);
    const unset = await call('GET', '/api/people/olwen');
    assert.equal(unset.json.opensWhen, null, 'an unset field reads null on the person record, never a guess');

    const who = async (label) => (await q(`SELECT ?k WHERE { ?s a <${RS}RosterSeat> ; <${RS}seatKey> ?k ; <${RS}dependsOnCredential> "${label}" }`)).map((r) => r.k.value).sort();
    assert.deepEqual(await who('vendor-signin'), ['ada', 'bo'], 'exactly the seats that depend on it');
    assert.deepEqual(await who('other-key'), ['bo', 'ursa'], 'CONTROL: another label selects another set');
    assert.deepEqual(await who('nobody-uses-this'), [], 'CONTROL: an unknown label selects nothing');
    const how = await q(`SELECT ?r ?o WHERE { ?s a <${RS}RosterSeat> ; <${RS}seatKey> "ada" ; <${RS}reachesBy> ?r ; <${RS}opensWhen> ?o }`);
    assert.deepEqual(how.map((r) => [r.r.value, r.o.value]), [['a desktop app', 'human']]);
  });
});

test('#2077 M1 — /channel/status carries presence{}: a declared-resting seat is expected-absent, a streaming seat has no row', T, async () => {
  await world(async ({ call, rest, dir }) => {
    assert.equal((await call('POST', '/api/roster', { seats: SEATS })).status, 200);
    const decl = await call('PUT', '/api/seats/ursa/state', { mode: 'resting', acceptsRoutineWork: false, note: 'away', expiresAt: new Date(Date.now() + 24 * 3600e3).toISOString(), by: 'ursa' });
    assert.ok(decl.status === 200 || decl.status === 201, `declare (${decl.status} ${decl.text.slice(0, 200)})`);
    const tokens = path.join(dir, 'seat-tokens.json');
    fs.writeFileSync(tokens, JSON.stringify({ tokens: { 'tok-pirro': { seat: 'pirro', heartbeat_s: 60 } } }));
    const mcp = await startMcpServer({ restApiBase: rest.baseUrl, env: { SCRUM_SEAT_TOKENS: tokens, MCP_ROSTER_REFRESH_MS: '200' } });
    try {
      const s1 = await mcpSession(mcp.mcpUrl, { headers: { Authorization: 'Bearer tok-pirro' } });
      const st = await openChannelStream(mcp.mcpUrl, s1.sessionId);
      let s = null;
      const deadline = Date.now() + 15000;
      do {
        s = await (await fetch(`${new URL(mcp.mcpUrl).origin}/channel/status`)).json();
        if (s.presence?.ada) break;
        await new Promise((r) => setTimeout(r, 250));
      } while (Date.now() < deadline);
      assert.ok(s.presence, 'presence{} is on the payload');
      assert.equal(s.presence.pirro, undefined, 'pirro holds a stream: no presence row');
      assert.equal(s.seats.pirro.streams, 1, 'CONTROL: pirro really is streaming');
      assert.equal(s.presence.ursa.state, 'expected-absent', 'ursa declared resting');
      assert.equal(s.presence.ada.state, 'unknown');
      assert.equal(s.presence.bo.state, 'missing');
      assert.equal(s.presence.cy.state, 'reads-when-asked');
      assert.equal(s.presence.board, undefined, 'a system seat has no presence');
      assert.equal(s.presenceDeclarationsRead, true);
      st.close();
    } finally { await mcp.stop(); }
  });
});
