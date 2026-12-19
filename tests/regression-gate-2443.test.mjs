/**
 * #2443 part 2 — the regression check is wired into the Done gate (#2382's core/done-gate.mjs), the `regression`
 * field is stored, stamped and projected, and the `none` escape is cleared when the card leaves Done, exactly like
 * #2382's `doneWithout`. A PROVEN record (red/green from scripts/regression-proof.mjs) is kept on reopen: the proof
 * stays true.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { patchWithVersion } from './helpers/versioned-patch.mjs';
import fs, { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

const FIX = 'a'.repeat(40), PARENT = 'b'.repeat(40);
const api = async (baseUrl, method, path, body) => {
  const res = await fetch(`${baseUrl}${path}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const t = await res.text();
  return { status: res.status, body: t ? JSON.parse(t) : null };
};
const q = async (s, query) => (await api(s.baseUrl, 'POST', '/api/graph', { query })).body;
// The demonstration half is #2382's; these rows isolate the regression half with its recorded escape.
const SAW = { demonstration: 'isolating the regression check in this fixture' };
const board = () => makeBoardFixture({
  cards: [
    { id: 'rg-1', shortId: 1, title: 'a fixed bug', description: '', type: 'bug', labels: [], assignees: [], column: 'planned',
      order: 1, createdAt: '2026-12-19T00:00:00.000Z', implementedBy: [FIX], relationships: {} },
    { id: 'rg-2', shortId: 2, title: 'a feature', description: '', type: 'feature', labels: [], assignees: [], column: 'planned',
      order: 2, createdAt: '2026-12-19T00:00:00.000Z', implementedBy: [FIX], relationships: {} },
  ],
  nextShortId: 3,
});
const PROVEN = { file: 'tests/x.test.mjs', row: '#1 R1 the bug stays fixed', red: PARENT, green: FIX, redWhy: 'expected false', provenAt: '2026-12-19T13:00:00Z' };
// The served tree's regression list, pointed at by REGRESSION_ROWS_FILE so a fixture can list PROVEN's row.
const LIST_DIR = mkdtempSync(path.join(tmpdir(), 'regression-gate-2443-'));
after(() => rmSync(LIST_DIR, { recursive: true, force: true }));
const LIST_FILE = path.join(LIST_DIR, 'regression-rows.json');
writeFileSync(LIST_FILE, JSON.stringify({ rows: [{ file: PROVEN.file, rows: [PROVEN.row], cards: { [PROVEN.row]: 1 } }] }));
const start = (env = { REGRESSION_ROWS_FILE: LIST_FILE }) => startRestServer({ board: board(), env });

test('#2443 S1 a fixed bug with no regression record is held, with the regression-row item beside any other', async () => {
  const s = await start();
  try {
    const r = await patchWithVersion(s.baseUrl, 1, { column: 'done', by: 'ada', doneWithout: SAW });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.code, 'DONE_HELD');
    assert.deepEqual(r.body.missing.map((m) => m.check), ['regression-row']);
    assert.match(r.body.missing[0].remedy, /regression-proof\.mjs/);
    assert.equal((await api(s.baseUrl, 'GET', '/api/cards/1')).body.column, 'planned', 'nothing was written');
  } finally { await s.stop(); }
});

test('#2443 S2 CONTROL: a feature with the same fix is not held by the regression check', async () => {
  const s = await start();
  try {
    const r = await patchWithVersion(s.baseUrl, 2, { column: 'done', by: 'ada', doneWithout: SAW });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  } finally { await s.stop(); }
});

test('#2443 S3 a proven record lands the move, is stored with its recorder, and projects file, row, red and green', async () => {
  const s = await start();
  try {
    const r = await patchWithVersion(s.baseUrl, 1, { column: 'done', by: 'ada', doneWithout: SAW, regression: PROVEN });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const card = (await api(s.baseUrl, 'GET', '/api/cards/1')).body;
    assert.equal(card.regression.green, FIX);
    assert.equal(card.regression.recordedBy, 'ada', 'the server stamps who recorded it');
    const g = await q(s, 'SELECT ?f ?row ?red ?green ?by WHERE { ?c schema:identifier "1" ; scrum:regressionFile ?f ; scrum:regressionRow ?row ; scrum:regressionRed ?red ; scrum:regressionGreen ?green ; scrum:regressionRecordedBy ?by }');
    assert.equal(g.rows.length, 1, JSON.stringify(g));
    assert.equal(g.rows[0].red, PARENT);
    assert.equal(g.rows[0].green, FIX);
    assert.match(String(g.rows[0].by), /ada/);
  } finally { await s.stop(); }
});

test('#2443 S4 the none escape lands, is stamped, projects its reason, and is CLEARED on leaving Done; a proven record is KEPT', async () => {
  const s = await start();
  try {
    const r = await patchWithVersion(s.baseUrl, 1, { column: 'done', by: 'ada', doneWithout: SAW, regression: { none: 'an outside cause: a provider outage' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const card = (await api(s.baseUrl, 'GET', '/api/cards/1')).body;
    assert.equal(card.regression.recordedBy, 'ada');
    assert.ok(card.regression.recordedAt);
    const g = await q(s, 'SELECT ?why ?by WHERE { ?c schema:identifier "1" ; scrum:regressionNone ?why ; scrum:regressionRecordedBy ?by }');
    assert.deepEqual(g.rows.map((x) => x.why), ['an outside cause: a provider outage']);

    assert.equal((await patchWithVersion(s.baseUrl, 1, { column: 'in-progress', by: 'ada' })).status, 200);
    assert.equal((await api(s.baseUrl, 'GET', '/api/cards/1')).body.regression, undefined, 'the escape does not survive a reopen');
    const again = await patchWithVersion(s.baseUrl, 1, { column: 'done', by: 'ada', doneWithout: SAW });
    assert.equal(again.status, 409, 'a reopened bug must record a fresh reason or a proof');
    assert.deepEqual(again.body.missing.map((m) => m.check), ['regression-row']);

    assert.equal((await patchWithVersion(s.baseUrl, 1, { column: 'done', by: 'ada', doneWithout: SAW, regression: PROVEN })).status, 200);
    assert.equal((await patchWithVersion(s.baseUrl, 1, { column: 'in-progress', by: 'ada' })).status, 200);
    assert.equal((await api(s.baseUrl, 'GET', '/api/cards/1')).body.regression?.green, FIX, 'a proof stays true across a reopen');
  } finally { await s.stop(); }
});

test('#2443 S5 a malformed regression field is refused at the door (400), naming the key', async () => {
  const s = await start();
  try {
    for (const [regression, re] of [[{ ...PROVEN, typo: 1 }, /typo/], ['a string', /object/], [{ none: '' }, /none/]]) {
      const r = await patchWithVersion(s.baseUrl, 1, { regression, by: 'ada' });
      assert.equal(r.status, 400, JSON.stringify(regression));
      assert.match(JSON.stringify(r.body), re);
    }
  } finally { await s.stop(); }
});

test('#2443 S6 the escape count: Done cards that skipped a check, by kind and recorder, with the reason', async () => {
  const s = await start();
  try {
    await patchWithVersion(s.baseUrl, 1, { column: 'done', by: 'ada', doneWithout: SAW, regression: { none: 'outside cause' } });
    await patchWithVersion(s.baseUrl, 2, { column: 'done', by: 'bo', doneWithout: SAW, labels: ['demo-fixture'] });
    const r = await api(s.baseUrl, 'GET', '/api/escapes');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const rows = r.body.escapes.map((e) => [e.card, e.kind, e.by]).sort();
    assert.deepEqual(rows, [[1, 'demonstration', 'ada'], [1, 'regression', 'ada'], [2, 'demonstration', 'bo']]);
    assert.deepEqual(r.body.byRecorder, { ada: 2, bo: 1 });
    assert.ok(r.body.escapes.every((e) => typeof e.reason === 'string' && e.reason));
    assert.deepEqual(r.body.escapes.filter((e) => e.demo).map((e) => e.card), [2], 'a demo-fixture card is flagged, so real escapes can be told apart');
    assert.deepEqual(r.body.realByRecorder, { ada: 2 }, 'and a count without the demos');
    assert.ok(r.body.query, 'the response carries the graph query it ran, so anyone can re-run it');
  } finally { await s.stop(); }
});

test('#2443 S7 a well-formed proof whose row the SERVED list does not hold is refused at the Done move', async () => {
  const empty = path.join(LIST_DIR, 'empty.json');
  writeFileSync(empty, JSON.stringify({ rows: [] }));
  const s = await start({ REGRESSION_ROWS_FILE: empty });
  try {
    const r = await patchWithVersion(s.baseUrl, 1, { column: 'done', by: 'ada', doneWithout: SAW, regression: PROVEN });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.match(r.body.missing[0].why, /regression-rows\.json/);
  } finally { await s.stop(); }
});

test('#2443 S8 CONTROL: by default the server reads its OWN tree\'s scripts/regression-rows.json', async () => {
  const s = await startRestServer({ board: board() });
  try {
    const r = await patchWithVersion(s.baseUrl, 1, { column: 'done', by: 'ada', doneWithout: SAW, regression: PROVEN });
    assert.equal(r.status, 409, 'PROVEN\'s fixture row is not in the repo list, so it is held');
    assert.match(r.body.missing[0].why, /not listed/);
  } finally { await s.stop(); }
});

test('#2461 S9 the list is read from the SERVED tree (SCRUM_STATIC_DIR, the serve symlink), so a list-only deploy takes effect at the next Done move with no restart', async () => {
  const served = path.join(LIST_DIR, 'served');
  fs.mkdirSync(path.join(served, 'scripts'), { recursive: true });
  const listAt = path.join(served, 'scripts', 'regression-rows.json');
  fs.writeFileSync(listAt, JSON.stringify({ rows: [] }));
  const s = await startRestServer({ board: board(), staticDir: served });
  try {
    const before = await patchWithVersion(s.baseUrl, 1, { column: 'done', by: 'ada', doneWithout: SAW, regression: PROVEN });
    assert.equal(before.status, 409, 'not yet listed in the served tree');
    // the deploy: the served tree's list now holds the row (as a symlink flip to a new release would), same process
    fs.writeFileSync(listAt, JSON.stringify({ rows: [{ file: PROVEN.file, rows: [PROVEN.row], cards: { [PROVEN.row]: 1 } }] }));
    const after = await patchWithVersion(s.baseUrl, 1, { column: 'done', by: 'ada', doneWithout: SAW, regression: PROVEN });
    assert.equal(after.status, 200, `the same server, no restart, now reads the new list: ${JSON.stringify(after.body)}`);
  } finally { await s.stop(); }
});
