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
    assert.deepEqual(fresh.body.blockers,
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
