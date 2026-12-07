/**
 * #2287 — a model-call row written to the graph BEFORE `requestId` rode its entityJson still reads back with it: the compiler
 * has always stored it as its own `scrum:requestId` triple (#1582), so the read query takes it from there when the JSON lacks it.
 *
 *   Q1  the read query asks for the requestId triple, optionally (a row without one is still returned)
 *   Q2  a row whose JSON has no requestId takes the triple's; a row whose JSON has one keeps it; a row with neither reads null
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { modelCallsQuery, modelCallFromRow } from '../core/unit3-graph.mjs';

const lit = (v) => ({ type: 'literal', value: v });
const IRI = 'https://scrumboard.local/model-call/abc';

test('#2287 Q1 the model-call read asks for the requestId triple, optionally', () => {
  const q = modelCallsQuery({ agent: 'ada' });
  assert.match(q, /OPTIONAL \{ \?c <[^>]*requestId> \?r \}/, q);
});

test('#2287 Q2 an older row (no requestId in its JSON) takes it from the triple; the JSON wins when it has one; neither reads null', () => {
  const old = modelCallFromRow({ c: { type: 'uri', value: IRI }, j: lit(JSON.stringify({ 'scrum:agent': 'ada' })), r: lit('kx-older-row-1') });
  assert.equal(old['scrum:requestId'], 'kx-older-row-1');
  const fresh = modelCallFromRow({ c: { type: 'uri', value: IRI }, j: lit(JSON.stringify({ 'scrum:agent': 'ada', 'scrum:requestId': 'kx-json-1' })), r: lit('kx-json-1') });
  assert.equal(fresh['scrum:requestId'], 'kx-json-1');
  const none = modelCallFromRow({ c: { type: 'uri', value: IRI }, j: lit(JSON.stringify({ 'scrum:agent': 'ada' })) });
  assert.equal(none['scrum:requestId'] ?? null, null);
});
