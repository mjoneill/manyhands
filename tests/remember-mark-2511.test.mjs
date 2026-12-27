// #2511 — a guest's REMEMBER line that names a card is KEPT, never thrown away. If no tool returned that card on the
// wake that wrote it, the note carries a plain mark saying so, and the guest reads the mark with the note every time.
// #1240's accident (a made-up card number remembered as fact) still can't happen quietly: the made-up number comes back
// marked. The mark is only text: it never changes a note's place or priority, and a byte budget measures the note as
// written, so being marked can't push a note out.
//
//   M1  a card not looked up on the wake: stored, with the mark; nothing refused; the row says which cards were unmarked
//   M2  a card a tool returned on the wake: stored as written, no mark
//   M3  the guest's own desk card: no mark when the desk was read on that wake, a mark when it couldn't be read
//   M4  the next wake reads the note with its mark (the newest-ten list)
//   M5  under a memory budget, a marked note is included exactly where the same note unmarked would be
//   M6  a note stored before this change (no mark) reads exactly as before, in both lists
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guestOnce } from '../core/guest-loop.mjs';
import { assembleMemories } from '../core/memory-assemble.mjs';
import { noteMark, withoutNoteMark } from '../core/note-mark.mjs';

const tmpDirs = [];
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });
const tmpLedger = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mark2511-')); tmpDirs.push(d); return path.join(d, 'ledger.jsonl'); };
const lastRow = (f) => JSON.parse(fs.readFileSync(f, 'utf8').trim().split('\n').at(-1));
const WAKE = { kind: 'mention', id: 'm1', author: 'ada', body: '@gizmo what did they say about the runbook?', createdAt: '2026-12-27T05:00:00.000Z' };
const agentWith = (extra = {}) => ({
  seatKey: 'gizmo', residency: 'resident', contextPolicy: 'artifact-only',
  model: { model: 'fake', protocol: 'ollama-native', baseUrl: 'http://127.0.0.1:1' }, toolGrants: [], ...extra,
});
const LINE = '12-27 ada: after Wednesday #2727 is the room\'s to adapt';

async function wakeWith(text, { agent = agentWith(), desk = null, hops = null } = {}) {
  const ledgerFile = tmpLedger();
  const written = []; const errors = [];
  const out = await guestOnce({
    agent, wake: WAKE, ledgerFile, desk,
    callModel: async () => ({ text, toolCalls: [], stopReason: 'stop', usage: {} }),
    ...(hops ? { execute: hops } : {}),
    post: async () => ({ id: 'p1' }),
    writeMemory: async (m) => { written.push(m); return { id: `mem${written.length}` }; },
    onError: (e) => errors.push(String(e)),
  });
  return { out, written, errors, row: lastRow(ledgerFile) };
}

test('#2511 M1 a card no tool returned on the wake: the note is stored with the mark, and nothing is refused', async () => {
  const { written, errors, row } = await wakeWith(`REPLY: Noted.\nREMEMBER: ${LINE}`);
  assert.equal(written.length, 1, 'the note was thrown away');
  assert.equal(written[0].body, LINE + noteMark([2727]));
  assert.match(written[0].body, /\(#2727 wasn't looked up when this was written\)$/);
  assert.equal(written[0].title, LINE, 'the title is the note as written, without the mark');
  assert.equal(row.memoryRefused, undefined, JSON.stringify(row.memoryRefused));
  assert.deepEqual(row.memoryMarked, [{ line: LINE, cards: [2727] }]);
  assert.ok(!errors.some((e) => /not remembered/.test(e)), JSON.stringify(errors));
  // #1240's accident: a made-up number is remembered MARKED, never as a plain fact
  const made = await wakeWith('REPLY: The vocabulary gap is on card 73.\nREMEMBER: vocabulary gap on card 73');
  assert.equal(made.written[0].body, 'vocabulary gap on card 73' + noteMark([73]));
  // two unbacked cards share one mark
  const two = await wakeWith('REPLY: ok\nREMEMBER: #12 and #34 are the same idea');
  assert.equal(two.written[0].body, '#12 and #34 are the same idea' + noteMark([12, 34]));
  assert.match(two.written[0].body, /\(#12, #34 weren't looked up when this was written\)$/);
});

test('#2511 M2 a card a tool returned on the wake: the note is stored exactly as written', async () => {
  const agent = agentWith({ toolGrants: ['card_get'] });
  let call = 0;
  const ledgerFile = tmpLedger(); const written = [];
  await guestOnce({
    agent, wake: WAKE, ledgerFile,
    callModel: async () => (++call === 1
      ? { text: '', toolCalls: [{ id: 't1', name: 'card_get', arguments: { shortId: 2727 } }], stopReason: 'tool_use', usage: {} }
      : { text: `REPLY: Noted.\nREMEMBER: ${LINE}`, toolCalls: [], stopReason: 'stop', usage: {} }),
    execute: async () => ({ ok: true, rows: [{ shortId: 2727 }], returnedIds: [2727], text: '{"shortId":2727}' }),
    post: async () => ({ id: 'p1' }),
    writeMemory: async (m) => { written.push(m); return { id: 'mem1' }; },
  });
  assert.equal(written.length, 1);
  assert.equal(written[0].body, LINE, `marked though #2727 was fetched: ${written[0].body}`);
  assert.equal(lastRow(ledgerFile).memoryMarked, undefined);
});

test('#2511 M3 the guest\'s own desk card: no mark when the desk was read on the wake, a mark when it could not be read', async () => {
  const deskLine = 'my desk is #2509 and the sprint ends Thursday';
  const agent = agentWith({ deskCard: 2509 });
  const read = await wakeWith(`REPLY: ok\nREMEMBER: ${deskLine}`, { agent, desk: async () => ({ shortId: 2509, description: 'the desk' }) });
  assert.equal(read.written[0].body, deskLine, 'the desk was read this wake, yet its number was marked');
  const failed = await wakeWith(`REPLY: ok\nREMEMBER: ${deskLine}`, { agent, desk: async () => { throw new Error('503'); } });
  assert.equal(failed.written[0].body, deskLine + noteMark([2509]), 'an unreadable desk vouches for nothing');
  // the desk vouches only for itself
  const other = await wakeWith('REPLY: ok\nREMEMBER: #2509 points at #2727', { agent, desk: async () => ({ shortId: 2509, description: 'the desk' }) });
  assert.equal(other.written[0].body, '#2509 points at #2727' + noteMark([2727]));
});

test('#2511 M4 the next wake reads the note with its mark', async () => {
  let user = '';
  await guestOnce({
    agent: agentWith(), wake: WAKE, ledgerFile: tmpLedger(),
    memories: async () => [{ id: 'mem1', body: LINE + noteMark([2727]), updatedAt: '2026-12-27T05:01:00.000Z' }],
    callModel: async (m, msgs) => { user = msgs.find((x) => x.role === 'user')?.content ?? ''; return { text: 'REPLY: ok', toolCalls: [], stopReason: 'stop', usage: {} }; },
    post: async () => ({ id: 'p1' }),
  });
  assert.ok(user.includes(`you wrote: "${LINE} (#2727 wasn't looked up when this was written)"`), user.slice(0, 2000));
});

test('#2511 M5 under a byte budget, a marked note is included exactly where the same note unmarked would be', () => {
  const at = (i) => `2026-12-2${i}T00:00:00.000Z`;
  const notes = (mark) => [
    { id: 'a', owner: 'gizmo', title: 'first note', body: 'x'.repeat(300), updatedAt: at(5) },
    { id: 'b', owner: 'gizmo', title: LINE, body: LINE + (mark ? noteMark([2727]) : ''), updatedAt: at(4) },
    { id: 'c', owner: 'gizmo', title: 'third note', body: 'y'.repeat(300), updatedAt: at(3) },
  ];
  // the budget that holds a and the UNMARKED b to the byte, with the footer reserve
  const plain = assembleMemories(notes(false), { owner: 'gizmo', budgetBytes: 10_000 });
  for (let budget = 400; budget < 1400; budget += 1) {
    const u = assembleMemories(notes(false), { owner: 'gizmo', budgetBytes: budget });
    const m = assembleMemories(notes(true), { owner: 'gizmo', budgetBytes: budget });
    assert.deepEqual(m.included, u.included, `budget ${budget}: marked ${JSON.stringify(m.included)} vs unmarked ${JSON.stringify(u.included)}`);
    if (m.included.includes('b')) assert.ok(m.text.includes(LINE + noteMark([2727])), 'the mark is in the text the guest reads');
  }
  assert.deepEqual(plain.included, ['a', 'b', 'c']);
});

test('#2511 M6 a note stored before this change reads exactly as before', () => {
  const old = { id: 'o', owner: 'gizmo', title: 'old', body: 'the sprint review is Thursday', updatedAt: '2026-12-01T00:00:00.000Z' };
  assert.equal(withoutNoteMark(old.body), old.body);
  const a = assembleMemories([old], { owner: 'gizmo', budgetBytes: 1000 });
  assert.equal(a.text, '## old  (o · unset · 2026-12-01)\nthe sprint review is Thursday\n\n');
});

test('#2511 M7 a left-out note keeps its mark in the footer, and the mark never changes which lines are listed', () => {
  const at = (i) => `2026-12-2${i}T00:00:00.000Z`;
  const long = 'z'.repeat(80);
  // One small note that fits, then more overflow notes than the footer can hold at
  // the low end of the range, so the mark's weight would decide the last line if it
  // were measured.
  const notes = (mark) => [
    { id: 'small', owner: 'gizmo', title: 'small note', body: 'the sprint review is Thursday', updatedAt: at(9) },
    { id: 'm', owner: 'gizmo', title: long, body: 'x'.repeat(500) + (mark ? noteMark([2727]) : ''), updatedAt: at(8) },
    { id: 'u', owner: 'gizmo', title: 'plain note', body: 'y'.repeat(500), updatedAt: at(7) },
    { id: 'o1', owner: 'gizmo', title: long, body: 'y'.repeat(500), updatedAt: at(6) },
    { id: 'o2', owner: 'gizmo', title: long, body: 'y'.repeat(500), updatedAt: at(5) },
    { id: 'o3', owner: 'gizmo', title: long, body: 'y'.repeat(500), updatedAt: at(4) },
  ];
  // the footer's own lines: what a reader can walk back to by id
  const footerLines = (text) => {
    const head = text.lastIndexOf('---\n');
    return head < 0 ? [] : text.slice(head + 4).split('\n').filter((l) => l.startsWith('- '));
  };
  const footerIds = (text) => footerLines(text).map((l) => l.slice(2).split('  ')[0]);

  // a marked note left out: its line ends with the mark
  const marked = assembleMemories(notes(true), { owner: 'gizmo', budgetBytes: 400 });
  assert.ok(marked.omitted.some((o) => o.id === 'm'), 'the marked note is left out');
  assert.deepEqual(footerLines(marked.text).filter((l) => l.startsWith('- m  ')),
    [`- m  ${long}${noteMark([2727])}`], 'the footer line carries the mark');

  // an unmarked left-out note's line is unchanged, in both assemblies
  const plain = assembleMemories(notes(false), { owner: 'gizmo', budgetBytes: 400 });
  const u = footerLines(plain.text).find((l) => l.startsWith('- u  '));
  assert.equal(u, '- u  plain note');
  assert.equal(footerLines(marked.text).find((l) => l.startsWith('- u  ')), u, 'the mark on one line does not touch another');

  // the mark is only text: from 400 to 1400 bytes, the same ids are listed either way
  for (let budget = 400; budget <= 1400; budget += 1) {
    const u2 = assembleMemories(notes(false), { owner: 'gizmo', budgetBytes: budget });
    const m = assembleMemories(notes(true), { owner: 'gizmo', budgetBytes: budget });
    assert.deepEqual(footerIds(m.text), footerIds(u2.text), `budget ${budget}: marked ${JSON.stringify(footerIds(m.text))} vs unmarked ${JSON.stringify(footerIds(u2.text))}`);
  }
});
