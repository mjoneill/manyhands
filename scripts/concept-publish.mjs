#!/usr/bin/env node
/**
 * #2278 write slice: publish the concept pass's measured-ready output to the graph, or withdraw / restore a run.
 *
 *   node scripts/concept-publish.mjs <data dir> --run <run IRI> --actor <person IRI>            DRY RUN (the default)
 *   ... --dump <file>                                                                            also write the intentions there
 *   ... --write                                                                                  send the intentions
 *   node scripts/concept-publish.mjs --withdraw <run IRI> --actor <person IRI> [--restore] [--write]
 *
 * <data dir> holds what the pass produced for the 7 guide sources: dump-guide/<source>.json (each source's published
 * extraction intention), sel-out-8k/<source>.json (the selected terms) and rel-8k-v2/{relations,pairs}.json (the typed
 * among-sources links, OLD typing input: 37/40 blind). Nothing else is written: no graph-partner links (65%, below the floor),
 * and no link to a board keyword (never measured).
 *
 * A dry run talks to nothing. It prints the counts and the sha256 of the canonical intentions, so a reviewer can run it
 * on the same inputs and compare hashes before anything is sent. --write needs SCRUM_GRAPH_EXECUTOR_URL and
 * SCRUM_GRAPH_DATASET_ID, as the extractor does.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { claimLines, definingSpan } from '../core/concept-selection.mjs';
import { aliasGroups, foldSlug } from '../core/concept-consolidation.mjs';
import { consolidationAssertions, publishIntentions, runAssertionsQuery, runAssertionsCountQuery, withdrawFromRows, isRunIri } from '../core/concept-publish.mjs';
import { canonicalize } from '../core/graph-compiler.mjs';

const fail = (m) => { console.error(`concept-publish: ${m}`); process.exit(2); };
const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const WRITE = args.includes('--write');
const actor = opt('--actor');
if (!actor || !/^https:\/\/scrumboard\.local\/person\/[a-z0-9_-]+$/.test(actor)) fail('--actor <https://scrumboard.local/person/...> is required');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

async function client() {
  const url = process.env.SCRUM_GRAPH_EXECUTOR_URL; const ds = process.env.SCRUM_GRAPH_DATASET_ID;
  if (!url || !ds) fail('--write needs SCRUM_GRAPH_EXECUTOR_URL and SCRUM_GRAPH_DATASET_ID');
  const { createGraphClient } = await import('../core/graph-client.mjs');
  return createGraphClient({ baseUrl: url, expectedDatasetId: ds, timeoutMs: 60_000, label: 'concept-publish' });
}

if (opt('--withdraw')) {
  const run = opt('--withdraw'); const direction = args.includes('--restore') ? 'restore' : 'withdraw';
  if (!WRITE) { console.log({ dryRun: true, run, direction, query: runAssertionsQuery(run, direction === 'withdraw' ? 'reifies' : 'withdrawnReifies') }); process.exit(0); }
  const c = await client();
  const from = direction === 'withdraw' ? 'reifies' : 'withdrawnReifies';
  // the list must be the WHOLE run: a store that capped or cut the SELECT would otherwise move part of it and report APPLIED
  const count = async () => {
    const q = await c.query(runAssertionsCountQuery(run, from));
    if (!q.ok) fail(`count failed: ${q.reason}`);
    return Number(q.rows[0].n.value);
  };
  const before = await count();
  const r = await c.query(runAssertionsQuery(run, from));
  if (!r.ok) fail(`listing failed: ${r.reason}`);
  if (!r.rows.length) fail(`nothing to ${direction} for ${run}`);
  if (r.rows.length !== before) fail(`the listing returned ${r.rows.length} rows but the run has ${before} on ${from}: nothing moved`);
  const at = new Date().toISOString();
  // one intention per 200 rows: the guard is per assertion, so a partial failure leaves whole chunks either moved or not
  for (let k = 0; k * 200 < r.rows.length; k += 1) {
    const out = await c.update(withdrawFromRows({ run, rows: r.rows.slice(k * 200, (k + 1) * 200), actor, direction, at, opId: `urn:ex:op/consolidation-${direction}-${sha(`${run} ${at} ${k}`).slice(0, 32)}` }));
    console.log({ chunk: k + 1, rows: Math.min(200, r.rows.length - k * 200), outcome: out.outcome, reason: out.reason ?? null });
    if (out.outcome !== 'APPLIED') process.exit(1);
  }
  const left = await count();
  console.log({ direction, moved: before - left, leftOn: from, left });
  process.exit(left === 0 ? 0 : 1);
}

const dir = args.find((a, i) => !a.startsWith('--') && !['--run', '--actor', '--at', '--dump'].includes(args[i - 1]));
const run = opt('--run');
if (!dir || !fs.existsSync(dir)) fail('usage: concept-publish.mjs <data dir> --run <run IRI> --actor <person IRI> [--write]');
if (!isRunIri(run)) fail('--run <a board run, https://scrumboard.local/activity/run-<id>, or https://scrumboard.local/run/<id>> is required');
const read = (...p) => JSON.parse(fs.readFileSync(path.join(dir, ...p), 'utf8'));

// ── the inputs, per source ───────────────────────────────────────────────────────────────────────────
const sources = fs.readdirSync(path.join(dir, 'dump-guide')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, 12)).sort();
const linesBy = {}; const selBy = {}; const rawBy = {};
for (const s of sources) {
  const claims = read('dump-guide', `${s}.json`).intention.assertions;
  linesBy[s] = claimLines(claims);
  selBy[s] = read('sel-out-8k', `${s}.json`).selected;
  rawBy[s] = [...new Set(claims.flatMap((c) => [c.triple?.subject, c.triple?.object]).filter((x) => typeof x === 'string' && x.startsWith('https://scrumboard.local/concept/')))];
}

// definitions: skos:definition only from a definition claim ABOUT the term (82.5%), else its context as a scope note
const terms = [];
const notes = { definition: 0, scopeNote: 0, none: 0 };
for (const s of sources) for (const [slug, v] of Object.entries(selBy[s])) {
  const d = definingSpan(slug, linesBy[s], v.claim);
  const passageOf = (n) => linesBy[s][n]?.passage ?? null;
  if (d.definition && passageOf(d.definitionClaim)) { terms.push({ slug, definition: { text: d.definition, passage: passageOf(d.definitionClaim) } }); notes.definition += 1; }
  else if (d.context && passageOf(d.contextClaim)) { terms.push({ slug, context: { text: d.context, passage: passageOf(d.contextClaim) } }); notes.scopeNote += 1; }
  else notes.none += 1;
}

// relations: each side's text is the text the typing call saw; its passage is the claim in that source whose span IS that text
const pairText = new Map();
for (const p of read('rel-8k-v2', 'pairs.json')) for (const side of [p.a, p.b]) pairText.set(side.key, side.definition);
const passageFor = { byClaim: 0, bySelection: 0, none: 0 };
const sideOf = (key) => {
  const [s, slug] = key.split(':'); const text = pairText.get(key);
  const hit = linesBy[s]?.find((l) => squash(l.span) === squash(text));
  const passage = hit?.passage ?? selBy[s]?.[slug]?.passage ?? null;
  passageFor[hit?.passage ? 'byClaim' : passage ? 'bySelection' : 'none'] += 1;
  return { slug, text, passage };
};
// ONLY links between two of the 7 sources were measured (37/40); a link to a board keyword (kw:) was not, and its side text
// is built from card titles, so it is excluded here, before anything about it is read
const kept = read('rel-8k-v2', 'relations.json').kept;
const srcOf = (key) => key.split(':')[0];
const among = kept.filter((k) => sources.includes(srcOf(k.a)) && sources.includes(srcOf(k.b)) && srcOf(k.a) !== srcOf(k.b));
const excluded = { notAmongSources: kept.length - among.length };
const relations = among.map((k) => ({ a: sideOf(k.a), b: sideOf(k.b), label: k.label, evidence: k.evidence }));

// aliases: every raw concept IRI in the 7 sources that folds onto another form, plus any slug a term or link is written under
const groups = aliasGroups(rawBy);
const aliases = [];
for (const [canonical, set] of Object.entries(groups)) for (const variant of set) aliases.push({ variant, canonical });
const used = new Set([...terms.map((t) => t.slug), ...relations.flatMap((r) => [r.a.slug, r.b.slug])]);
for (const slug of used) if (foldSlug(slug) !== slug) aliases.push({ variant: slug, canonical: foldSlug(slug) });

const mint = (() => { const seen = new Map(); return () => { const k = seen.size; seen.set(k, 1); return k; }; })();
const { assertions: raw, refused } = consolidationAssertions({ terms, relations, aliases, mint });
// assertion IRIs derive from run + quoted triple, so the same inputs and run always mint the same IRIs (and the same hash)
const assertions = raw.map((a) => ({ ...a, iri: `https://scrumboard.local/assertion/${sha(`${run} ${a.triple.subject} ${a.triple.predicate} ${a.triple.object ?? JSON.stringify(a.triple.literal)}`)}` }));
// a live write stamps dateCreated with --at, so it must be the real time the run happened: no default
if (WRITE && !opt('--at')) fail('--write needs --at <ISO time the run happened>; a default would stamp a time nothing happened at');
const at = opt('--at') || new Date().toISOString().replace(/T.*/, 'T00:00:00.000Z');
const intentions = publishIntentions({ run, actor, assertions, at, opId: (k) => `urn:ex:op/consolidation-publish-${sha(`${run} ${k}`).slice(0, 32)}` });
const canon = intentions.map((i) => canonicalize(i));   // refuses here, before anything is sent, if any intention is malformed
if (opt('--dump')) fs.writeFileSync(opt('--dump'), JSON.stringify(intentions, null, 1));   // what would be sent, for a reviewer to read

const byType = {}; for (const a of assertions) byType[a.type] = (byType[a.type] ?? 0) + 1;
const byPredicate = {}; for (const a of assertions.filter((x) => x.type === 'relation')) { const p = a.triple.predicate.split('#')[1]; byPredicate[p] = (byPredicate[p] ?? 0) + 1; }
const refusedBy = {}; for (const r of refused) refusedBy[r.reason] = (refusedBy[r.reason] ?? 0) + 1;
console.log(JSON.stringify({
  dryRun: !WRITE, run, actor, at, sources: sources.length,
  input: { selectedTerms: Object.values(selBy).reduce((n, x) => n + Object.keys(x).length, 0), keptRelations: kept.length, amongSources: relations.length, excluded, aliasGroups: Object.keys(groups).length },
  terms: notes, relationPassage: passageFor,
  written: { assertions: assertions.length, byType, relationsBy: byPredicate, intentions: intentions.length },
  refused: refusedBy,
  intentionsSha256: sha(JSON.stringify(canon)),
}, null, 1));

if (WRITE) {
  const c = await client();
  for (const [k, i] of intentions.entries()) {
    const out = await c.update(i);
    console.log({ intention: k + 1, assertions: i.assertions.length, outcome: out.outcome, reason: out.reason ?? null });
    if (out.outcome !== 'APPLIED') process.exit(1);
  }
}
