/**
 * #2664 — a query that declares one of our own prefixes with another address is answered with ours.
 *
 *   P1  prepareGraphQuery rewrites a wrong own-prefix address and returns the note; correct and unknown declarations
 *       are unchanged, and an occurrence inside a string or a comment is text and is left alone.
 *   P2  queryGraph and queryGraphExecutor carry prefixNote on both row and ASK answers.
 *   P3  /api/graph returns prefixNote to REST callers.
 *   P4  the note reaches a board-tool caller (the guest path) and an MCP graph_query caller.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { prepareGraphQuery, queryGraph, queryGraphExecutor } from '../core/graph-replica.mjs';
import { makeExecutor } from '../core/board-tools.mjs';
import { startRestServer, makeBoardFixture, startMcpServer, mcpSession } from './helpers/harness.mjs';

const NOTE = 'schema: here is https://schema.org/; I used ours. You can leave the PREFIX line out.';
const WRONG = 'PREFIX schema: <http://schema.org/> SELECT ?p WHERE { ?p a schema:Comment } LIMIT 3';

test('P1 an own prefix with another address is rewritten and noted; correct/unknown/string cases are left alone', () => {
  const fixed = prepareGraphQuery(WRONG);
  assert.equal(fixed.prefixNote, NOTE);
  assert.match(fixed.text, /PREFIX schema: <https:\/\/schema\.org\/>/);
  assert.ok(!/<http:\/\/schema\.org\/>/.test(fixed.text.replace(/PREFIX schema: <https:\/\/schema\.org\/>/g, '')), 'the wrong address is gone from the query');

  const scrum = prepareGraphQuery('PREFIX scrum: <http://scrumboard.local/ns#> SELECT ?s WHERE { ?s a scrum:Card }');
  assert.match(scrum.prefixNote, /^scrum: here is https:\/\/scrumboard\.local\/ns#; I used ours\. You can leave the PREFIX line out\.$/);
  assert.match(scrum.text, /PREFIX scrum: <https:\/\/scrumboard\.local\/ns#>/);

  for (const q of [
    'PREFIX schema: <https://schema.org/> SELECT ?p WHERE { ?p a schema:Comment }',
    'PREFIX ex: <http://example.org/> SELECT ?s WHERE { ?s ex:p ?o }',
  ]) {
    const r = prepareGraphQuery(q);
    assert.ok(!('prefixNote' in r), `no note for ${q}`);
    assert.ok(r.text.includes(q.split(' SELECT ')[0]), 'the declaration is kept');
  }

  const textOnly = 'SELECT ?s WHERE { BIND("PREFIX schema: <http://schema.org/>" AS ?s) } # PREFIX schema: <http://schema.org/>';
  const untouched = prepareGraphQuery(textOnly);
  assert.ok(!('prefixNote' in untouched));
  assert.ok(untouched.text.includes('BIND("PREFIX schema: <http://schema.org/>" AS ?s)'));
  assert.ok(untouched.text.includes('# PREFIX schema: <http://schema.org/>'));

  const mixed = prepareGraphQuery('SELECT ?p WHERE { ?p a schema:Comment FILTER(CONTAINS(STR(?p), "PREFIX schema: <http://schema.org/>")) } # PREFIX schema: <http://schema.org/>');
  assert.ok(!('prefixNote' in mixed), 'a declaration in a string/comment is not a declaration');
  assert.equal((mixed.text.match(/<http:\/\/schema\.org\/>/g) || []).length, 2, 'both quoted occurrences stay');
});

test('P1b an own address under another prefix name is corrected too, and says which address it used', () => {
  for (const [decl, expected] of [
    ['PREFIX s: <http://schema.org/>', 'PREFIX s: <https://schema.org/>'],
    ['PREFIX s: <http://schema.org>', 'PREFIX s: <https://schema.org/>'],
  ]) {
    const r = prepareGraphQuery(`${decl} SELECT ?p WHERE { ?p a s:Comment }`);
    assert.equal(r.prefixNote, 's: points to https://schema.org/ here; I used that address.');
    assert.ok(r.text.includes(expected), r.text);
    assert.ok(!r.text.includes(decl), 'the alias declaration in the query is replaced');
  }
  const correctAlias = prepareGraphQuery('PREFIX s: <https://schema.org/> SELECT ?p WHERE { ?p a s:Comment }');
  assert.ok(!('prefixNote' in correctAlias), 'an alias already using our exact address is left alone');
  assert.ok(correctAlias.text.includes('PREFIX s: <https://schema.org/>'));

  for (const [prefix, wrong, right, type] of [
    ['schema', 'http://example.org/', 'https://schema.org/', 'Comment'],
    ['scrum', 'http://example.org/s#', 'https://scrumboard.local/ns#', 'Card'],
  ]) {
    const r = prepareGraphQuery(`PREFIX ${prefix}: <${wrong}> SELECT ?p WHERE { ?p a ${prefix}:${type} }`);
    assert.equal(r.prefixNote, `${prefix}: here is ${right}; I used ours. You can leave the PREFIX line out.`);
    assert.ok(r.text.includes(`PREFIX ${prefix}: <${right}>`), r.text);
    assert.ok(!r.text.includes(wrong), 'the unrelated address is gone');
  }

  const empty = prepareGraphQuery('PREFIX : <http://schema.org/> SELECT ?p WHERE { ?p a :Comment }');
  assert.equal(empty.prefixNote, ': points to https://schema.org/ here; I used that address.');
  assert.ok(empty.text.includes('PREFIX : <https://schema.org/>'));
  assert.ok(!empty.text.includes('PREFIX : <http://schema.org/>'));
});

test('P2 queryGraph and queryGraphExecutor carry the note on ASK and rows', async () => {
  let seen = '';
  const g = queryGraph({ query: (text) => { seen = text; return false; } }, WRONG);
  assert.equal(g.ask, false);
  assert.equal(g.prefixNote, NOTE);
  assert.ok(seen.includes('PREFIX schema: <https://schema.org/> SELECT'));
  assert.ok(!/<http:\/\/schema\.org\/>/.test(seen.replace(/PREFIX schema: <https:\/\/schema\.org\/>/g, '')));

  let sent = '';
  const exec = await queryGraphExecutor('http://executor.test', WRONG, {
    fetchImpl: async (url, init) => { sent = init.body; return { status: 200, text: async () => JSON.stringify({ boolean: true }) }; },
  });
  assert.equal(exec.ask, true);
  assert.equal(exec.prefixNote, NOTE);
  assert.ok(sent.includes('PREFIX schema: <https://schema.org/> SELECT'));
});

test('P3 /api/graph answers with the note in the REST body', async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    const r = await fetch(`${srv.baseUrl}/api/graph`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: WRONG }) });
    const body = await r.json();
    assert.equal(r.status, 200, JSON.stringify(body).slice(0, 300));
    assert.equal(body.prefixNote, NOTE);
  } finally { await srv.stop(); }
});

test('P4 the note reaches the board-tool (guest path) and the MCP graph_query answer', { timeout: 60000 }, async () => {
  const post = async () => ({ rows: [{ p: 'entity:1' }], returned: 1, prefixNote: NOTE });
  const exec = makeExecutor({ get: async () => ({}), post, by: 'ada' });
  const out = await exec('graph_query', { query: WRONG });
  assert.equal(out.prefixNote, NOTE);

  const rest = http.createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ rows: [{ p: 'entity:1' }], returned: 1, prefixNote: NOTE }));
  });
  await new Promise((r) => rest.listen(0, '127.0.0.1', r));
  const mcp = await startMcpServer({ restApiBase: `http://127.0.0.1:${rest.address().port}` });
  try {
    const session = await mcpSession(mcp.mcpUrl);
    const r = await session.callTool('graph_query', { query: WRONG });
    assert.ok(!r.error && !r.result?.isError, JSON.stringify(r).slice(0, 300));
    const body = JSON.parse(r.result.content[0].text);
    assert.equal(body.prefixNote, NOTE);
  } finally { await mcp.stop(); rest.close(); }
});
