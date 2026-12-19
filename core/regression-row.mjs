/**
 * #2443 — slice 2 of #2442 (Living Proof): a fixed bug stays fixed.
 *
 * A `type: 'bug'` card with a landed fix (`implementedBy`) enters Done only with a regression record: a test row that
 * was RED at the fix's parent and GREEN at the fix, written by scripts/regression-proof.mjs (which runs the row at
 * both commits, so no seat types the shas), or a recorded reason it has none: `{ none: "<reason>" }`, stamped with
 * `recordedBy`/`recordedAt` by the server so #2444's counter can see who took the escape and how often.
 *
 * Pure and browser-safe: one of core/done-gate.mjs's DONE_GATE_CHECKS. Returns [] or [{ check, why, remedy }].
 */
const SHA = /^[0-9a-f]{40}$/;
const str = (v) => typeof v === 'string' && v.trim() !== '';

const REMEDY = 'Prove the fix with `node scripts/regression-proof.mjs --card <N> --file tests/<file>.test.mjs '
  + '--row "<row name>" --fix <sha>`: it runs the row at the fix\'s parent (must fail) and at the fix (must pass) and '
  + 'records the result on the card. If the bug has no testable surface (an outside cause, a model\'s behaviour), '
  + 'record why instead: `regression: { none: "<reason>" }` in the same write that moves the card.';

/** Why a record is not a proof, or null when it is one. */
function defectOf(r, fixes) {
  if (!r || typeof r !== 'object') return 'it has no regression record';
  if ('none' in r) {
    if (!str(r.none)) return 'its "no regression test" reason is blank';
    if (!str(r.recordedBy) || !str(r.recordedAt)) return 'its "no regression test" reason has no recorder (the server stamps recordedBy and recordedAt)';
    return null;
  }
  if (!str(r.file) || !str(r.row)) return 'its regression record names no test file and row';
  if (!SHA.test(String(r.red)) || !SHA.test(String(r.green))) return 'its regression record\'s red and green are not full 40-character shas';
  if (r.red === r.green) return 'its regression record has red and green at the same commit, so it shows no change';
  if (!fixes.includes(r.green)) return 'its regression record\'s green commit is not one of the card\'s implementedBy fixes';
  return null;
}

export function regressionRow(card) {
  if (card?.type !== 'bug') return [];
  const fixes = (Array.isArray(card.implementedBy) ? card.implementedBy : []).filter(str);
  if (!fixes.length) return [];
  const defect = defectOf(card.regression, fixes);
  if (!defect) return [];
  return [{
    check: 'regression-row',
    why: `This bug card has a landed fix, but ${defect}. A fixed bug stays fixed only if a test keeps checking for it.`,
    remedy: REMEDY,
  }];
}
