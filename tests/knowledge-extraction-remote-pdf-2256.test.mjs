/**
 * #2256 — a shared link to a PDF is READ: the bytes are converted on this machine by #1854's PDF path, not refused.
 *
 * Before, both PDF shares in the extractor's log failed: one "unsupported content type application/pdf (text only)",
 * the other "body is 7759978 bytes, over the 3000000-byte cap". So a PDF gets its own, larger cap. The 3 MB text cap
 * would have refused one of the two again.
 *
 * ROWS
 *   P1  a real PDF served over HTTP converts here to text that keeps its page breaks; the bytes reach the converter
 *       unaltered (never decoded as UTF-8 on the way)
 *   P2  caps by kind: a PDF over the TEXT cap but under the PDF cap is read; a text body that size is still refused;
 *       a PDF over the PDF cap is refused naming that cap
 *   P3  CONTROL: with no PDF converter configured, a PDF is refused as before
 *   P4  a body served as application/pdf that is not a PDF is refused, and nothing is converted
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createFetcher } from '../core/knowledge-extraction-fetch.mjs';
import { pdfBytesToText } from '../core/knowledge-extraction-file.mjs';

const havePdftotext = (() => { try { execFileSync('pdftotext', ['-v'], { stdio: 'ignore' }); return true; } catch { return false; } })();
// a linked PDF is converted only inside the macOS sandbox (it fails closed elsewhere), so a real conversion needs both
const canConvert = havePdftotext && process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec');

/** A real two-page PDF, written by hand (pdftotext repairs the cross-reference table). `pad` adds a PDF comment of that many bytes. */
function twoPagePdf({ pad = 0 } = {}) {
  const page = (n, text) => `${n} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents ${n + 1} 0 R /Resources << /Font << /F1 9 0 R >> >> >> endobj\n`
    + `${n + 1} 0 obj << /Length ${text.length + 30} >> stream\nBT /F1 12 Tf 20 100 Td (${text}) Tj ET\nendstream endobj\n`;
  return Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n'
    + '2 0 obj << /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >> endobj\n'
    + page(3, 'The first page says one thing plainly.')
    + page(5, 'The second page makes a different claim.')
    + '9 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n'
    + (pad ? `%${'x'.repeat(pad)}\n` : '')
    + 'trailer << /Root 1 0 R >>\n%%EOF\n', 'latin1');
}

let srv, base;
const routes = new Map();   // path → { type, body }
before(async () => {
  srv = http.createServer((req, res) => {
    const r = routes.get(req.url);
    if (!r) { res.statusCode = 404; return res.end('no'); }
    res.setHeader('content-type', r.type); res.setHeader('content-length', r.body.length); res.end(r.body);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => new Promise((r) => srv.close(r)));
const serve = (p, type, body) => { routes.set(p, { type, body: Buffer.isBuffer(body) ? body : Buffer.from(body) }); return `${base}${p}`; };
const local = (opts = {}) => createFetcher({ allowHttp: true, allowPrivate: true, ...opts });

test('#2256 P1 a real PDF over HTTP converts here, page breaks kept, its bytes unaltered on the way', { skip: !canConvert && 'UNAVAILABLE: needs pdftotext and sandbox-exec, which only macOS has (a skip is not a pass)' }, async () => {
  const pdf = twoPagePdf();
  const seen = [];
  const convertPdf = (bytes) => { seen.push(Buffer.from(bytes)); return pdfBytesToText(bytes); };
  const r = await local({ convertPdf })(serve('/paper.pdf', 'application/pdf', pdf));
  assert.equal(seen.length, 1);
  assert.ok(seen[0].equals(pdf), 'the converter got the exact bytes served');
  assert.equal(r.encodingFormat, 'application/pdf');
  assert.match(r.text, /The first page says one thing plainly\./);
  assert.match(r.text, /\fThe second page makes a different claim\./, 'the second page starts after a form feed, so a claim can be cited by page');
});

test('#2256 P2 caps by kind: a PDF over the text cap but under the PDF cap is read; text that size is refused; a PDF over its cap is refused', async () => {
  const convertPdf = () => 'converted';
  const f = local({ maxBytes: 1000, pdfMaxBytes: 20_000, convertPdf });
  const mid = twoPagePdf({ pad: 4000 });
  assert.ok(mid.length > 1000 && mid.length < 20_000);
  assert.equal((await f(serve('/mid.pdf', 'application/pdf', mid))).text, 'converted', 'a PDF over the text cap is read');
  await assert.rejects(f(serve('/mid.txt', 'text/plain', 'x'.repeat(mid.length))), /bigger than the 1,000 bytes I can read/, 'text that size is still refused');
  await assert.rejects(f(serve('/big.pdf', 'application/pdf', twoPagePdf({ pad: 30_000 }))), /bigger than the 20,000 bytes I can read/, 'a PDF over the PDF cap is refused, naming that cap');
});

test('#2256 P3 CONTROL: with no PDF converter configured, a PDF is refused as it was', async () => {
  await assert.rejects(local()(serve('/c.pdf', 'application/pdf', twoPagePdf())), /unsupported content type application\/pdf/);
});

test('#2256 P4 a body served as application/pdf that is not a PDF is refused, and nothing is converted', async () => {
  let called = 0;
  await assert.rejects(local({ convertPdf: () => { called += 1; return 'x'; } })(serve('/fake.pdf', 'application/pdf', '<html>sign in to download</html>')), /not a PDF/);
  assert.equal(called, 0);
});

test('#2256 P5 pdfBytesToText leaves no temp file behind, and says when a PDF holds no text', { skip: !canConvert && 'UNAVAILABLE: needs pdftotext and sandbox-exec, which only macOS has (a skip is not a pass)' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-pdf-p5-'));
  try {
    assert.match(pdfBytesToText(twoPagePdf(), { tmpRoot: tmp }), /first page/);
    const blank = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n'
      + '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n', 'latin1');
    assert.throws(() => pdfBytesToText(blank, { tmpRoot: tmp }), /produced no text/);
    assert.deepEqual(fs.readdirSync(tmp), [], 'every temp file is removed, on success and on failure');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('#2256 P6 pdftotext runs under a time limit: a converter that times out fails the read, naming the limit; the fetcher passes the failure on', async () => {
  const seen = [];
  const hang = (cmd, args, opts) => { seen.push({ cmd, opts }); const e = new Error('spawnSync pdftotext ETIMEDOUT'); e.code = 'ETIMEDOUT'; throw e; };
  const anyFile = process.execPath;   // the exec is a stub: the sandbox path only has to exist, on any platform
  assert.throws(() => pdfBytesToText(twoPagePdf(), { exec: hang, sandboxBin: anyFile }), /could not be converted in 60 s/);
  assert.equal(seen[0].cmd, anyFile, 'started through the sandbox');
  assert.equal(seen[0].opts.timeout, 60_000, 'the limit is on the call itself');
  assert.equal(seen[0].opts.killSignal, 'SIGKILL', 'and a stuck converter is killed, not asked');
  await assert.rejects(local({ convertPdf: (b) => pdfBytesToText(b, { exec: hang, sandboxBin: anyFile }) })(serve('/slow.pdf', 'application/pdf', twoPagePdf())), /could not be converted in 60 s/,
    'a shared PDF that will not convert fails as a fetch, before any run or model call (the intake turns a fetch failure into a failed job: #1810 R9b)');
});

// ── the sandbox (review 7d4cf454): a PDF from a link is untrusted bytes fed to a native parser ─────────────────────────
import { pdfSandboxProfile } from '../core/knowledge-extraction-file.mjs';
const haveSandbox = process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec');
const sandboxed = (profile, bin, args) => { try { return { code: 0, out: execFileSync('/usr/bin/sandbox-exec', ['-p', profile, bin, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 }) }; } catch (e) { return { code: e.status ?? 1, out: String(e.stderr ?? '') }; } };

test('#2256 P7 a PDF from a link is converted INSIDE the sandbox, and still converts', { skip: (!havePdftotext || !haveSandbox) && 'UNAVAILABLE: needs pdftotext and sandbox-exec, which only macOS has (a skip is not a pass)' }, () => {
  const calls = [];
  const spy = (cmd, args, opts) => { calls.push({ cmd, args }); return execFileSync(cmd, args, opts); };
  const text = pdfBytesToText(twoPagePdf(), { exec: spy });
  assert.match(text, /The first page says one thing plainly\./);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, '/usr/bin/sandbox-exec', 'pdftotext is started by the sandbox, never directly');
  assert.equal(calls[0].args[0], '-p');
  assert.match(calls[0].args[1], /^\(version 1\)\n\(deny default\)/m, 'from a deny-everything profile');
  assert.match(calls[0].args[2], /\/pdftotext$/, 'naming the real binary');
});

test('#2256 P8 the sandbox profile denies what an exploited parser would want: secrets outside the input, the network, and every write', { skip: !haveSandbox && 'UNAVAILABLE: no sandbox-exec on this machine (a skip is not a pass)' }, async () => {
  const input = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kx-sbx-in-')));
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kx-sbx-secret-')));
  const homeProbe = path.join(os.homedir(), `.kx-sandbox-probe-${process.pid}`);
  try {
    fs.writeFileSync(path.join(input, 'in.txt'), 'the input');
    fs.writeFileSync(path.join(other, 'secret.txt'), 'a secret');
    const profile = pdfSandboxProfile({ inputDir: input, binaries: ['/bin/cat', '/usr/bin/curl', '/usr/bin/touch'] });
    assert.equal(sandboxed(profile, '/bin/cat', [path.join(input, 'in.txt')]).out, 'the input', 'CONTROL: the input itself is readable, so a denial below is the profile, not a broken run');
    assert.notEqual(sandboxed(profile, '/bin/cat', [path.join(other, 'secret.txt')]).code, 0, 'a file outside the input is not readable');
    assert.notEqual(sandboxed(profile, '/bin/cat', [path.join(os.homedir(), '.zshrc')]).code, 0, 'nothing in the home folder is readable');
    assert.notEqual(sandboxed(profile, '/usr/bin/curl', ['-sS', '-m', '5', '-o', '/dev/null', `${base}/`]).code, 0, 'no network, loopback included');
    assert.notEqual(sandboxed(profile, '/usr/bin/touch', [homeProbe]).code, 0, 'no write to the home folder');
    assert.equal(fs.existsSync(homeProbe), false);
    assert.notEqual(sandboxed(profile, '/usr/bin/touch', [path.join(input, 'x')]).code, 0, 'no write at all, the input folder included');
  } finally {
    fs.rmSync(input, { recursive: true, force: true }); fs.rmSync(other, { recursive: true, force: true }); fs.rmSync(homeProbe, { force: true });
  }
});

test('#2256 P9 fail closed: with no sandbox available, a PDF from a link is not converted at all', () => {
  let ran = 0;
  assert.throws(() => pdfBytesToText(twoPagePdf(), { exec: () => { ran += 1; return 'x'; }, sandboxBin: '/nonexistent/sandbox-exec' }), /not converted without a sandbox/);
  assert.equal(ran, 0, 'the parser never ran');
});
