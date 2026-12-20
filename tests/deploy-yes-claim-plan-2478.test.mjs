/**
 * #2478 — A SEAT YES CLEARED WITHOUT `give` DOES NOT DEPLOY. #2477 made `give` append `plan: rest=… mcp=… …` to a cleared
 * deploy yes, so whether the deploy restarts REST is read off the blocker. On 2026-12-19 four seat yeses were cleared by a
 * raw PATCH to the card's blockers instead, and `claim` accepted them, so the plan line was silently missing. Now `claim`
 * refuses a cleared SEAT yes (anyoneBut) whose note has no plan line, before it claims the run, and names `give`.
 *
 * This catches forgetting, not bypass: anyone can type `plan:` by hand. Self-approval is the server's job (#2246 b).
 *
 * ROWS (a fake board: one card whose blockers each row chooses; the run endpoint records whether it was called)
 *   C1  a seat yes with no plan line is refused PLAN_MISSING, naming `give`, and no run is claimed
 *   C2  a seat yes cleared by `give` (its note ends with a plan line) claims
 *   C3  `plan: unknown (…)` claims: the line is present, and the giver saw it
 *   C4  a person's yes with no plan line claims: `give` never writes those (NOT_A_SEAT_ASK)
 *   C5  a seat yes with no note at all is refused, not crashed
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { claimDeploy, deployDigest } from '../scripts/deploy-yes-gate.mjs';

const SHA = 'ef4e050bf2658eae00605f11761909751681f87e';
const DIGEST = deployDigest(SHA);
const yesOf = (extra) => ({ kind: 'permission', status: 'cleared', object: DIGEST, recordedBy: 'gizmo', recordedAt: '2026-12-20T00:00:00.000Z', ...extra });

async function withBoard(blockers, fn) {
  const calls = { runs: 0 };
  const srv = http.createServer((req, res) => {
    const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url === '/api/cards/7') return send(200, { shortId: 7, blockers });
    if (req.method === 'GET' && req.url.startsWith('/api/roster')) return send(200, { seats: { gizmo: {}, zed: {} } });
    if (req.method === 'POST' && req.url === '/api/runs') { calls.runs += 1; return send(201, { id: 'https://scrumboard.local/activity/run-test' }); }
    return send(404, { error: 'no route' });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try { return await fn(`http://127.0.0.1:${srv.address().port}`, calls); } finally { await new Promise((r) => srv.close(r)); }
}
const refused = async (p) => { try { await p; } catch (e) { return e; } assert.fail('expected a refusal'); };

test('#2478 C1 a seat yes with no plan line is refused before any run is claimed, and the refusal names give', () =>
  withBoard([yesOf({ anyoneBut: 'zed', note: 'looks good, ship it' })], async (api, calls) => {
    const e = await refused(claimDeploy({ api, card: 7, sha: SHA, by: 'zed' }));
    assert.equal(e.code, 'PLAN_MISSING', e.message);
    assert.match(e.message, /deploy-yes-gate\.mjs give --card 7 --sha ef4e050b/);
    assert.equal(calls.runs, 0, 'no run was claimed, so the yes is not spent');
  }));

test('#2478 C2 a seat yes cleared by give, whose note carries the plan line, claims', () =>
  withBoard([yesOf({ anyoneBut: 'zed', note: 'CI green · plan: rest=0 mcp=0 reason.rest=- reason.mcp=- prev=0123 changed=3' })], async (api, calls) => {
    const r = await claimDeploy({ api, card: 7, sha: SHA, by: 'zed' });
    assert.ok(r.runId);
    assert.equal(calls.runs, 1);
  }));

test('#2478 C3 plan: unknown (…) claims', () =>
  withBoard([yesOf({ anyoneBut: 'zed', note: 'plan: unknown (live sha unreadable: down)' })], async (api) => {
    assert.ok((await claimDeploy({ api, card: 7, sha: SHA, by: 'zed' })).runId);
  }));

test('#2478 C4 a person\'s yes with no plan line claims', () =>
  withBoard([yesOf({ person: 'ada', note: 'yes' })], async (api) => {
    assert.ok((await claimDeploy({ api, card: 7, sha: SHA, by: 'zed' })).runId);
  }));

test('#2478 C5 a seat yes with no note is refused, not crashed', () =>
  withBoard([yesOf({ anyoneBut: 'zed' })], async (api, calls) => {
    const e = await refused(claimDeploy({ api, card: 7, sha: SHA, by: 'zed' }));
    assert.equal(e.code, 'PLAN_MISSING', e.message);
    assert.equal(calls.runs, 0);
  }));
