// #2540 — the build relay's log stays small and its counts stay right however often a blocked host is retried.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startProxy, createDecisionLog, FULL_ROWS, MAX_KINDS, OTHER_TARGETS, SLOW_AFTER, SLOW_MS } from '../scripts/builder-egress-proxy.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-2540-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const rows = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const total = (rs, target) => rs.filter((r) => r.decision === 'refused' && r.target === target).reduce((n, r) => n + (r.repeats ?? 1), 0);
/** One CONNECT; resolves with the status line and how long the answer took. */
const ask = (port, target) => new Promise((res, rej) => {
  const t0 = performance.now(); let got = '';
  const c = net.connect(port, '127.0.0.1', () => c.write(`CONNECT ${target} HTTP/1.1\r\n\r\n`));
  c.on('data', (d) => { got += d; }); c.on('error', rej); c.on('close', () => res({ status: got.split('\r\n')[0], ms: performance.now() - t0 }));
});

test('100,000 refusals: the log stays under 1 MB, the total is exact, and the first ones are written in full', () => {
  const f = path.join(dir, 'many.log'); const d = createDecisionLog(f);
  for (let i = 0; i < 100_000; i++) { d.record({ decision: 'refused', reason: 'not-allowlisted', target: 'blocked.test:443' }); if (i % 10_000 === 0) d.flush(); }
  d.flush(); d.flush();
  assert.ok(fs.statSync(f).size < 1_000_000, `log is ${fs.statSync(f).size} bytes`);
  assert.equal(total(rows(f), 'blocked.test:443'), 100_000);
  assert.equal(rows(f).filter((r) => !r.repeats).length, FULL_ROWS);
});
test('a host refused once is written at once, even while another is being hammered', () => {
  const f = path.join(dir, 'first.log'); const d = createDecisionLog(f);
  for (let i = 0; i < 5000; i++) d.record({ decision: 'refused', reason: 'not-allowlisted', target: 'loud.test:443' });
  d.record({ decision: 'refused', reason: 'not-allowlisted', target: 'quiet.test:443' });
  assert.equal(total(rows(f), 'quiet.test:443'), 1, 'no flush was needed to see it');
});
test('inventing hosts cannot grow the log without limit, and every refusal is still counted', () => {
  const f = path.join(dir, 'invent.log'); const d = createDecisionLog(f); const n = MAX_KINDS * 20;
  for (let i = 0; i < n; i++) d.record({ decision: 'refused', reason: 'not-allowlisted', target: `h${i}.test:443` });
  d.flush(); const rs = rows(f);
  assert.equal(rs.reduce((a, r) => a + (r.repeats ?? 1), 0), n);
  assert.equal(total(rs, OTHER_TARGETS), n - MAX_KINDS);
  assert.ok(rs.length <= MAX_KINDS + FULL_ROWS + 1, `${rs.length} rows`);
});
test('over real sockets: refusals stay 403, are slowed after SLOW_AFTER, and close() writes the counts', async () => {
  const f = path.join(dir, 'socket.log'); const server = await startProxy({ allow: ['ok.test'], log: f, flushMs: 600_000 });
  const port = server.address().port; const n = SLOW_AFTER + 5; const got = [];
  for (let i = 0; i < n; i++) got.push(await ask(port, 'blocked.test:443'));
  assert.ok(got.every((g) => g.status === 'HTTP/1.1 403 Forbidden'), 'every one is refused');
  for (const g of got.slice(SLOW_AFTER)) assert.ok(g.ms >= SLOW_MS * 0.9, `a repeat past the limit waits (${g.ms} ms)`);
  const other = await ask(port, 'fresh.test:443');
  assert.equal(other.status, 'HTTP/1.1 403 Forbidden'); assert.ok(other.ms < SLOW_MS, `another host is not slowed (${other.ms} ms)`);
  await new Promise((r) => server.close(r));
  assert.equal(total(rows(f), 'blocked.test:443'), n);
});
test('the real program writes its counts when it is stopped', async () => {
  const f = path.join(dir, 'cli.log'); const script = fileURLToPath(new URL('../scripts/builder-egress-proxy.mjs', import.meta.url));
  const child = spawn(process.execPath, [script, '--allow', 'ok.test', '--log', f], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = new Promise((r) => child.once('exit', r));
  try {
    const port = await new Promise((r) => { let s = ''; child.stdout.on('data', (d) => { s += d; const m = /PORT (\d+)\n/.exec(s); if (m) r(Number(m[1])); }); });
    for (let i = 0; i < FULL_ROWS + 7; i++) await ask(port, 'blocked.test:443');
  } finally { child.kill('SIGTERM'); }
  assert.equal(await exited, 0);
  assert.equal(total(rows(f), 'blocked.test:443'), FULL_ROWS + 7);
});
