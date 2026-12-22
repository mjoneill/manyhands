/**
 * #2268 — a Kaggle whitepaper link (kaggle.com/whitepaper-<slug>) is an app shell: Kaggle's app loads the document, and the
 * page itself carries only its title and authors. Reading the document would mean driving an undocumented internal API
 * with the page's anti-forgery handshake, which the PO ruled out (2026-12-07). So the share is recorded as WITHHELD,
 * saying why and naming the title and authors, and never as a complete 5 KB source. Sharing the whitepaper's own PDF
 * link reads it through the PDF path.
 *
 *   W1  kaggleWhitepaperSlug: kaggle.com and www.kaggle.com /whitepaper-<slug> → the slug; anything else → null
 *   W2  the shell → a refusal that says withheld, why, the title and the authors, and how to have it read
 *   W3  CONTROL: another kaggle.com page and any other host go to the page reader unchanged
 *   W4  a whitepaper page that does carry its text (if Kaggle ever renders it) is read as it is
 *   W5  through intake: the share is a failed job (not retried, no run, no model call) and the room is told why
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer } from './helpers/harness.mjs';
import { createIntake } from '../core/knowledge-extraction-intake.mjs';
import { kaggleWhitepaperSlug, withKaggleWhitepaper } from '../core/knowledge-extraction-kaggle.mjs';

const WP = 'https://www.kaggle.com/whitepaper-agents';
/** The shape of the real shell (2026-12-07): meta lines, scripts, no body text. Names here are placeholders. */
const SHELL = `<!DOCTYPE html><html lang="en"><head><title>Agents | Kaggle</title>
<meta name="description" content="Authors: A. Writer, B. Writer &amp; C. Writer" />
<meta property="og:title" content="Agents" />
<meta property="og:description" content="Authors: A. Writer, B. Writer &amp; C. Writer" />
<script src="/static/assets/app.js"></script></head><body><div id="root"></div></body></html>`;
const shellPage = async (u) => ({ text: 'Agents | Kaggle', encodingFormat: 'text/html', finalUrl: u, raw: SHELL });

test('#2268 W1 a whitepaper link is recognised, and nothing else is', () => {
  for (const [u, slug] of [[WP, 'agents'], ['https://kaggle.com/whitepaper-agent-companion', 'agent-companion'], ['https://www.kaggle.com/whitepaper-agents/', 'agents']]) assert.equal(kaggleWhitepaperSlug(u), slug, u);
  for (const u of ['http://www.kaggle.com/whitepaper-agents', 'https://www.kaggle.com/competitions/titanic', 'https://www.kaggle.com/whitepaper-agents/extra',
    'https://www.kaggle.com/whitepaper-', 'https://example.test/whitepaper-agents', 'https://notkaggle.com/whitepaper-agents', 'nope']) assert.equal(kaggleWhitepaperSlug(u), null, u);
});

test('#2268 W2 the shell is withheld, and the refusal says why, what it is, and how to have it read', async () => {
  const f = withKaggleWhitepaper(shellPage);
  await assert.rejects(f(WP), (e) => {
    assert.match(e.message, /^withheld: Kaggle loads this whitepaper in its app, and the page itself carries only the title and authors/);
    assert.ok(e.message.includes('"Agents"'), 'names the title');
    assert.ok(e.message.includes('Authors: A. Writer, B. Writer & C. Writer'), 'names the authors, entities decoded');
    assert.match(e.message, /PDF link/);
    return true;
  });
});

test('#2268 W3 CONTROL: other links reach the page reader unchanged', async () => {
  const seen = [];
  const f = withKaggleWhitepaper(async (u) => { seen.push(u); return { text: `PAGE ${u}` }; });
  for (const u of ['https://www.kaggle.com/competitions/titanic', 'https://example.test/whitepaper-agents']) assert.equal((await f(u)).text, `PAGE ${u}`);
  assert.equal(seen.length, 2);
});

test('#2268 W4 a whitepaper page that carries its text is read as it is', async () => {
  const text = Array.from({ length: 30 }, (_, i) => `Paragraph ${i}: agents combine a model, tools and an orchestration layer.`).join('\n');
  const got = { text, encodingFormat: 'text/html', raw: `<html><body>${text}</body></html>` };
  assert.equal(await withKaggleWhitepaper(async () => got)(WP), got);
});

let SRV, DIR;
before(async () => { DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-kaggle-2268-')); SRV = await startRestServer({}); });
after(async () => { await SRV?.stop(); if (DIR) fs.rmSync(DIR, { recursive: true, force: true }); });

test('#2268 W5 through intake: a failed job, told once, no run', async () => {
  const stateFile = path.join(DIR, 'state.json');
  const cursor = (await (await fetch(`${SRV.baseUrl}/api/conversations?afterSeq=start&limit=200`)).json()).nextAfterSeq;
  fs.writeFileSync(stateFile, JSON.stringify({ cursor }));
  const told = [];
  // a job never seen before: no outcome, nothing next (the shape a fresh extractor answers with)
  const extractor = { state: async () => ({}), run: async () => assert.fail('no run for a withheld source'), resume: async () => assert.fail('no resume') };
  const intake = createIntake({ boardUrl: SRV.baseUrl, stateFile, sourcesDir: path.join(DIR, 'sources'), fetchSource: withKaggleWhitepaper(shellPage), extractor,
    modelKey: 'fake', prompt: 'p', sharers: new Set(['person-a']), report: async (e) => { told.push(e); return { ok: true }; } });
  await fetch(`${SRV.baseUrl}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author: 'person-a', body: `/extract read this ${WP}` }) });
  const tick = await intake.tick();
  assert.equal(tick.started.length, 0);
  const f = tick.failed.find((x) => x.url === WP);
  assert.match(f?.reason ?? '', /^fetch: withheld: Kaggle loads this whitepaper/);
  const fails = told.filter((e) => e.kind === 'fail');
  assert.equal(fails.length, 1); assert.equal(fails[0].retry, false);
  assert.equal(told.filter((e) => e.kind === 'start' || e.kind === 'finish').length, 0);
});
