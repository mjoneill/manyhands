/**
 * #2676 — ONE DEFINITION OF AN ASK, used by the page's lines, its counts and the lookup alike (the PO, on the card).
 *
 *   T1  ADDRESSED: a mention the board resolved, a post in a talk with the seat, anything a person (a human) wrote.
 *   T2  SPOKEN TO: the seat's name (key, name or alias) opening a paragraph and followed by a comma, bold or not, with or
 *       without @: "Pip, …", "**Pip,** …", "**Pip**, …", "@pip, …". A label ("**Pip:** …", "- **Pip:** …") is not.
 *   T3  NAMED: the name as a whole word anywhere else. Not an ask, and never called one.
 *   T4  NONE: no name; a name inside another word; the seat's own post; a talk between other seats.
 *   T5  an ask is tiers 1 and 2 only.
 *
 * Synthetic seats only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askTier, isAsk } from '../core/channel-backlog.mjs';

const who = { names: ['Pip', 'Pipster'], humans: new Set(['ada']), talks: new Map([['t-pip', 'pip'], ['t-bo', 'bo']]) };
const post = (body, extra = {}) => ({ id: 'x', author: 'bo', body, ...extra });

test('T1 addressed: a resolved mention, a talk with the seat, a person\'s post', () => {
  assert.equal(askTier(post('see the export', { mentions: ['pip'] }), 'pip', who), 'addressed');
  assert.equal(askTier(post('next step?', { conversation: 't-pip' }), 'pip', who), 'addressed');
  assert.equal(askTier(post('a general note for the room', { author: 'ada' }), 'pip', who), 'addressed', 'a person\'s post is always shown or listed');
});

test('T2 spoken to: the name opening a paragraph, then a comma, bold or not, with or without @', () => {
  for (const b of ['Pip, could you look?', '**Pip,** could you look?', '**Pip**, could you look?', '@pip, could you look?', 'First a note.\n\nPipster, your call.', '  pip , spaced']) {
    assert.equal(askTier(post(b), 'pip', who), 'spoken', JSON.stringify(b));
  }
});

test('T3 named only: a whole-word name anywhere else, and a label is not speaking to the seat', () => {
  for (const b of ['the thing Pip said earlier', '**Pip:** her desk is fine', '- **Pip:** listed', 'Ada, ask pip later', 'about @pip in passing']) {
    assert.equal(askTier(post(b), 'pip', who), 'named', JSON.stringify(b));
  }
});

test('T4 none: no name, a name inside a word, its own post, a talk between others', () => {
  assert.equal(askTier(post('nothing here'), 'pip', who), null);
  assert.equal(askTier(post('the pipeline, and a pipette'), 'pip', who), null, 'inside another word is not the name');
  assert.equal(askTier(post('Pip, a note to myself', { author: 'pip' }), 'pip', who), null, 'its own post');
  assert.equal(askTier(post('Pip, between us', { conversation: 't-bo' }), 'pip', who), null, 'a talk between other seats is not this seat\'s');
  assert.equal(askTier(post('Pip, in a talk nobody can place', { conversation: 't-unknown' }), 'pip', who), null, 'a talk whose seat is unknown: never guessed');
});

test('T5 an ask is addressed or spoken to, never only named', () => {
  assert.equal(isAsk(post('Pip, look'), 'pip', who), true);
  assert.equal(isAsk(post('x', { mentions: ['pip'] }), 'pip', who), true);
  assert.equal(isAsk(post('what Pip said'), 'pip', who), false);
});
