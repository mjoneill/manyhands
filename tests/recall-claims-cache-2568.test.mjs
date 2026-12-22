// #2568 — recall read EVERY extracted claim on every eligible post: ~11k rows, ~4.5 s against a 5 s limit, so under load
// nearly every post timed out and nobody was told. Two parts: (1) the claims are kept, and re-read only when a cheap
// version (the extraction reports: a run's claims become visible in the same update that writes its report) changes; a
// read that runs past the deadline is not thrown away, it fills the cache for the next post. (2) While recall is failing,
// the post's own `recall` field (where an offer would have appeared) says so in words and numbers; a post where nothing
// matched still carries nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRecallEngine, createRecallQueue, createOfferProjection, createRecallHook } from '../core/knowledge-recall.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'recall2568-'));
const CFG = { ok: true, minScore: 0.62, maxItems: 2, quietPosts: 20, minChars: 80, deadlineMs: 300 };
const lit = (v) => ({ type: 'literal', value: String(v) });
const iri = (v) => ({ type: 'uri', value: v });
const row = (gist, src) => ({ a: iri(`https://scrumboard.local/assertion/${crypto.randomUUID()}`), gist: lit(gist), span: lit(gist), r: iri(`https://scrumboard.local/run/${src}`),
  src: iri(`https://scrumboard.local/source/${src}`), name: lit(src), url: lit(`https://example.com/${src}`), at: lit('2026-12-01T00:00:00Z') });
const AX = ['kiwi', 'melon', 'plum'];
const vec = (t) => { const s = String(t).toLowerCase(); const v = AX.map((w) => (s.includes(w) ? 1 : 0)); return v.some(Boolean) ? [...v, 0] : [0, 0, 0, 1]; };
const embed = async (texts) => texts.map(vec);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function engine(dir, { rows, version, delayMs = 0, config = CFG }) {
  const reads = { n: 0 };
  const e = createRecallEngine({
    readConfig: () => config, queryClaims: async () => { reads.n++; if (delayMs) await sleep(delayMs); return rows(); },
    ...(version ? { claimsVersion: async () => version() } : {}),
    embed, model: 'fake', indexFile: path.join(dir, 'recall-index.jsonl'), maxEmbed: 50, maxEmbedChars: 60000, log: () => {},
  });
  return { e, reads };
}
const TEXT = 'kiwi '.repeat(30);

test('#2568 K1 two posts in a row with no new extraction cost ONE claims read', async (t) => {
  const d = tmp(); t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const { e, reads } = engine(d, { rows: () => [row('kiwi', 'SK')], version: () => 'v1' });
  assert.equal((await e.recall(TEXT)).available, true);
  assert.equal((await e.recall(TEXT)).available, true);
  assert.equal(reads.n, 1, `claims were read ${reads.n} times for two posts`);
});

test('#2568 K2 a new extraction (the version moves) is read, and its claim is offered', async (t) => {
  const d = tmp(); t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  let v = 'v1'; let rows = [row('kiwi', 'SK')];
  const { e, reads } = engine(d, { rows: () => rows, version: () => v });
  await e.recall(TEXT);
  rows = [...rows, row('plum', 'SP')]; v = 'v2';
  const r = await e.recall('plum '.repeat(30));
  assert.equal(reads.n, 2, 'a moved version is a re-read');
  assert.ok(r.items.some((i) => i.source.title === 'SP'), `the new source is offered (${JSON.stringify(r.items.map((i) => i.source.title))})`);
});

test('#2568 K3 a claims read that runs past the deadline fails THAT post, and fills the cache for the next one', async (t) => {
  const d = tmp(); t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const { e, reads } = engine(d, { rows: () => [row('kiwi', 'SK')], version: () => 'v1', delayMs: 500 });
  const first = await e.recall(TEXT);
  assert.equal(first.available, false, 'the first post could not be answered in time');
  await sleep(400);   // the read finishes after the deadline
  const second = await e.recall(TEXT);
  assert.equal(second.available, true, `the second post is answered from the finished read (${JSON.stringify(second).slice(0, 160)})`);
  assert.equal(reads.n, 1, 'and no second read was started');
});

test('#2568 K4 when the version cannot be read, a cached read is still used', async (t) => {
  const d = tmp(); t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  let fail = false;
  const { e, reads } = engine(d, { rows: () => [row('kiwi', 'SK')], version: () => { if (fail) throw new Error('executor 503'); return 'v1'; } });
  await e.recall(TEXT);
  fail = true;
  assert.equal((await e.recall(TEXT)).available, true);
  assert.equal(reads.n, 1);
});

test('#2568 K5 CONTROL: with no version reader the engine reads the claims on every post, as before', async (t) => {
  const d = tmp(); t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  const { e, reads } = engine(d, { rows: () => [row('kiwi', 'SK')] });
  await e.recall(TEXT); await e.recall(TEXT);
  assert.equal(reads.n, 2);
});

// ── part 2: the wake says recall is failing ─────────────────────────────────────────────────────────────────────────
function hook(dir, engineOpts) {
  const { e } = engine(dir, engineOpts);
  const queue = createRecallQueue({ file: path.join(dir, 'recall-queue.json') }); queue.load();
  const projection = createOfferProjection({ file: path.join(dir, 'recall-offers.json') });
  const texts = new Map(); const unreadable = new Set();
  const h = createRecallHook({ engine: e, queue, projection, ready: () => projection.ensure(async () => new Map()), readConfig: () => CFG,
    readPostText: async (id) => { if (unreadable.has(id)) throw new Error('the post could not be read'); return texts.get(id) ?? null; }, writeOffers: async (id, seq, items) => ({ ok: true, items }), log: () => {} });
  const post = async (id, seq, text) => { texts.set(id, text); h.afterPost({ id, seq, text }); await h.idle(); };
  const shown = (id) => projection.publicOf(id) ?? queue.unavailableOf(id);
  return { post, shown, unreadable };
}

test('#2568 W1 while recall is failing, each failed post says how many posts in a row have failed, since when, and when the last offer was', async (t) => {
  const d = tmp(); t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  let down = false;
  const h = hook(d, { rows: () => { if (down) throw new Error('the executor answered 503'); return [row('kiwi', 'SK')]; } });
  await h.post('p1', 1, TEXT);
  assert.ok(h.shown('p1')?.items?.length, 'precondition: p1 got an offer');
  down = true;
  await h.post('p2', 2, 'melon '.repeat(30));
  await h.post('p3', 3, 'melon '.repeat(30));
  const s = h.shown('p3');
  assert.equal(typeof s?.unavailable, 'string', JSON.stringify(s));
  assert.equal(typeof s.failing, 'string', `the failed post carries a line about the streak (${JSON.stringify(s)})`);
  assert.match(s.failing, /\b2\b/, 'it counts the posts that failed in a row');
  assert.match(s.failing, /since \d{4}-\d\d-\d\dT\d\d:\d\d/, 'it says since when');
  assert.match(s.failing, /last offer .*\d{4}-\d\d-\d\dT\d\d:\d\d/, 'it says when the last offer was');
});

test('#2568 W2 a post where nothing matched carries nothing, even right after failures', async (t) => {
  const d = tmp(); t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  let down = true;
  const h = hook(d, { rows: () => { if (down) throw new Error('the executor answered 503'); return [row('kiwi', 'SK')]; } });
  await h.post('p1', 1, 'melon '.repeat(30));
  down = false;
  await h.post('p2', 2, 'melon '.repeat(30));
  assert.equal(h.shown('p2'), undefined, `nothing matched: no recall field (${JSON.stringify(h.shown('p2'))})`);
});

// ── a guest seat's wake: it reads only what the wake text carries ──────────────────────────────────────────────────
import { buildMessages } from '../core/guest-loop.mjs';
const AGENT = { seatKey: 'gizmo', name: 'Gizmo', systemPrompt: 'Be brief.', model: { model: 'm', protocol: 'ollama-native', baseUrl: 'http://x' } };
const text = (msgs) => msgs.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
const LINE = 'recall is failing: 54 posts in a row have not been answered since 2026-12-22T15:00:00Z; the last offer was at 2026-12-22T14:51:31Z';

test('#2568 G1 a guest woken by posts while recall is failing reads the failing line once, after the posts', () => {
  const wake = { kind: 'channel', id: 'w', posts: [
    { id: 'p1', author: 'bo', body: 'first', createdAt: 't1', recall: { failing: LINE.replace('54', '53') } },
    { id: 'p2', author: 'bo', body: 'second', createdAt: 't2', recall: { failing: LINE } }], messageIds: ['p1', 'p2'], deliveries: [] };
  const t = text(buildMessages({ agent: AGENT, wake }));
  assert.ok(t.includes(LINE), 'the newest post\'s line is in the wake');
  assert.equal(t.split('recall is failing').length - 1, 1, 'once, not once per post');
});

test('#2568 G2 CONTROL: a guest woken by posts with no failing line reads no recall line', () => {
  const wake = { kind: 'channel', id: 'w', posts: [{ id: 'p1', author: 'bo', body: 'first', createdAt: 't1' }], messageIds: ['p1'], deliveries: [] };
  assert.ok(!text(buildMessages({ agent: AGENT, wake })).includes('recall is failing'));
});

test('#2568 W3 once recall works again, the failed posts before it stop saying recall is failing', async (t) => {
  const d = tmp(); t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  let down = true;
  const h = hook(d, { rows: () => { if (down) throw new Error('the executor answered 503'); return [row('kiwi', 'SK')]; } });
  await h.post('p1', 1, 'melon '.repeat(30));
  assert.equal(typeof h.shown('p1')?.failing, 'string', 'precondition: p1 carries the line while failing');
  h.unreadable.add('p1');   // its retry fails, so p1 itself stays unanswered
  down = false;
  await h.post('p2', 2, TEXT);
  assert.equal(h.shown('p1')?.failing, undefined, `p1 no longer says recall is failing (${JSON.stringify(h.shown('p1'))})`);
  assert.equal(typeof h.shown('p1')?.unavailable, 'string', 'it still says it could not be answered');
});
