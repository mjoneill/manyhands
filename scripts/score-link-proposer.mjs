#!/usr/bin/env node
/**
 * #2418 — every number the #2298 bar asks for, from stored files (D10). File shapes are documented in core/link-scoring.mjs.
 *
 *   node scripts/score-link-proposer.mjs --keys <first.json> <second.json> --candidates <candidates.json> --run <proposer.json>
 *        [--adjudication <adj.json>] [--baseline <bm25.json>] [--json]
 *
 * Prints a summary, or the full report as JSON with --json. Exit 0 when it scored (pass or fail is in the report, not the
 * exit code), 2 on bad arguments or files that would score wrongly. Reads only the files named; no network, no clock.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { scoreAll } from '../core/link-scoring.mjs';

function args(argv) {
  const o = { keys: [], json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--keys') { o.keys = [argv[++i], argv[++i]]; continue; }
    if (a === '--run' || a === '--baseline' || a === '--adjudication' || a === '--candidates') { o[a.slice(2)] = argv[++i]; continue; }
    if (a === '--json') { o.json = true; continue; }
    throw new Error(`unknown argument ${a}`);
  }
  if (o.keys.length !== 2 || o.keys.some((k) => !k)) throw new Error('--keys needs exactly two key files');
  if (!o.run) throw new Error('--run is required');
  if (!o.candidates) throw new Error('--candidates is required: D3\'s κ is computed over the frozen candidate set from the export');
  return o;
}
const load = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const pct = (x) => (x === null || x === undefined ? 'n/a' : `${(100 * x).toFixed(1)}%`);
const num = (x) => (x === null || x === undefined ? 'n/a' : x.toFixed(3));
const mark = (ok) => (ok ? 'PASS' : 'FAIL');

function summary(r) {
  const s = r.system, out = [];
  out.push(`#2298 bar — source ${r.source}, ${r.claims} claims, keyers ${r.keyers.join(' + ')}${r.complete ? '' : '   ⚠️ INCOMPLETE'}`);
  const g = r.agreement;
  out.push(`D3 key agreement: κ ${num(g.kappa)} (${mark(g.goodEnough)} at ≥ 0.4), positive agreement ${num(g.positiveAgreement)}, over ${g.candidates} pairs; N = ${g.n}, candidates sha256 ${g.candidatesSha256.slice(0, 12)}; ${g.disagreements.length} pairs differ`);
  out.push(`   key: ${r.key.links} links, ${r.key.settledNoLink} settled no-link, ${r.key.disputed.length} disputed (count neither way), ${r.key.unresolved.length} unresolved`);
  for (const sys of [s, r.baseline].filter(Boolean)) {
    out.push(`— ${sys.system}: ${sys.shownPairs} shown`);
    out.push(`   D5 precision ${pct(sys.precision.value)} (${sys.precision.correct}/${sys.precision.shown}), Wilson lower ${num(sys.precision.wilsonLower)}: ${mark(sys.precision.passes)} at ≥ 0.75`);
    out.push(`   D4 recall ${pct(sys.recall.blind.value)} on the blind key (${sys.recall.blind.found}/${sys.recall.blind.denominator}); ${pct(sys.recall.withPool.value)} with confirmed pool links`);
    out.push(`   D6 coverage ${pct(sys.coverage.value)} (${mark(sys.coverage.passes)} at ≥ 40%), silence ${pct(sys.silence.value)} (${mark(sys.silence.passes)} at ≥ 90%)`);
    out.push(`   D8 caps: ${sys.caps.perClaimOver.length} claims over ${sys.caps.perClaim}; source ${sys.caps.perSourceOver ? `over (${sys.caps.perSourceOver.shown} > ${sys.caps.perSource})` : 'within'} ${sys.caps.perSource}`);
    if (sys.unjudged.length) out.push(`   ⚠️ ${sys.unjudged.length} shown pairs nobody judged: ${sys.unjudged.slice(0, 5).join(', ')}${sys.unjudged.length > 5 ? ', …' : ''}`);
  }
  if (r.comparison) {
    const c = r.comparison;
    out.push(`D7 F0.5: ${c.system.system} ${num(c.system.f05)} [${num(c.system.ci[0])}, ${num(c.system.ci[1])}] vs ${c.baseline.system} ${num(c.baseline.f05)} [${num(c.baseline.ci[0])}, ${num(c.baseline.ci[1])}]: ${mark(c.beats)}`);
  } else out.push('D7: no --baseline given, so not scored');
  return out.join('\n');
}

let o;
try { o = args(process.argv.slice(2)); } catch (e) { process.stderr.write(`⛔ ${e.message}\n`); process.exit(2); }
try {
  const candidatesBytes = fs.readFileSync(o.candidates);
  const candidatesSha256 = crypto.createHash('sha256').update(candidatesBytes).digest('hex');
  const r = scoreAll({ keys: o.keys.map(load), candidates: JSON.parse(candidatesBytes), candidatesSha256, adjudication: o.adjudication ? load(o.adjudication) : {}, run: load(o.run), baseline: o.baseline ? load(o.baseline) : null });
  process.stdout.write(o.json ? `${JSON.stringify(r, null, 2)}\n` : `${summary(r)}\n`);
} catch (e) { process.stderr.write(`⛔ ${e.message}\n`); process.exit(2); }
