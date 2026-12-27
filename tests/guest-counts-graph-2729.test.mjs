/**
 * #2729 slice 2 — THE REAL LOGBORN SAVE PATH AND THE COMPACT AGGREGATE.
 *
 * The replica projection (core/graph-replica.mjs, flag OFF) is pinned by C13 in tests/guest-counts-2729.test.mjs. This
 * file pins the OTHER half: the logborn unit's COMPILED writes (flag ON, SCRUM_GRAPH_UNIT_DELIVERIES=1), which is what
 * production stores. It proves a WRITE, then an ACTUAL GRAPH QUERY, never a projection re-read.
 *
 * The compiled update is the exact SPARQL the executor receives (createGraphClient.update compiles locally and POSTs
 * the text; core/graph-client.mjs), so executing it in THIS process over oxigraph is the save path itself. G1–G4 run
 * here (npm oxigraph, no python, no network). G5 runs the same writes through the client and a real python executor; it
 * SKIPS without pyoxigraph (a skip is not a pass).
 *
 *   G0  THE COMPILER'S OUTPUT (pure): a counter-bearing modelcall.create writes the three numbers as DOMAIN triples,
 *       ZERO INCLUDED; a caller that carries none writes none.
 *   G0b AN OLD REQUEST RESENT KEEPS ITS DIGEST: the counters are LEFT OUT of the canonical record when absent.
 *   G1  THE SAVE WRITES THE NUMBERS, ZERO INCLUDED (write, then an actual graph query).
 *   G2  AN OLDER ROW CARRIES NONE: the aggregate still returns it, its counters UNBOUND, so the reader counts it
 *       SEPARATELY, never as a clean zero.
 *   G3  THE AGGREGATE READS THEM: callCountsQuery returns a seat's calls over the window — id, time and the three
 *       numbers only, never the entity JSON — and guestCounts folds them to the saved counts.
 *   G4  STALE MESSAGE CLOSINGS: a delivery whose step is a stale failure in the fixed window is found by
 *       staleMessageQuery; another reason and an out-of-window one are not.
 *   G5  THE CLIENT/TRANSPORT path (skipped here): the same writes through createGraphClient and a real executor.
 *
 * Synthetic seats only: quill is made up.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import oxigraph from 'oxigraph';
import { PROJECT_DIR } from './helpers/harness.mjs';
import { spawnExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { compile, staticCheck, canonicalize, digestOf } from '../core/graph-compiler.mjs';
import { callCountsQuery, callCountFromRow, staleMessageQuery, staleMessageFromRow, stepIri } from '../core/unit3-graph.mjs';
import { guestCounts, COUNT_WINDOW_MS } from '../core/guest-counts.mjs';

const Q = 'https://scrumboard.local/ns#';
const ACTOR = 'urn:ex:seat/quill';
const AT = (m) => `2026-12-27T10:${String(m).padStart(2, '0')}:00.000Z`;
const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const SINCE = new Date(NOW - COUNT_WINDOW_MS).toISOString();
let seq = 0;
const op = (tag) => `urn:ex:op/t2729/${tag}/${process.pid}/${++seq}`;
const callIri = (id) => `https://scrumboard.local/model-call/${id}`;

/** A `modelcall.create` intention in the exact shape graphCreateModelCall builds; `counters` omitted = an older caller. */
function callIntention({ id, agent = 'quill', at = AT(1), counters }) {
  return {
    kind: 'modelcall.create', opId: op(`call-${id}`), actor: ACTOR,
    call: { iri: callIri(id), agent, model: 'm', calledAt: at, cost: '0.1', producedPost: null, postedText: null,
      requestId: `rq-${id}-aaaaaaaa`, entityJson: '{}', ...counters },
  };
}
const deliveryIntention = (id, conversation, offeredAt) => ({
  kind: 'delivery.create', opId: op(`dlv-${id}`), actor: ACTOR,
  delivery: { iri: `https://scrumboard.local/delivery/${id}`, deliveredTo: 'quill', ofConversation: `https://scrumboard.local/entity/${conversation}`,
    source: 'fanout', offeredAt, step: { iri: stepIri(`https://scrumboard.local/delivery/${id}`, 1), index: '1', state: 'offered', at: offeredAt, source: 'fanout', creator: 'board' } },
});
const stepIntention = (id, at, reason) => ({
  kind: 'delivery.step', opId: op(`dlv-step-${id}`), actor: ACTOR,
  target: { iri: `https://scrumboard.local/delivery/${id}`, expectedVersion: '1', openFor: null, inTurnFor: null },
  step: { iri: stepIri(`https://scrumboard.local/delivery/${id}`, 2), index: '2', state: 'failed', at, source: 'runner', creator: 'quill', reason },
});

/** Compile + apply ONE intention to an in-process oxigraph — the exact update the executor applies. */
function apply(store, intention) { const { sparql } = compile(intention); store.update(sparql); return intention; }
/** The executor initialises the commit marker; a store without one applies nothing (the update reads it to bump it). */
function freshStore() {
  const store = new oxigraph.Store();
  store.add(oxigraph.quad(oxigraph.namedNode('urn:ex:dataset'), oxigraph.namedNode('urn:ex:commitSeq'),
    oxigraph.literal('0', oxigraph.namedNode('http://www.w3.org/2001/XMLSchema#integer')), oxigraph.namedNode('urn:scrum:bookkeeping:executor')));
  return store;
}
const term = (t) => (t == null ? undefined : { value: t.value, type: t.termType === 'NamedNode' ? 'uri' : (t.termType === 'BlankNode' ? 'bnode' : 'literal') });
const rowsOf = (store, sparql) => store.query(sparql).map((m) => Object.fromEntries([...m].map(([k, t]) => [k, term(t)])));

// ── G0 pure: the compiler's own output (runs everywhere) ──────────────────────────────

test('#2729 G0 the compiler writes the three counters as DOMAIN triples, ZERO INCLUDED, and writes none for a caller that carries none', () => {
  const zero = callIntention({ id: 'g0-zero', counters: { notesNotKept: 0, failedLookups: 0, failedWake: 0 } });
  const { sparql } = compile(zero);
  const check = staticCheck(sparql, zero.opId);
  assert.ok(check.ok, check.errors.join('; '));
  const counters = check.triples.filter((t) => t.block === 'INSERT' && /notesNotKept|failedLookups|failedWake/.test(t.p));
  assert.equal(counters.length, 3, 'three counter triples are written');
  for (const t of counters) {
    assert.equal(t.cat, 'DOMAIN', `${t.p} is a domain triple`);
    // ZERO IS A REAL ZERO: the guarded object is bound to "0", never dropped by a falsy check
    assert.ok(sparql.includes(`BOUND(?ok), "0", ?u) AS ${t.o})`), `${t.p} is bound to zero: ${t.o}`);
  }
  const bare = compile(callIntention({ id: 'g0-bare' }));
  for (const p of ['notesNotKept', 'failedLookups', 'failedWake']) assert.ok(!bare.sparql.includes(`ns#${p}`), `no counter, no ${p} triple`);
});

test('#2729 G0b an OLD request resent keeps its digest: the canonical record leaves the counters out when absent', () => {
  // The exact record the pre-#2729 compiler canonicalised, key order included: a request from before the numbers
  // existed, resent with the same requestId, must canonicalise to THIS and keep its digest.
  const oldKeys = ['iri', 'agent', 'model', 'calledAt', 'cost', 'producedPost', 'postedText', 'requestId', 'entityJson'];
  const base = { kind: 'modelcall.create', opId: 'urn:ex:op/t2729/g0b/fixed', actor: ACTOR,
    call: { iri: callIri('g0b-bare'), agent: 'quill', model: 'm', calledAt: AT(1), cost: '0.1', producedPost: null, postedText: null, requestId: 'rq-g0b-aaaaaaaa', entityJson: '{}' } };
  const bare = canonicalize(base);
  assert.deepEqual(Object.keys(bare.record.call), oldKeys, 'no counter key on the canonical record when the caller carried none');
  assert.equal(digestOf(canonicalize({ ...base })), digestOf(bare), 'the same old request resends to the same digest');
  // a counter-bearing row keeps them (zero included) and so canonicalises to a DIFFERENT record
  const withCounters = canonicalize({ ...base, call: { ...base.call, notesNotKept: 0, failedLookups: 0, failedWake: 0 } });
  assert.deepEqual([withCounters.record.call.notesNotKept, withCounters.record.call.failedLookups, withCounters.record.call.failedWake], ['0', '0', '0']);
  assert.notEqual(digestOf(withCounters), digestOf(bare), 'a row that counted is a different record from one that did not');
});

// ── G1–G4 the real save path, executed over oxigraph in this process ──────────────────

test('#2729 G1 a saved call persists the three counters, ZERO INCLUDED (write, then an actual graph query)', () => {
  const store = freshStore();
  apply(store, callIntention({ id: 'g1-zero', counters: { notesNotKept: 0, failedLookups: 0, failedWake: 0 } }));
  apply(store, callIntention({ id: 'g1-hit', at: AT(2), counters: { notesNotKept: 2, failedLookups: 1, failedWake: 1 } }));
  const vals = (id, p) => rowsOf(store, `SELECT ?o WHERE { <${callIri(id)}> <${Q}${p}> ?o }`).map((r) => r.o.value).sort();
  assert.deepEqual(vals('g1-zero', 'notesNotKept'), ['0'], 'a saved zero is a real triple, not dropped');
  assert.deepEqual(vals('g1-zero', 'failedLookups'), ['0']);
  assert.deepEqual(vals('g1-zero', 'failedWake'), ['0']);
  assert.deepEqual(vals('g1-hit', 'notesNotKept'), ['2']);
  assert.deepEqual(vals('g1-hit', 'failedLookups'), ['1']);
  assert.deepEqual(vals('g1-hit', 'failedWake'), ['1']);
});

test('#2729 G2 an older row without counters writes none, and the aggregate counts it separately', () => {
  const store = freshStore();
  apply(store, callIntention({ id: 'g2-old', at: AT(3) }));   // no counters: an older caller
  assert.deepEqual(rowsOf(store, `SELECT ?o WHERE { <${callIri('g2-old')}> <${Q}notesNotKept> ?o }`), [], 'absence, never a confident zero');
  const rows = rowsOf(store, callCountsQuery({ agent: 'quill', since: SINCE })).map(callCountFromRow).filter(Boolean);
  const old = rows.find((r) => r.id === callIri('g2-old'));
  assert.ok(old, 'the older row is IN the aggregate (it matched on agent and time, with no type to check)');
  assert.deepEqual([old.notesNotKept, old.failedLookups, old.failedWake], [null, null, null], 'its counters are unbound, not zero');
  assert.equal(guestCounts({ calls: rows, now: NOW }).wakes.uncounted, 1, 'the reader counts it separately, never as clean');
});

test('#2729 G3 the aggregate returns only ids, times and the three numbers, and folds to the saved counts', () => {
  const store = freshStore();
  apply(store, callIntention({ id: 'g3-zero', counters: { notesNotKept: 0, failedLookups: 0, failedWake: 0 } }));
  apply(store, callIntention({ id: 'g3-hit', at: AT(2), counters: { notesNotKept: 2, failedLookups: 1, failedWake: 1 } }));
  apply(store, callIntention({ id: 'g3-old', at: AT(3) }));
  const sparql = callCountsQuery({ agent: 'quill', since: SINCE });
  assert.ok(!/entityJson/.test(sparql), 'the aggregate never names the whole-entity JSON');
  const counts = guestCounts({ calls: rowsOf(store, sparql).map(callCountFromRow).filter(Boolean), now: NOW });
  assert.equal(counts.wakes.notesNotKept, 2, 'g3-hit notes not kept');
  assert.equal(counts.wakes.failedLookups, 1);
  assert.equal(counts.wakes.failedWake, 1);
  assert.equal(counts.wakes.counted, 2, 'the zero row counts, contributing nothing');
  assert.equal(counts.wakes.uncounted, 1, 'the older row is counted separately');
});

test('#2729 G4 a stale message closing in the window is found; another reason and an older one are not', () => {
  const store = freshStore();
  apply(store, deliveryIntention('d-stale', 'p1', AT(1)));
  apply(store, stepIntention('d-stale', AT(5), 'stale'));
  apply(store, deliveryIntention('d-model', 'p2', AT(1)));
  apply(store, stepIntention('d-model', AT(6), 'model-failed'));
  apply(store, deliveryIntention('d-old', 'p3', AT(1)));
  apply(store, stepIntention('d-old', '2026-12-26T09:00:00.000Z', 'stale'));
  const found = rowsOf(store, staleMessageQuery({ to: 'quill', since: SINCE })).map(staleMessageFromRow).filter(Boolean);
  assert.deepEqual(found.map((m) => m.id), ['https://scrumboard.local/delivery/d-stale'], 'only the in-window stale closing');
  assert.equal(found[0].at, AT(5));
  const counts = guestCounts({ deliveries: found.map((m) => ({ id: m.id, events: [{ state: 'failed', reason: 'stale', at: m.at }] })), now: NOW });
  assert.equal(counts.messages.died, 1);
});

// ── G5 the client/transport path on a real python executor (skipped without pyoxigraph) ─

const PY = process.env.GRAPH_EXECUTOR_PYTHON || path.join(PROJECT_DIR, 'graph-executor', '.venv', 'bin', 'python');
const HAVE_PY = fs.existsSync(PY) && spawnSync(PY, ['-c', 'import pyoxigraph'], { stdio: 'ignore' }).status === 0;
const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY} (a skip is not a pass)`;
let proc, client, storeDir;
before(async () => {
  if (SKIP) return;
  const store = storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-graph-'));
  let port;
  ({ proc, port } = await spawnExecutor(['--store', store, '--port', '0', '--dataset-id', 'gc-2729-graph', '--create', '--exit-on-stdin-eof'], { stdin: 'pipe' }));
  client = createGraphClient({ baseUrl: `http://127.0.0.1:${port}`, expectedDatasetId: 'gc-2729-graph' });
});
after(async () => {
  // the executor is gone BEFORE its store folder is removed, or it could write into the folder again
  if (proc && proc.exitCode === null && proc.signalCode === null) { const gone = new Promise((r) => proc.once('exit', r)); proc.kill('SIGKILL'); await gone; }
  if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true });
});

test('#2729 G5 through the client and a real executor: the compiled write lands and the aggregate reads it back', { skip: SKIP, timeout: 240000 }, async () => {
  assert.equal((await client.update(callIntention({ id: 'g5-hit', at: AT(2), counters: { notesNotKept: 2, failedLookups: 1, failedWake: 1 } }))).outcome, 'APPLIED');
  const q = await client.query(callCountsQuery({ agent: 'quill', since: SINCE }));
  assert.ok(q.ok, q.reason);
  const rows = q.rows.map(callCountFromRow).filter(Boolean);
  assert.equal(guestCounts({ calls: rows, now: NOW }).wakes.notesNotKept, 2);
});

test('#2729 G6 the two compact reads are under a second for both guests over a day of records', { skip: SKIP, timeout: 240000 }, async () => {
  // A guest's 24-hour slice: the READ is the seat + the window, so its cost is the slice, not the whole ledger.
  for (const seat of ['quill', 'tess']) {
    for (let i = 0; i < 60; i++) {
      const at = new Date(NOW - i * 20 * 60_000).toISOString();
      assert.equal((await client.update(callIntention({ id: `${seat}-${i}`, agent: seat, at, counters: { notesNotKept: i % 3, failedLookups: i % 2, failedWake: i % 5 === 0 ? 1 : 0 } }))).outcome, 'APPLIED');
      if (i % 10 === 0) {
        const d = `dlv-${seat}-${i}`;
        assert.equal((await client.update(deliveryIntention(d, `p-${seat}-${i}`, at))).outcome, 'APPLIED');
        assert.equal((await client.update(stepIntention(d, at, 'stale'))).outcome, 'APPLIED');
      }
    }
  }
  for (const seat of ['quill', 'tess']) {
    for (const [what, sparql] of [['calls', callCountsQuery({ agent: seat, since: SINCE })], ['messages', staleMessageQuery({ to: seat, since: SINCE })]]) {
      const t0 = performance.now();
      const r = await client.query(sparql);
      const ms = performance.now() - t0;
      assert.ok(r.ok, r.reason);
      assert.ok(ms < 1000, `${seat}'s ${what} read took ${Math.round(ms)}ms: the compact aggregate must stay under a second`);
    }
  }
});
