#!/usr/bin/env node
/**
 * #2380 — BACKFILL THE OPEN MARKER, and COUNT THE DRIFT.
 *
 *   node scripts/backfill-open-marker-2380.mjs --executor <url> --dataset <id> [--apply]
 *
 * A delivery written before stage A carries no `scrum:openFor`. This finds every delivery whose LATEST step is offered,
 * queued or failed and that has no marker, and prints how many (`missing`). Without --apply that count is all it does:
 * it is the drift instrument (0 = every delivery the drain could take is marked). With --apply it writes one
 * `delivery.markOpen` per missing delivery.
 *
 * THIS SCRIPT ONLY EVER ADDS MARKERS. It never removes one. The rule it marks by (latest step offered/queued/failed) is the
 * pre-marker selector's, a superset of isOpenDelivery: a fail-fast or out-of-tries failure gets a marker it does not strictly
 * need, which costs a row the reader filters out. A MISSING marker would hide a delivery from the drain, so the error is
 * always made on the side of an extra one. Each write is guarded on the version this script read, the latest step's state
 * and the absence of a marker, so a step that lands in between turns that write into PRECONDITION_FAILED, never a stale
 * marker. Every opId is derived from (delivery, version), so a re-run replays receipts and writes nothing twice.
 *
 * The last line of output is one JSON object: {mode, missing, added, preconditionFailed, refused, seconds}.
 */
import { createGraphClient } from '../core/graph-client.mjs';
import * as U3 from '../core/unit3-graph.mjs';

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
const rows = q.rows.map((r) => ({ iri: r.d.value, to: r.to.value, version: String(r.v.value) }));
const out = { mode: apply ? 'apply' : 'dry-run', missing: rows.length, added: 0, preconditionFailed: 0, refused: 0 };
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
