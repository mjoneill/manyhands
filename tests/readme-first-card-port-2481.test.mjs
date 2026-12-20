/**
 * #2481 — the README's first-card curl must follow SCRUM_PORT.
 *
 * The Quickstart tells a stranger whose 3141 is taken to start the board on
 * another SCRUM_PORT. If the very next command, "Make your first card", is
 * hard-coded to :3141, that stranger's first card lands in the OTHER board,
 * silently: the same failure README "Ports" warns about.
 *
 * The test expands the block's URL with sh (printf only, no network), so a
 * red run can never post into a real board on 3141.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const readme = readFileSync(fileURLToPath(new URL('../README.md', import.meta.url)), 'utf8');

function firstCardUrl() {
  const at = readme.indexOf('Make your first card');
  assert.ok(at >= 0, 'README still has the "Make your first card" step');
  const block = readme.slice(at).match(/```bash\n([\s\S]*?)```/);
  assert.ok(block, 'the first-card step has a bash block');
  const url = block[1].match(/(\S*\/api\/cards)\b/);
  assert.ok(url, 'the block posts to /api/cards');
  return url[1];
}

function expand(url, env) {
  return execFileSync('sh', ['-c', `printf %s "${url}"`], {
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
  });
}

test('#2481 F1: with SCRUM_PORT set, the first-card curl goes to that port', () => {
  const u = new URL(expand(firstCardUrl(), { SCRUM_PORT: '3999' }));
  assert.deepEqual([u.hostname, u.port, u.pathname], ['127.0.0.1', '3999', '/api/cards']);
});

test('#2481 F2: with SCRUM_PORT unset, it still goes to the default 3141', () => {
  const u = new URL(expand(firstCardUrl(), {}));
  assert.deepEqual([u.hostname, u.port, u.pathname], ['127.0.0.1', '3141', '/api/cards']);
});
