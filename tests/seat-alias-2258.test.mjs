/**
 * #2258 — A SEAT RENAMED KEEPS ITS HISTORY. A seat's key is the author every post carries, so a seat whose key changes
 * (`lodger` → `marmalade` here; on the live board one resident's key no longer matches the name the room calls it) would
 * split in two: its old posts under the old key, its new ones under the new. The roster already lets a seat list
 * `aliases` (core/identity.mjs, core/people.mjs), and the person graph already resolved through them. Nothing else did:
 * the author filter, the mentions filter, the mention parser, a post written under the old key, and the name the page
 * shows for an old post all read the key alone.
 *
 * The switch these rows model: a roster where `lodger` is a seat, posts written under it, then the roster changed to
 * `marmalade` with `aliases: ["lodger"]` (the server re-reads the roster file when it changes).
 *
 *   A1  the roster served carries the aliases, and the old key is no longer a seat of its own
 *   A2  `author=marmalade` returns the posts written as `lodger`, and `author=lodger` returns the same posts
 *   A3  `mentions_me=marmalade` returns an old ask that named `@lodger`
 *   A4  a new post naming `@lodger` records the mention as `marmalade` (it still reaches the seat; no silent drop)
 *   A5  a post written as `lodger` after the switch (a runner not yet moved) is stored as `marmalade`
 *   A6  the page's identity for an old post's author is the seat: key `marmalade`, its name and glyph
 *   A7  an agent record may carry aliases; one that names another seat's key, or is not a key, is refused
 *   A8  A2 and A3 with the conversations unit ON (a real executor), the targeted graph read production answers from
 *   A9  a post read (the list and one post) serves an old post under the seat's key now, the key as written kept beside it,
 *       and an old mention of the old key as the new key: one author for the seat's whole history, on every reader
 *   A10 a memory owned under the old key is the seat's: listed and ASSEMBLED for the new key (what a runner reads at every
 *       wake), so a renamed seat does not wake without its memories
 *
 * Must-fail control: A2–A10 are RED on main 18a334fa (A7 accepts the agent and drops its aliases). A1 passes there: the
 * roster file's aliases already reached the served roster; it guards that they keep doing so.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { configureIdentities, identityOf } from '../core/identity.mjs';

const ROSTER_FILE = path.join(os.tmpdir(), `seat-alias-2258-${process.pid}.json`);
after(() => { try { fs.unlinkSync(ROSTER_FILE); } catch { /* gone */ } });
const BEFORE = { seats: {
  ada: { name: 'Ada', glyph: 'a', color: '#7cc4a0' },
  lodger: { name: 'Marmalade', glyph: 'm', color: '#c2a057' },
  board: { name: 'Board', glyph: 'o', color: '#8899aa', kind: 'system' },
} };
const AFTER = { seats: {
  ada: BEFORE.seats.ada,
  marmalade: { name: 'Marmalade', glyph: 'm', color: '#c2a057', aliases: ['lodger'] },
  board: BEFORE.seats.board,
} };
/** Write the roster so the server sees a CHANGED file (its cache is keyed on mtime and size). */
function writeRoster(r) {
  fs.writeFileSync(ROSTER_FILE, JSON.stringify(r));
  const t = new Date(Date.now() + Math.floor(Math.random() * 1000) + 2000);
  fs.utimesSync(ROSTER_FILE, t, t);
}
const env = { SCRUM_ROSTER_FILE: ROSTER_FILE };
const api = async (base, method, p, body) => {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const list = (b) => (Array.isArray(b) ? b : b?.conversations ?? []);
const ids = (b) => list(b).map((c) => c.id).sort();

const T0 = Date.now() - 3600_000;
const iso = (i) => new Date(T0 + i * 60_000).toISOString();
const OLD = [
  { id: 'song', body: 'a sea shanty for the crew', author: 'lodger', attachedTo: null, createdAt: iso(0), mentions: [] },
  { id: 'ask', body: '@lodger sing us one more', author: 'ada', attachedTo: null, createdAt: iso(1), mentions: ['lodger'] },
  { id: 'other', body: 'a line from ada', author: 'ada', attachedTo: null, createdAt: iso(2), mentions: [] },
];

async function switchedServer(extra = {}) {
  writeRoster(AFTER);
  return startRestServer({ board: makeBoardFixture({ cards: [], conversations: OLD.map((c) => ({ ...c })) }), env: { ...env, ...extra } });
}

test('A1 the served roster carries the seat\'s aliases, and the old key is not a seat of its own', async () => {
  const s = await switchedServer();
  try {
    const r = await api(s.baseUrl, 'GET', '/api/roster');
    const seats = r.body.seats || r.body;
    assert.deepEqual(seats.marmalade?.aliases, ['lodger'], JSON.stringify(seats.marmalade));
    assert.equal(seats.lodger, undefined, 'the old key is still a seat');
  } finally { await s.stop(); }
});

test('A2 author=<new key> returns the posts written under the old key; author=<old key> returns the same posts', async () => {
  const s = await switchedServer();
  try {
    const now = await api(s.baseUrl, 'GET', '/api/conversations?author=marmalade');
    assert.equal(now.status, 200);
    assert.deepEqual(ids(now.body), ['song'], `author=marmalade: ${JSON.stringify(ids(now.body))}`);
    const was = await api(s.baseUrl, 'GET', '/api/conversations?author=lodger');
    assert.deepEqual(ids(was.body), ['song'], `author=lodger: ${JSON.stringify(ids(was.body))}`);
  } finally { await s.stop(); }
});

test('A3 mentions_me=<new key> returns an old ask that named the old key', async () => {
  const s = await switchedServer();
  try {
    const r = await api(s.baseUrl, 'GET', '/api/conversations?mentions_me=marmalade');
    assert.deepEqual(ids(r.body), ['ask'], JSON.stringify(ids(r.body)));
  } finally { await s.stop(); }
});

test('A4 a new post naming @<old key> records the mention as the new key; @<new key> and the display name do too', async () => {
  const s = await switchedServer();
  try {
    for (const body of ['@lodger one more?', '@marmalade one more?', '@Marmalade one more?']) {
      const r = await api(s.baseUrl, 'POST', '/api/conversations', { author: 'ada', body });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.deepEqual(r.body.mentions, ['marmalade'], `${body} → ${JSON.stringify(r.body.mentions)}`);
    }
  } finally { await s.stop(); }
});

test('A5 a post written under the old key after the switch is stored under the new key', async () => {
  const s = await switchedServer();
  try {
    const r = await api(s.baseUrl, 'POST', '/api/conversations', { author: 'lodger', body: 'a runner not yet moved' });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.author, 'marmalade');
    const back = await api(s.baseUrl, 'GET', `/api/conversations/${r.body.id}`);
    assert.equal(back.body.author, 'marmalade');
  } finally { await s.stop(); }
});

test('A6 the page\'s identity for an old post\'s author is the seat it belongs to now', () => {
  configureIdentities(AFTER.seats);
  try {
    const who = identityOf('lodger');
    assert.equal(who.key, 'marmalade');
    assert.equal(who.name, 'Marmalade');
    assert.equal(who.glyph, 'm');
    assert.equal(identityOf('LODGER').key, 'marmalade', 'case-insensitive, as keys are');
    assert.equal(identityOf('stranger').key, 'stranger', 'control: an unknown author stays unknown');
  } finally { configureIdentities(null); }
});

test('A7 an agent record may carry aliases; an alias that is another seat\'s key, or not a key at all, is refused', async () => {
  writeRoster(BEFORE);
  const s = await startRestServer({ board: makeBoardFixture({ cards: [], conversations: [] }), env });
  const agent = (seatKey, aliases) => ({ seatKey, name: 'Chorizo', emoji: 'c', aliases, prompt: 'You are a test seat.', model: { model: 'fake', protocol: 'ollama-native' }, by: 'ada' });
  try {
    const bad1 = await api(s.baseUrl, 'POST', '/api/agents', agent('chorizo', ['ada']));
    assert.equal(bad1.status, 400, `an alias naming the seat ada was accepted: ${JSON.stringify(bad1.body)}`);
    const bad2 = await api(s.baseUrl, 'POST', '/api/agents', agent('chorizo', ['Not A Key!']));
    assert.equal(bad2.status, 400, `a malformed alias was accepted: ${JSON.stringify(bad2.body)}`);
    const ok = await api(s.baseUrl, 'POST', '/api/agents', agent('chorizo', ['guestly']));
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.deepEqual(ok.body.aliases, ['guestly']);
    const r = await api(s.baseUrl, 'GET', '/api/roster');
    assert.deepEqual((r.body.seats || r.body).chorizo?.aliases, ['guestly'], 'the roster does not carry the agent\'s aliases');
    const p = await api(s.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@guestly hello' });
    assert.deepEqual(p.body.mentions, ['chorizo']);
    const patched = await api(s.baseUrl, 'PATCH', '/api/agents/chorizo', { aliases: ['lodger'], by: 'ada' });
    assert.equal(patched.status, 400, `an alias naming the seat lodger was accepted on PATCH: ${JSON.stringify(patched.body)}`);
  } finally { await s.stop(); }
});

test('A9 a post read serves an old post under the seat\'s key now, keeps the key as written beside it, and maps an old mention', async () => {
  const s = await switchedServer();
  try {
    const one = await api(s.baseUrl, 'GET', '/api/conversations/song');
    assert.equal(one.body.author, 'marmalade', JSON.stringify(one.body));
    assert.equal(one.body.authorAsWritten, 'lodger');
    const all = list((await api(s.baseUrl, 'GET', '/api/conversations')).body);
    const byId = Object.fromEntries(all.map((c) => [c.id, c]));
    assert.equal(byId.song.author, 'marmalade');
    assert.deepEqual(byId.ask.mentions, ['marmalade'], JSON.stringify(byId.ask));
    assert.equal(byId.other.author, 'ada', 'control: another seat\'s post is served as stored');
    assert.equal(byId.other.authorAsWritten, undefined);
  } finally { await s.stop(); }
});

test('A10 a memory owned under the old key is listed and assembled for the new key: a renamed seat wakes with its memories', async () => {
  writeRoster(BEFORE);
  const s = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }), env });
  try {
    const m = await api(s.baseUrl, 'POST', '/api/memories', { title: 'the crew likes shanties', body: 'sing the long one on Fridays', owner: 'lodger', tags: ['agent-memory'], priority: 'p1' });
    assert.equal(m.status, 201, JSON.stringify(m.body));
    await api(s.baseUrl, 'POST', '/api/memories', { title: 'not hers', body: 'ada only', owner: 'ada', tags: ['agent-memory'] });
    writeRoster(AFTER);
    const listed = await api(s.baseUrl, 'GET', '/api/memories?owner=marmalade');
    assert.deepEqual(listed.body.memories.map((x) => x.title), ['the crew likes shanties'], JSON.stringify(listed.body));
    assert.equal(listed.body.memories[0].owner, 'marmalade');
    assert.equal(listed.body.memories[0].ownerAsWritten, 'lodger');
    const woke = await api(s.baseUrl, 'GET', '/api/memories/assemble?owner=marmalade&budget=4096&tag=agent-memory');
    assert.equal(woke.status, 200, JSON.stringify(woke.body));
    assert.match(JSON.stringify(woke.body), /sing the long one on Fridays/, `assembled for the new key: ${JSON.stringify(woke.body).slice(0, 300)}`);
    assert.doesNotMatch(JSON.stringify(woke.body), /ada only/, 'control: another seat\'s memory');
  } finally { await s.stop(); }
});

// ── A8: the conversations unit ON, as production runs ───────────────────────────────────────────────────────────────────────
// With the unit on, `?author=&limit=` and `?mentions_me=&limit=` are answered by the targeted graph read (server.js
// targetedPosts), a SPARQL match on the author IRI and the mention literal. A real executor; without a python with pyoxigraph
// the row is SKIPPED, and a skip is NOT a pass.
const UNIT_SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
test('A8 unit ON: posts written under the old key before the switch are found by the new key, on the targeted and the bulk path', { skip: UNIT_SKIP }, async () => {
  const DSID = 'seat-alias-2258';
  const store = tmpStore('alias-2258-');
  const exec = await startExecutor({ store, datasetId: DSID, create: true });
  writeRoster(BEFORE);
  const s = await startRestServer({ board: makeBoardFixture({ cards: [], postSeqEpoch: '11111111-2222-4333-8444-555555555555', nextPostSeq: 1 }),
    env: { ...env, SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1' } });
  try {
    const song = await api(s.baseUrl, 'POST', '/api/conversations', { author: 'lodger', body: 'a sea shanty for the crew' });
    const ask = await api(s.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: '@lodger sing us one more' });
    await api(s.baseUrl, 'POST', '/api/conversations', { author: 'ada', body: 'a line from ada' });
    assert.equal(song.body.author, 'lodger', 'CONTROL: before the switch the post is written under the old key');
    assert.deepEqual(ask.body.mentions, ['lodger'], 'CONTROL: before the switch the mention is the old key');
    writeRoster(AFTER);
    for (const shape of ['&limit=50', '']) {
      const a = await api(s.baseUrl, 'GET', `/api/conversations?author=marmalade${shape}`);
      assert.equal(a.status, 200, JSON.stringify(a.body));
      assert.deepEqual(ids(a.body), [song.body.id], `author=marmalade${shape}: ${JSON.stringify(ids(a.body))}`);
      const m = await api(s.baseUrl, 'GET', `/api/conversations?mentions_me=marmalade${shape}`);
      assert.deepEqual(ids(m.body), [ask.body.id], `mentions_me=marmalade${shape}: ${JSON.stringify(ids(m.body))}`);
    }
  } finally { await s.stop(); await killExecutor(exec); fs.rmSync(store, { recursive: true, force: true }); }
});
