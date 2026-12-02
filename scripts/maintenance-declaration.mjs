#!/usr/bin/env node
/**
 * #2176 — THE LOCAL MAINTENANCE DECLARATION.
 *
 * #1273 taught the fanout watch to stay quiet for an ANNOUNCED restart, reading the `MAINTENANCE:` post off /api/changes. But
 * the thing being restarted is usually REST, so at the moment the watch most needs that read it cannot make it: 2026-12-02,
 * marker 00:24:03Z, REST restarting, the watch's 00:24:07Z read timed out and the floor alarm named every seat (#1273, 18e74216).
 * So the scripts that restart a service ALSO write the declaration here, and the watch reads it without REST.
 *
 * WHERE: $HOME/.scrumboard/maintenance.json, or SCRUM_MAINTENANCE_FILE. ONE resolver, here, so the shell scripts never spell it:
 * not the serve tree (deploy.sh swaps it wholesale), not a plist env var (a launchd edit), not /tmp (world-writable — anyone who
 * can write the file can mute the alarm). The directory is created 0700 and the file written 0600 (PO, 00:41Z).
 *
 * The same rules as the posted marker (fanout-decide.mjs maintenanceFrom): the text must START with `MAINTENANCE:`, the
 * declaration counts only inside the caller's bounded window, and one dated in the future counts for nothing.
 *
 *   node scripts/maintenance-declaration.mjs declare <by> <text…>     exit 0 written · 1 not written (callers treat it as best-effort)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAINTENANCE_MARKER } from './fanout-decide.mjs';

export function maintenanceFilePath(env = process.env) {
  return env.SCRUM_MAINTENANCE_FILE || path.join(os.homedir(), '.scrumboard', 'maintenance.json');
}

/** Write the declaration, owner-only. Throws on failure; the caller decides that a failure is not fatal. */
export function declareMaintenance({ by, text, now = new Date(), file = maintenanceFilePath() }) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);   // mkdir's mode is masked by umask, and an existing directory keeps whatever it had
  const tmp = path.join(dir, `.maintenance.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify({ at: now.toISOString(), by: String(by), text: String(text) }), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);   // a reader never sees half a declaration
  return file;
}

/** The declaration if it is live inside the window, else null. Any unreadable or malformed file is null: unknown is not maintenance. */
export function maintenanceFromFile({ file = maintenanceFilePath(), now = Date.now(), windowMs }) {
  if (!Number.isFinite(windowMs) || windowMs <= 0) return null;   // an unbounded window is how a mute button gets stuck down
  let j;
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  const text = typeof j?.text === 'string' ? j.text : '';
  if (!new RegExp(`^\\s*${MAINTENANCE_MARKER}`).test(text)) return null;
  const at = typeof j.at === 'string' ? Date.parse(j.at) : NaN;
  if (!Number.isFinite(at) || at > now || now - at > windowMs) return null;
  return { at, by: typeof j.by === 'string' ? j.by : null, text, source: 'file' };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, by, ...words] = process.argv.slice(2);
  if (cmd !== 'declare' || !by || !words.length) {
    process.stderr.write('usage: maintenance-declaration.mjs declare <by> <text…>\n');
    process.exit(2);
  }
  try {
    const file = declareMaintenance({ by, text: words.join(' ') });
    process.stdout.write(`maintenance declared locally: ${file}\n`);
  } catch (e) {
    process.stderr.write(`maintenance declaration NOT written: ${e.message}\n`);
    process.exit(1);
  }
}
