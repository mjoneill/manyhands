/**
 * #2729 slice 2 — THE COUNTS ON THE BOARD: the same numbers at GET /api/seats/:seat/counts and inside GET
 * /api/seats/attention, over the fixed 24-hour window, and NO words of the records in either.
 *
 *   A1  BOTH PLACES AGREE: a guest's counts endpoint and the counts block the attention report carries are the same
 *       numbers, from the same read.
 *   A2  NO WORDS IN THE SEAT REPORT: a note's line, a lookup argument, a refusal reason and a reply never appear in
 *       the seat's counts block — only numbers, ids and times.
 *   R1  THE LIVE ROUTE: one record saved through POST /api/model-calls raises the seat's count by one and leaves the
 *       uncounted where they were; a RESIDENT seat is in the report (the seats with call records, not a residency filter).
 *   R2  ONE RECORD, ONE COUNT: the same record sent twice (same requestId) raises the count only once.
 *   R3  A CLEAN RECORD: three real zeros on the row, and it still counts as a clean wake.
 *   A3  A READ THAT FAILS says "couldn't be read", never zero, and the report still answers.
 *   P1  THE PAGE: the guest page shows the counts, and a non-zero kind's link scrolls to the turn it names, not itself.
 *
 * Synthetic seats only: ada is a human stand-in, quill/tess are made up. Executor-backed, like the #2154 rows: without
 * a python with pyoxigraph these SKIP (a skip is not a pass).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, makeBoardFixture, withBrowserServer } from './helpers/harness.mjs';
import { HAVE_PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const T = { skip: SKIP, timeout: 240000 };
const DSID = 'guest-counts-2729';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-2729-'));
const DATA = path.join(TMP, 'data'); fs.mkdirSync(DATA);
const ROSTER = path.join(TMP, 'roster.json');
fs.writeFileSync(ROSTER, JSON.stringify({ seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' },
  quill: { name: 'Quill', glyph: 'q', color: '#c4a07c' },
  // a RESIDENT seat: on the live board every agent row reads `resident`, so the counts must be picked by the seat's
  // call records, never by its residency (which would leave the very seats the block is for out of the report).
  tess: { name: 'Tess', glyph: 's', color: '#c4a07c' },
  board: { name: 'Board', glyph: 'b', color: '#8899aa', kind: 'system' },
} }));

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: body !== undefined ? { 'Content-Type': 'application/json' } : {}, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(60000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
const at = (m) => new Date(Date.now() - m * 60000).toISOString();

let exec, rest, store;
before(async () => {
  if (SKIP) return;
  store = tmpStore('gc-2729-store-');
  exec = await startExecutor({ store, datasetId: DSID, create: true });
  rest = await startRestServer({ board: makeBoardFixture(), env: {
    SCRUM_ROSTER_FILE: ROSTER, SCRUM_AUTH: '', SCRUM_DATA_DIR: DATA,
    SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl,
    SCRUM_GRAPH_UNIT_CONVERSATIONS: '1', SCRUM_GRAPH_UNIT_DELIVERIES: '1', SCRUM_GRAPH_UNIT_LOGBORN: '1',
    SCRUM_ATTENTION_MIN_MS: '0',
  } });
  assert.equal((await api(rest.baseUrl, 'POST', '/api/agents', { by: 'ada', seatKey: 'quill', prompt: 'You are quill.', name: 'Quill', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest' })).status, 201);
});
after(async () => {
  if (rest) await rest.stop();
  if (exec) await killExecutor(exec);
  for (const d of [TMP, store]) if (d) fs.rmSync(d, { recursive: true, force: true });
});

const post = (base, n, extra) => api(base, 'POST', '/api/model-calls', { by: 'quill', agent: 'quill', model: 'm', ok: true, at: at(n), requestId: `rq-2729-${n}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, ...extra });

test('#2729 A1 the counts endpoint and the attention report agree', T, async () => {
  assert.equal((await post(rest.baseUrl, 30, { memoryRefused: [{ line: 'THE-UNKEPT-NOTE', reason: 'THE-NOTE-REASON' }], memoryWritten: [] })).status, 201);
  assert.equal((await post(rest.baseUrl, 20, { toolHops: [{ name: 'card_get', ok: false, error: 'THE-LOOKUP-ERROR', arguments: { q: 'THE-ARGUMENT' } }] })).status, 201);
  assert.equal((await post(rest.baseUrl, 10, { ok: false, error: 'THE-FAILURE', postedText: 'THE-REPLY-TEXT' })).status, 201);
  const c = await api(rest.baseUrl, 'GET', '/api/seats/quill/counts');
  assert.equal(c.status, 200, c.text);
  assert.deepEqual([c.body.counts.wakes.notesNotKept, c.body.counts.wakes.failedLookups, c.body.counts.wakes.failedWake], [1, 1, 1]);
  const a = await api(rest.baseUrl, 'GET', '/api/seats/attention');
  assert.equal(a.status, 200, a.text);
  assert.deepEqual(a.body.seats.quill.counts, c.body.counts, 'the same numbers, from the same read');
});

test('#2729 A2 no note words, arguments, reasons or reply text in the seat report', T, async () => {
  const a = await api(rest.baseUrl, 'GET', '/api/seats/attention');
  const block = JSON.stringify(a.body.seats.quill.counts);
  for (const word of ['THE-UNKEPT-NOTE', 'THE-NOTE-REASON', 'THE-LOOKUP-ERROR', 'THE-ARGUMENT', 'THE-REPLY-TEXT', 'THE-FAILURE']) {
    assert.ok(!block.includes(word), `${word} must not reach the report`);
  }
});

test('#2729 R1 the live route: one saved record raises the count by one, and the uncounted stay the same', T, async () => {
  // A RESIDENT seat, saved THROUGH the live route (POST /api/model-calls -> graphCreateModelCall -> modelcall.create).
  // The counts are for the seats with call records in the window, not a residency filter, so this seat must be found.
  assert.equal((await api(rest.baseUrl, 'POST', '/api/agents', { by: 'ada', seatKey: 'tess', prompt: 'You are tess.', name: 'Tess', model: { model: 'm', protocol: 'openai-completions' }, residency: 'resident' })).status, 201);
  const before = await api(rest.baseUrl, 'GET', '/api/seats/tess/counts');
  assert.equal(before.status, 200, before.text);
  assert.deepEqual([before.body.counts.wakes.counted, before.body.counts.wakes.uncounted], [0, 0], 'a seat with no records yet');
  assert.equal((await api(rest.baseUrl, 'POST', '/api/model-calls', { by: 'tess', agent: 'tess', model: 'm', ok: true, at: at(5), requestId: `rq-2729-tess-${Date.now()}`, memoryRefused: [{ line: 'A-NOTE', reason: 'A-REASON' }] })).status, 201);
  const after = await api(rest.baseUrl, 'GET', '/api/seats/tess/counts');
  assert.equal(after.body.counts.wakes.counted, 1, 'the saved record raised the count by one');
  assert.equal(after.body.counts.wakes.uncounted, 0, 'and it was COUNTED, not left as an older record');
  assert.equal(after.body.counts.wakes.notesNotKept, 1, 'the number it was saved with is the number read back');
  // and the attention report carries this seat's counts too, picked by its call records, not its residency
  const a = await api(rest.baseUrl, 'GET', '/api/seats/attention');
  assert.equal(a.status, 200, a.text);
  assert.ok(a.body.seats.tess, 'the resident seat is in the report');
  assert.equal(a.body.seats.tess.counts.wakes.counted, 1, 'the report includes the counts for a seat with call records');
  assert.equal(a.body.seats.tess.counts.wakes.uncounted, 0);
});

test('#2729 R2 the same record sent twice raises the count only once', T, async () => {
  const rid = `rq-2729-dup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const body = { by: 'quill', agent: 'quill', model: 'm', ok: true, at: at(7), requestId: rid, memoryRefused: [{ line: 'DUP', reason: 'DUP' }] };
  const before = (await api(rest.baseUrl, 'GET', '/api/seats/quill/counts')).body.counts.wakes.counted;
  assert.equal((await api(rest.baseUrl, 'POST', '/api/model-calls', body)).status, 201, 'the first send writes the row');
  assert.equal((await api(rest.baseUrl, 'POST', '/api/model-calls', body)).status, 200, 'the same requestId is the same row');
  const after = (await api(rest.baseUrl, 'GET', '/api/seats/quill/counts')).body.counts.wakes.counted;
  assert.equal(after - before, 1, 'one record, one count — the resend wrote no second row');
});

test('#2729 R3 a clean record is saved with three zeros and counts as a clean wake', T, async () => {
  const before = (await api(rest.baseUrl, 'GET', '/api/seats/quill/counts')).body.counts.wakes;
  const made = await post(rest.baseUrl, 9, {});
  assert.equal(made.status, 201, made.text);
  assert.deepEqual([made.body.notesNotKept, made.body.failedLookups, made.body.failedWake], [0, 0, 0], 'a clean record carries three real zeros');
  const after = (await api(rest.baseUrl, 'GET', '/api/seats/quill/counts')).body.counts.wakes;
  assert.equal(after.counted - before.counted, 1, 'a clean record still counts');
  assert.equal(after.uncounted - before.uncounted, 0, 'and it is not an older, uncounted row');
});

test('#2729 A3 a read that fails says "couldn\'t be read", never zero', T, async () => {
  await killExecutor(exec);
  const c = await api(rest.baseUrl, 'GET', '/api/seats/quill/counts');
  assert.equal(c.status, 200, c.text);
  assert.equal(c.body.counts.wakes.unreadable, "couldn't be read");
  assert.equal(c.body.counts.wakes.notesNotKept, undefined, 'never a zero the board did not measure');
});

test('PAGE #2729 the guest page shows the counts, and its link scrolls to the turn it names, not itself', { skip: SKIP, timeout: 240000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const base = server.baseUrl;
    await api(base, 'POST', '/api/agents', { by: 'ada', seatKey: 'tess', prompt: 'You are tess.', name: 'Tess', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest' });
    // ENOUGH TURNS THAT THE MATCHING TURN IS OFF SCREEN. The counts link names the NEWEST turn with a note not kept;
    // here that is the turn at m=10, the MIDDLE of twenty: nine newer turns sit below it and ten older ones above, so
    // it is out of view whether the page opens at the bottom (where it starts) or is scrolled to the counts at the
    // top. A link that finds the COUNTS element instead of the turn (a whole-page search: the counts link carries
    // data-turn too and comes first) scrolls to the top and leaves this turn off screen — the final assertion then
    // fails, which is exactly the defect this row must catch.
    for (let m = 20; m >= 1; m--) {
      const extra = m === 10 ? { memoryRefused: [{ line: 'A-NOTE', reason: 'A-REASON' }] } : {};
      assert.equal((await api(base, 'POST', '/api/model-calls', { by: 'tess', agent: 'tess', model: 'm', ok: true, at: at(m), requestId: `rq-2729-tess-${m}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, ...extra })).status, 201);
    }
    const page = await browser.newPage();
    await page.setViewport({ width: 400, height: 500 });
    await page.goto(`${base}/seat-chat.html?seat=tess`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('.sc-turn');
    await page.waitForSelector('.sc-count-link');
    const counts = await page.$eval('#counts', (n) => n.textContent).catch(() => '');
    assert.match(counts, /note not kept/, counts);
    assert.match(counts, /Counted across 20 wakes/, counts);
    const link = await page.$('.sc-count-link');
    assert.ok(link, 'a non-zero kind links to its newest turn');
    const turnId = await link.evaluate((n) => n.dataset.turn);
    assert.ok(turnId, 'the link names a turn');
    const onScreen = (id) => page.evaluate((turnId) => {
      const turn = document.querySelector(`#turns [data-turn="${CSS.escape(turnId)}"]`);
      if (!turn) return false;
      const r = turn.getBoundingClientRect();
      return r.top < window.innerHeight && r.bottom > 0;
    }, id);
    // the turn the link names is on the page but out of view: the page opens on the newest turn, and this one is the middle
    assert.equal(await onScreen(turnId), false, 'the matching turn starts off screen');
    await link.click();
    await new Promise((r) => setTimeout(r, 1200));   // let the smooth scroll settle
    assert.equal(await onScreen(turnId), true, 'the turn the link names is on screen — the link did not jump to itself');
  }, { launch: { headless: 'new' } });
});
