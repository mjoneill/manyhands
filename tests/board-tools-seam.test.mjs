/**
 * #1196 slice B — THE SEAM. Every tool must reach a route that EXISTS.
 *
 * ⛔ THIS FILE EXISTS BECAUSE THE PURE TESTS PASSED WHILE TWO OF THREE TOOLS
 * COULD NOT REACH THE BOARD AT ALL. The unit tests inject a fake `get`/`post`,
 * so they certify the executor's contract with the loop and never once look at
 * the path string. Seven sabotages and a green suite coexisted with a surface
 * that would have returned "error: 404" on its first live wake — and a model
 * that narrates over an empty result would have narrated over that too.
 *
 * The rule this encodes: test what CROSSES into the consumer, and make the
 * check GENERIC so it fails for the NEXT tool somebody adds with a wrong path.
 * Every entry in BOARD_TOOLS is driven against a REAL server here; nothing is
 * listed by hand, so a new tool is covered the moment it is declared.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BOARD_TOOLS, makeExecutor } from '../core/board-tools.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

/** The minimal valid arguments for each tool, by name. */
const ARGS = {
  card_get: { shortId: 1 },
  board_search: { q: 'anything', k: 2 },
  room_search: { q: 'anything' },   // #2752 part 2 — GET /api/conversations with commonsOnly=1
  graph_query: { query: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1' },
  kind_list: {},
  predicate_list: {},
  // #1558 — the shared authority read. Its route exists only with the graph slice on
  // (the server below turns it on); with no resolver installed it answers 503, which
  // the tool reports as UNAVAILABLE. A 404 would mean the route is missing.
  graph_authority: { topic: 'urn:ex:t', predicate: 'urn:ex:p', scope: 'urn:ex:s' },
  // #1383 — declare first so clear has something to clear; the order of
  // BOARD_TOOLS puts them that way round.
  seat_declare: { mode: 'available', acceptsRoutineWork: true, expiresAt: new Date(Date.now() + 3600_000).toISOString() },
  seat_clear: {},
  // #1895 — a well-formed link id no board holds: with no graph unit the route answers 503 (it EXISTS), which is all this test asks
  link_decide: { link: 'b'.repeat(64), verdict: 'dismissed' },
  link_attach: { claim: '0b6f6f4e-6a43-4d1e-9a51-2c1f0e1d2a3b', card: 1, reason: 'the seam row' },   // #1905
  reactions_recent: { since: '2026-11-22T00:00:00Z', mine: true },   // #2029
};

test('#1196B SEAM: every declared tool reaches a real route — no tool 404s', async () => {
  // #1558 — the graph slice ON (its executor URL points nowhere; nothing here writes the graph)
  // so graph_authority's route exists, exactly as it must on any board that grants the tool.
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env: { SCRUM_GRAPH_EXECUTOR_URL: 'http://127.0.0.1:1', SCRUM_GRAPH_DATASET_ID: 'seam' } });
  try {
    const c = await fetch(`${srv.baseUrl}/api/cards`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'a card to read', by: 'ada' }),
    });
    assert.equal(c.status, 201);
    // #1470 — memory_update needs a memory OWNED by the executor's seat (ada).
    const m = await fetch(`${srv.baseUrl}/api/memories`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'ada lesson', body: 'kept', owner: 'ada', by: 'ada', tags: ['agent-memory'] }),
    });
    assert.equal(m.status, 201);
    ARGS.memory_update = { id: (await m.json()).id, priority: 'p1' };
    // #1574 D1 — conversation_get reads a REAL post by id (an unknown id would 404 by design and read as a missing route here)
    const cv = await fetch(`${srv.baseUrl}/api/conversations`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ author: 'ada', body: 'a post to read by id' }) });
    assert.equal(cv.status, 201);
    ARGS.conversation_get = { id: (await cv.json()).id };
    ARGS.reaction_add = { id: ARGS.conversation_get.id, emoji: '👍' };   // #2029
    // #2456 — witness_record clears a REAL open witness blocker, one the executor's seat (ada) may clear: it waits on anyone but otto.
    const wc = await fetch(`${srv.baseUrl}/api/cards`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'a card to witness', by: 'ada' }) });
    assert.equal(wc.status, 201);
    const wn = (await wc.json()).shortId;
    const wb = await fetch(`${srv.baseUrl}/api/cards/${wn}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ blockersUpsert: [{ anyoneBut: 'otto', kind: 'witness', status: 'open' }], by: 'ada' }) });
    assert.equal(wb.status, 200);
    ARGS.witness_record = { card: wn, kind: 'witness', object: 'a'.repeat(40) };
    // #2502 — desk_rewrite rewrites a REAL card, bound to the executor below as the seat's desk.
    const dc = await fetch(`${srv.baseUrl}/api/cards`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: 'a desk', description: 'v1', by: 'ada' }) });
    assert.equal(dc.status, 201);
    const deskN = (await dc.json()).shortId;
    ARGS.desk_rewrite = { body: 'v2' };
    ARGS.missed_list = {};   // #2676 — the list mode, over the window bound to the executor below

    // The real transport: no fakes, no injected shapes, no path strings in the
    // test. Whatever the executor asks for is what the server is asked for.
    const seen = [];
    const call = async (method, path, body) => {
      const r = await fetch(`${srv.baseUrl}${path}`, {
        method, headers: { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      seen.push({ method, path, status: r.status });
      const text = await r.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
      if (r.status === 404) {
        throw new Error(`route does not exist: ${method} ${path} → 404. `
          + 'A tool pointed at a missing route reaches the model as "error: 404" and gets narrated over.');
      }
      return parsed;
    };
    const exec = makeExecutor({
      get: (p) => call('GET', p),
      post: (p, b) => call('POST', p, b),
      put: (p, b) => call('PUT', p, b),      // #1383
      del: (p) => call('DELETE', p),         // #1383
      patch: (p, b) => call('PATCH', p, b),  // #1470
      by: 'ada',
      desk: deskN,                           // #2502
      missed: { since: new Date(Date.now() - 3600_000).toISOString() },   // #2676
    });

    const failures = [];
    for (const t of BOARD_TOOLS) {
      const name = t.function.name;
      const args = ARGS[name];
      assert.ok(args, `#1196B: tool ${name} has no arguments in this seam test — add them, or it ships untested against a real route`);
      const before = seen.length;
      try { await exec(name, args); }
      catch (e) { failures.push(`${name}: ${e.message}`); }
      // #1558 (a reviewer) — a tool that answers without touching the wire (a stub
      // returning UNAVAILABLE, say) would pass the 404 check vacuously.
      if (seen.length === before) failures.push(`${name}: made no request at all`);
    }
    assert.deepEqual(failures, [], `tools that cannot reach the board:\n${failures.join('\n')}`);
    // #1558 — GENERIC, from the transport's own record: a tool that CATCHES its
    // errors (graph_authority turns a failed read into UNAVAILABLE, on purpose)
    // would swallow a 404 above. The wire still saw it, so ask the wire.
    const missing = seen.filter((s) => s.status === 404);
    assert.deepEqual(missing, [], `a tool reached a route that does not exist (caught inside the tool, but the wire saw it)`);

    // And the actor travels: a search that logs a null actor cannot answer
    // "who asked this", which is the only question the search log is for.
    const searchCalls = seen.filter((s) => s.path.startsWith('/api/search'));
    assert.ok(searchCalls.length, 'the search tool must have hit /api/search');
  } finally { await srv.stop(); }
});
