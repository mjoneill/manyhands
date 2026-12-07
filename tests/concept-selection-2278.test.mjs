/**
 * #2278 GRAPH mode, step 1 of the consolidation pass: SELECTION. Which of a source's terms are terms of art, each anchored
 * to a claim the extractor already verified, so its definition is a verbatim span by construction.
 *
 * Measured before building: 801 concepts are the subject of a `definition` claim, and 25/35 gold concepts are among them,
 * short of the 30/35 bar; 5 gold concepts exist only inside phrase-concepts (`a-strict-principle-of-least-privilege-…`).
 * So the model reads the CLAIMS (numbered), names terms of art and cites one claim each; CODE checks the citation. The model
 * judges "is this a term of art"; code only checks that the term is really there.
 *
 *   L1  claimLines numbers a source's claims 0..n-1 and renders "[n] subject → object: gist"
 *   B1  batches split the lines under a character budget, never splitting a line, and keep GLOBAL numbering
 *   Q1  the request: the extractor's provider settings and cap, the numbered lines, a strict JSON schema {terms:[{term,claim}]}
 *   V1  verifyTerm accepts a term found as WHOLE words in the cited claim's span or its subject/object slug, folded
 *   V2  verifyTerm refuses a part-word match ("agent" in "agentic"), a claim number out of range, an empty term
 *   S1  selectTerms keeps verified terms with the cited span as definition; unverified ones are kept as rejections with a reason;
 *       a term named twice keeps its FIRST verified citation
 *   S2  a batch whose call fails is retried ONCE with reasoning off (#2276); a second failure leaves that batch unselected,
 *       counted, and the other batches still count
 *   S4  an answer that parsed but did not finish (finished:false) is a failure, never used, and is retried like one
 *   D1  `definition` = the span of a `definition` claim whose SUBJECT is the term (the cited one if it qualifies, else the
 *       longest); `context` = the cited span if it has 4+ words, else the longest span containing the term; else null.
 *       A blind 20 found only 9 cited spans defined their term; the rule's 5 picks there all did
 *   S3  CONTROL: code verifies anchoring only. A generic word cited with a claim that contains it passes verification, so
 *       rejecting generic words is the model's job, and the card's blind precision sample is what checks it
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claimLines, selectionBatches, selectionRequest, verifyTerm, selectTerms, definingSpan } from '../core/concept-selection.mjs';
import { ZDR_PROVIDER, WINDOW_MAX_TOKENS } from '../core/knowledge-extraction.mjs';

const C = 'https://scrumboard.local/concept/';
const claim = (s, o, span, gist = span, type = 'definition') => ({ triple: { subject: `${C}${s}`, predicate: 'https://scrumboard.local/ns#relatedTo', object: `${C}${o}` },
  type, span, gist, passage: `https://scrumboard.local/source/x/block/${s.length}` });
const CLAIMS = [
  claim('task-ledger', 'facts-guesses-and-plan', 'The Orchestrator maintains a Task Ledger of facts, guesses and the plan.'),
  claim('agentic-system', 'a-strict-principle-of-least-privilege-and-maximum-oversight', 'Agents should run under a strict principle of least privilege and maximum oversight.', 'least privilege', 'recommendation'),
  claim('we', 'the-orchestrator', 'We built the orchestrator on AutoGen.', 'we built it', 'empirical'),
];

test('#2278 L1 claimLines numbers the claims and renders subject → object: gist', () => {
  const lines = claimLines(CLAIMS);
  assert.equal(lines.length, 3);
  assert.equal(lines[0].n, 0);
  assert.equal(lines[1].text, '[1] agentic-system → a-strict-principle-of-least-privilege-and-maximum-oversight: least privilege');
  assert.equal(lines[2].span, CLAIMS[2].span);
});

test('#2278 B1 batches stay under the budget, never split a line, and keep global numbers', () => {
  const lines = claimLines(Array.from({ length: 30 }, (_, i) => claim(`term-${i}`, 'x', `Term ${i} is a thing we define here.`)));
  const batches = selectionBatches(lines, 200);
  assert.ok(batches.length > 1);
  assert.deepEqual(batches.flat().map((l) => l.n), lines.map((l) => l.n), 'every line once, in order');
  for (const b of batches) assert.ok(b.length === 1 || b.reduce((a, l) => a + l.text.length + 1, 0) <= 200);
});

test('#2278 Q1 the request carries the extractor\'s provider settings, its cap, the lines and a strict schema', () => {
  const body = selectionRequest(claimLines(CLAIMS), 'deepseek-v4-flash');
  assert.equal(body.model, 'deepseek-v4-flash');
  assert.deepEqual(body.provider, ZDR_PROVIDER);
  assert.equal(body.max_tokens, WINDOW_MAX_TOKENS);
  assert.match(body.messages[1].content, /\[0\] task-ledger → facts-guesses-and-plan: /);
  assert.equal(body.response_format.json_schema.strict, true);
  assert.deepEqual(Object.keys(body.response_format.json_schema.schema.properties), ['terms']);
  assert.match(body.messages[0].content, /terms? of art/i);
});

test('#2278 V1 verifyTerm accepts whole words in the cited span or slugs, folded', () => {
  const lines = claimLines(CLAIMS);
  assert.equal(verifyTerm('Task Ledgers', 0, lines).slug, 'task-ledger');
  assert.equal(verifyTerm('least privilege', 1, lines).slug, 'least-privilege', 'inside a phrase-concept slug');
  assert.equal(verifyTerm('least-privilege', 1, lines).span, CLAIMS[1].span, 'the cited span comes back with the verified term');
  assert.equal(verifyTerm('orchestrator', 0, lines).slug, 'orchestrator', 'in the span, though not a slug');
});

test('#2278 V2 verifyTerm refuses a part-word match, a missing claim and an empty term', () => {
  const lines = claimLines([claim('agentic-system', 'x', 'An agentic system acts.')]);
  assert.equal(verifyTerm('agent', 0, lines).slug, undefined);
  assert.match(verifyTerm('agent', 0, lines).reason, /not in/);
  assert.match(verifyTerm('agentic system', 7, lines).reason, /claim/);
  assert.match(verifyTerm('  ', 0, lines).reason, /empty/);
});

/** A fake model: `answer(batchLines, k)` returns the k-th call's terms, or 'fail'. */
function fake(answer) {
  const calls = [];
  return { calls, async send(body) {
    const k = calls.length; calls.push(body);
    const nums = [...body.messages[1].content.matchAll(/^\[(\d+)\]/gm)].map((m) => Number(m[1]));
    const a = answer(nums, k, body);
    if (a === 'fail') return { status: 200, stopReason: 'length', finished: false, json: null };
    return { status: 200, stopReason: 'stop', finished: true, json: { terms: a } };
  } };
}

test('#2278 S1 verified terms are kept with their cited span; unverified ones are rejections; the first citation wins', async () => {
  const m = fake(() => [{ term: 'task ledger', claim: 0 }, { term: 'least privilege', claim: 1 }, { term: 'task-ledger', claim: 2 }, { term: 'magentic one', claim: 2 },
    { term: 'orchestrator', claim: 0 }, { term: 'orchestrator', claim: 2 }]);
  const r = await selectTerms({ claims: CLAIMS, model: m, modelKey: 'k' });
  assert.deepEqual([...r.selected.keys()].sort(), ['least-privilege', 'orchestrator', 'task-ledger']);
  assert.equal(r.selected.get('task-ledger').claim, 0, 'first verified citation kept');
  assert.equal(r.selected.get('orchestrator').claim, 0, 'two VERIFIED citations: the first is kept, the second never overwrites it');
  assert.equal(r.selected.get('orchestrator').context, CLAIMS[0].span, 'cited, so it is context');
  assert.equal(r.selected.get('orchestrator').definition, null, 'claim 0 is a definition of the TASK LEDGER, not of the orchestrator');
  assert.equal(r.selected.get('task-ledger').definition, CLAIMS[0].span, 'a definition claim whose subject is the term');
  assert.equal(r.selected.get('least-privilege').context, CLAIMS[1].span);
  assert.equal(r.selected.get('least-privilege').passage, CLAIMS[1].passage);
  assert.deepEqual(r.rejected.map((x) => x.term).sort(), ['magentic one', 'task-ledger'].sort());
  assert.equal(r.calls, 1);
});

test('#2278 S2 a failed batch is retried once with reasoning off; a second failure leaves only that batch unselected', async () => {
  const claims = Array.from({ length: 12 }, (_, i) => claim(`term-${i}`, 'x', `Term ${i} is defined in this sentence here.`));
  const m = fake((nums, k) => {
    if (nums.includes(0)) return k === 0 ? 'fail' : [{ term: 'term 0', claim: 0 }];
    if (nums.includes(11)) return 'fail';
    return nums.map((n) => ({ term: `term ${n}`, claim: n }));
  });
  const r = await selectTerms({ claims, model: m, modelKey: 'k', batchChars: 200 });
  const retries = m.calls.filter((b) => b.reasoning?.enabled === false);
  assert.ok(retries.length >= 2, 'the first batch and the failing last batch were each retried');
  assert.ok(r.selected.has('term-0'), 'the retried first batch counts');
  assert.ok(!r.selected.has('term-11'));
  assert.ok(r.failedBatches >= 1);
  assert.ok(r.selected.size >= 6, 'the other batches still count');
  assert.equal(m.calls.length, r.calls);
});

test('#2278 S3 CONTROL: code checks anchoring only; a generic word with a real citation passes', async () => {
  const r = await selectTerms({ claims: CLAIMS, model: fake(() => [{ term: 'we', claim: 2 }]), modelKey: 'k' });
  assert.ok(r.selected.has('we'), 'rejecting generic words is the model\'s job, measured by the blind precision sample');
});

test('#2278 S4 an answer that parsed but did not finish is a failure, never used, and is retried', async () => {
  const calls = [];
  const m = { async send(body) { calls.push(body);
    return calls.length === 1 ? { status: 200, stopReason: 'length', finished: false, json: { terms: [{ term: 'magentic one', claim: 0 }, { term: 'task ledger', claim: 0 }] } }
      : { status: 200, stopReason: 'stop', finished: true, json: { terms: [{ term: 'least privilege', claim: 1 }] } }; } };
  const r = await selectTerms({ claims: CLAIMS, model: m, modelKey: 'k' });
  assert.equal(calls.length, 2, 'retried');
  assert.deepEqual(calls[1].reasoning, { enabled: false });
  assert.ok(!r.selected.has('task-ledger'), 'nothing from the unfinished answer was used');
  assert.ok(r.selected.has('least-privilege'));
});

test('#2278 D1 a definition comes only from a `definition` claim whose SUBJECT is the term; every other span is context', async () => {
  const claims = [
    claim('reward-hacking', 'x', 'mitigating reward hacking,', 'mitigating', 'recommendation'),
    claim('agent', 'reward-hacking', 'An agent can learn reward hacking when the score is easier to game than the task is to solve.', 'g', 'empirical'),
    claim('reward-hacking', 'y', 'Reward hacking is when a policy maximises the reward signal without doing the intended task.', 'g', 'definition'),
    claim('reward-hacking', 'z', 'Reward hacking means gaming.', 'g', 'definition'),
    claim('ai-agent', 'large-language-model', 'AI agents are systems that use a large language model to decide which tools to call and when to stop.', 'g', 'definition'),
    claim('gaia', 'x', '38% on GAIA', 'score', 'empirical'),
    claim('reward-hacking', 'w', 'Reward hacking was observed in several of the longest training runs we performed across many different environments.', 'g', 'empirical'),
    claim('gaian', 'x', 'Gaian systems are a made-up example word used in this sentence only.', 'g', 'empirical'),
  ];
  const lines = claimLines(claims);
  const rh = definingSpan('reward-hacking', lines, 0);
  assert.equal(rh.definition, claims[2].span, 'the longest DEFINITION claim about the term, not the longer empirical one about it');
  assert.equal(rh.definitionClaim, 2);
  assert.equal(rh.context, claims[6].span, 'the cited span is too short to be context, so the longest span containing the term');
  assert.equal(definingSpan('reward-hacking', lines, 3).definition, claims[3].span, 'a cited definition claim about the term is kept as cited');
  const llm = definingSpan('large-language-model', lines, 4);
  assert.equal(llm.definition, null, 'a definition claim about ANOTHER term (agents) never defines this one');
  assert.equal(llm.context, claims[4].span, 'it is still honest context');
  const g = definingSpan('gaia', lines, 5);
  assert.equal(g.definition, null); assert.equal(g.context, null, 'no span of 4+ words contains "gaia": no context either, never the score');
  const r = await selectTerms({ claims, model: fake(() => [{ term: 'reward hacking', claim: 0 }, { term: 'GAIA', claim: 5 }, { term: 'large language model', claim: 4 }]), modelKey: 'k' });
  assert.equal(r.selected.get('reward-hacking').definition, claims[2].span);
  assert.equal(r.selected.get('large-language-model').definition, null);
  assert.ok(r.selected.has('gaia'), 'a term is never dropped for want of a definition');
});

/** A fake whose calls take longer the EARLIER their batch, so later batches finish first; it records the most in flight. */
function slowFake(answer) {
  let inFlight = 0; const st = { max: 0, calls: 0 };
  return { st, async send(body) {
    st.calls += 1; inFlight += 1; st.max = Math.max(st.max, inFlight);
    const nums = [...body.messages[1].content.matchAll(/^\[(\d+)\]/gm)].map((m) => Number(m[1]));
    await new Promise((r) => setTimeout(r, Math.max(1, 40 - nums[0])));
    inFlight -= 1;
    return { status: 200, stopReason: 'stop', finished: true, json: { terms: answer(nums) } };
  } };
}

test('#2278 C1 selection runs batches concurrently up to the bound (default 4), and the answer does not depend on finish order', async () => {
  const claims = Array.from({ length: 24 }, (_, i) => claim(`term-${i % 6}`, 'x', `Term ${i % 6} is defined in this sentence number ${i}.`, 'g', 'definition'));
  const ans = (nums) => nums.map((n) => ({ term: `term ${n % 6}`, claim: n }));   // every batch names the same 6 terms
  // 24 batches of one line each, so a bound of 4 is a real limit (with 4 batches it could never be exceeded)
  const serial = await selectTerms({ claims, model: slowFake(ans), modelKey: 'k', batchChars: 20, concurrency: 1 });
  const four = slowFake(ans); const par = await selectTerms({ claims, model: four, modelKey: 'k', batchChars: 20 });
  assert.ok(four.st.max > 1 && four.st.max <= 4, `default bound 4, and calls overlap (max in flight ${four.st.max})`);
  const two = slowFake(ans); await selectTerms({ claims, model: two, modelKey: 'k', batchChars: 20, concurrency: 2 });
  assert.ok(two.st.max <= 2);
  assert.deepEqual([...par.selected].map(([k, v]) => [k, v.cited]), [...serial.selected].map(([k, v]) => [k, v.cited]),
    'first citation wins by BATCH order, not by which call finished first');
});
