/**
 * #2646 — `/extract`'s finish post says "extraction finished", which reads as "you can ask about this now". Measured
 * 2026-12-25 on 13 documents and 208 questions: what `/extract` saves showed a full answer's sentences for 91, against 151
 * once a full reading was added. So the finish post says plainly when only the quick reading has been done.
 *
 *   Q1  a document with claims and NO full reading: the finish post carries the quick-reading line, near the top
 *   Q2  a document that HAS a full reading: no line
 *   Q3  the check could not run: the post still goes out, and says it couldn't tell
 *   Q4  nothing was written: no line (there is nothing to ask about)
 *   Q5  the announcer asks the checker with the run, and a checker that throws, hangs or answers junk still posts, as Q3
 *   Q6  the check itself: one ASK, keyed on the run, that only a live full-reading sentence can satisfy
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as R from '../core/knowledge-extraction-report.mjs';

const URL1 = 'https://example.test/doc';
const RUN = 'https://scrumboard.local/activity/run-2646';
const one = [{ iri: 'https://scrumboard.local/assertion/a1', block: 0, type: 'claim', predicate: 'scrum:relatedTo', subject: 'a', object: 'b' }];
const result = { runId: RUN, outcome: 'complete', published: one, rejected: [] };
const QUICK = /^This was the quick reading only: plain questions about it will still miss parts of the document\. \(#2646\)$/m;
const UNSURE = /^I couldn't check whether this document has had a full reading, so plain questions may still miss parts of it\. \(#2646\)$/m;

test('Q1 no full reading: the line is the second line, for a link and for a file', () => {
  for (const url of [URL1, 'notes.md (attached to post p1)']) {
    const lines = R.finishBody({ url, result, fullReading: false }).split('\n');
    assert.match(lines[0], /extraction finished/);
    assert.match(lines[1], QUICK);
  }
});

test('Q2 a full reading exists: no line', () => {
  const b = R.finishBody({ url: URL1, result, fullReading: true });
  assert.doesNotMatch(b, /#2646/);
});

test('Q3 the check could not run: the post says it could not tell', () => {
  const b = R.finishBody({ url: URL1, result, fullReading: null });
  assert.match(b, UNSURE);
  assert.doesNotMatch(b, QUICK);
});

test('Q4 nothing written: no line either way', () => {
  for (const fullReading of [false, null]) assert.doesNotMatch(R.finishBody({ url: URL1, result: { ...result, published: [] }, fullReading }), /#2646/);
});

test('Q4b CONTROL: a caller that never asked (fullReading absent) gets the post it got before', () => {
  assert.doesNotMatch(R.finishBody({ url: URL1, result }), /#2646/);
});

test('Q5 the announcer asks with the run id, and every failure of the check still posts with "could not tell"', async () => {
  const posted = [];
  const post = async (body) => { posted.push(body); return { id: 'p' }; };
  const asked = [];
  const yes = R.createAnnouncer({ post, fullReading: async (run) => { asked.push(run); return false; } });
  assert.deepEqual(await yes({ kind: 'finish', url: URL1, result }), { ok: true, id: 'p' });
  assert.deepEqual(asked, [RUN]);
  assert.match(posted.at(-1), QUICK);

  const has = R.createAnnouncer({ post, fullReading: async () => true });
  await has({ kind: 'finish', url: URL1, result });
  assert.doesNotMatch(posted.at(-1), /#2646/);

  const broken = [
    async () => { throw new Error('executor down'); },
    async () => 'yes',
    () => new Promise(() => {}),   // never answers
  ];
  for (const fullReading of broken) {
    const a = R.createAnnouncer({ post, fullReading, fullReadingTimeoutMs: 50 });
    assert.equal((await a({ kind: 'finish', url: URL1, result })).ok, true);
    assert.match(posted.at(-1), UNSURE);
  }

  // a run with no id cannot be checked: said so, not guessed
  const n = posted.length;
  await yes({ kind: 'finish', url: URL1, result: { ...result, runId: null } });
  assert.equal(posted.length, n + 1);
  assert.match(posted.at(-1), UNSURE);

  // only finish posts are checked
  asked.length = 0;
  await yes({ kind: 'start', url: URL1 });
  assert.deepEqual(asked, []);
});

test('Q6 the check is one ASK on the run: the run\'s source, a concept-consolidation run that used it, a live skos:note of that run', async () => {
  const q = R.fullReadingQuery(RUN);
  assert.match(q, /^ASK \{/);
  assert.ok(q.includes(`<${RUN}> <http://www.w3.org/ns/prov#used> ?src`));
  assert.ok(q.includes('"concept-consolidation"'));
  assert.ok(q.includes('<http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies>'), 'a withdrawn sentence no longer reifies, so it does not count');
  assert.ok(q.includes('<http://www.w3.org/2004/02/skos/core#note>'));
  assert.throws(() => R.fullReadingQuery('not an iri> } DROP'), /run/);
  const seen = [];
  // the graph client's ask answers { ok, boolean }
  const check = R.fullReadingCheck({ ask: async (s) => { seen.push(s); return { ok: true, boolean: true }; } });
  assert.equal(await check(RUN), true);
  assert.equal(seen[0], q);
  assert.equal(await R.fullReadingCheck({ ask: async () => ({ ok: true, boolean: false }) })(RUN), false);
  assert.equal(await R.fullReadingCheck({ ask: async () => ({ ok: false, status: 'UNAVAILABLE', reason: 'down' }) })(RUN), null, 'an unavailable graph is "could not tell", never "no"');
});
