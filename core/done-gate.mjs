/**
 * #2382 / #2442 — THE DONE GATE: a card enters Done only when its Done-when
 * claims have a recorded witness.
 *
 * Pure and browser-safe: the server composes the post-patch card and its
 * pre-write context, calls `doneGateRefusal`, and refuses the write on a
 * non-null result. Every check returns `{ check, why, remedy }` items, so the
 * mover receives the whole list of what is missing and what to do about it.
 *
 * The checks are independent:
 *   kindedBlockers  #2112 — an open blocker carrying a `kind` holds Done.
 *   demonstration   #2382 — no Done without a recorded non-builder sighting,
 *                   and no structured acceptance condition left without evidence.
 *   regressionRow   #2443 — a bug card with a landed fix needs a row proven red-then-green, or a recorded reason.
 *
 * Builders are recorded at claim time: a successful claim appends the claimer to
 * the card's append-only `builtBy`, which no release clears. The gate reads
 * `builtBy ∪ {claimedBy}`. A card nobody ever claimed has no builder on record;
 * then the recorder must at least differ from the mover, and the refusal says
 * "builder unknown" rather than refusing on the unknown alone. A cleared
 * blocker's `anyoneBut` target is already refused by #2112's clearing path.
 */

import { regressionRow } from './regression-row.mjs';   // #2443 — a fixed bug stays fixed
import { isWithdrawnGoal } from './goal-command.mjs';   // #2466

const who = (b) => (b.anyHuman === true ? 'any human'
  : (typeof b.anyoneBut === 'string' && b.anyoneBut) ? `anyone but ${b.anyoneBut}`
    : (typeof b.person === 'string' && b.person) ? b.person : 'an unnamed target');

function kindedBlockers(card) {
  const held = (Array.isArray(card?.blockers) ? card.blockers : [])
    .filter((b) => b && typeof b === 'object' && b.kind && b.status !== 'cleared');
  if (!held.length) return [];
  const list = held.map((b) => `${who(b)} (${b.kind})`).join('; ');
  return [{
    check: 'kinded-blocker',
    why: `This card cannot enter Done: it is still waiting on ${list}. A blocker with a kind is a check its `
      + 'author declared, so Done waits for it.',
    remedy: 'Whoever did the check clears it in the same write that moves the card: status "cleared" with '
      + '`object` (the full sha or card shortId that was checked) beside column "done". Nothing was written.',
  }];
}

function buildersOf(card) {
  return new Set([
    ...(Array.isArray(card?.builtBy) ? card.builtBy : []),
    card?.claimedBy,
  ].filter((s) => typeof s === 'string' && s));
}

// #2488 — the cleared review/witness checks that carry an object, shared by hasRecordedDemonstration and
// demonstration() so the "would this count" filter is written once.
function clearedDemonstrations(card) {
  // #2596 — a check withdrawn with a reason was not passed, even if an old record carries an object.
  const isWithdrawnNote = (b) => typeof b?.note === 'string' && /^\s*withdrawn\b/i.test(b.note);
  return (Array.isArray(card?.blockers) ? card.blockers : [])
    .filter((b) => b && typeof b === 'object'
      && (b.kind === 'review' || b.kind === 'witness')
      && b.status === 'cleared'
      && !isWithdrawnNote(b)
      && b.object !== undefined && b.object !== null
      && typeof b.recordedBy === 'string' && b.recordedBy);
}

function hasRecordedDemonstration(card, ctx) {
  const builders = buildersOf(card);
  const cleared = clearedDemonstrations(card);
  return cleared.some((b) => {
    if (builders.size) return !builders.has(b.recordedBy) && b.recordedBy !== b.anyoneBut;
    // No builder on record: do not refuse on the unknown alone, but the mover
    // cannot be the one who recorded the sighting.
    return b.recordedBy !== b.anyoneBut && b.recordedBy !== ctx?.by;
  });
}

function demonstration(card, ctx = {}) {
  const missing = [];
  // #2382 — a structured condition with no evidence is an open claim. This is
  // the second half of the gate (the 9% with condition nodes); it does not
  // replace the demonstration check, which covers every card.
  for (const a of (Array.isArray(card?.acceptance) ? card.acceptance : [])) {
    if (!a || typeof a !== 'object') continue;
    if (!Array.isArray(a.evidence) || a.evidence.length === 0) {
      missing.push({
        check: 'acceptance-evidence',
        why: `Done-when condition ${JSON.stringify(a.condition ?? '(unnamed)')} has no evidence recorded.`,
        remedy: 'Record a durable reference (a full sha or an entity/run uuid) against the condition, or correct '
          + 'the condition before Done.',
      });
    }
  }
  const escaped = card?.doneWithout && typeof card.doneWithout === 'object'
    && typeof card.doneWithout.demonstration === 'string' && card.doneWithout.demonstration.trim();
  // #2466 — a `/goal` its owner WITHDREW is not a claim that it was met, so there is nothing to demonstrate. The
  // server writes this record only on a `/goal` card, only by a human seat, and only with the move (server.js).
  if (!hasRecordedDemonstration(card, ctx) && !escaped && !isWithdrawnGoal(card)) {
    const builders = buildersOf(card);
    // #2488 — a check IS on the card, but the mover recorded it and no builder is on record, so the only
    // fault is the mover recording it: say that instead of claiming nobody but the builder cleared one.
    const moverRecorded = !builders.size
      && clearedDemonstrations(card).some((b) => b.recordedBy === ctx?.by && b.recordedBy !== b.anyoneBut);
    if (moverRecorded) {
      missing.push({
        check: 'demonstration',
        why: `The check on this card was recorded by ${ctx.by}, and no builder is recorded, so ${ctx.by} can't also move it to Done.`,
        remedy: 'This write changed nothing. If the check isn\'t on the card yet, record it without the move. '
          + 'Then ask a second seat to move the card.',
      });
    } else {
      missing.push({
        check: 'demonstration',
        why: 'No recorded non-builder demonstration: nobody other than the builder has cleared a witness/review '
          + 'blocker with an object for this card.'
          + (builders.size ? '' : ' Builder unknown: no claim is recorded on this card, so the recorder must at least differ from the mover.'),
        remedy: 'A seat that is not a builder clears a kind: witness or review blocker with `object` (a full sha or '
          + 'card shortId) in the same write that moves the card — or record why no demonstration is needed as '
          + '`doneWithout: { demonstration: "<reason>" }`.',
      });
    }
  }
  return missing;
}

export const DONE_GATE_CHECKS = [kindedBlockers, demonstration, regressionRow];

/** null, or the refusal object. `code` stays DONE_HELD_BY_BLOCKER for #2112 alone. */
export function doneGateRefusal(card, ctx = {}) {
  if (!card || typeof card !== 'object') return null;
  const missing = [];
  for (const check of DONE_GATE_CHECKS) {
    const out = check(card, ctx);
    if (Array.isArray(out)) missing.push(...out);
  }
  if (!missing.length) return null;
  const line = (m) => `${m.why} ${m.remedy}`;
  if (missing.every((m) => m.check === 'kinded-blocker')) {
    return { code: 'DONE_HELD_BY_BLOCKER', missing, message: missing.map(line).join(' ') };
  }
  return {
    code: 'DONE_HELD',
    missing,
    message: `This card cannot enter Done:\n${missing.map((m) => `- ${line(m)}`).join('\n')}`,
  };
}
