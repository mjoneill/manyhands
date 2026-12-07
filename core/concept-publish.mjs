/**
 * #2278 write slice: the concept pass's measured-ready output as consolidation.publish assertions (core/graph-compiler.mjs).
 * A concept is ONE node, concept/<folded slug>, whichever sources selected it, so folding across sources is the IRI itself;
 * this module only decides what is written about each node and drops what would be written twice.
 *
 *   definition  skos:definition, from a `definition` claim about the term (the 82.5% rule, 45d46cee); else skos:scopeNote
 *   relation    skos:broader / exactMatch between concept IRIs, in SKOS's direction (X skos:broader Y: Y is the more
 *               general; the prompt's broader(A,B) is written B skos:broader A, narrower(A,B) as A skos:broader B), resting on
 *               evidence quoted verbatim from one side's text, whose passage it carries
 *   alias       a variant concept IRI skos:exactMatch its folded canonical one (foldSlug), with no passage: deterministic
 *
 * Nothing here talks to the graph; the caller sends the intentions.
 */
import { conceptIri } from './knowledge-extraction.mjs';
import { foldSlug } from './concept-consolidation.mjs';

const SKOS = 'http://www.w3.org/2004/02/skos/core#';
const squash = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const tripleKey = (t) => `${t.subject} ${t.predicate} ${t.object ?? JSON.stringify(t.literal)}`;

/**
 * @param terms      [{slug, definition?: {text, passage}, context?: {text, passage}}], one per (source, term)
 * @param relations  [{a: {slug, text, passage}, b: {slug, text, passage}, label: exactMatch|broader|narrower, evidence}]
 * @param aliases    [{variant, canonical}]: raw concept slugs and the folded slug they mean
 * @param mint       () => a fresh assertion IRI
 * @returns {{assertions, refused: [{reason, ...}]}}
 */
export function consolidationAssertions({ terms = [], relations = [], aliases = [], mint }) {
  const assertions = []; const refused = []; const seen = new Set();
  const push = (a) => { const k = tripleKey(a.triple); if (seen.has(k)) return; seen.add(k); assertions.push({ iri: mint(), ...a }); };

  for (const t of terms) {
    const pick = t.definition ? ['definition', t.definition] : t.context ? ['scopeNote', t.context] : null;
    if (!pick) continue;
    const [type, { text, passage }] = pick;
    push({ type, triple: { subject: conceptIri(foldSlug(t.slug)), predicate: `${SKOS}${type}`, literal: text }, passage, span: text });
  }

  const links = [];
  for (const r of relations) {
    const a = foldSlug(r.a.slug); const b = foldSlug(r.b.slug);
    if (a === b) { refused.push({ reason: 'self-link after folding', relation: r }); continue; }
    const ev = squash(r.evidence);
    const holder = [r.a, r.b].find((s) => ev && squash(s.text).includes(ev));
    if (!holder) { refused.push({ reason: 'evidence in neither text', relation: r }); continue; }
    if (!holder.passage) { refused.push({ reason: 'no passage for the evidence', relation: r }); continue; }
    // one written form per link, in SKOS's direction: `X skos:broader Y` means Y is the MORE GENERAL concept. The typing
    // prompt's labels run the other way ("broader": A is a more general idea that includes B), so broader(a, b) is written
    // b skos:broader a, and narrower(a, b) (a is the more specific) is written a skos:broader b. exactMatch is symmetric, so
    // its ends are put in order. (run-150dd392 had these two branches swapped: all 70 links backwards, withdrawn.)
    let s; let p; let o;
    if (r.label === 'narrower') [s, p, o] = [a, 'broader', b];
    else if (r.label === 'exactMatch') { const [x, y] = [a, b].sort(); [s, p, o] = [x, 'exactMatch', y]; }
    else if (r.label === 'broader') [s, p, o] = [b, 'broader', a];
    else { refused.push({ reason: `label ${r.label} is not written`, relation: r }); continue; }
    links.push({ s, p, o, relation: r, span: r.evidence, passage: holder.passage });
  }
  // a pair typed broader in BOTH directions contradicts itself: neither is written
  const broader = new Set(links.filter((l) => l.p === 'broader').map((l) => `${l.s} ${l.o}`));
  for (const l of links) {
    if (l.p === 'broader' && broader.has(`${l.o} ${l.s}`)) { refused.push({ reason: 'broader both ways', relation: l.relation }); continue; }
    push({ type: 'relation', triple: { subject: conceptIri(l.s), predicate: `${SKOS}${l.p}`, object: conceptIri(l.o) }, passage: l.passage, span: l.span });
  }

  for (const { variant, canonical } of aliases) {
    if (variant === canonical) continue;
    push({ type: 'alias', triple: { subject: conceptIri(variant), predicate: `${SKOS}exactMatch`, object: conceptIri(canonical) } });
  }
  return { assertions, refused };
}

/** A run this pass may write under: a board run (activity/run-<id>, as run_create and extraction mint them) or a run/<id>. */
export const isRunIri = (iri) => typeof iri === 'string'
  && /^https:\/\/scrumboard\.local\/(activity\/run-[0-9a-f-]+|run\/[A-Za-z0-9_.-]+)$/.test(iri);

/** The consolidation.publish intentions that carry `assertions`, at most `chunk` each, every one with its own report. */
export function publishIntentions({ run, actor, assertions, at, chunk = 200, opId }) {
  const out = [];
  for (let k = 0; k * chunk < assertions.length; k += 1) {
    const part = assertions.slice(k * chunk, (k + 1) * chunk);
    out.push({ kind: 'consolidation.publish', opId: opId(k), actor, run, assertions: part,
      report: { iri: `${run}/consolidation/${k + 1}`, published: part.length, at } });
  }
  return out;
}

const RDF_REIFIES = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies';
const RS = 'https://scrumboard.local/ns#';
/**
 * The SPARQL that lists one run's assertions on one side (`reifies`, or `withdrawnReifies` for a withdrawn run), each as its
 * quoted triple's PARTS: the executor cannot print a triple term in a SELECT (#1846), so the parts are projected instead.
 */
const runSide = (run, side) => {
  const p = side === 'reifies' ? RDF_REIFIES : side === 'withdrawnReifies' ? `${RS}withdrawnReifies` : null;
  if (!p) throw new Error('side must be reifies or withdrawnReifies');
  return `?x <${RS}ofRun> <${run}> ; <${p}> ?t .`;
};
export function runAssertionsQuery(run, side = 'reifies') {
  return `SELECT ?x ?s ?p ?o WHERE { ${runSide(run, side)} BIND(SUBJECT(?t) AS ?s) BIND(PREDICATE(?t) AS ?p) BIND(OBJECT(?t) AS ?o) }`;
}
/** How many of the run's assertions are on that side: the check that a listing was the whole run, and that a move finished. */
export function runAssertionsCountQuery(run, side = 'reifies') {
  return `SELECT (COUNT(?x) AS ?n) WHERE { ${runSide(run, side)} }`;
}

/** The consolidation.withdraw intention (withdraw or restore) for rows that runAssertionsQuery returned. */
export function withdrawFromRows({ run, rows, actor, direction, at, opId }) {
  const assertions = rows.map((r) => ({ iri: r.x.value, triple: { subject: r.s.value, predicate: r.p.value,
    ...(r.o.type === 'literal' ? { literal: r.o.value } : { object: r.o.value }) } }));
  return { kind: 'consolidation.withdraw', opId, actor, run, direction, assertions, at };
}
