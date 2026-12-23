/**
 * #2581 — in the sealed agent test, agents shortened two-part questions into search terms and lost the second part.
 * Searching the question exactly as asked showed 39 of 55 needed sentences; the agents' own rewording showed 32.
 *
 *   A1  every door answer ends by saying: ask any part it did not cover again, on its own
 *   A2  the guest seat's board_search and graph_query say to ask the whole question in the person's own words
 *   A3  the same, as an MCP seat sees it in tools/list
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDoor, askDoor } from '../core/graph-door.mjs';
import { BOARD_TOOLS } from '../core/board-tools.mjs';
import { makeBoardFixture, startPair, mcpSession } from './helpers/harness.mjs';

const SK = 'http://www.w3.org/2004/02/skos/core#';
const claims = [{ a: 'https://scrumboard.local/assertion/1', s: 'https://scrumboard.local/concept/refinement', p: `${SK}note`,
  o: 'Backlog refinement adds detail to items.', src: 'https://scrumboard.local/source/guide', x: 'Backlog refinement adds detail to items.', st: 'machine-extracted' }];
const door = buildDoor({ claims, titles: new Map([['https://scrumboard.local/source/guide', 'The Scrum Guide']]) });
const WHOLE = /whole question/i;
const OWN = /(person'?s|their) own words/i;
const NOT_TERMS = /search terms/i;

test('A1 every door answer ends by saying: ask any part it did not cover again, on its own', () => {
  for (const short of [true, false]) {
    for (const q of ['backlog refinement', 'nothing here matches zzqx']) {
      const r = askDoor(door, { q, qv: null, short });
      const keys = Object.keys(r);
      assert.equal(keys.at(-1), 'ask_again', `short=${short} q=${q}: keys ${keys.join(',')}`);
      assert.match(r.ask_again, /part/);
      assert.match(r.ask_again, /on its own/);
    }
  }
});

const guest = (name) => BOARD_TOOLS.map((t) => t.function).find((t) => t.name === name);
test('A2 the guest board_search and graph_query say to ask the whole question in the person\'s own words', () => {
  for (const [name, param] of [['board_search', 'q'], ['graph_query', 'query']]) {
    const t = guest(name);
    const text = `${t.description} ${t.parameters.properties[param].description}`;
    assert.match(text, WHOLE, name); assert.match(text, OWN, name); assert.match(text, NOT_TERMS, name);
  }
});

test('A3 an MCP seat sees the same in tools/list', async () => {
  const pair = await startPair({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    const session = await mcpSession(pair.mcp.mcpUrl);
    const tools = (await session.listTools()).result.tools;
    for (const [name, param] of [['board_search', 'q'], ['graph_query', 'query']]) {
      const t = tools.find((x) => x.name === name);
      const text = `${t.description} ${t.inputSchema.properties[param].description}`;
      assert.match(text, WHOLE, name); assert.match(text, OWN, name); assert.match(text, NOT_TERMS, name);
    }
  } finally { await pair.stop(); }
});
