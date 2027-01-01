/**
 * #2835 — the model-calls count beside the export checkbox is taken by the graph COUNT of scrum:ModelCall.
 *
 * The count must be the number of records the old /api/model-calls route serves, say `countedBy: 'graph'`, and
 * never read the model-calls route while counting. A graph that cannot answer leaves the count null ("not read"),
 * never 0.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const PRELOAD = new URL('./helpers/fetch-request-log-2835.mjs', import.meta.url).href;

const call = (n) => ({
  '@id': `https://scrumboard.local/model-call/mc-${n}`,
  '@type': 'scrum:ModelCall',
  'scrum:agent': 'gizmo',
  'scrum:model': 'fake',
  'scrum:calledAt': `2027-01-01T00:00:0${n}.000Z`,
  'scrum:requestId': `rq-2835-${n}`,
  'scrum:cost': 0,
  'scrum:ok': true,
});

test('#2835 export-space model-calls count comes from the graph, matches the old route, and never reads /api/model-calls', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x2835-mc-'));
  const log = path.join(dir, 'fetch.log');
  const s = await startRestServer({
    board: makeBoardFixture({ modelCalls: [call(1), call(2), call(3)] }),
    env: { NODE_OPTIONS: `--import ${PRELOAD}`, SCRUM_FETCH_LOG_2835: log },
  });
  try {
    const r = await fetch(`${s.baseUrl}/api/export/spaces`);
    assert.equal(r.status, 200);
    const menu = await r.json();
    const mc = menu.spaces.find((x) => x.space === 'model-calls');
    assert.ok(mc, 'the menu lists model-calls');
    assert.equal(mc.count, 3, 'the graph count is the three model calls');
    assert.equal(mc.countedBy, 'graph', 'the count says it was taken in the graph');
    assert.equal(mc.unread, undefined, 'a readable graph leaves the kind read');

    const seen = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
    assert.ok(!seen.some((line) => /^GET \/api\/model-calls(?:\?|$)/.test(line)),
      `counting never read the model-calls route: ${seen.filter((line) => line.includes('/api/model-calls')).join(' | ')}`);
    assert.ok(seen.some((line) => /^POST \/api\/graph(?:\?|$)/.test(line)), 'the count did ask the graph');

    const old = await fetch(`${s.baseUrl}/api/model-calls`);
    assert.equal(old.status, 200);
    const oldBody = await old.json();
    assert.equal(oldBody.calls.length, mc.count, 'the graph count matches the records the old route serves');
  } finally {
    await s.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#2835 model-calls count is null ("not read"), never 0, when the graph cannot answer', async () => {
  const s = await startRestServer({
    board: makeBoardFixture({ modelCalls: [call(1), call(2)] }),
    env: {
      SCRUM_GRAPH_QUERY_SOURCE: 'executor',
      SCRUM_GRAPH_EXECUTOR_URL: 'http://127.0.0.1:1',
      SCRUM_GRAPH_DATASET_ID: 'x2835-outage-dataset',
    },
  });
  try {
    const r = await fetch(`${s.baseUrl}/api/export/spaces`);
    assert.equal(r.status, 200);
    const mc = (await r.json()).spaces.find((x) => x.space === 'model-calls');
    assert.ok(mc, 'the menu lists model-calls');
    assert.equal(mc.count, null, 'an unreadable graph is "not read" (null), not 0');
    assert.match(String(mc.unread), /\/api\/graph answered 503/, `the reason names the failed graph read (got ${mc.unread})`);
  } finally {
    await s.stop();
  }
});
