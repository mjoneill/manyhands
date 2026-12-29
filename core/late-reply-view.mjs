/**
 * #2779 — the line a late reply carries, "answers Ada's message from 1:57 PM": a link in the post's own header, beside its
 * time, small and in the same grey. It is the board's word, never part of what the guest wrote.
 *
 * Browser-safe: no node imports, `document` only through the `doc` handed in, and names only through textContent.
 */
export const LATE_BATCH_MAX = 200;
/** A turn is recorded just after its reply is posted, so a reply this new is asked about again. */
export const LATE_SETTLE_MS = 3 * 60_000;

/** The batch-read URLs for these post ids, split so no one read names more than the server accepts. */
export function lateRepliesUrls(baseUrl = '', ids = []) {
  const uniq = [...new Set(ids.filter((id) => typeof id === 'string' && id))];
  const out = [];
  for (let k = 0; k < uniq.length; k += LATE_BATCH_MAX) out.push(`${baseUrl}/api/late-replies?posts=${uniq.slice(k, k + LATE_BATCH_MAX).map(encodeURIComponent).join(',')}`);
  return out;
}

/** The server's answer for one post, or null when it isn't one a line can be written from. */
export const lateAnswerOf = (a) => (a && typeof a.id === 'string' && a.id && typeof a.author === 'string' && a.author && Number.isFinite(Date.parse(a.at)) ? { id: a.id, author: a.author, at: a.at } : null);

/** "1:57 PM", or "Dec 27, 11:58 PM" when the reply came on another day. */
function whenText(at, replyAt) {
  const d = new Date(at); const r = new Date(replyAt);
  const time = { hour: 'numeric', minute: '2-digit' };
  return d.toDateString() === r.toDateString() ? d.toLocaleTimeString(undefined, time) : d.toLocaleString(undefined, { month: 'short', day: 'numeric', ...time });
}

export function lateReplyLink(doc, { answer, replyAt, name, href, onGo = null }) {
  const a = doc.createElement('a');
  a.className = 'cv-late';
  a.href = href;
  a.textContent = `answers ${name}'s message from ${whenText(answer.at, replyAt)}`;
  a.title = answer.at;
  a.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!onGo || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;   // a new tab is the browser's own
    e.preventDefault();
    onGo(answer.id, href);
  });
  return a;
}
