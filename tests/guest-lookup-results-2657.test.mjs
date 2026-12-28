/**
 * #2657 — THE RUNNER CARRIES WHAT ITS LOOKUPS RETURNED TO THE BOARD, AND NOWHERE ELSE.
 *
 *   R1  a wake that looked up: the ledger row carries `lookupResults` (index, call id, the text the model was handed), and
 *       the board body built from it (rowToBoard) carries them too; `toolHops` still holds no text;
 *   R2  when the board refuses the row, the copy kept in the local ledger file has NO lookup text (the sweep and a redaction
 *       never reach that file), and says how many there were;
 *   R3  a wake that did not look up carries none.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guestOnce } from '../core/guest-loop.mjs';
import { rowToBoard } from '../core/model-call-row.mjs';

const AGENT = { seatKey: 'pip', name: 'Pip', systemPrompt: 'answer', residency: 'guest', toolGrants: ['card_get'], model: { model: 'm', protocol: 'openai-completions' } };
const WAKE = { id: 'w1', kind: 'mention', author: 'bo', body: '@pip what is on card 7?', createdAt: '2026-12-27T10:01:00Z' };
const MARK = 'plover-reed-2657';

function rig({ sink = 'ok', looks = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lookup-2657-'));
  const rows = []; let n = 0;
  const run = () => guestOnce({
    agent: AGENT, wake: WAKE,
    execute: async () => ({ rows: [{ id: 7, title: `${MARK} title` }] }),
    callModel: async () => (n++ === 0 && looks
      ? { text: '', toolCalls: [{ id: 'k1', name: 'card_get', arguments: { id: 7 } }], usage: { promptTokens: 5, completionTokens: 2 } }
      : { text: 'Card 7 is about the plover.', toolCalls: [], stopReason: 'stop', usage: { promptTokens: 9, completionTokens: 6 } }),
    post: async () => ({ id: 'p-1' }),
    ledgerSink: async (row) => { if (sink !== 'ok') throw new Error('board down'); rows.push(row); return { id: 'r-1' }; },
    withheldStateFile: path.join(dir, 'pip.withheld.json'), ledgerFile: path.join(dir, 'ledger.jsonl'),
    writeMemory: async () => ({ id: 'm1' }),
  });
  return { dir, rows, run, ledgerFile: path.join(dir, 'ledger.jsonl') };
}

test('R1 a wake that looked up carries its lookup results to the board, and toolHops holds no text', async () => {
  const r = rig();
  try {
    await r.run();
    assert.equal(r.rows.length, 1);
    const row = r.rows[0];
    assert.equal(row.lookupResults?.length, 1, JSON.stringify(Object.keys(row)));
    assert.equal(row.lookupResults[0].index, 0);
    assert.equal(row.lookupResults[0].hopId, 'k1');
    assert.match(row.lookupResults[0].text, new RegExp(MARK));
    assert.ok(!JSON.stringify(row.toolHops).includes(MARK), 'toolHops holds no text');
    const body = rowToBoard(row, AGENT);
    assert.deepEqual(body.lookupResults, row.lookupResults, 'the board body carries them');
  } finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
});

test('R2 when the board refuses the row, the local file keeps no lookup text', async () => {
  const r = rig({ sink: 'refuse' });
  try {
    await r.run();
    const file = fs.readFileSync(r.ledgerFile, 'utf8');
    assert.ok(file.includes('board down'), 'CONTROL: the row went to the file');
    assert.ok(!file.includes(MARK), 'no lookup text in the file');
    const kept = JSON.parse(file.trim().split('\n').pop());
    assert.equal(kept.lookupResults, '1 not kept');
  } finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
});

test('R3 a wake that did not look up carries none', async () => {
  const r = rig({ looks: false });
  try {
    await r.run();
    assert.deepEqual(r.rows[0].lookupResults ?? [], []);
  } finally { fs.rmSync(r.dir, { recursive: true, force: true }); }
});
