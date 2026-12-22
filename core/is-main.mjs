/**
 * #2539 — "was this file run directly, or imported?", answered on REAL paths.
 *
 * Node resolves symlinks in import.meta.url and leaves process.argv[1] as typed. Since #2438 the serve folder is a
 * symlink to a release, so a plain comparison was false for every script started through it: the script loaded, did
 * nothing and exited 0. The database backup and its alarm stayed that way from 12-19 to 12-22.
 *
 * Every script and tool uses this one function. tests/is-main-2539.test.mjs refuses the plain comparison anywhere.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export function isMain(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try { return fs.realpathSync(argv1) === fs.realpathSync(fileURLToPath(metaUrl)); } catch { return false; }
}
