/**
 * #2630 — incarnation-1577 once read `/health` and found no `epoch` ('undefined' !== '2'), on CI only. Its helper
 * parsed whatever answered the port and trusted it. A port from `freePort()` is not held, so a stranger can answer
 * it; and an error or not-ready body has no epoch either. Either way the test failed as if the feature were wrong.
 *
 * The helper now says which it was. H1–H4 serve each bad answer from a tiny local server and require a refusal that
 * names the cause and carries the whole body; H5 is the control, the executor's own answer, which passes through.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { readExecutorHealth } from './helpers/executor-health.mjs';

const servers = [];
after(() => { for (const s of servers) s.close(); });
const serve = (status, body) => new Promise((ok) => {
  const s = http.createServer((req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body); });
  s.listen(0, '127.0.0.1', () => { servers.push(s); ok(`http://127.0.0.1:${s.address().port}`); });
});
const GOOD = { datasetId: 'inc1577-a', epoch: '2', status: 'OK', incarnation: '0f0e0d0c-0000-4000-8000-000000000000' };

test('#2630 H1 a stranger on the port (another dataset) is refused by name, with the whole body', async () => {
  const url = await serve(200, JSON.stringify({ ...GOOD, datasetId: 'someone-else' }));
  await assert.rejects(readExecutorHealth(url, { datasetId: 'inc1577-a' }), (e) => {
    assert.match(e.message, /another dataset/);
    assert.match(e.message, /someone-else/, 'the body is in the message');
    return true;
  });
});

test('#2630 H2 an error answer is refused with its status and body', async () => {
  const url = await serve(503, JSON.stringify({ error: 'not ready' }));
  await assert.rejects(readExecutorHealth(url, { datasetId: 'inc1577-a' }), /HTTP 503[\s\S]*not ready/);
});

test('#2630 H3 a body that is not JSON is refused, and shown', async () => {
  const url = await serve(200, '<html>a web server</html>');
  await assert.rejects(readExecutorHealth(url, { datasetId: 'inc1577-a' }), /not JSON[\s\S]*a web server/);
});

test('#2630 H4 the right dataset with no epoch is refused, naming the missing field', async () => {
  const { epoch, ...noEpoch } = GOOD;
  const url = await serve(200, JSON.stringify(noEpoch));
  await assert.rejects(readExecutorHealth(url, { datasetId: 'inc1577-a' }), /no epoch[\s\S]*inc1577-a/);
});

test('#2630 H5 CONTROL: the executor\'s own answer passes through unchanged', async () => {
  const url = await serve(200, JSON.stringify(GOOD));
  assert.deepEqual(await readExecutorHealth(url, { datasetId: 'inc1577-a' }), GOOD);
});
