/**
 * #2798 — the owner's question asks what stops if the person never answers, and `owner-waits` reads the wait's OWN
 * note for a line starting `stops:` and names every open wait that does not have one.
 *
 * The question half runs against a scratch board (the real POST /api/cards + PATCH /api/cards path). The script half
 * stubs /api/graph with made-up rows, so no live board is needed: a stops: line in a comment is not the wait's note,
 * a stops: mention inside a sentence is not a line-start marker, --since still compares times (including the exact
 * boundary), and failed/truncated reads stay unknown with exit 3.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'owner-waits.mjs');

const OLD_QUESTION = 'Is this a real block because of safety, security, privacy, or clarity, or something the room should be able to resolve itself? Please weigh in.';
const APPENDED_QUESTION = 'First: does anything stop if they don\'t answer? If nothing does, take the wait off, without starting anything that still needs their permission.';
const QUESTION = `${OLD_QUESTION} ${APPENDED_QUESTION}`;

// ── the exact question on a scratch board ───────────────────────────────────
const ts = '2026-11-29T00:00:00.000Z';
const card = (shortId, extra = {}) => ({
  id: `c${shortId}`, shortId, title: `Card ${shortId}`, description: '', type: 'task', labels: [], assignees: [],
  column: 'backlog', order: shortId, createdAt: ts, updatedAt: ts, relationships: { relatedTo: [], blockedBy: [] },
  claimedBy: null, claimedAt: null, ...extra,
});
const postsOn = async (s, cardId) => {
  const r = await fetch(`${s.baseUrl}/api/conversations?attachedTo=${encodeURIComponent(cardId)}&limit=50`);
  const j = await r.json();
  const items = Array.isArray(j) ? j : (j.conversations || j.items || []);
  return items.filter((p) => p.author === 'board' && String(p.body).includes('is now waiting on'));
};
const settle = async (s, cardId, want, ms = 4000) => {
  const end = Date.now() + ms;
  let got = await postsOn(s, cardId);
  while (got.length < want && Date.now() < end) { await new Promise((r) => setTimeout(r, 50)); got = await postsOn(s, cardId); }
  return got;
};

test('#2798 the wait-opening post keeps the owner\'s question word for word and appends the stops question', async () => {
  const fix = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-waits-2798-'));
  const roster = path.join(fix, 'roster.json');
  fs.writeFileSync(roster, JSON.stringify({ seats: {
    hu: { name: 'Hu', glyph: 'h', color: '#c4a07c', kind: 'human' },
  } }));
  const s = await startRestServer({ board: makeBoardFixture({ cards: [card(1, { title: 'Restart the importer' })], nextShortId: 2 }), env: { SCRUM_ROSTER_FILE: roster } });
  try {
    const r = await fetch(`${s.baseUrl}/api/cards/1`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blockersUpsert: [{ person: 'hu', status: 'open', note: 'approve the restart' }], by: 'bo' }),
    });
    assert.equal(r.status, 200, await r.text());
    const got = await settle(s, 'c1', 1);
    assert.equal(got.length, 1, 'the opening posted once');
    const body = got[0].body;
    const at = body.indexOf('Is this a real block');
    assert.ok(at >= 0, `the question is in the post: ${body}`);
    assert.equal(body.slice(at, at + QUESTION.length), QUESTION, 'the old wording is exact and the new words follow it');
    assert.equal(body.slice(at + QUESTION.length), ' If it does need Hu: what do we recommend, and why?', 'nothing is inserted between the question and its follow-up');
  } finally {
    await s.stop();
    fs.rmSync(fix, { recursive: true, force: true });
  }
});

// ── owner-waits reads stops: from each wait's own note ──────────────────────
const ROWS = [
  { id: '501', t: '2026-12-08T10:00:00Z', by: 'person:bex', note: 'Ada owns the signing key.\nstops: the release stays blocked until she signs.', post: 'entity:p1', author: 'person:gizmo', text: 'why only her: she holds the key' },
  { id: '502', t: '2026-12-08T11:00:00Z', by: 'person:bex', note: 'Ada owns the signing key.\nNothing else is written here.', post: 'entity:p2', author: 'person:gizmo', text: 'why only her: she holds the key' },
  { id: '503', t: '2026-12-09T10:00:00Z', by: 'person:bex', note: 'This stops: nothing in particular.', post: 'entity:p3', text: 'stops: a comment is not the wait\'s own note' },
  { id: '504', t: '2026-12-09T11:00:00Z', by: 'person:bex' },
  { id: '505', t: '2026-12-10T10:00:00Z', by: 'person:bex', note: 'Context first\n> stops: the deploy must wait for approval' },
];

function stub(handler) {
  return new Promise((resolve) => {
    const seen = [];
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => { body += d; });
      req.on('end', () => { seen.push({ url: req.url, body }); handler(req, res, body); });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ api: `http://127.0.0.1:${srv.address().port}`, seen, close: () => srv.close() }));
  });
}
const graphOK = (rows, extra = {}) => (req, res) => {
  if (req.url !== '/api/graph' || req.method !== 'POST') { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ rows, returned: rows.length, truncated: false, ...extra }));
};
function cli(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args]);
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => { stdout += d; }); p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (code) => { let json = null; try { json = JSON.parse(stdout); } catch { /* asserted */ } resolve({ code, stdout, stderr, json }); });
  });
}
const row = (r, id) => r.json?.waits.find((w) => w.card === id);

test('#2798 made-up waits: a line starting stops: in the wait note counts; open waits missing it are listed', async () => {
  const s = await stub(graphOK(ROWS));
  try {
    const r = await cli(['--person', 'ada', '--api', s.api, '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const q = JSON.parse(s.seen[0].body).query;
    assert.match(q, /\?note\b/, 'the graph query asks for the blocker note');
    assert.match(q, /scrum:note\s+\?note/, 'from the blocker, not from a comment');
    assert.equal(row(r, '501').stops, true);
    assert.equal(row(r, '502').stops, false);
    assert.deepEqual(r.json.missingStops, ['502', '503', '504'], 'open waits with no stops: line are named, in card order');
    const h = await cli(['--person', 'ada', '--api', s.api]);
    assert.equal(h.code, 0, h.stdout + h.stderr);
    assert.match(h.stdout, /missing a stops: line: #502, #503, #504/);
  } finally { s.close(); }
});

test('#2798 no false positives: mid-sentence stops:, a comment stops:, and a note without the line do not count', async () => {
  const rows = [
    { id: '601', t: '2026-12-08T10:00:00Z', by: 'person:bex', note: 'The server stops: when the disk is full.' },
    { id: '602', t: '2026-12-08T10:00:00Z', by: 'person:bex', note: 'nothing here stops the clock without a colon' },
    { id: '603', t: '2026-12-08T10:00:00Z', by: 'person:bex', note: 'No own note line', post: 'entity:p603', author: 'person:gizmo', text: 'stops: this comment must not be scanned\nwhy only him: because' },
    { id: '604', t: '2026-12-08T10:00:00Z', by: 'person:bex', note: 'first line\nstops: the import cannot run' },
    { id: '605', t: '2026-12-08T10:00:00Z', by: 'person:bex', note: '**Stops:** wait for the key' },
    { id: '606', t: '2026-12-08T10:00:00Z', by: 'person:bex', note: 'unstoppable\nnot stops: never a marker' },
  ];
  const s = await stub(graphOK(rows));
  try {
    const r = await cli(['--person', 'ada', '--api', s.api, '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(row(r, '601').stops, false, 'the word stops: inside a sentence is not a line starting stops:');
    assert.equal(row(r, '602').stops, false);
    assert.equal(row(r, '603').stops, false, 'a comment on the card is not the wait\'s own note');
    assert.equal(row(r, '604').stops, true, 'a later line starting stops: counts');
    assert.equal(row(r, '605').stops, true, 'markdown emphasis around the marker is still the marker');
    assert.equal(row(r, '606').stops, false);
    assert.deepEqual(r.json.missingStops, ['601', '602', '603', '606']);
  } finally { s.close(); }
});

test('#2798 --since boundaries stay times, inclusive at the boundary, and missing stops: does not change --since', async () => {
  const rows = [
    { id: '701', t: '2026-12-10T00:00:00Z', by: 'person:bex', note: 'stops: release waits' },
    { id: '702', t: '2026-12-09T23:59:59.999Z', by: 'person:bex' },
    { id: '703', t: '2026-12-10T00:00:00.001Z', by: 'person:bex' },
    { id: '704', by: 'person:bex', note: 'stops: manual review' },
    { id: '705', t: 'not a time', by: 'person:bex' },
  ];
  const s = await stub(graphOK(rows));
  try {
    const r = await cli(['--person', 'ada', '--since', '2026-12-10T00:00:00Z', '--api', s.api, '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(row(r, '701').new, true, 'the exact instant counts as since');
    assert.equal(row(r, '702').new, false, 'one millisecond before is before');
    assert.equal(row(r, '703').new, true, 'one millisecond after is after');
    assert.equal(row(r, '704').new, 'unknown', 'no opening date is unknown');
    assert.equal(row(r, '705').new, 'unknown', 'an unparseable opening date is unknown');
    assert.deepEqual(r.json.since.cards, ['701', '703']);
    assert.deepEqual(r.json.since.unknownDate, ['704', '705']);
    assert.deepEqual(r.json.missingStops, ['702', '703', '705'], 'missing stops is over all open waits, not only new ones');
  } finally { s.close(); }
});

test('#2798 two waits on one card with the same opening time and opener stay separate and each is judged on its own note', async () => {
  const t = '2026-12-12T10:00:00Z';
  const rowsFor = (firstNote, secondNote) => [
    { b: 'entity:b801a', id: '801', t, by: 'person:bex', note: firstNote, post: 'entity:p801', author: 'person:gizmo', text: 'why only him: the first wait' },
    { b: 'entity:b801b', id: '801', t, by: 'person:bex', note: secondNote },
  ];
  const cases = [
    ['neither', undefined, undefined, false, false, ['801', '801']],
    ['first only', 'stops: the first wait blocks the release', undefined, true, false, ['801']],
    ['second only', undefined, 'stops: the second wait blocks the release', false, true, ['801']],
  ];
  for (const [label, firstNote, secondNote, wantFirst, wantSecond, wantMissing] of cases) {
    const s = await stub(graphOK(rowsFor(firstNote, secondNote)));
    try {
      const r = await cli(['--person', 'ada', '--api', s.api, '--json']);
      assert.equal(r.code, 0, `${label}: ${r.stdout}${r.stderr}`);
      const q = JSON.parse(s.seen[0].body).query;
      assert.match(q, /SELECT\s+\?b\b/, 'the graph query selects the blocker identity');
      assert.equal(r.json.open, 2, `${label}: both waits are counted`);
      assert.equal(r.json.waits.length, 2, `${label}: one wait per actual blocker, not one per card/time/opener`);
      const first = r.json.waits.find((w) => w.why.status === 'yes');
      const second = r.json.waits.find((w) => w.why.status === 'no');
      assert.ok(first && second, `${label}: both waits are present`);
      for (const w of [first, second]) {
        assert.equal(w.card, '801');
        assert.equal(w.openedAt, t);
        assert.equal(w.openedBy, 'bex');
      }
      assert.equal(first.stops, wantFirst, `${label}: the first wait's own stops line decides it`);
      assert.equal(second.stops, wantSecond, `${label}: the second wait's own stops line decides it`);
      assert.deepEqual(r.json.missingStops, wantMissing, `${label}: every missing wait is listed`);
      const h = await cli(['--person', 'ada', '--api', s.api]);
      assert.equal(h.code, 0, `${label}: ${h.stdout}${h.stderr}`);
      assert.equal(h.stdout.trim().split('\n').length, 3, `${label}: two wait lines and a summary`);
      if (wantMissing.length === 2) assert.match(h.stdout, /2 missing a stops: line: #801, #801/);
      else assert.match(h.stdout, /1 missing a stops: line: #801/);
    } finally { s.close(); }
  }
});

test('#2798 joined comments do not duplicate the wait row or its missing-stops listing', async () => {
  const t = '2026-12-13T10:00:00Z';
  const rows = [
    { b: 'entity:b802', id: '802', t, by: 'person:bex', note: 'no stops line here', post: 'entity:p1', author: 'person:gizmo', created: '2026-12-13T11:00:00Z', text: 'why only him: first comment' },
    { b: 'entity:b802', id: '802', t, by: 'person:bex', note: 'no stops line here', post: 'entity:p2', author: 'person:other', created: '2026-12-13T12:00:00Z', text: 'why only him: second comment' },
  ];
  const s = await stub(graphOK(rows));
  try {
    const r = await cli(['--person', 'ada', '--api', s.api, '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.equal(r.json.open, 1);
    assert.equal(r.json.waits.length, 1, 'two joined comments on one blocker are still one wait');
    assert.deepEqual(r.json.missingStops, ['802'], 'the wait is listed once');
    assert.deepEqual(row(r, '802').why, { status: 'yes', seat: 'gizmo', post: 'entity:p1' });
  } finally { s.close(); }
});

test('#2798 a stops marker with no substantive text on its own line does not count; **Stops:** wait for the key does', async () => {
  const t = '2026-12-14T10:00:00Z';
  const rows = [
    { id: '901', t, by: 'person:bex', note: 'stops:' },
    { id: '902', t, by: 'person:bex', note: 'stops:   ' },
    { id: '903', t, by: 'person:bex', note: '**Stops:**' },
    { id: '904', t, by: 'person:bex', note: '**Stops:**   ' },
    { id: '905', t, by: 'person:bex', note: 'stops: *' },
    { id: '906', t, by: 'person:bex', note: 'stops:\nrelease waits for review' },
    { id: '907', t, by: 'person:bex', note: 'context\nstops:   \nmore context' },
    { id: '908', t, by: 'person:bex', note: '**Stops:**\nwait for the key on the next line' },
    { id: '909', t, by: 'person:bex', note: '**Stops:** wait for the key' },
    { id: '910', t, by: 'person:bex', note: '  stops:  release waits  ' },
    { id: '911', t, by: 'person:bex', note: 'context first\n\tStops:\twait for the key\nmore' },
    { id: '912', t, by: 'person:bex', note: 'stops: \t\r\nmore context' },
  ];
  const s = await stub(graphOK(rows));
  try {
    const r = await cli(['--person', 'ada', '--api', s.api, '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    for (const id of ['901', '902', '903', '904', '905', '906', '907', '908', '912']) {
      assert.equal(row(r, id).stops, false, `#${id}: a marker with no substantive text on its own line does not count`);
    }
    for (const id of ['909', '910', '911']) {
      assert.equal(row(r, id).stops, true, `#${id}: substantive text on the marker line counts`);
    }
    assert.deepEqual(r.json.missingStops, ['901', '902', '903', '904', '905', '906', '907', '908', '912']);
  } finally { s.close(); }
});

test('#2798 read errors stay unknown with exit 3: HTTP error, malformed JSON, truncated read, bad since', async () => {
  const httpErr = await stub((req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"down"}'); });
  try {
    const r = await cli(['--person', 'ada', '--api', httpErr.api, '--json']);
    assert.equal(r.code, 3);
    assert.equal(r.json.open, 'unknown');
    assert.match(r.json.why, /HTTP 500/);
  } finally { httpErr.close(); }

  const badJson = await stub((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{not json'); });
  try {
    const r = await cli(['--person', 'ada', '--api', badJson.api, '--json']);
    assert.equal(r.code, 3);
    assert.equal(r.json.open, 'unknown');
    assert.match(r.json.why, /graph read failed/);
  } finally { badJson.close(); }

  const trunc = await stub(graphOK(ROWS.slice(0, 2), { truncated: true }));
  try {
    const r = await cli(['--person', 'ada', '--api', trunc.api, '--json']);
    assert.equal(r.code, 3);
    assert.equal(r.json.open, 'unknown');
    assert.match(r.json.why, /truncated/);
  } finally { trunc.close(); }

  const ok = await stub(graphOK([]));
  try {
    const r = await cli(['--person', 'ada', '--since', 'not a date', '--api', ok.api, '--json']);
    assert.equal(r.code, 3);
    assert.equal(r.json.open, 'unknown');
    assert.match(r.json.why, /not a date/);
    assert.equal(ok.seen.length, 0, 'a bad --since refused before any read');
  } finally { ok.close(); }
});
