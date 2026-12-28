/**
 * #2711 — asking for the posts of a card this board does not hold is refused before any post is read. The refusal used to
 * come after a read of every post, so a made-up id cost seconds of the graph's time to answer "no card with id".
 *
 *   N1  with the graph store stopped, an unknown card is still a 404 (nothing was read to say it), for every shape of the
 *       request the pages send; CONTROL: a real card's posts, which do need the graph, are a 503 then
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const NOBODY = '00000000-0000-4000-8000-000000000000';

test('#2711 N1 an unknown card is refused without reading a post: the graph store is stopped, and it is still a 404', { skip: SKIP, timeout: 120000 }, async () => {
  const dsid = 'unknown-card-2711'; const store = tmpStore('n2711-');
  const exec = await startExecutor({ store, datasetId: dsid, create: true });
  let rest = null;
  try {
    rest = await startRestServer({ board: makeBoardFixture({ cards: [], conversations: [] }), env: { SCRUM_GRAPH_DATASET_ID: dsid, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1' } });
    const get = async (qs) => { const r = await fetch(`${rest.baseUrl}/api/conversations?${qs}`, { signal: AbortSignal.timeout(60000) }); return { status: r.status, body: await r.json() }; };
    const card = await (await fetch(`${rest.baseUrl}/api/cards`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'a real card', createdBy: 'ada' }) })).json();
    assert.equal((await get(`attachedTo=${card.id}&limit=5`)).status, 200, 'CONTROL: a real card answers while the store runs');
    await killExecutor(exec);
    for (const qs of [`attachedTo=${NOBODY}`, `attachedTo=${NOBODY}&limit=5`, `attachedTo=${NOBODY}&author=ada`, 'attachedTo=755&limit=5']) {
      const r = await get(qs);
      assert.equal(r.status, 404, `${qs}: ${JSON.stringify(r.body)}`);
      assert.equal(r.body.code, 'NO_SUCH_CARD');
    }
    assert.match((await get('attachedTo=755')).body.error, /shortId/, 'the hint is still there');
    assert.equal((await get(`attachedTo=${card.id}&limit=5`)).status, 503, 'CONTROL: a real card\'s posts do need the graph');
  } finally { if (rest) await rest.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
});
