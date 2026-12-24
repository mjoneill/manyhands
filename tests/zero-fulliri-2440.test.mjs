/**
 * #2440 — the zero-explainer reads full IRIs as the same vocabulary as prefixed names, names the namespace when an
 * address is not one the graph uses, and the unknown-term refusal tells a post guess what a post really is.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { explainZero } from '../core/predicate-shapes.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const SNAP = {
  measuredAt: '2026-12-24T14:00:00Z',
  commitSeq: '3:1',
  predicates: {
    'scrum:status': {
      'scrum:Blocker': { triples: 3, kinds: { iri: 0, literal: 3, triple: 0 }, samples: [{ o: 'cleared' }] },
      'scrum:Assertion': { triples: 5, kinds: { iri: 0, literal: 5, triple: 0 }, samples: [{ o: 'machine-extracted' }] },
    },
    'scrum:column': { 'scrum:Card': { triples: 10, kinds: { iri: 10, literal: 0, triple: 0 }, samples: [{ o: 'column/done' }] } },
  },
};

const PREFIXED = 'SELECT ?c ?s WHERE { ?c a scrum:Card ; scrum:status "done" . }';
const FULL = 'SELECT ?c ?s WHERE { ?c a <https://scrumboard.local/ns#Card> ; <https://scrumboard.local/ns#status> "done" . }';

test('#2440 a full-IRI pattern is normalized and explained exactly like its prefixed form', () => {
  const why = explainZero(FULL, SNAP);
  assert.equal(why, explainZero(PREFIXED, SNAP));
  assert.match(why, /no scrum:Card has ever had scrum:status/);
  assert.match(why, /scrum:column column:done/);
});

test('#2440 a valid full-IRI pattern that is a true zero stays quiet', () => {
  assert.equal(explainZero('SELECT ?c ?x WHERE { ?c a <https://scrumboard.local/ns#Card> ; <https://scrumboard.local/ns#column> ?x . }', SNAP), null);
});

test('#2440 odd addresses each get a why naming the real term or namespace (all seven from the card)', () => {
  const cases = [
    ['SELECT ?c WHERE { ?c <https://scrumboard.local/schema/text> ?t }', /schema:text/],
    ['SELECT ?c WHERE { ?c <https://scrumboard.local/predicate/dateCreated> ?t }', /schema:dateCreated/],
    ['SELECT ?p WHERE { ?p a <https://scrumboard.local/kind/Post> }', /schema:Comment.*schema:text.*schema:author.*schema:dateCreated/],
    ['SELECT ?c WHERE { ?c <http://schema.org/text> ?t }', /https:\/\/schema\.org\/.*schema:text/],
    ['SELECT ?c WHERE { ?c a <https://scrumboard.local/ontology#Card> }', /https:\/\/scrumboard\.local\/ns#.*scrum:Card/],
    ['SELECT ?c WHERE { ?c <http://scrumboard.local/schema/shortId> ?t }', /schema:identifier.*scrum:shortId/],
    ['SELECT ?c WHERE { ?c <https://scrumboard.local/card/2628> ?t }', /entity\/<id>.*schema:identifier "2628"/],
  ];
  for (const [q, expected] of cases) {
    const why = explainZero(q, SNAP);
    assert.ok(why, `must explain: ${q}`);
    assert.match(why, expected, `${q} → ${why}`);
  }
});

test('#2440 review control: real instance namespaces keep honest zeros with no namespace line', () => {
  for (const q of [
    'SELECT ?r WHERE { ?r prov:used <https://scrumboard.local/source/none-yet> }',
    'SELECT ?m WHERE { ?m a <https://scrumboard.local/memory/some-memory> }',
    'SELECT ?d WHERE { ?d a <https://scrumboard.local/decision/some-decision> }',
    'SELECT ?k WHERE { ?k a <https://scrumboard.local/kind/bug> }',
    'SELECT ?x WHERE { ?x <https://scrumboard.local/predicate/something-real> ?v }',
    'SELECT ?c WHERE { ?c <https://scrumboard.local/ontology#some-unknown-term> ?v }',
    'SELECT ?c WHERE { ?c <https://scrumboard.local/ns#some-unknown-term> ?v }',
  ]) assert.equal(explainZero(q, SNAP), null, `must stay quiet: ${q}`);
});

test('#2440 review rows: every shortId spelling and post path, <entity:uuid>, and the two extra column guesses', () => {
  const cases = [
    ['SELECT ?c WHERE { ?c <https://scrumboard.local/ontology#shortId> ?v }', /schema:identifier.*scrum:shortId occurs on activity nodes/],
    ['SELECT ?c WHERE { ?c <https://scrumboard.local/predicate/shortId> ?v }', /schema:identifier.*scrum:shortId occurs on activity nodes/],
    ['SELECT ?p WHERE { ?p <https://scrumboard.local/ns#shortId> ?v }', /schema:identifier.*scrum:shortId occurs on activity nodes/],
    ['SELECT ?p WHERE { ?p a <https://scrumboard.local/post/e7028649-1111-4111-8111-111111111111> }', /a post is entity:e7028649-1111-4111-8111-111111111111\./],
    ['SELECT ?p WHERE { ?p a <https://scrumboard.local/comment/e7028649-1111-4111-8111-111111111111> }', /a post is entity:e7028649-1111-4111-8111-111111111111\./],
    ['SELECT ?p WHERE { ?p a <https://scrumboard.local/conversation-post/e7028649-1111-4111-8111-111111111111> }', /a post is entity:e7028649-1111-4111-8111-111111111111\./],
    ['SELECT ?p ?v WHERE { <entity:e7028649-1111-4111-8111-111111111111> ?p ?v }', /write entity:e7028649-1111-4111-8111-111111111111 without the brackets/],
    ['SELECT ?c WHERE { ?c <https://scrumboard.local/schema/column> ?v }', /use scrum:column/],
    ['SELECT ?c WHERE { ?c <https://scrumboard.local/ontology/scrum#column> ?v }', /use scrum:column/],
  ];
  for (const [q, expected] of cases) {
    const why = explainZero(q, SNAP);
    assert.ok(why, `must explain: ${q}`);
    assert.match(why, expected, `${q} → ${why}`);
  }
});

test('#2440 LIVE: a wrong address on /api/graph returns why; the refusal for made-up post types names schema:Comment', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fulliri2440-'));
  const snapFile = path.join(dir, 'predicate-profiles.json');
  fs.writeFileSync(snapFile, JSON.stringify(SNAP));
  const srv = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_PREDICATE_PROFILES_FILE: snapFile } });
  const post = async (query) => {
    const r = await fetch(`${srv.baseUrl}/api/graph`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query }) });
    return { status: r.status, body: await r.json() };
  };
  try {
    const wrong = await post('SELECT ?c WHERE { ?c <https://scrumboard.local/schema/text> ?t }');
    assert.equal(wrong.status, 200);
    assert.equal(wrong.body.rows.length, 0);
    assert.match(wrong.body.why, /schema:text/);

    const full = await post(FULL);
    assert.equal(full.status, 200);
    assert.equal(full.body.why, explainZero(PREFIXED, SNAP), 'the live answer gives the same why as the prefixed query');

    for (const term of ['schema:ConversationPost', 'schema:SocialMediaPosting', 'schema:Post']) {
      const made = await post(`SELECT ?p WHERE { ?p a ${term} }`);
      assert.equal(made.status, 400, `${term} is refused`);
      assert.equal(made.body.code, 'UNKNOWN_TERM');
      assert.match(made.body.hint, /schema:Comment/, `${term} hint names the real post type`);
      assert.match(made.body.hint, /schema:text/, `${term} hint names text`);
      assert.match(made.body.hint, /schema:author/, `${term} hint names author`);
      assert.match(made.body.hint, /schema:dateCreated/, `${term} hint names dateCreated`);
    }
  } finally { await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
