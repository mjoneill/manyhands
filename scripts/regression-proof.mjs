#!/usr/bin/env node
/**
 * regression-proof.mjs — #2443 (slice 2 of #2442, Living Proof): prove that a test row guards a bug fix.
 *
 *   node scripts/regression-proof.mjs --fix <sha> --file tests/<f>.test.mjs --row "<row name>"
 *        [--card <N>] [--repo <dir>] [--allow-load-red "<reason>"] [--json]
 *
 * The row runs twice, each time in an extracted tree with git history (extractTree, #2439):
 *   - at the fix's PARENT, with the test file copied in from the fix, where it must FAIL: that is the bug, caught;
 *   - at the FIX, where it must PASS: that is the fix, proven.
 * A row that did not run, or was skipped, is neither red nor green and refuses (the census's rule, #2401).
 * A red that is only a LOAD error (the test imports something the fix added, or names something the parent lacks) is
 * red for the wrong reason, so it refuses unless --allow-load-red gives a reason; the reason is recorded.
 *
 * The record it prints is what goes on the card as `regression` (core/regression-row.mjs checks it at the Done move):
 *   { file, row, red: <parent sha>, green: <fix sha>, redWhy, provenAt[, allowLoadRed] }
 * Both shas come from git, never from the seat. With --card, the proven row is also APPENDED to the repo's
 * scripts/regression-rows.json (idempotent), the list push-main keeps running and the Done gate reads from the served
 * tree: commit it with the fix, and the card can reach Done once that commit is deployed.
 * #2754: when the red was a load error (the printed record carries allowLoadRed), the row's proven entry also records
 * redKind: 'load' and that reason; an ordinary proof writes neither field. The printed record keeps its old shape.
 *
 * Exit: 0 proven · 2 refused (the reason says which half failed) · 4 could not run (nothing was judged).
 */
import { isMain } from '../core/is-main.mjs';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { extractTree, parseTap } from './inventory-check.mjs';

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const short = (s) => String(s).slice(0, 8);
// A failure that says the code could not be LOADED or a name does not exist, rather than that it behaved wrongly.
// Not "is not a function": the bug itself can throw that TypeError, and a true red must not be refused (review, #2443).
const LOAD_ERROR = /ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package|does not provide an export named|is not defined|SyntaxError/;

function rev(repo, ref) {
  const r = spawnSync('git', ['-C', repo, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** Run one named row in `tree`: { status: ok|fail|skipped|todo|did not run, detail[], out }. */
function runRow(tree, file, row, { nodeBin = process.execPath, timeoutMs = 120000 } = {}) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;   // a child of a test run would otherwise report to its parent, not as TAP
  const r = spawnSync(nodeBin, ['--test', '--test-reporter=tap', `--test-name-pattern=^(?:${escapeRe(row)})(?: |$)`, file],
    { cwd: tree, env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  const out = `${r.stdout || ''}\n${r.stderr || ''}`;
  const hits = parseTap(r.stdout || '').filter((t) => t.name === row || t.name.startsWith(`${row} `));
  if (!hits.length) return { status: 'did not run', detail: [], out };
  const h = hits.find((x) => x.status !== 'ok') || hits[0];
  return { status: h.status, detail: h.detail, out };
}

const loadErrorIn = (text) => (LOAD_ERROR.exec(text) ? text.split('\n').find((l) => LOAD_ERROR.test(l)).trim() : null);

const LIST = 'scripts/regression-rows.json';

/** The card a listed row already belongs to, when it is not `card`: the list holds ONE card per row (#2457), so a
 *  second card may not silently take a row over. Returns null when the row is unlisted or already this card's. */
function listedForAnother(repo, card, record) {
  const p = path.join(repo, LIST);
  if (!existsSync(p)) return null;
  const doc = JSON.parse(readFileSync(p, 'utf8'));
  const entry = (Array.isArray(doc.rows) ? doc.rows : []).find((e) => e && e.file === record.file);
  const owner = entry?.rows?.includes(record.row) ? entry.cards?.[record.row] : undefined;
  return owner != null && Number(owner) !== Number(card) ? owner : null;
}

/** Add {file, row} for `card` to the working tree's list, with its proof; a row already there is updated, not repeated. */
function appendToList(repo, card, record) {
  const p = path.join(repo, LIST);
  const doc = existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : { rows: [] };
  if (!Array.isArray(doc.rows)) doc.rows = [];
  let entry = doc.rows.find((e) => e && e.file === record.file);
  if (!entry) { entry = { file: record.file, rows: [] }; doc.rows.push(entry); }
  if (!entry.rows.includes(record.row)) entry.rows.push(record.row);
  entry.cards = { ...(entry.cards || {}), [record.row]: Number(card) };
  const proven = { red: record.red, green: record.green, at: record.provenAt };
  if (record.allowLoadRed) { proven.redKind = 'load'; proven.allowLoadRed = record.allowLoadRed; }
  entry.proven = { ...(entry.proven || {}), [record.row]: proven };
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, `${JSON.stringify(doc, null, 2)}\n`);
  return LIST;
}

export function proveRegression({ repo, fix, file, row, card = null, allowLoadRed = null, nodeBin, timeoutMs }) {
  if (!file || !row || !fix) return { ok: false, code: 4, why: 'need --fix, --file and --row' };
  const green = rev(repo, fix);
  if (!green) return { ok: false, code: 4, why: `${fix} does not resolve to a commit in ${repo}` };
  const red = rev(repo, `${green}^`);
  if (!red) return { ok: false, code: 4, why: `${short(green)} has no parent to run the row against` };
  const trees = [];
  const done = (r) => Object.defineProperty(r, 'trees', { value: trees.slice(), enumerable: false });   // for a caller's cleanup check
  try {
    const atFix = extractTree(repo, green); trees.push(atFix.tree);
    if (!atFix.ok) return { ok: false, code: 4, why: atFix.why };
    if (!existsSync(path.join(atFix.tree, file))) return { ok: false, code: 2, why: `${file} is not in ${short(green)}'s tree` };
    const g = runRow(atFix.tree, file, row, { nodeBin, timeoutMs });
    if (g.status !== 'ok') {
      return { ok: false, code: 2, why: g.status === 'did not run' || g.status === 'skipped' || g.status === 'todo'
        ? `the row ${g.status === 'did not run' ? 'did not run' : `was ${g.status}`} at the fix ${short(green)}, so it proves nothing (check its exact name)`
        : `the row did not pass at the fix ${short(green)}: ${g.detail.join(' ') || 'see its output'}` };
    }
    const atParent = extractTree(repo, red); trees.push(atParent.tree);
    if (!atParent.ok) return { ok: false, code: 4, why: atParent.why };
    mkdirSync(path.dirname(path.join(atParent.tree, file)), { recursive: true });
    copyFileSync(path.join(atFix.tree, file), path.join(atParent.tree, file));
    const p = runRow(atParent.tree, file, row, { nodeBin, timeoutMs });
    if (p.status === 'ok') return { ok: false, code: 2, why: `the row passed at the parent ${short(red)} too, so it does not catch the bug` };
    if (p.status === 'skipped' || p.status === 'todo') return { ok: false, code: 2, why: `the row was ${p.status} at the parent ${short(red)}` };
    // A row that failed for a LOAD reason, or never ran because its file would not load, is red for the wrong reason.
    const load = p.status === 'did not run' ? loadErrorIn(p.out) : loadErrorIn(p.detail.join('\n'));
    if (p.status === 'did not run' && !load) return { ok: false, code: 2, why: `the row did not run at the parent ${short(red)}` };
    if (load && !(typeof allowLoadRed === 'string' && allowLoadRed.trim())) {
      return { ok: false, code: 2, why: `the row is red at the parent ${short(red)} only because the code did not load or a name is missing (${load}). That is red for the wrong reason. If the missing piece IS the fix, rerun with --allow-load-red "<why>".` };
    }
    const record = { file, row, red, green, redWhy: load || p.detail.join(' ').trim() || 'failed', provenAt: new Date().toISOString() };
    if (load) record.allowLoadRed = allowLoadRed.trim();
    const out = { ok: true, code: 0, record };
    if (card != null && card !== '') {
      const owner = listedForAnother(repo, card, record);
      if (owner != null) {
        return done({ ok: false, code: 2, record,
          why: `this row is already listed for #${owner} in ${LIST}, so --card ${card} would take it over. The served list already runs it: prove without --card and put the printed record on #${card}'s regression` });
      }
      out.listed = appendToList(repo, card, record);
    }
    return done(out);
  } finally {
    for (const t of trees) if (t) rmSync(t, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const o = { repo: process.cwd(), json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (['--repo', '--fix', '--file', '--row', '--card', '--allow-load-red'].includes(a)) o[a.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = argv[++i];
    else { o.bad = a; }
  }
  return o;
}

if (isMain(import.meta.url)) {
  const o = parseArgs(process.argv.slice(2));
  if (o.bad) { console.error(`unknown argument: ${o.bad}`); process.exit(4); }
  const r = proveRegression({ repo: o.repo, fix: o.fix, file: o.file, row: o.row, card: o.card ?? null, allowLoadRed: o.allowLoadRed ?? null });
  if (o.json) console.log(JSON.stringify(r, null, 2));
  else if (r.ok) console.log(`✓ proven: ${r.record.row}\n  red at ${short(r.record.red)}: ${r.record.redWhy}\n  green at ${short(r.record.green)}\n`
    + (r.listed ? `  listed in ${r.listed}: commit it with the fix; the card reaches Done once that commit is deployed\n` : '  (no --card: not added to the regression list)\n')
    + JSON.stringify(r.record));
  else console.log(`✗ not proven: ${r.why}`);
  process.exit(r.code);
}
