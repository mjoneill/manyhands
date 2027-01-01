#!/usr/bin/env node
/**
 * inventory-check.mjs — #2401: run the repo's CENSUS rows against a commit's own tree, before it is pushed.
 *
 *   node scripts/inventory-check.mjs [<sha|branch>] [--repo <dir>] [--json]        (default target: HEAD)
 *
 * A census row checks the whole tree (every literal error code is registered, every executor-backed test is in the
 * manifest), not one file's behaviour. A feature can break one by NOT touching a registry, so nothing it changed points
 * at the row, and a run of the feature's own tests stays green. 12-17 (#2387) and 12-19 (#2362) each went red in CI
 * that way, on a row that runs in well under a second locally. push-main runs this before every push.
 *
 * The rows are listed by file and row name in scripts/inventory-tests.json. Only the listed rows run (by name
 * pattern), in an extracted copy of the TARGET's tree, so the verdict is about what would be pushed, not about the
 * checkout and its uncommitted edits. A listed row passes only if it ran and passed: failed, skipped and did-not-run
 * all refuse, because a renamed row is how a census silently stops being checked.
 *
 * Exit: 0 every listed row passed · 2 a listed row did not pass · 4 the check could not run (nothing was judged).
 */
import { isMain } from '../core/is-main.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LIST = 'scripts/inventory-tests.json';
const short = (s) => (s ? s.slice(0, 8) : s);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The list, read from the tree being judged. Anything but a non-empty list of {file, rows[]} is unreadable.
 * #2443: the regression list (scripts/regression-rows.json) reuses this with `optional`: a tree with no list, or an
 * empty one, has no proven rows yet. Its deletion is caught by regression-rows.mjs's retired-row check, not here.
 */
export function readList(treeDir, list = LIST, { optional = false } = {}) {
  const p = path.join(treeDir, list);
  if (!existsSync(p)) return optional ? { ok: true, entries: [] } : { ok: false, why: `${list} is not in the tree, so no census was checked` };
  let parsed;
  try { parsed = JSON.parse(readFileSync(p, 'utf8')); } catch (e) { return { ok: false, why: `${list} does not parse: ${e.message}` }; }
  const entries = parsed?.rows;
  if (optional && Array.isArray(entries) && entries.length === 0) return { ok: true, entries: [] };
  const wellFormed = Array.isArray(entries) && entries.length > 0 && entries.every((e) =>
    typeof e?.file === 'string' && Array.isArray(e.rows) && e.rows.length > 0 && e.rows.every((r) => typeof r === 'string' && r));
  if (!wellFormed) return { ok: false, why: `${list} must hold a non-empty "rows" list of {file, rows: [names]}` };
  return { ok: true, entries };
}

/** Top-level TAP results: name (unescaped) → { status, detail }. Subtests are indented and are not rows. */
export function parseTap(text) {
  const out = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^(not ok|ok) \d+ - (.*)$/.exec(lines[i]);
    if (!m) continue;
    const directive = /(?<!\\) # (SKIP|TODO)\b/i.exec(m[2]);
    const name = (directive ? m[2].slice(0, directive.index) : m[2]).replace(/\\([\\#])/g, '$1');
    let status = m[1] === 'ok' ? 'ok' : 'fail';
    if (directive && /skip/i.test(directive[1])) status = 'skipped';
    else if (directive) status = 'todo';
    const detail = [];
    if (status === 'fail') {
      // The YAML block under a failing row: keep its error text, which is what names the fix.
      for (let j = i + 1; j < lines.length && !/^(not ok|ok) \d+ /.test(lines[j]) && lines[j].trim() !== '...'; j++) {
        const e = /^\s+error: ?(.*)$/.exec(lines[j]);
        if (e) {
          if (e[1] && !/^[|>]-?$/.test(e[1])) detail.push(e[1].replace(/^'(.*)'$/, '$1'));
          for (let k = j + 1; k < lines.length && /^\s{4,}\S/.test(lines[k]) && detail.length < 6; k++) detail.push(lines[k].trim());
          break;
        }
      }
    }
    out.push({ name, status, detail });
  }
  return out;
}

const verdictOf = (results, row) => {
  const hits = results.filter((r) => r.name === row || r.name.startsWith(`${row} `));
  if (!hits.length) return { status: 'did not run', detail: [] };
  return hits.find((h) => h.status !== 'ok') || hits[0];
};

/**
 * Extract `sha`'s tree into a fresh temp dir, with the repo's installed modules linked in. Shared with
 * leak-check-push.mjs (#2434). The caller removes `tree`.
 * #2439: it is a `--shared` clone checked out DETACHED at the sha, not a `git archive`: a test that reads git history
 * (merge-base, a clone of its own repo) needs a .git, and an archive tree had none, so every such row failed and the
 * leak check read "nothing ran". `--shared` reads the source repo's objects through alternates, so an unpushed commit
 * that no ref names still checks out, and removing the tree never touches the source's objects.
 */
export function extractTree(repo, sha) {
  const tree = mkdtempSync(path.join(tmpdir(), 'inventory-check-'));
  const clone = spawnSync('git', ['clone', '-q', '--shared', '--no-checkout', repo, tree], { encoding: 'utf8' });
  const co = clone.status === 0 && spawnSync('git', ['-C', tree, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', sha], { encoding: 'utf8' });
  if (!co || co.status !== 0) return { ok: false, tree, why: `could not extract ${short(sha)}'s tree: ${String(clone.stderr || co?.stderr || '').trim()}` };
  // Tests read the tree's own files; any package they import comes from the repo's installed modules.
  if (existsSync(path.join(repo, 'node_modules'))) symlinkSync(path.join(repo, 'node_modules'), path.join(tree, 'node_modules'));
  return { ok: true, tree };
}

/**
 * Delete a tree extractTree made, after tests have run in it. A test may leave a folder read-only (a release locks what it
 * serves, #2828), and a folder that can't be written can't be emptied, so each one is unlocked first. Links are not
 * followed: node_modules is a link to the repo's own modules.
 */
export function removeTree(tree) {
  const unlock = (dir) => {
    chmodSync(dir, 0o700);
    for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) unlock(path.join(dir, e.name));
  };
  if (existsSync(tree)) unlock(tree);
  rmSync(tree, { recursive: true, force: true });
}

export function runInventory({ repo, target = 'HEAD', nodeBin = process.execPath, timeoutMs = 120000, list: listPath = LIST, optional = false }) {
  const res = { ok: false, code: 4, target, files: [], ms: 0, why: '' };
  let sha;
  try { sha = execFileSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `${target}^{commit}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* below */ }
  if (!sha) return { ...res, why: `${target} does not resolve to a commit in ${repo}` };
  res.target = sha;
  const started = Date.now();
  const x = extractTree(repo, sha);
  const tree = x.tree;
  try {
    if (!x.ok) return { ...res, why: x.why };
    const list = readList(tree, listPath, { optional });
    if (!list.ok) return { ...res, why: list.why };
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;   // a child of a test run would otherwise report to the parent, not as TAP
    for (const entry of list.entries) {
      const t0 = Date.now();
      const file = { file: entry.file, ms: 0, rows: [] };
      res.files.push(file);
      if (!existsSync(path.join(tree, entry.file))) {
        file.rows = entry.rows.map((row) => ({ row, status: 'did not run', detail: [`${entry.file} is not in the tree`] }));
        continue;
      }
      const pattern = `^(?:${entry.rows.map(escapeRe).join('|')})(?: |$)`;
      const r = spawnSync(nodeBin, ['--test', '--test-reporter=tap', `--test-name-pattern=${pattern}`, entry.file],
        { cwd: tree, env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
      file.ms = Date.now() - t0;
      const results = parseTap(r.stdout || '');
      const notRun = () => {
        if (r.error || r.signal) return [`the file did not finish (${r.error?.code || r.signal})`];
        // A file that fails to load prints its error as TAP comments above one file-level "not ok": quote that error.
        const said = `${r.stdout || ''}\n${r.stderr || ''}`.split('\n').map((l) => l.replace(/^# /, ''));
        const err = said.find((l) => /\b\w*Error\b/.test(l) && !/^\s+at /.test(l));
        return err ? [`the file failed before its rows ran: ${err.trim()}`] : said.filter((l) => l.trim()).slice(-4);
      };
      for (const row of entry.rows) {
        const v = verdictOf(results, row);
        const detail = v.status === 'did not run' ? notRun() : v.detail;
        file.rows.push({ row, status: v.status, detail });
      }
    }
  } finally {
    res.ms = Date.now() - started;
    removeTree(tree);
  }
  const bad = res.files.flatMap((f) => f.rows.filter((r) => r.status !== 'ok').map((r) => ({ file: f.file, ...r })));
  if (bad.length) {
    res.code = 2;
    res.why = bad.map((b) => `${b.file}: ${b.row} ${b.status === 'fail' ? 'failed' : b.status}${b.detail.length ? `\n      ${b.detail.join('\n      ')}` : ''}`).join('\n');
    return res;
  }
  return { ...res, ok: true, code: 0 };
}

const rowCount = (r) => r.files.reduce((n, f) => n + f.rows.length, 0);
const secs = (ms) => `${(ms / 1000).toFixed(2)}s`;

/** One line for push-main's receipt. */
export function summaryLine(r) {
  return `${rowCount(r)} rows in ${r.files.length} file${r.files.length === 1 ? '' : 's'} ${r.ok ? 'passed' : 'did not all pass'} at ${short(r.target)} (${secs(r.ms)})`;
}

export function humanReport(r) {
  if (r.code === 4) return `inventory-check could not run (4): ${r.why}`;
  const lines = r.files.map((f) => {
    const good = f.rows.every((x) => x.status === 'ok');
    return `  ${good ? '✔' : '✘'} ${secs(f.ms).padStart(6)}  ${f.file}  ${f.rows.map((x) => (x.status === 'ok' ? x.row : `${x.row} [${x.status}]`)).join(', ')}`;
  });
  return [...lines, `inventory: ${summaryLine(r)}`, ...(r.ok ? [] : [`refused (2):\n  ${r.why.replace(/\n/g, '\n  ')}`])].join('\n');
}

function parseArgs(argv) {
  const o = { json: false, repo: path.resolve(HERE, '..'), target: 'HEAD' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--repo') o.repo = path.resolve(argv[++i]);
    else o.target = a;
  }
  return o;
}

if (isMain(import.meta.url)) {
  const o = parseArgs(process.argv.slice(2));
  const r = runInventory(o);
  process.stdout.write((o.json ? JSON.stringify(r) : humanReport(r)) + '\n');
  process.exit(r.code);
}
