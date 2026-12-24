#!/usr/bin/env node
// #1630 — the macOS sandbox profile a supervised builder runs inside (`sandbox-exec -f <profile> <command>`).
//
// On 2026-10-07 a builder under a "source only" instruction ran `lsof -ti:3141 | xargs kill` (which killed live REST),
// started its own server for the live port and rewrote the live board's columns. A prompt rule had already said
// not to. This profile makes those moves fail rather than relying on the builder's conduct:
//   (a) no outbound connection to a protected port: "localhost:P" covers 127.0.0.1 and ::1 (measured);
//   (b) no BINDING a protected port;
//   (c) no signal to any process outside the builder's own tree: deny ALL, then allow self and children.
//       `(deny signal (target others))` does NOT protect (measured twice);
//   (d) file writes only inside the worktree, the run's tmp directory and each --write-also directory. A linked git
//       worktree keeps its metadata in the main repository's .git, so the caller passes that.
// #2387 (2026-12-17): the #2385 build runs showed the two gaps (d) left open. One run grepped the home agent-state folder and read
// board event logs, so room text went to the model; each run sent a Telegram note because its prompt said to. Two
// OPT-IN layers close them, opt-in so every #1630 row keeps its meaning:
//   (e) --confine-reads <root>: file CONTENTS under <root> (bc-build passes "/") are unreadable except the worktree,
//       tmp, each --write-also, each --read-also path and SYSTEM_READ_PATHS (the OS and toolchain, measured
//       12-17: node, git via xcrun, opencode (which dies with ECONNRESET without the timezone database), python3, curl). Metadata stays readable (stat, realpath), so a path
//       resolves but cannot be opened or listed. A denylist on $HOME was not enough (review, 12-17): /Volumes,
//       /private/tmp, other runs' tmp under /private/var/folders and the machine-wide shared folder all stayed open.
//   (f) --egress-port <p>: no outbound connection except to the relay's own port on localhost, and not even the DNS
//       resolver: the build resolves no names (so no DNS-lookup channel out); the relay on <p> resolves for it. A
//       profile cannot filter by host NAME, so the one way out is scripts/builder-egress-proxy.mjs, running OUTSIDE
//       the sandbox with an exact-host allowlist. Every other local port is closed too, a build's own test servers
//       included: the owner's ruling (decision de5f83ce, 12-17, option A) is the model's address and nothing else on
//       this Mac. An earlier round left localhost open and protected a launch-time snapshot of listeners; that missed
//       services started after launch, and from a node parent netstat returned an empty table (measured 12-17).
// The default protected ports now also cover the room channel (3001) and the agent gateway (18789): either one
// could carry a message out on the builder's behalf.
// The protected ports are PARAMETERS so the rows can aim the profile at a decoy server, never at the live one.
//
//   node scripts/builder-sandbox.mjs [--protect-ports 3141,3143,3001,18789] --worktree <dir> --tmp <dir> [--write-also <dir>]...
//       [--confine-reads <dir> [--read-also <path>]...] [--egress-port <p>]
// prints the profile and runs nothing.

import { isMain } from '../core/is-main.mjs';
import { realpathSync } from 'node:fs';
import { resolve, relative, sep } from 'node:path';

export const DEFAULT_PROTECTED_PORTS = Object.freeze([3141, 3143, 3001, 18789]);
/** #2387 (e): what a confined build may still read: the OS, the toolchain, and nothing that holds anyone's data. */
export const SYSTEM_READ_PATHS = Object.freeze(['/System', '/usr', '/bin', '/sbin', '/opt/homebrew', '/private/etc', '/Library/Apple', '/Library/Developer/CommandLineTools', '/dev', '/private/var/db/timezone']);

const quote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const canon = (d, what) => {
  try { return realpathSync(resolve(d)); } catch { throw new Error(`builder-sandbox: ${what} ${JSON.stringify(d)} does not exist`); }
};

/** The profile text. Every port must be an integer 1–65535 and every directory must exist, or it throws, so a typo can
 * never yield a profile that protects nothing or allows a path nobody meant. */
export function buildProfile({ protectPorts = DEFAULT_PROTECTED_PORTS, worktree, tmp, writeAlso = [], confineReads = null, readAlso = [], egressPort = null, gitCommon = null, gitWorktreeDir = null, gitBranch = null }) {
  if (!worktree) throw new Error('builder-sandbox: --worktree is required');
  if (!tmp) throw new Error('builder-sandbox: --tmp is required');
  if (readAlso.length && confineReads == null) throw new Error('builder-sandbox: --read-also needs --confine-reads');
  const ports = [...new Set(protectPorts.map((p) => {
    const n = Number(String(p).trim());
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`builder-sandbox: bad protected port ${JSON.stringify(p)}`);
    return n;
  }))];
  if (!ports.length) throw new Error('builder-sandbox: at least one protected port');
  const writable = [...new Set([canon(worktree, 'worktree'), canon(tmp, 'tmp'), ...writeAlso.map((d) => canon(d, 'write-also'))])];
  let git = null;
  if ((gitCommon == null) !== (gitWorktreeDir == null)) throw new Error('builder-sandbox: --git-common and --git-worktree-dir go together');
  if (gitCommon != null) {
    const common = canon(gitCommon, 'git-common');
    const gd = canon(gitWorktreeDir, 'git-worktree-dir');
    const rel = relative(common, gd).split(sep).join('/');
    if (!/^worktrees\/[^/]+$/.test(rel)) throw new Error(`builder-sandbox: git-worktree-dir must be one worktree under git-common/worktrees (got ${gd})`);
    if (writable.some((w) => w === common || w.startsWith(common + sep) || common.startsWith(w + sep))) throw new Error('builder-sandbox: a git-common allow-list cannot be mixed with a write-also that contains or sits inside git-common');
    const branch = String(gitBranch ?? '');
    if (!branch || branch.startsWith('-') || branch.endsWith('/') || branch.endsWith('.lock') || branch === 'HEAD'
      || !/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes('..') || branch.includes('//') || branch.split('/').some((c) => !c || c === '.' || c.startsWith('.'))) {
      throw new Error(`builder-sandbox: --git-branch must name one branch the worktree has checked out (got ${JSON.stringify(gitBranch)})`);
    }
    git = { common, worktreeDir: gd, branch };
  }
  let egress = null;
  if (egressPort != null) {
    egress = Number(String(egressPort).trim());
    if (!Number.isInteger(egress) || egress < 1 || egress > 65535) throw new Error(`builder-sandbox: bad egress port ${JSON.stringify(egressPort)}`);
    if (ports.includes(egress)) throw new Error(`builder-sandbox: egress port ${egress} is a protected port`);
  }
  const reads = confineReads == null ? null : {
    root: canon(confineReads, 'confine-reads'),
    // #2533: a git fence makes the shared .git unwritable except its allow-list, but git still has to READ all of it
    // (commondir, config, objects, refs). Before the fence it was readable because it was writable.
    allow: [...new Set([...writable, ...(git == null ? [] : [git.common]), ...readAlso.map((d) => canon(d, 'read-also')), ...SYSTEM_READ_PATHS.filter((d) => { try { realpathSync(d); return true; } catch { return false; } })])],
  };
  return [
    '(version 1)',
    '(allow default)',
    ...(egress == null ? [] : [
      ';; #2387 (f): outbound only to the relay on localhost, no resolver, no other local port; the relay holds the host allowlist',
      // measured 12-17: after a BARE `(deny network-outbound)`, a later `(deny ... (remote ip "localhost:P"))` was honored
      // for some ports and not others (18789 and 11434 stayed reachable; adding one unrelated port flipped them all).
      // Denying IP and unix sockets by FILTER instead made every listed port refuse, every run. Row N3 pins it.
      '(deny network-outbound (remote ip "*:*"))',
      '(deny network-outbound (remote unix-socket))',
      `(allow network-outbound (remote ip ${quote(`localhost:${egress}`)}))`,
    ]),
    ';; #1630 (a)(b): the protected ports are unreachable and unbindable from inside',
    ...ports.flatMap((p) => [
      `(deny network-outbound (remote ip ${quote(`localhost:${p}`)}))`,
      `(deny network-bind (local ip ${quote(`*:${p}`)}))`,
    ]),
    ';; #1630 (c): signals only within the builder\'s own tree',
    '(deny signal)',
    '(allow signal (target self))',
    '(allow signal (target children))',
    ';; #1630 (d): writes only where building happens (/dev for /dev/null and terminals)',
    '(deny file-write*)',
    `(allow file-write* ${writable.map((d) => `(subpath ${quote(d)})`).join(' ')} (subpath "/dev"))`,
    ...(git == null ? [] : [
      ';; #2533: the shared git folder is allow-listed; only the build\'s own branch is writable under refs/heads',
      `(allow file-write* ${[
        `(subpath ${quote(git.common + '/objects')})`,
        `(subpath ${quote(git.common + '/refs')})`,
        `(subpath ${quote(git.common + '/logs')})`,
        `(subpath ${quote(git.worktreeDir)})`,
      ].join(' ')})`,
      ';; #2533: packed refs, every ref unless allowed below, and all of objects/info (alternates, commit-graph) cannot be written',
      `(deny file-write* ${[
        `(literal ${quote(git.common + '/objects')})`,
        `(literal ${quote(git.common + '/logs')})`,
        `(literal ${quote(git.common + '/packed-refs')})`,
        `(literal ${quote(git.common + '/packed-refs.lock')})`,
        `(subpath ${quote(git.common + '/objects/info')})`,
        `(subpath ${quote(git.common + '/refs')})`,
      ].join(' ')})`,
      ';; #2533: exceptions inside the writable folders: no redirect of the worktree and no hook left for the next commit',
      `(deny file-write* ${[
        `(literal ${quote(writable[0])})`,
        `(literal ${quote(writable[0] + '/.git')})`,
        `(subpath ${quote(writable[0] + '/.githooks')})`,
        `(literal ${quote(git.worktreeDir)})`,
        `(literal ${quote(git.worktreeDir + '/commondir')})`,
        `(literal ${quote(git.worktreeDir + '/gitdir')})`,
        `(literal ${quote(git.worktreeDir + '/config.worktree')})`,
      ].join(' ')})`,
      ';; #2533: the one branch the worktree has checked out, its lock, stash, and files inside tags/ and remotes/ (parent folders prepared before launch)',
      `(allow file-write* (literal ${quote(git.common + '/refs/heads/' + git.branch)}) (literal ${quote(git.common + '/refs/heads/' + git.branch + '.lock')}) (literal ${quote(git.common + '/refs/stash')}) (literal ${quote(git.common + '/refs/stash.lock')}))`,
      `(allow file-write* (require-all (subpath ${quote(git.common + '/refs/tags')}) (require-not (literal ${quote(git.common + '/refs/tags')}))) (require-all (subpath ${quote(git.common + '/refs/remotes')}) (require-not (literal ${quote(git.common + '/refs/remotes')}))))`,
    ]),
    ...(reads == null ? [] : [
      ';; #2387 (e): no file contents under the confined root except where the build works and what its tools need',
      `(deny file-read-data (subpath ${quote(reads.root)}))`,
      `(allow file-read-data (literal "/") ${reads.allow.map((d) => `(subpath ${quote(d)})`).join(' ')})`,
    ]),
    '',
  ].join('\n');
}

export function parseArgs(argv) {
  const out = { protectPorts: DEFAULT_PROTECTED_PORTS, writeAlso: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]; const v = argv[i + 1];
    if (k === '--protect-ports') { out.protectPorts = String(v ?? '').split(','); i++; }
    else if (k === '--worktree') { out.worktree = v; i++; }
    else if (k === '--tmp') { out.tmp = v; i++; }
    else if (k === '--write-also') { out.writeAlso.push(v); i++; }
    else if (k === '--confine-reads') { out.confineReads = v; i++; }
    else if (k === '--read-also') { out.readAlso = [...(out.readAlso || []), v]; i++; }
    else if (k === '--egress-port') { out.egressPort = v; i++; }
    else if (k === '--git-common') { out.gitCommon = v; i++; }
    else if (k === '--git-worktree-dir') { out.gitWorktreeDir = v; i++; }
    else if (k === '--git-branch') { out.gitBranch = v; i++; }
    else throw new Error(`builder-sandbox: unknown argument ${JSON.stringify(k)}`);
  }
  return out;
}

if (isMain(import.meta.url)) {
  try { process.stdout.write(buildProfile(parseArgs(process.argv.slice(2)))); }
  catch (e) {
    process.stderr.write(`${e.message}\nusage: builder-sandbox.mjs [--protect-ports p,...] --worktree <dir> --tmp <dir> [--write-also <dir>]... [--confine-reads <dir> [--read-also <path>]...] [--egress-port <p>]\n`);
    process.exit(64);
  }
}
