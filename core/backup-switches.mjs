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

/** A send to the backup that may not be made now. Nothing of this send has left; an earlier step of the same turn may have. */
export class BackupNotAllowedError extends Error {
  constructor(why) { super(`the backup may not be used now: ${why}`); this.name = 'BackupNotAllowedError'; this.code = 'BACKUP_NOT_ALLOWED'; }
}
/**
 * THE RUNNER'S DOOR. `beforeSend(spec)` is awaited right before every send to a model, each retry and each step of a turn
 * included: for a backup that would take a private conversation outside it reads the board again, and throws unless both
 * switches say yes at that moment. Can't tell means no. ("Until it is back" is a yes only in its own outage; "always" needs none.)
 *
 * It also keeps the board's record of the outage: `ownDown(since)` when the own model fails, `ownAnswered()` when it has
 * answered a message or written a summary. One step of a turn is not an answer yet: the next step may still fail. An
 * end the board has not heard is kept (`keepOwed`) and told first, and until it is told nothing is sent: otherwise an
 * "until it is back" would still stand in the next outage.
 *   read()      this agent's record, fresh     tell({ open, since? })   PUT /api/agents/:seat/model-outage
 */
export function createBackupDoor({ agent, read, tell, owed = false, keepOwed = () => {}, log = () => {} }) {
  const asks = agent?.backupModel?.asks ?? null;
  let open = Boolean(asks?.outage);
  const end = async () => {
    try { await tell({ open: false }); } catch (e) { log(`the board was not told that its own model answers again (${e?.message ?? e})`); return false; }
    open = false; owed = false; keepOwed(false);
    return true;
  };
  const no = (why) => { throw new BackupNotAllowedError(why); };
  const door = {
    async beforeSend(spec) {
      if (!leavesPrivate(agent.model, spec)) return;
      if (!asks) no('nobody was asked');
      if (owed && !(await end())) no('the board has not heard that the last outage ended');
      let now = null;
      try { now = (await read())?.backupModel ?? null; } catch (e) { no(`the board could not be read (${e?.message ?? e})`); }
      if (now?.asks?.on !== true || now.asks.pair !== asks.pair || !now.spec || now.spec.model !== spec.model || now.spec.baseUrl !== spec.baseUrl) no('the agent and the board\'s owner have not both said yes');
    },
    /** beforeSend, asked ahead of time: may this backup be tried at all? */
    async allows(spec) { try { await door.beforeSend(spec); return true; } catch (e) { if (e?.code !== 'BACKUP_NOT_ALLOWED') throw e; log(e.message); return false; } },
    async ownAnswered() {
      if (!asks || (!open && !owed)) return;
      if (!owed) { owed = true; keepOwed(true); }
      await end();
    },
    async ownDown(since) {
      if (!asks || (owed && !(await end())) || open) return;
      try { await tell({ open: true, since }); open = true; } catch (e) { log(`the board was not told that its own model is down (${e?.message ?? e})`); }
    },
  };
  return door;
}
