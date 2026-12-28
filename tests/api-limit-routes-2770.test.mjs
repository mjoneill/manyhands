/**
 * #2770 — EVERY GET ROUTE IN server.js's API_ROUTES TABLE DECLARES ITS LIMIT CONTRACT.
 *
 * The rows are read from server.js itself. Every GET row carries exactly one of three marks:
 *   // #2770 limit: uses     — the route applies a positive integer limit to a list answer
 *   // #2770 limit: refuses  — the route does not take a limit; a request with limit gets the 400 refusal
 *   // #2770 limit: none     — not a list route (single object / status / binary)
 * A missing or unknown mark fails naming the route and line. LIMIT_HONOURING_ROUTES is read from the same source and
 * its regex sources must be EXACTLY the set of rows marked `uses`.
 *
 * For every `uses` route a server is started with fixture data so the route first answers WITHOUT a limit with at
 * least two rows, then with limit=1 and a 2xx answer whose collection arrays are no longer than one row. Routes that
 * genuinely cannot produce a list on this document-store test server are named in NOT FILLED with a reason; any
 * entry that is not a `uses` route fails. Every other GET route is called with limit=1, must answer 400 naming limit,
 * and GET /api/health must still answer 200 afterwards (a crash is a plain failure here, not "fetch failed" next).
 * Synthetic seats only: probe-a and probe-b are made up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Routes that really are `uses` but cannot produce a list on this document-only test server. Each entry is a route
// regex from server.js and a one-line reason; an entry naming a route not marked `uses` fails the test.
const NOT_FILLED = [
  [/^\/api\/links$/, 'needs the log-born graph unit and an executor (this test server runs neither)'],
  [/^\/api\/readings$/, 'needs the log-born graph unit and an executor (this test server runs neither)'],
  [/^\/api\/seats\/([^\/]+)\/waiting$/, 'needs the log-born + deliveries units, an executor and a seat bearer key'],
  [/^\/api\/seats\/([^\/]+)\/chat$/, 'needs the small-kinds graph unit and an executor'],
  [/^\/api\/seats\/([^\/]+)\/lookups$/, 'needs the deliveries graph unit and an executor to keep lookup rows'],
  [/^\/api\/seats\/([^\/]+)\/cuts$/, 'needs the deliveries graph unit and an executor to keep cut rows'],
];

function regexSourceAt(line) {
  const at = line.indexOf('re: /');
  if (at < 0) return null;
  let j = at + 're: /'.length;
  let src = '', inClass = false;
  for (; j < line.length; j++) {
    const ch = line[j];
    if (ch === '\\') { src += ch + (line[j + 1] ?? ''); j++; continue; }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) break;
    src += ch;
  }
  return src;
}

function readGetRoutes() {
  const lines = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith('const API_ROUTES = ['));
  assert.ok(start >= 0, 'CONTROL: API_ROUTES table found in server.js');
  let end = -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i] === '];') { end = i; break; }
  }
  assert.ok(end > start, 'CONTROL: API_ROUTES table has an end');
  const rows = [];
  for (let i = start + 1; i < end; i++) {
    const line = lines[i];
    const method = line.match(/\bmethod:\s*'([A-Z]+)'/);
    if (!method || method[1] !== 'GET') continue;
    const reSource = regexSourceAt(line);
    assert.ok(reSource, `CONTROL: GET row at server.js:${i + 1} has a regex`);
    const marks = [...line.matchAll(/#2770 limit:\s*([^\s*]+)/g)].map((m) => m[1]);
    rows.push({ lineNo: i + 1, line, reSource, marks });
  }
  assert.ok(rows.length > 40, `CONTROL: parsed GET routes from the table (got ${rows.length})`);
  return rows;
}

function readHonouringRoutes() {
  const text = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const start = text.indexOf('const LIMIT_HONOURING_ROUTES = new Set([');
  assert.ok(start >= 0, 'CONTROL: LIMIT_HONOURING_ROUTES found in server.js');
  const end = text.indexOf('].map((re) => re.source)', start);
  assert.ok(end > start, 'CONTROL: LIMIT_HONOURING_ROUTES has its source mapping');
  const block = text.slice(start, end);
  const sources = [];
  for (const line of block.split('\n')) {
    if (line.trim().startsWith('//')) continue;
    for (let i = 0; i < line.length; i++) {
      if (line[i] !== '/') continue;
      let j = i + 1, src = '', inClass = false;
      for (; j < line.length; j++) {
        const ch = line[j];
        if (ch === '\\') { src += ch + (line[j + 1] ?? ''); j++; continue; }
        if (ch === '[') inClass = true;
        else if (ch === ']') inClass = false;
        else if (ch === '/' && !inClass) break;
        src += ch;
      }
      assert.ok(j < line.length && line[j] === '/', `CONTROL: regex literal closes in LIMIT_HONOURING_ROUTES: ${line.trim()}`);
      sources.push(src);
      i = j;
    }
  }
  assert.ok(sources.length > 0, 'CONTROL: parsed regex sources from LIMIT_HONOURING_ROUTES');
  return sources;
}

function assertMarksAndList(rows) {
  for (const r of rows) {
    if (r.marks.length === 0) {
      assert.fail(`GET route ${r.reSource} (server.js:${r.lineNo}) has no #2770 limit mark; expected uses, refuses or none`);
    }
    if (r.marks.length > 1) {
      assert.fail(`GET route ${r.reSource} (server.js:${r.lineNo}) has ${r.marks.length} #2770 limit marks (${r.marks.join(', ')}); expected exactly one of uses, refuses or none`);
    }
    if (!['uses', 'refuses', 'none'].includes(r.marks[0])) {
      assert.fail(`GET route ${r.reSource} (server.js:${r.lineNo}) has unknown #2770 limit mark ${JSON.stringify(r.marks[0])}; expected uses, refuses or none`);
    }
    r.mark = r.marks[0];
  }
  const usesRows = rows.filter((r) => r.mark === 'uses');
  const usesSources = new Set(usesRows.map((r) => r.reSource));
  const honouring = readHonouringRoutes();
  const honouringSet = new Set(honouring);
  assert.equal(honouringSet.size, honouring.length, `CONTROL: LIMIT_HONOURING_ROUTES lists no duplicate route twice`);
  for (const source of honouringSet) {
    if (!usesSources.has(source)) assert.fail(`LIMIT_HONOURING_ROUTES lists ${source}, but no GET row in API_ROUTES is marked uses`);
  }
  for (const r of usesRows) {
    if (!honouringSet.has(r.reSource)) assert.fail(`GET route ${r.reSource} (server.js:${r.lineNo}) is marked uses but missing from LIMIT_HONOURING_ROUTES`);
  }
  return { usesRows, usesSources, honouringSet };
}

function assertNotFilled(usesSources) {
  const seen = new Set();
  for (const [re, reason] of NOT_FILLED) {
    const source = re.source;
    assert.ok(reason && reason.trim(), `NOT FILLED ${source} carries a reason`);
    assert.ok(usesSources.has(source), `NOT FILLED names ${source}, which is not a GET route marked uses in server.js`);
    assert.ok(!seen.has(source), `NOT FILLED names ${source} twice`);
    seen.add(source);
  }
  return seen;
}

const SEAT = 'probe-a';
const OTHER = 'probe-b';
const PLACEHOLDER = SEAT;

function concretePath(reSource) {
  let s = reSource.replace(/^\^/, '').replace(/\$$/, '');
  s = s.replace(/\\\//g, '/');
  s = s.replace(/\([^()]*\)(?:\+|\*|\?|\{[^}]*\})?/g, PLACEHOLDER);
  return s;
}

/** The route's own documented collection arrays: the lists a limit is meant to cut. Fixed-shape metadata arrays
 *  (ready's per-card `reasons`, graph neighbors' `kinds`) are not rows and are not counted here. */
function collectionArrays(routePath, body) {
  if (Array.isArray(body)) return [body];
  if (!body || typeof body !== 'object') return [];
  const field = (name) => {
    const v = body[name];
    assert.ok(Array.isArray(v), `route ${routePath} answered without its collection field ${JSON.stringify(name)}: ${JSON.stringify(body).slice(0, 300)}`);
    return v;
  };
  switch (routePath) {
    case '/api/changes': return [field('changes')];
    case '/api/cursors/pull': return [field('events')];
    case '/api/graph/neighbors': return field('edges').map((g) => g.members).filter(Array.isArray);
    case '/api/ready': return [field('ready'), field('excluded')];
    case '/api/model-calls': return [field('calls')];
    case '/api/deliveries': return [field('deliveries')];
    case '/api/memories': return [field('memories')];
    case '/api/tending/claims': return [field('history')];
    case '/api/people/probe-a': return ['assigned', 'authored', 'claiming', 'created'].map(field);
    case '/api/cards': return [field('cards')];
    default: assert.fail(`test has no collection-field mapping for GET ${routePath}; add its list field so the limit is checked on real rows`);
  }
}

const json = async (baseUrl, method, route, body) => {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(40000),
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, text, body: parsed };
};

const getRoute = async (baseUrl, routePath, query = '') => {
  const url = `${baseUrl}${routePath}${query ? `?${query}` : ''}`;
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(40000) });
  } catch (e) {
    assert.fail(`GET ${routePath}${query ? `?${query}` : ''} could not be reached: ${e.message}`);
  }
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, text, body };
};

const assertHealthy = async (baseUrl, after) => {
  let res;
  try {
    res = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(10000) });
  } catch (e) {
    assert.fail(`GET /api/health failed after ${after}: ${e.message} — the server process may have crashed`);
  }
  const text = await res.text();
  assert.equal(res.status, 200, `GET /api/health after ${after} answered ${res.status} (expected 200): ${text.slice(0, 200)}`);
};

test('#2770 every GET row is marked uses/refuses/none, LIMIT_HONOURING_ROUTES matches uses, and every uses limit cuts a real list', { timeout: 120000 }, async () => {
  const rows = readGetRoutes();
  const { usesRows, usesSources, honouringSet } = assertMarksAndList(rows);
  const notFilled = assertNotFilled(usesSources);
  assert.deepEqual([...usesSources].sort(), [...honouringSet].sort(), 'CONTROL: every uses row is in LIMIT_HONOURING_ROUTES');

  const rosterDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2770-roster-'));
  const rosterFile = path.join(rosterDir, 'roster.json');
  fs.writeFileSync(rosterFile, JSON.stringify({ seats: {
    [SEAT]: { name: SEAT, glyph: 'a', color: '#4488cc' },
    [OTHER]: { name: OTHER, glyph: 'b', color: '#cc8844' },
  } }));
  const TS = '2026-12-20T00:00:00.000Z';
  const card = (shortId, title, extra = {}) => ({
    id: `00000000-0000-4000-8000-${String(shortId).padStart(12, '0')}`,
    shortId, title, description: '', type: 'task', priority: 'p2', column: 'backlog', order: shortId,
    assignees: [], labels: [], createdAt: TS, updatedAt: TS, version: 1, createdBy: SEAT,
    relationships: { relatedTo: [], blockedBy: [], supersedes: [], derivedFrom: [] },
    ...extra,
  });
  const tendingGrant = (n, seat) => ({
    '@id': `https://scrumboard.local/tending/claim-attempt/probe-${n}`,
    '@type': 'scrum:TendingClaimAttempt',
    'scrum:clockWindow': `2026-12-20T0${n}:00:00.000Z`,
    'scrum:receivedAt': `2026-12-20T0${n}:00:01.000Z`,
    'scrum:completedAt': `2026-12-20T0${n}:00:02.000Z`,
    'scrum:outcome': 'granted',
    'scrum:declaredSeat': `https://scrumboard.local/person/${seat}`,
    'scrum:declaredSeatRaw': seat,
  });
  const board = makeBoardFixture({
    cards: [
      card(1, 'probe card one', { relationships: { relatedTo: [2, 3], blockedBy: [], supersedes: [], derivedFrom: [] } }),
      card(2, 'probe card two', { assignees: [SEAT] }),
      card(3, 'probe card three', { assignees: [SEAT] }),
      card(4, 'probe labelled card one', { labels: ['probe-limit'] }),
      card(5, 'probe labelled card two', { labels: ['probe-limit'] }),
    ],
    nextShortId: 6,
    agents: [{
      '@id': `urn:probe:agent:${SEAT}`, '@type': 'scrum:Agent', 'scrum:seatKey': SEAT,
      name: SEAT, 'scrum:state': 'invited', 'scrum:wakeOn': ['mention'], 'scrum:residency': 'resident',
    }],
    conversations: [
      { id: 'probe-post-1', postSeq: 1, body: 'probe one', author: SEAT, attachedTo: null, attachments: [], mentions: [], createdAt: TS },
      { id: 'probe-post-2', postSeq: 2, body: 'probe two', author: SEAT, attachedTo: null, attachments: [], mentions: [], createdAt: TS },
    ],
    postSeqEpoch: '11111111-2222-4333-8444-555555555555',
    nextPostSeq: 3,
    tending: [tendingGrant(1, SEAT), tendingGrant(2, OTHER)],
  });

  let srv = null;
  try {
    srv = await startRestServer({ board, env: { SCRUM_ROSTER_FILE: rosterFile } });

    // Fixture setup through the API: makes the rows the document collections read and writes the event log that
    // /api/changes and /api/cursors/pull replay. The lane is registered before any event so the pull has rows to cut.
    const register = await json(srv.baseUrl, 'POST', '/api/cursors/register', { registrySeatId: 'probe-a.client' });
    assert.equal(register.status, 200, `fixture cursor lane: ${register.text.slice(0, 200)}`);
    for (const n of [1, 2]) {
      const r = await json(srv.baseUrl, 'POST', '/api/wakes', { by: SEAT, note: `probe wake ${n}` });
      assert.equal(r.status, 201, `fixture wake ${n}: ${r.text.slice(0, 200)}`);
    }
    for (const conv of ['probe-post-1', 'probe-post-2']) {
      const r = await json(srv.baseUrl, 'POST', '/api/deliveries', { by: SEAT, to: OTHER, conversation: conv, source: 'fanout' });
      assert.equal(r.status, 201, `fixture delivery on ${conv}: ${r.text.slice(0, 200)}`);
    }
    for (const n of [1, 2]) {
      const r = await json(srv.baseUrl, 'POST', '/api/memories', { owner: SEAT, title: `probe memory ${n}`, body: `probe memory body ${n}` });
      assert.equal(r.status, 201, `fixture memory ${n}: ${r.text.slice(0, 200)}`);
    }
    for (const n of [1, 2]) {
      const r = await json(srv.baseUrl, 'POST', '/api/model-calls', {
        by: SEAT, agent: SEAT, model: 'probe-model', ok: true, cost: 0.25,
        at: new Date(Date.now() - n * 1000).toISOString(), requestId: `probe-call-${process.pid}-${n}`,
      });
      assert.equal(r.status, 201, `fixture model call ${n}: ${r.text.slice(0, 200)}`);
    }
    // Two writes strictly inside a chosen window: /api/changes?since=... must see at least these two rows.
    const since = new Date(Date.now() + 20).toISOString();
    await new Promise((r) => setTimeout(r, 40));
    for (const n of [1, 2]) {
      const r = await json(srv.baseUrl, 'POST', '/api/conversations', { author: SEAT, body: `probe change post ${n}` });
      assert.equal(r.status, 201, `fixture change post ${n}: ${r.text.slice(0, 200)}`);
    }

    const baseQuery = {
      '/api/changes': `since=${encodeURIComponent(since)}`,
      '/api/cursors/pull': `identity=${encodeURIComponent('registry:probe-a.client')}`,
      '/api/graph/neighbors': `node=1&predicates=${encodeURIComponent('scrum:relatedTo')}&direction=out`,
      '/api/cards': 'label=probe-limit',
    };

    let checkedUses = 0;
    for (const r of usesRows) {
      if (notFilled.has(r.reSource)) continue;
      checkedUses += 1;
      const routePath = concretePath(r.reSource);
      assert.ok(new RegExp(r.reSource).test(routePath), `CONTROL: built path ${routePath} matches ${r.reSource}`);
      const base = baseQuery[routePath] ?? '';
      const first = await getRoute(srv.baseUrl, routePath, base);
      assert.equal(first.status, 200, `GET ${routePath}${base ? `?${base}` : ''} without a limit (server.js:${r.lineNo}) answered ${first.status}: ${first.text.slice(0, 300)}`);
      const before = collectionArrays(routePath, first.body);
      assert.ok(before.some((a) => a.length >= 2),
        `GET ${routePath} without a limit (server.js:${r.lineNo}) returned no collection with at least 2 rows (lengths: ${before.map((a) => a.length).join(', ')}); body: ${first.text.slice(0, 300)}`);

      const limited = await getRoute(srv.baseUrl, routePath, `${base ? `${base}&` : ''}limit=1`);
      if (limited.status >= 400 && limited.status < 500) {
        assert.match(limited.text, /limit/i, `GET ${routePath} with limit=1 refused without naming limit: ${limited.text.slice(0, 300)}`);
        await assertHealthy(srv.baseUrl, `GET ${routePath}?limit=1 refusal`);
        continue;
      }
      assert.ok(limited.status >= 200 && limited.status < 300, `GET ${routePath} with limit=1 (server.js:${r.lineNo}) answered ${limited.status}: ${limited.text.slice(0, 300)}`);
      const after = collectionArrays(routePath, limited.body);
      const tooLong = after.filter((a) => a.length > 1);
      assert.equal(tooLong.length, 0,
        `GET ${routePath} with limit=1 (server.js:${r.lineNo}) returned collection arrays longer than 1 (lengths: ${after.map((a) => a.length).join(', ')}); body: ${limited.text.slice(0, 300)}`);
    }
    assert.ok(checkedUses > 0, 'CONTROL: at least one uses route was exercised with fixture data');

    // Every route that does NOT honour a limit refuses it by name, and the server stays alive after each refusal.
    let refusals = 0;
    for (const r of rows) {
      if (r.mark === 'uses') continue;
      const routePath = concretePath(r.reSource);
      assert.ok(new RegExp(r.reSource).test(routePath), `CONTROL: built path ${routePath} matches ${r.reSource}`);
      const res = await getRoute(srv.baseUrl, routePath, 'limit=1');
      assert.equal(res.status, 400, `GET ${routePath}?limit=1 (${r.mark}, server.js:${r.lineNo}) answered ${res.status}, expected 400 refusal: ${res.text.slice(0, 200)}`);
      assert.match(res.text, /limit/i, `GET ${routePath}?limit=1 (${r.mark}, server.js:${r.lineNo}) 400 does not name limit: ${res.text.slice(0, 200)}`);
      assert.equal(res.body?.code, 'LIMIT_NOT_SUPPORTED', `GET ${routePath}?limit=1 (${r.mark}, server.js:${r.lineNo}) refusal code`);
      await assertHealthy(srv.baseUrl, `GET ${routePath}?limit=1 (${r.mark}) refusal`);
      refusals += 1;
    }
    assert.ok(refusals > 0, 'CONTROL: at least one non-uses GET route refused a limit');
  } finally {
    if (srv) await srv.stop();
    fs.rmSync(rosterDir, { recursive: true, force: true });
  }
});
