/**
 * #2256 — the ONE fetch chain (core/knowledge-extraction-sources.mjs) that both the service (scripts/extract-once.mjs) and the
 * bench (scripts/extract-bench.mjs) read a shared link through. If a kind of link is handled in the service but not here, the
 * bench measures a different extractor than the one that runs; this pins every kind main reads today to its handler.
 *
 *   S1  each kind reaches its own handler: an arXiv abstract is read as the paper (never the /abs/ page), a hollow Kaggle
 *       whitepaper is WITHHELD (not read as its title), a course root goes to the course reader, a repo root to the GitHub
 *       reader, a video to its transcript, a playlist to its videos, anything else to the page
 *   S2  both entry points build the chain here, and nowhere else, and configure the extractor from the same places (the
 *       registry filter, the timeout, the window concurrency, the reasoning), so the service and the bench cannot diverge
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createSourceFetcher } from '../core/knowledge-extraction-sources.mjs';

const TEXT = 'A real page with enough words in it to be read as a source, and nothing hollow about it at all. '.repeat(20);

test('#2256 S1 every kind of link reaches its own handler through the one chain', async () => {
  const seen = [];
  const page = async (url) => { seen.push(['page', url]); return { text: url.includes('kaggle') ? '' : TEXT, raw: '<title>T</title>', finalUrl: url }; };
  const tag = (name) => async (url) => { seen.push([name, url]); return { text: TEXT, finalUrl: url }; };
  const f = createSourceFetcher({ page, youtube: tag('youtube'), playlist: tag('playlist'), github: tag('github'), course: tag('course') });
  const who = async (url) => { seen.length = 0; await f(url); return seen.map(([n]) => n); };

  const arxiv = 'https://arxiv.org/abs/2308.08155';
  await f(arxiv);
  assert.ok(seen.length && seen.every(([n, u]) => n === 'page' && u !== arxiv && !u.includes('/abs/')), `arXiv is read as the paper, never the abstract page: ${JSON.stringify(seen)}`);

  seen.length = 0;
  await assert.rejects(f('https://www.kaggle.com/whitepaper-agents'), /withheld/, 'a hollow Kaggle whitepaper is withheld, not read as its title');

  assert.deepEqual(await who('https://huggingface.co/learn/agents-course'), ['course']);
  assert.deepEqual(await who('https://github.com/owner/repo'), ['github']);
  assert.deepEqual(await who('https://www.youtube.com/watch?v=AbCdEfGhIj0'), ['youtube']);
  assert.deepEqual(await who('https://www.youtube.com/playlist?list=PLabcdefghijklmnopqrstuvwxyz012345'), ['playlist']);
  assert.deepEqual(await who('https://example.com/an/article'), ['page']);
});

test('#2256 S2 the service and the bench both build their chain from createSourceFetcher, and neither builds its own', () => {
  for (const p of ['scripts/extract-once.mjs', 'scripts/extract-bench.mjs']) {
    const s = fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
    assert.match(s, /createSourceFetcher\(/, `${p} reads links through the one chain`);
    for (const w of ['withArxiv', 'withCourse', 'withKaggleWhitepaper', 'withGitHub', 'withYouTube', 'createFetcher(']) assert.ok(!s.includes(w), `${p} builds no chain of its own (${w})`);
    // and the extractor is configured from the same places: the registry filter and the three env-read settings
    for (const k of ['extractorRegistry(', 'extractTimeoutMs()', 'extractWindowConcurrency()', 'extractReasoning()']) assert.ok(s.includes(k), `${p} uses ${k}`);
  }
});
