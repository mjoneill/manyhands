/**
 * #2374 slice 2 — /extract modes and the Planned research card.
 *
 * PURE
 *   M1  default teach; --teach same; --visual alone/with --teach = teach + visuals; --graph alone; flags before/after
 *       the link and on a re-run; unknown/conflicting flags and --open refused with one valid-forms reply.
 *   M1b em/en dash before a letter at the start of an option token means -- (graph/visual), without rewriting URLs/prose.
 *   M2  the card requestId is stable from the ORIGINAL jobIdFor(url), never a post/mode/rerun id.
 *   M3  one visual-items list and its phrase; configurable teaching audience with the neutral default.
 *   M4  config is never echoed in a construction error.
 * WIRED (hermetic: an in-memory board implementing conversations + POST /api/cards idempotency, a fake extractor and
 * fetchSource; no socket, no model, no graph executor; tests configure a fictitious learner, default tested too)
 *   C1  default teach success creates a Planned card naming the configured audience, concept-first teaching, link, run
 *       ID and mode; start + result posts only, receipt in result; exact typed command and mode persisted on the run.
 *   C1b no configured audience: neutral "the board's owner" in card, result and refused-command forms.
 *   C2  --graph extracts, creates no card, and says graph only, as asked; a later --teach reuses the run with no
 *       second fetch/extraction and creates exactly one card.
 *   C3  a later --visual request with an existing card replays it (same number, original text preserved) and the
 *       result mentions diagrams, timelines and concept maps.
 *   C4  a partial teach run then `/extract re-run <same link>` from a new post: two runs, one card.
 *   C5  a failed run creates no card.
 *   C6  unknown/conflicting flags or --open: one reply with valid forms, no fetch/run, no card.
 *   C6b a valid command with a synthetic mention and long tail: only normalised tokens appear in start/result/card/state.
 *   C6c a refused command with a synthetic mention and long tail: no echo anywhere; unknown option safely capped in one span.
 *   C7  a 📚 reaction defaults teach, records reaction provenance (never an invented command), and creates one card.
 *   C8  pending card work survives a restart (card POST never reached the server) without re-extraction.
 *   C9  a lost card-create response (server committed, reply threw) recovers by replaying the same requestId
 *       without a duplicate card or re-extraction.
 *   C10 permanent card-create 4xx (not 408/429) drops pending work, posts the result once saying not created and why,
 *       never quotes the untrusted body, and a later tick does nothing more.
 *   C11 transient 408/429/5xx retries with the same stable jobId/requestId, then recovers once with no re-fetch.
 *   C12 retries exhaust across restarts at MAX_CARD_TRIES, drop state, post the result once, then stay quiet.
 *   C13/C14 pre-slice-2 pending jobs with no stored mode finish via both resume paths without a card.
 * #2296 slice 3 — an attached file is named by its own cleaned name:
 *   S1  safeFileName keeps a normal name, falls back to the id, cleans a hostile name short, and keeps marks (NFC first).
 *   S2  the started message, the finished message and the card title all show the cleaned name.
 *   S3  a hostile name is cleaned in the room; it and its raw text reach neither the model request nor the temp path.
 *   S4  two files with one name in a post are told apart by their ids.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIntake, jobIdFor, BOOKS, MAX_CARD_TRIES, MAX_FILE_BYTES, MAX_TEXT_BYTES, safeFileName, MAX_FILE_NAME_CHARS } from '../core/knowledge-extraction-intake.mjs';
import { parseExtractCommand, VALID_FORMS, DEFAULT_TEACHING_AUDIENCE, VISUAL_ITEMS, VISUAL_ITEMS_TEXT, validForms } from '../core/extract-command.mjs';
import { cardRequestIdFor, researchCardPayload } from '../core/extraction-card.mjs';
import { createAnnouncer, finishBody } from '../core/knowledge-extraction-report.mjs';
import { extractFile } from '../core/knowledge-extraction-file.mjs';
import { readable } from './helpers/readable-article.mjs';

const ARTICLE = readable(['What is a harness?', 'A harness is the layer between a model and the world.', 'Tools are how it acts.']);
const U = 'https://example.test/articles/slice2-harness';
const AUDIENCE = 'Test Learner';
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-slice2-2374-'));
process.on('exit', () => fs.rmSync(DIR, { recursive: true, force: true }));

test('M1 parseExtractCommand: defaults, flags anywhere, re-run flags, unknown/conflict/open', () => {
  const p = (s) => parseExtractCommand(s);
  assert.equal(p('not a command'), null);
  assert.deepEqual([p(`/extract ${U}`).mode, p(`/extract ${U}`).visuals], ['teach', false]);
  assert.equal(p(`/extract --teach ${U}`).mode, 'teach');
  assert.equal(p(`/extract ${U} --teach`).mode, 'teach');
  assert.equal(p(`/extract --visual ${U}`).mode, 'visual');
  assert.equal(p(`/extract --visual ${U}`).visuals, true);
  assert.equal(p(`/extract --teach --visual ${U}`).mode, 'visual');
  assert.equal(p(`/extract ${U} --visual --teach`).mode, 'visual');
  assert.equal(p(`/extract --graph ${U}`).mode, 'graph');
  assert.equal(p(`/extract ${U} --graph`).mode, 'graph');
  assert.equal(p(`/extract re-run --visual ${U}`).mode, 'visual');
  assert.equal(p(`/extract ${U} re-run --graph`).mode, 'graph');
  assert.equal(p(`/extract --WAT ${U}`).kind, 'unknown');
  assert.equal(p(`/extract --graph --teach ${U}`).kind, 'conflict');
  assert.equal(p(`/extract --graph ${U} --visual`).kind, 'conflict');
  assert.equal(p(`/extract --open ${U}`).kind, 'open');
  assert.match(p(`/extract --open ${U}`).reason, /not available yet/i);
  assert.match(VALID_FORMS, /--teach/); assert.match(VALID_FORMS, /--visual/); assert.match(VALID_FORMS, /--graph/);
  assert.match(VALID_FORMS, /diagrams, timelines and concept maps/);
  assert.equal(p(`/extract ${U} --visual`).command, `/extract ${U} --visual`, 'the exact typed command is preserved');
});

test('M1b em/en dash before a letter at the start of an option token means double hyphen, without rewriting URLs or prose', () => {
  const p = (s) => parseExtractCommand(s);
  const dashedUrl = 'https://example.test/articles/slice2—em–dash';
  assert.deepEqual([p(`/extract —graph ${U}`).mode, p(`/extract —graph ${U}`).command], ['graph', `/extract --graph ${U}`]);
  assert.deepEqual([p(`/extract —visual ${U}`).mode, p(`/extract —visual ${U}`).visuals], ['visual', true]);
  assert.equal(p(`/extract —visual ${U}`).command, `/extract --visual ${U}`);
  assert.deepEqual([p(`/extract –graph ${U}`).mode, p(`/extract –graph ${U}`).command], ['graph', `/extract --graph ${U}`]);
  const dashed = p(`/extract —graph ${dashedUrl}`);
  assert.equal(dashed.mode, 'graph');
  assert.equal(dashed.command, `/extract --graph ${dashedUrl}`, 'em/en dashes inside the URL are preserved, not rewritten');
  const prose = p(`/extract ${U} well—known — not an option`);
  assert.equal(prose.mode, 'teach');
  assert.equal(prose.command, `/extract ${U}`, 'prose dashes are neither options nor rewritten into the command');
});

test('M2 cardRequestIdFor: stable from original jobIdFor(url), valid for POST /api/cards', () => {
  const raw = jobIdFor(U);
  const rid = cardRequestIdFor(U);
  assert.match(rid, /^[A-Za-z0-9-]{8,64}$/);
  assert.equal(rid, raw.slice(0, 64));
  assert.equal(rid, cardRequestIdFor(U));
  assert.notEqual(cardRequestIdFor(U), cardRequestIdFor(`${U}-other`));
});

test('M3 visual items are one exported list and audience config defaults to the neutral owner label', () => {
  assert.deepEqual([...VISUAL_ITEMS], ['diagrams', 'timelines', 'concept maps']);
  assert.equal(VISUAL_ITEMS_TEXT, 'diagrams, timelines and concept maps');
  assert.equal(DEFAULT_TEACHING_AUDIENCE, "the board's owner");
  const plain = researchCardPayload({ url: U, runId: 'run-1', mode: 'visual', requestId: cardRequestIdFor(U) });
  assert.ok(plain.description.includes("the board's owner"));
  assert.ok(plain.description.includes(VISUAL_ITEMS_TEXT));
  assert.ok(plain.title.includes("the board's owner"));
  assert.ok(validForms().includes("the board's owner"));
  assert.ok(VALID_FORMS.includes(VISUAL_ITEMS_TEXT));
  const fitted = researchCardPayload({ url: U, runId: 'run-1', mode: 'teach', requestId: cardRequestIdFor(U), teachingAudience: AUDIENCE });
  assert.ok(fitted.description.includes(AUDIENCE) && !fitted.description.includes("the board's owner"));
  const report = finishBody({ url: U, result: { runId: 'run-1', outcome: 'complete', published: [] }, mode: 'teach' });
  assert.ok(report.includes("concept-first teaching for the board's owner"));
  assert.ok(finishBody({ url: U, result: { runId: 'run-1', outcome: 'complete', published: [] }, mode: 'teach', teachingAudience: AUDIENCE }).includes(`concept-first teaching for ${AUDIENCE}`));
  assert.ok(finishBody({ url: U, result: { runId: 'run-1', outcome: 'complete', published: [] }, mode: 'teach', cardFailure: { reason: 'POST /api/cards → HTTP 400 (permanent refusal; not retried)' } })
    .includes('research card: not created (POST /api/cards → HTTP 400 (permanent refusal; not retried))'));
});

test('M4 a non-string teachingAudience is refused without echoing the config value', () => {
  const secret = { configLeakMarker: 'DO_NOT_ECHO_CONFIG' };
  assert.throws(() => createIntake({ boardUrl: 'http://board.invalid', stateFile: path.join(DIR, 'x.json'), sourcesDir: DIR,
    fetchSource: async () => null, extractor: {}, modelKey: 'k', prompt: 'p', sharers: new Set(['owner']), teachingAudience: secret }),
  (e) => /teachingAudience/.test(e.message) && !e.message.includes('DO_NOT_ECHO_CONFIG'));
});

const BOARDS = new Map();
let boardN = 0;
function makeFakeBoard() {
  boardN += 1;
  const baseUrl = `http://fake-board.invalid-${boardN}`;
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const conversations = []; const cards = []; let reactions = []; let reactionsEnabled = true; let feedOmitsAttachments = false; let postReadFails = false; let postOmitsAttachments = false; const files = new Map(); const fileGets = [];
  let seq = 0; let shortId = 0;
  const seqOf = (s) => { const m = /(\d+)$/.exec(decodeURIComponent(String(s ?? ''))); return m ? Number(m[1]) : 0; };
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    const method = (init.method ?? 'GET').toUpperCase();
    if (u.pathname === '/api/conversations' && method === 'POST') {
      const b = JSON.parse(init.body); const n = ++seq;
      const c = { id: `post-${n}`, author: b.author, body: b.body, postSeq: n, createdAt: new Date().toISOString(), ...(Array.isArray(b.attachments) ? { attachments: b.attachments } : {}) };
      conversations.push(c); return json(201, c);
    }
    if (u.pathname === '/api/conversations' && method === 'GET') {
      const after = seqOf(u.searchParams.get('afterSeq'));
      const list = conversations.filter((c) => c.postSeq > after).map((c) => (feedOmitsAttachments ? (({ attachments, ...rest }) => rest)(c) : c));
      return json(200, { conversations: list, nextAfterSeq: `ps1.seed.${Math.max(seq, ...conversations.map((c) => c.postSeq), 0)}` });
    }
    if (u.pathname.startsWith('/api/conversations/') && method === 'GET') {
      if (postReadFails) return json(503, { error: 'graph unavailable' });
      const id = decodeURIComponent(u.pathname.slice('/api/conversations/'.length));
      const c = conversations.find((x) => x.id === id);
      // as the live route does: a post always answers its attachments list, [] when it has none
      return c ? json(200, postOmitsAttachments ? (({ attachments, ...rest }) => rest)(c) : { ...c, attachments: c.attachments ?? [] }) : json(404, { error: 'no such post' });
    }
    if (u.pathname.startsWith('/api/attachments/') && method === 'GET') {
      const id = decodeURIComponent(u.pathname.slice('/api/attachments/'.length));
      fileGets.push(id);
      if (!files.has(id)) return json(404, { error: 'no such attachment' });
      return new Response(files.get(id), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }
    if (u.pathname === '/api/cards' && method === 'GET') return json(200, { cards: [...cards], cardsTotal: cards.length });
    if (u.pathname === '/api/cards' && method === 'POST') {
      const b = JSON.parse(init.body);
      if (typeof b.requestId === 'string') {
        const prior = cards.find((c) => c.createRequestId === b.requestId);
        if (prior) return json(200, { ...prior, replayed: true });   // #1583 replay: original card, unchanged
      }
      if (!(typeof b.requestId === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(b.requestId))) return json(400, { error: 'bad requestId' });
      const now = new Date().toISOString();
      const card = { id: `card-${crypto.randomUUID()}`, shortId: ++shortId, title: b.title, description: b.description, type: b.type, column: b.column ?? 'backlog',
        createdBy: b.createdBy ?? null, createRequestId: b.requestId, version: 1, createdAt: now, updatedAt: now };
      cards.push(card); return json(201, card);
    }
    if (u.pathname.startsWith('/api/cards/') && method === 'GET') {
      const id = decodeURIComponent(u.pathname.slice('/api/cards/'.length));
      const card = cards.find((c) => c.id === id || String(c.shortId) === id);
      return card ? json(200, card) : json(404, { error: 'no such card' });
    }
    if (u.pathname === '/api/reactions/recent') {
      const since = u.searchParams.get('since') ?? '';
      return json(200, { enabled: reactionsEnabled, reactions: reactions.filter((r) => String(r.at ?? '') >= since) });
    }
    throw new Error(`fake board: unexpected ${method} ${u.pathname}${u.search}`);
  };
  const board = { baseUrl, fetch: fetchImpl, cards, conversations,
    setReactions: (list, enabled = true) => { reactions = list; reactionsEnabled = enabled; },
    feedOmitsAttachments: (v = true) => { feedOmitsAttachments = v; },
    postReadFails: (v = true) => { postReadFails = v; },
    postOmitsAttachments: (v = true) => { postOmitsAttachments = v; },
    files, fileGets };
  BOARDS.set(baseUrl, board);
  return board;
}

const post = async (baseUrl, author, body, attachments = null) => {
  const r = await BOARDS.get(baseUrl).fetch(`${baseUrl}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author, body, ...(attachments ? { attachments } : {}) }) });
  assert.equal(r.status, 201);
  return r.json();
};
const allCards = async (baseUrl) => (await (await BOARDS.get(baseUrl).fetch(`${baseUrl}/api/cards?limit=100`)).json()).cards;
const getCard = async (baseUrl, id) => (await BOARDS.get(baseUrl).fetch(`${baseUrl}/api/cards/${id}`)).json();

function fakeExtractor(outcomeFor = () => 'complete', shared = { states: new Map(), runs: 0 }) {
  const states = shared.states;
  return {
    shared, states,
    async state({ jobId }) {
      const s = states.get(jobId);
      return s ? { jobId, runId: s.runId, outcome: s.outcome, next: Array.isArray(s.next) ? s.next : [], values: { result: s.result, source: s.source } }
        : { jobId, runId: null, outcome: null, next: [], values: {} };
    },
    async run({ source, jobId }) {
      const n = shared.runs += 1;
      const runId = `https://scrumboard.local/activity/run-slice2-${n}`;
      const outcome = outcomeFor(jobId, n);
      const result = { runId, outcome,
        published: outcome === 'failed' ? [] : [{ iri: `a${n}`, block: 1, type: 'definition', predicate: 'scrum:relatedTo', subject: 'harness', object: 'model' }],
        rejected: outcome === 'partial' ? [{ iri: `r${n}`, reason: 'bad-type' }] : [],
        counters: { spanInventions: 0, providerFailures: 0 }, repairs: null, proposals: 1 };
      states.set(jobId, { runId, outcome, result, source });
      return result;
    },
    async resume({ jobId }) { return states.get(jobId).result; },
    promptVersion: () => 'v1',
  };
}

async function setup({ outcomeFor, shared, teachingAudience = AUDIENCE } = {}) {
  const board = makeFakeBoard();
  const stateFile = path.join(DIR, `state-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(stateFile, JSON.stringify({ cursor: 'ps1.seed.0', mode: 'seq', pending: [], resyncs: [] }));
  const extractor = fakeExtractor(outcomeFor, shared);
  const fetched = [];
  const events = []; const posted = [];
  const announcer = createAnnouncer({ post: async (body) => { posted.push(body); return { ok: true, id: `p-${posted.length}` }; } });
  const report = async (e) => { events.push(e); return announcer(e); };
  let activeFetch = board.fetch;
  const fetchSource = async (u) => { fetched.push(u); return { text: ARTICLE, encodingFormat: 'text/plain' }; };
  const makeIntake = (overrides = {}) => createIntake({ boardUrl: board.baseUrl, stateFile, sourcesDir: path.join(DIR, 'sources'), fetchSource,
    extractor, modelKey: 'fake-a', prompt: 'p', sharers: new Set(['owner']), report, log: () => {},
    ...(teachingAudience === null ? {} : { teachingAudience }), fetchImpl: (u, i) => activeFetch(u, i), ...overrides });
  return { srv: { baseUrl: board.baseUrl, stop: async () => { BOARDS.delete(board.baseUrl); } }, board, stateFile, extractor, fetched, events, posted, makeIntake,
    setFetch: (f) => { activeFetch = f; },
    state: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')),
    writeState: (s) => fs.writeFileSync(stateFile, JSON.stringify(s)) };
}

function resultFor(n, outcome = 'complete') {
  return { runId: `https://scrumboard.local/activity/run-slice2-${n}`, outcome,
    published: outcome === 'failed' ? [] : [{ iri: `a${n}`, block: 1, type: 'definition', predicate: 'scrum:relatedTo', subject: 'harness', object: 'model' }],
    rejected: outcome === 'partial' ? [{ iri: `r${n}`, reason: 'bad-type' }] : [],
    counters: { spanInventions: 0, providerFailures: 0 }, repairs: null, proposals: 1 };
}

test('C1 default teach success creates one Planned research card and puts the receipt in the result (start + result only)', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, state } = ctx;
    const p = await post(srv.baseUrl, 'owner', `/extract ${U} --teach`);
    const summary = await ctx.makeIntake().tick();
    assert.equal(summary.started.length, 1);
    assert.equal(summary.started[0].mode, 'teach');
    assert.equal(summary.started[0].command, `/extract ${U} --teach`);
    assert.equal(ctx.extractor.shared.runs, 1);
    const cards = await allCards(srv.baseUrl);
    assert.equal(cards.length, 1, 'exactly one card');
    const card = cards[0];
    assert.equal(card.column, 'planned');
    assert.equal(card.createRequestId, cardRequestIdFor(U));
    assert.match(card.title, /Research/);
    for (const want of [U, summary.started[0].runId, 'teach', 'concept-first', AUDIENCE]) assert.ok(card.description.includes(want), `${want} in card description`);
    assert.ok(card.description.includes(AUDIENCE) && card.title.includes(AUDIENCE), 'uses the configured fictitious teaching audience');
    assert.match(card.description, new RegExp(`Exact typed command: /extract ${U.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} --teach`));
    // At most a start and a result post; the card receipt is in the result.
    assert.deepEqual(posted.length, 2);
    assert.match(posted[0], /^🧪 extraction started/);
    assert.match(posted[1], /^✅ extraction finished/);
    assert.ok(posted[1].includes(`research card: #${card.shortId}`), posted[1]);
    assert.ok(posted[1].includes(`concept-first teaching for ${AUDIENCE}`), posted[1]);
    // Exact typed command and mode persisted on the run.
    const rec = state().jobs[jobIdFor(U)];
    assert.equal(rec.command, `/extract ${U} --teach`);
    assert.equal(rec.mode, 'teach');
    assert.equal(rec.runId, summary.started[0].runId);
    assert.equal(rec.provenance.kind, 'post');
    assert.equal(rec.provenance.post, p.id);
    assert.equal(state().pendingCards ?? undefined, undefined, 'no pending card work remains');
  } finally { await ctx.srv.stop(); }
});

test('C1b no configured audience uses the neutral default in card, result and valid forms', async () => {
  const U2 = `${U}-neutral`;
  const ctx = await setup({ teachingAudience: null });
  try {
    const { srv, posted } = ctx;
    await post(srv.baseUrl, 'owner', `/extract ${U2}`);
    const summary = await ctx.makeIntake().tick();
    assert.equal(summary.started.length, 1);
    const [card] = await allCards(srv.baseUrl);
    assert.ok(card.title.includes("the board's owner"));
    assert.ok(card.description.includes("the board's owner"));
    assert.ok(posted[1].includes("concept-first teaching for the board's owner"), posted[1]);
    await post(srv.baseUrl, 'owner', `/extract --bogus ${U2}`);
    const t2 = await ctx.makeIntake().tick();
    assert.equal(t2.notices.length, 1);
    assert.ok(posted.at(-1).includes("the board's owner"), posted.at(-1));
  } finally { await ctx.srv.stop(); }
});

test('C2 --graph first extracts and creates no card, says graph only; later --teach reuses the run with no second fetch/extraction and creates one card', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, state } = ctx;
    await post(srv.baseUrl, 'owner', `/extract --graph ${U}`);
    const t1 = await ctx.makeIntake().tick();
    assert.equal(t1.started.length, 1);
    assert.equal(t1.started[0].mode, 'graph');
    assert.equal(ctx.fetched.length, 1); assert.equal(ctx.extractor.shared.runs, 1);
    assert.equal((await allCards(srv.baseUrl)).length, 0, 'graph-only creates no card');
    assert.match(posted[1], /graph only, as asked/);
    assert.equal(state().jobs[jobIdFor(U)].mode, 'graph');
    assert.equal(state().jobs[jobIdFor(U)].command, `/extract --graph ${U}`);
    const firstRun = t1.started[0].runId;

    await post(srv.baseUrl, 'owner', `/extract --teach ${U}`);
    const t2 = await ctx.makeIntake().tick();
    assert.deepEqual(t2.started, [], 'no new extraction started');
    assert.equal(ctx.fetched.length, 1, 'no second fetch');
    assert.equal(ctx.extractor.shared.runs, 1, 'no second extraction');
    const cards = await allCards(srv.baseUrl);
    assert.equal(cards.length, 1, 'exactly one card');
    assert.equal(cards[0].createRequestId, cardRequestIdFor(U));
    assert.ok(cards[0].description.includes(firstRun), 'card records the reused successful run ID');
    assert.ok(cards[0].description.includes(U)); assert.ok(cards[0].description.includes('teach'));
    const resultPost = posted.find((b) => b.includes('research card: #'));
    assert.ok(resultPost && resultPost.includes(`#${cards[0].shortId}`), posted.join('\n---\n'));
    assert.equal(state().pendingCards ?? undefined, undefined);
  } finally { await ctx.srv.stop(); }
});

test('C2b graph first then teach in the SAME tick still reuses the successful run with one card', async () => {
  const ctx = await setup();
  try {
    const { srv } = ctx;
    await post(srv.baseUrl, 'owner', `/extract --graph ${U}`);
    await post(srv.baseUrl, 'owner', `/extract --teach ${U}`);
    const t = await ctx.makeIntake().tick();
    assert.equal(t.started.length, 1);
    assert.equal(ctx.fetched.length, 1);
    assert.equal(ctx.extractor.shared.runs, 1);
    assert.equal((await allCards(srv.baseUrl)).length, 1);
  } finally { await ctx.srv.stop(); }
});

test('C3 later --visual with an existing card returns the same card number, preserves the card, and mentions requested visuals', async () => {
  const ctx = await setup();
  try {
    const { srv, posted } = ctx;
    await post(srv.baseUrl, 'owner', `/extract ${U}`);
    const t1 = await ctx.makeIntake().tick();
    assert.equal(t1.started.length, 1);
    const [card] = await allCards(srv.baseUrl);
    const originalDescription = card.description;

    await post(srv.baseUrl, 'owner', `/extract --visual ${U}`);
    const t2 = await ctx.makeIntake().tick();
    assert.deepEqual(t2.started, []);
    assert.equal(ctx.fetched.length, 1); assert.equal(ctx.extractor.shared.runs, 1);
    const cards = await allCards(srv.baseUrl);
    assert.equal(cards.length, 1, 'still one card');
    assert.equal(cards[0].shortId, card.shortId);
    assert.equal(cards[0].description, originalDescription, 'the replay with different text preserves the existing card');
    const resultPost = posted.at(-1);
    assert.ok(resultPost.includes(`research card: #${card.shortId}`), resultPost);
    for (const word of ['diagrams', 'timelines', 'concept maps']) assert.ok(resultPost.includes(word), `${word} in result: ${resultPost}`);
    const after = await getCard(srv.baseUrl, card.id);
    assert.equal(after.createRequestId, cardRequestIdFor(U));
  } finally { await ctx.srv.stop(); }
});

test('C4 partial successful teach then /extract re-run from a new post: two runs, exactly one card', async () => {
  const ctx = await setup({ outcomeFor: (_job, n) => (n === 1 ? 'partial' : 'complete') });
  try {
    const { srv, posted } = ctx;
    await post(srv.baseUrl, 'owner', `/extract ${U}`);
    const t1 = await ctx.makeIntake().tick();
    assert.equal(t1.started[0].outcome, 'partial');
    const [card] = await allCards(srv.baseUrl);
    assert.ok(card, 'partial successful teach creates the card');

    await post(srv.baseUrl, 'owner', `/extract re-run ${U}`);
    const t2 = await ctx.makeIntake().tick();
    assert.equal(t2.started.length, 1);
    assert.equal(t2.started[0].jobId, `${jobIdFor(U)}.r1`);
    assert.equal(t2.started[0].outcome, 'complete');
    assert.equal(ctx.fetched.length, 2, 'the intentional re-run fetched once more');
    assert.equal(ctx.extractor.shared.runs, 2);
    const cards = await allCards(srv.baseUrl);
    assert.equal(cards.length, 1, 'still exactly one card for the source');
    assert.equal(cards[0].shortId, card.shortId);
    const lastResult = posted.at(-1);
    assert.ok(lastResult.includes(`research card: #${card.shortId}`), lastResult);
  } finally { await ctx.srv.stop(); }
});

test('C5 a failed run creates no card', async () => {
  const ctx = await setup({ outcomeFor: () => 'failed' });
  try {
    const { srv, posted } = ctx;
    await post(srv.baseUrl, 'owner', `/extract ${U}`);
    const t = await ctx.makeIntake().tick();
    assert.equal(t.started[0].outcome, 'failed');
    assert.equal((await allCards(srv.baseUrl)).length, 0);
    assert.ok(!posted.some((b) => /research card: #/.test(b)));
  } finally { await ctx.srv.stop(); }
});

test('C6 unknown flags, graph+teach/visual, and --open: one reply with valid forms, no fetch/run, no card', async () => {
  const ctx = await setup();
  try {
    const { srv, posted } = ctx;
    for (const body of [`/extract --bogus ${U}`, `/extract --graph --teach ${U}`, `/extract --graph --visual ${U}`, `/extract --open ${U}`]) {
      posted.length = 0;
      await post(srv.baseUrl, 'owner', body);
      const t = await ctx.makeIntake().tick();
      assert.equal(t.notices.length, 1, `${body}: one notice`);
      assert.deepEqual(t.started, []);
      assert.equal(ctx.fetched.length, 0, `${body}: no fetch`);
      assert.equal(ctx.extractor.shared.runs, 0, `${body}: no run`);
      assert.equal(posted.length, 1, `${body}: one reply`);
      assert.ok(posted[0].includes('Valid forms:'), posted[0]);
      assert.ok(posted[0].includes('--teach') && posted[0].includes('--visual') && posted[0].includes('--graph'), posted[0]);
      assert.ok(posted[0].includes(`teaching for ${AUDIENCE}`), `configured audience in forms: ${posted[0]}`);
      if (body.includes('--open')) assert.match(posted[0], /not available yet/i);
      assert.equal((await allCards(srv.baseUrl)).length, 0);
    }
  } finally { await ctx.srv.stop(); }
});

test('C6b a valid command keeps only normalised parsed tokens: a synthetic mention and long tail never reach start, result, card or saved state', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, state } = ctx;
    const mention = '@synthetic_mention_2374';
    const tail = `tail marker TAIL_SENTINEL_2374 ${'z'.repeat(160)}`;
    const shared = await post(srv.baseUrl, 'owner', `/extract —visual ${U} ${mention} ${tail}`);
    const t = await ctx.makeIntake().tick();
    assert.equal(t.started.length, 1);
    assert.equal(t.started[0].mode, 'visual');
    assert.equal(t.started[0].command, `/extract --visual ${U}`);
    assert.equal(posted.length, 2, 'start + result only');
    const cards = await allCards(srv.baseUrl);
    assert.equal(cards.length, 1);
    const savedRaw = fs.readFileSync(ctx.stateFile, 'utf8');
    const canaries = [mention, 'TAIL_SENTINEL_2374', 'z'.repeat(80)];
    const surfaces = [...posted, cards[0].title, cards[0].description, JSON.stringify(t), savedRaw];
    for (const canary of canaries) {
      for (const s of surfaces) assert.ok(!s.includes(canary), `${canary} absent from output/state: ${s}`);
    }
    const rec = state().jobs[jobIdFor(U)];
    assert.equal(rec.command, `/extract --visual ${U}`);
    assert.equal(rec.lastAsk.command, `/extract --visual ${U}`);
    assert.equal(rec.provenance.post, shared.id, 'source-post ID preserved for provenance');
  } finally { await ctx.srv.stop(); }
});

test('C6c a refused command with an unknown option, synthetic mention and long tail echoes none of it; the displayed option is one bounded safe code span', async () => {
  const ctx = await setup();
  try {
    const { srv, posted } = ctx;
    const mention = '@synthetic_refusal_mention_2374';
    const tail = `refusal tail REFUSAL_TAIL_SENTINEL_2374 ${'Q'.repeat(160)}`;
    const unknown = `--bogus\`\u0007${'X'.repeat(80)}`;
    const body = `/extract ${unknown} ${U} ${mention} ${tail}`;
    const parsed = parseExtractCommand(body);
    assert.equal(parsed.kind, 'unknown');
    const span = /`([^`]*)`/.exec(parsed.reason);
    assert.ok(span, `reason shows the unknown option in one code span: ${parsed.reason}`);
    assert.ok(Array.from(span[1]).length <= 40, `displayed unknown option is capped at 40 characters: ${span[1]}`);
    assert.ok(!span[1].includes('`') && !span[1].includes('@') && !/[\p{Cc}\p{Cf}]/u.test(span[1]));
    assert.ok(!parsed.reason.includes(mention) && !parsed.reason.includes('REFUSAL_TAIL_SENTINEL_2374'));

    await post(srv.baseUrl, 'owner', body);
    const t = await ctx.makeIntake().tick();
    assert.equal(t.notices.length, 1);
    assert.deepEqual(t.started, []);
    assert.equal(ctx.fetched.length, 0, 'nothing fetched');
    assert.equal(ctx.extractor.shared.runs, 0, 'nothing run');
    assert.equal((await allCards(srv.baseUrl)).length, 0, 'no card');
    assert.equal(posted.length, 1, 'one refusal reply only');
    const savedRaw = fs.readFileSync(ctx.stateFile, 'utf8');
    const canaries = [mention, 'REFUSAL_TAIL_SENTINEL_2374', 'Q'.repeat(80), 'X'.repeat(50)];
    const surfaces = [posted[0], JSON.stringify(t.notices), JSON.stringify(t), savedRaw];
    for (const canary of canaries) {
      for (const s of surfaces) assert.ok(!s.includes(canary), `${canary} absent from refusal/state: ${s}`);
    }
    assert.ok(!posted[0].includes('`@') && !posted[0].includes('\u0007'), 'no raw delimiter/control from the unknown option');
  } finally { await ctx.srv.stop(); }
});

test('C7 a book reaction defaults teach, has reaction provenance and no invented typed command', async () => {
  const ctx = await setup();
  try {
    const { srv, board, posted, state } = ctx;
    const candidate = await post(srv.baseUrl, 'seat-x', `a link shared in passing: ${U}`);
    const at = '2026-12-22T04:00:00.000Z';
    board.setReactions([{ post: candidate.id, emoji: BOOKS, by: 'owner', at }]);
    // Seed the reaction cursor in the past by writing it before this tick, without touching the cursor logic.
    const st = ctx.state(); st.booksSince = '2026-12-22T03:00:00.000Z'; fs.writeFileSync(ctx.stateFile, JSON.stringify(st));
    const t = await ctx.makeIntake().tick();
    assert.equal(t.started.length, 1);
    const run = t.started[0];
    assert.equal(run.mode, 'teach');
    assert.equal('command' in run, false, 'no invented command on a reaction run');
    assert.equal(run.provenance.kind, 'reaction');
    assert.equal(run.provenance.post, candidate.id);
    assert.equal(run.provenance.emoji, BOOKS);
    const cards = await allCards(srv.baseUrl);
    assert.equal(cards.length, 1);
    assert.ok(cards[0].description.includes('📚 reaction on post'));
    assert.ok(cards[0].description.includes(candidate.id));
    assert.ok(!cards[0].description.includes('Exact typed command'), cards[0].description);
    const rec = state().jobs[jobIdFor(U)];
    assert.equal('command' in rec, false);
    assert.equal(rec.mode, 'teach');
    assert.equal(rec.provenance.kind, 'reaction');
    assert.ok(posted.some((b) => b.includes('📚 reaction on post') && !b.includes(`/extract ${U}`)));
  } finally { await ctx.srv.stop(); }
});

for (const mode of ['restart-nosend', 'lost-response']) {
  test(`C8/C9 pending card work (${mode}) recovers with no duplicate card and no re-extraction`, async () => {
    const ctx = await setup();
    try {
      const { srv, board, posted, state } = ctx;
      await post(srv.baseUrl, 'owner', `/extract ${U}`);
      let broke = false;
      const faultInjecting = async (url, init) => {
        if (!broke && String(url).endsWith('/api/cards') && init?.method === 'POST') {
          broke = true;
          if (mode === 'lost-response') {
            await board.fetch(url, init);           // the board commits the card; the reply is lost
            throw new Error('injected: lost create response');
          }
          throw new Error('injected: card request did not reach the board');
        }
        return board.fetch(url, init);
      };
      const t1 = await ctx.makeIntake({ fetchImpl: faultInjecting }).tick();
      assert.equal(t1.started.length, 1);
      assert.equal(ctx.fetched.length, 1); assert.equal(ctx.extractor.shared.runs, 1);
      assert.equal(t1.pendingCards, 1, `pending card work persisted (${JSON.stringify(t1)})`);
      assert.equal(state().pendingCards.length, 1);
      assert.equal(posted.length, 1, 'no result posted before the card is known');
      if (mode === 'lost-response') assert.equal((await allCards(srv.baseUrl)).length, 1, 'server committed before the lost reply');
      else assert.equal((await allCards(srv.baseUrl)).length, 0);

      // A fresh intake process reading the same state file, with a healthy board connection.
      const t2 = await ctx.makeIntake().tick();
      assert.deepEqual(t2.started, [], 'no second extraction');
      assert.equal(ctx.fetched.length, 1, 'no second fetch');
      assert.equal(ctx.extractor.shared.runs, 1, 'no second model/run');
      const cards = await allCards(srv.baseUrl);
      assert.equal(cards.length, 1, 'exactly one card after recovery');
      assert.equal(cards[0].createRequestId, cardRequestIdFor(U));
      assert.equal(state().pendingCards ?? undefined, undefined, 'pending card work cleared');
      assert.equal(posted.length, 2, 'total start + result posts, no duplicate');
      assert.match(posted[1], /^✅ extraction finished/);
      assert.ok(posted[1].includes(`research card: #${cards[0].shortId}`), posted[1]);
      assert.ok(t2.cards?.some((c) => c.shortId === cards[0].shortId), JSON.stringify(t2));
    } finally { await ctx.srv.stop(); }
  });
}

test('C10 permanent card-create 4xx drops pending work, posts the normal result once with why, never quotes the body, and next tick is quiet', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, state } = ctx;
    await post(srv.baseUrl, 'owner', `/extract ${U}`);
    let cardCalls = 0;
    const rejecting = async (url, init = {}) => {
      if (String(url).endsWith('/api/cards') && init.method === 'POST') {
        cardCalls += 1;
        return new Response(JSON.stringify({ error: 'UNTRUSTED_BODY_SECRET_400' }), { status: 400, headers: { 'content-type': 'application/json' } });
      }
      return ctx.board.fetch(url, init);
    };
    const t1 = await ctx.makeIntake({ fetchImpl: rejecting }).tick();
    assert.equal(t1.started.length, 1);
    assert.equal(ctx.fetched.length, 1); assert.equal(ctx.extractor.shared.runs, 1);
    assert.equal(cardCalls, 1, 'a permanent 4xx is not retried');
    assert.equal((await allCards(srv.baseUrl)).length, 0);
    assert.equal(posted.length, 2, 'start + the one normal result, even though the card was refused');
    assert.match(posted[1], /^✅ extraction finished/);
    assert.match(posted[1], /research card: not created/);
    assert.match(posted[1], /HTTP 400/);
    assert.ok(!posted[1].includes('UNTRUSTED_BODY_SECRET_400'), 'room output never quotes the response body');
    assert.equal(state().pendingCards ?? undefined, undefined, 'pending card work dropped');
    assert.match(state().jobs[jobIdFor(U)].cardError ?? '', /HTTP 400/);

    const t2 = await ctx.makeIntake({ fetchImpl: rejecting }).tick();
    assert.deepEqual(t2.started, []);
    assert.equal(cardCalls, 1, 'no retry on a later tick');
    assert.equal(posted.length, 2, 'no extra result post');
    assert.equal(ctx.fetched.length, 1); assert.equal(ctx.extractor.shared.runs, 1);
    assert.equal(t2.pendingCards ?? undefined, undefined);
  } finally { await ctx.srv.stop(); }
});

for (const status of [408, 429, 503]) {
  test(`C11 transient card-create HTTP ${status} retries with the same stable jobId/requestId, recovers once, and never re-fetches`, async () => {
    const ctx = await setup();
    try {
      const { srv, posted, state } = ctx;
      await post(srv.baseUrl, 'owner', `/extract ${U}`);
      const attempts = [];
      let failNext = true;
      const transient = async (url, init = {}) => {
        if (String(url).endsWith('/api/cards') && init.method === 'POST') {
          attempts.push(JSON.parse(init.body));
          if (failNext) {
            failNext = false;
            return new Response(JSON.stringify({ error: `UNTRUSTED_${status}_BODY` }), { status, headers: { 'content-type': 'application/json' } });
          }
        }
        return ctx.board.fetch(url, init);
      };
      const t1 = await ctx.makeIntake({ fetchImpl: transient }).tick();
      assert.equal(t1.started.length, 1);
      assert.equal(attempts.length, 1);
      assert.equal(attempts[0].requestId, cardRequestIdFor(U));
      assert.equal(state().pendingCards.length, 1);
      assert.equal(state().pendingCards[0].attempts, 1);
      assert.equal(state().pendingCards[0].jobId, jobIdFor(U), 'stable original URL job id kept');
      assert.equal(posted.length, 1, 'no result until the card settles');
      assert.equal((await allCards(srv.baseUrl)).length, 0);

      const t2 = await ctx.makeIntake({ fetchImpl: transient }).tick();
      assert.deepEqual(t2.started, [], 'no new extraction starts on retry');
      assert.equal(attempts.length, 2);
      assert.equal(attempts[1].requestId, cardRequestIdFor(U), 'same requestId on retry');
      assert.equal(ctx.fetched.length, 1, 'no re-fetch');
      assert.equal(ctx.extractor.shared.runs, 1, 'no re-run');
      const cards = await allCards(srv.baseUrl);
      assert.equal(cards.length, 1);
      assert.equal(cards[0].createRequestId, cardRequestIdFor(U));
      assert.equal(state().pendingCards ?? undefined, undefined);
      assert.equal(posted.length, 2, 'start + one recovered result');
      assert.ok(posted[1].includes(`research card: #${cards[0].shortId}`), posted[1]);
      assert.ok(!posted[1].includes(`UNTRUSTED_${status}_BODY`));

      const t3 = await ctx.makeIntake({ fetchImpl: transient }).tick();
      assert.deepEqual(t3.started, []);
      assert.equal(attempts.length, 2, 'no extra card call after recovery');
      assert.equal(posted.length, 2, 'no extra result post');
      assert.equal(ctx.fetched.length, 1); assert.equal(ctx.extractor.shared.runs, 1);
      assert.equal((await allCards(srv.baseUrl)).length, 1);
    } finally { await ctx.srv.stop(); }
  });
}

test(`C12 card retries exhaust across restarts at MAX_CARD_TRIES (${MAX_CARD_TRIES}), drop state, post the result once, then stay quiet`, async () => {
  const ctx = await setup();
  try {
    const { srv, posted, state } = ctx;
    await post(srv.baseUrl, 'owner', `/extract ${U}`);
    const attempts = [];
    const unavailable = async (url, init = {}) => {
      if (String(url).endsWith('/api/cards') && init.method === 'POST') {
        attempts.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ error: 'UNTRUSTED_503_EXHAUSTION_BODY' }), { status: 503, headers: { 'content-type': 'application/json' } });
      }
      return ctx.board.fetch(url, init);
    };
    for (let i = 1; i <= MAX_CARD_TRIES; i += 1) {
      const t = await ctx.makeIntake({ fetchImpl: unavailable }).tick();   // fresh process each try, reading the same state file
      assert.equal(attempts.length, i);
      assert.equal(attempts.at(-1).requestId, cardRequestIdFor(U), 'same stable requestId on every try');
      if (i === 1) {
        assert.equal(t.started.length, 1, 'tick one starts the original extraction');
        assert.equal(t.started[0].jobId, jobIdFor(U));
        assert.equal(t.started[0].mode, 'teach');
        assert.equal(t.started[0].command, `/extract ${U}`);
      } else {
        assert.deepEqual(t.started, [], `try ${i}: retry starts no new extraction`);
      }
      if (i < MAX_CARD_TRIES) {
        assert.equal(posted.length, 1, `try ${i}: still pending, no result yet`);
        assert.equal(state().pendingCards.length, 1);
        assert.equal(state().pendingCards[0].attempts, i, 'attempt count is durable');
        assert.equal(state().pendingCards[0].jobId, jobIdFor(U));
      } else {
        assert.equal(posted.length, 2, 'start + the one result on exhaustion');
        assert.match(posted[1], /^✅ extraction finished/);
        assert.match(posted[1], /research card: not created/);
        assert.match(posted[1], /gave up after 3 tries/);
        assert.match(posted[1], /HTTP 503/);
        assert.ok(!posted[1].includes('UNTRUSTED_503_EXHAUSTION_BODY'), 'no untrusted body in room output');
        assert.equal(state().pendingCards ?? undefined, undefined, 'pending work dropped at exhaustion');
        assert.ok(t.cards?.some((c) => c.notCreated === true), JSON.stringify(t));
      }
      assert.equal((await allCards(srv.baseUrl)).length, 0);
      assert.equal(ctx.fetched.length, 1, 'only the one original fetch');
      assert.equal(ctx.extractor.shared.runs, 1, 'only the one original run');
    }
    const quiet = await ctx.makeIntake({ fetchImpl: unavailable }).tick();
    assert.deepEqual(quiet.started, []);
    assert.equal(attempts.length, MAX_CARD_TRIES, 'no card request after exhaustion');
    assert.equal(posted.length, 2, 'no extra result post after exhaustion');
    assert.equal(ctx.fetched.length, 1); assert.equal(ctx.extractor.shared.runs, 1);
  } finally { await ctx.srv.stop(); }
});

test('C12b a pending card entry already at the durable MAX_CARD_TRIES from a killed tick drops without another request, posts one result, then stays quiet', async () => {
  const ctx = await setup();
  try {
    const base = jobIdFor(U);
    const result = resultFor(9, 'complete');
    const cardWork = { key: 'card-crashed', jobId: base, url: U, runId: result.runId, outcome: result.outcome, result,
      mode: 'teach', provenance: { kind: 'post', post: 'p1' }, visuals: false, cardRequestId: cardRequestIdFor(U),
      attempts: MAX_CARD_TRIES, lastError: 'POST /api/cards → HTTP 503', at: '2026-12-22T00:00:00.000Z' };
    ctx.writeState({ cursor: 'ps1.seed.0', mode: 'seq', pending: [], resyncs: [], pendingCards: [cardWork] });
    let cardCalls = 0;
    const counting = async (url, init = {}) => {
      if (String(url).endsWith('/api/cards') && init.method === 'POST') cardCalls += 1;
      return ctx.board.fetch(url, init);
    };
    const t1 = await ctx.makeIntake({ fetchImpl: counting }).tick();
    assert.equal(cardCalls, 0, 'the durable bound is not exceeded after a killed tick');
    assert.equal((await allCards(ctx.srv.baseUrl)).length, 0);
    assert.equal(ctx.posted.length, 1, 'one result post for the dropped card work');
    assert.match(ctx.posted[0], /research card: not created/);
    assert.match(ctx.posted[0], /HTTP 503/);
    assert.match(ctx.posted[0], /gave up after 3 tries/);
    assert.equal(ctx.state().pendingCards ?? undefined, undefined);
    assert.deepEqual(t1.started, []);
    const t2 = await ctx.makeIntake({ fetchImpl: counting }).tick();
    assert.equal(cardCalls, 0); assert.equal(ctx.posted.length, 1); assert.deepEqual(t2.started, []);
  } finally { await ctx.srv.stop(); }
});

test('C13 pre-slice-2 pending job with no stored mode: tick resume finishes extraction and creates no teaching card', async () => {
  const shared = { states: new Map(), runs: 0 };
  const ctx = await setup({ shared });
  try {
    const base = jobIdFor(U);
    const result = resultFor(7, 'complete');
    ctx.extractor.states.set(base, { runId: result.runId, outcome: 'complete', result, source: { url: U } });
    ctx.writeState({ cursor: 'ps1.seed.0', mode: 'seq', pending: [{ jobId: base, url: U, postId: 'p-legacy', since: '2026-12-22T00:00:00.000Z', attempts: 1, chars: ARTICLE.length }], resyncs: [] });
    const t = await ctx.makeIntake().tick();
    assert.equal(t.resumed.length, 1);
    assert.equal(t.resumed[0].outcome, 'complete');
    assert.equal('mode' in t.resumed[0], false, 'no invented stored mode');
    assert.equal(shared.runs, 0, 'resume did not start a fresh run');
    assert.equal(ctx.fetched.length, 0, 'resume fetched nothing');
    assert.equal((await allCards(ctx.srv.baseUrl)).length, 0, 'no teaching card for a pre-slice-2 pending job');
    assert.equal(ctx.posted.length, 2, 'start + the normal result');
    assert.match(ctx.posted[1], /^✅ extraction finished/);
    assert.ok(!/teaching:|research card:/.test(ctx.posted[1]), ctx.posted[1]);
    assert.equal(ctx.state().pendingCards ?? undefined, undefined);
    assert.equal(ctx.state().pending.length, 0);
  } finally { await ctx.srv.stop(); }
});

test('C14 pre-slice-2 pending job with no stored mode: hand resume finishes extraction and creates no teaching card', async () => {
  const shared = { states: new Map(), runs: 0 };
  const ctx = await setup({ shared });
  try {
    const base = jobIdFor(U);
    const result = resultFor(8, 'complete');
    ctx.extractor.states.set(base, { runId: result.runId, outcome: null, result, source: { url: U }, next: ['publish'] });
    ctx.writeState({ cursor: 'ps1.seed.0', mode: 'seq', pending: [{ jobId: base, url: U, postId: 'p-legacy-hand', since: '2026-12-22T00:00:00.000Z', attempts: 1, chars: ARTICLE.length }], resyncs: [] });
    const r = await ctx.makeIntake().resumeByHand(base);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.outcome, 'complete');
    assert.equal('mode' in r, false, 'no invented stored mode');
    assert.equal(shared.runs, 0);
    assert.equal(ctx.fetched.length, 0, 'hand resume fetched nothing');
    assert.equal((await allCards(ctx.srv.baseUrl)).length, 0, 'no teaching card for a pre-slice-2 pending job');
    assert.equal(ctx.posted.length, 2, 'start + the normal result');
    assert.match(ctx.posted[1], /^✅ extraction finished/);
    assert.ok(!/teaching:|research card:/.test(ctx.posted[1]), ctx.posted[1]);
    assert.equal(ctx.state().pendingCards ?? undefined, undefined);
    assert.equal(ctx.state().pending.length, 0);
  } finally { await ctx.srv.stop(); }
});

// #2296 slice 1 — a sharer's /extract with nothing it can read always gets a reply (12-24: an attached markdown
// file was skipped with no word to him). Intake reads https links only, so a post with no link, or only a file, is told so.
test('N1 /extract with no link and no file: one reply that says there was nothing to read and how to ask, no fetch, no run', async () => {
  const ctx = await setup();
  try {
    const { srv, posted } = ctx;
    await post(srv.baseUrl, 'owner', '/extract');
    const t = await ctx.makeIntake().tick();
    assert.equal(t.notices.length, 1, 'one notice');
    assert.equal(t.notices[0].kind, 'nothing-to-read');
    assert.equal(posted.length, 1, 'one reply');
    assert.match(posted[0], /no link/i, posted[0]);
    assert.ok(posted[0].includes('Valid forms:'), posted[0]);
    assert.equal(ctx.fetched.length, 0);
    assert.equal(ctx.extractor.shared.runs, 0);
    const again = await ctx.makeIntake().tick();   // the cursor moved: the same post is not answered twice
    assert.equal(again.notices.length, 0);
    assert.equal(posted.length, 1, 'still one reply');
  } finally { await ctx.srv.stop(); }
});

test('N2 /extract with an attached file and no link: the reply says attached files are not read yet, without echoing the file name', async () => {
  const ctx = await setup();
  try {
    const { srv, posted } = ctx;
    const NAME = 'secret-plan-<b>.md';
    await post(srv.baseUrl, 'owner', '/extract', [{ id: 'f1.png', name: NAME, mime: 'image/png', size: 21186 }]);
    const t = await ctx.makeIntake().tick();
    assert.equal(t.notices.length, 1);
    assert.equal(t.notices[0].kind, 'file-not-read');
    assert.equal(posted.length, 1);
    assert.match(posted[0], /attached file/i, posted[0]);
    assert.match(posted[0], /not read yet/i, posted[0]);
    assert.match(posted[0], /#2296/, posted[0]);
    assert.ok(!posted[0].includes(NAME) && !posted[0].includes('secret-plan'), `no file name echoed: ${posted[0]}`);
    assert.equal(ctx.fetched.length, 0);
    assert.equal(ctx.extractor.shared.runs, 0);
  } finally { await ctx.srv.stop(); }
});

test('N3 a non-sharer\'s /extract with nothing to read stays silent, as every non-sharer post does', async () => {
  const ctx = await setup();
  try {
    const { srv, posted } = ctx;
    await post(srv.baseUrl, 'visitor', '/extract');
    const t = await ctx.makeIntake().tick();
    assert.equal(t.notices.length, 0);
    assert.equal(posted.length, 0);
  } finally { await ctx.srv.stop(); }
});

test('N4 /extract with a link and a file runs the link AND says the file was not read: never a silent partial result', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    board.feedOmitsAttachments();   // as on the live feed: the file is only seen by reading the post
    await post(srv.baseUrl, 'owner', `/extract --graph ${U}`, [{ id: 'f1.png', name: 'notes.md', mime: 'image/png', size: 10 }]);
    const t = await ctx.makeIntake().tick();
    assert.equal(t.started.length, 1, 'the link ran');
    assert.equal(t.notices.length, 1, JSON.stringify(t.notices));
    assert.equal(t.notices[0].kind, 'file-skipped');
    const note = posted.find((b) => /attached file/i.test(b));
    assert.ok(note, `a reply names the skipped file: ${JSON.stringify(posted)}`);
    assert.match(note, /not read yet/i);
    assert.ok(!note.includes('notes.md'), 'no file name echoed');
    assert.ok(!/being read/i.test(note), `promises no start before the run: ${note}`);
  } finally { await ctx.srv.stop(); }
});

test('N4b /extract with a link and no file: no file notice, the link just runs', async () => {
  const ctx = await setup();
  try {
    const { srv, board } = ctx;
    board.feedOmitsAttachments();
    await post(srv.baseUrl, 'owner', `/extract --graph ${U}`);
    const t = await ctx.makeIntake().tick();
    assert.equal(t.started.length, 1);
    assert.equal(t.notices.length, 0);
  } finally { await ctx.srv.stop(); }
});

test('N5 the live feed carries no attachments: the post itself is read, and the reply still says a file was attached', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    board.feedOmitsAttachments();
    await post(srv.baseUrl, 'owner', '/extract', [{ id: 'f1.png', name: 'talk.md', mime: 'image/png', size: 21186 }]);
    const t = await ctx.makeIntake().tick();
    assert.equal(t.notices.length, 1);
    assert.equal(t.notices[0].kind, 'file-not-read', JSON.stringify(t.notices[0]));
    assert.match(posted[0], /attached file/i, posted[0]);
  } finally { await ctx.srv.stop(); }
});

test('N6 the post cannot be read, so whether a file is attached is unknown: the reply says so, and never "nothing to read"', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    board.feedOmitsAttachments(); board.postReadFails();
    await post(srv.baseUrl, 'owner', '/extract', [{ id: 'f1.md', name: 'talk.md', mime: 'text/markdown', size: 21186 }]);
    const t = await ctx.makeIntake().tick();
    assert.equal(t.notices.length, 1);
    assert.equal(t.notices[0].kind, 'attachment-check-failed');
    assert.ok(!/nothing to read/i.test(posted[0]), posted[0]);
    assert.match(posted[0], /could not check/i, posted[0]);
    assert.match(posted[0], /none was read/i, posted[0]);
  } finally { await ctx.srv.stop(); }
});

test('N6b the post read throws (network): still unknown, never "nothing to read"', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    board.feedOmitsAttachments();
    ctx.setFetch(async (u, i) => {
      if (new URL(String(u)).pathname.startsWith('/api/conversations/')) throw new Error('socket hang up');
      return board.fetch(u, i);
    });
    await post(srv.baseUrl, 'owner', '/extract');
    const t = await ctx.makeIntake().tick();
    assert.equal(t.notices.length, 1);
    assert.equal(t.notices[0].kind, 'attachment-check-failed');
    assert.ok(!/nothing to read/i.test(posted[0]), posted[0]);
  } finally { await ctx.srv.stop(); }
});

test('N4c a link, and the file check fails: the link runs, and the reply says files could not be checked', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    board.feedOmitsAttachments(); board.postReadFails();
    await post(srv.baseUrl, 'owner', `/extract --graph ${U}`, [{ id: 'f1.md', name: 'notes.md', mime: 'text/markdown', size: 10 }]);
    const t = await ctx.makeIntake().tick();
    assert.equal(t.started.length, 1, 'the link ran');
    assert.equal(t.notices.length, 1, JSON.stringify(t.notices));
    assert.equal(t.notices[0].kind, 'attachment-check-failed');
    const note = posted.find((b) => /could not check/i.test(b));
    assert.ok(note, JSON.stringify(posted));
  } finally { await ctx.srv.stop(); }
});

test('N6c the post answers with no attachments list at all: unknown, never "nothing to read"', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    board.feedOmitsAttachments(); board.postOmitsAttachments();
    await post(srv.baseUrl, 'owner', '/extract');
    const t = await ctx.makeIntake().tick();
    assert.equal(t.notices[0].kind, 'attachment-check-failed');
    assert.ok(!/nothing to read/i.test(posted[0]), posted[0]);
  } finally { await ctx.srv.stop(); }
});

// #2296 slice 2 — an attached text, Markdown, PDF or Word file is read by the same file job a named file goes through.
const leftovers = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('extract-attachment-'));
const TALK = '# Call notes\n\nThe team agreed to keep the weekly review short.\nA second speaker said the backlog needs ordering before planning.\n';
const md = (id = 'a1.md', name = 'call notes (private).md', bytes = TALK) => ({ meta: { id, name, mime: 'text/markdown', size: Buffer.byteLength(bytes) }, bytes });

test('F1 /extract with an attached .md and no link: the file is read once, from our own attachment route, and the reply names it by its cleaned name', async () => {
  const before = leftovers();
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    board.feedOmitsAttachments();
    const f = md(); board.files.set(f.meta.id, Buffer.from(f.bytes));
    await post(srv.baseUrl, 'owner', '/extract --graph', [f.meta]);
    const t = await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 1, 'one run');
    assert.deepEqual(board.fileGets, ['a1.md']);
    assert.equal(t.files?.length, 1, JSON.stringify(t));
    assert.equal(t.files[0].outcome, 'complete');
    const ran = [...ctx.extractor.states.values()][0];
    assert.match(JSON.stringify(ran.source.blocks), /weekly review short/);
    assert.equal(t.notices.filter((n) => /not-read|nothing/.test(n.kind)).length, 0, JSON.stringify(t.notices));
    assert.equal(ctx.fetched.length, 0, 'no web fetch');
    for (const b of posted) assert.ok(b.includes('`call notes (private).md`'), `the reply names the file by its cleaned name: ${b}`);
    assert.ok(posted.some((b) => /extraction/i.test(b)), `a start/finish report: ${JSON.stringify(posted)}`);
    assert.deepEqual(leftovers().filter((n) => !before.includes(n)), [], 'the downloaded copy is removed');
  } finally { await ctx.srv.stop(); }
});

test('F2 the same file asked for again is not run again', async () => {
  const ctx = await setup();
  try {
    const { srv, board } = ctx;
    const f = md(); board.files.set(f.meta.id, Buffer.from(f.bytes));
    await post(srv.baseUrl, 'owner', '/extract --graph', [f.meta]);
    await ctx.makeIntake().tick();
    await post(srv.baseUrl, 'owner', '/extract --graph', [{ ...f.meta, id: 'a2.md' }]);
    board.files.set('a2.md', Buffer.from(f.bytes));
    const t = await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 1, 'still one run');
    assert.match(t.files[0].skipped ?? '', /known/);
  } finally { await ctx.srv.stop(); }
});

const fileUrn = (bytes = TALK) => `urn:sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;

test('F3 a teach-mode /extract on a file makes one Planned research card for that file, in the one result post, and names it by its cleaned name', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board, state } = ctx;
    const f = md(); board.files.set(f.meta.id, Buffer.from(f.bytes));
    const p = await post(srv.baseUrl, 'owner', '/extract', [f.meta]);
    const t = await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 1);
    const cards = await allCards(srv.baseUrl);
    assert.equal(cards.length, 1, 'one card');
    const label = `Markdown file \`call notes (private).md\`, attached to post ${p.id}`;
    assert.ok(cards[0].title.includes(label), `the title says which file: ${cards[0].title}`);
    assert.ok(cards[0].description.includes(`Source: ${label}`), cards[0].description);
    assert.ok(!/Source link/.test(cards[0].description), 'a file has no link to give');
    assert.ok(cards[0].description.includes(`Saved text: /reading.html?run=`), cards[0].description);
    const card = cards[0];
    assert.equal(card.column, 'planned');
    assert.equal(card.createRequestId, cardRequestIdFor(fileUrn()), 'keyed on the file\'s bytes, not on the attachment id');
    for (const want of [fileUrn(), t.files[0].runId, 'teach', 'concept-first', AUDIENCE, 'Exact typed command: /extract']) assert.ok(card.description.includes(want), `${want} in card description`);
    assert.equal(t.notices.filter((n) => n.kind === 'file-no-card').length, 0, JSON.stringify(t.notices));
    assert.equal(posted.length, 2, `start + one result: ${JSON.stringify(posted)}`);
    assert.match(posted[0], /^🧪 extraction started/);
    assert.match(posted[1], /^✅ extraction finished/);
    assert.ok(posted[1].includes(`research card: #${card.shortId}`), posted[1]);
    assert.ok(posted[1].includes(label), `the result says which file: ${posted[1]}`);
    for (const b of [...posted, card.title, card.description]) assert.ok(b.includes('call notes (private).md'), `the cleaned name is shown: ${b}`);
    assert.ok(!posted.some((b) => /haven't made the card/i.test(b)), 'the old "not yet" reply is gone');
    assert.equal(state().pendingCards ?? undefined, undefined, 'no pending card work remains');
  } finally { await ctx.srv.stop(); }
});

test('F3b the same file attached again under another id: no second run, the same card, said as reused', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    const f = md(); board.files.set(f.meta.id, Buffer.from(f.bytes));
    await post(srv.baseUrl, 'owner', '/extract', [f.meta]);
    await ctx.makeIntake().tick();
    const first = (await allCards(srv.baseUrl))[0];
    board.files.set('a2.md', Buffer.from(f.bytes));
    const p2 = await post(srv.baseUrl, 'owner', '/extract', [{ ...f.meta, id: 'a2.md' }]);
    const before = posted.length;
    await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 1, 'still one run');
    const cards = await allCards(srv.baseUrl);
    assert.equal(cards.length, 1, 'still one card');
    const again = posted.slice(before);
    assert.equal(again.length, 1, `one reply: ${JSON.stringify(again)}`);
    assert.ok(again[0].includes(`research card: #${first.shortId}`) && /existing card reused/.test(again[0]), again[0]);
    assert.match(again[0], /reused the successful run .*no new fetch or extraction/, 'says the file was not read again');
    assert.ok(again[0].includes(`\`call notes (private).md\`, attached to post ${p2.id}`), `names the attachment just posted: ${again[0]}`);
  } finally { await ctx.srv.stop(); }
});

test('F3f two different files in one post: two cards, each named for its own attachment, each result naming the right one', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    const a = md('a1.md'); const b = md('b2.txt', 'other.txt', 'A different file about release notes and their audience.\n');
    board.files.set('a1.md', Buffer.from(a.bytes)); board.files.set('b2.txt', Buffer.from(b.bytes));
    const p = await post(srv.baseUrl, 'owner', '/extract', [a.meta, { ...b.meta, mime: 'text/plain' }]);
    await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 2);
    const cards = await allCards(srv.baseUrl);
    assert.equal(cards.length, 2, 'two cards');
    const byName = (name) => cards.find((c) => c.title.includes(`\`${name}\``));
    const ca = byName('call notes (private).md'); const cb = byName('other.txt');
    assert.ok(ca && cb && ca.id !== cb.id, cards.map((c) => c.title).join(' | '));
    assert.ok(ca.title.includes(`Markdown file \`call notes (private).md\`, attached to post ${p.id}`) && cb.title.includes(`text file \`other.txt\`, attached to post ${p.id}`));
    assert.ok(ca.description.includes(fileUrn(a.bytes)) && cb.description.includes(fileUrn(b.bytes)));
    const results = posted.filter((x) => /extraction finished/.test(x));
    assert.equal(results.length, 2, JSON.stringify(posted));
    const ra = results.find((x) => x.includes('`call notes (private).md`')); const rb = results.find((x) => x.includes('`other.txt`'));
    assert.ok(ra.includes(`research card: #${ca.shortId}`), ra);
    assert.ok(rb.includes(`research card: #${cb.shortId}`), rb);
  } finally { await ctx.srv.stop(); }
});

test('F3c --graph on a file makes no card; a later /extract on the same file makes it without a second run', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    const f = md(); board.files.set(f.meta.id, Buffer.from(f.bytes));
    await post(srv.baseUrl, 'owner', '/extract --graph', [f.meta]);
    await ctx.makeIntake().tick();
    assert.equal((await allCards(srv.baseUrl)).length, 0, 'graph only: no card');
    await post(srv.baseUrl, 'owner', '/extract --visual', [f.meta]);
    await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 1, 'one run');
    const cards = await allCards(srv.baseUrl);
    assert.equal(cards.length, 1);
    assert.ok(cards[0].description.includes(VISUAL_ITEMS_TEXT), cards[0].description);
    assert.ok(posted.at(-1).includes(`research card: #${cards[0].shortId}`), posted.at(-1));
    assert.match(posted.at(-1), /reused the successful run/, posted.at(-1));
  } finally { await ctx.srv.stop(); }
});

test('F3d a refused card for a file: one result that says why, nothing left pending, and the next tick is quiet', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board, state } = ctx;
    const f = md(); board.files.set(f.meta.id, Buffer.from(f.bytes));
    await post(srv.baseUrl, 'owner', '/extract', [f.meta]);
    const rejecting = async (url, init = {}) => (String(url).endsWith('/api/cards') && init.method === 'POST'
      ? new Response(JSON.stringify({ error: 'UNTRUSTED_BODY_SECRET_400' }), { status: 400, headers: { 'content-type': 'application/json' } })
      : ctx.board.fetch(url, init));
    await ctx.makeIntake({ fetchImpl: rejecting }).tick();
    assert.equal((await allCards(srv.baseUrl)).length, 0);
    assert.equal(posted.length, 2, JSON.stringify(posted));
    assert.match(posted[1], /research card: not created/);
    assert.ok(!posted[1].includes('UNTRUSTED_BODY_SECRET_400'));
    assert.equal(state().pendingCards ?? undefined, undefined);
    const n = posted.length;
    await ctx.makeIntake({ fetchImpl: rejecting }).tick();
    assert.equal(posted.length, n, 'quiet');
  } finally { await ctx.srv.stop(); }
});

test('F3e a card POST that fails in transit stays pending and is made on the next tick, with one result post in all', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board, state } = ctx;
    const f = md(); board.files.set(f.meta.id, Buffer.from(f.bytes));
    await post(srv.baseUrl, 'owner', '/extract', [f.meta]);
    const down = async (url, init = {}) => { if (String(url).endsWith('/api/cards') && init.method === 'POST') throw new Error('ECONNRESET'); return ctx.board.fetch(url, init); };
    await ctx.makeIntake({ fetchImpl: down }).tick();
    assert.equal((await allCards(srv.baseUrl)).length, 0);
    assert.equal(state().pendingCards?.length, 1, 'card work kept');
    assert.equal(posted.filter((b) => /extraction finished/.test(b)).length, 0, 'no result while the card is owed');
    await ctx.makeIntake().tick();
    const cards = await allCards(srv.baseUrl);
    assert.equal(cards.length, 1);
    assert.equal(ctx.extractor.shared.runs, 1, 'never read again');
    const results = posted.filter((b) => /extraction finished/.test(b));
    assert.equal(results.length, 1, JSON.stringify(posted));
    assert.ok(results[0].includes(`research card: #${cards[0].shortId}`), results[0]);
  } finally { await ctx.srv.stop(); }
});

test('F4 a file over the size cap is never downloaded, and the reply says so', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    await post(srv.baseUrl, 'owner', '/extract --graph', [{ id: 'big.pdf', name: 'big.pdf', mime: 'application/pdf', size: MAX_FILE_BYTES + 1 }]);
    const t = await ctx.makeIntake().tick();
    assert.deepEqual(board.fileGets, []);
    assert.equal(ctx.extractor.shared.runs, 0);
    assert.ok(t.notices.some((n) => n.kind === 'file-too-big'), JSON.stringify(t.notices));
    assert.ok(posted.some((b) => /too big/i.test(b)), JSON.stringify(posted));
  } finally { await ctx.srv.stop(); }
});

test('F5 a download that fails is reported, and the tick carries on', async () => {
  const ctx = await setup();
  try {
    const { srv, posted } = ctx;
    const f = md('gone.md');   // listed, but the board has no bytes for it
    await post(srv.baseUrl, 'owner', '/extract --graph', [f.meta]);
    const t = await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 0);
    assert.ok(t.failed.some((x) => /attached file/i.test(x.reason)), JSON.stringify(t.failed));
    assert.ok(posted.some((b) => /could not get the attached file/i.test(b)), JSON.stringify(posted));
  } finally { await ctx.srv.stop(); }
});

test('F6 a .txt holding a NUL byte is refused as not text, before any run', async () => {
  const before = leftovers();
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    board.files.set('bin.txt', Buffer.from('abc\u0000def'));
    await post(srv.baseUrl, 'owner', '/extract --graph', [{ id: 'bin.txt', name: 'x.txt', mime: 'text/plain', size: 7 }]);
    const t = await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 0);
    assert.ok(posted.some((b) => /not text/i.test(b)), JSON.stringify(posted));
    assert.ok(t.failed.length >= 1);
    assert.deepEqual(leftovers().filter((n) => !before.includes(n)), [], 'the downloaded copy is removed');
  } finally { await ctx.srv.stop(); }
});

test('F7 an attachment id that is not a plain file name is never fetched', async () => {
  const ctx = await setup();
  try {
    const { srv, board } = ctx;
    await post(srv.baseUrl, 'owner', '/extract --graph', [{ id: '../../etc/x.md', name: 'x.md', mime: 'text/markdown', size: 5 }]);
    await ctx.makeIntake().tick();
    assert.deepEqual(board.fileGets, []);
    assert.equal(ctx.extractor.shared.runs, 0);
  } finally { await ctx.srv.stop(); }
});

test('F8 a non-sharer\'s /extract with a file stays silent and reads nothing', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    const f = md(); board.files.set(f.meta.id, Buffer.from(f.bytes));
    await post(srv.baseUrl, 'visitor', '/extract', [f.meta]);
    await ctx.makeIntake().tick();
    assert.deepEqual(board.fileGets, []);
    assert.equal(posted.length, 0);
  } finally { await ctx.srv.stop(); }
});

test('F9 a sharer\'s 📚 on an earlier post with an attached file and no link reads the file (the way to ask again for a post already passed)', async () => {
  const ctx = await setup();
  try {
    const { srv, board, posted } = ctx;
    const f = md(); board.files.set(f.meta.id, Buffer.from(f.bytes));
    const earlier = await post(srv.baseUrl, 'owner', '/extract', [f.meta]);
    const st0 = ctx.state(); st0.cursor = `ps1.seed.${earlier.postSeq}`; st0.booksSince = '2026-12-22T03:00:00.000Z'; fs.writeFileSync(ctx.stateFile, JSON.stringify(st0));
    board.setReactions([{ post: earlier.id, emoji: BOOKS, by: 'owner', at: '2026-12-22T04:00:00.000Z' }]);
    const t = await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 1, JSON.stringify(t));
    assert.deepEqual(board.fileGets, ['a1.md']);
    const cards = await allCards(srv.baseUrl);
    assert.equal(cards.length, 1, 'a 📚 is teach: the file gets its card');
    assert.match(cards[0].description, /Provenance: 📚 reaction on post/);
    assert.ok(!/Exact typed command/.test(cards[0].description), 'a reaction never invents a typed command');
    const again = await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 1, 'the same reaction is not acted on twice');
    assert.equal(again.files, undefined);
  } finally { await ctx.srv.stop(); }
});

test('F10 a 📚 on a post with neither a link nor a readable file is still skipped quietly', async () => {
  const ctx = await setup();
  try {
    const { srv, board, posted } = ctx;
    const earlier = await post(srv.baseUrl, 'seat-x', 'no link here', [{ id: 'p.png', name: 'p.png', mime: 'image/png', size: 9 }]);
    const st0 = ctx.state(); st0.cursor = `ps1.seed.${earlier.postSeq}`; st0.booksSince = '2026-12-22T03:00:00.000Z'; fs.writeFileSync(ctx.stateFile, JSON.stringify(st0));
    board.setReactions([{ post: earlier.id, emoji: BOOKS, by: 'owner', at: '2026-12-22T04:00:00.000Z' }]);
    const t = await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 0);
    assert.ok(t.skipped.some((x) => /no link/.test(x.reason)), JSON.stringify(t.skipped));
    assert.equal(posted.length, 0);
  } finally { await ctx.srv.stop(); }
});

// #2296 slice 2 review (rows from the reviewer, pasted as written apart from their diagnostic logging)
test('R1 a file whose earlier run FAILED is not reported as saved', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx; const f = md(); board.files.set(f.meta.id, Buffer.from(f.bytes));
    await post(srv.baseUrl, 'owner', '/extract', [f.meta]); await ctx.makeIntake().tick();
    for (const s of ctx.extractor.states.values()) s.outcome = 'failed';
    const n = posted.length; board.files.set('a2.md', Buffer.from(f.bytes));
    await post(srv.baseUrl, 'owner', '/extract', [{ ...f.meta, id: 'a2.md' }]); const t = await ctx.makeIntake().tick();
    assert.ok(!posted.slice(n).some((b) => /saved what it says/i.test(b)));
  } finally { await ctx.srv.stop(); }
});
test('R2 --graph on a file already read still gets a reply', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx; const f = md(); board.files.set(f.meta.id, Buffer.from(f.bytes));
    await post(srv.baseUrl, 'owner', '/extract --graph', [f.meta]); await ctx.makeIntake().tick();
    const n = posted.length; board.files.set('a2.md', Buffer.from(f.bytes));
    await post(srv.baseUrl, 'owner', '/extract --graph', [{ ...f.meta, id: 'a2.md' }]); await ctx.makeIntake().tick();
    assert.ok(posted.length > n);
  } finally { await ctx.srv.stop(); }
});
test('R3 a text file past the 3 MB a web page is allowed is refused', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx; const f = md('big.txt', 'x', ('A line of plain words here.\n').repeat(150000)); board.files.set(f.meta.id, Buffer.from(f.bytes));
    await post(srv.baseUrl, 'owner', '/extract --graph', [f.meta]); await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 0);
  } finally { await ctx.srv.stop(); }
});

test('R4 the good-news reply about a read file is not headed "extraction not started"', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx; const f = md(); board.files.set(f.meta.id, Buffer.from(f.bytes));
    await post(srv.baseUrl, 'owner', '/extract --graph', [f.meta]); await ctx.makeIntake().tick();
    await post(srv.baseUrl, 'owner', '/extract --graph', [f.meta]); await ctx.makeIntake().tick();
    const note = posted.find((b) => /already read this file and saved what it says/i.test(b));
    assert.ok(note, JSON.stringify(posted));
    assert.ok(!/not started/i.test(note), note);
  } finally { await ctx.srv.stop(); }
});

test('R5 a file whose run fails is told how the sharer can try again: a 📚, not "run the same file"', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx; const f = md(); board.files.set(f.meta.id, Buffer.from(f.bytes));
    ctx.extractor.run = async () => { throw new Error('provider 529'); };
    await post(srv.baseUrl, 'owner', '/extract --graph', [f.meta]); await ctx.makeIntake().tick();
    const fail = posted.find((b) => /provider 529/.test(b));
    assert.ok(fail, JSON.stringify(posted));
    assert.match(fail, /📚/);
    assert.ok(!/run the same file/i.test(fail), fail);
  } finally { await ctx.srv.stop(); }
});

test('R6 /extract re-run with the file attached tries a FAILED file again, once per re-run, and never a read that succeeded', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx; const f = md(); board.files.set(f.meta.id, Buffer.from(f.bytes));
    await post(srv.baseUrl, 'owner', '/extract --graph', [f.meta]); await ctx.makeIntake().tick();
    for (const s of ctx.extractor.states.values()) s.outcome = 'failed';
    board.files.set('a2.md', Buffer.from(f.bytes));
    await post(srv.baseUrl, 'owner', '/extract re-run --graph', [{ ...f.meta, id: 'a2.md' }]); const t = await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 2, JSON.stringify(t.files));
    assert.equal(t.files[0].outcome, 'complete');
    board.files.set('a3.md', Buffer.from(f.bytes));
    await post(srv.baseUrl, 'owner', '/extract re-run --graph', [{ ...f.meta, id: 'a3.md' }]); const t2 = await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 2, 'a completed re-run is not run again');
    assert.match(t2.files[0].skipped ?? '', /known: complete/);
  } finally { await ctx.srv.stop(); }
});

test('R7 a file whose CONVERTED text is past the limit is refused before any model call', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r7-'));
  try {
    const file = path.join(dir, 'x.pdf'); fs.writeFileSync(file, '%PDF-1.4 fake');
    const ex = fakeExtractor();
    const long = 'A sentence of converted text.\n'.repeat(200);
    await assert.rejects(extractFile({ file, extractor: ex, sourcesDir: path.join(dir, 's'), modelKey: 'm', prompt: 'p', askedIn: 'post-1',
      exec: () => long, maxTextBytes: 1000 }), /too long/i);
    assert.equal(ex.shared.runs, 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('R3b a text file listed past the page limit is never downloaded (the size check comes before the fetch)', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    await post(srv.baseUrl, 'owner', '/extract --graph', [{ id: 'big.md', name: 'big.md', mime: 'text/markdown', size: MAX_TEXT_BYTES + 1 }]);
    await ctx.makeIntake().tick();
    assert.deepEqual(board.fileGets, []);
    assert.ok(posted.some((b) => /too big/i.test(b)), JSON.stringify(posted));
  } finally { await ctx.srv.stop(); }
});

test('R8 after a re-run saved the file, a plain /extract on it says it was already read, never that nothing was saved', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx; const f = md(); const again = async (id, body) => { board.files.set(id, Buffer.from(f.bytes)); await post(srv.baseUrl, 'owner', body, [{ ...f.meta, id }]); return ctx.makeIntake().tick(); };
    await again('a1.md', '/extract --graph');
    for (const s of ctx.extractor.states.values()) s.outcome = 'failed';
    await again('a2.md', '/extract re-run --graph');
    const n = posted.length;
    await again('a3.md', '/extract --graph');
    const said = posted.slice(n).join('\n');
    assert.ok(!/nothing was saved/i.test(said), said);
    assert.match(said, /already read this file/i);
    assert.equal(ctx.extractor.shared.runs, 2);
  } finally { await ctx.srv.stop(); }
});

// #2296 slice 3 — an attached file is named by its OWN cleaned name, never by its raw poster text; the id still fetches it,
// names its temp copy and keys its job.
test('S1 safeFileName: a normal name is kept, a missing or numberless name falls back to the id, and a hostile name is cleaned short', () => {
  assert.equal(safeFileName({ id: 'a1.md', name: 'reading notes (draft).md' }), 'reading notes (draft).md');
  assert.equal(safeFileName({ id: 'a1.md' }), 'a1.md', 'a missing name falls back to the id');
  assert.equal(safeFileName({ id: 'a1.md', name: 42 }), 'a1.md', 'a non-string name falls back to the id');
  assert.equal(safeFileName({ id: 'a1.md', name: '@@@' }), 'a1.md', 'a name with no letter or digit falls back to the id');
  assert.equal(safeFileName({ id: 'a1.md', name: '../../etc/report.md' }), 'report.md', 'only the part after the last separator is kept');
  assert.equal(safeFileName({ id: 'a1.md', name: '  a   b  .md ' }), 'a b .md', 'space runs collapse and the ends trim');
  const raw = `../@ada#12\`\n\u0007 ${'x'.repeat(300)}.md`;
  const got = safeFileName({ id: 'h1.md', name: raw });
  assert.ok(got.length <= MAX_FILE_NAME_CHARS, `at most ${MAX_FILE_NAME_CHARS} characters: ${got.length}`);
  assert.ok(got.endsWith('.md'), `the file extension is kept: ${got}`);
  assert.ok(!got.includes('@') && !got.includes('#') && !got.includes('`') && !/[\n\r\u0007]/.test(got), `no raw characters survive: ${JSON.stringify(got)}`);
  // #2296 slice 3 — NFC first composes a decomposed letter, and keeping combining marks leaves a mark-heavy script whole.
  assert.equal(safeFileName({ id: 'a1.md', name: 'résumé.md'.normalize('NFD') }), 'résumé.md', 'a decomposed name comes out composed');
  assert.equal(safeFileName({ id: 'h1.md', name: 'हिन्दी नोट.md' }), 'हिन्दी नोट.md', 'a script that writes its vowels as marks is kept whole');
  assert.equal(safeFileName({ id: 'c1.md', name: '\u0301\u0302\u0303' }), 'c1.md', 'a name of combining marks only has no letter or digit, so it falls back to the id');
});

test('S2 an attached file is named by its cleaned name in the started message, the finished message and the card title', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board, state } = ctx;
    const NAME = 'synthetic reading notes (draft).md';
    board.files.set('n1.md', Buffer.from(TALK));
    await post(srv.baseUrl, 'owner', '/extract', [{ id: 'n1.md', name: NAME, mime: 'text/markdown', size: Buffer.byteLength(TALK) }]);
    const t = await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 1, 'one run');
    const [card] = await allCards(srv.baseUrl);
    assert.ok(card, 'one card');
    const shown = `\`${NAME}\``;
    const start = posted.find((b) => /extraction started/.test(b));
    const finish = posted.find((b) => /extraction finished/.test(b));
    assert.ok(start && start.includes(shown), `the started message names the file: ${start}`);
    assert.ok(finish && finish.includes(shown), `the finished message names the file: ${finish}`);
    assert.ok(card.title.includes(shown), `the card title names the file: ${card.title}`);
    assert.ok(!card.title.includes('`n1.md`'), 'the displayed name is the cleaned name, not the id');
    assert.equal(t.files[0].attachment, 'n1.md', 'the summary still keys the file by its id');
    assert.equal(state().pendingCards ?? undefined, undefined);
  } finally { await ctx.srv.stop(); }
});

test('S3 a hostile attachment name is cleaned in the room, and neither it nor its raw text reaches the model request or the temp path', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    const RAW = `../@ada#12\`\n\u0007 ${'x'.repeat(300)}`;
    const attachment = { id: 'h1.md', name: `${RAW} secrets.md`, mime: 'text/markdown', size: Buffer.byteLength(TALK) };
    board.files.set('h1.md', Buffer.from(TALK));
    // the temp copy is removed after the run, so it is captured while extractor.run is running
    const before = new Set(fs.readdirSync(os.tmpdir()));
    const seenTemps = [];
    const baseRun = ctx.extractor.run.bind(ctx.extractor);
    ctx.extractor.run = async (args) => {
      for (const d of fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('extract-attachment-') && !before.has(n))) {
        for (const entry of fs.readdirSync(path.join(os.tmpdir(), d))) seenTemps.push(entry);
      }
      return baseRun(args);
    };
    await post(srv.baseUrl, 'owner', '/extract', [attachment]);
    await ctx.makeIntake().tick();
    const cleaned = safeFileName(attachment);
    const ran = [...ctx.extractor.states.values()][0];
    assert.ok(ran, 'the file was read');
    const request = JSON.stringify(ran.source);
    assert.ok(!request.includes(cleaned), `the cleaned name is not sent to the model: ${request.slice(0, 160)}`);
    assert.ok(!request.includes('@ada') && !request.includes('#12'), 'no raw name text in the model request');
    assert.deepEqual(seenTemps, ['h1.md'], 'the temp copy is named by the id, never by the name');
    assert.ok(posted.some((b) => b.includes(`\`${cleaned}\``)), `the room shows the cleaned name: ${JSON.stringify(posted)}`);
    assert.ok(!posted.some((b) => b.includes('@ada') || b.includes('#12')), 'the raw name never reaches the room');
  } finally { await ctx.srv.stop(); }
});

test('S4 two attached files with the same name in one post are told apart by their ids', async () => {
  const ctx = await setup();
  try {
    const { srv, posted, board } = ctx;
    const NAME = 'shared name.md';
    const one = 'The first file is about the weekly review and how it is kept short.\n';
    const two = 'The second file is about release notes and their audience.\n';
    board.files.set('a1.md', Buffer.from(one)); board.files.set('b2.md', Buffer.from(two));
    await post(srv.baseUrl, 'owner', '/extract', [
      { id: 'a1.md', name: NAME, mime: 'text/markdown', size: Buffer.byteLength(one) },
      { id: 'b2.md', name: NAME, mime: 'text/markdown', size: Buffer.byteLength(two) },
    ]);
    const t = await ctx.makeIntake().tick();
    assert.equal(ctx.extractor.shared.runs, 2, JSON.stringify(t.files));
    const cards = await allCards(srv.baseUrl);
    assert.equal(cards.length, 2, 'two cards, one per file');
    const titles = cards.map((c) => c.title).join(' | ');
    assert.ok(cards.some((c) => c.title.includes('`shared name.md` (a1.md)')), titles);
    assert.ok(cards.some((c) => c.title.includes('`shared name.md` (b2.md)')), titles);
    const starts = posted.filter((b) => /extraction started/.test(b));
    assert.ok(starts.some((b) => b.includes('`shared name.md` (a1.md)')), JSON.stringify(starts));
    assert.ok(starts.some((b) => b.includes('`shared name.md` (b2.md)')), JSON.stringify(starts));
  } finally { await ctx.srv.stop(); }
});
