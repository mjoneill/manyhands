/**
 * #2640 — a launchd TIMER job (StartInterval or StartCalendarInterval, and no KeepAlive) is a fresh process each run.
 * Two reports read one as a service in trouble:
 *   - restart-stale's diff printed a timer job that finished mid-deploy as `pid 40045 → none (other → ?)`, which reads
 *     like a service lost in the deploy;
 *   - the plan line (serve-cwd-check's stalePlanText) listed one as "left stale", and a seat asked for a restart it did
 *     not need: its next run loads the new code by itself.
 *
 *   T1  reading the plist: an interval, a calendar timer, KeepAlive (true or a dict) is not a timer, no plist is not one
 *   T2  the plan: a timer job is not "left stale"; the line says timer jobs pick up the new code on their next run; a
 *       KeepAlive service on the old tree is still left stale
 *   T5  SEAM — the real serve-cwd-check.mjs --plan, reading launchd and the plists: the timer job is named as one
 *   (restart-stale's own diff line is rows T3 and T4 in restart-stale-1847.test.mjs, on the real script)
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, chmodSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { launchdTimer } from '../scripts/launchd-timer.mjs';
import { staleRestartPlan, stalePlanText } from '../scripts/serve-cwd-check.mjs';

const P = 'com.scrumboard.';
const dir = mkdtempSync(join(tmpdir(), 'timer-2640-'));
after(() => rmSync(dir, { recursive: true, force: true }));
function plist(label, keys) {
  const body = Object.entries(keys).map(([k, v]) => `\t<key>${k}</key>\n\t${v}`).join('\n');
  writeFileSync(join(dir, `${P}${label}.plist`), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${P}${label}</string>
${body}
</dict>
</plist>
`);
}

test('#2640 T1 a timer job is read from its plist: an interval, a calendar; KeepAlive or no plist is not a timer', () => {
  plist('fanout-x', { StartInterval: '<integer>300</integer>', RunAtLoad: '<true/>' });
  plist('nightly-x', { StartCalendarInterval: '<dict>\n\t\t<key>Hour</key>\n\t\t<integer>3</integer>\n\t</dict>' });
  plist('watch-x', { StartInterval: '<integer>60</integer>', KeepAlive: '<true/>' });
  plist('cond-x', { StartInterval: '<integer>60</integer>', KeepAlive: '<dict>\n\t\t<key>SuccessfulExit</key>\n\t\t<false/>\n\t</dict>' });
  plist('off-x', { StartInterval: '<integer>90</integer>', KeepAlive: '<false/>' });
  assert.deepEqual(launchdTimer(`${P}fanout-x`, dir), { every: 300, calendar: false });
  assert.deepEqual(launchdTimer(`${P}nightly-x`, dir), { every: null, calendar: true });
  assert.equal(launchdTimer(`${P}watch-x`, dir), null, 'KeepAlive true: a service');
  assert.equal(launchdTimer(`${P}cond-x`, dir), null, 'KeepAlive as a dict: a service');
  assert.deepEqual(launchdTimer(`${P}off-x`, dir), { every: 90, calendar: false }, 'KeepAlive false is no KeepAlive');
  assert.equal(launchdTimer(`${P}no-plist`, dir), null, 'no plist: not presumed a timer');
});

test('#2640 T2 the plan line does not call a timer job "left stale", and still names a service on the old tree', () => {
  const rows = [
    { label: `${P}rest`, verdict: 'serve' }, { label: `${P}mcp`, verdict: 'serve' },
    { label: `${P}guestwake-x`, verdict: 'serve', timer: { every: 60, calendar: false } },
    { label: `${P}watch-x`, verdict: 'serve' },
  ];
  const p = staleRestartPlan(rows, { beforeSwap: true });
  assert.deepEqual(p.left, ['mcp', 'watch-x'], 'a KeepAlive service on the old tree is still left stale; the timer job is not');
  const line = stalePlanText(p);
  assert.doesNotMatch(line.split('·').find((x) => /left stale/.test(x)) ?? '', /guestwake-x/, line);
  assert.match(line, /timer jobs pick up the new code on their next run: guestwake-x/);
  // none: nothing added
  assert.doesNotMatch(stalePlanText(staleRestartPlan(rows.filter((r) => !r.timer), { beforeSwap: true })), /timer jobs/);
});

test('#2640 T5 SEAM — the real plan line, from launchd and the plists, names the timer job as one', () => {
  const w = mkdtempSync(join(tmpdir(), 'timer-2640-seam-'));
  try {
    const serve = join(w, 'serve'); mkdirSync(serve); mkdirSync(`${serve}.previous`);
    const bin = join(w, 'bin'); mkdirSync(bin);
    const jobs = { [`${P}rest`]: 11, [`${P}mcp`]: 14, [`${P}guestwake-x`]: 21, [`${P}watch-x`]: 23 };
    writeFileSync(join(bin, 'launchctl'), `#!/bin/sh\nprintf 'PID\\tStatus\\tLabel\\n${Object.entries(jobs).map(([l, pid]) => `${pid}\\t0\\t${l}\\n`).join('')}'\n`);
    writeFileSync(join(bin, 'lsof'), `#!/bin/sh\nprintf 'p1\\nfcwd\\ni${statSync(serve).ino}\\nn${serve}\\n'\n`);
    chmodSync(join(bin, 'launchctl'), 0o755); chmodSync(join(bin, 'lsof'), 0o755);
    const agents = join(w, 'LaunchAgents'); mkdirSync(agents);
    const put = (label, body) => writeFileSync(join(agents, `${P}${label}.plist`), `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>Label</key>\n\t<string>${P}${label}</string>\n${body}\n</dict>\n</plist>\n`);
    put('guestwake-x', '\t<key>StartInterval</key>\n\t<integer>60</integer>');
    put('watch-x', '\t<key>StartInterval</key>\n\t<integer>60</integer>\n\t<key>KeepAlive</key>\n\t<true/>');
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/serve-cwd-check.mjs', import.meta.url)), '--serve', serve, '--plan', '--before-swap'],
      { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RESTART_LAUNCHAGENTS_DIR: agents } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^left: mcp watch-x$/m, r.stdout);
    assert.match(r.stdout, /timer jobs pick up the new code on their next run: guestwake-x/);
  } finally { rmSync(w, { recursive: true, force: true }); }
});
