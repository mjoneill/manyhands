/**
 * #2750 — A REFUSED MODEL CALL KEEPS NO REPLY TEXT IN THE REFUSAL LOG.
 *
 * The refusal log is append-only and neither the keep-period sweep nor a redaction reaches it. For POST
 * /api/model-calls, a parsed object's `postedText` is replaced with its character count when it is a string and with
 * the literal "not kept" otherwise, regardless of wake kind. Any parsed JSON value that is not a non-array object
 * (lists, null, scalars) keeps only the raw body's byte count as `_unparsedBytes`, protecting both `postedText` and
 * `lookupResults`; the existing unparsed-body and lookupResults protections still apply.
 *
 *   R1  CHAT: a refused chat wake keeps only the reply's character count; its lookupResults replacement still applies.
 *   R2  ROOM: a refused room wake (every kind, no longer special-cased) also keeps only the reply's character count.
 *   R3  MISSING TYPE: a wake without an object/kind is still scrubbed to the character count.
 *   R4  LIST BODY (and other non-object JSON): only `_unparsedBytes` is kept; neither postedText nor lookupResults.
 *       Lists and scalars are refused 400 for the missing `by`; a null body is refused with a status of 400 or higher,
 *       and its refusal is still logged with only the raw byte size and the response's reason.
 *   R5  MALFORMED NON-TEXT: a non-string postedText becomes the literal "not kept", retaining no nested value.
 *   R6  OTHER PROTECTED ROUTES (done-when 6): four rows put a list body and a bare JSON string body on each of the
 *       seats chat route (POST /api/seats/:seat/chat) and the room post route (POST /api/conversations). Each is
 *       refused 400, the refusal is recorded with the content-free HTTP 400 reason, and the marker is nowhere
 *       under the board directory.
 *
 * Each refusal is a CONTROL: the refusal event is recorded on disk with its reason, while its marker is nowhere under
 * the board directory.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';

const MODEL_REQUIRED = 'model is required — the model id that was called';
const BY_REQUIRED = 'by is required — the seat that made the call. Declared, not authenticated (#1193: omit it and the row is actor:null forever).';

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const postRaw = async (base, raw) => {
  const res = await fetch(`${base}/api/model-calls`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw, signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const scan = (dir, needle) => {
  const hits = [];
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else { try { if (fs.readFileSync(f).includes(needle)) hits.push(f); } catch { /* unreadable */ } }
    }
  };
  walk(dir);
  return hits;
};
const refusalsOn = (boardFile) => {
  const dir = `${boardFile.replace(/\.json$/, '')}-events`;
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort().flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    let e;
    try { e = JSON.parse(line); } catch { return []; }
    return e.op === 'refused' && e.route === 'POST /api/model-calls' ? [e] : [];
  }));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitForNewRefusal = async (boardFile, before, requestId) => {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const added = refusalsOn(boardFile).slice(before);
    const hit = requestId ? added.find((e) => e.request?.requestId === requestId) : added[0];
    if (hit) return hit;
    await sleep(50);
  }
  return null;
};

const SEAT = 'mallow-2750';
const textOf = (label) => `tessellate-${label}-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const callBody = (requestId, extra = {}) => ({
  by: SEAT, agent: SEAT, model: '', protocol: 'openai-completions', at: new Date().toISOString(), ok: true,
  requestId, ...extra,
});

test('R1 A REFUSED CHAT WAKE keeps only its reply character count; lookupResults stays protected', { timeout: 120000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture() });
  try {
    const dir = path.dirname(srv.boardFile);
    const reply = textOf('chat-reply');
    const lookup = textOf('chat-lookup');
    const requestId = `rq-2750-chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const before = refusalsOn(srv.boardFile).length;
    const r = await api(srv.baseUrl, 'POST', '/api/model-calls', callBody(requestId, {
      wake: { kind: 'chat', messageId: 'chat:m1', messageIds: ['m1'] },
      postedText: reply,
      lookupResults: [{ index: 0, hopId: 'h0', text: lookup }],
    }));
    assert.equal(r.status, 400, r.text);
    const ev = await waitForNewRefusal(srv.boardFile, before, requestId);
    assert.ok(ev, 'CONTROL: the refusal was recorded with its requestId');
    assert.equal(ev.reason, MODEL_REQUIRED, 'CONTROL: the refusal records its reason');
    assert.equal(ev.reason, r.body.error);
    assert.equal(ev.request.postedText, reply.length, 'the reply field is only its character count');
    assert.equal(ev.request.lookupResults, '1 not kept', 'the existing lookupResults protection still applies');
    assert.deepEqual(scan(dir, reply), [], 'no file under the board directory holds the reply text');
    assert.deepEqual(scan(dir, lookup), [], 'no file under the board directory holds the lookup text either');
  } finally { await srv.stop(); }
});

test('R2 A REFUSED ROOM WAKE keeps only its reply character count for every room kind', { timeout: 120000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture() });
  try {
    const dir = path.dirname(srv.boardFile);
    for (const kind of ['mention', 'assignment', 'schedule', 'channel']) {
      const reply = textOf(`room-${kind}`);
      const requestId = `rq-2750-${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const before = refusalsOn(srv.boardFile).length;
      const r = await api(srv.baseUrl, 'POST', '/api/model-calls', callBody(requestId, {
        wake: { kind, messageId: 'm-room', messageIds: ['m-room'] },
        postedText: reply,
      }));
      assert.equal(r.status, 400, `${kind}: ${r.text}`);
      const ev = await waitForNewRefusal(srv.boardFile, before, requestId);
      assert.ok(ev, `CONTROL: the ${kind} refusal was recorded with its requestId`);
      assert.equal(ev.reason, MODEL_REQUIRED, `CONTROL: the ${kind} refusal records its reason`);
      assert.equal(ev.request.postedText, reply.length, `${kind}: only its character count is kept`);
      assert.deepEqual(scan(dir, reply), [], `${kind}: no file under the board directory holds the reply`);
    }
  } finally { await srv.stop(); }
});

test('R3 A REFUSED CALL WITH A MISSING TYPE keeps only its reply character count', { timeout: 120000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture() });
  try {
    const dir = path.dirname(srv.boardFile);
    for (const [label, wake] of [['wake missing', undefined], ['kind missing', {}], ['kind malformed', { kind: 7 }]]) {
      const reply = textOf(label.replace(/\s+/g, '-'));
      const requestId = `rq-2750-${label.replace(/\s+/g, '-')}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const before = refusalsOn(srv.boardFile).length;
      const r = await api(srv.baseUrl, 'POST', '/api/model-calls', callBody(requestId, {
        ...(wake === undefined ? {} : { wake }),
        postedText: reply,
      }));
      assert.equal(r.status, 400, `${label}: ${r.text}`);
      const ev = await waitForNewRefusal(srv.boardFile, before, requestId);
      assert.ok(ev, `CONTROL: ${label} refusal was recorded with its requestId`);
      assert.equal(ev.reason, MODEL_REQUIRED, `CONTROL: ${label} refusal records its reason`);
      assert.equal(ev.request.postedText, reply.length, `${label}: replaced by its character count`);
      assert.deepEqual(scan(dir, reply), [], `${label}: no file under the board directory holds the reply`);
    }
  } finally { await srv.stop(); }
});

test('R4 A REFUSED LIST BODY keeps only _unparsedBytes, protecting postedText and lookupResults', { timeout: 120000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture() });
  try {
    const dir = path.dirname(srv.boardFile);
    const reply = textOf('list-reply');
    const lookup = textOf('list-lookup');
    const requestId = `rq-2750-list-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const raw = JSON.stringify([callBody(requestId, {
      wake: { kind: 'chat' },
      postedText: reply,
      lookupResults: [{ index: 0, hopId: 'h0', text: lookup }],
    })]);
    const before = refusalsOn(srv.boardFile).length;
    const r = await postRaw(srv.baseUrl, raw);
    assert.equal(r.status, 400, r.text);
    const ev = await waitForNewRefusal(srv.boardFile, before);
    assert.ok(ev, 'CONTROL: the list-body refusal was recorded');
    assert.equal(ev.reason, BY_REQUIRED, 'CONTROL: the refusal records its reason');
    assert.equal(ev.reason, r.body.error);
    assert.deepEqual(ev.request, { _unparsedBytes: Buffer.byteLength(raw) }, 'only the raw byte size is kept');
    assert.deepEqual(scan(dir, reply), [], 'no file under the board directory holds the postedText marker');
    assert.deepEqual(scan(dir, lookup), [], 'no file under the board directory holds the lookup marker');
    {
      const beforeOther = refusalsOn(srv.boardFile).length;
      const res = await postRaw(srv.baseUrl, 'null');
      assert.ok(res.status >= 400, `null: ${res.text}`);
      const evOther = await waitForNewRefusal(srv.boardFile, beforeOther);
      assert.ok(evOther, 'CONTROL: the null refusal was recorded');
      assert.equal(evOther.reason, res.body?.error, 'null: the recorded reason is the response\'s');
      assert.deepEqual(evOther.request, { _unparsedBytes: Buffer.byteLength('null') }, 'null: only the raw byte size is kept');
    }
    for (const [rawOther, status, reason] of [
      ['42', 400, BY_REQUIRED],
      ['"text"', 400, BY_REQUIRED],
    ]) {
      const beforeOther = refusalsOn(srv.boardFile).length;
      const res = await postRaw(srv.baseUrl, rawOther);
      assert.equal(res.status, status, `${rawOther}: ${res.text}`);
      assert.equal(res.body?.error, reason, `${rawOther}: the response carries the refusal reason`);
      const evOther = await waitForNewRefusal(srv.boardFile, beforeOther);
      assert.ok(evOther, `CONTROL: the ${rawOther} refusal was recorded`);
      assert.equal(evOther.reason, reason, `CONTROL: the ${rawOther} refusal records its reason`);
      assert.equal(evOther.reason, res.body?.error, `${rawOther}: the recorded reason is the response's`);
      assert.deepEqual(evOther.request, { _unparsedBytes: Buffer.byteLength(rawOther) }, `${rawOther}: only the raw byte size is kept`);
    }
  } finally { await srv.stop(); }
});

test('R5 A REFUSED MALFORMED NON-TEXT postedText becomes the literal "not kept"', { timeout: 120000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture() });
  try {
    const dir = path.dirname(srv.boardFile);
    const cases = [
      ['object', { nested: textOf('nontext-object') }, true],
      ['array', [textOf('nontext-array')], true],
      ['number', 2750001, false],
      ['null', null, false],
    ];
    for (const [label, value, hasMarker] of cases) {
      const requestId = `rq-2750-nontext-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const before = refusalsOn(srv.boardFile).length;
      const r = await api(srv.baseUrl, 'POST', '/api/model-calls', callBody(requestId, {
        wake: { kind: 'chat' }, postedText: value,
      }));
      assert.equal(r.status, 400, `${label}: ${r.text}`);
      const ev = await waitForNewRefusal(srv.boardFile, before, requestId);
      assert.ok(ev, `CONTROL: malformed postedText ${label} refusal was recorded with its requestId`);
      assert.equal(ev.reason, MODEL_REQUIRED, `CONTROL: malformed postedText ${label} refusal records its reason`);
      assert.equal(ev.request.postedText, 'not kept', `${label}: replaced with the literal "not kept"`);
      if (hasMarker) {
        const needle = Array.isArray(value) ? value[0] : value.nested;
        assert.deepEqual(scan(dir, needle), [], `${label}: nested value absent from disk`);
      }
    }
  } finally { await srv.stop(); }
});

const allRefusalsOn = (boardFile) => {
  const dir = `${boardFile.replace(/\.json$/, '')}-events`;
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort().flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    let e;
    try { e = JSON.parse(line); } catch { return []; }
    return e.op === 'refused' ? [e] : [];
  }));
};
const waitForRecordedRefusal = async (boardFile, before) => {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const hit = allRefusalsOn(boardFile).slice(before)[0];
    if (hit) return hit;
    await sleep(50);
  }
  return null;
};
const postRouteRaw = async (baseUrl, route, raw) => {
  const res = await fetch(`${baseUrl}${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw, signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const assertProtectedRouteRefusal = async (label, route, routeRe, rawBody, marker) => {
  const srv = await startRestServer({ board: makeBoardFixture() });
  try {
    const dir = path.dirname(srv.boardFile);
    const before = allRefusalsOn(srv.boardFile).length;
    const r = await postRouteRaw(srv.baseUrl, route, rawBody);
    assert.equal(r.status, 400, `${label}: ${r.text}`);
    const ev = await waitForRecordedRefusal(srv.boardFile, before);
    assert.ok(ev, `CONTROL: the ${label} refusal was recorded`);
    assert.equal(ev.status, 400, `CONTROL: the ${label} refusal records its status`);
    assert.match(ev.route, routeRe, `CONTROL: the ${label} refusal records its route`);
    assert.equal(ev.reason, 'HTTP 400', `CONTROL: the ${label} refusal records its content-free reason`);
    assert.deepEqual(scan(dir, marker), [], `${label}: no file under the board directory holds the marker`);
  } finally { await srv.stop(); }
};

test('R6a A LIST BODY on the seats chat route is refused and its marker is nowhere under the board directory', { timeout: 120000 }, async () => {
  const marker = textOf('r6-chat-list');
  await assertProtectedRouteRefusal('seats chat list', '/api/seats/pip/chat', /^POST \/api\/seats\/[^/]+\/chat$/,
    JSON.stringify([{ by: 'ada', author: 'ada', body: marker }]), marker);
});

test('R6b A BARE STRING BODY on the seats chat route is refused and its marker is nowhere under the board directory', { timeout: 120000 }, async () => {
  const marker = textOf('r6-chat-string');
  await assertProtectedRouteRefusal('seats chat bare string', '/api/seats/pip/chat', /^POST \/api\/seats\/[^/]+\/chat$/,
    JSON.stringify(marker), marker);
});

test('R6c A LIST BODY on the room post route is refused and its marker is nowhere under the board directory', { timeout: 120000 }, async () => {
  const marker = textOf('r6-room-list');
  await assertProtectedRouteRefusal('room post list', '/api/conversations', /^POST \/api\/conversations$/,
    JSON.stringify([{ author: 'ada', body: marker }]), marker);
});

test('R6d A BARE STRING BODY on the room post route is refused and its marker is nowhere under the board directory', { timeout: 120000 }, async () => {
  const marker = textOf('r6-room-string');
  await assertProtectedRouteRefusal('room post bare string', '/api/conversations', /^POST \/api\/conversations$/,
    JSON.stringify(marker), marker);
});
