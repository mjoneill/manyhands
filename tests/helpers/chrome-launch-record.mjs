/**
 * #1487 — what Chrome is doing when a start runs out of time, in a few lines for the failure's own message.
 *
 * Two kinds of hang are known and neither could be read afterwards: Puppeteer waits 30 s for Chrome's address and kills
 * Chrome as it gives up, and `withBrowserServer` stops the whole start at 60 s. So the look is taken while Chrome is still
 * there. Everything here is best effort and bounded: a look that fails says so and never replaces the failure it describes.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const run = (cmd, args, ms) => new Promise((resolve) => {
  execFile(cmd, args, { timeout: ms, maxBuffer: 16 * 1024 * 1024 }, (e, out) => resolve(e && !out ? null : String(out)));
});

/** Every process of every group a child of `mine` leads. Puppeteer starts Chrome as the leader of its own group; the board
 *  server a test starts stays in ours, so it is never listed. */
export function chromeProcesses(ps, mine = process.pid) {
  const rows = ps.split('\n').map((l) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(l)).filter(Boolean)
    .map(([, pid, ppid, pgid, stat, age, command]) => ({ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), stat, age, command }));
  const leaders = new Set(rows.filter((r) => r.ppid === mine && r.pid === r.pgid).map((r) => r.pid));
  return rows.filter((r) => leaders.has(r.pgid));
}

/** macOS `sample` output, cut to the main thread's path: "start > main > __wait4", a repeated name counted. */
export function mainThreadPath(sample) {
  const lines = sample.split('\n'), at = lines.findIndex((l) => /^\s+\d+ Thread_\S+/.test(l));
  if (at < 0) return null;
  const names = []; let depth = -1;
  for (const l of lines.slice(at + 1)) {
    const m = /^([\s+!:|]*)(\d+) (.+?)\s+\(in /.exec(l);
    if (!m) break;
    if (m[1].length <= depth) break;   // a second branch: the first is where most of the samples are
    depth = m[1].length;
    const last = names.at(-1);
    if (last && last.name === m[3]) last.n += 1; else names.push({ name: m[3], n: 1 });
  }
  return names.length ? names.map((x) => (x.n > 1 ? `${x.name} x${x.n}` : x.name)).join(' > ') : null;
}

async function whereItStands(pid) {
  if (process.platform === 'darwin') { const s = await run('/usr/bin/sample', [String(pid), '1', '-mayDie'], 15_000); return (s && mainThreadPath(s)) ?? 'not readable'; }
  try { return `kernel wait: ${fs.readFileSync(`/proc/${pid}/wchan`, 'utf8') || 'unknown'}`; } catch { return 'not readable'; }
}

/** Chrome writes the port it listens on into its folder: did it get that far, and does it still answer there? */
async function addressState(command) {
  const dir = /--user-data-dir=(\S+)/.exec(command)?.[1];
  if (!dir) return 'unknown (no folder option)';
  let port;
  try { port = Number(fs.readFileSync(path.join(dir, 'DevToolsActivePort'), 'utf8').split('\n')[0]); } catch { return 'not given'; }
  try { await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) }); return 'given, and it answers there'; } catch { return 'given, no answer there'; }
}

/** The look itself, as text. Folders of this machine are left out: a CI log is public. */
export async function lookAtChrome({ after }) {
  const ps = await run('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,etime=,command='], 5000);
  if (!ps) return `Chrome after ${after} ms: the process list could not be read`;
  const all = chromeProcesses(ps);
  if (!all.length) return `Chrome after ${after} ms: no process of it is there`;
  // main first, then copies of it that have not become anything yet (where the known hang sat), then the rest. Only the first
  // four are sampled: this runs on a machine that is already short of time
  const kind = (p) => (p.pid === p.pgid ? 'main' : /--type=(\S+)/.exec(p.command)?.[1] ?? 'a copy of main (no type yet)');
  const rank = (p) => ['main', 'a copy of main (no type yet)'].indexOf(kind(p)) >>> 0;
  const listed = [...all].sort((a, b) => rank(a) - rank(b)).slice(0, 12);
  const stands = await Promise.all(listed.map((p, i) => (i < 4 ? whereItStands(p.pid) : 'not sampled')));
  const out = [];
  for (const m of all.filter((p) => p.pid === p.pgid)) {
    out.push(`Chrome after ${after} ms (process ${m.pid}): address: ${await addressState(m.command)}; profiler: ${m.command.includes('--disable-stack-profiler') ? 'off' : 'on'}; processes: ${all.filter((p) => p.pgid === m.pid).length}`);
  }
  listed.forEach((p, i) => {
    out.push(`  ${p.pid} (parent ${p.ppid}) ${kind(p)}, state ${p.stat}, age ${p.age}: ${stands[i]}`);
  });
  if (all.length > listed.length) out.push(`  and ${all.length - listed.length} more`);
  return out.join('\n');
}
