/**
 * #2729 slice 2 — THE COUNTS AT THE TOP OF A GUEST'S PAGE: the numbers a wake carries, aggregated by guest over a
 * fixed 24-hour window, and the messages that were being answered when a wake died.
 *
 *   C1  EACH NUMBER: notes not kept (refused lines + failed saves), failed lookups, and the failed-wake flag (0/1).
 *   C2  ONE CLASSIFIER: the counted notes are the SAME notes slice 1's notesOf lists — a count with its own copy of
 *       the rule would drift from the detail.
 *   C3  ZERO IS A REAL ZERO: a deliberate silence and a kept note carrying the unchecked mark are not failures.
 *   C4  SILENCE BESIDE AN EMPTY WAKE: a chosen decline is not a failed wake; a wake that genuinely came back empty
 *       (ok:false) is.
 *   C5  OLDER RECORDS: a row written before the numbers existed is counted separately and said ("earlier wakes
 *       weren't counted"), never read as clean; it clears itself as the window moves past it.
 *   C6  NO RECORDS: "nothing recorded", not a row of zeros the board did not measure, and not an unreadable.
 *   C6b NO WAKE COUNTED: with only older records in the window, the messages line and "earlier wakes weren't counted"
 *       are shown, and the wake, note and lookup counts are left out; a counted record brings them back.
 *   C7  A FAILED READ: "couldn't be read", never zero, and the other half still returns.
 *   C8  MESSAGES: a delivery whose turn outlived the stale window, in the window only; other reasons are not counted.
 *   C9  WAKES AND MESSAGES STAY APART: neither count touches the other.
 *   C10 ONE LINK PER KIND, to the newest matching turn; a zero kind has none.
 *   C11 ONLY NUMBERS, IDS AND TIMES: no note words, arguments, reasons or reply text leave the aggregate.
 *   C12 THE FIXED WINDOW: a row older than 24 hours is out; the edges are inclusive.
 *   C13 THE GRAPH: projectModelCall emits the three numbers, ZERO INCLUDED; an older row emits none.
 *   C14 THE PAGE: the counts render as inert text, and each non-zero kind carries a link to its newest turn.
 *   C15 THE CARD'S WORDING AND ORDER (decision 8): "In the last 24 hours:"; wakes that failed; messages being
 *       answered when a wake stopped without finishing; notes not kept; failed lookups; "Counted across N wakes".
 *   C16 THE COMPACT AGGREGATE: the indexed read returns only ids, times and the three numbers; an older row's counters
 *       are UNBOUND (counted separately), zero is a real zero; the stale message read is one row per stale step, folded
 *       to one message per delivery by the reader.
 *   C17 THE SAVE PATH (the real logborn compiler): a COUNTER-BEARING modelcall.create writes the three triples as
 *       domain triples, ZERO INCLUDED; a caller that carries none writes none. Compiled, not just projected.
 *
 * Synthetic seats only: ada is a human stand-in, pip/quill/tess are made up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countsOf, countNotesNotKept, countFailedLookups, failedWake, classifyNotes, saveFailure } from '../core/call-count.mjs';
import { guestCounts, recordedCounts, countRows, countLines, countLinks, unreadableCounts, UNREADABLE, COUNT_WINDOW_MS } from '../core/guest-counts.mjs';
import { notesOf } from '../core/seat-chat-view.mjs';
import { renderCounts } from '../core/seat-chat-render.mjs';
import { callCountsQuery, callAgentsQuery, callCountFromRow, staleMessageQuery, staleMessageFromRow, staleMessagesByDelivery } from '../core/unit3-graph.mjs';

const AT = (m) => `2026-12-27T10:${String(m).padStart(2, '0')}:00.000Z`;
const NOW = Date.parse('2026-12-27T12:00:00.000Z');
// a NEW call row always carries the three numbers, zero included (that is the save-time rule); an older row omits them.
// The fixture computes the numbers the way the server would, unless a test sets one on purpose.
const call = (id, extra = {}) => {
  const row = { id: `call-${id}`, at: AT(id), ok: true, toolHops: [], memoryRefused: [], memoryWritten: [], ...extra };
  const c = countsOf(row);
  return { ...row, notesNotKept: extra.notesNotKept ?? c.notesNotKept, failedLookups: extra.failedLookups ?? c.failedLookups, failedWake: extra.failedWake ?? c.failedWake };
};
const staleDelivery = (id, at = AT(30)) => ({ id: `delivery-${id}`, to: 'pip', state: 'failed', events: [{ state: 'failed', reason: 'stale', at }] });

test('#2729 C1 each number is counted from the row it is saved on', () => {
  const row = call(1, {
    memoryRefused: [{ line: 'a line the guard refused', reason: 'a card was named and no tool returned it' }],
    memoryWritten: ['kept-1', '{"error":"the sink failed"}'],
    toolHops: [{ name: 'card_get', ok: true }, { name: 'cards_query', ok: false, error: 'the board was unreachable' }],
    ok: false,
  });
  assert.deepEqual(countsOf(row), { notesNotKept: 2, failedLookups: 1, failedWake: 1 });
  // each number on its own
  assert.equal(countNotesNotKept(row), 2);
  assert.equal(countFailedLookups(row), 1);
  assert.equal(failedWake(row), 1);
  assert.equal(failedWake(call(2)), 0, 'a healthy wake is 0, not null');
  assert.equal(countFailedLookups({ toolHops: [{ ok: true }, { ok: true }] }), 0);
});

test('#2729 C2 the count shares its classifier with slice 1\'s notesOf', () => {
  const rows = [
    call(1, { memoryRefused: [{ line: null, reason: null }] }),
    call(2, { memoryWritten: ['{"error":"x"}', 'kept'] }),
    call(3, { memoryRefused: [{ line: 'l', reason: 'r' }], memoryWritten: ['{"error":"y"}'] }),
    call(4, { memoryWritten: ['an id that looks like a note (#9 wasn\'t looked up when this was written)'] }),
  ];
  for (const r of rows) assert.equal(countNotesNotKept(r), notesOf(r).unkept.length, `the count and the detail agree for ${r.id}`);
  // and the kept id is classified as kept by the shared rule, never as a failure
  assert.deepEqual(classifyNotes(rows[3]).kept, ["an id that looks like a note (#9 wasn't looked up when this was written)"]);
  assert.equal(saveFailure('{"error":"x"}'), 'x');
  assert.equal(saveFailure('kept'), null);
  assert.equal(saveFailure('true'), null);
});

test('#2729 C3 a deliberate silence and a kept marked note stay at zero', () => {
  const silence = call(1, { withheldReason: 'standalone-no-reply', stopReason: 'declined:explicit', producedPost: null, postedText: null });
  assert.deepEqual(countsOf(silence), { notesNotKept: 0, failedLookups: 0, failedWake: 0 });
  const marked = call(2, { memoryWritten: ["the review is Thursday (#2727 wasn't looked up when this was written)"] });
  assert.deepEqual(countsOf(marked), { notesNotKept: 0, failedLookups: 0, failedWake: 0 });
  const c = guestCounts({ calls: [silence, marked], now: NOW });
  assert.deepEqual([c.wakes.notesNotKept, c.wakes.failedLookups, c.wakes.failedWake, c.wakes.uncounted], [0, 0, 0, 0]);
  assert.ok(!countLines(c).some((l) => /weren't counted/.test(l)), 'a real zero says nothing about uncounted older wakes');
});

test('#2729 C4 a chosen silence beside a genuinely empty wake: one is not a failure, the other is', () => {
  const silence = call(1, { withheldReason: 'standalone-no-reply', stopReason: 'declined:explicit', ok: true });
  const empty = call(2, { ok: false, error: 'the call came back empty' });
  const c = guestCounts({ calls: [silence, empty], now: NOW });
  assert.equal(failedWake(silence), 0, 'a deliberate silence is not a failed wake');
  assert.equal(failedWake(empty), 1, 'a genuinely empty wake is');
  assert.equal(c.wakes.failedWake, 1);
  assert.equal(c.wakes.newest.failedWake.id, empty.id, 'the failed wake is the one the failed-wake count links to');
});

test('#2729 C5 an older record without numbers is counted separately, never as a clean one', () => {
  const older = { id: 'call-old', at: AT(1), ok: true };   // no notesNotKept/failedLookups/failedWake
  assert.equal(recordedCounts(older), null);
  const c = guestCounts({ calls: [older, call(2, { notesNotKept: 1, failedLookups: 0, failedWake: 0 })], now: NOW });
  assert.equal(c.wakes.uncounted, 1);
  assert.equal(c.wakes.counted, 1);
  assert.equal(c.wakes.notesNotKept, 1, 'the older row contributes nothing to the sums');
  assert.ok(countLines(c).includes("1 earlier wake wasn't counted"), countLines(c).join(' | '));
  // it clears itself: the same board an hour later, with the row now outside the window, has nothing uncounted
  const later = guestCounts({ calls: [older], now: NOW + COUNT_WINDOW_MS });
  assert.equal(later.wakes.uncounted, 0);
});

test('#2729 C6 no records says "nothing recorded", never a row of zeros the board did not measure', () => {
  const c = guestCounts({ calls: [], deliveries: [], now: NOW });
  assert.deepEqual([c.wakes.notesNotKept, c.wakes.failedLookups, c.wakes.failedWake, c.wakes.counted, c.wakes.uncounted], [0, 0, 0, 0, 0]);
  assert.equal(c.messages.died, 0);
  assert.equal(c.wakes.unreadable, undefined);
  // decision 8 wording: "In the last 24 hours:", the messages line, and — with no wake counted — "nothing recorded",
  // never "0 failed wakes / 0 notes not kept / 0 failed lookups": those are zeros the board never measured.
  assert.deepEqual(countLines(c), [
    'In the last 24 hours:',
    '0 messages were being answered when a wake stopped without finishing',
    'nothing recorded',
  ]);
});

test('#2729 C6b no wake counted in the window: the messages line and the earlier-wakes line, and NO wake, note or lookup counts', () => {
  // every record in the window is older than the numbers (no notesNotKept/failedLookups/failedWake on it), beside a
  // message that was being answered when a wake stopped without finishing.
  const older = Array.from({ length: 3 }, (_, i) => ({ id: `call-old-${i}`, at: AT(2), ok: true }));
  const c = guestCounts({ calls: older, deliveries: [staleDelivery(1)], now: NOW });
  assert.equal(c.wakes.counted, 0);
  assert.equal(c.wakes.uncounted, 3);
  const lines = countLines(c);
  assert.deepEqual(lines, [
    'In the last 24 hours:',
    '1 message was being answered when a wake stopped without finishing',
    "3 earlier wakes weren't counted",
  ]);
  // the zeros a counted board would show are NOT here: the board never measured them
  assert.ok(!lines.some((l) => /failed wake|note|lookup/.test(l)), lines.join(' | '));
  // a board with no records at all says exactly that, with no zeros either
  assert.deepEqual(countLines(guestCounts({ calls: [], deliveries: [], now: NOW })), [
    'In the last 24 hours:',
    '0 messages were being answered when a wake stopped without finishing',
    'nothing recorded',
  ]);
  // a counted record beside the older ones brings the numbers back and names how many they cover
  const mixedLines = countLines(guestCounts({ calls: [...older, call(1, { notesNotKept: 1, failedLookups: 0, failedWake: 0 })], now: NOW }));
  assert.ok(mixedLines.includes('Counted across 1 wake'), mixedLines.join(' | '));
  assert.ok(mixedLines.includes('1 note not kept'), mixedLines.join(' | '));
  assert.ok(mixedLines.includes("3 earlier wakes weren't counted"), mixedLines.join(' | '));
});

test('#2729 C7 a read that fails says so, never zero, and the other half still returns', () => {
  const c = guestCounts({ calls: [], deliveries: [staleDelivery(1)], callsUnreadable: true, now: NOW });
  assert.equal(c.wakes.unreadable, UNREADABLE);
  assert.equal(c.wakes.notesNotKept, undefined, 'an unreadable wake half returns no numbers at all');
  assert.equal(c.messages.died, 1, 'the messages read still returns');
  assert.ok(countLines(c).some((l) => l.includes(UNREADABLE)), countLines(c).join(' | '));
  const d = guestCounts({ calls: [call(1, { notesNotKept: 1, failedLookups: 0, failedWake: 0 })], deliveries: [], deliveriesUnreadable: true, now: NOW });
  assert.equal(d.messages.unreadable, UNREADABLE);
  assert.equal(d.wakes.notesNotKept, 1);
  assert.equal(unreadableCounts().wakes.unreadable, UNREADABLE);
});

test('#2729 C8 a message being answered when a wake died: a stale failure in the window, and nothing else', () => {
  const c = guestCounts({ deliveries: [
    staleDelivery(1, AT(30)),
    staleDelivery(2, AT(31)),
    { id: 'delivery-3', to: 'pip', state: 'failed', events: [{ state: 'failed', reason: 'model-failed', at: AT(32) }] },
    { id: 'delivery-4', to: 'pip', state: 'published', events: [{ state: 'failed', reason: 'stale', at: AT(33) }, { state: 'published', at: AT(34) }] },
    staleDelivery(5, `2026-12-26T09:00:00.000Z`),   // outside the 24-hour window
  ], now: NOW });
  assert.equal(c.messages.died, 3, 'two closed stale, one that was stale then published; the other reason and the older one are out');
  assert.equal(c.messages.newest.id, 'delivery-4', 'the newest stale event wins');
  assert.ok(countLines(c).includes('3 messages were being answered when a wake stopped without finishing'), countLines(c).join(' | '));
  const one = guestCounts({ deliveries: [staleDelivery(1)], now: NOW });
  assert.ok(countLines(one).includes('1 message was being answered when a wake stopped without finishing'), countLines(one).join(' | '));
});

test('#2729 C9 wakes and messages stay apart: neither count is the other', () => {
  const c = guestCounts({ calls: [call(1, { notesNotKept: 3, failedLookups: 2, failedWake: 1 })], deliveries: [staleDelivery(1), staleDelivery(2)], now: NOW });
  assert.equal(c.wakes.counted, 1);
  assert.equal(c.messages.died, 2);
  // a delivery cannot make a wake look failed, and a wake cannot make a message look died
  assert.equal(c.wakes.failedWake, 1);
  assert.equal(guestCounts({ calls: [], deliveries: [staleDelivery(1)], now: NOW }).wakes.failedWake, 0);
  assert.equal(guestCounts({ calls: [call(1, { ok: false })], deliveries: [], now: NOW }).messages.died, 0);
});

test('#2729 C10 one link per kind, to its newest matching turn; a zero kind has none', () => {
  const c = guestCounts({ calls: [
    call(1, { at: AT(1), notesNotKept: 1, failedLookups: 0, failedWake: 0 }),
    call(2, { at: AT(2), notesNotKept: 1, failedLookups: 1, failedWake: 0 }),
    call(3, { at: AT(3), notesNotKept: 0, failedLookups: 0, failedWake: 0 }),
  ], now: NOW });
  assert.deepEqual(countLinks(c), [
    { kind: 'notesNotKept', id: 'call-2', at: AT(2) },
    { kind: 'failedLookups', id: 'call-2', at: AT(2) },
  ]);
  // a kind that is zero everywhere has no link at all
  const none = guestCounts({ calls: [call(1, { notesNotKept: 0, failedLookups: 0, failedWake: 0 })], now: NOW });
  assert.deepEqual(countLinks(none), []);
  // and an unreadable wake half links nowhere
  assert.deepEqual(countLinks(unreadableCounts()), []);
});

test('#2729 C11 only numbers, ids and times leave the aggregate: no note words, arguments, reasons or reply text', () => {
  const secret = {
    note: 'SECRET-NOTE-TEXT', reason: 'SECRET-REFUSAL-REASON', argument: 'SECRET-ARGUMENT', reply: 'SECRET-REPLY-TEXT',
    error: 'SECRET-LOOKUP-ERROR',
  };
  const rows = [call(1, {
    memoryRefused: [{ line: secret.note, reason: secret.reason }],
    memoryWritten: [`{\"error\":\"${secret.error}\"}`],
    toolHops: [{ name: 'card_get', arguments: { q: secret.argument }, ok: false, error: secret.error }],
    postedText: secret.reply, producedPost: 'r1', ok: false,
  })];
  const c = guestCounts({ calls: rows, now: NOW });
  const json = JSON.stringify(c) + countLines(c).join(' ');
  for (const word of Object.values(secret)) assert.ok(!json.includes(word), `${word} must not leave the aggregate`);
  // and the shape really is numbers, ids and times (plus the constant means)
  assert.equal(typeof c.wakes.notesNotKept, 'number');
  assert.equal(typeof c.wakes.newest.notesNotKept.id, 'string');
  assert.equal(typeof c.wakes.newest.notesNotKept.at, 'string');
});

test('#2729 C12 the window is a fixed 24 hours; its edges are inclusive', () => {
  const justInside = call(1, { at: '2026-12-26T12:00:00.000Z' });   // exactly 24 h before NOW
  const justOutside = call(2, { at: '2026-12-26T11:59:59.000Z' });
  const c = guestCounts({ calls: [justInside, justOutside], now: NOW });
  assert.equal(c.wakes.counted, 1, 'the row exactly at the edge is in; the one a second older is out');
  assert.equal(c.window.hours, 24);
  assert.equal(c.window.until, new Date(NOW).toISOString());
  assert.equal(c.window.since, new Date(NOW - COUNT_WINDOW_MS).toISOString());
});

test('#2729 C13 the graph gets the three numbers, ZERO INCLUDED; an older row emits none', async () => {
  const { buildGraphStore, queryGraph } = await import('../core/graph-replica.mjs');
  const { domainToJsonLd } = await import('../core/jsonld.mjs');
  const S = 'https://scrumboard.local/ns#';
  const doc = domainToJsonLd({
    nodes: [], messages: [], people: [], columns: [],
    modelCalls: [
      { '@id': 'https://scrumboard.local/model-call/x1', '@type': 'scrum:ModelCall', 'scrum:agent': 'pip', 'scrum:model': 'm', 'scrum:calledAt': AT(1), 'scrum:notesNotKept': 0, 'scrum:failedLookups': 0, 'scrum:failedWake': 0 },
      { '@id': 'https://scrumboard.local/model-call/x2', '@type': 'scrum:ModelCall', 'scrum:agent': 'pip', 'scrum:model': 'm', 'scrum:calledAt': AT(2), 'scrum:notesNotKept': 2, 'scrum:failedLookups': 1, 'scrum:failedWake': 1 },
      { '@id': 'https://scrumboard.local/model-call/x3', '@type': 'scrum:ModelCall', 'scrum:agent': 'pip', 'scrum:model': 'm', 'scrum:calledAt': AT(3) },   // an older row: none of the three
    ],
  });
  const store = await buildGraphStore(doc);
  const count = async (iri, pred) => (await queryGraph(store, `SELECT ?o WHERE { <${iri}> <${S}${pred}> ?o }`)).rows.length;
  assert.equal(await count('https://scrumboard.local/model-call/x1', 'notesNotKept'), 1, 'a saved zero is emitted, not dropped');
  assert.equal(await count('https://scrumboard.local/model-call/x1', 'failedWake'), 1);
  assert.equal(await count('https://scrumboard.local/model-call/x2', 'notesNotKept'), 1);
  assert.equal(await count('https://scrumboard.local/model-call/x2', 'failedLookups'), 1);
  assert.equal(await count('https://scrumboard.local/model-call/x3', 'notesNotKept') + await count('https://scrumboard.local/model-call/x3', 'failedLookups') + await count('https://scrumboard.local/model-call/x3', 'failedWake'), 0, 'an older row emits none: absence, never a confident zero');
  // registration: the projection names are declared where the other ModelCall names live
  const { PREDICATE_SOURCE } = await import('../core/predicate-names.mjs');
  const { EXECUTOR_VOCABULARY } = await import('../core/graph-replica.mjs');
  for (const p of ['scrum:notesNotKept', 'scrum:failedLookups', 'scrum:failedWake']) {
    assert.equal(PREDICATE_SOURCE[p], p);
    assert.equal(EXECUTOR_VOCABULARY.has(p), true);
  }
});

test('#2729 C14 the page renders the counts as inert text, each non-zero kind linked to its newest turn', () => {
  const c = guestCounts({ calls: [
    call(1, { at: AT(1), notesNotKept: 1, failedLookups: 0, failedWake: 0 }),
    call(2, { at: AT(2), notesNotKept: 1, failedLookups: 0, failedWake: 0 }),
  ], deliveries: [staleDelivery(1)], now: NOW });
  const doc = fakeDoc();
  const node = renderCounts(doc, c);
  assert.equal(doc.htmlWrites, 0, 'nothing is written as HTML');
  const text = textOf(node);
  assert.match(text, /In the last 24 hours:/);
  assert.match(text, /Counted across 2 wakes/);
  assert.match(text, /2 notes not kept/);
  assert.match(text, /0 failed lookups/);
  assert.match(text, /0 failed wakes/);
  assert.match(text, /1 message was being answered when a wake stopped without finishing/);
  const links = node.children.flatMap((p) => (p.children ?? []).filter((x) => x.tagName === 'a'));
  assert.equal(links.length, 1, 'one link, for the one non-zero kind that links to a turn');
  assert.equal(links[0].dataset.turn, 'call-2', 'the newest matching turn');
  assert.equal(links[0].dataset.kind, 'notesNotKept');
});

test("#2729 C15 the card's wording and order (decision 8): window, failed wakes, unanswered messages, notes, lookups, Counted across", () => {
  const c = guestCounts({ calls: [call(1, { at: AT(1), notesNotKept: 2, failedLookups: 3, failedWake: 1 })], deliveries: [staleDelivery(1)], now: NOW });
  const rows = countRows(c);
  assert.deepEqual(rows.map((r) => r.kind), ['window', 'failedWake', 'messages', 'notesNotKept', 'failedLookups', 'onRecord'], 'the counts appear in decision 8\'s order');
  assert.equal(rows[0].text, 'In the last 24 hours:');
  assert.equal(rows[1].text, '1 failed wake');
  assert.equal(rows[2].text, '1 message was being answered when a wake stopped without finishing');
  assert.equal(rows[3].text, '2 notes not kept');
  assert.equal(rows[4].text, '3 failed lookups');
  assert.equal(rows[5].text, 'Counted across 1 wake', 'how many counted wakes the numbers are over sits beside them');
  // the links keep that order too: failed wakes, then notes not kept, then failed lookups
  assert.deepEqual(countLinks(c).map((l) => l.kind), ['failedWake', 'notesNotKept', 'failedLookups']);
  assert.deepEqual(countLinks(c).map((l) => l.id), ['call-1', 'call-1', 'call-1'], 'each kind links its newest matching turn');
  // the "weren't counted" line reads with the number first, exactly as decision 8 says
  const older = guestCounts({ calls: Array.from({ length: 40 }, (_, i) => ({ id: `call-old-${i}`, at: AT(1), ok: true })), now: NOW });
  assert.ok(countLines(older).includes("40 earlier wakes weren't counted"), countLines(older).join(' | '));
});

test('#2729 C16 the compact aggregate reads only ids, times and the three numbers — never the entity JSON — and absence is not zero', () => {
  const Q = 'https://scrumboard.local/ns#';
  const since = '2026-12-26T12:00:00.000Z';
  const q = callCountsQuery({ agent: 'pip', since });
  assert.ok(q.includes(`?c <${Q}agent> "pip" ; <${Q}calledAt> ?at`), `the seat first, then time: ${q}`);
  assert.ok(!q.includes(`<${Q}ModelCall>`), 'the seat-first read checks no type — that is the whole cost saving');
  for (const p of ['notesNotKept', 'failedLookups', 'failedWake']) assert.ok(q.includes(`OPTIONAL { ?c <${Q}${p}> ?`), `${p} is read OPTIONAL (an older row is still in the aggregate)`);
  assert.ok(!q.includes('entityJson'), 'the aggregate never reads the whole-entity JSON');
  assert.ok(q.includes(`FILTER(?at >= "${since}")`) && !q.includes('FILTER(?at <='), 'the window edge is the lower one; the reader keeps the upper');

  // row → compact shape: three numbers, or nulls when the row predates them (so the reader counts it separately)
  assert.deepEqual(callCountFromRow({ c: { value: 'iri-1' }, at: { value: AT(1) }, n: { value: '0' }, l: { value: '0' }, w: { value: '0' } }),
    { id: 'iri-1', at: AT(1), notesNotKept: 0, failedLookups: 0, failedWake: 0 });
  const older = callCountFromRow({ c: { value: 'iri-old' }, at: { value: AT(1) } });
  assert.deepEqual(older, { id: 'iri-old', at: AT(1), notesNotKept: null, failedLookups: null, failedWake: null });
  assert.equal(recordedCounts(older), null, 'three absences are an uncounted row, never a clean zero');
  assert.equal(callCountFromRow({ c: { value: 'x' } }), null, 'no time, not in any window');
  // the seats with calls, for the attention report: an indexed DISTINCT, never the whole ledger
  assert.ok(callAgentsQuery({ since }).includes(`?c <${Q}agent> ?agent`) && callAgentsQuery({ since }).includes(`<${Q}calledAt> ?at`));

  const sq = staleMessageQuery({ to: 'pip', since });
  assert.ok(sq.includes(`<${Q}deliveredTo> ?to`) && sq.includes('FILTER(?to = "pip")'), sq);
  assert.ok(sq.includes(`<${Q}reason> "stale"`) && sq.includes(`<${Q}stepOf> ?d`) && sq.includes(`<${Q}at> ?at`), 'the closings directly, not a delivery list');
  assert.ok(!sq.includes('GROUP BY'), 'no list-and-fold: one row per stale step');
  assert.ok(!sq.includes('entityJson'), 'no words of the message either');
  assert.ok(staleMessageQuery({ since }).includes('SELECT ?to ?d ?at') && !staleMessageQuery({ since }).includes('FILTER(?to ='), 'without a seat it reads them all and returns the seat');
  assert.deepEqual(staleMessageFromRow({ to: { value: 'pip' }, d: { value: 'delivery-1' }, at: { value: AT(5) } }), { to: 'pip', id: 'delivery-1', at: AT(5) });
  assert.equal(staleMessageFromRow({ d: { value: 'delivery-1' } }), null, 'a row with no readable time is dropped');
  // one row per stale STEP, but one MESSAGE per delivery: two stale steps of one delivery are one message
  assert.deepEqual(staleMessagesByDelivery([
    { d: { value: 'delivery-1' }, at: { value: AT(4) } }, { d: { value: 'delivery-1' }, at: { value: AT(5) } }, { d: { value: 'delivery-2' }, at: { value: AT(3) } },
  ]), [{ id: 'delivery-1', events: [{ state: 'failed', reason: 'stale', at: AT(4) }, { state: 'failed', reason: 'stale', at: AT(5) }] },
    { id: 'delivery-2', events: [{ state: 'failed', reason: 'stale', at: AT(3) }] }]);
  assert.equal(guestCounts({ deliveries: staleMessagesByDelivery([
    { d: { value: 'delivery-1' }, at: { value: AT(4) } }, { d: { value: 'delivery-1' }, at: { value: AT(5) } }]), now: NOW }).messages.died, 1, 'a delivery with two stale steps is one message');
});

// ---- a document that refuses HTML: every write must be textContent ----
function fakeDoc() {
  const doc = { htmlWrites: 0 };
  doc.createElement = (tag) => {
    const n = { tagName: tag, children: [], className: '', dataset: {}, style: {}, _text: '', onclick: null };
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
