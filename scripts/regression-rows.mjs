/**
 * regression-rows.mjs — #2443 done-when 2: a proven regression row KEEPS running after its card is Done.
 *
 * CI runs every tests/*.test.mjs, so a regression row runs on every change, until it is renamed, deleted or skipped,
 * at which point it silently stops and CI stays green. The rows scripts/regression-proof.mjs proved are listed in
 * scripts/regression-rows.json, in the census list's shape ({file, rows[]}, plus `cards: {<row>: <card>}`), and
 * push-main does two things with them:
 *   - runs every listed row at the target (inventory-check's runner, so a renamed or skipped row refuses as
 *     "did not run" or "skipped", never as a pass);
 *   - refuses a row that was on the list at the upstream and is gone at the target, unless a commit in the range
 *     carries a line `regression-retired: #<card> <reason>` for that row's card (PO ruling on #2443). Deleting the whole
 *     file removes every row, so it is caught here.
 */
import { spawnSync } from 'node:child_process';
import { runInventory } from './inventory-check.mjs';

export const REGRESSION_LIST = 'scripts/regression-rows.json';
const short = (s) => (s ? String(s).slice(0, 8) : s);

export function runRegressionRows({ repo, target, nodeBin, timeoutMs }) {
  return runInventory({ repo, target, nodeBin, timeoutMs, list: REGRESSION_LIST, optional: true });
}

/** The listed rows at `sha`, as [{file, row, card}], or null when the list is absent or unreadable there. */
function listedAt(repo, sha) {
  const r = spawnSync('git', ['-C', repo, 'show', `${sha}:${REGRESSION_LIST}`], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  let parsed; try { parsed = JSON.parse(r.stdout); } catch { return null; }
  return (Array.isArray(parsed?.rows) ? parsed.rows : []).flatMap((e) => (Array.isArray(e?.rows) ? e.rows : [])
    .map((row) => ({ file: e.file, row, card: Number(e.cards?.[row]) || null })));
}

export function retiredWithoutTrace({ repo, upstream, target }) {
  const before = listedAt(repo, upstream) || [];
  const after = listedAt(repo, target) || [];
  const key = (x) => `${x.file}\u0000${x.row}`;
  const kept = new Set(after.map(key));
  const removed = before.filter((x) => !kept.has(key(x)));
  if (!removed.length) return { ok: true, removed: [], retired: [] };
  const log = spawnSync('git', ['-C', repo, 'log', '--format=%B', `${upstream}..${target}`], { encoding: 'utf8' });
  const traced = new Set([...(log.stdout || '').matchAll(/^regression-retired: #(\d+)\s+\S.*$/gm)].map((m) => Number(m[1])));
  const unexplained = removed.filter((x) => !(x.card && traced.has(x.card)));
  if (!unexplained.length) return { ok: true, removed, retired: removed };
  return {
    ok: false, code: 2, removed, retired: removed.filter((x) => !unexplained.includes(x)),
    why: unexplained.map((x) => `${x.file}: ${x.row} was removed from ${REGRESSION_LIST} between ${short(upstream)} and `
      + `${short(target)} with no trace. A removed regression row stops guarding its bug. If that is meant, add a line `
      + `\`regression-retired: #${x.card ?? '<card>'} <reason>\` to a commit in the push.`).join('\n'),
  };
}
