/**
 * #2412 slice 1 — the search index is read once and kept, and written back only when it changed.
 *
 * Measured 12-18 on the live index (121.9 MB, 2,333 rows × 4,096 dims): every POST /api/search read the file
 * (173 ms), parsed it (345 ms), then serialized (501 ms) and rewrote it — about 1 s of REST CPU per search, which is
 * what held REST at 95% for the hour a 3,173-claim run spent linking, and what every board_search paid.
 *
 *   C1  a warm search rewrites nothing: the file's bytes, inode and ctime are unchanged after a search that embedded nothing
 *   C2  a search that embeds a changed card does write, and the next search ranks from what it wrote
 *   C3  a file REPLACED under the server (a new inode, as a rebuild's rename makes) is read again, not served stale
 *   C4  a file rewritten IN PLACE at the same size, with its mtime set back, is still read again (ctime moved),
 *       so neither "same second" nor "same size" can make the cache serve the old rows
 *   C5  a deleted card is dropped from the file (the write still happens when the row set shrinks)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const AXES = ['deploy', 'search', 'gate', 'presence', 'banana'];
function fakeVec(text) {
  const t = text.toLowerCase();
  const v = AXES.map((w) => (t.match(new RegExp(w, 'g')) || []).length);
  return v.some((x) => x > 0) ? v : [0.01, 0.01, 0.01, 0.01, 0.01];
}
async function fakeEmbedder() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw);
      calls.push(body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ model: body.model, embeddings: body.input.map(fakeVec) }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}/api/embed`, calls, stop: () => new Promise((r) => srv.close(r)) };
}
const card = (shortId, title, description = '') => ({
  id: `uuid-${shortId}`, shortId, title, description, type: 'task', assignees: [], labels: [], for: '', priority: null,
  column: 'backlog', order: 0, createdAt: '2026-08-01T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z', createdBy: 'ada',
  relationships: { relatedTo: [], blockedBy: [], supersedes: [], derivedFrom: [] }, claimedBy: null, claimedAt: null,
});
const board = () => makeBoardFixture({
  cards: [
    card(1, 'The deploy script asks CI before it exports', 'deploy deploy deploy'),
    card(2, 'Semantic search over cards', 'search search'),
    card(3, 'The push gate reads pushed objects', 'gate gate'),
    card(4, 'Presence plugin logs to the file sink', 'presence'),
  ],
  conversations: [], nextShortId: 5,
});
const search = (srv, body) => fetch(`${srv.baseUrl}/api/search`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
}).then((r) => r.json());
const stamp = (f) => { const s = fs.statSync(f, { bigint: true }); return { ino: s.ino, size: s.size, mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs }; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    assert.ok(Date.now() < end, `condition held within ${ms} ms`);
    await sleep(25);
  }
}
const withServer = async (fn) => {
  const emb = await fakeEmbedder();
  const srv = await startRestServer({ board: board(), env: { SEARCH_EMBED_URL: emb.url, SEARCH_EMBED_MODEL: 'fake' } });
  try { await fn(srv, emb, path.join(path.dirname(srv.boardFile), 'search-index.jsonl')); } finally { await srv.stop(); await emb.stop(); }
};
// An index file in the server's own format, its rows built by `vecOf`.
const indexText = (rows, dims = 5) => [JSON.stringify({ generation: { model: 'fake', dims, textShape: '# title\n\nbody', builtAt: '2026-12-18T00:00:00.000Z' } }),
  ...rows.map((r) => JSON.stringify(r))].join('\n') + '\n';

test('#2412 C1 a warm search rewrites nothing: bytes, inode and ctime are unchanged', async () => {
  await withServer(async (srv, emb, idx) => {
    await search(srv, { q: 'gate' });                       // builds the index: this one writes
    const before = stamp(idx); const bytes = fs.readFileSync(idx);
    const n0 = emb.calls.length;
    await sleep(20);                                        // a write now would move ctime visibly
    const r = await search(srv, { q: 'gate' });
    assert.equal(r.top.shortId, 3, 'the warm search still answers');
    assert.equal(emb.calls.length, n0, 'the question is stored and the index warm: nothing was embedded');
    assert.deepEqual(stamp(idx), before, 'a search that embedded nothing does not touch the file');
    assert.ok(fs.readFileSync(idx).equals(bytes));
  });
});

test('#2412 C2 a search that embeds a changed card writes it, and the next search ranks from what it wrote', async () => {
  await withServer(async (srv, emb, idx) => {
    await search(srv, { q: 'banana' });
    const before = stamp(idx);
    const v = (await (await fetch(`${srv.baseUrl}/api/cards/uuid-4`)).json()).version ?? 0;
    const p = await fetch(`${srv.baseUrl}/api/cards/uuid-4`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ description: 'banana banana banana', ifVersion: v }) });
    assert.equal(p.status, 200);
    await sleep(20);
    const r1 = await search(srv, { q: 'banana' });
    assert.equal(r1.available, true, JSON.stringify(r1));
    // #2572: a warm index answers at once, so the changed card is embedded in the background; wait for it to land.
    const full = await until(async () => {
      const q = await search(srv, { q: 'banana' });
      return q.partial === false ? q : false;
    });
    assert.equal(emb.calls.at(-1).input.length, 1, 'the one changed card; the question is cached');
    assert.equal(full.top?.shortId, 4);
    assert.notDeepEqual(stamp(idx), before, 'the changed row was written');
    const row = fs.readFileSync(idx, 'utf8').trim().split('\n').slice(1).map(JSON.parse).find((x) => x.id === 'uuid-4');
    assert.deepEqual(row.vec, [0, 0, 0, 1, 3], 'the file holds the new vector (title: presence; body: banana ×3)');
    const n1 = emb.calls.length;
    const r2 = await search(srv, { q: 'banana' });
    assert.equal(emb.calls.length, n1, 'and is not re-embedded next time');
    assert.equal(r2.top?.shortId, 4);
  });
});

test('#2412 C3 a file replaced under the server (new inode) is read again, not served from memory', async () => {
  await withServer(async (srv, emb, idx) => {
    await search(srv, { q: 'deploy' });
    const rows = fs.readFileSync(idx, 'utf8').trim().split('\n').slice(1).map(JSON.parse);
    // the same ids and hashes (so nothing is re-embedded), but card 2 now carries deploy's vector and card 1 carries none
    const swapped = rows.map((r) => (r.id === 'uuid-2' ? { ...r, vec: [9, 0, 0, 0, 0] } : r.id === 'uuid-1' ? { ...r, vec: [0, 0, 0, 0, 1] } : r));
    const tmp = `${idx}.tmp`;
    fs.writeFileSync(tmp, indexText(swapped));
    fs.renameSync(tmp, idx);
    const n0 = emb.calls.length;
    const r = await search(srv, { q: 'deploy' });
    assert.equal(emb.calls.length, n0, 'nothing re-embedded: the replaced rows are current by hash');
    assert.equal(r.top?.shortId, 2, 'the ranking comes from the replaced file');
  });
});

test('#2412 C4 a file rewritten in place at the same size with its mtime set back is still read again', async () => {
  await withServer(async (srv, emb, idx) => {
    await search(srv, { q: 'deploy' });
    // pin the mtime to a whole second, so setting it back later restores it to the nanosecond (utimes drops sub-ms digits),
    // then search once so whatever the server keeps is keyed on THIS state of the file
    const T = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    fs.utimesSync(idx, T, T);
    assert.equal((await search(srv, { q: 'deploy' })).top?.shortId, 1, 'before the rewrite card 1 answers deploy');
    const text = fs.readFileSync(idx, 'utf8');
    const mtimeNs0 = BigInt(T.getTime()) * 1_000_000n;
    // swap card 1's and card 3's vectors: both are five single digits, so the byte count cannot change
    const lines = text.trim().split('\n');
    const head = lines[0]; const rows = lines.slice(1).map(JSON.parse);
    const v1 = rows.find((r) => r.id === 'uuid-1').vec; const v3 = rows.find((r) => r.id === 'uuid-3').vec;
    const out = [head, ...rows.map((r) => JSON.stringify(r.id === 'uuid-1' ? { ...r, vec: v3 } : r.id === 'uuid-3' ? { ...r, vec: v1 } : r))].join('\n') + '\n';
    assert.equal(Buffer.byteLength(out), Buffer.byteLength(text), 'the rewrite keeps the size, so size cannot be the tell');
    const ino0 = fs.statSync(idx).ino;
    fs.writeFileSync(idx, out);                              // in place: same inode
    fs.utimesSync(idx, T, T);                                // and the mtime set back
    assert.equal(fs.statSync(idx).ino, ino0, 'same inode, so the inode cannot be the tell either');
    assert.equal(fs.statSync(idx, { bigint: true }).mtimeNs, mtimeNs0, 'same mtime to the nanosecond, so mtime cannot be the tell');
    const r = await search(srv, { q: 'deploy' });
    assert.equal(r.top?.shortId, 3, 'card 3 now holds deploy\'s vector, and the search sees it');
  });
});

test('#2412 C5 a deleted card is dropped from the file even though nothing new was embedded', async () => {
  await withServer(async (srv, emb, idx) => {
    await search(srv, { q: 'presence' });
    const del = await fetch(`${srv.baseUrl}/api/cards/uuid-4`, { method: 'DELETE' });
    assert.ok(del.status < 300, `delete answered ${del.status}`);
    const n0 = emb.calls.length;
    const r = await search(srv, { q: 'presence' });
    assert.equal(emb.calls.length, n0, 'nothing re-embedded');
    assert.notEqual(r.top?.shortId, 4);
    const ids = fs.readFileSync(idx, 'utf8').trim().split('\n').slice(1).map((l) => JSON.parse(l).id);
    assert.deepEqual(ids.sort(), ['uuid-1', 'uuid-2', 'uuid-3']);
  });
});
