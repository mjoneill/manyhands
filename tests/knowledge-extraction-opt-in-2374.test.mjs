/**
 * #2374 slice 1 — the extractor reads a link only when someone ASKS it to, and never reads our own pages.
 *
 * Before this, every https link a configured sharer posted became a paid extraction. On 2026-12-22 the owner shared a link
 * with the words "not for extraction" beside it, and it was extracted two minutes later. The ask is now explicit:
 *
 *   O1  askedToExtract: only a post that STARTS with `/extract` asks (any case, then whitespace; `/extract re-run <url>`
 *       for a re-run). A bare link, "not for extraction" beside one, `/extract` mid-sentence, `/extractor`, and the
 *       four sentences review 4ed6d05c found the old phrases firing on, do not.
 *   O2  ownPage: our own pages are never sources, even when asked: claude.ai/artifact links (the two 12-15 misfires), the
 *       board's own host, localhost and loopback. An outside page is not one.
 *   O3  a tick over: the owner's real 12-22 post (bare link, "not for extraction"), then `/extract <url>`, then
 *       `/extract <artifact link>` → exactly ONE job, for the asked url. The unasked link is not fetched and no report is
 *       sent for it; the artifact is not fetched and no report is sent for it either. Both are in `skipped`, saying why.
 *   O4  📚: a fresh intake seeds its reaction cursor at NOW (no old reaction is paid for). Then a 📚 by the owner on a
 *       seat's bare-link post asks for that post: one job. A 👍 by the owner, and a 📚 by someone not a sharer, ask for
 *       nothing. The same reactions read again cost nothing (the job is known). The cursor is kept in the state file.
 *   O5  a board that cannot answer for reactions: the summary says so (`books.error`), the cursor stays, nothing runs.
 *   O6  a reaction answer the board cut short (`truncated`) is said in the summary: a 📚 in a long window can be lost.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer } from './helpers/harness.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { createExtractor } from '../core/knowledge-extraction.mjs';
import { createIntake, askedToExtract, ownPage, BOOKS } from '../core/knowledge-extraction-intake.mjs';
import { readable } from './helpers/readable-article.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;
const ARTICLE = readable(['What is a harness?', 'A harness is the layer between a model and the world.', 'Tools are how it acts.']);
const MOTION = 'https://claude.com/changelog/claude-motion-is-now-generally-available';
const ASKED = 'https://example.test/articles/asked';
const ART1 = 'https://claude.ai/artifact/EDJehoqtYwqXCU6teVFHEV';
const ART2 = 'https://claude.ai/artifact/PeKwzUxuuvWt1weaViwHnc';
/** The owner's real post, 2026-12-22T03:30:39Z (66c47365), byte for byte apart from the link it carried. */
const REAL_UNASKED = `btw, since you asked and didn't know what this was. (not for extraction/teaching me...but for teaching YOU. :P ) ${MOTION}`;

test('#2374 O1 — a post asks only when it STARTS with /extract; no phrase in the prose asks, not even the old ones', () => {
  assert.equal(askedToExtract(`/extract ${ASKED}`), true);
  assert.equal(askedToExtract(`  /Extract\n${ASKED} --graph`), true, 'leading whitespace and any case');
  assert.equal(askedToExtract(`/extract`), true, 'the command alone still asks; the link check is the intake\'s');
  assert.equal(askedToExtract(`/extract re-run ${ASKED}`), true, 'a re-run is a command too');
  assert.equal(askedToExtract(ASKED), false, 'a bare link');
  assert.equal(askedToExtract(REAL_UNASKED), false, 'the 12-22 post: "not for extraction" beside a link is not an ask');
  assert.equal(askedToExtract(`I'd say /extract ${ASKED} later`), false, 'the command mid-sentence is talk, not a command');
  assert.equal(askedToExtract(`/extractor ${ASKED}`), false, 'another word that starts the same');
  // review 4ed6d05c: the old phrases fired on the very sentences that dread them. Each must stay quiet.
  assert.equal(askedToExtract(`can you check if we've run this through the process? ${ASKED} (I don't want to drop it in there for fear of starting the process)`), false, 'the owner\'s own words, 12-20');
  assert.equal(askedToExtract(`please don't run this through our process ${ASKED}`), false);
  assert.equal(askedToExtract(`no need to re-run this one ${ASKED}`), false, 'the word re-run alone does nothing');
  assert.equal(askedToExtract(`the CI re-run went green https://github.com/example/repo/actions/runs/1`), false);
  assert.equal(askedToExtract(''), false); assert.equal(askedToExtract(null), false);
});

test('#2374 O2 — our own pages are never sources: claude.ai artifacts, the board itself, localhost and loopback', () => {
  const board = 'http://127.0.0.1:4999';
  for (const u of [ART1, ART2, 'https://claude.ai/artifact/x?v=2', 'https://localhost/x', 'https://127.0.0.1:4999/reading.html', 'https://[::1]/x']) assert.equal(ownPage(u, { boardUrl: board }), true, u);
  assert.equal(ownPage('https://board.example.test/reading.html?run=x', { boardUrl: 'https://board.example.test' }), true, 'the board\'s own host');
  for (const u of [ASKED, MOTION, 'https://claude.ai/new', 'https://notclaude.ai/artifact/x', 'https://example.test/artifact/x']) assert.equal(ownPage(u, { boardUrl: board }), false, u);
  assert.equal(ownPage('not a url', { boardUrl: board }), false, 'an unparseable link is the fetcher\'s to refuse, not this rule\'s');
});

let exec, client, SRV, DIR, STORE;
before(async () => {
  if (SKIP) return;
  DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-optin-2374-'));
  STORE = tmpStore('kx-optin-');
  exec = await startExecutor({ store: STORE, datasetId: 'kx-optin', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-optin', timeoutMs: 30000 });
  SRV = await startRestServer({});
});
after(async () => { await SRV?.stop(); await killExecutor(exec); if (DIR) fs.rmSync(DIR, { recursive: true, force: true }); if (STORE) fs.rmSync(STORE, { recursive: true, force: true }); });

const post = async (author, body) => (await fetch(`${SRV.baseUrl}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author, body }) })).json();
async function cursorNow() { return (await (await fetch(`${SRV.baseUrl}/api/conversations?afterSeq=start&limit=500`)).json()).nextAfterSeq; }
function fakeModel() {
  return { bodies: [], async send(body) { this.bodies.push(body); return { status: 200, json: { items: [{ block: 1, type: 'definition', span: 'A harness is the layer between a model and the world.', subject: 'harness', predicate: 'scrum:relatedTo', object: 'model' }] } }; } };
}
function fakeRuns() {
  return { async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv1'; },
    async createRun() { return `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; },
    async generated() { return { recorded: false }; } };
}

test('#2374 O3 — one tick: the unasked link and the asked artifact are not fetched and not reported; the asked link is one job', { skip: SKIP }, async () => {
  const cursor = await cursorNow();
  await post('owner', REAL_UNASKED);
  await post('owner', `/extract ${ASKED}`);
  await post('owner', `/extract ${ART1}`);
  const stateFile = path.join(DIR, 'state-o3.json');
  fs.writeFileSync(stateFile, JSON.stringify({ cursor }));
  const fetched = []; const reports = []; const model = fakeModel();
  const extractor = createExtractor({ graphClient: client, runs: fakeRuns(), model, registry: new Set(['scrum:relatedTo']), actor: 'extractor' });
  const intake = createIntake({ boardUrl: SRV.baseUrl, stateFile, sourcesDir: path.join(DIR, 'sources'), extractor, modelKey: 'fake-a', prompt: 'p', sharers: new Set(['owner']), log: () => {},
    fetchSource: async (u) => { fetched.push(u); return { text: ARTICLE, encodingFormat: 'text/plain' }; },
    report: async (e) => { reports.push(e); return { ok: true }; } });
  const t = await intake.tick();
  assert.deepEqual(t.started.map((j) => j.url), [ASKED], `one job, for the asked link (${JSON.stringify(t)})`);
  assert.deepEqual(fetched, [ASKED], 'only the asked link was fetched');
  assert.equal(model.bodies.length, 1, 'one model call');
  assert.deepEqual([...new Set(reports.map((r) => r.url))], [ASKED], 'reports name only the asked link: the room hears nothing about the other two');
  const why = (u) => t.skipped.find((s) => s.url === u)?.reason ?? '';
  assert.match(why(MOTION), /not asked/, 'the unasked link is skipped, and says why');
  assert.match(why(ART1), /our own page/, 'the artifact is skipped, and says why');
});

test('#2374 O2b — the test-only loopback flag leaves loopback and the board host to it; an artifact is refused even then', () => {
  const board = 'http://127.0.0.1:4999';
  assert.equal(ownPage('http://127.0.0.1:5555/article', { boardUrl: board, allowLoopback: true }), false, 'a loopback test site, under the flag that exists for it');
  assert.equal(ownPage(ART1, { boardUrl: board, allowLoopback: true }), true, 'an artifact is ours whatever the flag');
});

/** A fetch over the real board that answers /api/reactions/recent itself: the reactions this row says were given. */
function withReactions(list, { status = 200 } = {}) {
  const asked = [];
  const f = async (url, init) => {
    const u = String(url);
    if (u.includes('/api/reactions/recent')) { asked.push(u); return new Response(JSON.stringify(status === 200 ? { enabled: true, reactions: list.value, ...(list.truncated ? { truncated: true, postsDropped: list.truncated } : {}) } : { error: 'down', code: 'GRAPH_UNAVAILABLE' }), { status, headers: { 'content-type': 'application/json' } }); }
    return fetch(url, init);
  };
  return { f, asked };
}
function intakeOver(fetchImpl, stateFile, model, fetched) {
  const extractor = createExtractor({ graphClient: client, runs: fakeRuns(), model, registry: new Set(['scrum:relatedTo']), actor: 'extractor' });
  return createIntake({ boardUrl: SRV.baseUrl, stateFile, sourcesDir: path.join(DIR, 'sources'), extractor, modelKey: 'fake-a', prompt: 'p', sharers: new Set(['owner']), log: () => {}, fetchImpl,
    fetchSource: async (u) => { fetched.push(u); return { text: ARTICLE, encodingFormat: 'text/plain' }; } });
}

test('#2374 O4 — a 📚 by the owner asks for the post it is on; a 👍, or a 📚 by a non-sharer, asks for nothing; a re-read is free', { skip: SKIP }, async () => {
  const U4 = 'https://example.test/articles/books', U5 = 'https://example.test/articles/thumbs', U6 = 'https://example.test/articles/stranger';
  const stateFile = path.join(DIR, 'state-o4.json');
  fs.writeFileSync(stateFile, JSON.stringify({ cursor: await cursorNow() }));
  const list = { value: [] }; const { f, asked } = withReactions(list); const model = fakeModel(); const fetched = [];
  const intake = intakeOver(f, stateFile, model, fetched);
  const t0 = await intake.tick();
  assert.ok(t0.books?.seeded, `the first tick seeds the reaction cursor and reads none (${JSON.stringify(t0.books)})`);
  assert.equal(asked.length, 0, 'a seeding tick asks the board for no reactions');
  const seeded = JSON.parse(fs.readFileSync(stateFile, 'utf8')).booksSince;
  assert.equal(seeded, t0.books.seeded, 'the reaction cursor is in the state file');
  const p4 = await post('seat-x', `found this: ${U4}`), p5 = await post('seat-x', `and ${U5}`), p6 = await post('seat-x', `also ${U6}`);
  const later = new Date(Date.parse(seeded) + 60_000).toISOString();
  list.value = [{ post: p4.id, emoji: BOOKS, by: 'owner', at: later }, { post: p5.id, emoji: '👍', by: 'owner', at: later }, { post: p6.id, emoji: BOOKS, by: 'stranger', at: later }];
  const t1 = await intake.tick();
  assert.deepEqual(t1.started.map((j) => j.url), [U4], `one job, for the post the owner marked 📚 (${JSON.stringify(t1)})`);
  assert.deepEqual(fetched, [U4]); assert.equal(model.bodies.length, 1);
  assert.equal(t1.books.asked, 1);
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).booksSince, later, 'the cursor moved to the newest reaction read');
  const t2 = await intake.tick();
  assert.deepEqual(t2.started, [], 'the same reactions again start nothing');
  assert.equal(t2.books.again, 3, `the board answers at-or-after since, so all three come back; each is recognised as already handled (${JSON.stringify(t2.books)})`);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).booksSeen.length, 3, 'the handled keys at the cursor are kept');
  assert.equal(model.bodies.length, 1, 'no second model call');
});

test('#2374 O5 — a board that cannot answer for reactions: said in the summary, the cursor stays, nothing runs', { skip: SKIP }, async () => {
  const stateFile = path.join(DIR, 'state-o5.json');
  const since = '2026-12-22T03:00:00.000Z';
  fs.writeFileSync(stateFile, JSON.stringify({ cursor: await cursorNow(), booksSince: since }));
  const { f } = withReactions({ value: [] }, { status: 503 }); const fetched = [];
  const t = await intakeOver(f, stateFile, fakeModel(), fetched).tick();
  assert.match(String(t.books?.error), /503/, JSON.stringify(t.books));
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).booksSince, since, 'the window will be read again');
  assert.deepEqual(fetched, []);
});

test('#2374 O6 — a reaction answer the board cut short is said in the summary, never silent', { skip: SKIP }, async () => {
  const stateFile = path.join(DIR, 'state-o6.json');
  fs.writeFileSync(stateFile, JSON.stringify({ cursor: await cursorNow(), booksSince: '2026-12-22T03:00:00.000Z' }));
  const { f } = withReactions({ value: [], truncated: 7 });
  const t = await intakeOver(f, stateFile, fakeModel(), []).tick();
  assert.equal(t.books?.truncated, true, JSON.stringify(t.books));
  assert.equal(t.books?.postsDropped, 7);
});

test('#2374 O7 — every "how to get it read" line names a post the intake really treats as an ask (and a re-run as a re-run)', async () => {
  const { RERUN_HOW, EXTRACT_HOW } = await import('../core/extract-command.mjs');
  const { hollowReason } = await import('../core/knowledge-blocks.mjs');
  const typed = (line) => { const m = /`([^`]+)`/.exec(line); assert.ok(m, `the line names what to type in backticks: ${line}`); return m[1].replace('<the link>', ASKED); };
  for (const line of [RERUN_HOW, EXTRACT_HOW, hollowReason('short')]) assert.equal(askedToExtract(typed(line)), true, `what it says to type asks: ${typed(line)}`);
  assert.match(typed(RERUN_HOW), /\bre-run\b/, 'and the re-run advice still says re-run, so the intake treats it as one');
  assert.ok(hollowReason('short').includes(RERUN_HOW), 'the too-short message carries the shared line, not its own copy');
});

for (const inclusive of [true, false]) {
  test(`AUDIT — a 📚 on a link that cannot be fetched is tried and reported once (${inclusive ? 'the real board: at or after since' : 'CONTROL: strictly after since'})`, { skip: SKIP }, async () => {
    const U = `https://example.test/articles/dead-${inclusive}`; const stateFile = path.join(DIR, `state-audit-${inclusive}.json`);
    fs.writeFileSync(stateFile, JSON.stringify({ cursor: await cursorNow(), booksSince: '2026-12-22T03:00:00.000Z' }));
    const p = await post('seat-x', `found: ${U}`); const at = '2026-12-22T03:01:00.000Z';
    const f = async (url, init) => { const u = String(url); if (!u.includes('/api/reactions/recent')) return fetch(url, init);
      const since = new URL(u).searchParams.get('since'); const hit = inclusive ? at >= since : at > since;
      return new Response(JSON.stringify({ enabled: true, reactions: hit ? [{ post: p.id, emoji: BOOKS, by: 'owner', at }] : [] }), { status: 200, headers: { 'content-type': 'application/json' } }); };
    const fetched = [], reports = [];
    const extractor = createExtractor({ graphClient: client, runs: fakeRuns(), model: fakeModel(), registry: new Set(['scrum:relatedTo']), actor: 'extractor' });
    const intake = createIntake({ boardUrl: SRV.baseUrl, stateFile, sourcesDir: path.join(DIR, 'sources'), extractor, modelKey: 'fake-a', prompt: 'p', sharers: new Set(['owner']), log: () => {}, fetchImpl: f,
      fetchSource: async (u) => { fetched.push(u); throw new Error('fetch: 404'); }, report: async (e) => { reports.push(e); return { ok: true }; } });
    for (let i = 0; i < 4; i += 1) await intake.tick();
    assert.deepEqual([fetched.length, reports.length], [1, 1], `4 ticks: fetched ${fetched.length} times, told the room ${reports.length} times`);
  });
}

test('#2374 O8 — a second 📚 made in the same millisecond as one already handled is still acted on, once', { skip: SKIP }, async () => {
  const U1 = 'https://example.test/articles/same-ms-1', U2 = 'https://example.test/articles/same-ms-2';
  const stateFile = path.join(DIR, 'state-o8.json');
  fs.writeFileSync(stateFile, JSON.stringify({ cursor: await cursorNow(), booksSince: '2026-12-22T03:00:00.000Z' }));
  const p1 = await post('seat-x', `one: ${U1}`), p2 = await post('seat-x', `two: ${U2}`); const at = '2026-12-22T03:02:00.000Z';
  const list = { value: [{ post: p1.id, emoji: BOOKS, by: 'owner', at }] }; const { f } = withReactions(list); const fetched = [];
  const intake = intakeOver(f, stateFile, fakeModel(), fetched);
  await intake.tick();
  list.value = [{ post: p1.id, emoji: BOOKS, by: 'owner', at }, { post: p2.id, emoji: BOOKS, by: 'owner', at }];   // the board answers at-or-after
  await intake.tick(); await intake.tick();
  assert.deepEqual(fetched, [U1, U2], 'each fetched once, the late one in the same millisecond included');
});

test('#2374 O9 — a network error reading a reacted post fails that post only: the tick saves its cursor and the next tick does not repeat it', { skip: SKIP }, async () => {
  const stateFile = path.join(DIR, 'state-o9.json');
  fs.writeFileSync(stateFile, JSON.stringify({ cursor: await cursorNow(), booksSince: '2026-12-22T03:00:00.000Z' }));
  const at = '2026-12-22T03:03:00.000Z';
  const list = { value: [{ post: 'post-that-errors', emoji: BOOKS, by: 'owner', at }] }; const { f: inner } = withReactions(list);
  let gets = 0;
  const f = async (url, init) => { if (String(url).includes('/api/conversations/post-that-errors')) { gets += 1; throw new Error('socket hang up'); } return inner(url, init); };
  const intake = intakeOver(f, stateFile, fakeModel(), []);
  const t1 = await intake.tick();
  assert.ok(t1.failed.some((x) => /post-that-errors: socket hang up/.test(x.reason)), JSON.stringify(t1.failed));
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).booksSince, at, 'the cursor moved: the tick finished and saved');
  await intake.tick();
  assert.equal(gets, 1, 'not tried again on the next tick');
});
