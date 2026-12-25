/**
 * #2648 — the extractor's helper programs must not inherit the model key.
 *
 * `/extract` runs with the OpenCode Go model key in its environment. `yt-dlp` (video captions) and the PDF tools
 * (`pdftotext`, `pdfimages`) are outside programs that read material from outside, and neither needs the key. They get
 * only PATH, HOME and a temp folder. A test starts each one with a made-up key in the parent's environment and shows
 * the child does not see it.
 *
 *   H1  yt-dlp's default runner: a child started with the parent's made-up key does not see it, and sees the short list
 *   H2  pdftotext (the real converter path): a fake `pdftotext` prints its own environment; the key is absent
 *   H3  both PDF tools under the sandbox wrapper get only the short list (checked on the options and on the child env)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { helperEnv } from '../core/helper-env.mjs';
import { defaultRun } from '../core/knowledge-extraction-youtube.mjs';
import { convertFile, pdfBytesRead } from '../core/knowledge-extraction-file.mjs';

const SECRET = 'SCRUM_TEST_MODEL_KEY';
const ALLOWED = ['HOME', 'PATH', 'TMPDIR'];

test('#2648 H1 — yt-dlp\'s runner gives the child PATH, HOME and TMPDIR, never the model key', async () => {
  const before = process.env[SECRET];
  process.env[SECRET] = 'sk-test-do-not-copy';
  try {
    const run = defaultRun({ bin: process.execPath, timeoutMs: 10_000 });
    const r = await run(['-e', 'console.log(JSON.stringify(Object.keys(process.env)))']);
    assert.equal(r.code, 0, r.stderr);
    const keys = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.ok(!keys.includes(SECRET), 'the parent key is not copied to yt-dlp');
    for (const k of ALLOWED) assert.ok(keys.includes(k), `${k} is handed to yt-dlp`);
    assert.ok(keys.every((k) => ALLOWED.includes(k) || k === '__CF_USER_TEXT_ENCODING'), `no other variable is copied (got ${keys.join(', ')})`);
  } finally {
    if (before === undefined) delete process.env[SECRET]; else process.env[SECRET] = before;
  }
});

test('#2648 H2 — pdftotext started by convertFile sees no model key in its environment', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helper-env-2648-'));
  const oldPath = process.env.PATH;
  const before = process.env[SECRET];
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    // A stand-in pdftotext: prints its own environment as one JSON line.
    const fake = path.join(bin, 'pdftotext');
    fs.writeFileSync(fake, `#!${process.execPath}\nconsole.log(JSON.stringify(process.env));\n`);
    fs.chmodSync(fake, 0o755);
    const file = path.join(dir, 'sample.pdf');
    fs.writeFileSync(file, '%PDF-1.4 placeholder\n');
    process.env.PATH = `${bin}:${oldPath}`;
    process.env[SECRET] = 'sk-test-do-not-copy';
    const got = convertFile(file);
    const env = JSON.parse(got.text.trim());
    assert.equal(env[SECRET], undefined, 'pdftotext never received the parent key');
    for (const k of ALLOWED) assert.ok(k in env, `${k} is handed to pdftotext`);
    const keys = Object.keys(env);
    assert.ok(keys.every((k) => ALLOWED.includes(k) || k === '__CF_USER_TEXT_ENCODING'), `no other variable is copied (got ${keys.join(', ')})`);
  } finally {
    process.env.PATH = oldPath;
    if (before === undefined) delete process.env[SECRET]; else process.env[SECRET] = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#2648 H3 — both PDF tools under the sandbox get only the short environment', () => {
  const beforeEnv = process.env[SECRET];
  process.env[SECRET] = 'sk-test-do-not-copy';
  try {
    const seen = [];
    const fakeExec = (cmd, args, opts) => {
      seen.push(opts);
      return args.includes('-list') ? '1 0 image 100 100\n' : 'the page text\n';
    };
    const got = pdfBytesRead(Buffer.from('%PDF-1.4 placeholder'), { exec: fakeExec, sandboxBin: process.execPath });
    assert.equal(got.text.trim(), 'the page text');
    assert.equal(seen.length, 2, 'pdftotext and pdfimages both ran');
    for (const opts of seen) {
      assert.deepEqual(Object.keys(opts.env).sort(), ALLOWED.slice().sort());
      assert.equal(opts.env[SECRET], undefined);
    }
    // The helper's own list is exactly those three.
    process.env[SECRET] = 'sk-test-do-not-copy';
    assert.deepEqual(Object.keys(helperEnv()).sort(), ALLOWED.slice().sort());
  } finally {
    if (beforeEnv === undefined) delete process.env[SECRET]; else process.env[SECRET] = beforeEnv;
  }
});

test('#2648 H4 — unzip, which reads a .docx, also starts without the parent key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helper-env-docx-2648-'));
  const oldPath = process.env.PATH;
  const before = process.env[SECRET];
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const capture = path.join(dir, 'unzip-env.json');
    // A stand-in unzip: records its environment, then answers the two parts readDocxParts asks for.
    const fake = path.join(bin, 'unzip');
    fs.writeFileSync(fake, `#!${process.execPath}\n`
      + "const fs = require('node:fs');\n"
      + `fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify(process.env));\n`
      + "const part = process.argv.includes('word/document.xml') ? 'word/document.xml' : '';\n"
      + "if (part === 'word/document.xml') process.stdout.write('<w:document><w:body><w:p><w:r><w:t>Hello docx</w:t></w:r></w:p></w:body></w:document>');\n");
    fs.chmodSync(fake, 0o755);
    const file = path.join(dir, 'sample.docx');
    fs.writeFileSync(file, 'PK placeholder');
    process.env.PATH = `${bin}:${oldPath}`;
    process.env[SECRET] = 'sk-test-do-not-copy';
    const got = convertFile(file);
    assert.equal(got.text, 'Hello docx');
    const env = JSON.parse(fs.readFileSync(capture, 'utf8'));
    assert.equal(env[SECRET], undefined, 'unzip never received the parent key');
    for (const k of ALLOWED) assert.ok(k in env, `${k} is handed to unzip`);
    const keys = Object.keys(env);
    assert.ok(keys.every((k) => ALLOWED.includes(k) || k === '__CF_USER_TEXT_ENCODING'), `no other variable is copied (got ${keys.join(', ')})`);
  } finally {
    process.env.PATH = oldPath;
    if (before === undefined) delete process.env[SECRET]; else process.env[SECRET] = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

