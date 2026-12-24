/**
 * #2531 slice B — private data files and folders.
 *
 * A process umask of 077 makes every file it creates 0600 and every folder 0700, so a rewrite through
 * `write tmp → rename` does not leave a group- or world-readable copy. Long-running processes set it at
 * startup. Existing data folders are not changed by us (the folder may be the operator's own clone):
 * the server prints one line with the command when it finds one open to other accounts.
 */
import fs from 'node:fs';

/** Set the process umask to 077 (owner-only); returns the previous umask. */
export function applyPrivateUmask() {
  return process.umask(0o077);
}

const shq = (s) => (/^[A-Za-z0-9_./:=+-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

/**
 * A one-line warning when `dir` exists and any group/other permission bit is set, else null.
 * The command removes group and other access from the folder and everything in it.
 */
export function dataFolderOpenLine(dir) {
  let st;
  try { st = fs.statSync(dir); } catch { return null; }
  if (!st.isDirectory()) return null;
  const mode = st.mode & 0o777;
  if (!(mode & 0o077)) return null;
  return `[#2531] data folder ${dir} is open to other accounts (mode ${mode.toString(8).padStart(4, '0')}); fix with: chmod -R go-rwx ${shq(dir)}`;
}
