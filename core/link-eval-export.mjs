/**
 * #2418 — a stored reading (GET /api/readings/:runId) → the three inputs the #2298 bar's scoring needs.
 *
 *   run          the proposer's run file (core/link-scoring.mjs): every MACHINE proposal, of any status — a later confirm
 *                or dismiss does not change what was shown. A link a person attached carries no score and is not the
 *                proposer's output, so it is left out.
 *   keyTemplate  a blank key: every claim with [], plus each claim's gist and quote under `read`, and NOTHING the proposer
 *                said. A keyer can fill it without seeing a single proposal (D2's blind).
 *   claims       { source, claims: [{ claim, text }] } for the BM25 baseline; text is gist + quote.
 */
const ASSERTION = 'https://scrumboard.local/assertion/';
const claimIri = (id) => (String(id).startsWith('http') ? String(id) : `${ASSERTION}${id}`);

export function readingToEvalInputs(reading) {
  const source = reading?.source?.iri;
  if (!source) throw new Error('the reading names no source IRI');
  const claims = reading.claims ?? [];
  const shown = [];
  for (const c of claims) {
    for (const l of c.links ?? []) {
      if (l.score === null || l.score === undefined) continue;   // attached by a person, not proposed
      const sid = l.card?.shortId;
      if (!Number.isInteger(sid)) throw new Error(`link ${l.id} on claim ${c.id} has no card shortId: refusing to write it`);
      shown.push({ claim: claimIri(c.id), card: sid, score: l.score });
    }
  }
  const iris = claims.map((c) => claimIri(c.id));
  return {
    run: { source, system: 'proposer', reading: reading.run?.id ?? null, claims: iris, shown },
    keyTemplate: { source, keyer: '', claims: Object.fromEntries(iris.map((i) => [i, []])),
      read: Object.fromEntries(claims.map((c) => [claimIri(c.id), { gist: c.gist ?? '', quote: c.quote ?? '' }])) },
    claims: { source, claims: claims.map((c) => ({ claim: claimIri(c.id), text: [c.gist, c.quote].filter(Boolean).join('\n') })) },
  };
}
