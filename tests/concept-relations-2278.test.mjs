/**
 * #2278 GRAPH mode, steps 3–4 of the consolidation pass: CANDIDATE pairs from embeddings, then TYPED relations with a veto.
 *
 * Measured before building (a hand check of 40 prototype pairs at cosine >= 0.85): about 31 real and 9 wrong, and only about
 * 10 of the 31 were same-as; the rest were broader/narrower or part-of. Wrong ones were siblings (gpt-4o vs gpt-4) and card
 * keywords that mean something else on the board (`test`, `trip`). So embeddings only PROPOSE; a model labels each pair, and
 * only three labels are ever written: exactMatch, broader, narrower. `partOf`, `sibling` and `none` are written nowhere, and
 * anything unparseable or unverified is `none`. A card keyword is shown with its card's own title and opening text.
 *
 *   P1  candidatePairs: cosine >= threshold, only ACROSS sources (or concept–keyword), never the same folded slug, at most
 *       maxPerTerm partners per term, strongest first
 *   P2  CONTROL: two terms from the same source never pair; nothing under the threshold pairs; two partner-only items
 *       (concepts already in the graph) never pair with each other
 *   R1  the typing request: the extractor's provider settings and cap; each pair numbered with both terms and their
 *       definitions (a keyword with its card's title and text); a strict schema of {pair, label, evidence}
 *   V1  verifyRelation keeps exactMatch/broader/narrower only with evidence quoted word for word from one of the two
 *       definitions; partOf, sibling and none are never kept; an unknown label or pair number is refused
 *   T1  typeRelations: kept relations carry the pair, the label and the evidence; refusals are kept with a reason; a pair the
 *       model skipped is `none`
 *   T2  a failed batch is retried once with reasoning off; a second failure leaves its pairs untyped and counted
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidatePairs, typingRequest, verifyRelation, typeRelations, WRITTEN_LABELS } from '../core/concept-relations.mjs';
import { ZDR_PROVIDER, WINDOW_MAX_TOKENS } from '../core/knowledge-extraction.mjs';

const item = (key, source, slug, definition, vec, extra = {}) => ({ key, source, slug, definition, vec, kind: 'concept', ...extra });
const unit = (...xs) => { const n = Math.hypot(...xs); return xs.map((x) => x / n); };
const A = item('s1:task-ledger', 's1', 'task-ledger', 'The Orchestrator keeps a Task Ledger of facts and the plan.', unit(1, 0, 0));
const B = item('s2:progress-ledger', 's2', 'progress-ledger', 'A progress ledger records what each agent has done.', unit(0.9, 0.43, 0));
const Cs = item('s1:ledger', 's1', 'ledger', 'A ledger is a running record.', unit(0.95, 0.31, 0));
const K = item('kw:trip', 'keyword', 'trip', 'Card #123 "Plan the team trip": book travel for the offsite.', unit(0, 0, 1), { kind: 'keyword' });
const D = item('s3:task-ledger', 's3', 'task-ledger', 'Task ledgers hold the plan.', unit(1, 0.01, 0));

test('#2278 P1 candidate pairs: above threshold, across sources, not the same slug, capped per term, strongest first', () => {
  const pairs = candidatePairs([A, B, Cs, K, D], { threshold: 0.8, maxPerTerm: 5 });
  const keys = pairs.map((p) => [p.a.key, p.b.key].sort().join(' ~ '));
  assert.ok(keys.includes('s1:task-ledger ~ s2:progress-ledger'));
  assert.ok(!keys.some((k) => k.includes('kw:trip')), 'an orthogonal keyword is under the threshold');
  assert.ok(!keys.includes('s1:task-ledger ~ s3:task-ledger'), 'the same folded slug is an alias, settled deterministically, not a candidate');
  for (let i = 1; i < pairs.length; i += 1) assert.ok(pairs[i - 1].cosine >= pairs[i].cosine);
  const capped = candidatePairs([A, B, Cs, K, D], { threshold: 0.5, maxPerTerm: 1 });
  const per = {}; for (const p of capped) { per[p.a.key] = (per[p.a.key] ?? 0) + 1; per[p.b.key] = (per[p.b.key] ?? 0) + 1; }
  assert.ok(Object.values(per).every((n) => n <= 1), 'no term in more than maxPerTerm pairs');
});

test('#2278 P2 CONTROL: same-source terms never pair, and nothing under the threshold pairs', () => {
  const pairs = candidatePairs([A, Cs], { threshold: 0.1 });
  assert.equal(pairs.length, 0, 'task-ledger and ledger are both from s1');
  assert.equal(candidatePairs([A, K], { threshold: 0.8 }).length, 0);
  const kwPlural = item('kw:task-ledgers', 'keyword', 'task-ledgers', 'Card #9 "Task ledgers".', unit(1, 0, 0), { kind: 'keyword' });
  assert.equal(candidatePairs([A, kwPlural], { threshold: 0.1 }).length, 0, 'a keyword that FOLDS to the concept\'s slug is an alias, not a candidate');
  // concepts already in the graph are partners only: two of them never pair (and never use each other's cap)
  const G1 = item('g:routing', 'g-src-1', 'routing', 'Routing sends a request to one of several handlers.', unit(0.97, 0.24, 0), { partnerOnly: true });
  const G2 = item('g:request-routing', 'g-src-2', 'request-routing', 'Request routing picks a handler.', unit(0.96, 0.27, 0), { partnerOnly: true });
  const gp = candidatePairs([A, G1, G2], { threshold: 0.1 }).map((p) => [p.a.key, p.b.key].sort().join(' ~ '));
  assert.ok(!gp.includes('g:request-routing ~ g:routing'), 'two existing graph concepts never pair');
  assert.equal(gp.length, 2, 'the new term pairs with each');
});

test('#2278 R1 the typing request carries both terms, their definitions, and a strict schema', () => {
  const pairs = candidatePairs([A, B, K], { threshold: -1 });
  const body = typingRequest(pairs, 'deepseek-v4-flash');
  assert.equal(body.model, 'deepseek-v4-flash');
  assert.deepEqual(body.provider, ZDR_PROVIDER);
  assert.equal(body.max_tokens, WINDOW_MAX_TOKENS);
  const user = body.messages[1].content;
  assert.match(user, /\[0\] A: task-ledger — "The Orchestrator keeps a Task Ledger of facts and the plan\."/);
  assert.match(user, /Plan the team trip/, 'a keyword is shown with its card\'s own text');
  assert.equal(body.response_format.json_schema.strict, true);
  assert.deepEqual(body.response_format.json_schema.schema.properties.relations.items.properties.label.enum,
    ['exactMatch', 'broader', 'narrower', 'partOf', 'sibling', 'none']);
});

test('#2278 V1 only three labels are kept, each with evidence quoted word for word from a definition', () => {
  const pairs = candidatePairs([A, B], { threshold: -1 });
  assert.deepEqual([...WRITTEN_LABELS], ['exactMatch', 'broader', 'narrower']);
  assert.match(verifyRelation({ pair: 0, label: 'partOf', evidence: 'records what each agent has done' }, pairs).reason, /not written/,
    'partOf is still a label the model may answer, but it is not written: a blind 40 judged 3 of 7 real (most were siblings)');
  const ok = verifyRelation({ pair: 0, label: 'broader', evidence: 'records what each agent has done' }, pairs);
  assert.equal(ok.label, 'broader');
  assert.equal(ok.a.key, pairs[0].a.key);
  assert.match(verifyRelation({ pair: 0, label: 'sibling', evidence: 'records what each agent has done' }, pairs).reason, /not written/);
  assert.match(verifyRelation({ pair: 0, label: 'none', evidence: '' }, pairs).reason, /not written/);
  assert.match(verifyRelation({ pair: 0, label: 'broader', evidence: 'ledgers are wonderful' }, pairs).reason, /evidence/);
  assert.match(verifyRelation({ pair: 0, label: 'sameAs', evidence: 'records what each agent has done' }, pairs).reason, /label/);
  assert.match(verifyRelation({ pair: 9, label: 'broader', evidence: 'x' }, pairs).reason, /pair/);
});

function fake(answer) {
  const calls = [];
  return { calls, async send(body) {
    const k = calls.length; calls.push(body);
    const nums = [...body.messages[1].content.matchAll(/^\[(\d+)\]/gm)].map((m) => Number(m[1]));
    const a = answer(nums, k);
    if (a === 'fail') return { status: 200, stopReason: 'length', finished: false, json: null };
    return { status: 200, stopReason: 'stop', finished: true, json: { relations: a } };
  } };
}

test('#2278 T1 typeRelations keeps verified relations, refuses the rest with a reason, and a skipped pair is none', async () => {
  const pairs = candidatePairs([A, B, K, D], { threshold: -1 });
  const m = fake((nums) => [{ pair: nums[0], label: 'broader', evidence: pairs[nums[0]].b.definition.slice(0, 20) },
    { pair: nums[1], label: 'sibling', evidence: '' }]);
  const r = await typeRelations({ pairs, model: m, modelKey: 'k' });
  assert.equal(r.kept.length, 1);
  assert.equal(r.kept[0].label, 'broader');
  assert.equal(r.refused.length, 1);
  assert.equal(r.kept.length + r.refused.length + r.untouched, pairs.length, 'every pair is accounted for');
  assert.equal(r.untouched, pairs.length - 2, 'pairs the model skipped are none');
});

test('#2278 T2 a failed batch is retried once with reasoning off; a second failure leaves its pairs untyped and counted', async () => {
  const items = Array.from({ length: 8 }, (_, i) => item(`s${i}:t${i}`, `s${i}`, `t${i}`, `Term t${i} is defined here.`, unit(1, i * 0.01, 0)));
  const pairs = candidatePairs(items, { threshold: 0.5, maxPerTerm: 2 });
  const m = fake((nums, k) => (nums.includes(0) ? (k === 0 ? 'fail' : []) : 'fail'));
  const r = await typeRelations({ pairs, model: m, modelKey: 'k', batchSize: 3 });
  assert.ok(m.calls.some((b) => b.reasoning?.enabled === false));
  assert.ok(r.failedBatches >= 1);
  assert.equal(r.kept.length + r.refused.length + r.untouched + r.untyped, pairs.length);
  assert.ok(r.untyped > 0);
});

test('#2278 C2 typing runs batches concurrently up to the bound (default 4), and the result does not depend on finish order', async () => {
  const items = Array.from({ length: 12 }, (_, i) => item(`s${i}:t${i}`, `s${i}`, `t${i}`, `Term t${i} is defined here in full.`, unit(1, i * 0.01, 0)));
  const pairs = candidatePairs(items, { threshold: 0.5, maxPerTerm: 4 });
  const mk = () => { let inFlight = 0; const st = { max: 0 }; return { st, async send(body) {
    inFlight += 1; st.max = Math.max(st.max, inFlight);
    const nums = [...body.messages[1].content.matchAll(/^\[(\d+)\]/gm)].map((m) => Number(m[1]));
    await new Promise((r) => setTimeout(r, Math.max(1, 40 - nums[0]))); inFlight -= 1;
    return { status: 200, stopReason: 'stop', finished: true, json: { relations: nums.map((n) => ({ pair: n, label: 'broader', evidence: pairs[n].a.definition })) } };
  } }; };
  const serial = await typeRelations({ pairs, model: mk(), modelKey: 'k', batchSize: 3, concurrency: 1 });
  const m4 = mk(); const par = await typeRelations({ pairs, model: m4, modelKey: 'k', batchSize: 3 });
  assert.ok(m4.st.max > 1 && m4.st.max <= 4, `default bound 4, and calls overlap (max ${m4.st.max})`);
  assert.deepEqual(par.kept.map((k) => k.pair), serial.kept.map((k) => k.pair), 'kept in pair order, not finish order');
  assert.equal(par.calls, serial.calls);
});
