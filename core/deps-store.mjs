/**
 * #2543 — one package copy per lockfile.
 *
 * Most worktrees linked ONE shared node_modules. Each lockfile change on main (about every two weeks, each a security fix)
 * left that copy behind until someone rebuilt it by hand. The runner then refused, rightly (#1835), and rebuilding the one
 * copy for main broke every review still pinned to the older lockfile. So a copy is never rebuilt: each lockfile gets its
 * own, in a folder named by the lockfile's hash, and a worktree links the copy that matches its OWN lockfile.
 *
 *   <store>/<hash>/                 one finished copy: package.json, package-lock.json, node_modules/
 *   <store>/.making-<hash>-<pid>/   an install in progress; renamed to <hash>/ only after it matches the lockfile
 *
 * Nothing here deletes a copy, and nothing replaces a real node_modules folder: `link` only creates or replaces a LINK.
 * Copies nothing links are LISTED, for a person to trash.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkInstalled } from '../scripts/deploy-deps-check.mjs';

/** The default store: one per machine, outside every checkout. MANYHANDS_DEPS_STORE overrides it. */
export const defaultStore = () => process.env.MANYHANDS_DEPS_STORE || path.join(os.homedir(), '.cache', 'manyhands-deps');

/** The first 16 hex of the lockfile's sha256: the copy's name. */
export function lockHash(worktree) {
  let bytes;
  try { bytes = fs.readFileSync(path.join(worktree, 'package-lock.json')); } catch (e) { throw new Error(`no package-lock.json in ${worktree} (${e.code || e.message})`); }
  return crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}
export const copyDir = (store, worktree) => path.join(store, lockHash(worktree));

const MAKE = 'node scripts/deps-link.mjs --make';
const LINK = 'node scripts/deps-link.mjs';

/** Is there a finished copy for this worktree's lockfile? */
const finished = (dir) => fs.existsSync(path.join(dir, 'node_modules')) && fs.existsSync(path.join(dir, 'package-lock.json'));

/**
 * Install this worktree's lockfile into a new copy, beside every other. `npmCi(dir)` installs in `dir`, which holds a
 * copy of the worktree's package.json and package-lock.json. The result is checked against the lockfile (dev packages
 * included, as the runner does) BEFORE it gets its name, so a failed or wrong install never becomes a copy.
 * Returns { made: true|false, dir }: false when the copy was already there (nothing installed).
 */
export async function make({ store = defaultStore(), worktree, npmCi }) {
  if (typeof npmCi !== 'function') throw new Error('make needs npmCi(dir)');
  const dir = copyDir(store, worktree);
  if (finished(dir)) return { made: false, dir };
  fs.mkdirSync(store, { recursive: true });
  const work = path.join(store, `.making-${path.basename(dir)}-${process.pid}-${Date.now()}`);
  fs.mkdirSync(work);
  try {
    for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(worktree, f), path.join(work, f));
    await npmCi(work);
    const { mismatches } = checkInstalled(work, path.join(work, 'package-lock.json'), { includeDev: true });
    if (mismatches.length) {
      throw new Error(`the install does not match the lockfile: ${mismatches.slice(0, 5).map((m) => `${m.name} ${m.have ?? 'absent'} (want ${m.want})`).join(', ')}${mismatches.length > 5 ? `, …${mismatches.length - 5} more` : ''}`);
    }
    try { fs.renameSync(work, dir); } catch (e) {
      // another maker finished first: theirs is the copy, ours is discarded
      if (finished(dir)) { fs.rmSync(work, { recursive: true, force: true }); return { made: false, dir }; }
      throw e;
    }
    return { made: true, dir };
  } catch (e) {
    fs.rmSync(work, { recursive: true, force: true });
    throw e;
  }
}

/**
 * Point this worktree's node_modules at the copy for its lockfile. Only an absent node_modules or a LINK is changed; a
 * real folder is this checkout's own install and is left alone. Returns { linked, dir, was }.
 */
export function link({ store = defaultStore(), worktree }) {
  const dir = copyDir(store, worktree);
  if (!finished(dir)) throw new Error(`no copy for this lockfile yet (${path.basename(dir)}); make it with: ${MAKE}`);
  const nm = path.join(worktree, 'node_modules');
  const target = path.join(dir, 'node_modules');
  let st = null;
  try { st = fs.lstatSync(nm); } catch { st = null; }
  if (st && !st.isSymbolicLink()) throw new Error(`${worktree} has its own node_modules folder; it is left alone (remove it yourself to link the shared copy)`);
  let was = null;
  if (st) {
    was = fs.readlinkSync(nm);
    if (path.resolve(worktree, was) === target) return { linked: false, dir, was };
  }
  // replace the link in one step: a new link beside, then renamed over the old one, so the tree is never without one
  const tmp = `${nm}.link-${process.pid}`;
  fs.symlinkSync(target, tmp);
  fs.renameSync(tmp, nm);
  return { linked: true, dir, was };
}

/**
 * Every finished copy, with the worktrees (of those given) whose node_modules resolves into it. Removes nothing.
 * `worktrees` null means they could not be listed: that is REFUSED, because every copy would read as unused, and a person
 * who trusts "can be trashed" would delete the packages under live checkouts (audit of 9dc2c8b1).
 */
export function list({ store = defaultStore(), worktrees }) {
  if (!Array.isArray(worktrees)) throw new Error("could not list this repo's worktrees, so which copies are in use is unknown; run it from inside the repo");
  let names = [];
  try { names = fs.readdirSync(store).filter((n) => /^[0-9a-f]{16}$/.test(n)); } catch { return []; }
  const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const into = new Map(worktrees.map((w) => [w, real(path.join(w, 'node_modules'))]));
  return names.sort().map((hash) => {
    const nm = real(path.join(store, hash, 'node_modules'));
    const linkedBy = worktrees.filter((w) => nm && into.get(w) === nm);
    let made = null;
    try { made = fs.statSync(path.join(store, hash)).mtime.toISOString(); } catch { /* listed without a date */ }
    return { hash, dir: path.join(store, hash), made, linkedBy };
  });
}

/**
 * Installs that never finished: a `.making-*` folder is left when a make is killed mid-install. Never a copy, never
 * linked, and never removed here; listed so a person can trash it (review of 31674c23).
 */
export function unfinished({ store = defaultStore() } = {}) {
  let names = [];
  try { names = fs.readdirSync(store).filter((n) => n.startsWith('.making-')); } catch { return []; }
  // the maker's pid is in the name (.making-<hash>-<pid>-<ms>): a live one is still installing (audit of 9dc2c8b1)
  const alive = (pid) => { if (!Number.isSafeInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
  return names.sort().map((name) => {
    const m = /^\.making-[0-9a-f]{16}-(\d+)-\d+$/.exec(name);
    return { name, dir: path.join(store, name), inProgress: m ? alive(Number(m[1])) : false };
  });
}

/** The line the runner's refusal prints: what would fix this tree. */
export function statusLine({ store = defaultStore(), worktree }) {
  let dir;
  try { dir = copyDir(store, worktree); } catch (e) { return `deps store: cannot tell (${e.message})`; }
  return finished(dir)
    ? `a copy for this lockfile exists (${dir}); link it with: ${LINK}`
    : `no copy for this lockfile yet (${path.basename(dir)}); make and link it with: ${MAKE}`;
}
