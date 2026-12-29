/**
 * #2780 — a freeze of the board's main thread says what the time went on.
 *
 *   F1  THE LINE, from given readings: working hard, bringing memory back, and standing in line each read as what they are.
 *   F2  JOBS AND CLEAN-UPS are the ones inside the freeze, counted only for their part of it.
 *   F3  A SHORT ONE says nothing, and a reading or a log that throws reaches nobody.
 *   F4  A REAL BUSY PROCESS: a loop that computes is own-work, and a named job in it is named.
 *   F5  A REAL STOPPED PROCESS: one that was not running at all is waiting.
 *   F6  THE BOARD: stopped for a second, it logs one line and answers again; at 0 it logs none.
 *   F7  THE CARD INDEX names its reading, its text and its write, and its answers are what they were.
 *   F8  A LARGE GRAPH ANSWER names the time spent taking it apart.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { freezeLine, watchFreezes, job, verdict } from '../core/freeze-watch.mjs';
import { createCardIndexer } from '../core/card-index.mjs';
import { createGraphClient } from '../core/graph-client.mjs';
import { makeBoardFixture, startRestServer } from './helpers/harness.mjs';

const MODULE = new URL('../core/freeze-watch.mjs', import.meta.url).href;
const reading = (o = {}) => ({ userCPUTime: 0, systemCPUTime: 0, minorPageFault: 0, majorPageFault: 0, ...o });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const parse = (line) => { const m = /freeze: (\d+)ms own=(\d+)ms system=(\d+)ms waiting=(\d+)ms fetches=(\d+) \(disk=(\d+)\) cleanup=(\d+)ms\/(\d+) jobs=(\S+) mostly=(\S+)$/.exec(line); assert.ok(m, line); const n = m.slice(1, 9).map(Number); return { ms: n[0], own: n[1], system: n[2], waiting: n[3], fetches: n[4], disk: n[5], cleanup: n[6], passes: n[7], jobs: m[9], mostly: m[10] }; };

test('F1 THE LINE: each kind of freeze reads as what it is', () => {
  const at = Date.parse('2026-01-02T03:04:05.678Z');
  const of = (after, ms = 5000) => freezeLine({ at, ms, before: reading({ userCPUTime: 1000, minorPageFault: 7, majorPageFault: 3 }), after, from: 0, to: ms + 250 });
  const work = of(reading({ userCPUTime: 4_001_000, systemCPUTime: 200_000, minorPageFault: 9007, majorPageFault: 3 }));
  assert.equal(work, '2026-01-02T03:04:05.678Z freeze: 5000ms own=4000ms system=200ms waiting=800ms fetches=9000 (disk=0) cleanup=0ms/0 jobs=- mostly=own-work', 'work that also takes new memory is still work');
  const memory = parse(of(reading({ userCPUTime: 901_000, systemCPUTime: 2_100_000, minorPageFault: 40_007, majorPageFault: 1203 })));
  assert.deepEqual([memory.own, memory.system, memory.waiting, memory.fetches, memory.disk, memory.mostly], [900, 2100, 2000, 41200, 1200, 'memory']);
  assert.equal(parse(of(reading({ userCPUTime: 101_000, minorPageFault: 407, majorPageFault: 3 }))).mostly, 'waiting');
  assert.equal(parse(of(reading({ userCPUTime: 9_001_000, systemCPUTime: 2_000_000, minorPageFault: 7, majorPageFault: 3 }))).waiting, 0, 'helper threads never make waiting negative');
  assert.deepEqual([[600, 0], [599, 1000], [599, 999]].map(([own, fetches]) => verdict({ ms: 1000, own, fetches })), ['own-work', 'memory', 'waiting'], 'the edges');
});

test('F2 JOBS AND CLEAN-UPS: only their part inside the freeze', () => {
  const span = (name, start, end) => ({ name, start, end });
  const line = parse(freezeLine({ at: 0, ms: 4000, before: reading(), after: reading(), from: 10_000, to: 14_000,
    jobs: [span('before', 8000, 10_100), span('across', 9000, 11_500), span('within', 12_000, 12_900), span('after', 14_000, 15_000)],
    cleanups: [span('', 9900, 10_100), span('', 13_000, 13_250), span('', 15_000, 16_000)] }));
  assert.equal(line.jobs, 'across:1500ms,within:900ms', 'a sliver under 200 ms is not worth a name');
  assert.deepEqual([line.cleanup, line.passes], [350, 2]);
});

test('F3 A SHORT ONE says nothing, and nothing it does can break the board', () => {
  let t = 0; const lines = []; let usage = () => reading();
  const w = watchFreezes({ overMs: 3000, everyMs: 250, clock: () => t, wall: () => 0, usage: () => usage(), log: (l) => { lines.push(l); if (l.includes('4000ms')) throw new Error('the log is full'); }, settleMs: 0 });
  try {
    t = 250; w.tick(); t = 3499; w.tick(); assert.equal(lines.length, 0, 'a late tick under 3 s is no freeze');
    t = 6749; w.tick(); assert.equal(parse(lines[0]).ms, 3000, 'CONTROL: 3 s is one, and the timer’s own 250 ms is not counted');
    t = 10_999; assert.doesNotThrow(() => w.tick()); assert.equal(lines.length, 2);
    usage = () => { throw new Error('no reading'); }; t = 20_000; assert.doesNotThrow(() => w.tick()); assert.equal(lines.length, 2);
    usage = () => reading({ userCPUTime: 9e9 }); t = 24_000; w.tick(); assert.equal(lines.length, 2, 'a freeze with no reading from before it is not measured from an older one');
    t = 28_000; w.tick(); assert.equal(lines.length, 3, 'and it goes on watching'); assert.equal(parse(lines[2]).own, 0);
  } finally { w.stop(); }
  assert.equal(job('x', () => 7), 7); assert.throws(() => job('x', () => { throw new TypeError('mine'); }), /mine/, 'a job answers and fails as it did');
});

test('F3b A LOG THAT THROWS after the short wait does not end the process', { timeout: 20000 }, async () => {
  const c = child(`watchFreezes({ overMs: 200, everyMs: 50, log: () => { console.log('tried', 1); throw new Error('the log is full'); } }); setTimeout(() => { const t = Date.now(); while (Date.now() - t < 700); }, 200); setTimeout(() => console.log('still here', 2), 1500);`);
  try { for (let i = 0; i < 100 && !c.text().includes('still here 2') && c.p.exitCode == null; i++) await wait(100); assert.match(c.text(), /tried 1[\s\S]*still here 2/, 'a crash prints this source, so the words alone prove nothing'); } finally { c.p.kill('SIGKILL'); }
});

const child = (body) => { const p = spawn(process.execPath, ['--input-type=module', '-e', `import { watchFreezes, job } from ${JSON.stringify(MODULE)}; watchFreezes({ overMs: 500 }); const end = setTimeout(() => process.exit(0), 20000); ${body}`], { stdio: ['ignore', 'pipe', 'pipe'] }); let text = ''; p.stderr.on('data', (d) => { text += d; }); p.stdout.on('data', (d) => { text += d; }); return { p, text: () => text, line: async () => { for (let i = 0; i < 100; i++) { const l = text.split('\n').find((x) => / freeze: .* mostly=/.test(x)); if (l) return parse(l); await wait(100); } assert.fail(`no line: ${text.slice(0, 400)}`); } }; };

test('F4 A REAL BUSY PROCESS is own-work, by name', { timeout: 40000 }, async () => {
  const c = child(`setTimeout(() => job('count', () => { const t = process.cpuUsage().user; let x = 0; while (process.cpuUsage().user - t < 1_500_000) for (let i = 0; i < 1e5; i++) x += i % 7; globalThis.x = x; }), 400);`);
  try { const l = await c.line(); assert.match(l.jobs, /^count:\d+ms$/); assert.ok(l.own >= 1400, JSON.stringify(l)); if (l.ms < 2300) assert.equal(l.mostly, 'own-work', JSON.stringify(l)); } finally { c.p.kill('SIGKILL'); }
});

test('F4b EVERY CLEAN-UP of a freeze is counted, not the last few hundred', { timeout: 40000 }, async () => {
  const c = child(`setTimeout(() => { const t = performance.now(); let n = 0; while (n < 240_000 || performance.now() - t < 1000) { globalThis.x = new Array(1000).fill(n++).map((v) => ({ v })); } }, 400);`);
  try { const l = await c.line(); assert.ok(l.passes > 200, JSON.stringify(l)); assert.ok(l.cleanup > 0 && l.cleanup <= l.ms + 260, JSON.stringify(l)); } finally { c.p.kill('SIGKILL'); }
});

test('F5 A REAL STOPPED PROCESS is waiting', { timeout: 40000 }, async () => {
  const c = child(`setTimeout(() => console.log('up'), 400);`);
  try { for (let i = 0; i < 100 && !c.text().includes('up'); i++) await wait(50); c.p.kill('SIGSTOP'); await wait(1500); c.p.kill('SIGCONT');
    const l = await c.line(); assert.ok(l.ms >= 1000 && l.waiting >= 900, JSON.stringify(l)); assert.equal(l.mostly, 'waiting', JSON.stringify(l)); assert.equal(l.jobs, '-'); } finally { c.p.kill('SIGKILL'); }
});

test('F6 THE BOARD says it once and answers again; at 0 it says nothing', { timeout: 60000 }, async () => {
  for (const [value, lines] of [['700', 1], ['0', 0]]) {
    const rest = await startRestServer({ board: makeBoardFixture(), env: { SCRUM_FREEZE_MS: value } });
    try {
      await wait(1200); const before = rest.stderr().split('\n').filter((l) => / freeze: /.test(l)).length;
      rest.kill('SIGSTOP'); await wait(1800); rest.kill('SIGCONT');
      assert.equal((await fetch(`${rest.baseUrl}/api/health`)).status, 200); await wait(900);
      const said = rest.stderr().split('\n').filter((l) => / freeze: /.test(l)).slice(before);
      if (!lines) assert.deepEqual(said, []); else assert.equal(said.filter((l) => parse(l).ms >= 1200).length, 1, said.join('\n'));   // a busy machine may add a short one of its own
    } finally { await rest.stop(); }
  }
});

const spin = (ms) => { const t = performance.now(); while (performance.now() - t < ms); };
const heard = async (fn) => { const lines = []; const w = watchFreezes({ overMs: 100, everyMs: 50, log: (l) => lines.push(l) }); try { await wait(120); await fn(); await wait(400); } finally { w.stop(); } return lines.join('\n'); };

// how long a named job took: at least its spin, and a busy machine only makes it longer
const took = (said, name) => Number(new RegExp(`[=,]${name}:(\\d+)ms`).exec(said)?.[1] ?? assert.fail(`${name} is not named: ${said}`));

test('F7 THE CARD INDEX names its reading, its text and its write', { timeout: 30000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeze2780-'));
  try {
    const slow = { ...fs, writeFileSync: (...a) => { spin(350); return fs.writeFileSync(...a); } };
    const docs = [{ id: 'a', title: 'harbor', description: 'light' }];
    const indexer = (fsImpl) => createCardIndexer({ file: path.join(dir, 'ix.jsonl'), model: () => 'm', embed: async (texts) => texts.map(() => [1, 0]), snapshot: async () => ({ docs }), maxEmbed: 8, maxEmbedChars: 6000, restMs: 0, timeoutMs: 1000, log: () => {}, fsImpl });
    const ix = indexer(slow); const stringify = JSON.stringify;
    const said = await heard(async () => {
      JSON.stringify = (v, ...a) => { if (v?.vec) spin(250); return stringify(v, ...a); };   // a large index takes long to put into words
      try { const r = await ix.advance(); assert.equal(r.accepted, 1); } finally { JSON.stringify = stringify; }
    });
    assert.ok(took(said, 'card-index-write') >= 350, said); assert.ok(took(said, 'card-index-text') >= 250, said); assert.doesNotMatch(said, /card-index-read/);
    assert.equal(ix.read().rows.length, 1, 'and the index is written as before');
    const again = indexer({ ...fs, readFileSync: (...a) => { spin(300); return fs.readFileSync(...a); } });
    const read = await heard(async () => { assert.equal(again.read().rows.length, 1); }); assert.ok(took(read, 'card-index-read') >= 300, read);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('F8 A LARGE GRAPH ANSWER names the time spent taking it apart', { timeout: 30000 }, async () => {
  const text = { toString() { spin(300); return '{"head":{"vars":["a"]},"results":{"bindings":[{"a":{"type":"literal","value":"harbor"}}]}}'; } };
  const client = createGraphClient({ baseUrl: 'http://127.0.0.1:9', fetchImpl: async () => ({ status: 200, text: async () => text }) });
  let r; const said = await heard(async () => { r = await client.query('SELECT ?a WHERE { ?a ?b ?c }'); });
  assert.equal(r.ok, true); assert.equal(r.rows[0].a.value, 'harbor'); assert.ok(took(said, 'graph-answer') >= 300, said);
});
