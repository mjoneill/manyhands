/**
 * #2153 — an answer posted on a card counts in the very next /api/checks read, cached or not.
 *
 * The checks cache is reused while `_graphGeneration` is unchanged, and only the document save (writeBoard) moved it. On
 * the graph path production runs (the conversations unit on), a post commits in the executor and never passes through
 * writeBoard after its commit, so a cached pass kept listing a wait someone had just answered, for up to 60 s (measured
 * 2026-11-30 08:54Z: a plain read said 11, `fresh=1` said 7). PO decision on the card: the post write invalidates the
 * cache, whatever else the investigation finds.
 *
 * ROWS:
 *   R1  (production's settings: the document off, every unit on, every read from the executor) open a wait on a human, read the checks without `fresh` until two consecutive reads agree (that pair is served
 *       from the cache: the CONTROL that the cache is really in play; the board's own units may write in between, #2158), answer on the card, read again without `fresh`: the card
 *       is gone and a new pass ran
 *   R2  (document path) the same sequence; the document save already moved the generation, and this row keeps it so
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HAVE_PY } from './helpers/graph-executor-proc.mjs';
import { wholeBoardWorld, WB_DATASET } from './helpers/whole-board-1645.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { BOOKKEEPING_GRAPH } from '../core/graph-vocab.mjs';

const FIX = fs.mkdtempSync(path.join(os.tmpdir(), 'checks-post-2153-'));
const ROSTER = path.join(FIX, 'roster.json');
fs.writeFileSync(ROSTER, JSON.stringify({ seats: {
  hu: { name: 'Hu', glyph: 'h', color: '#c4a07c', kind: 'human' },
  bo: { name: 'Bo', glyph: 'b', color: '#7cc4c4' },
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' },
  board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' },
} }));
process.on('exit', () => fs.rmSync(FIX, { recursive: true, force: true }));
const ENV = { SCRUM_ROSTER_FILE: ROSTER };

const ts = '2026-11-29T00:00:00.000Z';
const card = (shortId) => ({
  id: `c${shortId}`, shortId, title: `Card ${shortId}`, description: '', type: 'task', labels: [], assignees: [],
  column: 'backlog', order: shortId, createdAt: ts, updatedAt: ts, relationships: { relatedTo: [], blockedBy: [] },
  claimedBy: null, claimedAt: null,
});
const openWait = (s, shortId) => fetch(`${s.baseUrl}/api/cards/${shortId}`, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ blockersUpsert: [{ person: 'hu', status: 'open', kind: 'decision', note: 'pick one' }], by: 'bo' }),
}).then(async (r) => assert.equal(r.status, 200, JSON.stringify(await r.json()).slice(0, 300)));
const boardAskOn = async (s, cardId, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const j = await (await fetch(`${s.baseUrl}/api/conversations?attachedTo=${encodeURIComponent(cardId)}&limit=50`)).json();
    const items = Array.isArray(j) ? j : (j.conversations || j.items || []);
    if (items.some((p) => p.author === 'board')) return;
    if (Date.now() > end) assert.fail('the board\'s on-open ask never landed on the card');
    await new Promise((r) => setTimeout(r, 100));
  }
};
/** a PLAIN read: no `fresh`, so the cache answers whenever it is allowed to */
const plain = async (s) => {
  const r = await fetch(`${s.baseUrl}/api/checks`);
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body).slice(0, 300));
  const c = (body.standing || []).find((x) => x.id === 'unanswered-human-wait');
  assert.ok(c, 'the check is listed');
  assert.equal(c.error, undefined, `the check ran: ${c.error}`);
  return { cards: c.rows.map((x) => x.card).sort(), passes: body.passes };
};
const answer = (s, cardId) => fetch(`${s.baseUrl}/api/conversations`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ author: 'ada', body: 'the room can decide this one: clearing', attachedTo: cardId }),
}).then((r) => assert.equal(r.status, 201));

async function sequence(s, cardId) {
  await openWait(s, 1);
  await boardAskOn(s, cardId);
  const a = await plain(s);
  assert.deepEqual(a.cards, ['1'], 'the open wait is listed');
  assert.equal(typeof a.passes, 'number', 'the payload counts its passes');
  // CONTROL: the cache is really in play. The board's own units write in the background on the production settings (a
  // delivery offer, a logborn row), and any write rightly moves the generation, so a single re-read can see a new pass
  // (#2158: CI read 2 where 1 was expected). Read until two consecutive plain reads agree: that pair is a cached pass.
  let prev = a, cached = null;
  for (let i = 0; i < 20 && !cached; i++) {
    const n = await plain(s);
    if (n.passes === prev.passes) cached = n; else prev = n;
  }
  assert.ok(cached, `CONTROL: two consecutive plain reads agreed on a cached pass within 20 reads (last passes ${prev.passes})`);
  assert.deepEqual(cached.cards, ['1'], 'the cached pass still lists the open wait');
  await answer(s, cardId);
  const c = await plain(s);
  assert.deepEqual(c.cards, [], 'the answer counts in the very next plain read');
  assert.ok(c.passes > cached.passes, 'a new pass ran: the post invalidated the cache');
}

// PRODUCTION'S SETTINGS (com.scrumboard.rest): every unit on, every read from the executor, and the document OFF. With the
// document off a post is executor-owned end to end: no document save runs anywhere in its path, which is the case that
// went stale. (With the document on, the post-number reservation saves the document BEFORE the commit, which moves the
// generation and hides the defect from a test.) The world is #1787's: build the whole board, seed the post-number
// allocator and the card reference index, take the document away, and start REST with it off.
const UNITS = { SCRUM_GRAPH_UNIT_CARDS: '1', SCRUM_GRAPH_UNIT_COLUMNS: '1', SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_LOGBORN: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' };
const SOURCES = { SCRUM_GRAPH_QUERY_SOURCE: 'executor', SCRUM_GRAPH_READY_SOURCE: 'executor', SCRUM_GRAPH_CHECKS_SOURCE: 'executor', SCRUM_GRAPH_NEIGHBORS_SOURCE: 'executor' };
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const BACKFILL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'card-ref-index-1744.mjs');
const runNode = (args) => new Promise((resolve) => {
  const p = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  const timer = setTimeout(() => p.kill('SIGKILL'), 180000);
  p.on('close', (status) => { clearTimeout(timer); resolve({ status, out, err }); });
});
async function documentOffWorld(body) {
  const w = await wholeBoardWorld({ env: { ...ENV, ...UNITS, ...SOURCES } });
  const kept = fs.readFileSync(w.boardFile);
  await w.rest.stop(); fs.writeFileSync(w.boardFile, kept);   // the harness unlinks the board file on stop
  const gc = createGraphClient({ baseUrl: w.exec.baseUrl, expectedDatasetId: WB_DATASET, timeoutMs: 30000, label: 'checks-post-2153' });
  let rest = null;
  try {
    const sq = await gc.query(`SELECT ?n WHERE { { ?s ?p ?n } UNION { GRAPH ?g { ?s ?p ?n } } FILTER(STRENDS(STR(?p), "/postSeq") || STRENDS(STR(?p), "#postSeq")) }`);
    assert.ok(sq.ok, `PRECONDITION: the executor answered (${sq.reason})`);
    const seqs = sq.rows.map((r) => Number(r.n.value)).filter(Number.isSafeInteger);
    const epoch = (/"postSeqEpoch"\s*:\s*"([^"]+)"/.exec(kept.toString('utf8')) || [])[1] || 'e-checks-2153';
    const ep = (await (await fetch(`${w.exec.baseUrl}/health`)).json()).epoch;
    const seed = await fetch(`${w.exec.baseUrl}/update`, { method: 'POST', headers: { 'x-op-id': `urn:ex:op/test/checks-2153-allocator-${process.pid}-${Date.now()}`, 'x-epoch': String(ep) }, body: `INSERT DATA { GRAPH <${BOOKKEEPING_GRAPH}> { <urn:ex:postseq/allocator> a <urn:ex:postseq/Allocator> ; <urn:ex:postseq/postSeqEpoch> ${JSON.stringify(epoch)} ; <urn:ex:postseq/nextPostSeq> "${Math.max(0, ...seqs) + 1}"^^<${XSD}integer> ; <urn:ex:postseq/version> "1"^^<${XSD}integer> . } }` });
    assert.equal(seed.status, 200, `PRECONDITION: the allocator is seeded (${await seed.text()})`);
    const b = await runNode([BACKFILL, '--executor', w.exec.baseUrl, '--dataset', WB_DATASET, '--backfill']);
    assert.equal(b.status, 0, `PRECONDITION: the reference index is backfilled (exit ${b.status}: ${(b.err || b.out).slice(-300)})`);
    fs.chmodSync(w.boardFile, 0o000);
    rest = await startRestServer({ boardFile: w.boardFile, env: { SCRUM_GRAPH_DATASET_ID: WB_DATASET, SCRUM_GRAPH_EXECUTOR_URL: w.exec.baseUrl, ...ENV, ...UNITS, ...SOURCES, SCRUM_BOARD_DOCUMENT: 'off' } });
    await body(rest);
  } finally {
    if (rest) await rest.stop().catch(() => {});
    try { fs.chmodSync(w.boardFile, 0o644); } catch { /* gone */ }
    await w.stop();
  }
}

test('#2153 R1 on the production settings (document off, every unit on, executor reads), a post on a card invalidates the cached checks', { skip: HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)', timeout: 300000 }, async () => {
  await documentOffWorld((rest) => sequence(rest, 'uuid-1'));
});

test('#2153 R2 on the document path, a post on a card invalidates the cached checks', { timeout: 120000 }, async () => {
  const s = await startRestServer({ board: makeBoardFixture({ cards: [card(1)], nextShortId: 2 }), env: ENV });
  try { await sequence(s, 'c1'); } finally { await s.stop(); }
});
