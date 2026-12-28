/**
 * #2770 — A LIMITED MEMORY LIST IS THE NEWEST ROWS, AND THE RUNNER COUNTS THE OLDER NOTES FROM THE TOTAL.
 *
 *   N1 sixty notes created through the memory API, with non-date order: limit=50 returns the newest 50, newest first;
 *      without a limit the original (unsorted) order is unchanged.
 *   N2 the real runner reads 60 notes: the wake carries exactly the newest 10 and says 50 older ones are not shown.
 *
 * Synthetic seats only: nolla is the note writer and bram is the human who wakes her.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const SEAT = 'nolla';
const HUMAN = 'bram';
const NOTE_COUNT = 60;

const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 60 real notes created through the API, with distinct dates whose newest order is not the creation order. */
async function noteFixture(base) {
  const notes = [];
  let lastMs = 0;
  const waitForNewMs = async () => { while (Date.now() <= lastMs) await sleep(1); };
  for (let i = 0; i < NOTE_COUNT; i++) {
    await waitForNewMs();
    const body = `N2770-NOTE-${String(i).padStart(2, '0')}-END`;
    const made = await api(base, 'POST', '/api/memories', {
      owner: SEAT, title: `note ${i}`, body, tags: ['agent-memory'], by: SEAT,
    });
    assert.equal(made.status, 201, made.text.slice(0, 300));
    notes.push({ id: made.body.id, index: i, title: `note ${i}`, body, updatedAt: made.body.updatedAt });
    lastMs = Date.parse(made.body.updatedAt);
  }
  // Revise ten early notes after all 60 exist so the newest dates belong to those notes, not the last ones created.
  for (let i = 0; i < 10; i++) {
    await waitForNewMs();
    const revised = await api(base, 'PATCH', `/api/memories/${notes[i].id}`, { body: notes[i].body, by: SEAT });
    assert.equal(revised.status, 200, revised.text.slice(0, 300));
    notes[i].updatedAt = revised.body.updatedAt;
    lastMs = Date.parse(revised.body.updatedAt);
  }
  const newest = [...notes].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  return { notes, newest };
}

function fakeModel() {
  const calls = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      calls.push(JSON.parse(raw));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'REPLY: noted' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 50, completion_tokens: 10 },
      }));
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({
    calls, baseUrl: `http://127.0.0.1:${srv.address().port}`,
    stop: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(r); }),
  })));
}

function runOnce(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [new URL('../scripts/guest-once.mjs', import.meta.url).pathname, '--seat', SEAT], {
      env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    p.stdout.on('data', (c) => { out += c; });
    p.stderr.on('data', (c) => { err += c; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

test('#2770 N1 memories limit=50 returns the newest 50 newest first; no limit keeps the original order', async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [] }) });
  try {
    const { notes, newest } = await noteFixture(srv.baseUrl);
    const full = await api(srv.baseUrl, 'GET', `/api/memories?owner=${SEAT}`);
    assert.equal(full.status, 200, full.text.slice(0, 300));
    assert.equal(full.body.total, NOTE_COUNT);
    assert.equal(full.body.memories.length, NOTE_COUNT);
    // The graph reads these notes in reverse creation order; the unlimited route leaves that order alone.
    assert.deepEqual(full.body.memories.map((m) => m.id), [...notes].reverse().map((n) => n.id),
      'no limit returns all 60 in their original order');

    const limited = await api(srv.baseUrl, 'GET', `/api/memories?owner=${SEAT}&limit=50`);
    assert.equal(limited.status, 200, limited.text.slice(0, 300));
    assert.equal(limited.body.total, NOTE_COUNT, 'total stays the full filtered count');
    assert.equal(limited.body.memories.length, 50, 'at most 50 rows');
    assert.deepEqual(limited.body.memories.map((m) => m.id), newest.slice(0, 50).map((n) => n.id),
      'the 50 newest notes, newest first (ties by id)');
    for (let i = 1; i < limited.body.memories.length; i++) {
      assert.ok(limited.body.memories[i - 1].updatedAt >= limited.body.memories[i].updatedAt, `row ${i} is newest first`);
    }
  } finally {
    await srv.stop();
  }
});

test('#2770 N2 the real runner reads 60 notes: exactly the newest 10 are shown and 50 older are named', { timeout: 60000 }, async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [] }) });
  const model = await fakeModel();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-newest-2770-'));
  try {
    const { notes, newest } = await noteFixture(srv.baseUrl);
    const made = await api(srv.baseUrl, 'POST', '/api/agents', {
      seatKey: SEAT, prompt: `You are ${SEAT}.`, by: HUMAN,
      model: { model: 'fake', protocol: 'openai-completions', baseUrl: model.baseUrl },
      residency: 'resident', contextPolicy: 'artifact-only', toolGrants: [],
    });
    assert.equal(made.status, 201, made.text.slice(0, 300));
    const mention = await api(srv.baseUrl, 'POST', '/api/conversations', { author: HUMAN, body: `@${SEAT} WAKE-2770` });
    assert.equal(mention.status, 201, mention.text.slice(0, 300));

    const r = await runOnce({ SCRUM_BOARD_URL: srv.baseUrl, SCRUM_GUEST_STATE_FILE: path.join(dir, 'state.json') });
    assert.equal(r.code, 0, r.err + r.out);
    assert.equal(model.calls.length, 1, `one wake, one model call: ${r.out.slice(-1000)}`);
    const page = model.calls[0].messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');

    const shown = [...page.matchAll(/N2770-NOTE-(\d+)-END/g)].map((m) => notes[Number(m[1])].id);
    assert.equal(shown.length, 10, `exactly ten note bodies are shown: ${shown.join(', ')}`);
    assert.deepEqual(new Set(shown), new Set(newest.slice(0, 10).map((n) => n.id)), 'the ten shown are the newest ten');
    assert.match(page, /These are your newest 10 notes\. You have 50 older ones that aren't shown\./,
      'the runner names 60 - 10 = 50 older notes, not unknown');
  } finally {
    await model.stop();
    await srv.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
