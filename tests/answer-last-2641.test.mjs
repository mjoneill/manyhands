/**
 * #2641 — THE MESSAGE TO ANSWER COMES LAST.
 *
 * A mention wake handed the waking message in the middle of the prompt, and the recent changes after it. Those rows
 * show the start of every new post, later requests to the same guest included, so the last thing a small model read
 * was often a different request, and that is the one it answered. For a mention wake the prompt now ends with the
 * waking message again, in wakeIntro's own words, under one line saying it is the message to answer.
 *
 * A channel wake is unchanged: it already hands every delivered post as the thing to answer.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMessages } from '../core/guest-loop.mjs';

const agent = { seatKey: 'otto', name: 'Otto', residency: 'guest' };
const userText = (m) => m.find((x) => x.role === 'user').content;
const mention = { kind: 'mention', id: 'p-ask', author: 'nell', body: '@otto do you want to keep the new model?', createdAt: '2026-12-25T02:00:00.000Z' };
const changes = [
  { at: '2026-12-25T02:01:00.000Z', kind: 'post', op: 'create', id: 'p-later', title: '@otto read me card 4242', by: 'mira' },
  { at: '2026-12-25T02:02:00.000Z', kind: 'card', op: 'update', shortId: 12, title: 'Some card', by: 'mira' },
];

test('A1 a mention wake ends with the waking message, after the recent changes', () => {
  const text = userText(buildMessages({ agent, wake: mention, changes }));
  const changesAt = text.indexOf('What changed on the board recently');
  assert.ok(changesAt > 0, 'the changes block is still handed over');
  const lastAsk = text.lastIndexOf(mention.body);
  assert.ok(lastAsk > changesAt, 'the waking message appears again AFTER the changes');
  assert.ok(lastAsk > text.lastIndexOf('read me card 4242'), 'nothing that names a later request comes after it');
  const tail = text.slice(text.lastIndexOf('\n\n') + 2);
  assert.ok(tail.includes(mention.body), `the prompt's last block is the waking message, got: ${tail.slice(0, 200)}`);
});

test('A2 the closing block reuses wakeIntro word for word, attachment note included', () => {
  const wake = { ...mention, attachments: [{ id: 'a1', name: 'notes.txt', mime: 'text/plain', size: 10 }] };
  const text = userText(buildMessages({ agent, wake, changes }));
  const intro = text.slice(text.indexOf('A message on the commons mentioned you:'));
  const first = intro.slice(0, intro.indexOf('\n\n'));
  assert.ok(first.includes('notes.txt'), 'the first copy carries the attachment note');
  assert.equal(text.split(first).length - 1, 2, 'the same intro text appears exactly twice: in place, and at the end');
});

test('A3 a channel wake is unchanged: no closing repeat, the changes are still last', () => {
  const wake = { kind: 'channel', posts: [{ id: 'p-1', author: 'nell', body: 'hello room', createdAt: 't' }] };
  const text = userText(buildMessages({ agent, wake, changes }));
  assert.equal(text.split('hello room').length - 1, 1, 'the delivered post appears once');
  assert.ok(!/the message to answer/i.test(text), 'no closing line on a channel wake');
  assert.ok(text.trimEnd().endsWith('#12 (by mira): "Some card"'), 'the changes block is still the last thing');
});

test('A4 with nothing after it, the waking message is not repeated', () => {
  const text = userText(buildMessages({ agent, wake: mention, changes: [] }));
  assert.equal(text.split(mention.body).length - 1, 1);
});
