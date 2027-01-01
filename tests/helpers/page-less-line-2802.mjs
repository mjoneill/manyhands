/** #2802 — the page gained one standing sentence, and a row of "what changed" names who did it before the words, which are quoted.
 *  This gives the page as text without the sentence and with those rows in their old order, for tests that pin the rest by hash. */
import assert from 'node:assert/strict';
import { WHOSE_WORDS } from '../../core/guest-chat.mjs';

export function pageLessNewLine(messages) {
  const text = JSON.stringify(messages); const parts = text.split(JSON.stringify(`${WHOSE_WORDS}\n\n`).slice(1, -1));
  assert.equal(parts.length, 2, 'the sentence stands on the page once');
  return parts.join('').replace(/(\\n-(?: [^ "\\]*){4})( \(by [^"\\]*?\))?: \\"((?:[^"\\]|\\\\.)*?)\\"(?=\\n|"|: refused)/g, (_, head, by = '', words) => `${head}: ${words}${by}`);
}
