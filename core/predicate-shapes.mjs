/**
 * #1244 — WHAT SHAPE IS A PREDICATE'S OBJECT, ANSWERED FROM THE DATA.
 *
 * The predicate registry says what a predicate MEANS. It has never said what
 * shape its object takes, and that is the fact that actually costs hops: a
 * colleague asked which cards sit in a column used the RIGHT predicate
 * (`scrum:column`) with a literal where the graph holds an IRI
 * (`column:backlog`), got a clean zero, and could not tell that apart from
 * "no such cards exist". A seat holding all 23 definitions would have failed
 * identically — measured, not assumed.
 *
 * ⛔ THE SHAPE IS NOT WRITTEN DOWN, IT IS SAMPLED. An annotated registry is 23
 * chances to be wrong and goes stale the first time a projection changes. This
 * reads the live store, so it cannot disagree with the data: it IS the data.
 *
 * ⭐ AND THE ENGINE CLASSIFIES, NOT A REGEX. `isIRI()` is asked inside SPARQL
 * because string inspection cannot tell an IRI from a literal that contains a
 * colon — "2026-09-06T09:00:07.001Z" and "column:backlog" are indistinguishable
 * to a heuristic and trivially different to the store.
 */

/**
 * One grouped query for every predicate at once: how many objects, how many of
 * them are IRIs, and one sample. Counting BOTH is what makes `mixed` sayable —
 * a majority vote would report a confident wrong shape, which is worse than
 * saying the shape varies.
 */
export const SHAPE_QUERY =
  'SELECT ?p (COUNT(?o) AS ?n) (SUM(IF(isIRI(?o),1,0)) AS ?iris) (SUM(IF(isTRIPLE(?o),1,0)) AS ?triples) (SAMPLE(?o) AS ?obj) '
  + 'WHERE { ?s ?p ?o } GROUP BY ?p';
// #1846 — `?triples`: an RDF 1.2 triple term (an Assertion's rdf:reifies object) is neither an IRI nor a literal, and
// isIRI() is false for it, so without its own count it would be reported as a confident `literal`.

/**
 * `none` is NOT "literal". A predicate that is registered and never used has no
 * shape to report, and reporting one would be inventing a fact about data that
 * does not exist — the failure this whole card is about, one layer up.
 */
export function shapeOf({ n, iris, triples } = {}) {
  const total = Number(n);
  const iriCount = Number(iris);
  const tripleCount = triples === undefined ? 0 : Number(triples);   // a row from before #1846 carries no triples count
  if (!Number.isFinite(total) || total <= 0) return 'none';
  if (!Number.isFinite(iriCount) || !Number.isFinite(tripleCount)) return 'unknown';
  if (iriCount === total) return 'iri';
  if (tripleCount === total) return 'triple';
  if (iriCount === 0 && tripleCount === 0) return 'literal';
  return 'mixed';
}

/** The prefix a seat must actually type. Only meaningful for an IRI. */
export function prefixOf(sample, shape) {
  if (shape !== 'iri' || typeof sample !== 'string') return null;
  const i = sample.indexOf(':');
  return i > 0 ? sample.slice(0, i) : null;
}

/**
 * Join the registry (what it MEANS) to the sample (what shape it TAKES).
 * A registered predicate with no rows still appears, carrying `none` — absence
 * is an answer here and must not look like omission.
 */
export function withObjectShapes(registry = [], sampleRows = [], { includeUnregistered = false } = {}) {
  const byPredicate = new Map();
  for (const r of sampleRows) {
    const name = r?.p;
    if (typeof name === 'string') byPredicate.set(name, r);
  }
  const shaped = (entry, row) => {
    const shape = shapeOf(row ?? {});
    const sample = row?.obj ?? null;
    return {
      ...entry,
      objectShape: {
        shape,
        prefix: prefixOf(sample, shape),
        sample: shape === 'none' ? null : sample,
        observed: shape === 'none' ? 0 : Number(row?.n ?? 0),
        means: shape === 'mixed'
          ? 'objects of more than one kind (IRI, literal, triple term) occur for this predicate — check before filtering'
          : shape === 'none'
            ? 'registered but never used: no shape to report, which is not the same as a literal'
            : shape === 'iri'
              ? 'the object is an IRI: filter against the prefixed form, never a quoted string'
              : shape === 'triple'
                ? 'the object is an RDF 1.2 triple term: unpack it with SUBJECT(?o), PREDICATE(?o), OBJECT(?o); results print it as <<( s p o )>>'
                : 'the object is a literal: filter against a quoted string',
      },
    };
  };
  const out = registry.map((entry) => shaped(entry, byPredicate.get(entry?.name)));
  if (!includeUnregistered) return out;
  // ⛔ THE REGISTRY IS NOT THE VOCABULARY. It holds 23 curated definitions; the
  // graph emits ~190 predicates. `scrum:column` — the predicate whose object
  // shape cost a colleague its whole hop budget — is EMITTED AND UNREGISTERED,
  // so a shapes answer restricted to the registry would not have prevented the
  // failure this card exists for. An unregistered predicate has no definition
  // and still has a shape, and the shape is the half that was missing.
  const known = new Set(registry.map((e) => e?.name));
  for (const [name, row] of byPredicate) {
    if (known.has(name)) continue;
    out.push(shaped({ name, definition: null, registered: false }, row));
  }
  return out;
}
