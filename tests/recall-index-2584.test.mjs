/**
 * #2584 — the recall index must survive its own size. At 11,429 claims the file passed the longest string node can
 * build (0x1fffffe8 characters), load() threw, the catch treated that as "no file", and the next batch overwrote it:
 * every restart wiped the index. No 537 MB file here: the fs is wrapped so a WHOLE-FILE read or write of the index
 * throws exactly what node threw, which is what a file past the limit does.
 *
 *   I1  the index is read in pieces: with whole-file reads refused, a new engine still loads every row (embeds nothing)
 *   I2  the index is rewritten in pieces: with whole-file writes refused, a new generation is still persisted, and no
 *       single write is larger than the piece size
 *   I3  rows are stored compactly (the float32 bytes as base64), smaller than the text form, and read back exactly
 *   I4  a file in today's text format still loads: the rows written before this change are kept, not re-embedded
 *   I5  a file that exists and cannot be read is never overwritten: it is moved aside, and recall says so
 *   I6  "nothing matched" is never said for a mostly empty index: a decided post records what was searched, and the
 *       post's recall says "searched N of M"
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRecallEngine, createRecallQueue, createOfferProjection, createRecallHook } from '../core/knowledge-recall.mjs';
import { buildMessages } from '../core/guest-loop.mjs';
const AGENT = { seatKey: 'gizmo', name: 'Gizmo', systemPrompt: 'Be brief.', model: { model: 'm', protocol: 'ollama-native', baseUrl: 'http://x' } };
const text = (msgs) => msgs.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'recall2584-'));
const GOOD = { minScore: 0.62, maxItems: 2, quietPosts: 20, minChars: 80, deadlineMs: 5000 };
const DIMS = 16;
const vec = (t) => { const h = crypto.createHash('sha256').update(String(t)).digest(); return Array.from({ length: DIMS }, (_, i) => (h[i] - 128) / 128); };
const lit = (v) => ({ type: 'literal', value: String(v) });
const iri = (v) => ({ type: 'uri', value: v });
function claimRow(n) {
  return {
    a: iri(`https://scrumboard.local/assertion/a${n}`), gist: lit(`gist number ${n}`), span: lit(`quote ${n}`),
    r: iri(`https://scrumboard.local/run/run-${n}`), src: iri(`https://scrumboard.local/source/s${n}`),
    name: lit(`Source ${n}`), url: lit(`https://example.com/${n}`), rat: lit('2026-12-01T00:00:00Z'),
  };
}
/** base64 float32 bytes → numbers (a small Buffer shares a pooled ArrayBuffer: copy the bytes, never read .buffer). */
const f32 = (b64) => { const b = Buffer.from(b64, 'base64'); const out = new Float32Array(b.byteLength / 4); new Uint8Array(out.buffer).set(b); return out; };
const rows = (n) => Array.from({ length: n }, (_, i) => claimRow(i));
function fakeEmbed() {
  const calls = [];
  const f = async (texts) => { calls.push(texts.length); return texts.map(vec); };
  f.calls = calls;
  return f;
}
const TOO_LONG = 'Cannot create a string longer than 0x1fffffe8 characters';
/** fs with whole-file reads and writes of the index refused, as for a file past node's string limit. */
function bigFileFs(indexFile, { readError = TOO_LONG } = {}) {
  const writes = [];
  const w = {
    ...fs,
    readFileSync(p, ...a) { if (String(p) === indexFile) { const e = new Error(readError); e.code = 'ERR_STRING_TOO_LONG'; throw e; } return fs.readFileSync(p, ...a); },
    writeFileSync(p, data, ...a) { if (String(p).startsWith(indexFile)) throw new Error(`whole-file write of the index (${String(data).length} chars)`); return fs.writeFileSync(p, data, ...a); },
    writeSync(fd, data, ...a) { writes.push(typeof data === 'string' ? data.length : data.byteLength); return fs.writeSync(fd, data, ...a); },
  };
  w.writes = writes;
  return w;
}
function engineOver(dir, claims, { embed = fakeEmbed(), maxEmbed = 50, model = 'fake', fsImpl = fs, indexChunkBytes, log = () => {} } = {}) {
  const e = createRecallEngine({
    readConfig: () => ({ ok: true, ...GOOD }), queryClaims: async () => claims, embed, model,
    indexFile: path.join(dir, 'recall-index.jsonl'), maxEmbed, maxEmbedChars: 60000, fsImpl, log,
    ...(indexChunkBytes ? { indexChunkBytes } : {}),
  });
  return { e, embed };
}

test('#2584 I1 the index is read in pieces: whole-file reads refused, a new engine still loads every row', async () => {
  const d = tmp();
  try {
    const claims = rows(12);
    await engineOver(d, claims).e.recall('gist number 3');
    const file = path.join(d, 'recall-index.jsonl');
    assert.ok(fs.statSync(file).size > 300, 'the index file holds the 12 rows');
    const logs = [];
    const two = engineOver(d, claims, { fsImpl: bigFileFs(file), indexChunkBytes: 97, log: (m) => logs.push(m) });
    const r = await two.e.recall('gist number 3');
    assert.deepEqual(r.searched, { claims: 12, embedded: 12, sources: 12 }, JSON.stringify(logs));
    assert.deepEqual(two.embed.calls, [1], 'only the query was embedded: every claim was read back from the file');
    assert.equal(logs.some((m) => /unreadable/.test(m)), false, logs.join('\n'));
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('#2584 I2 the index is rewritten in pieces: whole-file writes refused, a new generation is still persisted', async () => {
  const d = tmp();
  try {
    const claims = rows(12);
    const file = path.join(d, 'recall-index.jsonl');
    const f = bigFileFs(file);
    const logs = [];
    await engineOver(d, claims, { fsImpl: f, indexChunkBytes: 200, log: (m) => logs.push(m) }).e.recall('gist number 3');
    assert.equal(logs.some((m) => /not persisted/.test(m)), false, logs.join('\n'));
    assert.ok(fs.existsSync(file), 'the new generation was written');
    assert.ok(f.writes.length > 1, `written in more than one piece: ${f.writes}`);
    assert.ok(Math.max(...f.writes) <= 200 + 400, `no piece much larger than the piece size: ${f.writes}`);
    const back = engineOver(d, claims);
    const r = await back.e.recall('gist number 3');
    assert.equal(r.searched.embedded, 12);
    assert.deepEqual(back.embed.calls, [1], 'what was written in pieces reads back whole');
    assert.equal(fs.readdirSync(d).filter((n) => n.includes('.tmp-')).length, 0, 'no temp file left behind');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('#2584 I3 rows are stored compactly, smaller than the text form, and read back exactly', async () => {
  const d = tmp();
  try {
    const claims = rows(4);
    await engineOver(d, claims).e.recall('gist number 1');
    const lines = fs.readFileSync(path.join(d, 'recall-index.jsonl'), 'utf8').split('\n').filter(Boolean);
    const row = JSON.parse(lines[1]);
    assert.equal(row.vec, undefined, 'no text array of numbers');
    assert.equal(typeof row.v64, 'string');
    assert.equal(Buffer.from(row.v64, 'base64').byteLength, DIMS * 4);
    const got = f32(row.v64);
    const want = Float32Array.from(vec('gist number 0'));
    const idx = lines.slice(1).map((l) => JSON.parse(l)).find((x) => x.id.endsWith('/a0'));
    const got0 = f32(idx.v64);
    assert.deepEqual(Array.from(got0), Array.from(want), 'the float32 values come back exactly');
    assert.equal(got.length, DIMS);
    const textForm = JSON.stringify({ id: row.id, hash: row.hash, vec: Array.from(got, (x) => Number(x.toPrecision(7))) }).length;
    assert.ok(lines[1].length < textForm, `compact row ${lines[1].length} < text row ${textForm}`);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('#2584 I4 a file in today\'s text format still loads: its rows are kept, not re-embedded', async () => {
  const d = tmp();
  try {
    const claims = rows(3);
    const first = engineOver(d, claims);
    await first.e.recall('gist number 1');
    const file = path.join(d, 'recall-index.jsonl');
    // rewrite the file as the old format: vec as a text array
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const old = [lines[0], ...lines.slice(1).map((l) => {
      const r = JSON.parse(l);
      const v = Array.from(f32(r.v64), (x) => Number(x.toPrecision(7)));
      return JSON.stringify({ id: r.id, hash: r.hash, vec: v });
    })];
    fs.writeFileSync(file, `${old.join('\n')}\n`);
    const back = engineOver(d, claims);
    const r = await back.e.recall('gist number 1');
    assert.equal(r.searched.embedded, 3);
    assert.deepEqual(back.embed.calls, [1], 'the old-format rows were read, not re-embedded');
    assert.equal(r.items[0]?.why.gist, 'gist number 1', 'and they still match');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('#2584 I5 an index file that exists and cannot be read is never overwritten: moved aside, and recall says so', async () => {
  const d = tmp();
  try {
    const claims = rows(3);
    await engineOver(d, claims).e.recall('gist number 1');
    const file = path.join(d, 'recall-index.jsonl');
    const before = fs.readFileSync(file);
    const broken = { ...fs, openSync(p, ...a) { if (String(p) === file && (a[0] ?? 'r') === 'r') { const e = new Error('EIO: i/o error, read'); e.code = 'EIO'; throw e; } return fs.openSync(p, ...a); },
      readFileSync(p, ...a) { if (String(p) === file) { const e = new Error('EIO: i/o error, read'); e.code = 'EIO'; throw e; } return fs.readFileSync(p, ...a); } };
    const logs = [];
    const two = engineOver(d, claims, { fsImpl: broken, log: (m) => logs.push(m) });
    const r = await two.e.recall('gist number 1');
    assert.equal(r.available, true, 'recall still answers (it re-embeds)');
    const aside = fs.readdirSync(d).filter((n) => n.startsWith('recall-index.jsonl.unreadable-'));
    assert.equal(aside.length, 1, `the unreadable file was moved aside: ${fs.readdirSync(d)}`);
    assert.deepEqual(fs.readFileSync(path.join(d, aside[0])), before, 'byte for byte: nothing was overwritten');
    assert.ok(logs.some((m) => /moved aside/.test(m) && m.includes(aside[0])), logs.join('\n'));
    assert.match(r.index ?? '', /moved aside/, `the answer says so: ${JSON.stringify(r.index)}`);
    assert.match(r.index, /\(EIO\)/, 'it names the error code');
    assert.equal(r.index.includes(d), false, `and no path on this machine: ${r.index}`);
    // once every claim is embedded again, the note has served its purpose
    let last = r; for (let i = 0; i < 5 && last.partial !== false; i++) last = await two.e.recall('gist number 1');
    last = await two.e.recall('gist number 1');
    assert.equal(last.searched.embedded, 3);
    assert.equal(last.index, undefined, `rebuilt: no note (${last.index})`);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('#2584 I5b when the unreadable file cannot even be moved aside, it is left alone and nothing is written over it', async () => {
  const d = tmp();
  try {
    const claims = rows(3);
    await engineOver(d, claims).e.recall('gist number 1');
    const file = path.join(d, 'recall-index.jsonl');
    const before = fs.readFileSync(file);
    const stuck = { ...fs,
      openSync(p, ...a) { if (String(p) === file && (a[0] ?? 'r') === 'r') { const e = new Error('EIO'); e.code = 'EIO'; throw e; } return fs.openSync(p, ...a); },
      readFileSync(p, ...a) { if (String(p) === file) { const e = new Error('EIO'); e.code = 'EIO'; throw e; } return fs.readFileSync(p, ...a); },
      renameSync(a, b) { if (String(a) === file) { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; } return fs.renameSync(a, b); } };
    const logs = [];
    const r = await engineOver(d, claims, { fsImpl: stuck, log: (m) => logs.push(m) }).e.recall('gist number 1');
    assert.equal(r.available, true);
    assert.deepEqual(fs.readFileSync(file), before, 'the file is untouched');
    assert.match(r.index ?? '', /left alone/, JSON.stringify(r.index));
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('#2584 I5c a post decided while the index could not be read carries the note, and a guest wake prints it', async () => {
  const d = tmp();
  try {
    const queue = createRecallQueue({ file: path.join(d, 'q.json') }); queue.load();
    const note = 'the recall index could not be read (EIO); it was moved aside to recall-index.jsonl.unreadable-x and its claims are being embedded again';
    queue.decide('p1', { seq: 1, at: 'a', none: true, index: note });
    queue.decide('p2', { seq: 2, at: 'b', none: true });
    assert.deepEqual(queue.indexOf('p1'), { index: note });
    assert.equal(queue.indexOf('p2'), undefined);
    const wake = { kind: 'channel', id: 'w', posts: [{ id: 'p1', author: 'bo', body: 'x', createdAt: 't', recall: queue.indexOf('p1') }], messageIds: ['p1'], deliveries: [] };
    assert.equal(text(buildMessages({ agent: AGENT, wake })).split('moved aside to recall-index.jsonl.unreadable-x').length - 1, 1);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('#2584 I6 a post decided on a partly embedded index records what was searched, and its recall says "searched N of M"', async () => {
  const d = tmp();
  try {
    const claims = rows(10);
    const { e } = engineOver(d, claims, { maxEmbed: 2 });
    const queue = createRecallQueue({ file: path.join(d, 'q.json') }); queue.load();
    const projection = createOfferProjection({ file: path.join(d, 'o.json') });
    const hook = createRecallHook({ engine: e, queue, projection, ready: () => projection.ensure(async () => new Map()), readConfig: () => ({ ok: true, ...GOOD }),
      readPostText: async () => 'x', writeOffers: async (id, seq, items) => ({ ok: true, items }), log: () => {} });
    hook.afterPost({ id: 'p1', seq: 1, text: 'nothing like any gist at all, entirely unrelated words here' });
    await hook.idle();
    const raw = queue.raw('p1');
    assert.ok(raw, 'decided');
    assert.equal(raw.none, true);
    assert.deepEqual(raw.searched, { claims: 10, embedded: 2 }, JSON.stringify(raw));
    const s = queue.partialOf('p1');
    assert.match(s?.partial ?? '', /searched 2 of 10 claims/, JSON.stringify(s));
    // a guest seat that only reads its wake sees the line once
    const wake = { kind: 'channel', id: 'w', posts: [{ id: 'p1', author: 'bo', body: 'x', createdAt: 't', recall: s }], messageIds: ['p1'], deliveries: [] };
    const t = text(buildMessages({ agent: AGENT, wake }));
    assert.equal(t.split('searched 2 of 10 claims').length - 1, 1, t);
    // at 95% or more searched the counts are kept and the sentence is not shown (PO, 12-23)
    queue.decide('p95', { seq: 50, at: 'x', none: true, searched: { claims: 20, embedded: 19 } });
    assert.equal(queue.partialOf('p95'), undefined, '19 of 20 searched: no sentence');
    assert.deepEqual(queue.raw('p95').searched, { claims: 20, embedded: 19 }, 'but the counts are kept');
    queue.decide('p94', { seq: 51, at: 'x', none: true, searched: { claims: 100, embedded: 94 } });
    assert.match(queue.partialOf('p94')?.partial ?? '', /searched 94 of 100 claims/);
    // once every claim is embedded, a post decided then carries no line
    for (let i = 0; i < 6; i++) await e.recall('warm up');
    hook.afterPost({ id: 'p2', seq: 2, text: 'nothing like any gist at all, entirely unrelated words here' });
    await hook.idle();
    assert.equal(queue.partialOf('p2'), undefined, JSON.stringify(queue.raw('p2')));
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
