/**
 * #2853 — TWO SWITCHES BEFORE A PRIVATE CONVERSATION LEAVES.
 *
 * An agent whose own model is on a private address may have a backup outside it. That backup answers only while both
 * switches say yes: the agent's own, and the board owner's. WHERE EACH STANDS WHEN IT IS NEEDED IS WHAT COUNTS: there is no
 * history to weigh, and no special case for changing one. Anything missing, unreadable or about another pair means no.
 *
 * A switch is an answer, when it was given, and the PAIR it is for: this agent, its own model and its backup, each by its
 * record, address and model. The pair is a digest, so an answer never holds an address. "Until it is back" also names the
 * outage it was given in. The board gives each outage its own id, so that answer cannot come on again in a later one.
 *
 * This is a rule our runner keeps, not a lock on the network. Pure: the board keeps the record, this reads it.
 */
import crypto from 'node:crypto';
import { backupPlaceError } from './backup-model.mjs';

/** Would this backup take a private conversation outside? "Can't tell" counts as yes, as the place rule has it. */
export const leavesPrivate = (own, backup) => Boolean(own && backup && backupPlaceError(own, backup, null));

/** One agent, one own model, one backup. Any of them changed is another pair. */
export function pairId({ seat, ownId, own, backupId, backup }) {
  const part = (id, spec) => [id ?? null, spec?.baseUrl ?? null, spec?.model ?? null];
  return crypto.createHash('sha256').update(JSON.stringify([seat, part(ownId, own), part(backupId, backup)])).digest('hex');
}

const AGENT_ANSWERS = ['yes', 'no'];
const OWNER_ANSWERS = ['until-back', 'always', 'no'];
const given = (s, answers, pair) => (s && typeof s === 'object' && pair && s.pair === pair && answers.includes(s.answer) ? s.answer : 'unanswered');
const sameOutage = (id, outage, pair) => Boolean(id && outage?.id === id && outage.pair === pair);

/** Where both switches stand now: `{ on, agent, owner }`. An "until it is back" from an outage that is over is no answer. */
export function standing({ agent = null, owner = null, outage = null, pair = null, ownerSeat = null } = {}) {
  const a = given(agent, AGENT_ANSWERS, pair);
  let o = ownerSeat && owner?.by === ownerSeat ? given(owner, OWNER_ANSWERS, pair) : 'unanswered';   // only the owner the board names now
  if (o === 'until-back' && !sameOutage(owner.outage, outage, pair)) o = 'unanswered';
  return { on: a === 'yes' && (o === 'always' || o === 'until-back'), agent: a, owner: o };
}

/** The outage now open for this pair: the one on the record, or a new one. `since` is the runner's; it is never in the future. */
export function openOutage(prior, { pair, since, nowMs = Date.now() }) {
  if (prior?.id && prior.pair === pair) return prior;
  const t = Date.parse(since ?? '');
  return { id: crypto.randomUUID(), since: new Date(Number.isFinite(t) ? Math.min(t, nowMs) : nowMs).toISOString(), pair };
}

const refuse = (code, error) => ({ code, error });
function checked(body, answers, pair) {
  if (!answers.includes(body?.answer)) return refuse('BACKUP_ANSWER_INVALID', `answer must be one of ${answers.join(', ')}`);
  if (!pair || body.pair !== pair) return refuse('BACKUP_PAIR_CHANGED', 'this answer is not for the models this agent has now; read the question again');
  return null;
}
/** The agent's own answer, as it is kept: `{ value }`, or `{ code, error }`. */
export function agentAnswer(body, { pair, at }) {
  return checked(body, AGENT_ANSWERS, pair) ?? { value: { answer: body.answer, at, pair } };
}
/** The owner's answer. "Until it is back" is taken only for the outage that is still open. */
export function ownerAnswer(body, { pair, outage, at, by }) {
  const bad = checked(body, OWNER_ANSWERS, pair);
  if (bad) return bad;
  if (body.answer !== 'until-back') return { value: { answer: body.answer, at, by, pair } };
  if (!sameOutage(body.outage, outage, pair)) return refuse('OUTAGE_OVER', 'that outage is over, so there is nothing to allow');
  return { value: { answer: 'until-back', at, by, pair, outage: outage.id } };
}
