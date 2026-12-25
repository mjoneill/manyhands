/**
 * #2652 — a guest is handed rulings that aren't about it.
 *
 * `bindingRulings` used a name anywhere in a decision's text or tags. An old alias could match any rule about a
 * generic thing (`guest access`), and a name in a list or a "did not respond" note counted as binding. Two clauses:
 *   1. A name in passing is not a rule for a seat — being in a list, or not answering, binds nobody.
 *   2. An alias from a rename must not pull in rulings about another thing.
 * What binds: the seat is the statement's subject/actor, a tag is exactly its key/name, or it holds the role key.
 * Synthetic seats and sentences only; the check against real decisions is the room's, not this public file.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindingRulings } from '../core/guest-loop.mjs';

const D = (id, statement, constrains = [], decidedAt = '2026-12-20T00:00:00Z') => ({ id, statement, constrains, decidedAt, live: true });
const ids = (ds) => ds.map((d) => d.id);

const DECISIONS = [
  D('r-tag', "Pips' seat gets one narrow tool: a self-scoped guest tool that clears a flag.", ['pips', 'done gate', 'guest tools', 'seat permissions'], '2026-12-19T18:06:38.165Z'),
  D('r-is', 'The order is set. Pips is the live witness per slice.', ['plan'], '2026-12-19T12:55:53.957Z'),
  D('r-late', 'The build stays live. Pips switches to the new runner now.', ['build'], '2026-12-17T12:50:07.274Z'),
  D('r-role', 'While the deputy seat cannot answer, any present seat may open. Pips was absent, out of credit.', ['ceremonies', 'deputy-role'], '2026-12-17T11:05:14.531Z'),
  D('r-stays', 'At the review, Mira stays lead and Pips stays deputy (keep: mira, pips).', ['lead', 'deputy-role'], '2026-12-10T11:26:53.469Z'),
  D('r-respond', 'The seat list: Responded: mira, plum. Pips did not respond.', ['roles'], '2026-11-03T02:09:08.936Z'),
  D('r-list', 'Record names that reached the public repo (Mira, Pips) are scrubbed forward.', ['public-repo'], '2026-11-22T03:12:58.940Z'),
  D('r-quote', 'Delegation: "if you don\'t figure this out, I\'m going to appoint @Pips as lead."', ['delegation'], '2026-09-30T18:16:56.060Z'),
  D('r-alias-tool', 'A self-scoped guest tool clears a flag.', ['guest tools'], '2026-12-19T00:00:00Z'),
  D('r-alias-hidden', 'The board has no remote access and no tailnet guest.', ['exposure'], '2026-11-18T13:39:23.686Z'),
  D('r-subject-guest', 'Guest and Mira cannot deploy.', ['deploy'], '2026-09-09T03:41:22.014Z'),
  D('r-renamed', 'The resident seat (oldie) keeps the minutes, and no seat may edit them.', ['minutes'], '2026-08-01T00:00:00Z'),
  D('r-pips-real', "Pips' seat gets a daily budget.", ['budget'], '2026-09-19T02:16:26.407Z'),
];

test('#2652 C1 a name in a list, quoted, or noted as not responding is not a rule for that seat', () => {
  const pips = bindingRulings(DECISIONS, { seatKey: 'pips', displayName: 'Pips', roleKey: 'deputy-role', aliases: ['oldie'], cap: 10 });
  const got = ids(pips);
  assert.ok(!got.includes('r-respond'), '"Pips did not respond" is not a rule about Pips');
  assert.ok(!got.includes('r-list'), 'a name in a parenthetical list is not its subject');
  assert.ok(!got.includes('r-quote'), 'a name inside a quoted joke is not the rule');
  assert.equal(got.includes('r-pips-real'), true, 'a real rule about Pips\' seat still reaches it');
});

test('#2652 C2 an old rename alias does not pull in rulings about a different thing', () => {
  const sizzle = bindingRulings(DECISIONS, { seatKey: 'sizzle', displayName: 'Sizzle', aliases: ['guest'] });
  const got = ids(sizzle);
  assert.ok(!got.includes('r-alias-tool'), '"guest tool" is not about Sizzle');
  assert.ok(!got.includes('r-alias-hidden'), '"tailnet guest" is not about Sizzle');
  assert.ok(!got.includes('r-tag'), 'a rule tagged for Pips does not bind Sizzle');
  assert.ok(got.includes('r-subject-guest'), 'but "Guest and Mira cannot deploy" is about the guest seat');
  const renamed = bindingRulings(DECISIONS, { seatKey: 'renamed', aliases: ['oldie'] });
  assert.deepEqual(ids(renamed), ['r-renamed'], 'a ruling written to the old key still reaches a renamed seat');
});

test('#2652 C3 the five rulings a held-role seat needs all still reach it', () => {
  const got = bindingRulings(DECISIONS, { seatKey: 'pips', displayName: 'Pips', roleKey: 'deputy-role' });
  assert.deepEqual(ids(got), ['r-tag', 'r-is', 'r-late', 'r-role', 'r-stays'], 'exact tag, subject, late sentence, role tag, and stays — the same five');
});

test('#2652 C4 the subject rule accepts any verb and a coordinated subject, and still drops absent/not-responding notes', () => {
  const rows = [
    ['Pips can deploy.', true],
    ['Pips cannot deploy.', true],
    ['Pips does not deploy.', true],
    ['Pips is not a reviewer.', true],
    ['Pips never deploys.', true],
    ['Pips keeps the minutes.', true],
    ["Pips' seat gets one tool.", true],
    ['oldie and pips cannot deploy.', true],
    ['Mira and Pips cannot deploy.', true],
    ['Pips and Mira cannot deploy.', true],
    ['Pips, Mira and Sizzle cannot deploy.', true],
    ['Mira reviews, and Pips lands.', true],
    ['Only Pips can deploy.', true],
    ['Today Pips deploys.', true],
    ['From now on Pips reviews every card.', true],
    ['The seat Pips cannot deploy.', true],
    ['Neither Pips nor Mira deploys.', true],
    ["Give Pips' seat one tool.", true],
    ['Pips, Mira and Sizzle discussed the rota.', false],
    ['mira, plum, pips and sizzle for', false],
    ['Pips was absent.', false],
    ['Pips was silent.', false],
    ['Pips was offline.', false],
    ['Pips did not respond.', false],
  ];
  for (const [sentence, want] of rows) {
    const got = bindingRulings([D('x', sentence)], { seatKey: 'pips', displayName: 'Pips', aliases: ['oldie'] });
    assert.equal(got.length > 0, want, sentence);
  }
});
