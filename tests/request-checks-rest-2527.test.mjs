/**
 * #2527 — a REST route handler that throws answers for its own request and never ends the process.
 *   R1  a malformed %-escape in a path parameter is a 400 MALFORMED_PATH on every route family that decodes one, and the
 *       server is still answering afterwards
 *   R2  CONTROL: a well-formed escape on the same route is handled as before (whatever that route says about the id)
 *   R3  a request a page on another site sent (Sec-Fetch-Site cross-site or same-site, or a foreign or null Origin) is
 *       refused 403 before it is read, and nothing is written
 *   R4  CONTROL: the board's own page (same-origin), a link from another site (a navigation) and a program are served
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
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

/** one request with headers fetch will not let a caller set (Origin, Sec-Fetch-*) */
function raw(method, p, headers, body) {
  const u = new URL(SRV.baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, method, path: p, headers: { ...headers, ...(body ? { 'content-length': Buffer.byteLength(body) } : {}) } }, (res) => {
      let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, text: t }));
    });
    req.on('error', reject); if (body) req.write(body); req.end();
  });
}

test('#2527 R3 — a request a page on another site sent is refused 403 before it is read; nothing is written', async () => {
  const before0 = (await (await fetch(`${SRV.baseUrl}/api/conversations`)).json()).length;
  const body = JSON.stringify({ author: 'person-a', body: 'PLANTED' });
  for (const headers of [{ 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'content-type': 'text/plain' },
    { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', 'content-type': 'application/json' },
    { origin: 'https://pages.example', 'content-type': 'application/json' }, { origin: 'null', 'content-type': 'application/json' }]) {
    const r = await raw('POST', '/api/conversations', headers, body);
    assert.equal(r.status, 403, `${JSON.stringify(headers)} → ${r.status} ${r.text}`);
  }
  assert.equal((await raw('GET', '/api/events/%', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' })).status, 403, 'an <img> GET from another site');
  assert.equal((await (await fetch(`${SRV.baseUrl}/api/conversations`)).json()).length, before0, 'nothing was written');
});

test('#2527 R4 — CONTROL: the board\'s own pages, a link from another site, and our own programs are served', async () => {
  const u = new URL(SRV.baseUrl);
  const own = await raw('POST', '/api/conversations', { origin: `${u.protocol}//${u.host}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }, JSON.stringify({ author: 'person-a', body: 'from the board page' }));
  assert.equal(own.status, 201, own.text);
  const nav = await raw('GET', '/', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
  assert.notEqual(nav.status, 403, 'a link to the board from elsewhere still opens it');
  const prog = await fetch(`${SRV.baseUrl}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: 'person-a', body: 'from a program' }) });
  assert.equal(prog.status, 201);
});
