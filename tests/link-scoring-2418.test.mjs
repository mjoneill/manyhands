/**
 * #2418 — score the claim-to-card link proposer against the #2298 bar (D1–D10) from stored keys and stored runs.
 *
 *   W1  D5 arithmetic: the Wilson 95% lower bound, checked against the bar's own numbers (28/30 passes, 27/30 is 0.744)
 *   M1  D2 merge: a pair both keyers marked is in; a pair one marked is disputed until the third reader settles it;
 *       a settled "no-link" is out; a pair that stays disputed counts NEITHER way (not in precision, not in recall)
 *   K1  D3 κ: link-level Cohen's κ over the candidate pairs, known answer; κ < 0.4 flags the key as not good enough
 *   P1  D4/D5 precision counts against key + pool; a shown link nobody judged makes the score incomplete, never correct
 *   R1  D4 recall two ways: blind key alone, and key + confirmed pool links
 *   C1  D6 coverage and silence, both thresholds (0.40, 0.90)
 *   B1  D7 F0.5 and the beat rule: the proposer's lower bound must clear the baseline's upper bound
 *   L1  D8 caps: more than 3 shown per claim or 10 per source is listed as a violation
 *   F1  the formats refuse what would score wrongly: keys over different claim sets, a run over another source
 *   D10 the same inputs give byte-identical output, twice, through the real command
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { wilsonLower, wilsonUpper, mergeKeys, keyAgreement, scoreRun, compareRuns, scoreAll, resampleF05, CANDIDATES_N } from '../core/link-scoring.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = 'https://scrumboard.local/source/aaaa';
const c = (n) => `urn:ex:claim/${n}`;
const SHA = 'a'.repeat(64);
const key = (keyer, claims) => ({ source: SRC, keyer, candidatesSha256: SHA, claims });
const cands = (claims) => ({ source: SRC, n: CANDIDATES_N, rule: 'test', claims });
const run = (system, claims, shown) => ({ source: SRC, system, claims, shown: shown.map(([claim, card, score = 1]) => ({ claim: c(claim), card, score })) });
const near = (a, b, eps = 5e-4) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test('#2418 W1 D5: the Wilson lower bound matches the bar (28/30 ≥ 0.75, 27/30 = 0.744)', () => {
  assert.ok(wilsonLower(28, 30) >= 0.75, String(wilsonLower(28, 30)));
  near(wilsonLower(27, 30), 0.744);
  assert.ok(wilsonLower(27, 30) < 0.75);
  assert.equal(wilsonLower(0, 0), null, 'no shown links has no precision, not zero');
  assert.ok(wilsonUpper(27, 30) > 27 / 30 && wilsonUpper(30, 30) <= 1);
});

test('#2418 M1 D2: agreement is in, one-sided is disputed until settled, settled no-link is out, still-disputed counts neither way', () => {
  const A = key('a', { [c(1)]: [10, 11], [c(2)]: [12], [c(3)]: [] });
  const B = key('b', { [c(1)]: [10], [c(2)]: [13], [c(3)]: [] });
  const m = mergeKeys(A, B, { resolved: [{ claim: c(1), card: 11, verdict: 'no-link' }, { claim: c(2), card: 12, verdict: 'link' }, { claim: c(2), card: 13, verdict: 'disputed' }] });
  assert.deepEqual(m.positive.sort(), [`${c(1)}|10`, `${c(2)}|12`].sort());
  assert.deepEqual(m.negative, [`${c(1)}|11`]);
  assert.deepEqual(m.disputed, [`${c(2)}|13`]);
  assert.deepEqual(m.unresolved, []);
  const open = mergeKeys(A, B);
  assert.equal(open.unresolved.length, 3, 'every one-sided pair is unresolved until the third reader rules');
  // a still-disputed pair shown by the system moves neither precision nor recall
  const R = run('proposer', [c(1), c(2), c(3)], [[1, 10], [2, 13]]);
  const s = scoreRun(R, m);
  assert.equal(s.precision.shown, 1, 'the disputed shown pair is not in the denominator');
  assert.equal(s.precision.correct, 1);
  assert.equal(s.recall.blind.denominator, 2, 'the disputed pair is not in the recall denominator either');
  assert.equal(s.disputedShown, 1, 'it is reported as disputed');
  assert.deepEqual(s.unjudged, [], 'a disputed pair is settled-as-disputed, not unjudged');
});

test('#2418 K1 D3: link-level κ over the frozen candidates plus both keys, known answer, and the 0.4 gate', () => {
  // candidates: 4 pairs. A says yes to p1,p2; B to p1,p3; both no to p4 (a frozen candidate keyed by neither)
  const A = key('a', { [c(1)]: [1, 2], [c(2)]: [] });
  const B = key('b', { [c(1)]: [1, 3], [c(2)]: [] });
  const k = keyAgreement(A, B, { candidates: cands({ [c(1)]: [1], [c(2)]: [4] }) });
  // table: yy=1, yn=1, ny=1, nn=1 → po=0.5, pe=0.5 → κ=0
  assert.equal(k.candidates, 4);
  near(k.kappa, 0);
  assert.equal(k.goodEnough, false);
  near(k.positiveAgreement, 0.5);   // 2·yy / (2·yy + yn + ny)
  assert.equal(k.n, CANDIDATES_N);
  const same = keyAgreement(A, A, { candidates: cands({ [c(1)]: [1], [c(2)]: [4] }) });
  near(same.kappa, 1); assert.equal(same.goodEnough, true);
  assert.throws(() => keyAgreement(A, B), /candidates/, 'no frozen candidate set, no κ: the gate is never computed from the keys alone');
});

test('#2418 K2 D3 (review 12-20): the same keys and candidates give the same κ with any run or none, so the proposer cannot move its own key gate', () => {
  const claims = [c(1), c(2)];
  const A = key('a', { [c(1)]: [1, 3], [c(2)]: [] }), B = key('b', { [c(1)]: [1], [c(2)]: [] });
  const C = cands({ [c(1)]: [1, 2, 3, 5], [c(2)]: [6, 7] });
  const quiet = scoreAll({ keys: [A, B], candidates: C, candidatesSha256: SHA, run: run('proposer', claims, []) });
  const loud = scoreAll({ keys: [A, B], candidates: C, candidatesSha256: SHA, run: run('proposer', claims, [[1, 8], [1, 9], [2, 10]]),
    baseline: run('bm25', claims, [[2, 11]]), adjudication: { pool: [{ claim: c(1), card: 8, verdict: 'no-link' }, { claim: c(1), card: 9, verdict: 'no-link' }, { claim: c(2), card: 10, verdict: 'no-link' }, { claim: c(2), card: 11, verdict: 'no-link' }] } });
  assert.deepEqual(loud.agreement, quiet.agreement);
  assert.equal(quiet.agreement.candidates, 6);
  assert.equal(quiet.agreement.candidatesSha256, SHA);
});

test('#2418 K3 D3: a candidate set that would let the gate move is refused: another N, another source or claim set, or a key made from another set', () => {
  const claims = [c(1)];
  const A = key('a', { [c(1)]: [1] });
  const R = run('proposer', claims, []);
  const ok = { keys: [A, A], candidates: cands({ [c(1)]: [1, 2] }), candidatesSha256: SHA, run: R };
  assert.doesNotThrow(() => scoreAll(ok));
  assert.throws(() => scoreAll({ ...ok, candidates: { ...ok.candidates, n: 25 } }), /N/);
  assert.throws(() => scoreAll({ ...ok, candidates: cands({ [c(1)]: Array.from({ length: 11 }, (_, i) => i + 1) }) }), /more than/);
  assert.throws(() => scoreAll({ ...ok, candidates: { ...ok.candidates, source: 'https://scrumboard.local/source/zzzz' } }), /source/);
  assert.throws(() => scoreAll({ ...ok, candidates: cands({ [c(1)]: [1], [c(2)]: [2] }) }), /same claims/);
  assert.throws(() => scoreAll({ ...ok, candidatesSha256: 'f'.repeat(64) }), /candidates/);
  const { candidatesSha256, ...bare } = A;
  assert.throws(() => scoreAll({ ...ok, keys: [bare, A] }), /candidates/);
});

test('#2418 P1 D4/D5: precision counts key + pool, and an unjudged shown link makes the score incomplete', () => {
  const A = key('a', { [c(1)]: [10], [c(2)]: [] });
  const m = mergeKeys(A, A, { pool: [{ claim: c(2), card: 20, verdict: 'link' }, { claim: c(1), card: 21, verdict: 'no-link' }] });
  const R = run('proposer', [c(1), c(2)], [[1, 10], [2, 20], [1, 21]]);
  const s = scoreRun(R, m);
  assert.equal(s.precision.correct, 2); assert.equal(s.precision.shown, 3);
  near(s.precision.value, 2 / 3);
  assert.equal(s.complete, true);
  const R2 = run('proposer', [c(1), c(2)], [[1, 10], [2, 99]]);
  const s2 = scoreRun(R2, m);
  assert.equal(s2.complete, false);
  assert.deepEqual(s2.unjudged, [`${c(2)}|99`]);
  assert.equal(s2.precision.shown, 1, 'an unjudged link is never counted as correct or wrong');
});

test('#2418 R1 D4: recall on the blind key alone, and with confirmed pool links', () => {
  const A = key('a', { [c(1)]: [10, 11], [c(2)]: [] });
  const m = mergeKeys(A, A, { pool: [{ claim: c(2), card: 20, verdict: 'link' }] });
  const s = scoreRun(run('proposer', [c(1), c(2)], [[1, 10], [2, 20]]), m);
  assert.equal(s.recall.blind.found, 1); assert.equal(s.recall.blind.denominator, 2); near(s.recall.blind.value, 0.5);
  assert.equal(s.recall.withPool.found, 2); assert.equal(s.recall.withPool.denominator, 3); near(s.recall.withPool.value, 2 / 3);
});

test('#2418 C1 D6: coverage of linked claims and silence on unlinked ones, against 0.40 and 0.90', () => {
  const claims = [1, 2, 3, 4, 5].map(c);
  const A = key('a', { [c(1)]: [10], [c(2)]: [11], [c(3)]: [], [c(4)]: [], [c(5)]: [] });
  const m = mergeKeys(A, A);
  // claim 1 correct, claim 2 wrong card; claim 3 silent, claim 4 shows something (judged no via pool), claim 5 silent
  const mm = mergeKeys(A, A, { pool: [{ claim: c(2), card: 19, verdict: 'no-link' }, { claim: c(4), card: 30, verdict: 'no-link' }] });
  const s = scoreRun(run('proposer', claims, [[1, 10], [2, 19], [4, 30]]), mm);
  assert.equal(s.coverage.linkedClaims, 2); assert.equal(s.coverage.covered, 1); near(s.coverage.value, 0.5);
  assert.equal(s.coverage.passes, true);
  assert.equal(s.silence.unlinkedClaims, 3); assert.equal(s.silence.silent, 2); near(s.silence.value, 2 / 3);
  assert.equal(s.silence.passes, false);
  assert.ok(m.positive.length === 2);
  // D6 is scored on the blind key alone (#2298 amendment b): a new find "can raise the reported recall but cannot help the bar
  // pass". So a claim whose only link is pool-confirmed joins NEITHER population: it is not "linked" (no coverage credit) and
  // not "unlinked" (showing a real link costs no silence; review 12-20, finding 2).
  const mp = mergeKeys(A, A, { pool: [{ claim: c(3), card: 40, verdict: 'link' }] });
  const sp = scoreRun(run('proposer', claims, [[1, 10], [3, 40]]), mp);
  assert.equal(sp.coverage.linkedClaims, 2, 'the pool link did not join the linked population');
  assert.equal(sp.silence.unlinkedClaims, 2, 'nor the unlinked one'); assert.equal(sp.silence.silent, 2);
  near(sp.recall.withPool.value, 2 / 3);
});

test('#2418 B1 D7: F0.5, and the proposer beats the baseline only when its lower bound clears the baseline upper bound', () => {
  const n = 40;
  const claims = Array.from({ length: n }, (_, i) => c(i));
  const keyed = Object.fromEntries(claims.map((x, i) => [x, [i + 100]]));
  const m = mergeKeys(key('a', keyed), key('b', keyed));
  const good = run('proposer', claims, claims.map((_, i) => [i, i + 100]));
  const poorShown = claims.map((_, i) => [i, i % 4 === 0 ? i + 100 : 999]);
  const poolNo = claims.map((x) => ({ claim: x, card: 999, verdict: 'no-link' }));
  const mp = mergeKeys(key('a', keyed), key('b', keyed), { pool: poolNo });
  const poor = run('bm25', claims, poorShown);
  const cmp = compareRuns(scoreRun(good, mp), scoreRun(poor, mp), { claims });
  near(cmp.system.f05, 1); near(cmp.baseline.f05, 0.25);
  assert.equal(cmp.beats, true);
  const tie = compareRuns(scoreRun(good, m), scoreRun(good, m), { claims });
  assert.equal(tie.beats, false, 'equal systems never beat each other');
});

test('#2418 L1 D8: more than 3 per claim or 10 per source is a listed violation', () => {
  const claims = Array.from({ length: 4 }, (_, i) => c(i));
  const A = key('a', Object.fromEntries(claims.map((x) => [x, []])));
  const shown = [[0, 1], [0, 2], [0, 3], [0, 4], [1, 1], [1, 2], [1, 3], [2, 1], [2, 2], [2, 3], [3, 1]];
  const s = scoreRun(run('proposer', claims, shown), mergeKeys(A, A, { pool: shown.map(([x, k]) => ({ claim: c(x), card: k, verdict: 'no-link' })) }));
  assert.deepEqual(s.caps.perClaimOver, [{ claim: c(0), shown: 4 }]);
  assert.deepEqual(s.caps.perSourceOver, { shown: 11, cap: 10 });
});

test('#2418 F1 the formats refuse inputs that would score wrongly', () => {
  const A = key('a', { [c(1)]: [1] });
  assert.throws(() => mergeKeys(A, key('b', { [c(2)]: [1] })), /same claims/);
  assert.throws(() => mergeKeys(A, { ...key('b', { [c(1)]: [1] }), source: 'https://scrumboard.local/source/bbbb' }), /source/);
  assert.throws(() => scoreRun({ ...run('proposer', [c(1)], []), source: 'https://scrumboard.local/source/bbbb' }, mergeKeys(A, A)), /source/);
  assert.throws(() => scoreRun(run('proposer', [c(1), c(9)], []), mergeKeys(A, A)), /claims/);
  assert.throws(() => mergeKeys(A, A, { resolved: [{ claim: c(1), card: 1, verdict: 'maybe' }] }), /verdict/);
});

test('#2418 D10 the command gives byte-identical output for the same inputs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'score-2418-'));
  try {
    const claims = Array.from({ length: 12 }, (_, i) => c(i));
    const A = key('a', Object.fromEntries(claims.map((x, i) => [x, i % 3 ? [i] : []])));
    const B = key('b', Object.fromEntries(claims.map((x, i) => [x, i % 3 ? [i] : i === 0 ? [50] : []])));
    const adj = { source: SRC, resolved: [{ claim: c(0), card: 50, verdict: 'no-link' }], pool: [{ claim: c(3), card: 7, verdict: 'link' }] };
    const R = run('proposer', claims, [[1, 1], [2, 2], [3, 7], [4, 4]]);
    const Bm = run('bm25', claims, [[1, 1], [2, 9], [3, 3]]);
    const w = (n, o) => { const p = path.join(dir, n); fs.writeFileSync(p, JSON.stringify(o)); return p; };
    const C = cands(Object.fromEntries(claims.map((x, i) => [x, [i, i + 20]])));
    const cPath = w('candidates.json', C);
    const sha = crypto.createHash('sha256').update(fs.readFileSync(cPath)).digest('hex');
    A.candidatesSha256 = sha; B.candidatesSha256 = sha;
    const args = ['scripts/score-link-proposer.mjs', '--keys', w('a.json', A), w('b.json', B), '--candidates', cPath, '--adjudication', w('adj.json', adj), '--run', w('run.json', R), '--baseline', w('bm25.json', Bm), '--json'];
    const one = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' });
    const two = spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8' });
    assert.equal(one.status, 0, one.stderr);
    assert.equal(one.stdout, two.stdout);
    const out = JSON.parse(one.stdout);
    assert.deepEqual(out, scoreAll({ keys: [A, B], candidates: C, candidatesSha256: sha, adjudication: adj, run: R, baseline: Bm }));
    // the summary prints N and the hash, and positive agreement on the same line as κ (review 12-20)
    const text = spawnSync(process.execPath, args.slice(0, -1), { cwd: ROOT, encoding: 'utf8' }).stdout;
    const d3 = text.split('\n').find((l) => l.startsWith('D3'));
    assert.match(d3, /κ [-0-9.]+ .*positive agreement [-0-9.]+.*N = 10, candidates sha256 [0-9a-f]{12}/);
    assert.equal(out.complete, false, 'bm25 showed a pair nobody judged, so the report says incomplete');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('#2418 C2 D6 (review 12-20): a claim whose only link is a pool-confirmed one is not "unlinked", so showing that link does not cost silence', () => {
  const A = key('a', { [c(1)]: [10], [c(2)]: [] });
  const B = key('b', { [c(1)]: [10], [c(2)]: [] });
  const m = mergeKeys(A, B, { pool: [{ claim: c(2), card: 2, verdict: 'link' }] });
  const s = scoreRun(run('proposer', [c(1), c(2)], [[1, 10], [2, 2]]), m);
  assert.equal(s.precision.value, 1);
  assert.equal(s.silence.unlinkedClaims, 0, 'c2 has a confirmed link, from the pool');
  assert.equal(s.silence.value, null, 'no unlinked claims: no silence to measure, not a failure of it');
  // a pool NO-link does not make a claim linked: speaking there still costs silence
  const m2 = mergeKeys(A, B, { pool: [{ claim: c(2), card: 2, verdict: 'no-link' }] });
  const s2 = scoreRun(run('proposer', [c(1), c(2)], [[1, 10], [2, 2]]), m2);
  assert.equal(s2.silence.unlinkedClaims, 1);
  assert.equal(s2.silence.silent, 0);
});

test('#2418 F2 (review 12-20): a shown pair on a claim the run does not list is refused by name, not a TypeError', () => {
  const A = key('a', { [c(1)]: [10] }), B = key('b', { [c(1)]: [10] });
  const m = mergeKeys(A, B);
  assert.throws(() => scoreRun(run('proposer', [c(1)], [[1, 10], [9, 10]]), m),
    (e) => !(e instanceof TypeError) && e.message.includes(c(9)) && /proposer/.test(e.message));
});

test('#2418 B2 D7 (review question 12-20): a resample with no key links has no F0.5 and is dropped for BOTH systems; one where a system showed nothing judged scores it 0', () => {
  const row = (o) => ({ shown: 0, correct: 0, judged: 0, found: 0, positives: 0, ...o });
  const rows = [row({ positives: 1 }), row({ positives: 0 }), row({ positives: 1, shown: 1, judged: 1, correct: 1, found: 1 })];
  assert.equal(resampleF05(rows, [1, 1]), null, 'no positives in the resample: recall undefined, so the resample says nothing');
  assert.equal(resampleF05(rows, [0, 1]), 0, 'positives exist and the system showed nothing judged: it found none, F0.5 = 0');
  near(resampleF05(rows, [2]), 1);
  // through compareRuns: a run whose claims mostly have no key link still compares, and the report counts what it dropped
  const claims = [0, 1, 2, 3, 4].map(c);
  const keyed = { [c(0)]: [100], [c(1)]: [], [c(2)]: [], [c(3)]: [], [c(4)]: [] };
  const m = mergeKeys(key('a', keyed), key('b', keyed));
  const cmp = compareRuns(scoreRun(run('proposer', claims, [[0, 100]]), m), scoreRun(run('bm25', claims, []), m));
  assert.ok(cmp.dropped > 0 && cmp.dropped < 2000, `some resamples hold no key link and are dropped (${cmp.dropped})`);
  assert.match(cmp.rule, /dropped/);
  assert.equal(cmp.baseline.ci[1], 0, 'the silent baseline scores 0 wherever a resample has a link');
});
