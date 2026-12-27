/**
 * #1876, #2640 — whether a launchd job runs on a TIMER: StartInterval or StartCalendarInterval, and no KeepAlive. Such a
 * job is a fresh process each run, so one that finished between two readings, or that a swap left on the old tree,
 * picks up the served tree at its next start with nobody involved. Read from its own plist (through plutil where it
 * exists, so a binary plist reads; as text where it does not). No plist, an unreadable one, or ANY KeepAlive (true, or
 * a conditions dict) ⇒ not a timer: it is treated as a long-running service, as before.
 *
 * → null, or { every: <seconds> | null, calendar: boolean }
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const LAUNCHAGENTS_DIR = () => process.env.RESTART_LAUNCHAGENTS_DIR || path.join(os.homedir(), 'Library', 'LaunchAgents');

function plistXml(label, dir) {
  const f = path.join(dir, `${label}.plist`);
  if (!fs.existsSync(f)) return null;
  try { return execFileSync('plutil', ['-convert', 'xml1', '-o', '-', f], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { try { const t = fs.readFileSync(f, 'utf8'); return t.includes('<plist') ? t : null; } catch { return null; } }
}

export function launchdTimer(label, dir = LAUNCHAGENTS_DIR()) {
  const xml = plistXml(label, dir);
  if (!xml || !/<key>(StartInterval|StartCalendarInterval)<\/key>/.test(xml)) return null;
  const ka = /<key>KeepAlive<\/key>\s*<(\w+)/.exec(xml);
  if (ka && ka[1] !== 'false') return null;
  const iv = /<key>StartInterval<\/key>\s*<integer>\s*(\d+)\s*<\/integer>/.exec(xml);
  return { every: iv ? Number(iv[1]) : null, calendar: /<key>StartCalendarInterval<\/key>/.test(xml) };
}

/** "every 300 s", or "on a calendar" — how a person is told when the job runs. */
export const timerWhen = (t) => (t?.every ? `every ${t.every} s` : 'on a calendar');
