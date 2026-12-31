/**
 * #1762 S3 — `/api/changes` reads card history from the GRAPH once a valid frontier F exists. Black-box, rows first, part 1.
 *
 * ROW AUTHOR's rows for the builder's change (server.js handleChanges / core/changes-log-query.mjs), written to the "S3 CONTRACT v2" and its
 * v2.1 corrections on #1762 (sections 1 to 3). Every row is a REAL REST server over a REAL executor (the whole-board world), a hand-built event
 * log projected by the REAL projector, and the backfill's facts and F PLANTED with raw /update (so these rows do not depend on the backfill
 * script). Nothing here imports the builder's code.
 *
 * ONE world is built once and shared: F is read per request, so each row plants its own F (after deleting any other) and nothing is restarted.
 *
 *   CH0  CONTROL, no F: today's envelope exactly — the keys, the values (titles come from the log), totals, covers, the chg3 cursor
 *        (green on main by design: this is "byte-for-byte today")
 *   CH1  a VALID F: the card rows come from the GRAPH: exact keys {kind,op,seq,id,shortId,title,column,by,at,holder,graph}, seq = N, graph = null,
 *        title = null on every row, column from columnAfter, `at` from logRecordedAt, the envelope's other keys unchanged
 *   CH2  holder is the holder BEFORE the write: scrum:none -> null, a person -> the seat, scrum:unknown -> null with "holder" listed in `unknown`
 *   CH3  a pre-F refusal keeps its reason and status, is served as op "refused", and names what the graph never held (route, request, response,
 *        rule) in `unknown`
 *   CH4  a BACKDATED event (occurred before the cutoff, recorded after it) is in a `since` window by its RECORDED time, from the graph
 *   CH10 (v2.3) five non-card kinds are served from the graph with the same {kind,op,id,shortId,by,at} as the log path, as instants
 *   CH5  no row twice and none missing across the log/graph boundary
 *   CH6  F is VALID or the request is refused, with no log fallback and no cursor: every missing field, a duplicated value, a wrong datatype, an
 *        out-of-range logSeq, an invalid recordedAt, a commitSeq beyond the marker's, a non-hex incarnation, F also in the default graph
 *        -> 503 HISTORY_FRONTIER_INVALID; another epoch or incarnation than the marker's -> 503 HISTORY_FRONTIER_STORE_MISMATCH
 *   CH7  an invalid F is refused even when the window holds no rows (a store with literally no activity rows is not built here)
 *   CH8  tokens: a chg3 minted BEFORE F is answered across F; a forward log half beyond F.logSeq is 409 CURSOR_BEYOND_FRONTIER; the backward
 *        sentinel cardsLog = F.logSeq + 1 is LEGAL (the forward rule must not reject it)
 *   CH11 after F, each card write (create, move, claim, edit, release, delete) is a NATIVE graph row: seq null, graph {opId,commitSeq,version,part,nativeOp},
 *        op mapped, holder before the write, title null, each exactly once; a delete needs no live entity; default latest-per-entity vs history:true
 *   CH14 a multi-part commit is served WHOLE past the page limit (parts in order, `oversizedCommit`, `returned` above the limit)
 *   CH17 a KNOWN lane keeps its cursor when F appears, and /api/changes reads with F present never move it (a control: S3 changes no lane)
 *   CH18 a write that lands between the page's reads never yields a MIXED answer (one snapshot, or a 503); CH19 a post-F S2 refusal record is served, two of one
 *         entity are two rows; CH20 a receipt and its native activity are ONE row; CH21 the `since` cutoff compares the full instant; CH22 a frontierLogSeq past the
 *         safe integers, and a marker with no commitSeq or two, are refused 503 (a marker fault: HISTORY_FRONTIER_INVALID or GRAPH_EXECUTOR_UNAVAILABLE, not pinned); CH25 a post keeps its payload and redaction with F on; CH27 and its backward paging; CH26 no F and a malformed marker term (type, datatype, range, incarnation syntax) is refused like CH24; CH28 F has ONE shape: the five history fields are required here too (missing or malformed: 503 HISTORY_FRONTIER_INVALID), and the reader does not walk the tree; CH24 no F and an unreadable or malformed store marker is a 503 GRAPH_EXECUTOR_UNAVAILABLE, never a log-only answer; CH23 the F read failing after the cards guard passed is
 *         503 GRAPH_EXECUTOR_UNAVAILABLE (CH18-CH22 are the integration review's reproductions at e32b0c2; CH9 now runs LAST because it kills the executor)
 *   CH16 reproject: derived, history-only (never latest, not counted by default; op update / nativeOp reproject with history:true, counted)
 *   CH15 walking backward: every native row exactly once, no commit split across pages, whatever lands while it walks
 *   CH12 the no-log-access recorder: an F-present request opens nothing under the event-log dir; positive control: the no-F request does, and nothing reads it in the background
 *   CH13 F + the conversations unit OFF is 503 HISTORY_CONFIG_UNSUPPORTED (and no F + OFF is today's behaviour)
 *   CH9  the executor unreachable is a 503 (CARDS_UNAVAILABLE today, GRAPH_EXECUTOR_UNAVAILABLE in the contract), never a log-only answer
 *
 * ── NOT IN THIS FILE (part 2, and why) ─────────────────────────────────────────────────────────────────────────────────────────
 *   native post-F rows and the (opId,part) dedupe; whole-commit paging and oversizedCommit; latest-per-entity with reproject; column and
 *   collection rows; F + conversations OFF -> HISTORY_CONFIG_UNSUPPORTED; the no-log-access recorder with its positive control. They need
 *   REST writes under SCRUM_HISTORY_NATIVE or a second world shape, and the v2.2 pin on which nodes carry logRecordedAt is still open.
 *
 * ── Assumptions, each one line to correct ─────────────────────────────────────────────────────────────────────────────────────
 *   A1  facts planted on the seq-nodes are exactly what the backfill writes (columnAfter, holderAtWrite, logRecordedAt); the refused node gets only
 *       logRecordedAt, and the 503 body carries `code`. The rows do not assert WHICH field a HISTORY_FRONTIER_INVALID names.
 *   A2  a refused pre-F row's `shortId` is null when the event had none, with "shortId" in `unknown`.
 *   A3  the executor-unreachable case is already a 503 today when the graph units are on, so CH9 is a control, not a RED row. Its CODE is the open point: today the
 *       route-level cards guard answers CARDS_UNAVAILABLE first; contract v2 says GRAPH_EXECUTOR_UNAVAILABLE. CH9 accepts both and asserts the rest.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HAVE_PY, PY, killExecutor } from './helpers/graph-executor-proc.mjs';
import { wholeBoardWorld, WB_DATASET } from './helpers/whole-board-1645.mjs';
import { startRestServer } from './helpers/harness.mjs';
import { certifier } from './helpers/history-certify-1762.mjs';
import { mintToken, hashToken } from '../core/credentials.mjs';
import { WRITE_PROTOCOL, WRITE_PROTOCOL_HEADER, createGraphClient } from '../core/graph-client.mjs';

const T = { skip: HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY} (a skip is not a pass)`, timeout: 240000 };
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RS = 'https://scrumboard.local/ns#', PROV = 'http://www.w3.org/ns/prov#', XSD = 'http://www.w3.org/2001/XMLSchema#';
const ACT = 'https://scrumboard.local/activity/', PERSON = 'https://scrumboard.local/person/';
const BK = 'urn:scrum:bookkeeping:executor', FR = 'urn:ex:history/frontier';
const COLUMN_AFTER = `${RS}columnAfter`, HOLDER = `${RS}holderAtWrite`, LOGAT = `${RS}logRecordedAt`;
const NONE = `${RS}none`, UNKNOWN = `${RS}unknown`;
const node = (seq) => `${ACT}seq-${seq}`;
const FP = { logSeq: 'urn:ex:frontierLogSeq', commitSeq: 'urn:ex:frontierCommitSeq', recordedAt: 'urn:ex:frontierRecordedAt', epoch: 'urn:ex:frontierEpoch', incarnation: 'urn:ex:frontierIncarnation' };

const UNITS = { SCRUM_GRAPH_UNIT_CARDS: '1', SCRUM_GRAPH_UNIT_COLUMNS: '1', SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_LOGBORN: '1', SCRUM_GRAPH_UNIT_SMALLKINDS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1' };
const SOURCES = { SCRUM_GRAPH_QUERY_SOURCE: 'executor', SCRUM_GRAPH_READY_SOURCE: 'executor', SCRUM_GRAPH_CHECKS_SOURCE: 'executor', SCRUM_GRAPH_NEIGHBORS_SOURCE: 'executor' };

// ── the hand-built log ──
const cardEv = (seq, op, id, shortId, state, at, extra = {}) => ({ seq, op, actor: 'ada', recorded_at: at, ...extra, entity: { kind: 'card', id, shortId }, state: { id, shortId, ...state } });
const T0 = (n) => `2026-10-20T10:${String(n).padStart(2, '0')}:00.000Z`;
const EVENTS = [
  cardEv(1, 'create', 'uuid-a', 101, { column: 'backlog', claimedBy: null, title: 'Title one' }, T0(1)),
  cardEv(2, 'update', 'uuid-a', 101, { column: 'in-progress', claimedBy: 'ada', title: 'Title one' }, T0(2)),
  cardEv(3, 'create', 'uuid-b', 102, { column: 'planned', claimedBy: null, title: 'Title two' }, T0(3)),
  cardEv(4, 'update', 'uuid-a', 101, { column: 'done', claimedBy: 'ada', title: 'Title one' }, T0(4)),
  cardEv(5, 'delete', 'uuid-b', 102, { column: 'planned', claimedBy: null, title: 'Title two' }, T0(5)),
  { seq: 6, op: 'refused', actor: 'ada', recorded_at: T0(6), entity: { kind: 'card', id: 'uuid-c' }, state: null, reason: 'REFUSED-REASON-FIXTURE', status: 409 },
  cardEv(7, 'update', 'uuid-e', 105, { column: 'backlog', claimedBy: 'ada', title: 'Title five' }, T0(7)),          // no earlier event: the holder before is UNKNOWN
  cardEv(8, 'update', 'uuid-d', 104, { column: 'review', claimedBy: null, title: 'Title four' }, '2026-10-26T12:00:00.000Z', { occurred_at: '2026-10-20T08:00:00.000Z' }),   // BACKDATED
  // five NON-CARD kinds (contract v2.3: today's log path puts every non-conversation kind in the cards bucket, so S3 must serve them from the graph too)
  ...['delivery', 'board-meta', 'model-call', 'memory', 'seat-state'].map((kind, i) => ({
    seq: 9 + i, op: 'create', actor: i === 3 ? 'bob' : 'ada', recorded_at: T0(9 + i), ...(i === 2 ? { occurred_at: '2026-10-20T07:00:00.000Z' } : {}),
    entity: { kind, id: `${kind}-1` }, state: { id: `${kind}-1`, title: `Event-time title of ${kind}` },   // the log path serves this title; a graph row must not
  })),
];
const NONCARD_SEQS = [9, 10, 11, 12, 13];
const K = EVENTS.length;
/** what the backfill's facts say per card seq-node (the holder is BEFORE the write) */
const FACTS = { 1: ['backlog', NONE], 2: ['in-progress', NONE], 3: ['planned', NONE], 4: ['done', `${PERSON}ada`], 5: ['planned', NONE], 7: ['backlog', UNKNOWN], 8: ['review', NONE] };
const SINCE_ALL = encodeURIComponent('2026-10-20T10:01:00.000Z');
const ROW_KEYS = ['at', 'by', 'column', 'graph', 'holder', 'id', 'kind', 'op', 'seq', 'shortId', 'title'];
const instant = (s) => Date.parse(s);

// ── the world, built once ──
let W = null;
const owned = { dirs: [], files: [] };
const runNode = (args) => new Promise((resolve) => {
  const p = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; });
  p.on('close', (status) => resolve({ status, out, err }));
});

async function build() {
  const w = await wholeBoardWorld({ env: { ...UNITS, ...SOURCES } });
  const kept = fs.readFileSync(w.boardFile); await w.rest.stop(); fs.writeFileSync(w.boardFile, kept);
  const evdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch1762-events-')); owned.dirs.push(evdir);
  fs.writeFileSync(path.join(evdir, 'events-2026-10-20.jsonl'), `${EVENTS.map((e) => JSON.stringify(e)).join('\n')}\n`);
  const p = await runNode(['scripts/activity-projector.mjs', '--log', evdir, '--executor', w.exec.baseUrl, '--once']);
  assert.equal(p.status, 0, `PRECONDITION: the real projector projected the hand-built log (exit ${p.status}: ${(p.err || p.out).slice(-300)})`);
  const health0 = await (await fetch(`${w.exec.baseUrl}/health`)).json();
  const update = async (sparql) => {
    const r = await fetch(`${w.exec.baseUrl}/update`, { method: 'POST', headers: { 'content-type': 'application/sparql-update', 'x-op-id': `urn:ex:op/test/ch1762/${crypto.randomUUID()}`, 'x-epoch': String(health0.epoch), [WRITE_PROTOCOL_HEADER]: WRITE_PROTOCOL }, body: sparql });
    assert.equal(r.status, 200, `a planted update applied (${r.status} ${(await r.text()).slice(0, 200)})`);
  };
  const q = async (sparql) => {
    const r = await fetch(`${w.exec.baseUrl}/query`, { method: 'POST', headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: sparql });
    assert.equal(r.status, 200, `the executor answered the query (${r.status})`);
    return (await r.json()).results.bindings;
  };
  // the facts the backfill writes, planted: columnAfter + holderAtWrite + logRecordedAt on card nodes; the refused node gets logRecordedAt only
  const lines = [];
  for (const [seq, [col, holder]] of Object.entries(FACTS)) {
    lines.push(`<${node(seq)}> <${COLUMN_AFTER}> ${JSON.stringify(col)} .`, `<${node(seq)}> <${HOLDER}> <${holder}> .`);
  }
  for (const e of EVENTS) lines.push(`<${node(e.seq)}> <${LOGAT}> "${e.recorded_at}"^^<${XSD}dateTime> .`);
  await update(`INSERT DATA { ${lines.join('\n')} }`);
  // the REST preconditions the whole-board world needs when the document is unreadable (the S2 world's steps)
  const ep = health0.epoch;
  const alloc = await fetch(`${w.exec.baseUrl}/update`, { method: 'POST', headers: { 'x-op-id': `urn:ex:op/test/ch1762-allocator-${process.pid}`, 'x-epoch': String(ep) }, body: `INSERT DATA { GRAPH <${BK}> { <urn:ex:postseq/allocator> a <urn:ex:postseq/Allocator> ; <urn:ex:postseq/postSeqEpoch> "e-ch1762" ; <urn:ex:postseq/nextPostSeq> "3"^^<${XSD}integer> ; <urn:ex:postseq/version> "1"^^<${XSD}integer> . } }` });
  assert.equal(alloc.status, 200, `PRECONDITION: the allocator is seeded (${await alloc.text()})`);
  const idx = await runNode(['scripts/card-ref-index-1744.mjs', '--executor', w.exec.baseUrl, '--dataset', WB_DATASET, '--backfill']);
  assert.equal(idx.status, 0, `PRECONDITION: the reference index is backfilled (exit ${idx.status}: ${(idx.err || idx.out).slice(-300)})`);
  fs.chmodSync(w.boardFile, 0o000);
  const TOK = mintToken();
  const tokens = path.join(os.tmpdir(), `ch1762-tokens-${process.pid}.json`); owned.files.push(tokens);
  const at = (h) => new Date(Date.now() + h * 3600_000).toISOString();
  fs.writeFileSync(tokens, JSON.stringify({ seats: { ada: { credentials: [{ tokenHash: hashToken(TOK), scope: 'admin', issuedAt: at(-1), expiresAt: at(24) }] } } }));
  const roster = path.join(os.tmpdir(), `ch1762-roster-${process.pid}.json`); owned.files.push(roster);
  fs.writeFileSync(roster, JSON.stringify({ seats: { ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' }, bob: { name: 'Bob', glyph: 'b', color: '#a07cc4' } } }));
  // #2274 — no seat's inbox here: that job writes delivery rows for posts every ten seconds, and one burst of them inside a test failed CH15 and CH16 on CI
  const baseEnv = { SCRUM_SEAT_INBOX: '0', SCRUM_GRAPH_DATASET_ID: WB_DATASET, SCRUM_GRAPH_EXECUTOR_URL: w.exec.baseUrl, SCRUM_ROSTER_FILE: roster, ...UNITS, ...SOURCES, SCRUM_BOARD_DOCUMENT: 'off', SCRUM_SEAT_TOKENS: tokens, SCRUM_AUTH: 'required', SCRUM_EVENT_LOG_DIR: evdir, SCRUM_HISTORY_NATIVE: '1' };
  const rest = await startRestServer({ boardFile: w.boardFile, env: baseEnv });
  /** #2274 — a page read twice while the store moved answers 503 "ask again" (CH18 allows that refusal). A write can still be landing from the
   *  lines above a read, and on a slow machine that failed CH17 and CH16 on CI. So a read here asks again, as the answer says, at most four
   *  times; a board that never settles is still refused. `once` is the first answer, whatever it is. */
  const MOVED = /the store moved while this answer was being read/;
  const reader = (baseUrl) => async (u, { once = false } = {}) => {
    for (let i = 0; ; i++) {
      const r = await fetch(`${baseUrl}${u}`, { headers: { authorization: `Bearer ${TOK}` }, signal: AbortSignal.timeout(60000) });
      const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
      if (once || i === 4 || !(r.status === 503 && MOVED.test(json?.error ?? ''))) return { status: r.status, text, json };
      await new Promise((res) => setTimeout(res, 250));
    }
  };
  /** a SECOND REST over the same executor (own log-dir copy, a recorder, a unit switched off...): `over` replaces env entries */
  // the harness's stop() UNLINKS the board file it was given (found by #1710's probe), so a second REST must put it back, in the mode the main one needs
  const boardAs = (mode) => { try { fs.chmodSync(w.boardFile, 0o644); } catch { /* gone */ } fs.writeFileSync(w.boardFile, kept); fs.chmodSync(w.boardFile, mode); };
  const startRest = async (over = {}, { readableDocument = false } = {}) => {
    if (readableDocument) boardAs(0o644);
    const r2 = await startRestServer({ boardFile: w.boardFile, env: { ...baseEnv, ...over } }).catch((e) => { boardAs(0o000); throw e; });
    const g = reader(r2.baseUrl);
    return { rest: r2, get: g, stop: async () => { await r2.stop(); boardAs(0o000); } };
  };
  // REST appended its own events at boot (a board-meta roster event, stamped now): the log is what it is, so read it back, project what the
  // projector has not seen, and give those nodes their logRecordedAt. Every assertion below is made against THIS log, not against a hand count.
  const logEvents = fs.readdirSync(evdir).filter((f) => /^events-.*\.jsonl$/.test(f)).sort().flatMap((f) => fs.readFileSync(path.join(evdir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))).sort((a, b) => a.seq - b.seq);
  const p2 = await runNode(['scripts/activity-projector.mjs', '--log', evdir, '--executor', w.exec.baseUrl, '--once']);
  assert.equal(p2.status, 0, `PRECONDITION: the projector caught up with REST's own boot events (exit ${p2.status}: ${(p2.err || p2.out).slice(-300)})`);
  const extra = logEvents.filter((e) => e.seq > K);
  if (extra.length) await update(`INSERT DATA { ${extra.map((e) => `<${node(e.seq)}> <${LOGAT}> "${e.recorded_at}"^^<${XSD}dateTime> .`).join('\n')} }`);
  const get = reader(rest.baseUrl);
  const send = async (method, route, payload) => {
    const r = await fetch(`${rest.baseUrl}${route}`, { method, headers: { authorization: `Bearer ${TOK}`, ...(payload ? { 'content-type': 'application/json' } : {}) }, ...(payload ? { body: JSON.stringify(payload) } : {}), signal: AbortSignal.timeout(60000) });
    const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: r.status, text, json };
  };
  const health = async () => (await fetch(`${w.exec.baseUrl}/health`)).json();
  const hex = (incarnation) => String(incarnation).replace(/-/g, '').toLowerCase();
  const clearFrontier = async () => update(`DELETE WHERE { GRAPH <${BK}> { <${FR}> ?p ?o } } ; DELETE WHERE { <${FR}> ?p ?o }`);
  /** plant F: `over` replaces a field's literal text (null = omit it, an array = several values); `extra` adds raw triples (e.g. into the default graph) */
  const C = certifier({ q, update, BK, FR, XSD, PROV, RS, ACT });
  const intOf = (t) => { const m = /^"(-?\d+)"\^\^<[^>]*integer>$/.exec(String(t)); return m ? Number(m[1]) : null; };
  /** plant F: `over` replaces a field's literal text (null = omit it, an array = several values); `extra` adds raw triples (e.g. into the default graph).
   *  S4 v1.6.2 + the contract author's ruling: F has ONE shape everywhere, so by default the five HISTORY fields are planted too (a tree over the live nodes at or below the planted
   *  logSeq, committed to the planted values). `omitHistory` leaves some out; `historyFields` overrides a history field's term; `certified: false` plants none. When a planted value
   *  cannot be parsed (a missing or mistyped S3 field) the F is invalid anyway and no history fields are added. */
  const plantFrontier = async (over = {}, { extra = '', certified = true, omitHistory = [], historyFields = {} } = {}) => {
    await clearFrontier();
    const h = await health();
    const d = { logSeq: `"${W.K}"^^<${XSD}integer>`, commitSeq: `"${h.commitSeq}"^^<${XSD}integer>`, recordedAt: `"2026-10-27T06:00:00Z"^^<${XSD}dateTime>`, epoch: `"${h.epoch}"^^<${XSD}integer>`, incarnation: `"${hex(h.incarnation)}"`, ...over };
    const triples = [];
    for (const [k, p] of Object.entries(FP)) {
      const v = d[k]; if (v === null) continue;
      for (const lit of Array.isArray(v) ? v : [v]) triples.push(`<${FR}> <${p}> ${lit} .`);
    }
    await update(`INSERT DATA { GRAPH <${BK}> { ${triples.join('\n')} } ${extra} }`);
    if (certified) {
      const scalar = (v) => (Array.isArray(v) || v == null ? null : v);
      const ls = intOf(scalar(d.logSeq)), ep = intOf(scalar(d.epoch)), cs = intOf(scalar(d.commitSeq));
      const inc = /^"([0-9a-f]{32})"$/.exec(String(scalar(d.incarnation)))?.[1];
      if (Number.isSafeInteger(ls) && ls >= 1 && Number.isSafeInteger(ep) && Number.isSafeInteger(cs) && inc) {
        const entries = await C.liveEntries(ls);
        if (entries.length) { const t = await C.writeTree(entries); await C.writeFrontierHistory({ epoch: ep, incarnationHex: inc, logSeq: ls, commitSeq: cs, t, fields: historyFields, omit: omitHistory }); }
      }
    }
    return { h };
  };
  W = { w, rest, get, send, startRest, q, update, health, hex, plantFrontier, clearFrontier, evdir, TOK, exec: w.exec, events: logEvents, K: logEvents.at(-1).seq };
}

before(async () => { if (HAVE_PY) await build(); }, { timeout: 240000 });
after(async () => {
  if (W) { try { fs.chmodSync(W.w.boardFile, 0o644); } catch { /* absent */ } await W.rest.stop().catch(() => {}); await W.w.stop().catch(() => {}); }
  for (const d of owned.dirs) fs.rmSync(d, { recursive: true, force: true });
  for (const f of owned.files) fs.rmSync(f, { force: true });
});

const changesOf = async (query = `since=${SINCE_ALL}&history=true`) => { const r = await W.get(`/api/changes?${query}`); assert.equal(r.status, 200, `/api/changes answered 200 (got ${r.status}: ${r.text.slice(0, 300)})`); return r.json; };
const bySeq = (rows, n) => rows.find((r) => r.seq === n);
const sorted = (a) => [...a].sort();

// ── CH0 ──
test('#1762 S3 CH0 CONTROL — with NO frontier, /api/changes is today\'s envelope exactly: log rows with their event-time titles (green on main by design)', T, async () => {
  await W.clearFrontier();
  const j = await changesOf();
  const expected = W.events.map((e) => ({
    kind: e.entity?.kind ?? null, op: e.op, seq: e.seq, id: e.entity?.id ?? null, shortId: e.entity?.shortId ?? e.state?.shortId ?? null,
    title: e.state?.title ?? (typeof e.state?.body === 'string' ? e.state.body.slice(0, 120) : null),
    column: e.entity?.kind === 'card' ? (e.state?.column ?? null) : null, by: e.actor ?? null, at: e.recorded_at,
    ...(e.op === 'refused' ? { reason: e.reason ?? null, status: e.status ?? null, route: e.route ?? null, request: e.request ?? null, response: e.response ?? null, rule: e.rule ?? null } : {}),
  }));
  assert.deepEqual(j.changes, expected, 'every key and value is what the log path has always served');
  assert.deepEqual([j.totals, j.returned, j.truncated, j.covers, j.history], [{ cards: W.events.length, posts: 0 }, W.events.length, { cards: false, posts: false }, { posts: 'exact', cards: 'creates+updates+deletes' }, true], 'and the envelope around them');
  assert.match(j.cursor, /^chg3\.\d+\.[0-9a-f]{32}\.\d+\.\d+$/, 'the forward cursor is the chg3 form');
  assert.equal(j.nextBefore, null);
});

// ── CH1 ──
test('#1762 S3 CH1 — with a VALID frontier the card rows come from the GRAPH: exact keys, seq = N, graph null, title null, column and `at` from the facts', T, async () => {
  await W.plantFrontier();
  const j = await changesOf();
  const rows = j.changes.filter((r) => r.kind === 'card' && r.op !== 'refused');
  assert.equal(rows.length, Object.keys(FACTS).length, 'one row per successful card event');
  for (const r of rows) {
    assert.deepEqual(sorted(Object.keys(r).filter((k) => k !== 'unknown')), ROW_KEYS, `seq ${r.seq}: today's keys plus holder, exactly`);
    assert.equal(r.title, null, `seq ${r.seq}: title is null on a graph row — never filled from the card's current state`);
    assert.equal(r.graph, null, `seq ${r.seq}: a pre-F row has no graph provenance`);
    const e = EVENTS[r.seq - 1];
    assert.equal(r.kind, 'card'); assert.equal(r.id, e.entity.id); assert.equal(r.shortId, e.entity.shortId, `seq ${r.seq}: shortId is a NUMBER`);
    assert.equal(r.op, e.op, `seq ${r.seq}: op`); assert.equal(r.by, 'ada');
    assert.equal(r.column, FACTS[r.seq][0], `seq ${r.seq}: column comes from columnAfter`);
    assert.equal(instant(r.at), instant(e.recorded_at), `seq ${r.seq}: at is the log's recorded time (logRecordedAt)`);
  }
  assert.equal(j.returned, j.changes.length, 'the envelope counts what it returns');
  assert.deepEqual([j.totals.cards, j.totals.posts, j.truncated], [j.changes.length, 0, { cards: false, posts: false }], 'totals and truncated keep today\'s meaning');
  assert.ok(j.returned >= K && j.returned <= W.events.length, `all ${K} hand-built events are served (the refusal included); REST's own boot event (a board-meta row, seq ${K + 1}) may or may not be — that is the open scope question of contract v2.3, so it is not pinned here`);
  assert.deepEqual(j.covers, { posts: 'exact', cards: 'creates+updates+deletes' });
  assert.match(j.cursor, /^chg3\.\d+\.[0-9a-f]{32}\.\d+\.\d+$/, 'and the cursor keeps the chg3 form');
});

// ── CH2 ──
test('#1762 S3 CH2 — holder is the holder BEFORE the write: none is null, a person is the seat, unknown is null and says so in `unknown`', T, async () => {
  await W.plantFrontier();
  const rows = (await changesOf()).changes;
  assert.equal(bySeq(rows, 2).holder, null, 'a claim by ada: nobody held it before');
  assert.equal(bySeq(rows, 2).unknown, undefined, 'and "none" is a known fact: no `unknown` key at all');
  assert.equal(bySeq(rows, 4).holder, 'ada', 'a move after her claim: ada held it before (decoded from the person IRI)');
  assert.equal(bySeq(rows, 7).holder, null, 'no retained history: scrum:unknown reads as null ...');
  assert.deepEqual(bySeq(rows, 7).unknown, ['holder'], '... AND is named in `unknown`, so null never means "unknown" by accident');
});

// ── CH3 ──
test('#1762 S3 CH3 — a pre-F refusal is served as op "refused" with its reason and status, and names in `unknown` what the graph never held', T, async () => {
  await W.plantFrontier();
  const r = bySeq((await changesOf()).changes, 6);
  assert.ok(r, 'the refusal is a row');
  assert.equal(r.op, 'refused'); assert.equal(r.reason, 'REFUSED-REASON-FIXTURE'); assert.equal(Number(r.status), 409, 'status (the graph stores it as text; the type is not pinned)');
  assert.equal(r.title, null);
  for (const k of ['route', 'request', 'response', 'rule']) {
    assert.equal(r[k], null, `${k}: the graph never held it`);
    assert.ok(Array.isArray(r.unknown) && r.unknown.includes(k), `and says so in \`unknown\` (${k})`);
  }
  assert.ok(r.unknown.includes('shortId'), 'a refusal whose event had no shortId reads null and says so (A2)');
});

// ── CH4 ──
test('#1762 S3 CH4 — a BACKDATED event (occurred before the cutoff, recorded after it) is in the `since` window by its RECORDED time, and comes from the graph', T, async () => {
  await W.plantFrontier();
  const rows = (await changesOf(`since=${encodeURIComponent('2026-10-26T00:00:00.000Z')}&history=true`)).changes;
  const cards = rows.filter((r) => r.kind === 'card');
  assert.deepEqual(cards.map((r) => r.seq), [8], 'exactly the backdated card event: a window keyed on occurrence time would drop it, one keyed on nothing would return all of them');
  assert.equal(cards[0].title, null, 'and it was served from the graph, not the log (the log row would carry its title)');
  assert.equal(instant(cards[0].at), instant('2026-10-26T12:00:00.000Z'), 'its `at` is the recorded time, not 2026-10-20T08:00');
});

// ── CH10 (contract v2.3, approved) ──
test('#1762 S3 CH10 — the NON-CARD kinds (delivery, board-meta, model-call, memory, seat-state) are served from the graph with the same {kind, op, id, shortId, by, at} the log path gives, compared as instants', T, async () => {
  await W.clearFrontier();
  const today = (await changesOf()).changes.filter((r) => NONCARD_SEQS.includes(r.seq));
  await W.plantFrontier();
  const graph = (await changesOf()).changes.filter((r) => NONCARD_SEQS.includes(r.seq));
  assert.deepEqual(today.map((r) => r.seq), NONCARD_SEQS, 'PRECONDITION: the log path serves all five (today\'s behaviour, the thing that must be preserved)');
  assert.deepEqual(graph.map((r) => r.seq), NONCARD_SEQS, 'with F present all five are STILL served: the whole non-post bucket, not only card, column and collection');
  const proj = (r) => ({ kind: r.kind, op: r.op, id: r.id, shortId: r.shortId ?? null, by: r.by, at: new Date(r.at).toISOString() });
  assert.deepEqual(graph.map(proj), today.map(proj), 'and they are the same facts, with `at` compared as an instant (the memory event occurred at 07:00 and was recorded at its own time: `at` is the recorded time)');
  for (const r of graph) {
    assert.equal(r.title, null, `${r.kind}: served from the graph, so title is null (disclosed); the log path gave '${today.find((t) => t.seq === r.seq).title}'`);
    assert.equal(r.column, null, `${r.kind}: a non-card row has no column`);
    assert.ok(!('holder' in r), `${r.kind}: and no holder key`);
    for (const k of ['kind', 'op', 'seq', 'id', 'shortId', 'title', 'column', 'by', 'at']) assert.ok(k in r, `${r.kind}: today's key \`${k}\` is still there`);
  }
});

// ── CH5 ──
test('#1762 S3 CH5 — no row twice and none missing: every log seq appears exactly once', T, async () => {
  await W.plantFrontier();
  const rows = (await changesOf()).changes;
  const seqs = rows.map((r) => r.seq).sort((a, b) => a - b);
  assert.equal(new Set(seqs).size, seqs.length, 'no seq appears twice');
  assert.deepEqual(seqs.filter((n) => n <= K), EVENTS.map((e) => e.seq), 'and none of the hand-built events is missing');
});

// ── CH6 the frontier states ──
const BAD = [
  ['frontierLogSeq missing', () => ({ logSeq: null })],
  ['frontierCommitSeq missing', () => ({ commitSeq: null })],
  ['frontierRecordedAt missing', () => ({ recordedAt: null })],
  ['frontierEpoch missing', () => ({ epoch: null })],
  ['frontierIncarnation missing', () => ({ incarnation: null })],
  ['frontierLogSeq duplicated (two values)', () => ({ logSeq: [`"${W.K}"^^<${XSD}integer>`, `"${W.K + 1}"^^<${XSD}integer>`] })],
  ['frontierLogSeq of the wrong datatype (a string)', () => ({ logSeq: `"${W.K}"` })],
  ['frontierLogSeq out of range (0; it must be at least 1)', () => ({ logSeq: `"0"^^<${XSD}integer>` })],
  ['frontierRecordedAt not a valid dateTime', () => ({ recordedAt: '"yesterday"' })],
  ['frontierIncarnation not 32 lowercase hex', () => ({ incarnation: '"NOT-A-HEX-INCARNATION"' })],
];
for (const [label, overFn] of BAD) {
  test(`#1762 S3 CH6 — ${label}: 503 HISTORY_FRONTIER_INVALID, no rows, no cursor, no log fallback`, T, async () => {
    await W.plantFrontier(overFn());
    const r = await W.get(`/api/changes?since=${SINCE_ALL}&history=true`);
    assert.equal(r.status, 503, `a malformed frontier is refused (got ${r.status}: ${r.text.slice(0, 200)})`);
    assert.equal(r.json?.code, 'HISTORY_FRONTIER_INVALID');
    assert.equal(r.json?.changes, undefined, 'and never answers rows from the log instead');
    assert.equal(r.json?.cursor, undefined, 'or mints a cursor');
  });
}
test('#1762 S3 CH6 — frontierCommitSeq beyond the marker\'s commitSeq: 503 HISTORY_FRONTIER_INVALID', T, async () => {
  const { h } = await W.plantFrontier({ commitSeq: `"${Number(0) + 1000000}"^^<${XSD}integer>` });
  const r = await W.get(`/api/changes?since=${SINCE_ALL}&history=true`);
  assert.equal(r.status, 503, `(marker commitSeq ${h.commitSeq}; got ${r.status}: ${r.text.slice(0, 200)})`);
  assert.equal(r.json?.code, 'HISTORY_FRONTIER_INVALID');
  assert.equal(r.json?.changes, undefined);
});
test('#1762 S3 CH6 — the frontier ALSO in the default graph: 503 HISTORY_FRONTIER_INVALID (two frontiers)', T, async () => {
  const h = await W.health();
  await W.plantFrontier({}, { extra: `<${FR}> <${FP.logSeq}> "${W.K}"^^<${XSD}integer> . <${FR}> <${FP.commitSeq}> "${h.commitSeq}"^^<${XSD}integer> .` });
  const r = await W.get(`/api/changes?since=${SINCE_ALL}&history=true`);
  assert.equal(r.status, 503, `(got ${r.status}: ${r.text.slice(0, 200)})`);
  assert.equal(r.json?.code, 'HISTORY_FRONTIER_INVALID');
});
test('#1762 S3 CH6 — a frontier from ANOTHER EPOCH than the marker\'s: 503 HISTORY_FRONTIER_STORE_MISMATCH', T, async () => {
  const h = await W.health();
  await W.plantFrontier({ epoch: `"${Number(h.epoch) + 7}"^^<${XSD}integer>` });
  const r = await W.get(`/api/changes?since=${SINCE_ALL}&history=true`);
  assert.equal(r.status, 503, `(got ${r.status}: ${r.text.slice(0, 200)})`);
  assert.equal(r.json?.code, 'HISTORY_FRONTIER_STORE_MISMATCH');
  assert.equal(r.json?.changes, undefined);
});
test('#1762 S3 CH6 — a frontier from ANOTHER INCARNATION than the marker\'s: 503 HISTORY_FRONTIER_STORE_MISMATCH', T, async () => {
  await W.plantFrontier({ incarnation: `"${'0123456789abcdef'.repeat(2)}"` });
  const r = await W.get(`/api/changes?since=${SINCE_ALL}&history=true`);
  assert.equal(r.status, 503, `(got ${r.status}: ${r.text.slice(0, 200)})`);
  assert.equal(r.json?.code, 'HISTORY_FRONTIER_STORE_MISMATCH');
  assert.equal(r.json?.changes, undefined);
});

// ── CH7 ──
test('#1762 S3 CH7 — an invalid frontier is refused even when the window holds NO rows: detecting it does not depend on rows being served', T, async () => {
  await W.plantFrontier({ logSeq: null });
  const bare = await W.get(`/api/changes?since=${encodeURIComponent('2099-01-01T00:00:00.000Z')}&history=true`);
  assert.equal(bare.status, 503, `an invalid frontier is refused even when the window holds nothing (got ${bare.status}: ${bare.text.slice(0, 200)})`);
  assert.equal(bare.json?.code, 'HISTORY_FRONTIER_INVALID');
});

// ── CH8 tokens ──
test('#1762 S3 CH8 — a chg3 minted BEFORE F is answered across F; a forward log half BEYOND F.logSeq is 409 CURSOR_BEYOND_FRONTIER; the backward sentinel F.logSeq+1 is LEGAL', T, async () => {
  await W.clearFrontier();
  const first = await changesOf(`since=${SINCE_ALL}&history=true&limitCards=3`);
  assert.ok(first.truncated.cards && first.nextBefore, 'PRECONDITION: a truncated first page mints a backward token (this is a no-F request: today\'s path)');
  const minted = first.cursor;                                      // chg3.<log>.<inc>.<epoch>.<commitSeq>, minted before any F
  await W.plantFrontier();
  const across = await W.get(`/api/changes?since=${encodeURIComponent(minted)}&history=true`);
  assert.equal(across.status, 200, `a token minted before F is answered across it (got ${across.status}: ${across.text.slice(0, 200)})`);
  const [, , inc, epoch, graph] = minted.split('.');
  const beyond = `chg3.${W.K + 5}.${inc}.${epoch}.${graph}`;
  const r409 = await W.get(`/api/changes?since=${encodeURIComponent(beyond)}&history=true`);
  assert.equal(r409.status, 409, `a log half past the frontier cannot have been minted by this board (got ${r409.status}: ${r409.text.slice(0, 200)})`);
  assert.equal(r409.json?.code, 'CURSOR_BEYOND_FRONTIER', 'and is refused by name, never silently clamped');
  // backward: take the token the board minted and set its cards-log bound to the legal sentinel F.logSeq + 1
  const parts = first.nextBefore.split('.');                         // chgb4.<cardsLog>.<postsLog>.<inc>.<epoch>.<graph>.<graphPosts>  (or chgb3 without graphPosts)
  assert.match(parts[0], /^chgb[34]$/, `PRECONDITION: a backward token (got ${first.nextBefore})`);
  parts[1] = String(W.K + 1);
  const sentinel = await W.get(`/api/changes?since=${SINCE_ALL}&before=${encodeURIComponent(parts.join('.'))}&history=true`);   // `before` alone is refused today ("an unbounded read"): the window is still named
  assert.notEqual(sentinel.status, 409, 'the FORWARD rule must not reject the backward sentinel F.logSeq + 1');
  assert.equal(sentinel.status, 200, `it is a legal exclusive bound meaning "every pre-F row" (got ${sentinel.status}: ${sentinel.text.slice(0, 200)})`);
});

// ── CH11 native post-F rows ──
/** the writes a user makes AFTER F: create, move, claim, an edit while held, release, delete. Returns the card and the column the board reported after each. */
async function nativeLifecycle(label) {
  const created = await W.send('POST', '/api/cards', { title: `native ${label}`, description: 'first', createdBy: 'ada' });
  assert.equal(created.status, 201, `PRECONDITION: create (${created.status} ${created.text.slice(0, 200)})`);
  const card = created.json;
  const colOf = async () => (await W.send('GET', `/api/cards/${card.id}`)).json?.column;
  const steps = [['create', await colOf()]];
  const ok = (r, what) => assert.ok(r.status >= 200 && r.status < 300, `PRECONDITION: ${what} (${r.status} ${r.text.slice(0, 200)})`);
  ok(await W.send('PATCH', `/api/cards/${card.id}`, { column: 'in-progress', by: 'ada' }), 'move'); steps.push(['move', await colOf()]);
  ok(await W.send('POST', `/api/cards/${card.id}/claim`, { by: 'ada' }), 'claim'); steps.push(['claim', await colOf()]);
  ok(await W.send('PATCH', `/api/cards/${card.id}`, { description: 'second', by: 'ada', ifVersion: (await W.get(`/api/cards/${card.id}`)).json.version ?? 0 }), 'edit'); steps.push(['update', await colOf()]);
  ok(await W.send('DELETE', `/api/cards/${card.id}/claim`, { by: 'ada' }), 'release'); steps.push(['release', await colOf()]);
  ok(await W.send('DELETE', `/api/cards/${card.id}?by=ada`), 'delete'); steps.push(['delete', null]);
  return { card, steps };
}
const NATIVE_EXPECT = [   // nativeOp, mapped op, the holder BEFORE the write
  ['create', 'create', null], ['move', 'update', null], ['claim', 'update', null], ['update', 'update', 'ada'], ['release', 'update', 'ada'], ['delete', 'delete', null],
];
test('#1762 S3 CH11 — after F, each card write is served from the graph as a NATIVE row: seq null, graph {opId, commitSeq, version, part, nativeOp}, op mapped, holder before the write, title null; none twice', T, async () => {
  const { h } = await W.plantFrontier();
  const t0 = new Date(Date.now() - 2000).toISOString();
  const { card, steps } = await nativeLifecycle('lifecycle');
  const rows = (await changesOf(`since=${encodeURIComponent(t0)}&history=true`)).changes.filter((r) => r.id === card.id);
  assert.equal(rows.length, NATIVE_EXPECT.length, `one row per write, exactly once each (the event log may also hold a line per write; a graph read must not serve both): got ${JSON.stringify(rows.map((r) => r.graph?.nativeOp))}`);
  let lastCommit = Number(h.commitSeq), lastVersion = 0;
  rows.forEach((r, i) => {
    const [nativeOp, op, holder] = NATIVE_EXPECT[i];
    assert.deepEqual(sorted(Object.keys(r).filter((k) => k !== 'unknown')), ROW_KEYS, `${nativeOp}: the keys`);
    assert.equal(r.seq, null, `${nativeOp}: a native row has no log seq`);
    assert.deepEqual(sorted(Object.keys(r.graph || {})), ['commitSeq', 'nativeOp', 'opId', 'part', 'version'], `${nativeOp}: graph carries exactly its provenance`);
    assert.equal(r.graph.nativeOp, nativeOp, `${nativeOp}: the unmapped op is kept so the distinction is not lost`);
    assert.equal(r.op, op, `${nativeOp}: op is the MAPPED value (create→create, update/move/claim/release→update, delete→delete)`);
    assert.equal(typeof r.graph.opId, 'string'); assert.ok(r.graph.opId.length > 0);
    assert.ok(Number.isInteger(r.graph.commitSeq) && r.graph.commitSeq > lastCommit, `${nativeOp}: commitSeq is an integer past F.commitSeq and past the previous write (${r.graph.commitSeq} > ${lastCommit})`);
    if (nativeOp === 'delete') assert.equal(r.graph.version, lastVersion, 'delete: the version is the card\'s LAST version (contract: a delete\'s versionAfter is the last version, there is no next one)');
    else assert.ok(Number.isInteger(r.graph.version) && r.graph.version > lastVersion, `${nativeOp}: version is an integer that grows with each authored write`);
    assert.equal(r.graph.part, 0, `${nativeOp}: a single-entity write is part 0`);
    assert.equal(r.title, null, `${nativeOp}: title is null on a graph row`);
    assert.equal(r.by, 'ada'); assert.equal(r.kind, 'card'); assert.equal(r.id, card.id); assert.equal(r.shortId, card.shortId, `${nativeOp}: shortId is a number`);
    assert.equal(r.holder, holder, `${nativeOp}: holder is the holder BEFORE the write`);
    assert.equal(r.column, nativeOp === 'delete' ? steps[i - 1][1] : steps[i][1], `${nativeOp}: column is what the board reported after the write${nativeOp === 'delete' ? ' (a tombstone keeps the card\'s last column, as the log path always did)' : ''}`);
    assert.ok(Date.parse(r.at) >= Date.parse(t0) - 1000, `${nativeOp}: at is the write's own time`);
    lastCommit = r.graph.commitSeq; lastVersion = r.graph.version;
  });
  assert.equal(new Set(rows.map((r) => `${r.graph.opId}/${r.graph.part}`)).size, rows.length, 'no (opId, part) is served twice');
});

test('#1762 S3 CH11b — a delete AFTER F answers with no live entity: op delete, the id and shortId from the activity alone, title null', T, async () => {
  await W.plantFrontier();
  const t0 = new Date(Date.now() - 2000).toISOString();
  const created = (await W.send('POST', '/api/cards', { title: 'native to be deleted', description: 'x', createdBy: 'ada' })).json;
  assert.equal((await W.send('DELETE', `/api/cards/${created.id}?by=ada`)).status < 300, true, 'PRECONDITION: the delete applied');
  assert.equal((await W.send('GET', `/api/cards/${created.id}`)).status, 404, 'PRECONDITION: the card no longer exists, so nothing can be joined to it');
  const del = (await changesOf(`since=${encodeURIComponent(t0)}&history=true`)).changes.find((r) => r.id === created.id && r.op === 'delete');
  assert.ok(del, 'the delete is a row with no live entity to join to');
  assert.equal(del.shortId, created.shortId); assert.equal(del.title, null); assert.equal(del.graph?.nativeOp, 'delete');
});

test('#1762 S3 CH11c — default latest-per-entity: after several native writes the entity appears ONCE with its last op; history:true serves them all', T, async () => {
  await W.plantFrontier();
  const t0 = new Date(Date.now() - 2000).toISOString();
  const { card } = await nativeLifecycle('latest');
  const latest = (await changesOf(`since=${encodeURIComponent(t0)}`)).changes.filter((r) => r.id === card.id);
  assert.equal(latest.length, 1, `latest-per-entity: one row for the entity (got ${latest.length})`);
  assert.equal(latest[0].op, 'delete', 'and it is the LAST write');
  const all = (await changesOf(`since=${encodeURIComponent(t0)}&history=true`)).changes.filter((r) => r.id === card.id);
  assert.equal(all.length, NATIVE_EXPECT.length, 'history:true serves every write');
});

// ── CH14 / CH15 whole-commit pages ──
const ENT_NS = 'https://scrumboard.local/entity/';
/** a create that NAMES other cards also writes their mirror edges: ONE commit, several parts (S1's A6). Returns the new card and how many activities its op recorded. */
async function multiPartWrite(title) {
  const r = await W.send('POST', '/api/cards', { title, description: 'names two cards', createdBy: 'ada', relationships: { relatedTo: [1, 3] } });
  assert.equal(r.status, 201, `PRECONDITION: the multi-card create applied (${r.status} ${r.text.slice(0, 200)})`);
  const ops = await W.q(`SELECT ?op WHERE { ?a <${PROV}used> <${ENT_NS}${r.json.id}> ; <${RS}recordedBy> ?op }`);
  assert.equal(ops.length, 1, 'PRECONDITION: the new card has one recorded op');
  const parts = Number((await W.q(`SELECT (COUNT(?b) AS ?n) WHERE { ?b <${RS}recordedBy> <${ops[0].op.value}> }`))[0].n.value);
  assert.ok(parts >= 2, `PRECONDITION: the write is ONE commit of several parts (got ${parts})`);
  return { card: r.json, parts };
}
test('#1762 S3 CH14 — a commit of several parts is served WHOLE even when it exceeds the page limit: all its parts, in part order, with `oversizedCommit` naming it and `returned` above the limit', T, async () => {
  await W.plantFrontier();
  const t0 = new Date(Date.now() - 2000).toISOString();
  const { parts } = await multiPartWrite('native multi-part');
  const j = await changesOf(`since=${encodeURIComponent(t0)}&history=true&limitCards=1`);
  const native = j.changes.filter((r) => r.graph);
  assert.ok(native.length >= 1, 'the page holds native rows: S3 serves a post-F write from the graph (on main it does not, so this is the red)');
  const commit = native.at(-1).graph.commitSeq;
  const rows = native.filter((r) => r.graph.commitSeq === commit);
  assert.equal(rows.length, parts, `all ${parts} parts of the commit are in the page, though the limit is 1: a page never ends inside a commit`);
  assert.deepEqual(rows.map((r) => r.graph.part), Array.from({ length: parts }, (_, i) => i), 'in part order, 0..n-1');
  assert.equal(j.oversizedCommit, commit, 'and the envelope names the commit that exceeded the limit');
  assert.ok(j.returned > 1, `returned (${j.returned}) is allowed to exceed the limit: the commit is reported, never truncated`);
});

test('#1762 S3 CH15 — walking BACKWARD page by page, every native row is served exactly once and no commit is ever split across pages', T, async () => {
  await W.plantFrontier();
  const t0 = new Date(Date.now() - 2000).toISOString();
  const single = async (n) => { for (let i = 0; i < n; i++) assert.equal((await W.send('POST', '/api/cards', { title: `native single ${i}`, description: 'x', createdBy: 'ada' })).status, 201, 'PRECONDITION: a single-card write'); };
  await single(2); await multiPartWrite('native multi A'); await single(1); await multiPartWrite('native multi B'); await single(1);
  // #2274 — the board writes on its own while this reads (a delivery record, say), so one list is not the whole history for
  // long. Two are read, and the walk lies between them: every row of the first is in it, and it has no row the second lacks.
  const whole = async () => (await changesOf(`since=${encodeURIComponent(t0)}&history=true&limitCards=500`)).changes.filter((r) => r.graph);
  const all = await whole();
  assert.ok(all.length >= 8, `the writes are served as native rows from the graph (${all.length}; on main there are none, so this is the red)`);
  const key = (r) => `${r.graph.opId}/${r.graph.part}`;
  await single(1);   // a write that lands after the first list and before the walk: the walk holds it, the first list does not
  const pages = []; let page = await changesOf(`since=${encodeURIComponent(t0)}&history=true&limitCards=2`);
  await single(1);   // and one that lands while the walk goes on
  for (let guard = 0; guard < 60; guard++) {
    pages.push(page.changes.filter((r) => r.graph));
    if (!page.nextBefore) break;
    const r = await W.get(`/api/changes?since=${encodeURIComponent(t0)}&before=${encodeURIComponent(page.nextBefore)}&history=true&limitCards=2`);
    assert.equal(r.status, 200, `walking back answers (${r.status}: ${r.text.slice(0, 200)})`); page = r.json;
  }
  assert.ok(pages.length >= 3, `PRECONDITION: the history needed several pages (got ${pages.length})`);
  const seen = pages.flat().map(key);
  assert.equal(new Set(seen).size, seen.length, 'no (opId, part) is served twice across the walk');
  const before = all.map(key); const after = new Set((await whole()).map(key)); const got = new Set(seen);
  assert.deepEqual(before.filter((k) => !got.has(k)), [], 'none is missing: every row there before the walk is in its pages');
  assert.deepEqual(seen.filter((k) => !after.has(k)), [], 'and none is made up: every row of its pages is in the history');
  assert.ok(seen.length > before.length && after.size > seen.length, 'the control: one write landed before the walk and one during it');
  const pageOf = new Map();
  pages.forEach((rows, i) => rows.forEach((r) => { const c = r.graph.commitSeq; assert.ok(!pageOf.has(c) || pageOf.get(c) === i, `commit ${c} is split across pages ${pageOf.get(c)} and ${i}`); pageOf.set(c, i); }));
});

// ── CH16 reproject: derived, history-only ──
test('#1762 S3 CH16 — a `reproject` part (a card re-written only because a #N it names appeared) is DERIVED: never an entity\'s latest row and not counted by default; with history:true it is served as op update, nativeOp reproject, and counted', T, async () => {
  await W.plantFrontier();
  const t0 = new Date(Date.now() - 2000).toISOString();
  const probe = (await W.send('POST', '/api/cards', { title: 'native probe', description: 'to learn the next shortId', createdBy: 'ada' })).json;
  const next = probe.shortId + 1;
  const holder = 'uuid-3';
  const okc = (r, what) => assert.ok(r.status >= 200 && r.status < 300, `PRECONDITION: ${what} (${r.status} ${r.text.slice(0, 200)})`);
  okc(await W.send('POST', `/api/cards/${holder}/claim`, { by: 'ada' }), 'ada claims #3');
  okc(await W.send('PATCH', `/api/cards/${holder}`, { description: `waits on #${next}`, by: 'ada', ifVersion: (await W.get(`/api/cards/${holder}`)).json.version ?? 0 }), '#3 names the next shortId');
  const created = await W.send('POST', '/api/cards', { title: 'native names-target', description: 'mints the #N that #3 names', createdBy: 'ada' });
  assert.equal(created.status, 201, `PRECONDITION: the create applied (${created.status})`);
  assert.equal(created.json.shortId, next, 'PRECONDITION: the new card minted exactly the #N that #3 names');
  const recorded = await W.q(`SELECT ?a WHERE { ?a <${RS}op> "reproject" ; <${PROV}used> <${ENT_NS}${holder}> }`);
  assert.ok(recorded.length >= 1, 'PRECONDITION (independent check of the executor): the create really recorded a reproject activity for #3, so a red below is about serving it, not about the setup');
  const defaultMode = (await changesOf(`since=${encodeURIComponent(t0)}`));
  const history = (await changesOf(`since=${encodeURIComponent(t0)}&history=true`));
  const mine = (rows) => rows.filter((r) => r.id === holder || r.id === created.json.id);
  const reprojects = history.changes.filter((r) => r.graph?.nativeOp === 'reproject');
  assert.equal(reprojects.length, 1, `history:true serves the derived part (got ${reprojects.length} reproject rows; on main there are none, so this is the red)`);
  const rp = reprojects[0];
  assert.equal(rp.id, holder, 'it is #3\'s part');
  assert.equal(rp.op, 'update', 'mapped to update');
  assert.equal(rp.holder, 'ada', 'and the holder before it is the claimant: a reproject changes no holder');
  assert.equal(rp.title, null);
  const createRow = history.changes.find((r) => r.id === created.json.id && r.graph?.nativeOp === 'create');
  assert.equal(rp.graph.commitSeq, createRow?.graph?.commitSeq, 'and it rides the create\'s own commit');
  assert.notEqual(rp.graph.part, createRow?.graph?.part, 'as a different part');
  const bucket = (rows) => rows.filter((r) => r.kind !== 'conversation' && r.kind !== 'post' && r.op !== 'post');   // post rows are counted in totals.posts, not totals.cards
  assert.equal(history.totals.cards, bucket(history.changes).length, 'with history:true the derived part is counted');
  assert.ok(!defaultMode.changes.some((r) => r.graph?.nativeOp === 'reproject'), 'by default a reproject part is not served ...');
  const latest3 = defaultMode.changes.find((r) => r.id === holder);
  assert.equal(latest3?.graph?.nativeOp, 'update', '... it is never #3\'s latest row: that is its own last authored write, the edit');
  assert.equal(defaultMode.totals.cards, bucket(defaultMode.changes).length, 'and is not counted in totals');
  assert.equal(mine(defaultMode.changes).length, 2, 'the entities #3 and the new card, once each');
});

// ── CH17 lanes across the switch (a control: S3 changes no lane) ──
test('#1762 S3 CH17 CONTROL — a KNOWN lane keeps its cursor when F appears, and /api/changes reads with F present never move it (S3 changes no lane)', T, async () => {
  await W.clearFrontier();
  const reg = () => W.send('POST', '/api/cursors/register', { registrySeatId: 'ch17.lane' });
  const state = async () => { const e = (await reg()).json.envelope; return { acked: e.last_acked_seq, served: e.last_served_seq }; };
  assert.equal((await reg()).status, 200, 'PRECONDITION: the lane registered');
  for (let i = 0; i < 2; i++) assert.equal((await W.send('POST', '/api/cards', { title: `lane control ${i}`, description: 'x', createdBy: 'ada' })).status, 201, 'PRECONDITION: a write the lane is owed');
  const pulled = await W.send('GET', `/api/cursors/pull?identity=${encodeURIComponent('registry:ch17.lane')}`);
  assert.equal(pulled.status, 200, `PRECONDITION: the pull answered (${pulled.status}: ${pulled.text.slice(0, 160)})`);
  assert.ok(pulled.json.ack_token, 'PRECONDITION: the page carries an ack token');
  assert.equal((await W.send('POST', '/api/cursors/ack', { identity: 'registry:ch17.lane', token: pulled.json.ack_token })).status, 200, 'PRECONDITION: the lane acked');
  const before = await state();
  assert.ok(before.acked >= 1, `PRECONDITION: the lane has a cursor to keep (${JSON.stringify(before)})`);
  await W.plantFrontier();
  assert.equal((await reg()).json.fresh, false, 'a known lane is not fresh once F exists');
  assert.deepEqual(await state(), before, 'planting F moved nothing: the lane keeps exactly the cursor it had');
  // #2274 — this row is about the LANE, not about a quiet store: W.get asks again when the store moved under a read
  const first = await changesOf(`since=${SINCE_ALL}&history=true&limitCards=2`);
  for (const q of [`since=${SINCE_ALL}`, `since=${SINCE_ALL}&history=true`, `since=${encodeURIComponent(first.cursor)}`]) await changesOf(q);
  assert.deepEqual(await state(), before, 'and four /api/changes reads with F present did not move it either');
});

// ── CH12 the no-log-access recorder, with its positive control ──
const RECORDER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers', 'fs-store-recorder.mjs');
test('#1762 S3 CH12 — with F present the request opens NOTHING under the event-log directory (a recorder counts every fs attempt); the same recorder DOES see the reads of a no-F request, and nothing reads the log in the background', T, async () => {
  const evdir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ch1762-events2-')); owned.dirs.push(evdir2);
  for (const f of fs.readdirSync(W.evdir)) fs.copyFileSync(path.join(W.evdir, f), path.join(evdir2, f));
  const recFile = path.join(os.tmpdir(), `ch1762-fsrec-${process.pid}.log`); owned.files.push(recFile);
  const r2 = await W.startRest({ SCRUM_EVENT_LOG_DIR: evdir2, SCRUM_FS_RECORD: recFile, SCRUM_FS_RECORD_ALL: '1', NODE_OPTIONS: `--import ${RECORDER}` });
  try {
    const under = () => (fs.existsSync(recFile) ? fs.readFileSync(recFile, 'utf8').split('\n').filter((l) => l.startsWith(evdir2)).length : 0);
    const q = `since=${SINCE_ALL}&history=true`;
    const i0 = under(); await new Promise((r) => setTimeout(r, 1500)); const idle = under() - i0;
    assert.equal(idle, 0, `PRECONDITION: nothing reads the event-log directory in the background (${idle} attempts in 1.5 s), so a count around a request is that request's own`);
    await W.clearFrontier();
    const a0 = under(); const noF = await r2.get(`/api/changes?${q}`); const noFReads = under() - a0;
    assert.equal(noF.status, 200, `PRECONDITION: the no-F request answers (${noF.status})`);
    assert.ok(noFReads >= 1, `POSITIVE CONTROL: the recorder sees the log reads of a no-F request (saw ${noFReads}); without this, "zero" below would mean nothing`);
    await W.plantFrontier();
    const b0 = under(); const withF = await r2.get(`/api/changes?${q}`); const withFReads = under() - b0;
    assert.equal(withF.status, 200, `the F-present request answers (${withF.status}: ${withF.text.slice(0, 200)})`);
    assert.equal(withFReads, 0, `an F-present request touches the event-log directory ${withFReads} time(s): a graph-only read opens NOTHING there — a renamed-folder parity row alone cannot show that, because a missing-directory reader silently returns empty`);
  } finally { await r2.stop(); }
});

// ── CH13 target configuration ──
// The conversations-OFF configuration this builds is the log-born unit ONLY: the cards, columns, deliveries and small-kinds units each refuse to start without the
// conversations unit (measured: #1598 and #1582), so that is the one shape in which the conversations unit is off and the executor is still read.
test('#1762 S3 CH13 — with F present and the conversations unit OFF the request is refused 503 HISTORY_CONFIG_UNSUPPORTED (it never claims a graph-only read while reading the log for posts); the same config with NO F is today\'s behaviour', T, async () => {
  const r3 = await W.startRest({ ...Object.fromEntries(Object.keys(UNITS).map((k) => [k, ''])), ...Object.fromEntries(Object.keys(SOURCES).map((k) => [k, ''])), SCRUM_GRAPH_UNIT_LOGBORN: '1', SCRUM_BOARD_DOCUMENT: 'on' }, { readableDocument: true });   // a conversations-off REST reads posts from the document
  try {
    await W.clearFrontier();
    const noF = await r3.get(`/api/changes?since=${SINCE_ALL}&history=true`);
    assert.equal(noF.status, 200, `CONTROL: conversations OFF and no F is today's behaviour (${noF.status}: ${noF.text.slice(0, 200)})`);
    await W.plantFrontier();
    const withF = await r3.get(`/api/changes?since=${SINCE_ALL}&history=true`);
    assert.equal(withF.status, 503, `F present + conversations OFF is an unsupported configuration, refused (got ${withF.status}: ${withF.text.slice(0, 200)})`);
    assert.equal(withF.json?.code, 'HISTORY_CONFIG_UNSUPPORTED');
    assert.equal(withF.json?.changes, undefined, 'with no rows and no cursor');
  } finally { await r3.stop(); }
});


// ══ the integration review's reader findings (e32b0c2): rows the first 33 lacked ══
/** an HTTP interposer between a REST server and the executor: `intercept(query, state)` may answer instead of forwarding ({status, body}); `rewrite(query, buffer)` may return a replacement
 *  response body; `afterForward(query, state)` runs after the executor answered and BEFORE REST sees the answer. `state` counts what it did, so a row can prove its interleave fired. */
async function interpose({ intercept = async () => null, rewrite = null, afterForward = async () => {} } = {}) {
  const { createServer } = await import('node:http');
  const state = { queries: 0, intercepted: 0, rewritten: 0 };
  const srv = createServer(async (req, res) => {
    try {
      const chunks = []; for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks); const text = body.toString(); state.queries++;
      const early = await intercept(text, state);
      if (early) { state.intercepted++; res.writeHead(early.status, { 'content-type': 'application/json' }); res.end(early.body ?? '{}'); return; }
      const headers = { ...req.headers }; for (const h of ['host', 'connection', 'content-length']) delete headers[h];
      const up = await fetch(`${W.exec.baseUrl}${req.url}`, { method: req.method, headers, ...(body.length ? { body } : {}) });
      let buf = Buffer.from(await up.arrayBuffer());
      if (rewrite) { const out = await rewrite(text, buf); if (out) { buf = out; state.rewritten++; } }
      await afterForward(text, state);
      const h = Object.fromEntries(up.headers); for (const k of ['content-length', 'content-encoding', 'transfer-encoding']) delete h[k];
      res.writeHead(up.status, h); res.end(buf);
    } catch (e) { res.writeHead(500); res.end(String(e)); }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}`, state, close: () => new Promise((r) => srv.close(r)) };
}
const FRONTIER_READ = (q) => q.includes('BIND("marker" AS ?src)');      // the one query that reads F and the store's marker together
const LEGACY_READ = (q) => q.includes(`${ACT}seq-`);                   // the query that reads the legacy activity nodes

// ── CH18 one snapshot ──
test('#1762 S3 CH18 — a write that lands BETWEEN the page\'s reads never yields a MIXED answer: either one snapshot (200, rows and cursor from the same store state) or a refusal (503); never old rows under a newer cursor', T, async () => {
  await W.plantFrontier();
  let armed = false, changed = false, createdId = null;
  const proxy = await interpose({
    afterForward: async (q) => {
      if (!armed || changed || !LEGACY_READ(q)) return;
      changed = true;                                                  // the legacy rows have been read; now the store moves under the page
      await W.update(`DELETE { <${node(1)}> <${COLUMN_AFTER}> ?v } INSERT { <${node(1)}> <${COLUMN_AFTER}> "review-changed" } WHERE { <${node(1)}> <${COLUMN_AFTER}> ?v }`);
      const written = await W.send('POST', '/api/cards', { title: 'snapshot companion', createdBy: 'ada' });
      assert.equal(written.status, 201, `PRECONDITION: the interleaved write applied (${written.status} ${written.text.slice(0, 200)})`);
      createdId = written.json.id;
    },
  });
  let server = null;
  try {
    server = await W.startRest({ SCRUM_GRAPH_EXECUTOR_URL: proxy.url });
    armed = true;
    const before = Number((await W.health()).commitSeq);
    const r = await server.get(`/api/changes?since=${SINCE_ALL}&history=true`, { once: true });
    const after = Number((await W.health()).commitSeq);
    assert.ok(changed && after > before, `PRECONDITION: a write landed between the page's reads (fired ${changed}; commitSeq ${before} -> ${after})`);
    if (r.status === 503) return;                                      // refusing is allowed: the contract's retry-once-or-refuse
    assert.equal(r.status, 200, `a page is a snapshot or a refusal (got ${r.status}: ${r.text.slice(0, 200)})`);
    const col = r.json.changes.find((x) => x.seq === 1)?.column;
    const hasNew = r.json.changes.some((x) => x.id === createdId);
    const cursorCommit = Number(String(r.json.cursor).split('.')[4]);
    const oldWorld = col === 'backlog' && !hasNew && cursorCommit === before;
    const newWorld = col === 'review-changed' && hasNew && cursorCommit >= before + 1;
    assert.ok(oldWorld || newWorld, `one store state, not a mix: seq 1 column ${col}, the new card served ${hasNew}, cursor at commit ${cursorCommit} (the store was at ${before}, then ${after})`);
  } finally {
    await W.update(`DELETE { <${node(1)}> <${COLUMN_AFTER}> ?v } INSERT { <${node(1)}> <${COLUMN_AFTER}> "backlog" } WHERE { <${node(1)}> <${COLUMN_AFTER}> ?v }`).catch(() => {});
    if (server) await server.stop(); await proxy.close();
  }
});

test('#2274 — a read of this file asks again when the store moved under it, and only then: twice moved is refused, the next answer is the page, and after five asks the refusal stands', T, async () => {
  await W.plantFrontier();
  let moves = 0, most = 2, armed = false, queries = 0;
  const proxy = await interpose({
    afterForward: async (q) => {
      queries += 1;
      if (!armed || !LEGACY_READ(q) || moves >= most) return;
      moves += 1; const r = await W.send('POST', '/api/cards', { title: `moved ${moves}`, createdBy: 'ada' }); assert.equal(r.status, 201);
    },
  });
  let server = null;
  try {
    server = await W.startRest({ SCRUM_GRAPH_EXECUTOR_URL: proxy.url });
    const url = `/api/changes?since=${SINCE_ALL}&history=true`;
    armed = true; const refused = await server.get(url, { once: true });
    assert.equal(moves, 2, 'PRECONDITION: the store moved under both of the page\'s tries'); assert.equal(refused.status, 503); assert.match(refused.json.error, /the store moved while this answer was being read.*ask again/);
    moves = 0; const r = await server.get(url);
    assert.equal(moves, 2, 'PRECONDITION: and again under this one'); assert.equal(r.status, 200, r.text.slice(0, 200));
    moves = 0; most = Infinity; const never = await server.get(url);
    assert.equal(never.status, 503, 'a store that never settles is still refused'); assert.equal(moves, 10, 'after five asks of two tries each');
    armed = false; await W.plantFrontier({ commitSeq: null });
    const costOf = async (o) => { const from = queries; const x = await server.get(url, o); assert.equal(x.status, 503); assert.doesNotMatch(x.json.error, /the store moved/); return queries - from; };
    const one = await costOf({ once: true }); assert.ok(one >= 1, 'PRECONDITION: a refusal costs the store a query'); assert.equal(await costOf(), one, 'any other refusal is asked once');
  } finally { if (server) await server.stop(); await proxy.close(); }
});

// ── CH19 post-F refusal records ──
test('#1762 S3 CH19 — after F, a S2 refusal record is SERVED: op refused, no log seq, its status, rule, route, actor, entity and recorded time; two refusals of one entity are two rows (never collapsed)', T, async () => {
  await W.plantFrontier();
  const t0 = Date.now() - 2000;
  const entity = { kind: 'card', id: `uuid-ch19-${crypto.randomUUID().slice(0, 8)}` };
  for (const n of [1, 2]) {
    const r = await W.send('POST', '/api/refusals', { actor: 'ada', rule: '#755 work gate', reason: `refused ${n}`, entity, route: 'mcp card_create' });
    assert.equal(r.status, 201, `PRECONDITION: the refusal is recorded (${r.status} ${r.text.slice(0, 200)})`);
  }
  const records = await W.q(`SELECT DISTINCT ?s WHERE { ?s a <${RS}RefusalRecord> }`);
  assert.ok(records.length >= 2, `PRECONDITION: the store holds the S2 records (${records.length})`);
  const rows = (await changesOf()).changes.filter((r) => r.op === 'refused' && String(r.id ?? '').endsWith(entity.id));   // a bare id or the entity IRI: the row's id form for a record is not pinned
  assert.equal(rows.length, 2, `each record is a row, and two refusals of one entity are not collapsed (got ${JSON.stringify(rows)})`);
  for (const r of rows) {
    assert.equal(r.seq, null, 'a post-F refusal has no log seq');
    assert.equal(r.kind, 'card'); assert.equal(r.by, 'ada');
    assert.equal(Number(r.status), 403, 'its status');
    assert.ok(String(r.rule).includes('#755'), `its rule (got ${JSON.stringify(r.rule)})`);
    assert.equal(r.route, 'mcp card_create', 'its trusted route');
    assert.ok(Date.parse(r.at) >= t0 && Date.parse(r.at) <= Date.now() + 2000, `its recorded time (got ${r.at})`);
  }
});

// ── CH20 one row per (opId, part) ──
test('#1762 S3 CH20 — a write that has BOTH a log-born receipt and a native activity is served ONCE: no two rows share (opId, part), and the native part metadata is kept', T, async () => {
  await W.plantFrontier();
  const t0 = new Date(Date.now() - 2000).toISOString();
  const written = await W.send('POST', '/api/memories', { owner: 'ada', title: 'dedupe row', body: 'once' });
  assert.equal(written.status, 201, `PRECONDITION: the memory is written (${written.status} ${written.text.slice(0, 200)})`);
  const all = (await changesOf(`since=${encodeURIComponent(t0)}&history=true`)).changes;
  const mine = all.filter((x) => x.kind === 'memory' && String(x.id).endsWith(written.json.id));
  assert.equal(mine.length, 1, `one write, one row, not the receipt plus the activity (got ${JSON.stringify(mine)})`);
  assert.ok(mine[0].graph && mine[0].graph.opId && Number.isInteger(mine[0].graph.part) && mine[0].graph.commitSeq != null, `the row keeps the native provenance (got ${JSON.stringify(mine[0].graph)})`);
  const keys = all.filter((x) => x.graph?.opId != null).map((x) => `${x.graph.opId}/${x.graph.part}`);
  assert.equal(new Set(keys).size, keys.length, 'and across the whole window no (opId, part) is served twice');
});

// ── CH21 cutoff precision ──
test('#1762 S3 CH21 — the `since` cutoff compares the FULL instant: .0005Z excludes an event recorded at .000Z, an instant a sub-millisecond BEFORE it includes it, and the instant itself includes it', T, async () => {
  await W.plantFrontier();
  const seqsAt = async (since) => new Set((await changesOf(`since=${encodeURIComponent(since)}&history=true`)).changes.filter((r) => r.seq != null).map((r) => r.seq));
  assert.ok((await seqsAt('2026-10-20T10:01:00.000Z')).has(1), 'CONTROL: the cutoff at the event\'s own instant includes it');
  assert.ok((await seqsAt('2026-10-20T10:00:59.9995Z')).has(1), 'a cutoff half a millisecond BEFORE it includes it');
  const after = await seqsAt('2026-10-20T10:01:00.0005Z');
  assert.ok(!after.has(1), 'a cutoff half a millisecond AFTER it excludes it: millisecond rounding is not the same instant');
  assert.ok(after.has(2), 'CONTROL: the window is not simply empty (seq 2, recorded a minute later, is in)');
});

// ── CH22 the validator, at the endpoint ──
test('#1762 S3 CH22a — a frontierLogSeq beyond the safe integers (9007199254740993, which a double rounds to ...992) is refused 503 HISTORY_FRONTIER_INVALID, never served rounded', T, async () => {
  await W.plantFrontier({ logSeq: `"9007199254740993"^^<${XSD}integer>` });
  const r = await W.get(`/api/changes?since=${SINCE_ALL}&history=true`);
  assert.equal(r.status, 503, `(got ${r.status}: ${r.text.slice(0, 200)})`);
  assert.equal(r.json?.code, 'HISTORY_FRONTIER_INVALID');
  assert.equal(r.json?.changes, undefined);
});
const MARKER_COMMIT = 'urn:ex:commitSeq';
for (const [label, rewrite] of [
  ['the marker answers with NO commitSeq', (b) => b.filter((x) => !(x.src?.value === 'marker' && x.p?.value === MARKER_COMMIT))],
  ['the marker answers with TWO contradictory commitSeq values', (b) => [...b, { src: { type: 'literal', value: 'marker' }, p: { type: 'uri', value: MARKER_COMMIT }, o: { type: 'literal', datatype: `${XSD}integer`, value: '0' } }]],
]) {
  test(`#1762 S3 CH22b — F present and ${label}: a 503, never a served page (the marker is part of what a valid frontier is checked against)`, T, async () => {
    await W.plantFrontier();
    const proxy = await interpose({ rewrite: async (q, buf) => { if (!FRONTIER_READ(q)) return null; const j = JSON.parse(buf.toString()); j.results.bindings = rewrite(j.results.bindings); return Buffer.from(JSON.stringify(j)); } });
    let server = null;
    try {
      server = await W.startRest({ SCRUM_GRAPH_EXECUTOR_URL: proxy.url });
      proxy.state.rewritten = 0;
      const r = await server.get(`/api/changes?since=${SINCE_ALL}&history=true`);
      assert.ok(proxy.state.rewritten >= 1, `PRECONDITION: the interposer rewrote the frontier read (${proxy.state.rewritten})`);
      assert.equal(r.status, 503, `(got ${r.status}: ${r.text.slice(0, 200)})`);
      // WHICH code a malformed MARKER gets is not pinned: it is not a fault of F (HISTORY_FRONTIER_INVALID) but of the store's own answer (GRAPH_EXECUTOR_UNAVAILABLE); both name a refusal
      assert.ok(['HISTORY_FRONTIER_INVALID', 'GRAPH_EXECUTOR_UNAVAILABLE'].includes(r.json?.code), `named, not a 200 and not a bare 500 (got ${r.json?.code})`);
      assert.equal(r.json?.changes, undefined);
    } finally { if (server) await server.stop(); await proxy.close(); }
  });
}

// ── CH23 the post-guard seam ──
test('#1762 S3 CH23 — the executor answers everything EXCEPT the frontier read (the cards guard has passed): 503 GRAPH_EXECUTOR_UNAVAILABLE, never a log-only answer and never CARDS_UNAVAILABLE', T, async () => {
  await W.plantFrontier();
  const proxy = await interpose({ intercept: async (q) => (FRONTIER_READ(q) ? { status: 500, body: JSON.stringify({ error: 'injected: the frontier read failed' }) } : null) });
  let server = null;
  try {
    server = await W.startRest({ SCRUM_GRAPH_EXECUTOR_URL: proxy.url });
    proxy.state.intercepted = 0;
    const r = await server.get(`/api/changes?since=${SINCE_ALL}&history=true`);
    assert.ok(proxy.state.intercepted >= 1, `PRECONDITION: the frontier read was made to fail (${proxy.state.intercepted})`);
    assert.equal(r.status, 503, `(got ${r.status}: ${r.text.slice(0, 200)})`);
    assert.equal(r.json?.code, 'GRAPH_EXECUTOR_UNAVAILABLE', `the F read failing is named for what it is, not as the cards guard (got ${r.json?.code})`);
    assert.equal(r.json?.changes, undefined, 'and not a log-only answer');
  } finally { if (server) await server.stop(); await proxy.close(); }
});

// ── CH24 no F, but the store's marker is not readable ──
const MARKER_ROW = (x) => x.src?.value === 'marker';
for (const [label, rewrite] of [
  ['the marker answers with NO rows at all', (b) => b.filter((x) => !MARKER_ROW(x))],
  ['the marker answers with no commitSeq', (b) => b.filter((x) => !(MARKER_ROW(x) && x.p?.value === MARKER_COMMIT))],
  ['the marker answers with TWO contradictory commitSeq values', (b) => [...b, { src: { type: 'literal', value: 'marker' }, p: { type: 'uri', value: MARKER_COMMIT }, o: { type: 'literal', datatype: `${XSD}integer`, value: '0' } }]],
]) {
  test(`#1762 S3 CH24 — NO frontier and ${label}: 503 GRAPH_EXECUTOR_UNAVAILABLE with no rows and no cursor, never a log-only answer (confirmed absence of F is not enough without a readable store marker)`, T, async () => {
    await W.clearFrontier();
    const proxy = await interpose({ rewrite: async (q, buf) => { if (!FRONTIER_READ(q)) return null; const j = JSON.parse(buf.toString()); j.results.bindings = rewrite(j.results.bindings); return Buffer.from(JSON.stringify(j)); } });
    let server = null;
    try {
      server = await W.startRest({ SCRUM_GRAPH_EXECUTOR_URL: proxy.url });
      proxy.state.rewritten = 0;
      const r = await server.get(`/api/changes?since=${SINCE_ALL}&history=true`);
      assert.ok(proxy.state.rewritten >= 1, `PRECONDITION: the interposer rewrote the marker read (${proxy.state.rewritten})`);
      assert.equal(r.status, 503, `(got ${r.status}: ${r.text.slice(0, 200)})`);
      assert.equal(r.json?.code, 'GRAPH_EXECUTOR_UNAVAILABLE', `named (got ${r.json?.code})`);
      assert.equal(r.json?.changes, undefined, 'no rows (no log fallback)');
      assert.equal(r.json?.cursor, undefined, 'and no cursor');
    } finally { if (server) await server.stop(); await proxy.close(); }
  });
}

// ── CH25 a post keeps the conversations unit's payload, redaction and paging when F and native history are on ──
/** every row that names `id`, as `op:title`, in a default view and a history view: the shape of what a reader of the post sees */
async function postViews(id) {
  const out = {};
  for (const [label, qs] of [['default', `since=${SINCE_ALL}`], ['history', `since=${SINCE_ALL}&history=true`]]) {
    const j = await changesOf(qs);
    out[label] = j.changes.filter((r) => r.kind === 'conversation' && String(r.id ?? '').endsWith(id)).map((r) => `${r.op}:${r.title}`).sort();
  }
  return out;
}
// `history: true` is what the runtime's own client attaches to every write after F (core/graph-client.mjs): without it the redaction records no activity, which is not a write the board makes
const redactPost = async (id) => {
  const r = await createGraphClient({ baseUrl: W.exec.baseUrl, expectedDatasetId: WB_DATASET }).update({ kind: 'post.redact', history: true, opId: `urn:ex:op/redact/${id}`, actor: `${PERSON}ada`, post: { id }, authorityRef: 'test-authority-ref', occurredAt: new Date().toISOString() });
  assert.equal(r.outcome, 'APPLIED', `PRECONDITION: the post is redacted (${JSON.stringify(r)})`);
};
test('#1762 S3 CH25a — a VISIBLE post written AFTER F reads as it does with F absent: op post, its text as the title, in the default AND the history view (the conversations unit stays authoritative for payload)', T, async () => {
  await W.plantFrontier();                                    // F first: the post is a NATIVE write past F, the case the review reproduced
  const body = `POST PAYLOAD MUST SURVIVE S3 ${crypto.randomUUID().slice(0, 8)}`;
  const created = await W.send('POST', '/api/conversations', { author: 'ada', body });
  assert.equal(created.status, 201, `PRECONDITION: the post is written (${created.status} ${created.text.slice(0, 200)})`);
  const withF = await postViews(created.json.id);
  const row = (await changesOf(`since=${SINCE_ALL}&history=true`)).changes.find((r) => r.kind === 'conversation' && String(r.id ?? '').endsWith(created.json.id));
  await W.clearFrontier();
  const without = await postViews(created.json.id);
  assert.deepEqual(without.history, [`post:${body}`], `CONTROL: with no F the post is one row carrying its text (got ${JSON.stringify(without)})`);
  assert.deepEqual(withF, without, 'with F present the post is the same rows with the same text, in both views: a generic activity row never replaces it');
  assert.equal(withF.default.length, 1, 'exactly ONE row in the default (latest) view'); assert.equal(withF.history.length, 1, 'and exactly one in the history view: never the post and a twin');
  assert.ok(row?.graph?.opId && Number.isInteger(row.graph.part) && typeof row.graph.nativeOp === 'string', `and it keeps the native provenance: opId, part and nativeOp (got ${JSON.stringify(row?.graph)})`);
});
test('#1762 S3 CH25b — a post REDACTED after F carries NONE of its text in the answer, reads as it does with F absent, and a visible post beside it keeps its text', T, async () => {
  await W.plantFrontier();
  const secret = `REDACTED SECRET ${crypto.randomUUID().slice(0, 8)}`, visible = `VISIBLE ${crypto.randomUUID().slice(0, 8)}`;
  const a = await W.send('POST', '/api/conversations', { author: 'ada', body: secret });
  const b = await W.send('POST', '/api/conversations', { author: 'bob', body: visible });
  assert.equal(a.status, 201); assert.equal(b.status, 201);
  await redactPost(a.json.id);
  const withF = await postViews(a.json.id), visibleWithF = await postViews(b.json.id);
  const all = await W.get(`/api/changes?since=${SINCE_ALL}&history=true`);
  assert.ok(!all.text.includes(secret), 'no part of the answer carries the redacted text');
  assert.ok(all.text.includes(visible), 'and the visible post beside it still carries its text');
  await W.clearFrontier();
  const without = await postViews(a.json.id);
  assert.ok(without.history.length >= 1 && without.history.every((x) => x.endsWith(':null') || x.startsWith('redact:')), `CONTROL: with no F every row naming the redacted post has a null title (got ${JSON.stringify(without)})`);
  assert.deepEqual(withF, without, 'with F present the redacted post reads exactly as with F absent');
  assert.deepEqual(visibleWithF, await postViews(b.json.id), 'and the visible post is unchanged by F');
});

test('#1762 S3 CH27 — walking BACKWARD one post per page over visible and redacted posts written after F: each post is served once with its text (the redacted one never), no (opId, part) twice, native provenance present, and the walk equals the no-F walk in both views', T, async () => {
  await W.plantFrontier();
  const secret = `PAGING SECRET ${crypto.randomUUID().slice(0, 8)}`;
  const ids = [];
  for (const body of ['PAGING VISIBLE A', secret, 'PAGING VISIBLE C']) {
    const r = await W.send('POST', '/api/conversations', { author: 'ada', body });
    assert.equal(r.status, 201, `PRECONDITION: the post is written (${r.status} ${r.text.slice(0, 200)})`); ids.push(r.json.id);
  }
  await redactPost(ids[1]);
  const walk = async (history) => {
    let before = null; const rows = [];
    for (let pages = 0; pages < 20; pages++) {
      const r = await W.get(`/api/changes?since=${SINCE_ALL}&limitPosts=1&limitCards=500${history ? '&history=true' : ''}${before ? `&before=${encodeURIComponent(before)}` : ''}`);
      assert.equal(r.status, 200, `a page answers (got ${r.status}: ${r.text.slice(0, 200)})`);
      assert.ok(!r.text.includes(secret), 'the redacted text is absent from every page');
      rows.push(...r.json.changes.filter((x) => x.kind === 'conversation' && ids.includes(x.id)));
      if (!r.json.nextBefore) return rows;
      assert.notEqual(before, r.json.nextBefore, 'the walk moves');
      before = r.json.nextBefore;
    }
    assert.fail('the backward walk did not end in 20 pages');
  };
  const withF = { latest: await walk(false), history: await walk(true) };
  for (const [view, rows] of Object.entries(withF)) {
    assert.ok(rows.some((x) => x.id === ids[0] && x.title === 'PAGING VISIBLE A'), `${view}: the first visible post is served with its text`);
    assert.ok(rows.some((x) => x.id === ids[2] && x.title === 'PAGING VISIBLE C'), `${view}: and the second`);
    const keys = rows.map((x) => `${x.graph?.opId}/${x.graph?.part}`);
    assert.equal(new Set(keys).size, keys.length, `${view}: no (opId, part) twice across the walk`);
    for (const row of rows) assert.ok(Number.isInteger(row.graph?.part) && typeof row.graph?.nativeOp === 'string', `${view}: native provenance present (got ${JSON.stringify(row)})`);
  }
  await W.clearFrontier();
  const normal = (rows) => rows.map((x) => JSON.stringify([x.id, x.op, x.title])).sort();
  assert.deepEqual(normal(withF.latest), normal(await walk(false)), 'the latest-view walk equals the no-F walk');
  assert.deepEqual(normal(withF.history), normal(await walk(true)), 'and so does the history-view walk');
});

// ── CH26 no F, a store marker whose terms are malformed ──
const MARKER_FAULTS = [
  ['incarnation is not an incarnation', 'urn:ex:incarnation', { type: 'literal', value: 'not-an-incarnation' }],
  ['incarnation is a URI', 'urn:ex:incarnation', { type: 'uri', value: 'urn:ex:not-a-literal' }],
  ['epoch is zero', 'urn:ex:epoch', { type: 'literal', datatype: `${XSD}integer`, value: '0' }],
  ['epoch is a string, not an integer', 'urn:ex:epoch', { type: 'literal', datatype: `${XSD}string`, value: '1' }],
  ['epoch is a URI', 'urn:ex:epoch', { type: 'uri', value: '1' }],
  ['commitSeq is negative', 'urn:ex:commitSeq', { type: 'literal', datatype: `${XSD}integer`, value: '-1' }],
  ['commitSeq is a URI', 'urn:ex:commitSeq', { type: 'uri', value: '10' }],
  ['commitSeq is a string, not an integer', 'urn:ex:commitSeq', { type: 'literal', datatype: `${XSD}string`, value: '10' }],
  ['commitSeq is past the safe integers', 'urn:ex:commitSeq', { type: 'literal', datatype: `${XSD}integer`, value: '9007199254740993' }],
];
for (const [label, pred, term] of MARKER_FAULTS) {
  test(`#1762 S3 CH26 — NO frontier and ${label}: 503 GRAPH_EXECUTOR_UNAVAILABLE with no rows and no cursor (no-F needs a genuinely readable marker, not three cardinalities)`, T, async () => {
    await W.clearFrontier();
    const proxy = await interpose({ rewrite: async (q, buf) => { if (!FRONTIER_READ(q)) return null; const j = JSON.parse(buf.toString()); j.results.bindings = j.results.bindings.map((b) => (MARKER_ROW(b) && b.p?.value === pred ? { ...b, o: term } : b)); return Buffer.from(JSON.stringify(j)); } });
    let server = null;
    try {
      server = await W.startRest({ SCRUM_GRAPH_EXECUTOR_URL: proxy.url });
      proxy.state.rewritten = 0;
      const r = await server.get(`/api/changes?since=${SINCE_ALL}&history=true`);
      assert.ok(proxy.state.rewritten >= 1, `PRECONDITION: the interposer rewrote the marker read (${proxy.state.rewritten})`);
      assert.equal(r.status, 503, `(got ${r.status}: ${r.text.slice(0, 200)})`);
      assert.equal(r.json?.code, 'GRAPH_EXECUTOR_UNAVAILABLE', `named (got ${r.json?.code})`);
      assert.equal(r.json?.changes, undefined, 'no rows (no log fallback)');
      assert.equal(r.json?.cursor, undefined, 'and no cursor');
    } finally { if (server) await server.stop(); await proxy.close(); }
  });
}

// ── CH28 F has ONE shape: the five history fields are required for /api/changes too ──
for (const field of ['Root', 'LeafCount', 'Tree', 'Format', 'Commitment']) {
  test(`#1762 S3 CH28 — an F WITHOUT frontierHistory${field} is invalid in the reader too (the contract author's ruling: one F shape, S6 only writes a complete certified F): 503 HISTORY_FRONTIER_INVALID, no rows`, T, async () => {
    await W.plantFrontier({}, { omitHistory: [field] });
    const r = await W.get(`/api/changes?since=${SINCE_ALL}&history=true`);
    assert.equal(r.status, 503, `(got ${r.status}: ${r.text.slice(0, 200)})`);
    assert.equal(r.json?.code, 'HISTORY_FRONTIER_INVALID');
    assert.equal(r.json?.changes, undefined);
  });
}
for (const [label, field, term] of [
  ['the leaf count is a string', 'LeafCount', '"13"'],
  ['the leaf count is zero (L = 0 is never published)', 'LeafCount', `"0"^^<${XSD}integer>`],
  ['the tree is a literal, not an IRI', 'Tree', '"urn:scrum:history-tree:not-an-iri"'],
  ['the root is not 64 lowercase hex (63 characters)', 'Root', `"${'a'.repeat(63)}"`],
  ['the root is uppercase hex', 'Root', `"${'A'.repeat(64)}"`],
  ['the format is not hist-v1', 'Format', '"hist-v0"'],
]) {
  test(`#1762 S3 CH28 — a history field of the wrong type or range (${label}): 503 HISTORY_FRONTIER_INVALID, no rows`, T, async () => {
    await W.plantFrontier({}, { historyFields: { [field]: term } });
    const r = await W.get(`/api/changes?since=${SINCE_ALL}&history=true`);
    assert.equal(r.status, 503, `(got ${r.status}: ${r.text.slice(0, 200)})`);
    assert.equal(r.json?.code, 'HISTORY_FRONTIER_INVALID');
    assert.equal(r.json?.changes, undefined);
  });
}
test('#1762 S3 CH28 — the reader recomputes the COMMITMENT but does not walk the tree: with F\'s fields consistent and the tree graph it names ABSENT, /api/changes still serves (the tree is the lane\'s proof, not the reader\'s)', T, async () => {
  const { h } = await W.plantFrontier();
  const tree = (await W.q(`SELECT ?t WHERE { GRAPH <${BK}> { <${FR}> <urn:ex:frontierHistoryTree> ?t } }`))[0].t.value;
  await W.update(`DELETE WHERE { GRAPH <${tree}> { ?s ?p ?o } }`);
  const r = await W.get(`/api/changes?since=${SINCE_ALL}&history=true`);
  assert.equal(r.status, 200, `S3 serves no coverage-dependent advance, so it does not read the tree (got ${r.status}: ${r.text.slice(0, 200)}; marker commitSeq ${h.commitSeq})`);
});

// CH9 runs LAST: it kills the shared executor, so every row after it would fail for that reason alone
// ── CH9 ──
test('#1762 S3 CH9 CONTROL — the executor unreachable is a 503, never a log-only answer (A3: already true today with the graph units on; the code is measured below)', T, async () => {
  await W.plantFrontier();
  await killExecutor(W.exec);
  const r = await W.get(`/api/changes?since=${SINCE_ALL}&history=true`);
  assert.equal(r.status, 503, `(got ${r.status}: ${r.text.slice(0, 200)})`);
  // MEASURED at main 909de8a, in this world: the route-level cards guard answers first, with CARDS_UNAVAILABLE. Contract v2 names GRAPH_EXECUTOR_UNAVAILABLE for
  // "executor unreachable, or the F read fails". Both are accepted until the contract says which one a request in this world gets (asked on #1762).
  assert.ok(['GRAPH_EXECUTOR_UNAVAILABLE', 'CARDS_UNAVAILABLE'].includes(r.json?.code), `the refusal names why (got ${r.json?.code})`);
  assert.equal(r.json?.changes, undefined, 'and not a log-only answer');
});
