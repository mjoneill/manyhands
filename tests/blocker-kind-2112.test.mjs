/**
 * #2112 — a blocker says what KIND of wait it is.
 *
 * "Built, waiting on a check" is a state on the card, not a column (decision
 * b7a64e09). The waiting is the scrum:Blocker node the board already has; the
 * kind says what clearing it takes:
 *
 *   review      someone other than the builder checks the work against its Done-when
 *   decision    a choice only the named person holds
 *   permission  an action only the named person may take or authorize
 *   witness     the person sees the behaviour happen
 *
 * A kind earns its place only if it changes who can clear the blocker or what
 * clearing produces. The list is fixed: anything else is refused, never stored.
 *
 * ⛔ THE DEFECT THIS STARTS FROM: before this card a blocker entry's unknown keys
 * were neither refused nor projected. A `kind` written then came back 200 and
 * reached no query. So the unknown-key refusal is pinned here too, not only the
 * kind list.
 *
 * A `card` blocker takes no kind: another card is the block, and what clearing
 * it takes is that card's own Done-when.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { patchWithVersion } from './helpers/versioned-patch.mjs';
// #2151 — blockers now carry the server's `openedBy` / `openedAt` stamp (pinned in waiting-on-pass-2151.test.mjs); this
// file pins the rest of the entry's shape, so it compares with the stamp set aside.
const unstamped = (bs) => (bs || []).map(({ openedBy, openedAt, ...b }) => b);

const api = async (baseUrl, method, path, body) => {
  const res = await fetch(`${baseUrl}${path}`, {
    method, headers: { 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const t = await res.text();
  return { status: res.status, body: t ? JSON.parse(t) : null };
};

const board = () => makeBoardFixture({
  cards: [
    { id: 'k-1', shortId: 1, title: 'built, waiting on a check', description: '', type: 'task',
      labels: [], assignees: [], column: 'planned', order: 1,
      createdAt: '2026-11-29T00:00:00.000Z',
      relationships: { relatedTo: [], blockedBy: [2], supersedes: [], derivedFrom: [], supersededBy: [] } },
    { id: 'k-2', shortId: 2, title: 'a blocking card', description: '', type: 'task',
      labels: [], assignees: [], column: 'backlog', order: 2,
      createdAt: '2026-11-29T00:00:00.000Z', relationships: {} },
  ],
  nextShortId: 3,
});

const kindsInGraph = async (baseUrl) => {
  const q = await api(baseUrl, 'POST', '/api/graph', {
    query: `SELECT ?kind WHERE {
      ?b a scrum:Blocker ; scrum:blockerKind ?kind ; scrum:blocks ?c .
      ?c schema:identifier "1" .
    } ORDER BY ?kind`,
  });
  assert.equal(q.status, 200, JSON.stringify(q.body));
  return q.body.rows.map((r) => r.kind);
};

test('#2112 a person blocker\'s kind round-trips through the card and into the graph', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await patchWithVersion(s.baseUrl, 1, {
      blockers: [{ person: 'ada', kind: 'review', status: 'open', note: 'check commit abc' }], by: 'ada',
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.deepEqual(unstamped(fresh.body.blockers),
      [{ person: 'ada', kind: 'review', status: 'open', note: 'check commit abc' }]);
    assert.deepEqual(await kindsInGraph(s.baseUrl), ['review']);
  } finally { await s.stop(); }
});

test('#2112 an any-human blocker carries a kind too', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await patchWithVersion(s.baseUrl, 1, {
      blockers: [{ anyHuman: true, kind: 'witness', status: 'open' }], by: 'ada',
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(await kindsInGraph(s.baseUrl), ['witness']);
  } finally { await s.stop(); }
});

test('#2112 all four kinds are accepted, and a blocker without one still is (CONTROL)', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await patchWithVersion(s.baseUrl, 1, {
      blockers: [
        { person: 'ada', kind: 'review', status: 'open' },
        { person: 'bo', kind: 'decision', status: 'open' },
        { person: 'cy', kind: 'permission', status: 'open' },
        { person: 'di', kind: 'witness', status: 'open' },
        { person: 'ed', status: 'open' },
      ], by: 'ada',
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(await kindsInGraph(s.baseUrl), ['decision', 'permission', 'review', 'witness']);
  } finally { await s.stop(); }
});

test('#2112 an unknown kind is REFUSED, naming the four, and nothing is stored', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await patchWithVersion(s.baseUrl, 1, {
      blockers: [{ person: 'ada', kind: 'needs-review', status: 'open' }], by: 'ada',
    });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    for (const k of ['review', 'decision', 'permission', 'witness']) {
      assert.match(JSON.stringify(r.body), new RegExp(k));
    }
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.deepEqual(fresh.body.blockers ?? [], []);
  } finally { await s.stop(); }
});

test('#2112 a kind on a CARD blocker is refused', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await patchWithVersion(s.baseUrl, 1, {
      blockers: [{ card: 2, owner: 'ada', kind: 'review', status: 'open' }], by: 'ada',
    });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(JSON.stringify(r.body), /card/);
  } finally { await s.stop(); }
});

test('#2112 an unknown KEY on a blocker is refused, not stored where no query reaches it', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await patchWithVersion(s.baseUrl, 1, {
      blockers: [{ person: 'ada', knd: 'review', status: 'open' }], by: 'ada',
    });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(JSON.stringify(r.body), /knd/);
  } finally { await s.stop(); }
});

test('#2112 blockersUpsert carries the kind and refuses an unknown one', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const ok = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: 'permission', status: 'open' }], by: 'ada',
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(await kindsInGraph(s.baseUrl), ['permission']);

    const bad = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: 'vibes', status: 'open' }], by: 'ada',
    });
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
    assert.deepEqual(await kindsInGraph(s.baseUrl), ['permission'], 'the refused upsert changed nothing');
  } finally { await s.stop(); }
});

// ── slice 2: "anyone but the builder" ───────────────────────────────────────
//
// Most review blockers mean "any seat or person except the one who built it".
// `anyHuman` means humans, and pinning a review to one named seat repeats
// #966's overstatement: the named seat's queue shows work any other seat could
// clear. So a fourth target names who CANNOT clear it, and nobody who must.

const anyoneButIn = async (baseUrl) => {
  const q = await api(baseUrl, 'POST', '/api/graph', {
    query: `SELECT ?but ?kind WHERE {
      ?b a scrum:Blocker ; scrum:blockedByAnyoneBut ?but ; scrum:blocks ?c .
      OPTIONAL { ?b scrum:blockerKind ?kind }
      ?c schema:identifier "1" .
    }`,
  });
  assert.equal(q.status, 200, JSON.stringify(q.body));
  return q.body.rows;
};

test('#2112 a blocker can say "anyone but <builder>", and it reaches the graph with its kind', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await patchWithVersion(s.baseUrl, 1, {
      blockers: [{ anyoneBut: 'ada', kind: 'review', status: 'open', note: 'review commit abc' }], by: 'ada',
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.deepEqual(unstamped(fresh.body.blockers),
      [{ anyoneBut: 'ada', kind: 'review', status: 'open', note: 'review commit abc' }]);
    const rows = await anyoneButIn(s.baseUrl);
    assert.equal(rows.length, 1);
    assert.match(rows[0].but, /ada$/);
    assert.equal(rows[0].kind, 'review');
  } finally { await s.stop(); }
});

test('#2112 "anyone but X" is NOT in X\'s or anyone\'s "waiting on me" (CONTROL against a named person)', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await patchWithVersion(s.baseUrl, 1, {
      blockers: [{ anyoneBut: 'ada', kind: 'review', status: 'open' }, { person: 'bo', kind: 'decision', status: 'open' }],
      by: 'ada',
    });
    const q = await api(s.baseUrl, 'POST', '/api/graph', {
      query: `SELECT ?p WHERE { ?b a scrum:Blocker ; scrum:blockedByPerson ?p ; scrum:blocks ?c . ?c schema:identifier "1" . }`,
    });
    assert.equal(q.status, 200, JSON.stringify(q.body));
    assert.equal(q.body.rows.length, 1, 'only the named-person blocker is a person blocker');
    assert.match(q.body.rows[0].p, /bo$/);
  } finally { await s.stop(); }
});

test('#2112 "anyone but" names exactly one target: beside person, anyHuman or card it is refused', async () => {
  const s = await startRestServer({ board: board() });
  try {
    for (const extra of [{ person: 'bo' }, { anyHuman: true }, { card: 2 }]) {
      const r = await patchWithVersion(s.baseUrl, 1, {
        blockers: [{ anyoneBut: 'ada', status: 'open', ...extra }], by: 'ada',
      });
      assert.equal(r.status, 400, `${JSON.stringify(extra)}: ${JSON.stringify(r.body)}`);
    }
    const blank = await patchWithVersion(s.baseUrl, 1, {
      blockers: [{ anyoneBut: '', status: 'open' }], by: 'ada',
    });
    assert.equal(blank.status, 400, 'an empty name says nobody, which is anyHuman\'s job');
  } finally { await s.stop(); }
});

test('#2112 blockersUpsert matches an "anyone but" entry on its target, so a clear replaces it', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const a = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ anyoneBut: 'ada', kind: 'review', status: 'open' }], by: 'ada',
    });
    assert.equal(a.status, 200, JSON.stringify(a.body));
    const b = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ anyoneBut: 'ada', kind: 'review', status: 'cleared', note: 'bo reviewed abc' }], by: 'bo',
    });
    assert.equal(b.status, 200, JSON.stringify(b.body));
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.deepEqual(unstamped(fresh.body.blockers),
      [{ anyoneBut: 'ada', kind: 'review', status: 'cleared', note: 'bo reviewed abc' }]);
  } finally { await s.stop(); }
});

test('#2112 two "anyone but" entries are two targets: an upsert clears the one it names and leaves the other', async () => {
  // The control for the row above: with one entry, any key that matches it passes. Two entries
  // with different excluded seats only come apart if the key carries the name.
  const s = await startRestServer({ board: board() });
  try {
    const set = await patchWithVersion(s.baseUrl, 1, {
      blockers: [{ anyoneBut: 'bo', kind: 'review', status: 'open' }, { anyoneBut: 'ada', kind: 'review', status: 'open' }],
      by: 'ada',
    });
    assert.equal(set.status, 200, JSON.stringify(set.body));
    const up = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ anyoneBut: 'ada', kind: 'review', status: 'cleared' }], by: 'cy',
    });
    assert.equal(up.status, 200, JSON.stringify(up.body));
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.deepEqual(unstamped(fresh.body.blockers), [
      { anyoneBut: 'bo', kind: 'review', status: 'open' },
      { anyoneBut: 'ada', kind: 'review', status: 'cleared' },
    ]);
  } finally { await s.stop(); }
});

// ── the kind outlives a clear (review of slice 1) ────────────────────
//
// blockersUpsert replaces a matched entry whole. The habit for clearing a
// blocker is `{person, status: "cleared"}`, which would erase `kind`, and the
// kind is what says which wait just ended. So for blockers ONLY the stored kind
// is carried forward when the entry leaves it out. owner and note keep the
// insert-or-replace contract every caller already relies on.

test('#2112 clearing a blocker by upsert without restating the kind keeps the kind', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: 'review', status: 'open', note: 'check abc' }], by: 'ada',
    });
    const r = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', status: 'cleared' }], by: 'ada',
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.deepEqual(unstamped(fresh.body.blockers), [{ person: 'ada', status: 'cleared', kind: 'review' }],
      'the kind survives; the note goes, as insert-or-replace has always done');
    assert.deepEqual(await kindsInGraph(s.baseUrl), ['review']);
  } finally { await s.stop(); }
});

// #2270 (PO ruling, 2026-12-07): a blocker is identified by who AND kind, so an upsert naming a different kind for the
// same person is a SECOND blocker beside the first, never a rewrite of it (a deploy's permission ask beside the review
// of its sha). Changing a stored blocker's kind is a full-array write with ifVersion, as removing one always was.
test('#2112 an upsert that states a different kind adds a second blocker beside the first (CONTROL, #2270)', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: 'review', status: 'open' }], by: 'ada',
    });
    await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: 'decision', status: 'open' }], by: 'ada',
    });
    assert.deepEqual([...await kindsInGraph(s.baseUrl)].sort(), ['decision', 'review']);
  } finally { await s.stop(); }
});

test('#2112 kind: null is refused, and says how to remove a kind', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: 'review', status: 'open' }], by: 'ada',
    });
    const r = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: null, status: 'cleared' }], by: 'ada',
    });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(JSON.stringify(r.body), /ifVersion/);
    assert.deepEqual(await kindsInGraph(s.baseUrl), ['review'], 'the refused write changed nothing');
  } finally { await s.stop(); }
});

test('#2112 a card CREATED with a kinded blocker carries it, and an unknown kind refuses the create', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const ok = await api(s.baseUrl, 'POST', '/api/cards', {
      title: 'made waiting', type: 'task', column: 'backlog', createdBy: 'ada',
      blockers: [{ anyoneBut: 'ada', kind: 'review', status: 'open' }],
    });
    assert.ok(ok.status === 200 || ok.status === 201, JSON.stringify(ok.body));
    assert.deepEqual(unstamped(ok.body.blockers), [{ anyoneBut: 'ada', kind: 'review', status: 'open' }]);
    const bad = await api(s.baseUrl, 'POST', '/api/cards', {
      title: 'made wrong', type: 'task', column: 'backlog', createdBy: 'ada',
      blockers: [{ person: 'ada', kind: 'vibes', status: 'open' }],
    });
    assert.equal(bad.status, 400, JSON.stringify(bad.body));
  } finally { await s.stop(); }
});

// ── the tool descriptions teach the contract (review of slices 1-2) ──
//
// An agent learns a tool's options from its description, not its schema. A
// target or field the prose never names goes unused, so the three blocker
// descriptions must name anyoneBut, the four kinds, and the kind carried by an upsert.
test('#2112 the MCP blocker descriptions name anyoneBut, the four kinds, and the kept kind', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../mcp-server.mjs', import.meta.url), 'utf8');
  const describes = [...src.matchAll(/blockers(?:Upsert)?: z\.array\([^\n]*?\.describe\('((?:[^'\\]|\\.)*)'\)/g)].map((m) => m[1]);
  assert.equal(describes.length, 3, 'blockers on card_create and card_update, and blockersUpsert');
  for (const d of describes) assert.match(d, /anyoneBut/, d.slice(0, 80));
  const full = describes.filter((d) => /REPLACES THE WHOLE ARRAY/.test(d));
  assert.equal(full.length, 2);
  for (const d of full) for (const k of ['review', 'decision', 'permission', 'witness']) assert.match(d, new RegExp('`' + k + '`'));
  const upsert = describes.find((d) => /insert-or-replace/.test(d));
  assert.match(upsert, /stored `kind` is kept/);
});

// ── slice 3: the clearing record ────────────────────────────────────────────
//
// A blocker is the waiting. When it clears BECAUSE the thing happened, the
// clearing names what was checked (`object`: a full commit sha or a card
// shortId) and the server stamps who recorded it and when. That writes a
// schema.org Action the blocker points at (scrum:clearing): who reviewed,
// decided, authorized or witnessed which commit. A clear with no `object` is
// the "went moot" clear and writes no record.
//
// For a `person` blocker the Action's agent is the PERSON, not the writer: a
// seat that types a person's permission into the board did not authorize it.
// For anyHuman and anyoneBut the agent is the writer. On "anyone but X", X
// cannot record the clearing: the builder does not review her own work.

const SHA = 'ef4e050bf2658eae00605f11761909751681f87e';

const clearingOf = async (baseUrl) => {
  const q = await api(baseUrl, 'POST', '/api/graph', {
    query: `SELECT ?type ?agent ?recorder ?object ?end ?status WHERE {
      ?b a scrum:Blocker ; scrum:blocks ?c ; scrum:clearing ?a .
      ?c schema:identifier "1" .
      ?a a ?type ; schema:agent ?agent ; scrum:recordedBy ?recorder ; schema:object ?object ;
         schema:endTime ?end ; schema:actionStatus ?status .
      FILTER(?type != schema:Action)
    }`,
  });
  assert.equal(q.status, 200, JSON.stringify(q.body));
  return q.body.rows;
};

test('#2112 a clear that names what was checked records who and when, and the graph has the Action', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ursa', kind: 'permission', status: 'open', note: 'push' }], by: 'pirro',
    });
    const r = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ursa', status: 'cleared', object: SHA, note: 'ursa said "go ahead"' }], by: 'pirro',
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [b] = (await api(s.baseUrl, 'GET', '/api/cards/1')).body.blockers;
    assert.equal(b.kind, 'permission');
    assert.equal(b.object, SHA);
    assert.equal(b.recordedBy, 'pirro');
    assert.match(b.recordedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d/);
    const rows = await clearingOf(s.baseUrl);
    assert.equal(rows.length, 1, JSON.stringify(rows));
    const a = rows[0];
    assert.match(a.type, /AuthorizeAction$/);
    assert.match(a.agent, /ursa$/, 'a person blocker\'s agent is the person, not the writer');
    assert.match(a.recorder, /pirro$/);
    assert.match(a.object, new RegExp(SHA + '$'));
    assert.match(a.status, /CompletedActionStatus$/);
    assert.equal(a.end, b.recordedAt);
  } finally { await s.stop(); }
});

test('#2112 a clear with no object is the moot clear: no record, no Action (CONTROL)', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ursa', kind: 'permission', status: 'open' }], by: 'pirro',
    });
    await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ursa', status: 'cleared' }], by: 'pirro',
    });
    const [b] = (await api(s.baseUrl, 'GET', '/api/cards/1')).body.blockers;
    assert.equal(b.recordedBy, undefined);
    assert.equal(b.recordedAt, undefined);
    assert.deepEqual(await clearingOf(s.baseUrl), []);
  } finally { await s.stop(); }
});

test('#2112 on "anyone but X", the writer is the agent, and X cannot record the clearing', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ anyoneBut: 'olwen', kind: 'review', status: 'open' }], by: 'olwen',
    });
    const own = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ anyoneBut: 'olwen', status: 'cleared', object: SHA }], by: 'olwen',
    });
    assert.equal(own.status, 400, JSON.stringify(own.body));
    assert.match(JSON.stringify(own.body), /olwen/);
    assert.deepEqual(await clearingOf(s.baseUrl), [], 'the refused write recorded nothing');
    const other = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ anyoneBut: 'olwen', status: 'cleared', object: SHA }], by: 'pirro',
    });
    assert.equal(other.status, 200, JSON.stringify(other.body));
    const rows = await clearingOf(s.baseUrl);
    assert.equal(rows.length, 1);
    assert.match(rows[0].type, /ReviewAction$/);
    assert.match(rows[0].agent, /pirro$/);
  } finally { await s.stop(); }
});

test('#2112 object takes a full sha or an existing shortId; a short sha and a missing card are refused', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const short = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: 'review', status: 'cleared', object: 'ef4e050' }], by: 'bo',
    });
    assert.equal(short.status, 400, JSON.stringify(short.body));
    assert.match(short.body.error, /short sha/, 'refused as a short sha, not only as a missing card');
    const prose = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: 'review', status: 'cleared', object: 'the merge' }], by: 'bo',
    });
    assert.equal(prose.status, 400, JSON.stringify(prose.body));
    const missing = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: 'review', status: 'cleared', object: 99 }], by: 'bo',
    });
    assert.equal(missing.status, 400, JSON.stringify(missing.body));
    assert.deepEqual((await api(s.baseUrl, 'GET', '/api/cards/1')).body.blockers ?? [], [], 'nothing was written');
    const card = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: 'review', status: 'cleared', object: 2, note: 'ada said "read it"' }], by: 'bo',
    });
    assert.equal(card.status, 200, JSON.stringify(card.body));
    const rows = await clearingOf(s.baseUrl);
    assert.equal(rows.length, 1);
    assert.match(rows[0].object, /k-2$/, 'a shortId resolves to the card\'s node');
  } finally { await s.stop(); }
});

test('#2112 the record is the server\'s: a sent recordedBy is refused, an echo of the stored one round-trips', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: 'review', status: 'cleared', object: SHA, note: 'ada said "read it"' }], by: 'bo',
    });
    const forged = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'cy', kind: 'review', status: 'cleared', object: SHA, recordedBy: 'ursa' }], by: 'bo',
    });
    assert.equal(forged.status, 400, JSON.stringify(forged.body));
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    const echo = await patchWithVersion(s.baseUrl, 1, { blockers: fresh.body.blockers, by: 'cy' });
    assert.equal(echo.status, 200, JSON.stringify(echo.body));
    const after = await api(s.baseUrl, 'GET', '/api/cards/1');
    assert.deepEqual(after.body.blockers, fresh.body.blockers, 'the read-modify-write cycle changes nothing');
  } finally { await s.stop(); }
});

test('#2112 re-sending the same clearing keeps the first record; a clearing record needs a writer', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: 'review', status: 'cleared', object: SHA, note: 'ada said "read it"' }], by: 'bo',
    });
    const first = (await api(s.baseUrl, 'GET', '/api/cards/1')).body.blockers[0];
    await new Promise((r) => setTimeout(r, 15));
    await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', status: 'cleared', object: SHA }], by: 'cy',
    });
    const again = (await api(s.baseUrl, 'GET', '/api/cards/1')).body.blockers[0];
    assert.equal(again.recordedBy, 'bo');
    assert.equal(again.recordedAt, first.recordedAt);
    const anon = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'dee', kind: 'decision', status: 'cleared', object: SHA }],
    });
    assert.equal(anon.status, 400, JSON.stringify(anon.body));
  } finally { await s.stop(); }
});

test('#2112 the MCP blocker schemas carry object, recordedBy and recordedAt, so an MCP echo cannot drop a record', async () => {
  // zod strips keys a schema does not name. Without these, an MCP caller could not record a clearing,
  // and a whole-array echo through MCP would silently erase one.
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../mcp-server.mjs', import.meta.url), 'utf8');
  const schemas = [...src.matchAll(/blockers(?:Upsert)?: z\.array\(z\.object\(\{([^\n]*?)\}\)\)/g)].map((m) => m[1]);
  assert.equal(schemas.length, 3);
  for (const sch of schemas) for (const k of ['object:', 'recordedBy:', 'recordedAt:']) assert.ok(sch.includes(k), `${k} in ${sch.slice(0, 60)}`);
  const describes = [...src.matchAll(/blockers(?:Upsert)?: z\.array\([^\n]*?\.describe\('((?:[^'\\]|\\.)*)'\)/g)].map((m) => m[1]);
  for (const d of describes) assert.match(d, /`object`/);
});

test('#2112 an everyday clear that leaves object out keeps the stored record (PO, 94c08519)', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: 'review', status: 'cleared', object: SHA, note: 'ada said "read it"' }], by: 'bo',
    });
    const first = (await api(s.baseUrl, 'GET', '/api/cards/1')).body.blockers[0];
    const r = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', status: 'cleared', note: 'merged' }], by: 'cy',
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [b] = (await api(s.baseUrl, 'GET', '/api/cards/1')).body.blockers;
    assert.equal(b.object, SHA);
    assert.equal(b.recordedBy, 'bo');
    assert.equal(b.recordedAt, first.recordedAt);
    assert.equal(b.note, 'merged');
    assert.equal((await clearingOf(s.baseUrl)).length, 1, 'the Action survives the everyday clear');
  } finally { await s.stop(); }
});

test('#2112 a new wait beside a recorded blocker carries no record of its own, and the recorded one keeps its Action (#2832)', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: 'review', status: 'cleared', object: SHA, note: 'ada said "read it"' }], by: 'bo',
    });
    await api(s.baseUrl, 'PATCH', '/api/cards/1', { blockersUpsert: [{ person: 'ada', status: 'open' }], by: 'bo' });
    const [done, next] = (await api(s.baseUrl, 'GET', '/api/cards/1')).body.blockers;
    assert.equal(done.object, SHA); assert.equal(done.recordedBy, 'bo');
    assert.equal(next.status, 'open'); assert.equal(next.object, undefined); assert.equal(next.recordedBy, undefined);
    assert.equal((await clearingOf(s.baseUrl)).length, 1);
  } finally { await s.stop(); }
});

test('#2112 an uppercase sha is refused as a sha, not as a missing card', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ person: 'ada', kind: 'review', status: 'cleared', object: SHA.toUpperCase() }], by: 'bo',
    });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(r.body.error, /lowercase/);
  } finally { await s.stop(); }
});

// ── the Done guard (PO, c060bf4a) ───────────────────────────────────────────
//
// A kind is an author saying "clearing this wait takes something". So a card does not enter
// Done past an open blocker that carries one: the review and the Done move cannot drift apart.
// The one-write path stays open: clear it (with `object`) in the same PATCH that moves the card.
// Unkinded blockers keep today's behaviour; giving them a kind is how they opt in.

test('#2112 Done guard: the combined write (record the clearing + move to Done) is one 200', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await api(s.baseUrl, 'POST', '/api/cards/1/claim', { by: 'olwen' });   // #2382 — the builder is recorded; olwen is not the clearer
    await api(s.baseUrl, 'PATCH', '/api/cards/1', { blockersUpsert: [{ anyoneBut: 'olwen', kind: 'review', status: 'open' }], by: 'olwen' });
    const r = await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      column: 'done', blockersUpsert: [{ anyoneBut: 'olwen', status: 'cleared', object: SHA }], by: 'pirro',
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const c = (await api(s.baseUrl, 'GET', '/api/cards/1')).body;
    assert.equal(c.column, 'done');
    assert.equal(c.blockers[0].recordedBy, 'pirro');
  } finally { await s.stop(); }
});

test('#2112 Done guard: a move into Done past an open kinded blocker is refused and names it', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await api(s.baseUrl, 'PATCH', '/api/cards/1', {
      blockersUpsert: [{ anyoneBut: 'olwen', kind: 'review', status: 'open' }, { person: 'ursa', kind: 'permission', status: 'open' }], by: 'olwen',
    });
    const r = await api(s.baseUrl, 'PATCH', '/api/cards/1', { column: 'done', by: 'pirro' });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, /anyone but olwen/);
    assert.match(r.body.error, /review/);
    assert.match(r.body.error, /ursa/);
    assert.match(r.body.error, /permission/);
    assert.equal((await api(s.baseUrl, 'GET', '/api/cards/1')).body.column, 'planned', 'nothing was written');
  } finally { await s.stop(); }
});

test('#2112 Done guard: unkinded open blockers do not gate Done, and an already-Done card can still be edited (CONTROLS)', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await api(s.baseUrl, 'PATCH', '/api/cards/1', { blockersUpsert: [{ person: 'ursa', status: 'open', note: 'tell him' }], by: 'bo' });
    const r = await api(s.baseUrl, 'PATCH', '/api/cards/1', { column: 'done', doneWithout: { demonstration: 'test fixture: Done gate not under test here' }, by: 'bo' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const edit = await api(s.baseUrl, 'PATCH', '/api/cards/1', { blockersUpsert: [{ person: 'ada', kind: 'review', status: 'open' }], by: 'bo' });
    assert.equal(edit.status, 200, 'a card already in Done is not re-entering it: ' + JSON.stringify(edit.body));
  } finally { await s.stop(); }
});

test('#2112 Done guard holds on create: a card born in Done past an open kinded blocker is refused', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await api(s.baseUrl, 'POST', '/api/cards', {
      title: 'born done', column: 'done', createdBy: 'bo', blockers: [{ person: 'ada', kind: 'review', status: 'open' }],
    });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.error, /ada/);
  } finally { await s.stop(); }
});

test('#2112 the seat an anyoneBut excludes cannot clear it at all, moot included; another seat can (PO, c060bf4a)', async () => {
  const s = await startRestServer({ board: board() });
  try {
    await api(s.baseUrl, 'PATCH', '/api/cards/1', { blockersUpsert: [{ anyoneBut: 'olwen', kind: 'review', status: 'open' }], by: 'olwen' });
    const self = await api(s.baseUrl, 'PATCH', '/api/cards/1', { blockersUpsert: [{ anyoneBut: 'olwen', status: 'cleared' }], by: 'olwen' });
    assert.equal(self.status, 400, JSON.stringify(self.body));
    assert.match(self.body.error, /moot/);
    assert.equal((await api(s.baseUrl, 'GET', '/api/cards/1')).body.blockers[0].status, 'open');
    const other = await api(s.baseUrl, 'PATCH', '/api/cards/1', { blockersUpsert: [{ anyoneBut: 'olwen', status: 'cleared', note: 'went moot' }], by: 'pirro' });
    assert.equal(other.status, 200, JSON.stringify(other.body));
    // The builder's own read-modify-write of the now-cleared array is an echo, not a clear.
    const fresh = await api(s.baseUrl, 'GET', '/api/cards/1');
    const echo = await patchWithVersion(s.baseUrl, 1, { blockers: fresh.body.blockers, by: 'olwen' });
    assert.equal(echo.status, 200, JSON.stringify(echo.body));
  } finally { await s.stop(); }
});

test('#2112 the MCP descriptions name the Done guard and the excluded seat\'s refusal', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../mcp-server.mjs', import.meta.url), 'utf8');
  const move = src.slice(src.indexOf("registerTool('card_move'")).split('\n')[1];
  assert.match(move, /DONE_HELD_BY_BLOCKER/);
  const describes = [...src.matchAll(/blockers: z\.array\([^\n]*?\.describe\('((?:[^'\\]|\\.)*)'\)/g)].map((m) => m[1]);
  assert.equal(describes.length, 2);
  for (const d of describes) { assert.match(d, /out of Done/); assert.match(d, /not even as moot/); }
});
