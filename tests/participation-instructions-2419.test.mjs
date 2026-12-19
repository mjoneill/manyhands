/**
 * #2419 — the instructions this MCP server hands every connecting seat told it to hold back: "Reply only when a message
 * genuinely calls for it — presence, not noise", and inside someone else's talk "only if it genuinely calls for you".
 * The owner's rule is the opposite: participation is value, and nobody waits to be spoken to. A seat reads its
 * instructions as the room's rule, so the served text has to say the rule the room actually has.
 *
 *   I1  the served instructions say taking part is the job, and carry no "only when / only if it genuinely calls" restraint
 *   I2  the real guards survive: never reply to your own posts, and an @ on a seat wakes it (a paid wake)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startPair } from './helpers/harness.mjs';

async function served() {
  const pair = await startPair();
  try {
    const init = await fetch(pair.mcp.mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'participation-2419', version: '1.0.0' } } }),
    });
    const text = await init.text();
    const dataLine = text.split('\n').find((l) => l.trimStart().startsWith('data:'));
    return JSON.parse((dataLine ?? text).replace(/^\s*data:\s*/, '')).result?.instructions ?? '';
  } finally { await pair.stop(); }
}

test('#2419 I1 the served instructions say participation is the job, with no hold-back clause', async () => {
  const s = await served();
  assert.ok(s.length > 0, 'instructions present (guard is not vacuous)');
  assert.doesNotMatch(s, /only (when|if) (a message |it )?genuinely calls/i, 'no "reply only when it genuinely calls" restraint');
  assert.doesNotMatch(s, /presence, not noise/i);
  assert.match(s, /taking part is the job/i);
  assert.match(s, /don't wait to be (spoken to|addressed)/i);
});

test('#2419 I2 the real guards survive: no replies to your own posts, and an @ on a seat is a wake', async () => {
  const s = await served();
  assert.match(s, /Do not reply to your own posts/);
  assert.match(s, /@[^.]*wakes/i, 'an @ on a seat wakes it');
});
