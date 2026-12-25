/**
 * #2645 — a broken page can keep `/extract` busy for minutes while it is cleaned.
 *
 * `/extract` cleans a page before reading it. On a page with thousands of opening tags that never close, htmlToText /
 * mainContentHtml take about four times longer each time the page doubles: the three kinds below at 1 MB each run for
 * far more than 50 seconds. A synchronous regex loop cannot be stopped by a timer in the same process, so cleanup runs
 * in its own process and is killed at the limit.
 *
 *   T1  a page that cannot be cleaned within the limit is stopped, with a plain reason, and nothing is read from it
 *   T2  all three broken page kinds hit the limit; a normal page afterwards is fetched as usual
 *   T3  a normal page's text and image count through the fetcher are exactly what the synchronous functions return
 *   T4  the limit is 10 seconds by default
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLEAN_CHILD_FORK_OPTIONS, CLEAN_TIMEOUT_MS, articleText, createFetcher } from '../core/knowledge-extraction-fetch.mjs';
import { htmlContentImages } from '../core/knowledge-unread-images.mjs';
import { failBody } from '../core/knowledge-extraction-report.mjs';

const PUBLIC_V4 = '93.184.216.34';
const resolver = async () => [{ address: PUBLIC_V4, family: 4 }];
const response = (text, type = 'text/html') => ({
  status: 200,
  headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? type : null) },
  text,
});
function fetcherReturning(pages, extra = {}) {
  const calls = [];
  const request = async ({ url }) => {
    calls.push(String(url));
    const body = pages[String(url)];
    if (body === undefined) return { status: 404, headers: { get: () => 'text/html' }, text: 'not found' };
    return response(body);
  };
  return { calls, fetchSource: createFetcher({ request, resolve: resolver, ...extra }) };
}

// The three kinds of page that were slow on 2026-12-25: unclosed scripts, unclosed comments, and opening tags that
// never close. One megabyte each, so the cleanup takes far longer than the test's short limit on any machine.
const MB = 1_000_000;
const BROKEN = {
  'https://broken.test/script': '<script'.repeat(Math.ceil(MB / 7)),
  'https://broken.test/comment': '<!--'.repeat(Math.ceil(MB / 4)),
  'https://broken.test/tag': '<a xxx'.repeat(Math.ceil(MB / 6)),
};
const NORMAL = 'https://normal.test/post';

const article = (name) => {
  const text = Array.from({ length: 16 }, (_, i) => `<p>Paragraph ${i} of ${name} carries enough text to pass the hollow floor for this test page.</p>`).join('');
  return `<!doctype html><html><head><title>${name}</title></head><body><header><nav><a href="/">Home</a></nav></header><article><h1>${name}</h1>${text}<img src="/photo.png" width="600" height="400"></article><footer>footer</footer></body></html>`;
};

test('#2645 T1 — a page that cannot be cleaned within the limit is stopped and nothing is read from it', async () => {
  const bad = 'https://broken.test/script';
  const { fetchSource } = fetcherReturning({ [bad]: BROKEN[bad] }, { cleanTimeoutMs: 500 });
  const started = Date.now();
  await assert.rejects(fetchSource(bad), (e) => {
    assert.match(e.message, /cleaning this page took longer than 500 ms; I stopped and read nothing from it/);
    return true;
  });
  assert.ok(Date.now() - started < 5000, 'the stuck cleanup was stopped, not waited out');
  // What the sharer reads is one plain line carrying that reason.
  const post = failBody({ url: bad, reason: `fetch: ${new Error('cleaning this page took longer than 500 ms; I stopped and read nothing from it').message}` });
  assert.match(post, /^❌ extraction failed: https:\/\/broken\.test\/script\nfetch: cleaning this page took longer than 500 ms; I stopped and read nothing from it\n/);
});

test('#2645 T2 — all three broken page kinds hit the limit; a normal page afterwards is fetched as usual', async () => {
  const pages = { ...BROKEN, [NORMAL]: article('normal') };
  const { fetchSource } = fetcherReturning(pages, { cleanTimeoutMs: 500 });
  for (const url of Object.keys(BROKEN)) {
    await assert.rejects(fetchSource(url), /took longer than 500 ms; I stopped and read nothing from it/, `${url} is stopped`);
  }
  const ok = await fetchSource(NORMAL);
  assert.match(ok.text, /Paragraph 15 of normal/);
  assert.equal(ok.encodingFormat, 'text/html');
});

test('#2645 T3 — a normal page\'s text and image count are what the synchronous functions return', async () => {
  const html = article('unchanged');
  const { fetchSource } = fetcherReturning({ [NORMAL]: html });
  const got = await fetchSource(NORMAL);
  assert.equal(got.text, articleText(html), 'the text is exactly the stored-page text');
  assert.deepEqual(got.unreadImages, { count: htmlContentImages(html) }, 'the image count is unchanged');
  assert.equal(htmlContentImages(html), 1);
});

test('#2645 T4 — the cleanup limit is 10 seconds by default', () => {
  assert.equal(CLEAN_TIMEOUT_MS, 10_000);
});

test('#2645 T5 — the cleanup child gets an empty environment and no inherited node flags', async () => {
  assert.deepEqual(CLEAN_CHILD_FORK_OPTIONS.env, {});
  assert.deepEqual(CLEAN_CHILD_FORK_OPTIONS.execArgv, []);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clean-2645-'));
  const probe = path.join(dir, 'probe.mjs');
  const out = path.join(dir, 'out.json');
  fs.writeFileSync(probe, "import fs from 'node:fs'; fs.writeFileSync(process.argv[2], JSON.stringify({ env: process.env, argv: process.execArgv })); process.exit(0);\n");
  const before = process.env.SCRUM_TEST_SECRET;
  process.env.SCRUM_TEST_SECRET = 'sk-test-do-not-copy';
  try {
    await new Promise((resolve, reject) => {
      const child = fork(probe, [out], CLEAN_CHILD_FORK_OPTIONS);
      child.once('error', reject);
      child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`probe exited ${code}`))));
    });
    const got = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(got.env.SCRUM_TEST_SECRET, undefined, 'the model key in the parent environment is not copied');
    assert.equal(got.env.PATH, undefined, 'no inherited PATH');
    assert.equal(got.env.HOME, undefined, 'no inherited HOME');
    assert.deepEqual(got.argv, [], 'no inherited node flags');
  } finally {
    if (before === undefined) delete process.env.SCRUM_TEST_SECRET; else process.env.SCRUM_TEST_SECRET = before;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
