/**
 * #2284 — the model-call LEDGER records a row whatever sampling knobs it carries. It refused a row with a knob it did not
 * know, so since #2276 every extractor window RETRY (the one call that sets `reasoning`) was a paid call missing from the
 * ledger and from the budget cap that reads it. The third silent drop at this edge (#1291 cost 0, #1843 requestId).
 * Scoped on #2284: record-don't-refuse at the ledger ONLY. A seat's own sampling (PATCH /api/agents/:seat) still
 * refuses an unknown knob, because there it is config the loop would carry unread (agents-graph-a1 holds that side).
 *
 *   K1  `reasoning` is a known knob: the row lands, reads back with it, and nothing is marked unrecognized
 *   K2  a FABRICATED knob still writes a row: the knob is kept on the row with its value, and named as unrecognized, on the
 *       POST's answer and on the read (GET /api/model-calls), so nobody has to re-derive which knobs the ledger did not know
 *   K3  the extractor's real adapter, a fake provider, the real REST ledger: a retry's reasoning-off call is on the ledger
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { createOpenRouterModel, createRestBoard } from '../core/knowledge-extraction-adapters.mjs';
import { RETRY_REASONING } from '../core/knowledge-extraction.mjs';

const api = async (baseUrl, method, p, body) => {
  const r = await fetch(`${baseUrl}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  let parsed = null; try { parsed = await r.json(); } catch { /* none */ }
  return { status: r.status, body: parsed };
};
const read = async (base, agent) => (await api(base, 'GET', `/api/model-calls?agent=${agent}`)).body.calls;

test('#2284 K1 reasoning is a known knob: the row lands and reads back with it', async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    const a = await api(srv.baseUrl, 'POST', '/api/model-calls', { by: 'k1seat', model: 'm', sampling: { maxTokens: 800, reasoning: { enabled: false } } });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.deepEqual(a.body.sampling, { maxTokens: 800, reasoning: { enabled: false } });
    assert.deepEqual(a.body.samplingUnrecognized, [], 'reasoning is known, so nothing is marked');
    const [row] = await read(srv.baseUrl, 'k1seat');
    assert.deepEqual(row.sampling.reasoning, { enabled: false }, 'read back, not just echoed');
  } finally { await srv.stop(); }
});

test('#2284 K2 a fabricated knob is recorded, kept with its value, and named as unrecognized', async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    const a = await api(srv.baseUrl, 'POST', '/api/model-calls', { by: 'k2seat', model: 'm', sampling: { temperature: 0, zzFabricatedKnob: 7 } });
    assert.equal(a.status, 201, `the row is recorded, never refused: ${JSON.stringify(a.body)}`);
    assert.deepEqual(a.body.sampling, { temperature: 0, zzFabricatedKnob: 7 }, 'the knob is kept, with its value');
    assert.deepEqual(a.body.samplingUnrecognized, ['zzFabricatedKnob'], 'and named as one the ledger did not know');
    const [row] = await read(srv.baseUrl, 'k2seat');
    assert.equal(row.sampling.zzFabricatedKnob, 7);
    assert.deepEqual(row.samplingUnrecognized, ['zzFabricatedKnob'], 'the read says so too (#1254: a field written and never read does not exist)');
    const plain = await api(srv.baseUrl, 'POST', '/api/model-calls', { by: 'k2seat', model: 'm' });
    assert.equal(plain.status, 201); assert.equal(plain.body.sampling, null); assert.deepEqual(plain.body.samplingUnrecognized, []);
    const top = await api(srv.baseUrl, 'POST', '/api/model-calls', { by: 'k2seat', model: 'm', seed: 42 });
    assert.equal(top.status, 400, 'an unknown TOP-LEVEL field is still refused by name (#1202): only sampling knobs are recorded');
  } finally { await srv.stop(); }
});

test('#2284 K3 the extractor adapter\'s retry call (reasoning off) is on the ledger', async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  const provider = async () => new Response(JSON.stringify({
    choices: [{ message: { content: '{"title":"t","synopsis":"s","items":[]}' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0001 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  const refused = []; const orig = console.error;
  try {
    console.error = (...a) => { const s = a.join(' '); if (s.includes('#1810')) refused.push(s); else orig(...a); };
    const ledger = createRestBoard({ baseUrl: srv.baseUrl, token: 'k3-token', by: 'k3extractor' });
    const model = createOpenRouterModel({ apiKey: 'k3-key', modelId: 'provider/k3-model', fetchImpl: provider, ledger, by: 'k3extractor' });
    await model.send({ messages: [{ role: 'user', content: 'a' }], max_tokens: 100, ...RETRY_REASONING });
    console.error = orig;
    assert.deepEqual(refused, [], 'no ledger row was refused');
    const rows = await read(srv.baseUrl, 'k3extractor');
    assert.equal(rows.length, 1, 'the retry is a row on the ledger');
    assert.deepEqual(rows[0].sampling.reasoning, { enabled: false });
  } finally { console.error = orig; await srv.stop(); }
});
