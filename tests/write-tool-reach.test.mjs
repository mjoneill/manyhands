/**
 * #1163 — THE CLASS behind #1106 / #534 / #548 / #775 / #790: a REST handler
 * that depends on a body field the MCP tool cannot send. Six instances in
 * three weeks, each found by a seat hitting it; this is the check that finds
 * the seventh before a seat does.
 *
 * The population is the LIVE tools/list of a real pair, joined to the routes
 * each tool's apiCall reaches and the `body.<f>` reads of the handler there.
 * n is printed before anything is asserted; n=0 or an unmapped write tool is
 * a failure of the instrument, never a pass (#1162).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { makeBoardFixture, startPair, mcpSession } from './helpers/harness.mjs';
import { analyzeWriteToolReach, formatReport, isFallbackCovered, bodyReads } from '../tools/write-tool-reach.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = (f) => readFileSync(join(ROOT, f), 'utf8');

// Every gap the live run finds is either FIXED (sha on its card) or FILED
// (uuid here) or DECLARED NOT A DEPENDENCY (reason here). An entry is a
// visible adjudication, never a baseline: the report still prints the gap.
const ADJUDICATED = [
  { tool: 'conversation_post', field: 'attachments', reason: 'FILED as card 9141ca7c-3236-4580-a38d-4b595358efed (#1164): a genuine gap — no MCP surface can attach a file — left as a design question, not baselined' },
  { tool: 'seat_declare', field: 'seat', reason: 'NOT A DEPENDENCY: the handler reads body.seat only to refuse a body that CONTRADICTS the path parameter; the tool sends the seat in the path' },
  { tool: 'replay_pull', path: '/api/cursors/ack', field: 'identity', reason: 'NOT A DEPENDENCY OF THE TOOL\'S INPUT (#1576): replay_pull posts the ack ITSELF after it holds the page, sending its own lane identity (mcp-server.mjs, `apiCall(\'POST\', \'/api/cursors/ack\', { identity: lane.identity, token: page.ack_token })`); the model neither can nor should supply it' },
  { tool: 'replay_pull', path: '/api/cursors/ack', field: 'token', reason: 'NOT A DEPENDENCY OF THE TOOL\'S INPUT (#1576): the token is the ack_token of the page the tool just pulled, sent by the tool itself (same line); a model-supplied ack token is #1579\'s design, not this one' },
  { tool: 'board_status', path: '/api/graph', field: 'query', reason: 'NOT A DEPENDENCY OF THE TOOL\'S INPUT (#1763): board_status composes ONE fixed count query itself (WORK_LEDGER_COUNT_QUERY, source "executor") for the retired ledger\'s history; the body takes nothing from the tool\'s arguments' },
  { tool: 'board_status', path: '/api/graph', field: 'source', reason: 'NOT A DEPENDENCY OF THE TOOL\'S INPUT (#1763): board_status composes ONE fixed count query itself (WORK_LEDGER_COUNT_QUERY, source "executor") for the retired ledger\'s history; the body takes nothing from the tool\'s arguments' },
  { tool: 'board_status', path: '/api/graph', field: 'limit', reason: 'NOT A DEPENDENCY OF THE TOOL\'S INPUT (#1763): board_status composes ONE fixed count query itself (WORK_LEDGER_COUNT_QUERY, source "executor") for the retired ledger\'s history; the body takes nothing from the tool\'s arguments' },
  { tool: 'board_status', path: '/api/graph', field: 'by', reason: 'NOT A DEPENDENCY OF THE TOOL\'S INPUT (#1763): board_status composes ONE fixed count query itself (WORK_LEDGER_COUNT_QUERY, source "executor") for the retired ledger\'s history; the body takes nothing from the tool\'s arguments' },
  { tool: 'link_decide', path: '/api/links/${link}/decide', field: 'by', reason: 'NOT A DEPENDENCY OF THE TOOL\'S INPUT (#1851): the tool sends `by` itself, from boundSeatOf(extra) (the session\'s seat), and deliberately has no seat or by argument, as seat_declare; a verdict is counted per seat, so the model must not name it (review 52706, rows M1/M3 in knowledge-linking-mcp-1851)' },
  { tool: 'link_decide', path: '/api/links/${link}/decide', field: 'onBehalfOf', reason: 'NOT A DEPENDENCY OF THE TOOL\'S INPUT (#1851): the SERVER sets onBehalfOf when its auth rewrites a foreign `by` (#1569), and the handler reads it only to REFUSE that request (SEAT_NOT_SELF, rows H3/H9); a tool that could send it would defeat the refusal' },
  { tool: 'link_attach', path: '/api/links/attach', field: 'by', reason: 'NOT A DEPENDENCY OF THE TOOL\'S INPUT (#1905): the tool sends `by` itself, from boundSeatOf(extra), and has no seat or by argument, as link_decide; an attachment records who made it, so the model must not name it (row K3 in link-attach-tools-1905)' },
  { tool: 'link_attach', path: '/api/links/attach', field: 'onBehalfOf', reason: 'NOT A DEPENDENCY OF THE TOOL\'S INPUT (#1905): the SERVER sets onBehalfOf when its auth rewrites a foreign `by` (#1569), and the handler reads it only to REFUSE that request (SEAT_NOT_SELF, rows R4/R7 in knowledge-linking-attach-rest-1905)' },
  { tool: 'board_search', path: '/api/search', field: 'waitForIndexMs', reason: 'NOT A DEPENDENCY OF THE TOOL\'S INPUT (#2572): only the extractor\'s linker sends it (createRestSearch, core/knowledge-linking-supply.mjs), because a link decided from a partial index would be wrong. Left out, the search answers at once from the index it has and says what is pending, which is what an agent asking a question needs' },
  // #449: the tool NAME is the direction. reaction_add sends on:true and reaction_remove sends on:false, composed by the tool
  // itself; neither takes an `on` argument, so a model cannot send the wrong direction through the wrong verb.
  ...['reaction_add', 'reaction_remove'].map((tool) => ({ tool, path: '/api/conversations/${encodeURIComponent(id)}/reactions', field: 'on', reason: 'NOT A DEPENDENCY OF THE TOOL\'S INPUT (#449): the tool composes `on` itself (true for reaction_add, false for reaction_remove); the direction is the tool you call, not an argument' })),
  // #1888: visible only once top-level helpers are followed. card_create's throttle (#755) records its own refusal through
  // the top-level reportRefusal(), composing every field itself: actor from args.createdBy, rule and reason from
  // decideThrottle's decision, entity/request/route fixed at the call site. Nothing in the body is a field the model sends.
  ...['actor', 'rule', 'reason', 'entity', 'request', 'route'].map((field) => ({ tool: 'card_create', path: '/api/refusals', field, reason: 'NOT A DEPENDENCY OF THE TOOL\'S INPUT (#1888): card_create\'s throttle refusal (#755) posts a record the tool composes itself via the top-level reportRefusal() (mcp-server.mjs, `reportRefusal({ actor: args.createdBy, rule: decision.reason, …, route: \'mcp card_create\' })`); hidden until #1888 followed top-level helpers' })),
];
// a reviewer 16:26Z: an adjudication that names a `path` excuses that ROUTE only, never the tool+field everywhere
const isAdjudicated = (g) => ADJUDICATED.some((a) => a.tool === g.tool && a.field === g.field && (a.path == null || a.path === g.path));

test('#1163 an adjudication pinned to a route does not excuse the same tool+field on another route', () => {
  assert.equal(isAdjudicated({ tool: 'replay_pull', field: 'identity', path: '/api/cursors/ack' }), true);
  assert.equal(isAdjudicated({ tool: 'replay_pull', field: 'identity', path: '/api/cursors/somewhere-else' }), false);
  assert.equal(isAdjudicated({ tool: 'replay_pull', field: 'token', path: '/api/cursors/pull' }), false);
});

test('#1163 LIVE — every MCP write tool reaches every body field its REST handler depends on (n printed; unmapped = fail)', async () => {
  const pair = await startPair({ board: makeBoardFixture({ cards: [] }) });
  try {
    const session = await mcpSession(pair.mcp.mcpUrl);
    const tools = (await session.listTools()).result.tools;
    const r = analyzeWriteToolReach({ mcpSource: src('mcp-server.mjs'), serverSource: src('server.js'), tools });
    console.log(formatReport(r));
    assert.ok(r.n >= 10, `population: expected at least 10 tool→route pairs, mapped ${r.n} — the instrument, not the code, is broken`);
    assert.ok(r.m >= 20, `fields checked: ${r.m}`);
    assert.deepEqual(r.unmapped, [], 'a write tool whose route could not be mapped is a FAIL, not an absence');
    // the member I am CERTAIN belongs: the tool that started this class
    assert.ok(r.rows.some((row) => row.tool === 'memory_update' && row.handler === 'handleUpdateMemory'), 'memory_update → handleUpdateMemory must be in the population');
    const unadjudicated = r.gaps.filter((g) => !isAdjudicated(g));
    assert.deepEqual(unadjudicated, [], `UNREACHABLE FIELDS (${r.dependsOn}):\n` + unadjudicated.map((g) => `  ${g.tool} → ${g.method} ${g.path} (${g.handler}) reads body.${g.field}, the tool cannot send it:\n    ${g.lines.join('\n    ')}`).join('\n'));
    // an adjudication for a gap that no longer exists is stale and must go
    for (const a of ADJUDICATED) {
      assert.ok(r.gaps.some((g) => g.tool === a.tool && g.field === a.field && (a.path == null || a.path === g.path)), `stale adjudication: ${a.tool}${a.path ? ` ${a.path}` : ''}.${a.field} is no longer a gap — remove its entry`);
    }
  } finally { await pair.stop(); }
});

const FIX_MCP = `
export async function main() {
  const helper = async ({ id, ...patch }) => jsonResult(await apiCall('PATCH', \`/api/things/\${encodeURIComponent(id)}\`, patch));
  mcp.registerTool('thing_update', {
    inputSchema: { id: z.string(), body: z.string().optional() },
  }, helper);
  mcp.registerTool('ruling_create', {
    inputSchema: { statement: z.string(), decidedBy: z.string() },
  }, async (args) => jsonResult(await apiCall('POST', '/api/rulings', args)));
  mcp.registerTool('thing_get', {
    inputSchema: { id: z.string() },
  }, async ({ id }) => jsonResult(await apiCall('GET', \`/api/things/\${id}\`)));
}
`;
const FIX_SERVER = `
async function handleUpdateThing(req, res, id) {
  const body = JSON.parse(await readBody(req));
  if (body.ifVersion !== undefined && body.ifVersion !== current) return sendJSON(res, 409, {});
  const author = body.by || 'owner';
  return sendJSON(res, 200, { body: body.body, author });
}

async function handleCreateRuling(req, res) {
  const body = JSON.parse(await readBody(req));
  const who = body.decidedBy || body.by;
  return sendJSON(res, 201, { statement: body.statement, who });
}

const routes = [
  { method: 'PATCH', re: /^\\/api\\/things\\/([^\\/]+)$/, fn: (req, res, m) => handleUpdateThing(req, res, m[1]) },
  { method: 'POST',  re: /^\\/api\\/rulings$/,            fn: (req, res) => handleCreateRuling(req, res) },
];
`;
const fixtureTools = (over = {}) => [
  { name: 'thing_update', inputSchema: { properties: over.thing_update ?? { id: {}, body: {} } } },
  { name: 'ruling_create', inputSchema: { properties: { statement: {}, decidedBy: {} } } },
  { name: 'thing_get', inputSchema: { properties: { id: {} } } },
];

test('#1163 RED on the known shape — a handler reading ifVersion and by that the tool cannot send is a GAP naming tool, endpoint and field (the #1106 / #534 shape, through a helper by reference)', () => {
  const r = analyzeWriteToolReach({ mcpSource: FIX_MCP, serverSource: FIX_SERVER, tools: fixtureTools() });
  assert.equal(r.n, 2, 'two write pairs; the GET is not in the population');
  const gaps = r.gaps.map((g) => `${g.tool}:${g.field}@${g.handler}`).sort();
  assert.deepEqual(gaps, ['thing_update:by@handleUpdateThing', 'thing_update:ifVersion@handleUpdateThing']);
  assert.match(formatReport(r), /thing_update\s+PATCH\s+\/api\/things\/\$\{encodeURIComponent\(id\)\}\s+handleUpdateThing\s+GAP/);
  // and GREEN once the tool declares them — the same shape #1106 shipped
  const fixed = analyzeWriteToolReach({ mcpSource: FIX_MCP, serverSource: FIX_SERVER, tools: fixtureTools({ thing_update: { id: {}, body: {}, ifVersion: {}, by: {} } }) });
  assert.deepEqual(fixed.gaps, []);
});

test('#1163 FALSE-POSITIVE CONTROL — a field read only as a fallback for a field the tool DOES send is not a gap, and the rule is stated', () => {
  const r = analyzeWriteToolReach({ mcpSource: FIX_MCP, serverSource: FIX_SERVER, tools: fixtureTools() });
  const ruling = r.rows.find((row) => row.tool === 'ruling_create');
  assert.equal(ruling.fields.find((f) => f.field === 'by').status, 'fallback-covered');
  assert.equal(ruling.fields.find((f) => f.field === 'decidedBy').status, 'declared');
  assert.match(r.dependsOn, /\|\| chain beside a field the tool declares/);
  // the rule's edge: the SAME field read elsewhere WITHOUT a declared partner is a dependency again
  const reads = bodyReads('  const a = body.decidedBy || body.by;\n  const b = body.by;\n');
  assert.equal(isFallbackCovered('by', reads.get('by'), new Set(['decidedBy'])), false);
});

test('#1163 at ZERO population the analyzer reports zero gaps — the green that must not count, which is why the LIVE test asserts n before anything else and the CLI exits 2', () => {
  const r = analyzeWriteToolReach({ mcpSource: FIX_MCP, serverSource: FIX_SERVER, tools: [] });
  assert.equal(r.n, 0);
  assert.equal(r.gaps.length, 0, 'zero gaps at zero population is exactly the green that must not count');
});

// #1888: the analyzer's depth rule assumed two spaces means "inside the server's main function", but the body of a
// top-level function is indented two spaces too. So its locals were indexed as helpers (a tool naming `reg` inherited
// a register call it never makes: false GAP, seen on 11-12), and top-level helpers were never indexed by name (a tool
// reaching a write only through one went unchecked: possible false green).
const SCOPE_MCP = `
async function resyncOwnLane() {
  const reg = await apiCall('POST', '/api/cursors/register', { identity: 'lane' });
  return reg;
}
function writeThing(id, patch) {
  return apiCall('PATCH', \`/api/things/\${encodeURIComponent(id)}\`, patch);
}
export async function main() {
  mcp.registerTool('thing_note', {
    description: 'a note; never written from main',
    inputSchema: { id: z.string() },
  }, async ({ id }) => { const reg = id; return jsonResult({ reg }); });
  mcp.registerTool('thing_update', {
    inputSchema: { id: z.string(), body: z.string().optional() },
  }, async ({ id, ...patch }) => jsonResult(await writeThing(id, patch)));
}
`;
const SCOPE_SERVER = FIX_SERVER.replace('const routes = [', `async function handleRegisterCursor(req, res) {
  const body = JSON.parse(await readBody(req));
  return sendJSON(res, 200, { identity: body.identity });
}

const routes = [
  { method: 'POST', re: /^\\/api\\/cursors\\/register$/, fn: (req, res) => handleRegisterCursor(req, res) },`);
const scopeTools = [
  { name: 'thing_note', inputSchema: { properties: { id: {} } } },
  { name: 'thing_update', inputSchema: { properties: { id: {}, body: {} } } },
];

test('#1888 a local of a top-level function is not a helper, and neither is the main function: a tool that only says either name is not credited with its call', () => {
  const r = analyzeWriteToolReach({ mcpSource: SCOPE_MCP, serverSource: SCOPE_SERVER, tools: scopeTools });
  assert.deepEqual(r.rows.filter((row) => row.tool === 'thing_note').map((row) => `${row.method} ${row.path}`), [], 'thing_note makes no write call');
  assert.deepEqual(r.unmapped, []);
});

test('#1888 a top-level helper IS followed: a tool that reaches a write only through one is credited, and its gaps are found', () => {
  const r = analyzeWriteToolReach({ mcpSource: SCOPE_MCP, serverSource: SCOPE_SERVER, tools: scopeTools });
  assert.deepEqual(r.rows.filter((row) => row.tool === 'thing_update').map((row) => `${row.method} ${row.handler}`), ['PATCH handleUpdateThing']);
  assert.deepEqual(r.gaps.map((g) => `${g.tool}:${g.field}`).sort(), ['thing_update:by', 'thing_update:ifVersion']);
});
