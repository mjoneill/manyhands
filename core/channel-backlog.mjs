/**
 * #2688 done-when 4 — A BACKLOG IS NOT ONE TURN.
 *
 * A channel-mode seat is handed every room post, and the drain took every open delivery into one digest. After a hold
 * (a used-up model plan, 40 hours on 2026-12-26) that is hundreds of posts in one prompt. Over the batch size:
 *   - the posts that ASK the seat something are shown first, oldest first, up to the batch;
 *   - asks beyond the batch stay open for the next turn: an ask is never settled unseen;
 *   - any spare room goes to the newest other posts, so the seat sees where the room is now;
 *   - the other posts are SETTLED with the turn, as `declined` / `summarized`, and the turn is told how many, and when.
 * Inside the batch nothing changes.
 */
export const CHANNEL_BATCH_DEFAULT = 40;
export function channelBatchSize(env = process.env) {
  const n = Number(env.SCRUM_CHANNEL_BATCH);
  return Number.isSafeInteger(n) && n > 0 ? n : CHANNEL_BATCH_DEFAULT;
}

/** A post that asks this seat: the board resolved a mention of it, the body says @key, or it is in a talk with it. */
export function isAskOf(post, seatKey) {
  if (!post || !seatKey) return false;
  if (Array.isArray(post.mentions) && post.mentions.some((k) => String(k).toLowerCase() === seatKey.toLowerCase())) return true;
  if (typeof post.talkWith === 'string' && post.talkWith.toLowerCase() === seatKey.toLowerCase()) return true;
  const re = new RegExp(`(^|[^A-Za-z0-9_])@${seatKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`, 'i');
  return typeof post.body === 'string' && re.test(post.body);
}

const oldestFirst = (a, b) => String(a.post?.createdAt ?? '').localeCompare(String(b.post?.createdAt ?? ''));
/** items: [{ delivery, post }] → { shown, waiting, settled }, each oldest first. */
export function planBacklog(items, seatKey, batch = CHANNEL_BATCH_DEFAULT) {
  const all = [...(Array.isArray(items) ? items : [])].sort(oldestFirst);
  if (all.length <= batch) return { shown: all, waiting: [], settled: [] };
  const asks = all.filter((x) => isAskOf(x.post, seatKey));
  const others = all.filter((x) => !isAskOf(x.post, seatKey));
  const shownAsks = asks.slice(0, batch);
  const room = batch - shownAsks.length;
  const newest = room > 0 ? others.slice(-room) : [];
  const keep = new Set(newest);
  return {
    shown: [...shownAsks, ...newest].sort(oldestFirst),
    waiting: asks.slice(batch),
    settled: others.filter((x) => !keep.has(x)),
  };
}

/** What a settled post records, from the outcome the turn gave the shown ones: an answered turn settles it; any failure
 *  (a held try included) is shared, so a try that used nothing up uses nothing up for these either. */
export function settledOutcome(outcome) {
  if (outcome?.state === 'published' || outcome?.state === 'declined') {
    return { state: 'declined', reason: 'summarized', ...(outcome.modelCall ? { modelCall: outcome.modelCall } : {}) };
  }
  return outcome;
}
