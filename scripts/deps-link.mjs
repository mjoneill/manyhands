#!/usr/bin/env node
/**
 * #2543 — link this checkout's node_modules to the package copy for ITS lockfile (core/deps-store.mjs).
 * #2830 — `--make --no-link` prepares a missing copy for the deploy without touching the checkout: the release copies
 * the stored set into its own folder (deploy.sh never symlinks node_modules) and the checkout stays as it is.
 *
 *   node scripts/deps-link.mjs [<checkout>]          link the copy for this lockfile (refuses if none exists yet)
 *   node scripts/deps-link.mjs --make [<checkout>]   make that copy first if it's missing (npm ci beside every other
 *                                                    copy, install scripts off), then link it
 *   node scripts/deps-link.mjs --make --no-link [<checkout>]
 *                                                    make that copy and stop there; do not touch the checkout's node_modules
 *   node scripts/deps-link.mjs --list [<checkout>]   every copy, which worktrees of this repo link it, and the ones no
 *                                                    worktree of this repo links (for a person to trash; nothing is
 *                                                    removed). Another clone's links are not seen. Refuses outside a repo.
 *   node scripts/deps-link.mjs --status [<checkout>] one line: does a copy for this lockfile exist?
 *
 * Whoever lands a lockfile change runs `--make` on main's lockfile as part of that landing, so the next fresh worktree
 * only links. A deploy that finds no finished set for its lockfile refuses and names
 * `node scripts/deps-link.mjs --make --no-link <clone>` (no service shutdown, no install in the clone). There is no
 * scheduled job.
 *
 * Install scripts are OFF (`--ignore-scripts`). Two packages in the lockfile have one: fsevents (optional, macOS file
 * watching; nothing here needs it built) and puppeteer, whose script downloads a browser into the user's shared
 * puppeteer cache. The server suite doesn't use that browser. The browser suite (run-tests.js) does: after a puppeteer
 * version change, fetch its browser once by hand (`npx puppeteer browsers install chrome` in the checkout).
 *
 * The store is ~/.cache/manyhands-deps unless MANYHANDS_DEPS_STORE names another.
 * Exit: 0 done · 1 refused (the reason is printed) · 2 usage.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { defaultStore, make, link, list, statusLine, unfinished } from '../core/deps-store.mjs';

const args = process.argv.slice(2);
const flag = (f) => { const i = args.indexOf(f); if (i === -1) return false; args.splice(i, 1); return true; };
const doMake = flag('--make'); const doList = flag('--list'); const doStatus = flag('--status');
const noLink = flag('--no-link');
if ([doMake, doList, doStatus].filter(Boolean).length > 1 || args.length > 1 || args.some((a) => a.startsWith('--')) || (noLink && !doMake)) {
  console.error('usage: deps-link.mjs [--make [--no-link] | --list | --status] [<checkout>]'); process.exit(2);
}
const checkout = path.resolve(args[0] ?? process.cwd());
const store = defaultStore();

function npmCi(dir) {
  const r = spawnSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, stdio: ['ignore', 'inherit', 'inherit'] });
  if (r.error) throw new Error(`npm ci could not start: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`npm ci exited ${r.status}`);
}

function worktrees() {   // null when git can't list them: list() refuses rather than call every copy unused
  const r = spawnSync('git', ['-C', checkout, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  return r.stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length));
}

try {
  if (doStatus) { console.log(statusLine({ store, worktree: checkout })); process.exit(0); }
  if (doList) {
    const rows = list({ store, worktrees: worktrees() });
    if (!rows.length) console.log(`no copies in ${store}`);
    for (const r of rows) console.log(`${r.hash}  made ${r.made ?? 'unknown'}  ${r.linkedBy.length ? `linked by ${r.linkedBy.length}: ${r.linkedBy.join(', ')}` : 'no worktree of this repo links it (can be trashed)'}`);
    for (const u of unfinished({ store })) console.log(u.inProgress ? `${u.name}  an install still in progress: ${u.dir}` : `${u.name}  an install that never finished (can be trashed): ${u.dir}`);
    process.exit(0);
  }
  if (doMake) {
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(path.join(store, '.metadata_never_index'), '');   // keep Spotlight off thousands of package files
    const m = await make({ store, worktree: checkout, npmCi });
    console.log(m.made ? `made ${m.dir}` : `already there: ${m.dir}`);
    if (noLink) process.exit(0);
  }
  const l = link({ store, worktree: checkout });
  console.log(l.linked ? `linked ${path.join(checkout, 'node_modules')} → ${path.join(l.dir, 'node_modules')}${l.was ? ` (was ${l.was})` : ''}` : `already linked to ${l.dir}`);
} catch (e) {
  console.error(`deps-link: ${e.message}`);
  process.exit(1);
}
