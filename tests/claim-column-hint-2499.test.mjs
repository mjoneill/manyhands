/**
 * #2499 — a claim on a card that has not been started says so in its answer.
 *
 * A claim states intent; the column states where the work is (decision 0d77c764). The room agreed a claim must NOT move
 * the column: a seat can claim while a question is still open, and the column would then report a guess. So the answer
 * carries a hint and the column stays where it was. Twice (12-20 on one card, 12-25 on another) a seat claimed a card in
 * Backlog, did the work, and the card read Backlog until someone else pointed it out.
 *
 * H1/H2 would fail if the hint were missing. H3 would fail if the hint fired on every claim. H4 would fail if the claim moved the
 * card itself.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const board = () => makeBoardFixture({
  cards: ['backlog', 'planned', 'in-progress'].map((column, i) => ({
    id: `card-${column}`, shortId: 10 + i, title: `A card in ${column}`, description: '', type: 'task',
    assignees: [], labels: [], priority: null, column, order: i,
    createdAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:00:00.000Z',
    relationships: { relatedTo: [], blockedBy: [] }, claimedBy: null, claimedAt: null,
  })),
  nextShortId: 13,
});

async function withServer(fn) {
  const server = await startRestServer({ board: board() });
  try { await fn(server.baseUrl); } finally { await server.stop(); }
}

const claim = async (baseUrl, shortId) => {
  const res = await fetch(`${baseUrl}/api/cards/${shortId}/claim`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ by: 'alex' }),
  });
  return { status: res.status, body: await res.json() };
};
const columnOf = async (baseUrl, shortId) => (await (await fetch(`${baseUrl}/api/cards/${shortId}`)).json()).column;

test('#2499 H1 — claiming a card in Backlog: the answer names the column and the move', () => withServer(async (baseUrl) => {
  const { status, body } = await claim(baseUrl, 10);
  assert.equal(status, 200);
  assert.equal(body.claimed, true);
  assert.equal(typeof body.columnHint, 'string', 'a hint is in the answer');
  assert.match(body.columnHint, /backlog/i, 'it names where the card is');
  assert.match(body.columnHint, /in-progress/i, 'it names the move');
}));

test('#2499 H2 — claiming a card in Planned gets the same hint, naming planned', () => withServer(async (baseUrl) => {
  const { body } = await claim(baseUrl, 11);
  assert.equal(body.claimed, true);
  assert.match(String(body.columnHint), /planned/i);
  assert.match(String(body.columnHint), /in-progress/i);
}));

test('#2499 H3 — claiming a card already In Progress carries no hint', () => withServer(async (baseUrl) => {
  const { body } = await claim(baseUrl, 12);
  assert.equal(body.claimed, true);
  assert.equal('columnHint' in body, false, 'no hint where nothing needs moving');
}));

test('#2499 H4 — the claim itself moves nothing: the column is unchanged', () => withServer(async (baseUrl) => {
  await claim(baseUrl, 10);
  await claim(baseUrl, 11);
  assert.equal(await columnOf(baseUrl, 10), 'backlog');
  assert.equal(await columnOf(baseUrl, 11), 'planned');
}));
