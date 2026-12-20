/**
 * #2418 — score the claim-to-card link proposer against the "top notch" bar on #2298 (D1–D10).
 *
 * Pure functions over three file shapes. Card ids are board shortIds (numbers), because that is what a keyer reads.
 *
 *   KEY          { source, keyer, candidatesSha256, claims: { "<claim IRI>": [shortId, …] } }   one per keyer; [] = "no card bears on this"
 *   CANDIDATES   { source, n, rule, claims: { "<claim IRI>": [shortId, …] } }   frozen at export, before keying; keyers never see it (D3)
 *   ADJUDICATION { source, resolved: [{ claim, card, verdict }], pool: [{ claim, card, verdict }] }
 *                  resolved: the third reader's ruling on a pair only ONE keyer marked — "link" | "no-link" | "disputed"
 *                  pool:     both keyers' judgement of a SHOWN pair neither key has (D4) — "link" | "no-link"
 *   RUN          { source, system, claims: [claim IRI, …], shown: [{ claim, card, score }] }   proposer or baseline
 *
 * What counts, and why:
 *   - A pair both keyers marked is a link. A pair one marked waits for the third reader; until then it is UNRESOLVED and the
 *     report says incomplete. A pair that stays "disputed" counts NEITHER way (D2): it is out of precision and recall.
 *   - Precision counts against key + pool (D4); recall against the blind key alone, and separately with confirmed pool links.
 *   - A shown pair nobody judged is never correct and never wrong: it is listed, and the report says incomplete.
 *   - Nothing here reads a clock or a random source except a SEEDED bootstrap, so the same files give the same bytes (D10).
 */

const Z = 1.959963984540054;   // two-sided 95%

/** Wilson score interval bounds for k successes of n. null when n = 0: no shown links has no precision, not zero. */
export function wilsonLower(k, n) { return wilson(k, n, -1); }
export function wilsonUpper(k, n) { return wilson(k, n, +1); }
function wilson(k, n, sign) {
  if (!n) return null;
  const p = k / n, z2 = Z * Z;
  const centre = p + z2 / (2 * n);
  const margin = Z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  return Math.min(1, Math.max(0, (centre + sign * margin) / (1 + z2 / n)));
}

const pairOf = (claim, card) => `${claim}|${Number(card)}`;
const claimOfPair = (pair) => pair.slice(0, pair.lastIndexOf('|'));
const sorted = (xs) => [...xs].sort();
const VERDICTS = { resolved: new Set(['link', 'no-link', 'disputed']), pool: new Set(['link', 'no-link']) };

function pairsOfKey(k) {
  const out = new Set();
  for (const [claim, cards] of Object.entries(k.claims ?? {})) {
    if (!Array.isArray(cards)) throw new Error(`key ${k.keyer}: claim ${claim} must list cards (use [] for none)`);
    for (const card of cards) {
      if (!Number.isInteger(Number(card))) throw new Error(`key ${k.keyer}: card ${card} on ${claim} is not a shortId`);
      out.add(pairOf(claim, card));
    }
  }
  return out;
}
function sameClaims(a, b, what) {
  const x = sorted(a), y = sorted(b);
  if (x.length !== y.length || x.some((v, i) => v !== y[i])) throw new Error(`${what} must cover the same claims (${x.length} vs ${y.length})`);
}
function sameSource(a, b, what) {
  if (a !== b) throw new Error(`${what}: source ${b} is not the key's source ${a}`);
}
function verdictMap(entries, kind) {
  const m = new Map();
  for (const e of entries ?? []) {
    if (!VERDICTS[kind].has(e.verdict)) throw new Error(`${kind} verdict "${e.verdict}" on ${e.claim}|${e.card} is not one of ${[...VERDICTS[kind]].join(', ')}`);
    m.set(pairOf(e.claim, e.card), e.verdict);
  }
  return m;
}

/** D2: two blind keys plus the third reader's rulings and the pool judgements → the scoring key. */
export function mergeKeys(a, b, adjudication = {}) {
  sameSource(a.source, b.source, `key ${b.keyer}`);
  if (adjudication.source !== undefined) sameSource(a.source, adjudication.source, 'adjudication');
  const claims = Object.keys(a.claims ?? {});
  sameClaims(claims, Object.keys(b.claims ?? {}), 'both keys');
  const A = pairsOfKey(a), B = pairsOfKey(b);
  const resolved = verdictMap(adjudication.resolved, 'resolved');
  const pool = verdictMap(adjudication.pool, 'pool');
  const positive = [], negative = [], disputed = [], unresolved = [];
  for (const p of new Set([...A, ...B])) {
    if (A.has(p) && B.has(p)) { positive.push(p); continue; }
    const v = resolved.get(p);
    if (v === 'link') positive.push(p); else if (v === 'no-link') negative.push(p); else if (v === 'disputed') disputed.push(p); else unresolved.push(p);
  }
  const poolPositive = [], poolNegative = [];
  for (const [p, v] of pool) (v === 'link' ? poolPositive : poolNegative).push(p);
  return { source: a.source, claims: sorted(claims), positive: sorted(positive), negative: sorted(negative), disputed: sorted(disputed),
    unresolved: sorted(unresolved), poolPositive: sorted(poolPositive), poolNegative: sorted(poolNegative) };
}

/** D3's fixed candidate count (#2298 D3, review 12-20). Easy negatives raise κ, so N would be a knob that moves the gate:
 *  it is fixed here, printed in the report, and any other N is refused. */
export const CANDIDATES_N = 10;

function checkCandidates(cands, claims, source) {
  if (!cands || typeof cands.claims !== 'object') throw new Error('D3 needs the frozen candidates file (candidates.json from the export): κ is never computed from the keys alone');
  sameSource(source, cands.source, 'candidates');
  if (cands.n !== CANDIDATES_N) throw new Error(`candidates: N is ${cands.n}, the bar fixes N = ${CANDIDATES_N}`);
  sameClaims(claims, Object.keys(cands.claims), 'the candidates and the keys');
  const out = new Set();
  for (const [claim, cards] of Object.entries(cands.claims)) {
    if (!Array.isArray(cards)) throw new Error(`candidates: claim ${claim} must list cards`);
    if (cards.length > CANDIDATES_N) throw new Error(`candidates: claim ${claim} lists ${cards.length}, more than N = ${CANDIDATES_N}`);
    for (const card of cards) {
      if (!Number.isInteger(Number(card))) throw new Error(`candidates: card ${card} on ${claim} is not a shortId`);
      out.add(pairOf(claim, card));
    }
  }
  return out;
}

/** D3: link-level Cohen's κ over the FROZEN candidate pairs plus either key's pairs. Nothing a system shows or the pool judged
 *  enters (review 12-20: shown pairs raised κ, so the proposer could pass its own key gate). */
export function keyAgreement(a, b, { candidates } = {}) {
  sameClaims(Object.keys(a.claims ?? {}), Object.keys(b.claims ?? {}), 'both keys');
  const frozen = checkCandidates(candidates, Object.keys(a.claims ?? {}), a.source);
  const A = pairsOfKey(a), B = pairsOfKey(b);
  const cands = new Set([...frozen, ...A, ...B]);
  let yy = 0, yn = 0, ny = 0, nn = 0;
  const disagreements = [];
  for (const p of cands) {
    const x = A.has(p), y = B.has(p);
    if (x && y) yy++; else if (x) { yn++; disagreements.push(p); } else if (y) { ny++; disagreements.push(p); } else nn++;
  }
  const n = cands.size;
  const po = n ? (yy + nn) / n : null;
  const pA = n ? (yy + yn) / n : 0, pB = n ? (yy + ny) / n : 0;
  const pe = pA * pB + (1 - pA) * (1 - pB);
  const kappa = n && pe < 1 ? (po - pe) / (1 - pe) : null;
  const pd = 2 * yy + yn + ny;
  return { candidates: n, n: CANDIDATES_N, table: { bothLink: yy, onlyFirst: yn, onlySecond: ny, neither: nn }, observedAgreement: po, kappa,
    positiveAgreement: pd ? (2 * yy) / pd : null, goodEnough: kappa !== null && kappa >= 0.4, threshold: 0.4, disagreements: sorted(disagreements) };
}

const CAP_PER_CLAIM = 3, CAP_PER_SOURCE = 10;

/** D4–D6, D8 for one run against the merged key. `perClaim` feeds the D7 bootstrap and is dropped from the report. */
export function scoreRun(run, merged) {
  sameSource(merged.source, run.source, `run ${run.system}`);
  sameClaims(merged.claims, run.claims ?? [], `run ${run.system} and the key`);
  const pos = new Set(merged.positive), neg = new Set(merged.negative), dis = new Set(merged.disputed), unres = new Set(merged.unresolved);
  const poolPos = new Set(merged.poolPositive), poolNeg = new Set(merged.poolNegative);
  const shown = new Set((run.shown ?? []).map((s) => pairOf(s.claim, s.card)));
  const per = new Map(merged.claims.map((cl) => [cl, { shown: 0, correct: 0, judged: 0, found: 0, positives: 0, foundWithPool: 0, positivesWithPool: 0, disputed: 0 }]));
  for (const p of pos) { const r = per.get(claimOfPair(p)); r.positives++; r.positivesWithPool++; }
  for (const p of poolPos) if (!pos.has(p)) per.get(claimOfPair(p)).positivesWithPool++;
  for (const p of dis) per.get(claimOfPair(p)).disputed++;
  const unjudged = [];
  let disputedShown = 0;
  for (const p of shown) {
    const r = per.get(claimOfPair(p));
    if (!r) throw new Error(`run ${run.system}: shown pair ${p} is on claim ${claimOfPair(p)}, which the run's claims do not list`);
    r.shown++;
    if (dis.has(p)) { disputedShown++; continue; }
    if (pos.has(p)) { r.correct++; r.judged++; r.found++; r.foundWithPool++; continue; }
    if (poolPos.has(p)) { r.correct++; r.judged++; r.foundWithPool++; continue; }
    if (neg.has(p) || poolNeg.has(p)) { r.judged++; continue; }
    unjudged.push(p);   // unres, or keyed by nobody and judged by nobody
  }
  const rows = [...per.values()];
  const sum = (f) => rows.reduce((t, r) => t + f(r), 0);
  const correct = sum((r) => r.correct), judged = sum((r) => r.judged);
  const ratio = (k, n) => (n ? k / n : null);
  const precision = { correct, shown: judged, value: ratio(correct, judged), wilsonLower: wilsonLower(correct, judged), wilsonUpper: wilsonUpper(correct, judged), threshold: 0.75 };
  precision.passes = precision.wilsonLower !== null && precision.wilsonLower >= 0.75;
  const blindDen = sum((r) => r.positives), poolDen = sum((r) => r.positivesWithPool);
  const recall = {
    blind: { found: sum((r) => r.found), denominator: blindDen, value: ratio(sum((r) => r.found), blindDen) },
    withPool: { found: sum((r) => r.foundWithPool), denominator: poolDen, value: ratio(sum((r) => r.foundWithPool), poolDen) },
  };
  const linked = rows.filter((r) => r.positives > 0);
  const unlinked = rows.filter((r) => r.positivesWithPool === 0 && r.disputed === 0);   // a pool-confirmed link makes a claim linked (review 12-20)
  const coverage = { linkedClaims: linked.length, covered: linked.filter((r) => r.correct > 0).length, threshold: 0.4 };
  coverage.value = ratio(coverage.covered, coverage.linkedClaims); coverage.passes = coverage.value !== null && coverage.value >= 0.4;
  const silence = { unlinkedClaims: unlinked.length, silent: unlinked.filter((r) => r.shown === 0).length, threshold: 0.9 };
  silence.value = ratio(silence.silent, silence.unlinkedClaims); silence.passes = silence.value !== null && silence.value >= 0.9;
  const perClaimOver = [...per.entries()].filter(([, r]) => r.shown > CAP_PER_CLAIM).map(([claim, r]) => ({ claim, shown: r.shown }));
  const caps = { perClaim: CAP_PER_CLAIM, perSource: CAP_PER_SOURCE, perClaimOver, perSourceOver: shown.size > CAP_PER_SOURCE ? { shown: shown.size, cap: CAP_PER_SOURCE } : null };
  return { system: run.system, shownPairs: shown.size, disputedShown, precision, recall, coverage, silence, caps,
    f05: f05(precision.value, recall.blind.value), unjudged: sorted(unjudged), complete: unjudged.length === 0 && unres.size === 0,
    perClaim: merged.claims.map((cl) => ({ claim: cl, ...per.get(cl) })) };
}

/** F0.5 from precision (key + pool) and blind recall: precision weighs twice recall, as cfbe0e31's feed wants. */
export function f05(p, r) {
  if (p === null || r === null) return null;
  return p + r === 0 ? 0 : (1.25 * p * r) / (0.25 * p + r);
}
/** One bootstrap resample's F0.5. null when the resample holds no key link: recall is undefined, so it says nothing about
 *  either system and is dropped for BOTH (paired). A system that showed nothing judged, where links exist, found none: 0. */
export function resampleF05(rows, idx) {
  let c = 0, j = 0, f = 0, k = 0;
  for (const i of idx) { const r = rows[i]; c += r.correct; j += r.judged; f += r.found; k += r.positives; }
  if (!k) return null;
  return j ? f05(c / j, f / k) : 0;
}
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const BOOT = 2000, SEED = 2418;

/** D7: both systems' F0.5 with paired, seeded bootstrap intervals over claims. The system beats the baseline only when its
 *  interval lies wholly above the baseline's ("the difference outside both intervals"). */
export function compareRuns(system, baseline) {
  const n = system.perClaim.length;
  if (n !== baseline.perClaim.length) throw new Error('the two runs must be scored over the same claims');
  const rand = mulberry32(SEED);
  const s = [], b = [];
  let dropped = 0;
  for (let t = 0; t < BOOT; t++) {
    const idx = Array.from({ length: n }, () => Math.floor(rand() * n));
    const x = resampleF05(system.perClaim, idx), y = resampleF05(baseline.perClaim, idx);
    if (x === null || y === null) { dropped++; continue; }   // same claims, same positives: both null or neither
    s.push(x); b.push(y);
  }
  const ci = (xs) => { if (!xs.length) return [null, null]; const ys = [...xs].sort((p, q) => p - q), m = ys.length - 1; return [ys[Math.floor(0.025 * m)], ys[Math.ceil(0.975 * m)]]; };
  const sys = { system: system.system, f05: system.f05, ci: ci(s) }, base = { system: baseline.system, f05: baseline.f05, ci: ci(b) };
  return { system: sys, baseline: base, dropped, beats: sys.ci[0] !== null && sys.ci[0] > base.ci[1],
    rule: `D7: ${sys.system}'s 95% interval must lie wholly above ${base.system}'s (paired bootstrap over claims, ${BOOT} resamples, seed ${SEED}; a resample with no key link has no F0.5 and is dropped for both: ${dropped} dropped)` };
}

const report = (s) => { if (!s) return null; const { perClaim, ...rest } = s; return rest; };

/** Every number the bar asks for, from the stored files (D10). */
export function scoreAll({ keys: [a, b], candidates, candidatesSha256, adjudication = {}, run, baseline = null }) {
  const merged = mergeKeys(a, b, adjudication);
  if (!/^[0-9a-f]{64}$/.test(candidatesSha256 ?? '')) throw new Error('scoreAll needs the sha256 of the candidates file it was given');
  for (const k of [a, b]) {
    if (k.candidatesSha256 !== candidatesSha256) throw new Error(`key ${k.keyer}: made from candidates ${k.candidatesSha256 ?? '(none recorded)'}, not the candidates file given (${candidatesSha256})`);
  }
  const agreement = { ...keyAgreement(a, b, { candidates }), candidatesSha256 };
  const sys = scoreRun(run, merged), base = baseline ? scoreRun(baseline, merged) : null;
  return {
    bar: '#2298 D1–D10', source: merged.source, keyers: [a.keyer, b.keyer], claims: merged.claims.length,
    key: { links: merged.positive.length, settledNoLink: merged.negative.length, disputed: merged.disputed, unresolved: merged.unresolved,
      poolLinks: merged.poolPositive.length, poolNoLink: merged.poolNegative.length },
    agreement, system: report(sys), baseline: report(base), comparison: base ? compareRuns(sys, base) : null,
    complete: merged.unresolved.length === 0 && sys.complete && (!base || base.complete),
  };
}
