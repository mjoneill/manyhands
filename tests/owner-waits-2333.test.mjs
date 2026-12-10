/**
 * #2333 — `owner-waits --person <key>`: the open waits on one person, the ones opened since a date, and whether a
 * SECOND seat wrote the "why only them" line for each.
 *
 * The rows below stub the board's graph endpoint with the row shape the real executor returns (compact ids such as
 * `person:ada`), and run the CLI as a user would. The stub does not check the SPARQL text, so a live run against a
 * real board is the other half of the evidence (recorded on the card). What these rows pin is the judgement the
 * script makes from the rows: a marker counts only at the start of a line, and only from a seat that is not the
 * blocker's opener; a read that failed or came back truncated is UNKNOWN, never a count.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'owner-waits.mjs');

// One row per (blocker, matching post). A blocker with no candidate post comes back once, with no post fields.
const ROWS = [
  { id: '101', t: '2026-12-05T10:00:00Z', by: 'person:bex', post: 'entity:p1', author: 'person:gizmo', text: 'why only him: the key is his.' },
  { id: '102', t: '2026-12-06T10:00:00Z', by: 'person:bex', post: 'entity:p2', author: 'person:bex', text: 'why only him: I opened it and I say so.' },
  { id: '103', t: '2026-12-07T10:00:00Z', by: 'person:gizmo', post: 'entity:p3', author: 'person:bex', text: 'We asked why only him: no answer yet.' },
  { id: '104', t: '2026-11-20T10:00:00Z', by: 'person:gizmo' },
  { id: '105', by: 'person:gizmo' },
  { id: '106', t: '2026-12-08T10:00:00Z', post: 'entity:p6', author: 'person:bex', text: '**Why only them:** a legal sign-off.' },
  { id: '107', t: '2026-12-08T11:00:00Z', by: 'person:bex', post: 'entity:p7', author: 'person:gizmo', text: 'context first\n> why only her: the account is hers' },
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

test('#2333 a second seat\'s line-start marker counts; the opener\'s own does not; a mid-sentence mention does not', async () => {
  const s = await stub(graphOK(ROWS));
  try {
    const r = await cli(['--person', 'ada', '--since', '2026-12-03', '--api', s.api, '--json']);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.deepEqual(row(r, '101').why, { status: 'yes', seat: 'gizmo', post: 'entity:p1' });
    assert.equal(row(r, '102').why.status, 'no', 'the opener explaining their own blocker is not a second seat');
    assert.equal(row(r, '103').why.status, 'no', 'the phrase inside a sentence is not the marker');
    assert.equal(row(r, '107').why.status, 'yes', 'a quoted line still starts the line');
  } finally { s.close(); }
});

test('#2333 --since splits the list: older waits are listed but not in the new set; an unknown opening date is said, not guessed', async () => {
  const s = await stub(graphOK(ROWS));
  try {
    const r = await cli(['--person', 'ada', '--since', '2026-12-03', '--api', s.api, '--json']);
    assert.equal(r.json.open, 7);
    assert.deepEqual(r.json.since.cards, ['101', '102', '103', '106', '107']);
    assert.equal(row(r, '104').new, false);
    assert.equal(row(r, '105').new, 'unknown', 'no openedAt: cannot say whether it is new');
    assert.deepEqual(r.json.since.unknownDate, ['105']);
  } finally { s.close(); }
});

test('#2333 a blocker with no recorded opener cannot have a SECOND seat: unknown, not yes', async () => {
  const s = await stub(graphOK(ROWS));
  try {
    const r = await cli(['--person', 'ada', '--since', '2026-12-03', '--api', s.api, '--json']);
    assert.equal(row(r, '106').why.status, 'unknown');
    assert.equal(r.json.since.withWhy, 2);
    assert.equal(r.json.since.withoutWhy, 2);
    assert.equal(r.json.since.whyUnknown, 1);
  } finally { s.close(); }
});

test('#2333 the person key is passed to the query and nothing else is named; a bad key is refused before any read', async () => {
  const s = await stub(graphOK([]));
  try {
    const ok = await cli(['--person', 'ada', '--api', s.api, '--json']);
    assert.equal(ok.code, 0);
    assert.match(JSON.parse(s.seen[0].body).query, /person:ada\b/);
    const bad = await cli(['--person', 'ada } UNION { ?x ?y ?z', '--api', s.api, '--json']);
    assert.equal(bad.code, 3);
    assert.equal(s.seen.length, 1, 'no request was made for the bad key');
  } finally { s.close(); }
});

test('#2333 a truncated read is unknown, never a count', async () => {
  const s = await stub(graphOK(ROWS.slice(0, 2), { truncated: true }));
  try {
    const r = await cli(['--person', 'ada', '--api', s.api, '--json']);
    assert.equal(r.code, 3);
    assert.equal(r.json.open, 'unknown');
    assert.match(r.json.why, /truncated/);
  } finally { s.close(); }
});

test('#2333 the board is down → unknown, exit 3', async () => {
  const s = await stub(graphOK([]));
  const api = s.api; s.close();
  await new Promise((r) => setTimeout(r, 50));
  const r = await cli(['--person', 'ada', '--api', api, '--json']);
  assert.equal(r.code, 3);
  assert.equal(r.json.open, 'unknown');
});

test('#2333 without --json: one line per wait, then a summary line that names the second-seat count', async () => {
  const s = await stub(graphOK(ROWS));
  try {
    const r = await cli(['--person', 'ada', '--since', '2026-12-03', '--api', s.api]);
    assert.equal(r.code, 0);
    const lines = r.stdout.trim().split('\n');
    assert.equal(lines.length, 7 + 1, r.stdout);
    assert.match(lines.at(-1), /7 open/);
    assert.match(lines.at(-1), /5 opened since 2026-12-03/);
    assert.match(lines.at(-1), /2 with a second seat's why/);
  } finally { s.close(); }
});

// ── Review of 1040a8a9: --since was compared as a STRING. An offset date or a non-ISO date gave a confident wrong
// answer (a "Dec 10 2026" since made every ISO openedAt compare false: 0 new, exit 0). Times are compared as times.
const TIME_ROWS = [
  { id: '201', t: '2026-12-10T05:00:00Z', by: 'person:bex' },   // before Chicago midnight (06:00Z)
  { id: '202', t: '2026-12-10T07:00:00Z', by: 'person:bex' },   // after it
  { id: '203', t: 'not a time', by: 'person:bex' },
];

test('#2333 --since with an offset is compared as a time, not as text', async () => {
  const s = await stub(graphOK(TIME_ROWS));
  try {
    const r = await cli(['--person', 'ada', '--since', '2026-12-10T00:00:00-06:00', '--api', s.api, '--json']);
    assert.equal(row(r, '201').new, false, r.stdout + r.stderr);
    assert.equal(row(r, '202').new, true);
    assert.equal(row(r, '203').new, 'unknown', 'an unparseable openedAt is unknown, never compared');
  } finally { s.close(); }
});

test('#2333 a non-ISO --since still compares by time: no confident zero', async () => {
  const s = await stub(graphOK(TIME_ROWS));
  try {
    const r = await cli(['--person', 'ada', '--since', 'Dec 1 2026', '--api', s.api, '--json']);
    assert.deepEqual(r.json?.since.cards, ['201', '202'], r.stdout + r.stderr);
  } finally { s.close(); }
});

test('#2333 the marker accepts the person key in place of him/her/them, and numbered or heading prefixes', async () => {
  const rows = [
    { id: '301', t: '2026-12-08T10:00:00Z', by: 'person:bex', post: 'entity:q1', author: 'person:gizmo', text: 'Why only Ada: the signing key is hers.' },
    { id: '302', t: '2026-12-08T10:00:00Z', by: 'person:bex', post: 'entity:q2', author: 'person:gizmo', text: '1. why only them: budget authority' },
    { id: '303', t: '2026-12-08T10:00:00Z', by: 'person:bex', post: 'entity:q3', author: 'person:gizmo', text: '### why only him: the account' },
    { id: '304', t: '2026-12-08T10:00:00Z', by: 'person:bex', post: 'entity:q4', author: 'person:gizmo', text: 'why only you: this is the person replying, not a reason' },
  ];
  const s = await stub(graphOK(rows));
  try {
    const r = await cli(['--person', 'ada', '--api', s.api, '--json']);
    assert.equal(row(r, '301').why.status, 'yes', r.stdout + r.stderr);
    assert.equal(row(r, '302').why.status, 'yes');
    assert.equal(row(r, '303').why.status, 'yes');
    assert.equal(row(r, '304').why.status, 'no');
  } finally { s.close(); }
});

test('#2333 a marker posted BEFORE this blocker opened (for an earlier wait on the card) does not count for it', async () => {
  const rows = [
    { id: '401', t: '2026-12-08T10:00:00Z', by: 'person:bex', post: 'entity:old', author: 'person:gizmo', created: '2026-12-01T10:00:00Z', text: 'why only him: an earlier wait' },
    { id: '402', t: '2026-12-08T10:00:00Z', by: 'person:bex', post: 'entity:new', author: 'person:gizmo', created: '2026-12-08T11:00:00Z', text: 'why only him: this wait' },
  ];
  const s = await stub(graphOK(rows));
  try {
    const r = await cli(['--person', 'ada', '--api', s.api, '--json']);
    assert.equal(row(r, '401').why.status, 'no', r.stdout + r.stderr);
    assert.equal(row(r, '402').why.status, 'yes');
  } finally { s.close(); }
});
