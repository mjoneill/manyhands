/**
 * #2648 — the environment an outside helper program gets.
 *
 * `/extract` runs with the model key in its environment, and a child process inherits all of it by default. The helpers
 * below read material from outside and only need to find their own programs (PATH), their user's config/cache (HOME),
 * and a temp folder (TMPDIR). Everything else, the key included, stays with the parent.
 */
import os from 'node:os';

export const HELPER_ENV_KEYS = Object.freeze(['PATH', 'HOME', 'TMPDIR']);

export function helperEnv(source = process.env) {
  return {
    PATH: source.PATH || '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: source.HOME || os.homedir(),
    TMPDIR: source.TMPDIR || os.tmpdir(),
  };
}
