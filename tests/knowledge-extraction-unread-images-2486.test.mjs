/**
 * #2486 — a source's images go unread, and the run must say so. The extractor reads text; an image (a screenshot of a
 * headline, a tweet, a slide) has none. Measured 2026-12-20: a Substack post shared as its PDF held 12 content images,
 * among them every headline its argument cites and the two tweets behind its view counts. The run finished "complete".
 * Reading the images is a separate fork (a vision model; the owner's gate, #1854). This card only refuses to call a
 * reading complete when part of the work was a picture.
 *
 * ROWS
 *   U1  htmlContentImages counts the <img> in the article the extractor reads, never the page furniture: logos, icons,
 *       avatars, emoji, SVGs, a nav's images and images outside the article are not counted; a page with none → 0
 *   U2  pdfImagePages reads `pdfimages -list`: one row per image, its page; masks (smask/stencil) are not images, and nor
 *       is an image drawn under 48 px on a side (the 40×40 and 36×36 avatar and logo on the real post's pages 1 and 11)
 *   U3  a real PDF with an image on page 2 (converted here, in the sandbox): its text, and 1 image unread on page 2;
 *       CONTROL: a text-only PDF reports none
 *   U4  the fetcher carries the count: an HTML page's article images; a PDF converter's count; a converter that returns
 *       only text still works (CONTROL)
 *   U5  ingestSource keeps the count only when it is not zero, and the count never changes the SourceVersion's IRI
 *   U6  a run on a source with unread images is PARTIAL and says how many; CONTROL: the same text without them is complete
 *   U7  the finish post names them: "12 images unread (pages 2–4, 6–8): the text was read, the pictures were not";
 *       CONTROL: a run with none says nothing about images
 *   U8  review 91e79f55: when the count itself fails (pdfimages errors), the PDF's TEXT is still read, the count is
 *       recorded as uncounted with its reason, the run is partial, and the post says the images could not be counted.
 *       Never a silent zero: an uncounted source is not a source with no images.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { htmlContentImages, pdfImagePages, unreadLine, unreadOrNothing } from '../core/knowledge-unread-images.mjs';
import { pdfBytesRead } from '../core/knowledge-extraction-file.mjs';
import { createFetcher } from '../core/knowledge-extraction-fetch.mjs';
import { ingestSource, createExtractor } from '../core/knowledge-extraction.mjs';
import { finishBody } from '../core/knowledge-extraction-report.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';

const has = (bin) => { try { execFileSync(bin, ['-v'], { stdio: 'ignore' }); return true; } catch { return false; } };
const canConvert = has('pdftotext') && has('pdfimages') && process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec');
const SKIP_GRAPH = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;

const PARA = 'This paragraph carries enough plain words to be the article the extractor reads, and nothing else at all. ';
const article = (inner) => `<!doctype html><html><head><title>T</title></head><body>
<nav><img src="/nav-banner.png" width="600"></nav>
<header><img src="/logo.png" alt="logo"></header>
<main><article><h1>Title</h1><p>${PARA.repeat(6)}</p>${inner}<p>${PARA.repeat(4)}</p></article></main>
<aside><img src="/sidebar-ad.jpg"></aside></body></html>`;

test('#2486 U1 htmlContentImages counts the article\'s images, never the furniture', () => {
  const html = article(`<figure><img src="https://cdn.example/a/shot-1.png"></figure>
    <p><img src="/shot-2.jpeg" alt=""></p><picture><img src="/shot-3.webp"></picture>
    <img src="/icons/share.png"><img class="avatar" src="/u.png"><img src="/emoji/smile.png"><img src="/diagram.svg">`);
  assert.equal(htmlContentImages(html), 3, 'three screenshots; the icon, avatar, emoji and SVG are furniture');
  assert.equal(htmlContentImages(article('')), 0, 'CONTROL: an article with no images, though the nav, header and aside have some');
});

test('#2486 U2 pdfImagePages: one row per image, by page; masks are not images', () => {
  const list = `page   num  type   width height color comp bpc  enc interp  object ID x-ppi y-ppi size ratio
--------------------------------------------------------------------------------------------
   1     9 image      40    40  icc     3   8  image  no         8  0   192   192  289B 6.0%
   1    10 image      36    36  icc     3   8  image  no        13  0    96    96 2805B  72%
   2     0 image     380   250  rgb     3   8  jpeg   no        12  0    72    72 20.1K 7.2%
   2     1 smask     380   250  gray    1   8  image  no        13  0    72    72  1.2K 1.3%
   3     2 image     380   250  rgb     3   8  jpeg   no        15  0    72    72 19.0K 6.8%
   3     3 image     380   250  rgb     3   8  jpeg   no        16  0    72    72 18.3K 6.4%
   7     4 stencil   100   100  -       1   1  image  no        20  0    72    72   12B 0.1%
`;
  assert.deepEqual(pdfImagePages(list), { count: 3, pages: [2, 3] }, 'the two tiny page-1 images are furniture');
  assert.deepEqual(pdfImagePages('page   num  type\n------\n'), { count: 0, pages: [] }, 'CONTROL: a header and no rows');
});

/** A real PDF: page 1 text; page 2 text plus a 64×64 gray image when `image`. */
function pdf({ image }) {
  const objs = [];
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>';
  const t1 = 'BT /F1 12 Tf 20 100 Td (The first page says one thing plainly.) Tj ET';
  objs[3] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 9 0 R >> >> >>';
  objs[4] = `<< /Length ${t1.length} >>\nstream\n${t1}\nendstream`;
  const t2 = `BT /F1 12 Tf 20 150 Td (The second page shows a screenshot.) Tj ET${image ? ' q 50 0 0 50 20 20 cm /Im1 Do Q' : ''}`;
  objs[5] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 6 0 R /Resources << /Font << /F1 9 0 R >>${image ? ' /XObject << /Im1 7 0 R >>' : ''} >> >>`;
  objs[6] = `<< /Length ${t2.length} >>\nstream\n${t2}\nendstream`;
  // 64×64 gray: over pdfImagePages' 48-px furniture floor, so it counts as a picture of the work
  objs[7] = `<< /Type /XObject /Subtype /Image /Width 64 /Height 64 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length 4096 >>\nstream\n${'\x80'.repeat(4096)}\nendstream`;
  objs[9] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  let out = '%PDF-1.4\n'; const at = [];
  for (const n of [1, 2, 3, 4, 5, 6, 7, 9]) { at[n] = Buffer.byteLength(out, 'latin1'); out += `${n} 0 obj\n${objs[n]}\nendobj\n`; }
  const xref = Buffer.byteLength(out, 'latin1');
  out += 'xref\n0 10\n0000000000 65535 f \n' + Array.from({ length: 9 }, (_, i) => (at[i + 1] == null ? '0000000000 65535 f \n' : `${String(at[i + 1]).padStart(10, '0')} 00000 n \n`)).join('');
  out += `trailer << /Size 10 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

test('#2486 U3 a real PDF: its text, and the image on page 2 counted as unread; CONTROL a text-only PDF has none', { skip: !canConvert && 'UNAVAILABLE: needs pdftotext, pdfimages and sandbox-exec (a skip is not a pass)' }, () => {
  const withImage = pdfBytesRead(pdf({ image: true }));
  assert.match(withImage.text, /The second page shows a screenshot\./);
  assert.deepEqual(withImage.unreadImages, { count: 1, pages: [2] });
  const plain = pdfBytesRead(pdf({ image: false }));
  assert.match(plain.text, /The first page says one thing plainly\./);
  assert.equal(plain.unreadImages, undefined, 'CONTROL: nothing unread is said');
});

let srv, base;
const routes = new Map();
before(async () => {
  srv = http.createServer((req, res) => {
    const r = routes.get(req.url);
    if (!r) { res.statusCode = 404; return res.end('no'); }
    res.setHeader('content-type', r.type); res.end(r.body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => new Promise((r) => srv.close(r)));
const serve = (p, type, body) => { routes.set(p, { type, body: Buffer.isBuffer(body) ? body : Buffer.from(body) }); return `${base}${p}`; };
const local = (opts = {}) => createFetcher({ allowHttp: true, allowPrivate: true, ...opts });

test('#2486 U4 the fetcher carries the count from an HTML article and from a PDF converter; a text-only converter still works', async () => {
  const page = await local()(serve('/post', 'text/html', article('<img src="/a.png"><img src="/b.png">')));
  assert.deepEqual(page.unreadImages, { count: 2 });
  const bare = await local()(serve('/bare', 'text/html', article('')));
  assert.equal(bare.unreadImages, undefined, 'CONTROL: an article with no images says nothing');
  const counted = await local({ convertPdf: () => ({ text: 'converted', unreadImages: { count: 9, pages: [2, 3, 4] } }) })(serve('/p.pdf', 'application/pdf', pdf({ image: false })));
  assert.equal(counted.text, 'converted');
  assert.deepEqual(counted.unreadImages, { count: 9, pages: [2, 3, 4] });
  const textOnly = await local({ convertPdf: () => 'converted' })(serve('/q.pdf', 'application/pdf', pdf({ image: false })));
  assert.equal(textOnly.text, 'converted', 'CONTROL: a converter that returns a string is read as before');
  assert.equal(textOnly.unreadImages, undefined);
});

test('#2486 U5 ingestSource keeps a non-zero count, drops a zero one, and the count never moves the IRI', () => {
  const text = 'One line of source text.';
  const a = ingestSource({ text, url: 'https://example.test/a', unreadImages: { count: 3, pages: [2] } });
  const b = ingestSource({ text, url: 'https://example.test/a', unreadImages: { count: 0, pages: [] } });
  const c = ingestSource({ text, url: 'https://example.test/a' });
  assert.deepEqual(a.unreadImages, { count: 3, pages: [2] });
  assert.equal(b.unreadImages, undefined);
  assert.equal(a.iri, c.iri, 'the same text is the same SourceVersion, whatever was or was not read beside it');
});

const REGISTRY = new Set(['scrum:relatedTo']);
const oneClaimModel = () => ({ async send(body) {
  const last = body.messages[1].content.split('\n').at(-1).match(/^\[(\d+)\] (.*)$/);
  return { status: 200, finished: true, json: { title: 't', synopsis: 's', items: [{ block: Number(last[1]), type: 'empirical', span: last[2], subject: 'storm', predicate: 'scrum:relatedTo', object: 'headlines' }] } };
} });
const runs = () => ({ async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv1'; },
  async createRun() { return `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; }, async generated() {} });
let exec, client, storeDir;
before(async () => {
  if (SKIP_GRAPH) return;
  storeDir = tmpStore('kx-images-');
  exec = await startExecutor({ store: storeDir, datasetId: 'kx-images', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-images', timeoutMs: 30000 });
});
after(async () => { await killExecutor(exec); if (storeDir) fs.rmSync(storeDir, { recursive: true, force: true }); });
const runOn = (unreadImages) => createExtractor({ graphClient: client, runs: runs(), model: oneClaimModel(), registry: REGISTRY, actor: 'extractor' })
  .run({ source: ingestSource({ text: `The headlines contradict each other, run ${crypto.randomUUID()}.`, url: `https://example.test/${crypto.randomUUID()}`, unreadImages }), modelKey: 'fake', prompt: 'p' });

test('#2486 U6 a run with unread images is partial and says how many; CONTROL without them it is complete', { skip: SKIP_GRAPH }, async () => {
  const r = await runOn({ count: 12, pages: [2, 3, 4, 6, 7, 8] });
  assert.equal(r.outcome, 'partial', 'the text was read; the pictures were not');
  assert.deepEqual(r.unreadImages, { count: 12, pages: [2, 3, 4, 6, 7, 8] });
  assert.equal(r.published.length, 1, 'what was read is still published');
  const control = await runOn(undefined);
  assert.equal(control.outcome, 'complete');
  assert.equal(control.unreadImages, null);
});

test('#2486 U7 the finish post names the unread images; CONTROL a run with none says nothing about images', () => {
  assert.equal(unreadLine({ count: 12, pages: [2, 3, 4, 6, 7, 8] }), '12 images unread (pages 2–4, 6–8): the text was read, the pictures were not (#2486)');
  assert.equal(unreadLine({ count: 1, pages: [2] }), '1 image unread (page 2): the text was read, the picture was not (#2486)');
  assert.equal(unreadLine({ count: 2 }), '2 images unread: the text was read, the pictures were not (#2486)', 'an HTML page has no pages to name');
  assert.equal(unreadLine(null), null);
  const result = { outcome: 'partial', published: [{ subject: 's', object: 'o', predicate: 'scrum:relatedTo', type: 'empirical', block: 1 }], rejected: [], unreadImages: { count: 2 } };
  assert.match(finishBody({ url: 'https://example.test/x', result, chars: 100 }), /\n2 images unread: the text was read, the pictures were not \(#2486\)/);
  assert.doesNotMatch(finishBody({ url: 'https://example.test/x', result: { ...result, unreadImages: null }, chars: 100 }), /image/, 'CONTROL');
});

test('#2486 U8 a count that fails keeps the text, says uncounted, and makes the run partial; never a silent zero', { skip: !canConvert && 'UNAVAILABLE: needs pdftotext and sandbox-exec (a skip is not a pass)' }, () => {
  const realExec = execFileSync;
  const exec = (cmd, args, opts) => {
    if (args.some((a) => /pdfimages$/.test(String(a)))) { const e = new Error('pdfimages: Syntax Error (bad image)'); throw e; }
    return realExec(cmd, args, opts);
  };
  const r = pdfBytesRead(pdf({ image: true }), { exec });
  assert.match(r.text, /The second page shows a screenshot\./, 'the text is read as before');
  assert.equal(r.unreadImages.count, null, 'not zero: the count is unknown');
  assert.match(r.unreadImages.uncounted, /pdfimages: Syntax Error \(bad image\)/);
  assert.deepEqual(unreadOrNothing(r.unreadImages), r.unreadImages, 'an uncounted source is carried, never dropped as nothing');
  assert.equal(unreadLine(r.unreadImages), 'images could not be counted (pdfimages: Syntax Error (bad image)): the text was read, any pictures were not (#2486)');
  const s2 = ingestSource({ text: 'x', url: 'https://example.test/u8', unreadImages: r.unreadImages });
  assert.equal(s2.unreadImages.uncounted, r.unreadImages.uncounted);
});

test('#2486 U8b a run on an uncounted source is partial', { skip: SKIP_GRAPH }, async () => {
  const r = await runOn({ count: null, uncounted: 'pdfimages: failed' });
  assert.equal(r.outcome, 'partial');
  assert.equal(r.unreadImages.uncounted, 'pdfimages: failed');
});
