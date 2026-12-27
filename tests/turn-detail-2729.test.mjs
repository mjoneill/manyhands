/**
 * #2729 — THE UNKEPT NOTES AND THE HELD STATE UNDER A TURN on a guest's chat page, from what the board already holds.
 *
 *   D1  THE RECORD SHAPES: `memoryRefused` is {line, reason}; a failed save in `memoryWritten` is a string that parses
 *       to an object with `error`; every other entry is a KEPT id. Only an `error` object is a failure.
 *   D2  THE WORDS, AS INERT TEXT: an unkept note and its reason are shown under the turn as textContent, never HTML.
 *   D3  MISSING FIELDS: absent note text or reason say "not recorded", never a guess.
 *   D4  A KEPT NOTE IS NOT SHOWN: a kept note carrying the unchecked mark is kept, whole, and listed nowhere.
 *   D5  AN EXPLICIT FAILED HOP: a lookup that failed shows WHY, in the record's own words; the rest of the detail stays.
 *   D6  HELD CONTROLS: only a failed withheld-state write (`retain-failed`/`clear-failed`) holds the reply. Absent data
 *       is never held, and a wake stopped short by the lookup ceiling is a complete answer, not a hold.
 *   D7  HELD WORDING: a held reply says, in plain words, what could not be saved or cleared; the withheld text is
 *       never reconstructed.
 *   D8  A DELIBERATE SILENCE BESIDE A GENUINELY EMPTY WAKE: `withheldReason: standalone-no-reply` (with a
 *       `stopReason: declined:explicit`) is not a failure and is not held; an empty wake reads as the other side,
 *       and no held state is inferred from missing data.
 *   D9  NOTHING BEYOND THE BOARD (control): no reasoning text and no lookup-result text is ever shown.
 *   D10 UNDER ITS OWN TURN: each turn carries its own notes/held state, and the page puts them in that turn's node.
 *   PAGE  THE SERVED PAGE (a browser test): a made-up guest's turn shows its own unkept note and held reply, and the
 *       other turn shows neither.
 *
 * Synthetic seats only: ada is a human stand-in, pip/quill are made up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatView, chatTurn } from '../core/seat-chat-view.mjs';
import { renderTurn } from '../core/seat-chat-render.mjs';
// #2729 — the new helpers are read through the module namespace so a run against the PRE-CHANGE module (which lacks
// them) turns each ROW red at its assertion, never the whole file red at link time.
import * as detail from '../core/seat-chat-view.mjs';
const { heldOf, saveFailure, unkeptNoteLine, heldLine } = detail;

const AGENT = { seatKey: 'pip', name: 'pip', maxHops: 4 };
const turn = (extra = {}) => ({ id: 'c1', at: '2026-12-27T10:00:00.000Z', ok: true, wake: { kind: 'mention', messageId: 'p1' }, producedPost: 'r1', postedText: 'a reply', ...extra });

test('#2729 D1 the record shapes: refused lines, a failed save, and kept ids', () => {
  const row = turn({
    memoryRefused: [{ line: 'card #7 is the vocabulary one', reason: 'this line claims card #7 and no tool returned it' }],
    memoryWritten: ['mem-1', '{"error":"disk full"}'],
  });
  const t = chatTurn(row, {}, AGENT);
  assert.deepEqual(t.notes.unkept.map((n) => [n.why, n.text, n.reason]), [
    ['refused', 'card #7 is the vocabulary one', 'this line claims card #7 and no tool returned it'],
    ['save-failed', null, 'disk full'],
  ]);
  assert.deepEqual(t.notes.kept, ['mem-1'], 'the saved id is kept, the error entry is not');
  // the entry the wire sends for a failed save is a STRINGIFIED object, and that is what classifies
  assert.equal(saveFailure('{"error":"boom"}'), 'boom');
  assert.equal(saveFailure('mem-1'), null);
  assert.equal(saveFailure('true'), null, 'the runner writes `true` when a sink returns no id: a saved write, not a failure');
});

test('#2729 D2 the unkept note and its reason are shown under the turn as inert text', () => {
  const evil = '<img src=x onerror="globalThis.PWNED=1">';
  const row = turn({ memoryRefused: [{ line: `the card ${evil}`, reason: `refused ${evil}` }], memoryWritten: [] });
  const doc = fakeDoc();
  const node = renderTurn(doc, chatTurn(row, {}, AGENT), { name: 'pip' });
  const txt = textOf(node);
  assert.equal(doc.htmlWrites, 0, 'nothing from the record is written as HTML');
  assert.ok(txt.includes(`Note not kept: the card ${evil} (reason: refused ${evil})`), txt);
});

test('#2729 D3 absent note text or reason say not recorded, never a guess', () => {
  const t = chatTurn(turn({ memoryRefused: [{ line: null, reason: null }], memoryWritten: [] }), {}, AGENT);
  assert.deepEqual(t.notes.unkept, [{ why: 'refused', text: null, reason: null }]);
  assert.equal(unkeptNoteLine(t.notes.unkept[0]), 'Note not kept: not recorded (reason: not recorded)');
  // a failed save always carries an error by construction, but the line still says so if the reason is empty
  assert.equal(unkeptNoteLine({ why: 'save-failed', text: null, reason: null }), "Note not kept: its text wasn't kept (reason: not recorded)");
});

test('#2729 D4 a kept note carrying the unchecked mark is kept, whole, and shown nowhere', () => {
  const marked = "the review is Thursday (#2727 wasn't looked up when this was written)";
  const t = chatTurn(turn({ memoryWritten: [marked] }), {}, AGENT);
  assert.deepEqual(t.notes.unkept, [], 'the mark does not make a kept note a failure');
  assert.deepEqual(t.notes.kept, [marked], 'it is kept, whole');
  const txt = textOf(renderTurn(fakeDoc(), t, { name: 'pip' }));
  assert.ok(!txt.includes(marked) && !txt.includes('Note kept'), 'a kept note is not listed on the page');
});

test('#2729 D5 an explicit failed lookup shows its reason; the rest of the lookup detail is preserved', () => {
  const row = turn({
    toolHops: [
      { name: 'card_get', arguments: { shortId: 7 }, ok: true, rowCount: 2 },
      { name: 'cards_query', arguments: { q: 'x' }, ok: false, rowCount: 0, error: 'board unreachable' },
    ],
  });
  const t = chatTurn(row, {}, AGENT);
  assert.deepEqual(t.hops[0], { name: 'card_get', asked: { shortId: 7 }, ok: true, rows: 2, error: null });
  assert.equal(t.hops[1].ok, false);
  assert.equal(t.hops[1].error, 'board unreachable');
  const txt = textOf(renderTurn(fakeDoc(), t, { name: 'pip' }));
  assert.ok(txt.includes('card_get') && txt.includes('shortId: 7') && txt.includes('2 rows'), txt);
  assert.ok(txt.includes('failed: board unreachable'), txt);
});

test('#2729 D6 held controls: only a failed withheld write holds the reply', () => {
  const base = () => turn({ postedText: 'said something', producedPost: 'r1' });
  assert.equal(heldOf(base()), null, 'nothing recorded is not held');
  assert.equal(heldOf({ ...base(), withheldStateOutcome: 'retained' }), null);
  assert.equal(heldOf({ ...base(), withheldStateOutcome: 'cleared' }), null);
  assert.equal(heldOf({ ...base(), withheldStateOutcome: 'preserve-failed' }), null, 'preserve-failed is not a held reply');
  assert.deepEqual(heldOf({ ...base(), withheldStateOutcome: 'retain-failed', withheldReason: 'standalone-no-reply' }),
    { outcome: 'retain-failed', reason: 'standalone-no-reply' });
  assert.deepEqual(heldOf({ ...base(), withheldStateOutcome: 'clear-failed' }), { outcome: 'clear-failed', reason: null });
  // #1444 — the ceiling still allows a complete final answer, so a stopped-short wake is not a held reply
  assert.equal(heldOf({ ...base(), stoppedBecause: 'max-hops' }), null);
  assert.equal(heldOf({ ...base(), stoppedBecause: 'answered' }), null);
  assert.equal(heldOf({ ...base(), ok: false, stoppedBecause: 'max-hops' }), null, 'a failed wake is not held for the ceiling');
});

test('#2729 D7 a held reply says, in plain words, what could not be saved or cleared', () => {
  const declined = turn({ producedPost: null, postedText: null, withheldReason: 'standalone-no-reply', withheldStateOutcome: 'retain-failed' });
  const t = chatTurn(declined, {}, AGENT);
  assert.equal(t.none, 'read, no reply', 'the deliberate silence keeps its own wording');
  assert.equal(heldLine(t.held), "What was written before choosing not to reply couldn't be saved, so it won't come back next time.");
  assert.ok(!/NO_REPLY/.test(heldLine(t.held)), 'the withheld text is never reconstructed');
  const txt = textOf(renderTurn(fakeDoc(), t, { name: 'pip' }));
  assert.ok(txt.includes('read, no reply') && txt.includes("What was written before choosing not to reply couldn't be saved"), txt);
  // a clear-failed on a wake that DID post: an earlier unsent reply may come back
  const posted = turn({ withheldStateOutcome: 'clear-failed' });
  const t2 = chatTurn(posted, {}, AGENT);
  assert.equal(heldLine(t2.held), "An earlier unsent reply couldn't be cleared, so it may come back again.");
});

test('#2729 D8 a deliberate silence beside a genuinely empty wake read as not-failure beside failure', () => {
  const silence = turn({ producedPost: null, postedText: null, stopReason: 'declined:explicit', withheldReason: 'standalone-no-reply' });
  const empty = turn({ producedPost: null, postedText: null });
  const vs = chatTurn(silence, {}, AGENT);
  const ve = chatTurn(empty, {}, AGENT);
  assert.equal(vs.none, 'read, no reply', 'a deliberate decline is not a failure');
  assert.match(ve.none, /no reply/, 'the empty wake reads as the failure side');
  assert.notEqual(ve.none, vs.none);
  assert.deepEqual([vs.held, ve.held], [null, null], 'no held is inferred from missing data');
});

test('#2729 D9 nothing beyond the board is shown: no reasoning text, no lookup-result text', () => {
  const row = turn({
    reasoning: 'SECRET-REASONING', reasoningTokens: 12,
    toolHops: [{ name: 'card_get', arguments: { id: 'p1' }, ok: true, rowCount: 1, result: 'SECRET-ROW' }],
  });
  const txt = textOf(renderTurn(fakeDoc(), chatTurn(row, {}, AGENT), { name: 'pip' }));
  assert.ok(!/SECRET-REASONING/.test(txt), 'reasoning text is never shown');
  assert.ok(!/SECRET-ROW/.test(txt), 'a lookup result is never shown');
  assert.ok(/thought for 12 tokens; the text wasn't kept/.test(txt));
});

test('#2729 D10 each turn carries its own detail, and the page puts it in that turn\'s node', () => {
  const rows = [
    turn({ id: 'a', at: '2026-12-27T10:00:00.000Z', wake: { kind: 'mention', messageId: 'p1' }, postedText: 'one', memoryRefused: [{ line: 'the FIRST note', reason: 'nope' }] }),
    turn({ id: 'b', at: '2026-12-27T10:01:00.000Z', wake: { kind: 'mention', messageId: 'p2' }, postedText: 'two', memoryWritten: ['{"error":"SECOND error"}'] }),
  ];
  const view = chatView({ rows, posts: {}, agent: AGENT });
  const [ta, tb] = view.turns;
  assert.deepEqual(ta.notes.unkept.map((n) => n.text), ['the FIRST note']);
  assert.deepEqual(ta.notes.kept, []);
  assert.deepEqual(tb.notes.unkept.map((n) => n.reason), ['SECOND error']);
  const doc = fakeDoc();
  const na = textOf(renderTurn(doc, ta, { name: 'pip' }));
  const nb = textOf(renderTurn(doc, tb, { name: 'pip' }));
  assert.ok(na.includes('the FIRST note') && !na.includes('SECOND error'));
  assert.ok(nb.includes('SECOND error') && !nb.includes('the FIRST note'));
});

// ── D11 — THE SERVED PAGE, in a real browser, on an isolated server: a made-up guest's turn shows its own unkept
// note and its own held reply, and the other turn shows neither. Server-side; not run where no server may start.
import { withBrowserServer } from './helpers/harness.mjs';
const api = async (base, method, route, body) => {
  const res = await fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(40000) });
  const text = await res.text(); let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, body: json, text };
};
test('PAGE #2729 a made-up guest\'s detail sits under its own turn', { timeout: 120000 }, async () => {
  await withBrowserServer(async ({ server, browser }) => {
    const base = server.baseUrl;
    assert.equal((await api(base, 'POST', '/api/agents', { by: 'ada', seatKey: 'quill', prompt: 'You are quill.', name: 'Quill', model: { model: 'm', protocol: 'openai-completions' }, residency: 'guest' })).status, 201);
    const q1 = await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@quill first?' });
    const q2 = await api(base, 'POST', '/api/conversations', { author: 'ada', body: '@quill second?' });
    const t1 = new Date(Date.now() - 120000).toISOString();
    const t2 = new Date(Date.now() - 60000).toISOString();
    // turn one: a note refused, and a held reply (a decline whose withheld text could not be stored)
    const row1 = await api(base, 'POST', '/api/model-calls', { by: 'quill', agent: 'quill', model: 'm', ok: true, at: t1, requestId: `rq-2729-1-${Date.now()}`,
      wake: { kind: 'mention', messageId: q1.body.id }, producedPost: null, postedText: null,
      memoryRefused: [{ line: 'THE-UNKEPT-NOTE', reason: 'THE-NOTE-REASON' }], memoryWritten: [],
      withheldReason: 'standalone-no-reply', withheldStateOutcome: 'retain-failed' });
    assert.equal(row1.status, 201, row1.text.slice(0, 200));
    // turn two: an ordinary reply whose kept note is not listed
    const row2 = await api(base, 'POST', '/api/model-calls', { by: 'quill', agent: 'quill', model: 'm', ok: true, at: t2, requestId: `rq-2729-2-${Date.now()}`,
      wake: { kind: 'mention', messageId: q2.body.id }, producedPost: null, postedText: 'a plain second reply', memoryWritten: ['mem-1'] });
    assert.equal(row2.status, 201, row2.text.slice(0, 200));
    const id1 = row1.body.id; const id2 = row2.body.id;
    const page = await browser.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await page.goto(`${base}/seat-chat.html?seat=quill`, { waitUntil: 'networkidle0' });
    try { await page.waitForSelector('.sc-turn', { timeout: 8000 }); } catch { throw new Error('no turns: ' + JSON.stringify({ err: await page.$eval('#err', (n) => n.textContent), turns: await page.$eval('#turns', (n) => n.textContent) })); }
    const first = `.sc-turn[data-turn="${id1}"]`;
    const second = `.sc-turn[data-turn="${id2}"]`;
    const firstText = await page.$eval(first, (n) => n.textContent);
    const secondText = await page.$eval(second, (n) => n.textContent);
    assert.ok(firstText.includes('THE-UNKEPT-NOTE') && firstText.includes('THE-NOTE-REASON'), firstText);
    assert.ok(firstText.includes("What was written before choosing not to reply couldn't be saved, so it won't come back next time."), firstText);
    assert.ok(!secondText.includes('THE-UNKEPT-NOTE'), 'the note is not under the other turn');
    assert.ok(!secondText.includes("couldn't be saved") && !secondText.includes("couldn't be cleared"), 'the hold is not under the other turn');
    assert.ok(!secondText.includes('Note kept') && !secondText.includes('mem-1'), 'a kept note is not listed under the other turn');
    assert.deepEqual(errors, []);
  }, { launch: { headless: 'new' } });
});

// ---- a document that refuses HTML: every write must be textContent ----
function fakeDoc() {
  const doc = { htmlWrites: 0 };
  doc.createElement = (tag) => {
    const n = { tagName: tag, children: [], className: '', dataset: {}, style: {}, _text: '' };
    Object.defineProperty(n, 'textContent', { get() { return n._text + n.children.map((c) => c.textContent).join(''); }, set(v) { n._text = String(v); n.children = []; } });
    Object.defineProperty(n, 'innerHTML', { get() { return ''; }, set() { doc.htmlWrites++; throw new Error('innerHTML written'); } });
    n.insertAdjacentHTML = () => { doc.htmlWrites++; throw new Error('insertAdjacentHTML'); };
    n.append = (...cs) => { n.children.push(...cs); };
    n.setAttribute = () => {};
    return n;
  };
  return doc;
}
const textOf = (n) => n.textContent;
