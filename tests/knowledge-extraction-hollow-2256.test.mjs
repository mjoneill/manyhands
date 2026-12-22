/**
 * #2256 slice 1 — a HOLLOW read is never called complete. A fetched page whose text is too short to be the thing that was
 * shared (a video page's footer, a script-rendered page's bare title) is a failed job, said in the room, and the model is
 * never asked about it.
 *
 * Before: 4 of 47 shared sources were page chrome, and every one became a run with 1-4 junk claims and no failure. The
 * texts below are the four the extractor stored (sources/<hash>.txt), copied byte for byte: 15, 25, 236 and 253 bytes. The
 * smallest REAL source it stored is 3,490 bytes. The floor, 700 characters of text, sits between them with room either side.
 *
 * ROWS
 *   H1  each of the four real hollow texts: a failed job whose reason says `hollow` and names the length; no run is
 *       created, no model call is made; the room is told once, as a failure that is not retried
 *   H2  CONTROL: a real-sized text from the same share path is extracted as before (so H1 is the floor, not a broken path)
 *   H3  the rule itself: length after collapsing whitespace, so a page of padding is still hollow; 699 is hollow, 700 is not
 *   H4  a source that really IS short gets through: its sharer posts the link again with "re-run", and it is extracted.
 *       The failure only says the text is too short to read, not that it is junk, and says how to get it read (review 5d5b255a)
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startRestServer } from './helpers/harness.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { HAVE_PY, PY, startExecutor, killExecutor, tmpStore } from './helpers/graph-executor-proc.mjs';
import { createExtractor } from '../core/knowledge-extraction.mjs';
import { createIntake } from '../core/knowledge-extraction-intake.mjs';
import { hollowReason, HOLLOW_MIN_CHARS } from '../core/knowledge-blocks.mjs';

const SKIP = HAVE_PY ? false : `UNAVAILABLE: no python with pyoxigraph at ${PY}`;

const FOOTER = 'About Press Copyright Contact us Creators Advertise Developers Terms Privacy Policy & Safety How YouTube works Test new features NFL Sunday Ticket &copy; 2026 Google LLC';
const HOLLOW = {
  'a whitepaper page that renders by script (title only)': 'Agents | Kaggle',
  'its companion, the same way': 'Agents Companion | Kaggle',
  'a video page: title and footer, no transcript': `Why Employees Are More Ready for AI Than Their Companies - YouTube\n${FOOTER}`,
  'another video page': `Live at MAICON 2026: Why Higher Ed Is Failing to Dream Big Enough with AI - YouTube\n${FOOTER}`,
};
/** A real-sized article: the model's one item anchors to its second line. */
const REAL = ['What is a harness?', 'A harness is the layer between a model and the world.',
  ...Array.from({ length: 40 }, (_, i) => `Line ${i} of the article explains one more part of how the harness carries state between turns.`)].join('\n');

let exec, client, SRV, DIR, STORE;
before(async () => {
  if (SKIP) return;
  DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kx-hollow-2256-'));
  STORE = tmpStore('kx-hollow-');
  exec = await startExecutor({ store: STORE, datasetId: 'kx-hollow', create: true });
  client = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: 'kx-hollow', timeoutMs: 30000 });
  SRV = await startRestServer({});
});
after(async () => { await SRV?.stop(); await killExecutor(exec); if (DIR) fs.rmSync(DIR, { recursive: true, force: true }); if (STORE) fs.rmSync(STORE, { recursive: true, force: true }); });

// #2374: a link is read only when the post ASKS. Every share in this file asks, so its rows test what an asked link does.
const post = async (author, body) => (await fetch(`${SRV.baseUrl}/api/conversations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ author, body: `/extract ${body}` }) })).json();
async function cursorNow() { return (await (await fetch(`${SRV.baseUrl}/api/conversations?afterSeq=start&limit=200`)).json()).nextAfterSeq; }

function intakeFor(url, text) {
  const stateFile = path.join(DIR, `state-${crypto.randomUUID()}.json`);
  const model = { bodies: [], async send(body) { this.bodies.push(body); return { status: 200, json: { title: 't', synopsis: 's', items: [{ block: 1, type: 'definition', span: 'A harness is the layer between a model and the world.', subject: 'harness', predicate: 'scrum:relatedTo', object: 'model' }] } }; } };
  const runs = { made: [], async ensureProcedureVersion() { return 'https://scrumboard.local/procedure-version/pv1'; },
    async createRun() { const iri = `https://scrumboard.local/activity/run-${crypto.randomUUID()}`; this.made.push(iri); return iri; }, async generated() {} };
  const told = [];
  const extractor = createExtractor({ graphClient: client, runs, model, registry: new Set(['scrum:relatedTo']), actor: 'extractor' });
  const fetchSource = async (u) => { if (u !== url) throw new Error(`fetch: not this row's url (${u})`); return { text, encodingFormat: 'text/html' }; };
  const intake = createIntake({ boardUrl: SRV.baseUrl, stateFile, sourcesDir: path.join(DIR, 'sources'), fetchSource, extractor, modelKey: 'fake', prompt: 'p',
    sharers: new Set(['person-a']), report: async (e) => { told.push(e); return { ok: true }; } });
  return { intake, model, runs, told, stateFile };
}
async function shareOnce(url, text) {
  const cursor = await cursorNow();
  const x = intakeFor(url, text);
  fs.writeFileSync(x.stateFile, JSON.stringify({ cursor }));
  await post('person-a', `Worth a read: ${url}`);
  return { ...x, tick: await x.intake.tick() };
}

test('#2256 H1 each real hollow page is a failed job that says why: no run, no model call, one failure report, not retried', { skip: SKIP }, async () => {
  for (const [what, text] of Object.entries(HOLLOW)) {
    const url = `https://example.test/hollow/${crypto.randomUUID()}`;
    const { tick, model, runs, told } = await shareOnce(url, text);
    assert.equal(tick.started.length, 0, `${what}: no job started`);
    const f = tick.failed.find((x) => x.url === url);
    assert.ok(f, `${what}: it is a FAILED job (${JSON.stringify(tick)})`);
    assert.match(f.reason, /^too short to read: /, `${what}: the reason says it is too short to read`);
    assert.match(f.reason, /re-run/, `${what}: and says how to have it read anyway`);
    assert.match(f.reason, new RegExp(`\\b${text.replace(/\s+/g, ' ').trim().length} characters\\b`), `${what}: and names the length it saw`);
    assert.equal(model.bodies.length, 0, `${what}: the model is never asked about page chrome`);
    assert.equal(runs.made.length, 0, `${what}: no run record is made`);
    const fails = told.filter((e) => e.kind === 'fail');
    assert.equal(fails.length, 1, `${what}: the room is told once`);
    assert.equal(fails[0].retry, false);
    assert.match(fails[0].reason, /^too short to read: /);
    assert.equal(told.filter((e) => e.kind === 'start').length, 0, `${what}: no "started" post for a job that never ran`);
  }
});

test('#2256 H2 CONTROL: a real-sized page on the same path is extracted as before', { skip: SKIP }, async () => {
  const url = `https://example.test/real/${crypto.randomUUID()}`;
  const { tick, model } = await shareOnce(url, REAL);
  assert.deepEqual(tick.failed, []);
  assert.equal(tick.started.length, 1);
  assert.equal(tick.started[0].outcome, 'complete');
  // #2291: the reading is one call, as before. The page's ~3,600 characters below its one claim are an unclaimed stretch,
  // so ONE second-look call follows, and only one: it is the targeted pass, not a second reading
  assert.equal(model.bodies.length, 2);
  assert.doesNotMatch(model.bodies[0].messages[1].content, /^This passage comes from inside a longer source/);
  assert.match(model.bodies[1].messages[1].content, /^This passage comes from inside a longer source/);
});

test('#2256 H3 the rule: characters after collapsing whitespace; 699 is hollow, 700 is not', () => {
  assert.equal(HOLLOW_MIN_CHARS, 700);
  assert.equal(hollowReason('x'.repeat(700)), null);
  assert.match(hollowReason('x'.repeat(699)), /^too short to read: 699 characters of text/);
  assert.match(hollowReason(`${'   \n\t'.repeat(500)}Agents | Kaggle${' '.repeat(2000)}`), /^too short to read: 15 characters/, 'padding is not content');
  assert.equal(hollowReason('a b', { minChars: 3 }), null);
  for (const t of Object.values(HOLLOW)) assert.ok(hollowReason(t), `hollow: ${t.slice(0, 30)}`);
  assert.equal(hollowReason(REAL), null);
});

test('#2256 H4 a source that really is short is read when its sharer posts it again with "re-run"', { skip: SKIP }, async () => {
  const url = `https://example.test/memo/${crypto.randomUUID()}`;
  const memo = ['What is a harness?', 'A harness is the layer between a model and the world.', 'That is the whole memo.'].join('\n');
  const first = await shareOnce(url, memo);
  assert.equal(first.tick.started.length, 0, 'the first share fails as too short');
  assert.ok(first.tick.failed.some((f) => f.url === url));
  const cursor = await cursorNow();
  fs.writeFileSync(first.stateFile, JSON.stringify({ cursor }));
  await post('person-a', `re-run ${url}`);
  const again = await first.intake.tick();
  assert.deepEqual(again.failed, [], 'the re-run is not refused for length');
  assert.equal(again.started.length, 1, 'it runs');
  assert.equal(again.started[0].outcome, 'complete');
  assert.equal(first.model.bodies.length, 1, 'one model call: the re-run\'s');
});
