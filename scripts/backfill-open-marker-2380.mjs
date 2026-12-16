#!/usr/bin/env node
/**
 * #2380 — BACKFILL THE OPEN MARKER, and COUNT THE DRIFT.
 *
 *   node scripts/backfill-open-marker-2380.mjs --executor <url> --dataset <id> [--apply]
 *
 * A delivery written before stage A carries no `scrum:openFor`. This finds every delivery the drain would take
 * (isOpenDelivery) that has no marker, and prints how many (`missing`). Without --apply that count is all it does:
 * it is the drift instrument (0 = every delivery the drain could take is marked). With --apply it writes one
 * `delivery.markOpen` per missing delivery.
 *
 * THIS SCRIPT ONLY EVER ADDS MARKERS. It never removes one. It counts and marks EXACTLY what the live writer would mark:
 * the SPARQL picks candidates by the pre-marker selector's rule (latest step offered/queued/failed, no marker), a cheap
 * superset, and each candidate's steps then go through isOpenDelivery, the drain's own rule. So a delivery the writer
 * closed (a fail-fast failure, the third failed claim) is neither "missing" nor marked: the drift count can read 0 once
 * stage A is live, and dead deliveries never get a marker nothing would ever remove. Each write is guarded on the version
 * this script read, the latest step's state and the absence of a marker, so a step that lands in between turns that
 * write into PRECONDITION_FAILED, never a stale marker. Every opId is derived from (delivery, version), so a re-run
 * replays receipts and writes nothing twice.
 *
 * The last line of output is one JSON object: {mode, missing, candidates, added, preconditionFailed, refused, seconds}.
 * `candidates` is the superset the SPARQL found; `missing` is the part isOpenDelivery says the drain would take.
 */
import { createGraphClient } from '../core/graph-client.mjs';
import * as U3 from '../core/unit3-graph.mjs';
import { isOpenDelivery } from '../core/delivery.mjs';

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const executor = opt('--executor'); const dataset = opt('--dataset'); const apply = args.includes('--apply');
if (!executor || !dataset) {
  console.error('usage: node scripts/backfill-open-marker-2380.mjs --executor <url> --dataset <id> [--apply]');
  process.exit(2);
}

const RS = 'https://scrumboard.local/ns#';
const BK = '<urn:scrum:bookkeeping:executor>';
const g = createGraphClient({ baseUrl: executor, expectedDatasetId: dataset, timeoutMs: 120000, label: 'backfill-open-marker-2380' });

// The latest step is the one whose index is the node's version (urn:ex:ver, in the bookkeeping graph), as the selector reads it.
const MISSING = `SELECT ?d ?to ?v WHERE {
  ?d a <${RS}Delivery> ; <${RS}deliveredTo> ?to .
  FILTER NOT EXISTS { ?d <${RS}openFor> ?m }
  GRAPH ${BK} { ?d <urn:ex:ver> ?v }
  ?s <${RS}stepOf> ?d ; <${RS}stepIndex> ?v ; <${RS}state> ?st .
  FILTER(?st IN ("offered", "queued", "failed"))
}`;

const t0 = Date.now();
const q = await g.query(MISSING);
if (!q.ok) { console.error(`the graph could not be read: ${q.reason}`); process.exit(1); }
const candidates = q.rows.map((r) => ({ iri: r.d.value, to: r.to.value, version: String(r.v.value) }));
// Each candidate's whole step list, in batches, so the drain's own rule (claims, fail-fast) decides what is open.
const steps = new Map();
for (let k = 0; k < candidates.length; k += 200) {
  const vals = candidates.slice(k, k + 200).map((c) => `<${c.iri}>`).join(' ');
  const sq = await g.query(`SELECT ?d ?i ?st ?r WHERE { VALUES ?d { ${vals} } ?s <${RS}stepOf> ?d ; <${RS}stepIndex> ?i ; <${RS}state> ?st . OPTIONAL { ?s <${RS}reason> ?r } }`);
  if (!sq.ok) { console.error(`the steps could not be read: ${sq.reason}`); process.exit(1); }
  for (const r of sq.rows) {
    const d = r.d.value;
    if (!steps.has(d)) steps.set(d, []);
    steps.get(d).push({ index: Number(r.i.value), state: r.st.value, ...(r.r ? { reason: r.r.value } : {}) });
  }
}
const wireOf = (iri) => {
  const events = (steps.get(iri) ?? []).sort((a, b) => a.index - b.index).map(({ index, ...e }) => e);
  return { state: events.at(-1)?.state, events };
};
const rows = candidates.filter((c) => isOpenDelivery(wireOf(c.iri)));
const out = { mode: apply ? 'apply' : 'dry-run', missing: rows.length, candidates: candidates.length, added: 0, preconditionFailed: 0, refused: 0 };
const refused = [];
if (apply) {
  for (const [k, r] of rows.entries()) {
    const res = await g.update({
      kind: 'delivery.markOpen', opId: `urn:ex:op/delivery/${U3.deliverySuffix(r.iri)}/mark-open/${r.version}`,
      actor: 'https://scrumboard.local/person/board', target: r.iri, seat: r.to, version: r.version,
    });
    if (res.outcome === 'APPLIED') out.added++;
    else if (res.outcome === 'PRECONDITION_FAILED') out.preconditionFailed++;
    else if (res.outcome === 'REJECTED') { out.refused++; refused.push(`${r.iri}: ${res.reason}`); }
    else { console.error(`${r.iri}: ${res.outcome} ${res.reason ?? ''} — stopped; a re-run is safe (every opId is derived)`); process.exit(1); }
    if ((k + 1) % 500 === 0) console.error(`marked ${k + 1}/${rows.length} (${Math.round((Date.now() - t0) / 1000)} s)`);
  }
}
for (const s of refused.slice(0, 20)) console.error(`  REFUSED: ${s}`);
out.seconds = Math.round((Date.now() - t0) / 1000);
console.log(JSON.stringify(out));
process.exit(out.refused ? 1 : 0);
