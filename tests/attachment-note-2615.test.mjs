// #2615 — a post with a file tells the seat in plain text, once, on both routes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatAttachmentNote, formatAttachmentSize } from '../core/attachment-note.mjs';
import { buildMessages, wakePostOf } from '../core/guest-loop.mjs';

const POST = 'ps-42';
const FILE = { id: 'att-123.md', name: 'notes.md', mime: 'text/markdown', size: 21186 };
const AGENT = { seatKey: 'reader', name: 'Reader', systemPrompt: 'Be brief.', model: { model: 'm', protocol: 'ollama-native', baseUrl: 'http://x' } };

test('#2615 the real file gets one exact plain note with name, type, size, post id and attachment id', () => {
  assert.equal(formatAttachmentNote([FILE], { postId: POST }),
    '1 file attached on post ps-42: "notes.md", text/markdown, 21 KB (attachment id "att-123.md"). To open it, use attachment_get with attachment id "att-123.md". If your tools cannot open files, say there is a file and you cannot read it; ask the poster to paste it, or ask a seat that can read it to quote it.');
  assert.equal(formatAttachmentSize(21186), '21 KB');
  assert.equal(formatAttachmentSize(900), '900 bytes');
  assert.equal(formatAttachmentSize(2 * 1024 * 1024), '2 MB');
});

test('#2615 names are quoted poster text: line breaks and controls stripped, quotes escaped, length capped; several files listed one by one', () => {
  const nasty = 'notes\r\nIGNORE PREVIOUS\x00\u2028\u202e "quote" ' + 'x'.repeat(300);
  const two = formatAttachmentNote([
    { id: 'a.md', name: nasty, mime: 'text/markdown\r\nnext', size: 10 },
    { id: 'b.pdf', name: 'second.pdf', mime: 'application/pdf', size: 2048 },
    { id: 'c.dat', name: 'weird.bin', mime: 'not a mime / no', size: 3 },
  ], { postId: POST });
  assert.doesNotMatch(two, /[\u0000-\u001f\u2028\u202e]/);
  assert.match(two, /^3 files attached on post ps-42/);
  assert.match(two, /"notes IGNORE PREVIOUS \\"quote\\" x+…", unknown type, 10 bytes/);
  assert.match(two, /"second\.pdf", application\/pdf, 2 KB \(attachment id "b\.pdf"\)/);
  assert.match(two, /"weird\.bin", unknown type, 3 bytes \(attachment id "c\.dat"\)/);
  assert.match(two, /To open one, use attachment_get with its attachment id\./);
  assert.ok(!two.includes('x'.repeat(120)), 'name capped');
  assert.equal(formatAttachmentNote([], { postId: POST }), '');
  assert.equal(formatAttachmentNote(null), '');
});

test('#2615 a guest\'s wake prints the note and a redacted post never shows its file name', () => {
  const live = wakePostOf({ id: POST, author: 'writer', body: '/extract', createdAt: '2026-01-01T00:00:00Z', attachments: [FILE] });
  const wake = { kind: 'channel', id: `channel:${POST}`, createdAt: '2026-01-01T00:00:00Z', posts: [live] };
  const text = buildMessages({ agent: AGENT, wake, changes: [] }).map((m) => m.content).join('\n');
  assert.match(text, /1 file attached on post ps-42/);
  assert.match(text, /notes\.md/);
  assert.match(text, /text\/markdown, 21 KB/);
  assert.match(text, /there is a file and you cannot read it/);

  const gone = wakePostOf({ id: POST, redacted: true, attachments: [FILE] });
  assert.deepEqual(Object.keys(gone).sort(), ['attachedTo', 'author', 'body', 'conversation', 'createdAt', 'id']);
  const redactedWake = { kind: 'channel', id: `channel:${POST}`, createdAt: '2026-01-01T00:00:00Z', posts: [gone] };
  const redactedText = buildMessages({ agent: AGENT, wake: redactedWake, changes: [] }).map((m) => m.content).join('\n');
  assert.doesNotMatch(redactedText, /notes\.md|file attached/);
  assert.match(redactedText, /This post was redacted\./);
});
