#!/usr/bin/env node
/**
 * #1776 — BACKFILL THE IN-TURN MARKER, and COUNT THE DRIFT.
 *
 *   node scripts/backfill-inturn-marker-1776.mjs --executor <url> --dataset <id> [--apply]
 *
 * A delivery written before stage A carries no `scrum:inTurnFor`. This finds every delivery whose latest step is in a turn
 * (IN_TURN_STATES) and has no marker, and prints how many (`missing`). Without --apply that count is all it does: it is the
 * drift instrument (0 = every delivery in a turn is marked). With --apply it writes one `delivery.markInTurn` per missing
 * delivery. Stage B (the inTurn read narrowing by the marker) must not ship until a dry run reads 0 on the live store, or a
 * delivery stuck in a turn since before stage A would be invisible to the stale sweep.
 *
 * THIS SCRIPT ONLY EVER ADDS MARKERS. The in-turn rule is the latest step's state alone, so the SPARQL's candidates ARE the
 * missing set (no second rule, unlike #2380's isOpenDelivery). Each write is guarded on the version this script read, that
 * version's step being in a turn and the absence of a marker, so a step that lands in between turns that write into
 * PRECONDITION_FAILED, never a stale marker. Every opId is derived from (delivery, version), so a re-run replays receipts.
 *
 * The last line of output is one JSON object: {mode, missing, added, preconditionFailed, refused, seconds}.
 */
import { createGraphClient } from '../core/graph-client.mjs';
import * as U3 from '../core/unit3-graph.mjs';
import { IN_TURN_STATES } from '../core/delivery.mjs';

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const executor = opt('--executor'); const dataset = opt('--dataset'); const apply = args.includes('--apply');
if (!executor || !dataset) {
  console.error('usage: node scripts/backfill-inturn-marker-1776.mjs --executor <url> --dataset <id> [--apply]');
  process.exit(2);
}

const RS = 'https://scrumboard.local/ns#';
const BK = '<urn:scrum:bookkeeping:executor>';
const g = createGraphClient({ baseUrl: executor, expectedDatasetId: dataset, timeoutMs: 120000, label: 'backfill-inturn-marker-1776' });

// The latest step is the one whose index is the node's version (urn:ex:ver, in the bookkeeping graph), as the selector reads it.
const MISSING = `SELECT ?d ?to ?v WHERE {
  ?d a <${RS}Delivery> ; <${RS}deliveredTo> ?to .
  FILTER NOT EXISTS { ?d <${RS}inTurnFor> ?m }
  GRAPH ${BK} { ?d <urn:ex:ver> ?v }
  ?s <${RS}stepOf> ?d ; <${RS}stepIndex> ?v ; <${RS}state> ?st .
  FILTER(?st IN (${IN_TURN_STATES.map((x) => JSON.stringify(x)).join(', ')}))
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
      kind: 'delivery.markInTurn', opId: `urn:ex:op/delivery/${U3.deliverySuffix(r.iri)}/mark-in-turn/${r.version}`,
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
