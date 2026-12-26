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

/**
 * A post that asks this seat. The room rarely writes @key (12-26: 1 of 31 posts naming a seat in a day), so an ask is:
 * a mention the board resolved; the seat's key, name or an alias as a whole word, with or without @; a talk with it; or
 * anything a PERSON wrote. A few extra turns cost less than one question settled unseen.
 * `who` = { names: [name, ...aliases], humans: Set of person keys (lower case) }.
 */
const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function isAskOf(post, seatKey, who = {}) {
  if (!post || !seatKey) return false;
  if (Array.isArray(post.mentions) && post.mentions.some((k) => String(k).toLowerCase() === seatKey.toLowerCase())) return true;
  if (typeof post.talkWith === 'string' && post.talkWith.toLowerCase() === seatKey.toLowerCase()) return true;
  if (who.humans instanceof Set && typeof post.author === 'string' && who.humans.has(post.author.toLowerCase())) return true;
  if (typeof post.body !== 'string') return false;
  const names = [seatKey, ...(Array.isArray(who.names) ? who.names : [])].filter((x) => typeof x === 'string' && x.trim());
  return names.some((nm) => new RegExp(`(^|[^A-Za-z0-9_])@?${esc(nm.trim())}(?![A-Za-z0-9_])`, 'i').test(post.body));
}

/**
 * #2676 — ONE DEFINITION OF AN ASK, for the page's lines, its counts and the lookup alike. Three groups:
 *   'addressed'  a mention the board resolved, a post in a talk WITH the seat, anything a person (a human) wrote;
 *   'spoken'     the seat's name (key, name or alias) opening a paragraph and followed by a comma, bold or not, @ or not:
 *                how the room speaks to a guest without the @ ("Name, if that's enough for you…"). A label ("**Name:**") is not;
 *   'named'      the name as a whole word anywhere else: the room talking ABOUT the seat. Never called an ask.
 * An ask is the first two. `who` = { names, humans: Set of person keys, talks: Map talk id → the seat it is with }.
 * Unlike isAskOf (which ranks a #2688 batch), a talk between other seats, or one nobody can place, is not this seat's.
 */
export function askTier(post, seatKey, who = {}) {
  if (!post || !seatKey) return null;
  const me = String(seatKey).toLowerCase();
  if (String(post.author ?? '').toLowerCase() === me) return null;
  if (typeof post.conversation === 'string' && post.conversation) {
    const w = who.talks instanceof Map ? who.talks.get(post.conversation) : undefined;
    if (String(w ?? '').toLowerCase() !== me) return null;
    return 'addressed';
  }
  if (Array.isArray(post.mentions) && post.mentions.some((k) => String(k).toLowerCase() === me)) return 'addressed';
  if (who.humans instanceof Set && typeof post.author === 'string' && who.humans.has(post.author.toLowerCase())) return 'addressed';
  if (typeof post.body !== 'string') return null;
  const names = [seatKey, ...(Array.isArray(who.names) ? who.names : [])].filter((x) => typeof x === 'string' && x.trim()).map((x) => esc(x.trim()));
  if (!names.length) return null;
  const alt = names.join('|');
  if (spokenOpening(alt).test(post.body)) return 'spoken';
  if (new RegExp(`(^|[^A-Za-z0-9_])@?(?:${alt})(?![A-Za-z0-9_])`, 'i').test(post.body)) return 'named';
  return null;
}
// the seat's name opening a paragraph, followed by a comma, bold or not, @ or not ("Pip," "**Pip,**" "@pip ,")
const spokenOpening = (alt) => new RegExp(`(^|\\n)[ \\t]*(?:\\*\\*)?@?(?:${alt})(?:\\*\\*)?[ \\t]*,`, 'i');

/** #2676 review — the paragraph of a post that speaks to the seat by name (askTier's own test), or null. */
export function spokenParagraph(body, seatKey, who = {}) {
  if (typeof body !== 'string' || !body) return null;
  const names = [seatKey, ...(Array.isArray(who.names) ? who.names : [])].filter((x) => typeof x === 'string' && x.trim()).map((x) => esc(x.trim()));
  if (!names.length) return null;
  const re = spokenOpening(names.join('|'));
  return body.split(/\n[ \t]*\n/).find((para) => re.test(para)) ?? null;
}

export const isAsk = (post, seatKey, who) => { const t = askTier(post, seatKey, who); return t === 'addressed' || t === 'spoken'; };

const oldestFirst = (a, b) => String(a.post?.createdAt ?? '').localeCompare(String(b.post?.createdAt ?? ''));
/** items: [{ delivery, post }] → { shown, waiting, settled }, each oldest first. */
export function planBacklog(items, seatKey, batch = CHANNEL_BATCH_DEFAULT, who = {}) {
  const all = [...(Array.isArray(items) ? items : [])].sort(oldestFirst);
  if (all.length <= batch) return { shown: all, waiting: [], settled: [] };
  // #2688 review — never settle what could not be judged: a post that could not be read waits for a later turn, and with
  // no roster (who.unknown) nothing is settled at all: the batch is shown and everything else stays open.
  const unread = all.filter((x) => x.unread);
  const readable = all.filter((x) => !x.unread);
  const asks = readable.filter((x) => isAskOf(x.post, seatKey, who));
  const others = readable.filter((x) => !isAskOf(x.post, seatKey, who));
  const shownAsks = asks.slice(0, batch);
  const room = batch - shownAsks.length;
  const newest = room > 0 ? others.slice(-room) : [];
  const keep = new Set(newest);
  const rest = others.filter((x) => !keep.has(x));
  return {
    shown: [...shownAsks, ...newest].sort(oldestFirst),
    waiting: [...asks.slice(batch), ...unread, ...(who.unknown ? rest : [])].sort(oldestFirst),
    settled: who.unknown ? [] : rest,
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
