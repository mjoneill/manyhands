/**
 * #2527 — a REST route handler that throws answers for its own request and never ends the process.
 *   R1  a malformed %-escape in a path parameter is a 400 MALFORMED_PATH on every route family that decodes one, and the
 *       server is still answering afterwards
 *   R2  CONTROL: a well-formed escape on the same route is handled as before (whatever that route says about the id)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startRestServer } from './helpers/harness.mjs';

let SRV;
before(async () => { SRV = await startRestServer(); });
after(async () => { await SRV?.stop(); });

const up = async () => { try { return (await fetch(`${SRV.baseUrl}/api/cards?limit=1`)).status < 500; } catch { return false; } };

test('#2527 R1 — a malformed escape is the caller\'s 400, on every decoding route family, and the server stays up', async () => {
  const calls = [['GET', '/api/events/%'], ['GET', '/api/talks/%E0%A4%A'], ['PATCH', '/api/models/%'], ['GET', '/api/seats/%/waiting'],
    ['POST', '/api/conversations/%/reactions'], ['PUT', '/api/seats/%ZZ/state']];
  for (const [method, p] of calls) {
    let r;
    try { r = await fetch(`${SRV.baseUrl}${p}`, { method, headers: { 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: '{}' }) }); }
    catch (e) { assert.fail(`${method} ${p}: no answer (${e.cause?.code ?? e.message}): the process ended`); }
    assert.equal(r.status, 400, `${method} ${p} → ${r.status}`);
    assert.equal((await r.json()).code, 'MALFORMED_PATH');
    assert.equal(await up(), true, `still answering after ${method} ${p}`);
  }
});

test('#2527 R2 — CONTROL: a well-formed escape on the same route is handled as before', async () => {
  const r = await fetch(`${SRV.baseUrl}/api/events/%25`);
  assert.notEqual(r.status, 500); assert.notEqual((await r.json()).code, 'MALFORMED_PATH');
});
