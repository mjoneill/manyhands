/** #2802 — the page gained one standing sentence. This gives the page as text without it, for tests that pin the rest by hash. */
import assert from 'node:assert/strict';
import { WHOSE_WORDS } from '../../core/guest-chat.mjs';

export function pageLessNewLine(messages) {
  const text = JSON.stringify(messages); const parts = text.split(JSON.stringify(`${WHOSE_WORDS}\n\n`).slice(1, -1));
  assert.equal(parts.length, 2, 'the sentence stands on the page once');
  return parts.join('');
}
