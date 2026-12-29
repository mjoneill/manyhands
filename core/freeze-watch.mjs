/**
 * #2780 — WHY THE BOARD FROZE. While its one main thread is held up, every caller waits, and one whose limit runs out is told
 * "the graph is not answering" although the graph is fine. The executor meter says how LONG the longest freeze of a minute
 * was; this says what the time went on, one line per freeze:
 *
 *   … freeze: 5415ms own=900ms system=2100ms waiting=2415ms fetches=41200 (disk=1200) cleanup=1800ms/3 load=11.2 jobs=card-index-write:1200ms mostly=memory
 *
 *   own       the process's own code running (user CPU time)
 *   system    the operating system working for it (kernel CPU time), which includes bringing its memory back
 *   waiting   the rest: it was not running at all
 *   fetches   pages of memory it touched and did not have: new ones, or ones the machine had squeezed or swapped out;
 *             disk= is how many of them came from the disk
 *   cleanup   garbage collection inside the freeze: total time / how many passes
 *   load      the machine's load average over the last minute, read as the freeze ended (about the number of busy processors)
 *   jobs      the named jobs (`job()` below) of 200 ms or more that ran inside it; "-" = none that has a name.
 *             A job that runs inside another is in both
 *   mostly    own-work: 60% or more was its own code. memory: it was not, and it fetched 1,000 pages or more a second.
 *             waiting: neither, so it stood in line for a processor or a disk, or the machine slept.
 *
 * CPU time is the whole process's, so helper threads can push own + system above the freeze itself; waiting is never below 0.
 * Job names are fixed words in the code: never a query, a title or anyone's text. Nothing here can break what it watches.
 */
import os from 'node:os';
import { PerformanceObserver } from 'node:perf_hooks';

export const JOB_MIN_MS = 200;
const KEEP_MS = 120_000;
const KEEP_MAX = 20_000;   // a freeze that makes much garbage is cleaned up after hundreds of times, and all of them are its own
const spans = [];   // {name, start, end} of finished named jobs, newest last

function keep(list, entry, at) {
  list.push(entry);
  while (list.length > KEEP_MAX || (list.length && list[0].end < at - KEEP_MS)) list.shift();
}

/** Run a synchronous job under a fixed name. It returns and throws exactly what `fn` does. */
export function job(name, fn) {
  const start = performance.now();
  try { return fn(); } finally {
    const end = performance.now();
    if (end - start >= JOB_MIN_MS) keep(spans, { name, start, end }, end);
  }
}

export function verdict({ ms, own, fetches }) {
  if (own >= ms * 0.6) return 'own-work';
  if (fetches >= ms) return 'memory';   // 1,000 a second is one a millisecond
  return 'waiting';
}

const inside = (e, from, to) => Math.max(0, Math.min(e.end, to) - Math.max(e.start, from));

export function freezeLine({ at, ms, before, after, from, to, load = NaN, jobs = [], cleanups = [] }) {
  const own = (after.userCPUTime - before.userCPUTime) / 1000;
  const system = (after.systemCPUTime - before.systemCPUTime) / 1000;
  const disk = after.majorPageFault - before.majorPageFault;
  const fetches = disk + after.minorPageFault - before.minorPageFault;
  const gc = cleanups.map((e) => inside(e, from, to)).filter((n) => n > 0);
  const named = jobs.map((e) => [e.name, inside(e, from, to)]).filter(([, n]) => n >= JOB_MIN_MS);
  const r = Math.round;
  return `${new Date(at).toISOString()} freeze: ${r(ms)}ms own=${r(own)}ms system=${r(system)}ms waiting=${r(Math.max(0, ms - own - system))}ms`
    + ` fetches=${fetches} (disk=${disk}) cleanup=${r(gc.reduce((s, n) => s + n, 0))}ms/${gc.length} load=${Number.isFinite(load) ? r(load * 100) / 100 : '?'}`
    + ` jobs=${named.map(([name, n]) => `${name}:${r(n)}ms`).join(',') || '-'} mostly=${verdict({ ms, own, fetches })}`;
}

export function watchFreezes({ overMs = 3000, everyMs = 250, log = (l) => console.error(l), clock = () => performance.now(), wall = () => Date.now(), usage = () => process.resourceUsage(), loadNow = () => os.loadavg()[0], settleMs = 100 } = {}) {
  const cleanups = [];
  let observer = null;
  try {
    observer = new PerformanceObserver((list) => { for (const e of list.getEntries()) keep(cleanups, { start: e.startTime, end: e.startTime + e.duration }, clock()); });
    observer.observe({ entryTypes: ['gc'] });
  } catch { observer = null; }
  let last = clock(); let before = null;
  try { before = usage(); } catch { /* said as nothing, below */ }
  function tick() {
    try {
      const to = clock(); const from = last; const ms = to - from - everyMs; const was = before; const at = wall();
      last = to; before = null;   // a reading that fails here leaves nothing for the next one to be compared with
      const after = usage(); before = after;
      if (!(ms >= overMs) || !was) return;
      // the clean-up passes of a freeze are only told to us once it is over: give them a moment
      const load = loadNow();
      const say = () => { try { log(freezeLine({ at, ms, before: was, after, from, to, load, jobs: spans, cleanups })); } catch { /* never breaks the board */ } };
      if (settleMs > 0) setTimeout(say, settleMs).unref(); else say();
    } catch { /* never breaks the board */ }
  }
  const timer = setInterval(tick, everyMs); timer.unref();
  return { tick, stop() { clearInterval(timer); try { observer?.disconnect(); } catch { /* already off */ } } };
}
