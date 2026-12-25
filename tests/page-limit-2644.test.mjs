/**
 * #2644 — A BIG PAGE IS NOT A BIG ARTICLE.
 *
 * A shared report failed at 3,579,042 bytes against a 3,000,000-byte cap on the raw page, most of it script and layout.
 * The page cap rises to 10 MB; the download still stops the moment it is passed. The TEXT handed on keeps its 3 MB
 * limit, which is what bounds paid calls (before this the page cap bounded the text by accident). Refusals say sizes
 * in MB. And a post whose attached file can't be read, but whose link is being tried, is no longer headed
 * "extraction not started".
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import * as F from '../core/knowledge-extraction-fetch.mjs';
const { createFetcher } = F;
import { noticeBody } from '../core/knowledge-extraction-report.mjs';

let srv, base, wroteByPath = new Map();
const routes = new Map();
before(async () => {
  srv = http.createServer((req, res) => {
    const r = routes.get(req.url);
    if (!r) { res.statusCode = 404; return res.end('no'); }
    res.setHeader('content-type', r.type);
    if (r.endless) {
      // a page that never ends and declares no length: counts what it managed to write before the reader hung up
      let wrote = 0; const chunk = Buffer.alloc(256 * 1024, 'a');
      const pump = () => { while (res.write(chunk)) { wrote += chunk.length; if (wrote > 200e6) return res.end(); } wrote += chunk.length; };
      res.on('drain', pump); res.on('close', () => wroteByPath.set(req.url, wrote)); pump();
      return;
    }
    if (r.declare) { res.setHeader('content-length', r.declare); res.write('<html>'); res.on('close', () => {}); return; }
    res.setHeader('content-length', r.body.length); res.end(r.body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => { srv.closeAllConnections?.(); return new Promise((r) => srv.close(r)); });
const serve = (p, spec) => { routes.set(p, spec); return `${base}${p}`; };
const local = (opts = {}) => createFetcher({ allowHttp: true, allowPrivate: true, ...opts });

test('L1 a 4 MB page whose article is small is read: the page limit is 10 MB', async () => {
  assert.equal(F.DEFAULT_PAGE_MAX_BYTES, 10_000_000);
  const body = '<!doctype html><html><body><article><p>The agents drifted from their task.</p></article>'
    + `<script>${'x'.repeat(4_000_000)}</script></body></html>`;
  const r = await local()(serve('/big-page', { type: 'text/html', body: Buffer.from(body) }));
  assert.match(r.text, /The agents drifted from their task\./);
  assert.ok(!r.text.includes('xxxx'), 'the script is not part of the text');
});

test('L2 a page that never ends is refused once it passes 10 MB, long before it finishes, and says so in MB', async () => {
  const url = serve('/endless', { type: 'text/html', endless: true });
  await assert.rejects(local()(url), /this page is bigger than the 10 MB I can read/);
  await new Promise((r) => setTimeout(r, 200));
  const wrote = wroteByPath.get('/endless');
  assert.ok(Number.isFinite(wrote) && wrote < 30e6, `the server wrote ${wrote} bytes before the reader stopped; it would have written 200 MB`);
});

test('L3 a page that declares it is too big is refused before its body is read, naming its size', async () => {
  const url = serve('/declared', { type: 'text/html', declare: 12_300_000 });
  await assert.rejects(local()(url), /this page is 12\.3 MB, bigger than the 10 MB I can read/);
});

test('L4 the text handed on is still held to 3 MB: a 4 MB plain-text page is refused, and so is a page whose article is that long', async () => {
  assert.equal(F.DEFAULT_MAX_BYTES, 3_000_000, 'the text limit is unchanged');
  await assert.rejects(local()(serve('/long.txt', { type: 'text/plain', body: Buffer.from('w '.repeat(2_000_000)) })),
    /text is 4 MB, more than the 3 MB I can read; nothing was sent anywhere/);
  const longArticle = `<html><body><article><p>${'word '.repeat(800_000)}</p></article></body></html>`;
  await assert.rejects(local()(serve('/long-article', { type: 'text/html', body: Buffer.from(longArticle) })),
    /text is 4 MB, more than the 3 MB I can read/);
});

test('L5 a skipped attached file beside a link that is being tried is not headed "extraction not started"', () => {
  const body = noticeBody({ url: 'https://example.test/a', reason: 'This post also has an attached file I can\'t read.', kindDetail: 'file-skipped' });
  assert.ok(!/extraction not started/.test(body), body);
  assert.match(body, /still trying the link/i);
  const refused = noticeBody({ url: 'https://example.test/a', reason: 'not run: bad flag' });
  assert.match(refused, /^⚠️ extraction not started: https:\/\/example\.test\/a/, 'a refused command keeps its heading');
});
