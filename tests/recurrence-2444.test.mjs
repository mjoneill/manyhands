/**
 * #2444 (slice 3 of #2442) — the recurrence counter.
 *
 * A returning bug card carries `recursAfter` (a new card relationship: this bug → the earlier fix card),
 * projected as `scrum:recursAfter`. `GET /api/recurrences` groups those edges by the earlier card with
 * counts, and carries that card's labels and parent so a reader can ask "which kind keeps recurring".
 * The escape count is #2443's `/api/escapes`; it is not rebuilt here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { patchWithVersion } from './helpers/versioned-patch.mjs';

const api = async (baseUrl, method, path, body) => {
  const res = await fetch(`${baseUrl}${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const t = await res.text();
  return { status: res.status, body: t ? JSON.parse(t) : null };
};
const q = async (s, query) => (await api(s.baseUrl, 'POST', '/api/graph', { query })).body;
const card = (id, shortId, title, over = {}) => ({
  id, shortId, title, description: '', type: 'bug', labels: [], assignees: [], column: 'backlog', order: shortId,
  createdAt: '2026-12-19T00:00:00.000Z', relationships: {}, ...over,
});
const board = () => makeBoardFixture({
  cards: [
    card('rf-1795', 1795, 'the retry-storm fix', { column: 'done', labels: ['area:commons'], parent: 'rf-parent' }),
    card('rf-parent', 1000, 'the commons goal', { column: 'backlog', order: 1000 }),
    card('rf-2014', 2014, 'an older fix'),
    card('rf-2378', 2378, 'the bug came back'),
    card('rf-2430', 2430, 'the same bug again'),
    card('rf-2433', 2433, 'another return'),
    // an escape from before the builtByAtMove stamp existed: no stamp, so the counter reports it as unknown
    card('rf-legacy', 1700, 'a legacy escape', { column: 'done', doneWithout: {
      demonstration: 'legacy escape before the stamp existed', recordedBy: 'bo', recordedAt: '2026-12-19T13:00:00.000Z' } }),
  ],
  nextShortId: 2434,
});

test('#2444 R1 recursAfter is a card edge: stored, accepted by relationshipsAdd, projected as scrum:recursAfter', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await patchWithVersion(s.baseUrl, 2378, { relationshipsAdd: { recursAfter: [1795] }, by: 'ada' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const stored = (await api(s.baseUrl, 'GET', '/api/cards/2378')).body;
    assert.deepEqual(stored.relationships.recursAfter, [1795]);
    const fix = (await api(s.baseUrl, 'GET', '/api/cards/1795')).body;
    assert.deepEqual(fix.relationships?.recursAfter ?? [], [], 'the edge is directional: the earlier fix carries no inverse');
    const g = await q(s, 'SELECT ?id WHERE { ?c <https://schema.org/identifier> "2378" ; <https://scrumboard.local/ns#recursAfter> ?f . ?f <https://schema.org/identifier> ?id }');
    assert.deepEqual(g.rows, [{ id: '1795' }], 'the new predicate is projected on the card the bug points at');
  } finally { await s.stop(); }
});

test('#2444 R2 recursAfter refuses a malformed target like every relationship type', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await patchWithVersion(s.baseUrl, 2378, { relationshipsAdd: { recursAfter: ['1795'] }, by: 'ada' });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.match(JSON.stringify(r.body), /shortIds/);
  } finally { await s.stop(); }
});

test('#2444 R3 GET /api/recurrences groups by the earlier card with counts, labels and parent, and carries its query', async () => {
  const s = await startRestServer({ board: board() });
  try {
    assert.equal((await patchWithVersion(s.baseUrl, 2378, { relationshipsAdd: { recursAfter: [1795] }, by: 'ada' })).status, 200);
    assert.equal((await patchWithVersion(s.baseUrl, 2430, { relationshipsAdd: { recursAfter: [1795] }, by: 'ada' })).status, 200);
    assert.equal((await patchWithVersion(s.baseUrl, 2433, { relationshipsAdd: { recursAfter: [2014] }, by: 'ada' })).status, 200);
    const r = await api(s.baseUrl, 'GET', '/api/recurrences');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.count, 3, 'three edges in');
    assert.equal(r.body.recurrences.length, 2, 'two earlier cards, so two groups');
    const [first, second] = r.body.recurrences;
    assert.equal(first.fix, 1795);
    assert.equal(first.count, 2);
    assert.deepEqual(first.bugs, [2378, 2430]);
    assert.deepEqual(first.labels, ['area:commons'], 'the earlier card\'s labels travel with the group, for kind');
    assert.equal(first.parent, 1000, 'and its parent, also for kind');
    assert.equal(first.title, 'the retry-storm fix');
    assert.equal(second.fix, 2014);
    assert.equal(second.count, 1);
    assert.deepEqual(second.labels, [], 'no label on the earlier card is said plainly, not guessed');
    assert.equal(second.parent, null);
    assert.ok(r.body.query && /recursAfter/.test(r.body.query), 'the response carries the query it ran');
    assert.ok(typeof r.body.kindNote === 'string' && r.body.kindNote.length > 0, 'and says what kind coverage it does and does not have');
    assert.equal(typeof r.body.escapes?.emptyBuiltBy, 'number', 'the escape count is served beside it, with the empty-builtBy share');
  } finally { await s.stop(); }
});

test('#2444 R4 a recursAfter target that is not a card is not counted as a recurrence', async () => {
  const s = await startRestServer({ board: board() });
  try {
    assert.equal((await patchWithVersion(s.baseUrl, 2378, { relationshipsAdd: { recursAfter: [99999] }, by: 'ada' })).status, 200);
    const r = await api(s.baseUrl, 'GET', '/api/recurrences');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.recurrences, []);
    assert.equal(r.body.count, 0);
  } finally { await s.stop(); }
});

test('#2444 R5 the escape count beside the recurrences says how many escapes are on cards with an empty builtBy', async () => {
  const s = await startRestServer({ board: board() });
  try {
    // no claim recorded: the builder is unknown
    assert.equal((await patchWithVersion(s.baseUrl, 2378, { column: 'done', by: 'ada', doneWithout: { demonstration: 'setup fixture, no demonstration' } })).status, 200);
    // a known builder: claim as ada, release, then escape
    assert.equal((await api(s.baseUrl, 'POST', '/api/cards/2430/claim', { by: 'ada' })).status, 200);
    assert.equal((await api(s.baseUrl, 'DELETE', '/api/cards/2430/claim', { by: 'ada' })).status, 200);
    assert.equal((await patchWithVersion(s.baseUrl, 2430, { column: 'done', by: 'ada', doneWithout: { demonstration: 'setup fixture, no demonstration' } })).status, 200);
    const r = await api(s.baseUrl, 'GET', '/api/recurrences');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.escapes.count, 3, 'two stamped escapes and one pre-stamp one');
    assert.equal(r.body.escapes.emptyBuiltBy, 1, 'one stamped escape had an empty builder list at the move');
    assert.equal(r.body.escapes.unknownBuiltBy, 1, 'one pre-stamp escape is unknown, neither gap nor real');
    assert.deepEqual(r.body.escapes.gapByRecorder, { ada: 1 });
    assert.deepEqual(r.body.escapes.unknownByRecorder, { bo: 1 });
    assert.deepEqual(r.body.escapes.byRecorder, { ada: 2, bo: 1 });
    const e = (await api(s.baseUrl, 'GET', '/api/escapes')).body;
    assert.equal(e.emptyBuiltBy, 1);
    assert.equal(e.unknownBuiltBy, 1);
    assert.deepEqual(e.gapByRecorder, { ada: 1 });
    assert.deepEqual(e.unknownByRecorder, { bo: 1 });
    const legacy = e.escapes.find((x) => x.card === 1700);
    const unknown = e.escapes.find((x) => x.card === 2378);
    const known = e.escapes.find((x) => x.card === 2430);
    assert.equal(legacy.emptyBuiltBy, null, 'a pre-stamp escape is unknown, not gap');
    assert.equal(legacy.builtByAtMove, null);
    assert.equal(unknown.emptyBuiltBy, true);
    assert.deepEqual(unknown.builtByAtMove, []);
    assert.equal(known.emptyBuiltBy, false);
    assert.deepEqual(known.builtByAtMove, ['ada']);
    const c2378 = (await api(s.baseUrl, 'GET', '/api/cards/2378')).body;
    const c2430 = (await api(s.baseUrl, 'GET', '/api/cards/2430')).body;
    assert.deepEqual(c2378.doneWithout.builtByAtMove, [], 'the stamp is on the escape record, at the move');
    assert.deepEqual(c2430.doneWithout.builtByAtMove, ['ada']);
    // the stamp is projected like the rest: a named escape carries person:ada at the move
    const g = await q(s, 'SELECT ?by WHERE { ?c <https://schema.org/identifier> "2430" ; <https://scrumboard.local/ns#doneWithoutBuiltByAtMove> ?by }');
    assert.deepEqual(g.rows, [{ by: 'person:ada' }]);
  } finally { await s.stop(); }
});
