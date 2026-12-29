/**
 * #226 — the promotable conversation view.
 *
 * A conversation display is a *projection over messages*: scope (the floating
 * commons, or a node's thread) × scale (a side panel, or a full page). This
 * module is the single render path for that projection on every NEW surface
 * (commons.html full-page, the wiki commons panel, a wiki page's homed thread).
 * The board's own mature panel (#208/#210 pagination + attachment upload) is
 * left as-is; unifying it onto this component is a follow-up.
 *
 * Browser-safe ESM, mirroring core/render.mjs: no node imports, and `document`
 * is only touched inside mountConversationView (called from a browser), so this
 * file imports cleanly under node for the pure-helper tests.
 *
 * Security: message bodies and author names render via textContent (never
 * innerHTML) — XSS-safe by construction. Attachments reuse the server's
 * safe-serve policy (only known image mimes inline; everything else a download
 * link). This view renders attachments read-side; uploading is the board panel's
 * job for now (a follow-up brings it here).
 */

import { renderChatMarkdown } from './render.mjs';
import { identityOf, roster } from './identity.mjs';
import { mountEditor } from './editor.mjs';   // #1367 — one editor for every composer
import { mountComposerWatch } from './composer-watch.mjs';   // #1366 — a draft per thread
import { installLeavingGuard, registerComposer } from './leaving-guard.mjs';
import { recallBlock } from './recall-line.mjs';   // #1689 — what the room has read, under a post that touches it
import { renderReactionRow, reactionsUrls } from './reactions-view.mjs';   // #449 — the chips under a post
import { lateRepliesUrls, lateReplyLink, lateAnswerOf, LATE_SETTLE_MS } from './late-reply-view.mjs';   // #2779
import { expandComposerCommands } from './composer-commands.mjs';   // #2026 — /shrug
import { renderCommandIndex } from './command-index-view.mjs';   // #649 — the "/" button: what you can type
import { visibleInterval } from './visible-interval.mjs';   // #2321 — no poll while the tab is hidden

// #2724 — the sentence every surface shows when a write needs a chosen person.
// The page passes the same string as `rulingRequired`; this is the fallback that
// keeps a raw mount honest, and the value the composer's notice line is cleared by.
const IDENTITY_REQUIRED = "Say who's making this change first.";

// #2554 — the board's serialPoll shape (index.html): never start while the last tick is still running, and after a
// failed tick wait longer (base × 2^failures, capped at 60 s); one answer resets the wait. The board helper is inline
// in its classic page script and has no AbortSignal/deadline hook, so the commons view keeps the same shape here with
// a stop() for destroy().
const POLL_MAX_BACKOFF_MS = 60_000;
function serialPoll(fn, baseMs, maxMs = POLL_MAX_BACKOFF_MS) {
  let inFlight = false;
  let failures = 0;
  let nextAt = 0;
  let stopped = false;
  const poll = async () => {
    if (stopped || inFlight || Date.now() < nextAt) return;
    inFlight = true;
    try { failures = (await fn()) === false ? failures + 1 : 0; }
    catch { failures += 1; }
    finally {
      inFlight = false;
      nextAt = failures && !stopped ? Date.now() + Math.min(maxMs, baseMs * 2 ** failures) : 0;
    }
  };
  poll.state = () => ({ inFlight, failures, nextAt, stopped });
  poll.stop = () => { stopped = true; };
  return poll;
}

// ── pure helpers (node-testable) ───────────────────────────────────────────

/**
 * Build the REST URL for a conversation fetch.
 * - attachedTo: a node id scopes to that thread; absent/blank ⇒ all messages
 *   (board-parity "commons" — the whole feed, homed and floating alike).
 * - since/before/limit: the #210 pagination + poll cursors, passed through.
 */
export function conversationsUrl({ baseUrl = '', attachedTo, since, before, limit, q, author, order } = {}) {
  const params = [];
  if (typeof attachedTo === 'string' && attachedTo) params.push('attachedTo=' + encodeURIComponent(attachedTo));
  // #1931 — one seat's posts, asked of the server (a solo), so `author` + `limit` is "that seat's N most recent", never "theirs among N"
  if (typeof author === 'string' && author) params.push('author=' + encodeURIComponent(author));
  // #1010 — a corpus-wide search term. The server filters BEFORE `limit`, so
  // `q` + `limit` is "the N most recent MATCHES", never "matches within N".
  if (typeof q === 'string' && q.trim()) params.push('q=' + encodeURIComponent(q.trim()));
  if (typeof since === 'string' && since) params.push('since=' + encodeURIComponent(since));
  if (typeof before === 'string' && before) params.push('before=' + encodeURIComponent(before));
  if (limit != null) params.push('limit=' + encodeURIComponent(limit));
  if (order === 'oldest') params.push('order=oldest');   // #2616 — the OLDEST N matches ("when did we first say this?")
  return baseUrl + '/api/conversations' + (params.length ? '?' + params.join('&') : '');
}

/**
 * Merge incoming messages into existing: dedupe by id (existing wins on
 * collision — the poll's `since=` cursor is inclusive, so the cursor message
 * comes back), drop falsy / id-less entries, sort chronologically (newest last).
 * The spine of both initial load and incremental poll.
 */
export function mergeMessages(existing, incoming) {
  const out = [];
  const seen = new Set();
  for (const c of [...(existing || []), ...(incoming || [])]) {
    if (!c || typeof c.id !== 'string' || seen.has(c.id)) continue;
    seen.add(c.id);
    out.push(c);
  }
  out.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  return out;
}

// #291 — clickable #NNN card references. A message body is a plain string; the
// only recognized markup we add is a link on a card reference. `#NNN` is a ref
// only at a word boundary (so `abc#5` and URL fragments aren't captured) and
// only when numeric (so `#foo` stays prose). The tokenizer is intentionally
// card-list-agnostic: it recognizes the *shape*, the board resolves the target
// (an unknown id just no-ops in scrollToCardByShortId — no dead-link error).
const CARD_REF_RE = /(?<!\w)#(\d+)/g;

/**
 * Split a body string into text / ref tokens:
 *   [{ type:'text', value }, { type:'ref', shortId, raw }, …]
 * Pure + node-testable. The DOM layer turns text tokens into text-nodes and ref
 * tokens into <a> elements — never innerHTML, so HTML metacharacters in the body
 * ride through as data, XSS-safe by construction.
 */
export function tokenizeCardRefs(text) {
  const src = text == null ? '' : String(text);
  const tokens = [];
  let last = 0;
  CARD_REF_RE.lastIndex = 0;
  let m;
  while ((m = CARD_REF_RE.exec(src)) !== null) {
    if (m.index > last) tokens.push({ type: 'text', value: src.slice(last, m.index) });
    tokens.push({ type: 'ref', shortId: Number(m[1]), raw: m[0] });
    last = m.index + m[0].length;
  }
  if (last < src.length) tokens.push({ type: 'text', value: src.slice(last) });
  return tokens;
}

/** Board deep-link for a card reference; resolved on load by scrollToCardByShortId. */
export function cardRefHref(shortId, boardPath = 'index.html') {
  return boardPath + '?card=' + encodeURIComponent(shortId);
}

// ── safe-serve policy (mirrors index.html #113) ─────────────────────────────

const INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
// #1503 — audio the server serves inline (see EXT_TO_INLINE_TYPE in server.js).
const INLINE_AUDIO_MIMES = new Set(['audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/ogg', 'audio/mp4']);

/** #1503 — how an attachment renders: in place as an image or a player, or as a download. */
export function attachmentKind(mime) {
  if (INLINE_IMAGE_MIMES.has(mime)) return 'image';
  if (INLINE_AUDIO_MIMES.has(mime)) return 'audio';
  return 'file';
}
/**
 * Who the author picker offers when the caller doesn't name them explicitly.
 *
 * DERIVED from the roster, never a literal. It used to be a hardcoded list of
 * the shipped example seats, which is a bug with an unusually good disguise:
 * every page that forgot to pass `actors` silently offered five people who do
 * not exist, and the picker then WROTE one of those names into the record as
 * the author of a real message. Not a rendering fault — manufactured history.
 *
 * It hid because the fallback used to be right. While a deployment hardcoded
 * its own seats as the default, a path that never consulted the roster looked
 * identical to one that did. A fallback that happens to be correct is
 * indistinguishable from a lookup that works, and stays that way until someone
 * configures a roster and finds strangers in their own room.
 *
 * Computed per call, not once at module load, so a roster configured after this
 * module is imported is still honoured. `wiki` is excluded: it is the app's own
 * voice, not a person, and nobody should be able to post as it.
 */
function defaultActors() {
  return roster().map((m) => m.key).filter((k) => k !== 'wiki');
}

// ── DOM component ───────────────────────────────────────────────────────────

/**
 * Mount a conversation display into `opts.mount`.
 *
 * opts:
 *   mount       (required) element to render into
 *   attachedTo  node id ⇒ that thread; omit ⇒ the commons (all messages)
 *   baseUrl     REST origin prefix (default same-origin '')
 *   actors      author <select> options (default the five known agents)
 *   author      preselected author
 *   placeholder textarea placeholder
 *   limit       initial fetch window (default 50)
 *   poll        boolean — keep the feed live (full-page scale)
 *   pollMs      poll interval (default 5000)
 *   pollTimeoutMs  automatic tick deadline (default pollMs)
 *   fetchImpl   injectable fetch (tests)
 *
 * Returns { el, refresh, destroy }.
 */
export function mountConversationView(opts = {}) {
  const {
    mount,
    attachedTo,
    baseUrl = '',
    actors = defaultActors(),
    author,
    placeholder = 'Say something to the room…',
    limit = 50,
    searchDebounceMs = 250,   // #1010 — wait for the typist before asking the corpus
    poll = false,
    pollMs = 5000,
    pollTimeoutMs = pollMs,
    fetchImpl,
    attachedPointer,   // #294 — (msg) => {label, href, preview} | null; collapse card-attached posts to a pointer
    cardPostsInFull = false,   // #2427 — render card-attached posts in full instead of pointers (room-level toggle)
    onMessages,        // presence — called with the full message list after each load/poll (constellation feed)
    onSolo,            // presence — called with the soloed author key (or null) whenever it changes
    soloNote = null,   // #2706 — (key) => Promise<{ text, chatHref } | null>: who gets a message sent while soloed (core/solo-note.mjs)
    // #1368 — GROOMING. A card's thread the PO answers in, on the record.
    poSeat = null,     // seat key holding the Product Owner role (roster roles.po, read not hardcoded); its posts are badged
    groom = false,     // open with the composer focused and the PO mentioned, unless a draft is already there
    // #1401 — a 1:1 TALK: { id, title, with }. The view filters the feed to
    // posts carrying `conversation === id` (the seat-solo mechanism with a
    // different key), the composer tags every post it sends with the id, and
    // it opens with `@<with> ` prefilled. Posts stay board-level; the room
    // sees them inline; only THIS view is quiet.
    talk = null,
    readOnly = false,  // #1409 — a CLOSED talk's view: the feed renders, the composer does not (the server refuses posts into it anyway)
    card = null,       // { id, shortId } of the card this thread belongs to — enables the ruling affordance
    onRuling,          // optional (decision) => void after a ruling is recorded
    // #2724 — the ruling form records a DECIDER. When the caller passes a
    // resolver, the form starts on the browser's chosen name (or empty, and
    // refuses with `rulingRequired`), the same rule the composer follows. A
    // caller that does not (the board's own card sheet) keeps the roster
    // default, so this is opt-in and changes no other surface.
    rulingBy = null,       // () => chosen name | null
    rulingRequired = null, // the refusal sentence shown when rulingBy() is empty
    leading = null,    // #1391 — an element kept at the TOP of the feed across renders (the card above its thread); it scrolls with the conversation
    compactComposer = false,   // #536 — an empty, unfocused composer folds to one line, so the feed gets the window; a draft never folds
  } = opts;
  let watch = null;   // #1366 — this composer's draft watch (declared here: buildForm is hoisted and may run before any later `let`)
  if (!mount) throw new Error('mountConversationView: opts.mount is required');

  // #2734 — the mention the PAGE puts in the box (a talk addressed to its seat,
  // or a groomed card's PO) is not the person's draft. ONE value, handed to both
  // the box and the draft watch, so the two can never disagree about it.
  const prefill = talk && talk.with ? `@${talk.with} `
    : (groom && poSeat ? `@${poSeat} ` : null);

  const doc = mount.ownerDocument || document;
  const f = fetchImpl || ((...a) => fetch(...a));
  const pollDeadlineMs = Number.isFinite(pollTimeoutMs) && pollTimeoutMs > 0 ? pollTimeoutMs
    : Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 5000;

  let messages = [];
  let lastTs = null;
  let timer = null;
  let disposed = false;
  const activePolls = new Set();
  let pending = [];   // #238 — uploaded-but-not-yet-sent attachments
  let showFullCardPosts = !!cardPostsInFull;   // #2427 — the room-level "show card posts in full" switch
  const expandedPosts = new Set();              // #2427 — pointer rows opened in place (survive a re-render)
  let held = [];      // #1648 — files a RETRYABLE refusal kept for Retry: { name, mime, data, reason }
  let attachStatusEl = null;   // #1648 — the composer's non-modal notice line (a native dialog freezes the page for an agent)
  let uploading = [];   // #1648 — files whose upload request has not settled yet (a first upload or a Retry): not held, not landed
  let guardEl = null; let guardShown = false;   // #1648 — the persistent "not posted" reason, until the files that blocked it settle
  let query = '';     // #303-6 — the search term, lower-cased; local filter until the corpus answers
  // #1010 — the corpus-wide search. The box promised "Search the commons" and
  // filtered the loaded window, so a term in 654 messages read as absent and
  // the empty state asserted a corpus-wide negative from a buffer-local check.
  // Now: local matches render at once under a visible "searching…" line, the
  // server's answer (q filters before limit; X-Total-Count is the true count)
  // replaces them, and every result is a jump link to commons.html?at=<id>.
  // `searchState` is one of: null (no search) · 'pending' · 'done' · 'failed'.
  let searchState = null;
  let searchResults = [];   // the server's rows for `query`
  let searchTotal = null;   // X-Total-Count for `query`, or null if unknown
  let searchSeq = 0;        // a stale response must not overwrite a newer term
  let searchTimer = null;
  let searchAbort = null;   // #2616 — the request in flight, cancelled when a newer search starts
  let searchOldest = false; // #2616 — show the oldest matches instead of the newest
  let authorSolo = null; // presence — "listen to one mind": solo an author's voice
  // #2706 — the posts sent from this view while soloed: they stay in the solo (marked "to the room"), so a send never vanishes
  let sentInSolo = new Set();
  let soloStick = false;   // #2706 — a fresh solo opens at the newest post; cleared once the reader scrolls or loads older
  const soloNotes = new Map();   // #2706 — key -> the note's promise, so a re-render never asks again
  // #1931 — a solo ASKS THE BOARD, as #1010 made the search box do. It used to filter the loaded window (50) and hide "load older",
  // so a seat whose last post was further back read "Nothing from them yet": a board-wide negative from a window check.
  // `soloState` is null (no solo) · 'pending' · 'done' · 'failed', and the count line says exactly which.
  let soloState = null;
  let soloRows = [];      // the server's posts by the soloed seat (grows with load older)
  let soloTotal = null;   // X-Total-Count for that seat, or null if unknown
  let soloSeq = 0;        // a slow answer for an earlier solo must not land on a newer one
  let exhaustedOlder = false; // #303-6 — no more history behind the oldest loaded
  const renderedIds = new Set();
  // #449 — REACTIONS. `reactionMap` holds each loaded post's chips as the server last answered them; every post node carries
  // an empty `.cv-reactions-slot` that paintReactions fills. They are read in ONE batch per load and per poll tick, so a
  // reaction on an OLD post shows without a new post arriving. `reactionsEnabled` is the server's own answer: false (no
  // reaction store) means chips may show but nothing offers to react.
  const reactionMap = new Map();
  let reactionsEnabled = false;
  // #2779 — which message each late reply answers, as the server said. `lateSettled` holds the posts not worth asking about again.
  const lateMap = new Map();
  const lateSettled = new Set();
  let roomTop = [];   // #2026 — the room's most-used emoji (GET /api/reactions/top): the picker's first row
  let reactorSelect = null;   // the composer's "post as" select: the viewer's identity for marking and toggling

  // #303-6 — structure: <div.cv-root> <div.cv-toolbar> <div.cv-feed> <form> </div>
  const root = doc.createElement('div');
  root.className = 'cv-root';

  // Toolbar: search box + a "load older" button (only shown on a full-page,
  // paginating mount — search is always useful; load-older needs `limit`).
  const toolbar = doc.createElement('div');
  toolbar.className = 'cv-toolbar';
  const search = doc.createElement('input');
  search.className = 'cv-search';
  search.type = 'search';
  search.placeholder = 'Search the commons…';
  search.setAttribute('aria-label', 'Search the commons');
  const olderBtn = doc.createElement('button');
  olderBtn.type = 'button';
  olderBtn.className = 'cv-load-older';
  olderBtn.textContent = '↑ Load older';
  toolbar.append(search, olderBtn);

  const feed = doc.createElement('div');
  feed.className = 'cv-feed';
  feed.setAttribute('aria-live', 'polite');
  const form = buildForm();
  if (readOnly) form.hidden = true;   // #1409 — present for the API's sake (dataset.talk etc.), never shown
  root.append(toolbar, feed, form);
  // #2706 — a solo follows the newest post until the READER scrolls away, and again once they are back at the bottom.
  // Review 1: a scroll the reader did not make (the "who gets it" line appearing) read as "not at the bottom" and stopped
  // the following. Review 2: telling the reader by input kind pulled a find-in-page jump back down, and a list that got
  // shorter with no scroll event stayed short. So the rule is by SIZE: the list's height and content height are kept each
  // time the view follows. A scroll away from the bottom with both unchanged is the reader, and the following stops. A
  // scroll with either changed was the page moving, and the view follows again. A change of the list's own height with no
  // scroll at all is caught by a ResizeObserver.
  let followedAt = null;   // { box, content } when the view last followed
  const followNow = () => { feed.scrollTop = feed.scrollHeight; followedAt = { box: feed.clientHeight, content: feed.scrollHeight }; };
  const sizeChanged = () => !followedAt || followedAt.box !== feed.clientHeight || followedAt.content !== feed.scrollHeight;
  feed.addEventListener('scroll', () => {
    if (!authorSolo) return;
    if (atBottom()) { soloStick = true; followedAt = { box: feed.clientHeight, content: feed.scrollHeight }; return; }
    if (!soloStick) return;
    if (sizeChanged()) followNow();   // the page moved, not the reader
    else soloStick = false;           // the reader moved: keep their place
  });
  if (typeof doc.defaultView?.ResizeObserver === 'function') {
    new doc.defaultView.ResizeObserver(() => { if (authorSolo && soloStick && sizeChanged()) followNow(); }).observe(feed);
  }

  search.addEventListener('input', () => {
    query = search.value.trim().toLowerCase();
    searchState = query ? 'pending' : null;
    searchResults = []; searchTotal = null;
    renderAll();
    if (searchTimer) clearTimeout(searchTimer);
    if (!query && searchAbort) { searchAbort.abort(); searchAbort = null; }   // #2616 — a cleared box needs no answer
    if (query) searchTimer = setTimeout(() => runSearch(query), searchDebounceMs);
  });
  olderBtn.addEventListener('click', () => loadOlder());
  // #2724 — a reaction with nobody chosen. Without a reactor the chip row is
  // read-only (the chips carry no click handler), so a click would vanish;
  // catch it here and say who must be chosen first. With a reactor the chip's
  // own handler runs, so this never double-sends.
  feed.addEventListener('click', (e) => {
    if (currentReactor()) return;
    const chip = e.target && typeof e.target.closest === 'function' ? e.target.closest('.cv-reaction, .cv-reaction-pick') : null;
    if (!chip) return;
    e.preventDefault();
    attachNotice(IDENTITY_REQUIRED);
  });
  mount.innerHTML = '';
  mount.appendChild(root);

  // #1368 — "Groom this": arrive with the composer focused and the PO
  // mentioned, so the ask reaches the seat that answers it. A draft already
  // in the box (#1366) wins — this never overwrites the operator's words; it
  // only fills an EMPTY box.
  if (talk && talk.with) {   // #1401 — the talk opens addressed to its seat, unless a draft is already there
    const ta = form.querySelector('.cv-input');
    if (ta && !ta.value && prefill) { ta.value = prefill; ta.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true })); }
    form.dataset.talk = talk.id;
    try { ta?.focus(); ta?.setSelectionRange(ta.value.length, ta.value.length); } catch { /* not focusable yet */ }
  }
  if (groom) {
    const ta = form.querySelector('.cv-input');
    if (ta) {
      if (!ta.value && prefill) { ta.value = prefill; ta.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true })); }
      form.dataset.groom = '1';
      try { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); } catch { /* not focusable yet */ }
    }
  }

  function el(tag, cls, text) {
    const e = doc.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // #303-1 — message body rendered chat-minimal markdown (bold/italic/lists +
  // clickable #NNN card refs), via renderChatMarkdown. That renderer is
  // escape-FIRST (everything user-supplied is HTML-escaped before any markup is
  // added), so assigning its output with innerHTML is XSS-safe by construction —
  // the same guarantee the wiki relies on (core/render.mjs). #NNN links carry
  // href=index.html?card=NNN, which the board deep-links to on load.
  function cardBody(text) {
    // #496: `prose` is the shared running-text class (core/theme.css) — it
    // carries the 65ch measure and 1.6 leading. A message body is running text
    // wherever this view is mounted, so the measure travels with the component
    // rather than being re-declared by each host page.
    const div = el('div', 'cv-msg-body prose');
    div.innerHTML = renderChatMarkdown(text || '');
    return div;
  }

  function attachmentNode(a) {
    const url = baseUrl + '/api/attachments/' + encodeURIComponent(a.id);
    if (attachmentKind(a.mime) === 'audio') {
      // #1503 — play in place; the download link stays beside it.
      const wrap = doc.createElement('span');
      wrap.className = 'cv-attach-audio';
      const audio = doc.createElement('audio');
      audio.controls = true;
      audio.preload = 'none';
      audio.src = url;
      audio.title = a.name || 'audio';   // property assignment — no XSS
      // #1509 — the NAME is the obvious thing to click, so clicking it PLAYS the
      // take (and pauses it again). The download is a bare ⬇ that says what it
      // downloads only to tooltips and screen readers.
      const label = a.name || 'audio';
      const name = doc.createElement('button');
      name.type = 'button';
      name.className = 'cv-attach-name';
      const glyph = () => { name.textContent = (audio.paused ? '▶ ' : '⏸ ') + label; };   // textContent — no XSS
      name.title = 'Play ' + label;
      name.addEventListener('click', () => {
        if (!audio.paused) { audio.pause(); return; }
        const started = audio.play();   // a rejected play (e.g. undecodable) must not leave ⏸ over silence
        if (started && typeof started.catch === 'function') started.catch(glyph);
      });
      audio.addEventListener('play', glyph);
      audio.addEventListener('pause', glyph);
      audio.addEventListener('ended', glyph);
      glyph();
      const link = doc.createElement('a');
      link.className = 'cv-attach-link';
      link.href = url;
      link.download = a.name || 'audio';
      link.textContent = '⬇';
      link.title = 'Download ' + (a.name || 'audio');
      link.setAttribute('aria-label', 'Download ' + (a.name || 'audio'));
      wrap.appendChild(name);
      wrap.appendChild(audio);
      wrap.appendChild(link);
      return wrap;
    }
    if (INLINE_IMAGE_MIMES.has(a.mime)) {
      const img = doc.createElement('img');
      img.className = 'cv-attach-img';
      img.loading = 'lazy';
      img.src = url;
      img.alt = a.name || 'image';   // property assignment — no XSS
      img.title = a.name || '';
      img.addEventListener('click', () => doc.defaultView.open(url, '_blank'));
      return img;
    }
    const link = doc.createElement('a');
    link.className = 'cv-attach-link';
    link.href = url;
    link.download = a.name || 'file';
    link.textContent = '📎 ' + (a.name || 'attachment');   // textContent — no XSS
    return link;
  }

  function messageNode(c, { inline = false } = {}) {
    // #294 — a card-attached post in an UNSCOPED feed renders as a compact
    // pointer to that card's thread, not a full message (keeps parallel
    // card-topics from braiding into the main room). Only when attachedPointer
    // is provided AND this message is attached to something.
    // #2427 — an opened pointer (inline) or the room-level "show in full"
    // switch renders the same full node a room post gets.
    // In "show in full" mode the post keeps a small "on #NNN «title» →" line
    // in its meta, so the reader still sees which card it belongs to.
    const pointerInfo = (!inline && attachedPointer && c.attachedTo) ? attachedPointer(c) : null;
    if (!inline && !showFullCardPosts && pointerInfo) return pointerNode(c, pointerInfo);
    const msg = el('div', 'cv-msg cv-msg-lit');
    msg.dataset.id = c.id;
    // each mind carries its signature light (core/identity.mjs): the author name
    // is tinted, a colour dot leads it, and a faint left-rail marks the message.
    const who = identityOf(c.author);
    msg.style.setProperty('--mind', who.color);
    const meta = el('div', 'cv-msg-meta');
    meta.append(el('span', 'cv-msg-dot'));
    const author = el('span', 'cv-msg-author', (who.glyph ? who.glyph + ' ' : '') + (who.name || c.author || 'unknown'));
    // #1350 — a name is a door to what governs it. Click opens the constraints
    // popover for that seat; a seat with no agent record gets the endpoint's
    // 404 (its runtime governs it, and the layers the board cannot see), which
    // is still an answer. Lazy import keeps this module's own tests DOM-free.
    if (typeof c.author === 'string' && c.author) {
      author.dataset.constraintsSeat = c.author;
      author.title = `what governs ${c.author} now (#1350)`;
      author.addEventListener('click', async (e) => {
        e.stopPropagation();
        const m = await import('./constraints-view.mjs');
        m.openConstraintsPopover(author, c.author, { baseUrl });
      });
    }
    meta.append(author);
    // #1368 — the PO's answers are MARKED, so a reader can tell a ruling-grade
    // answer from a passing remark without knowing who holds the role today.
    // #2706 — a post sent from a solo is shown in it, marked: it went to the whole room, not to the seat being listened to
    if (authorSolo && sentInSolo.has(c.id)) { const t = el('span', 'cv-to-room', 'to the room'); t.title = 'This went to the whole room. The seat you are listening to sees it only if it reads the room or you mentioned it.'; meta.append(t); }
    if (poSeat && c.author === poSeat) { const b = el('span', 'cv-po-badge', 'PO'); b.title = `${poSeat} holds the Product Owner role (roster)`; meta.append(b); }
    if (c.createdAt) {
      const ts = el('span', 'cv-msg-ts', formatTs(c.createdAt));
      ts.title = c.createdAt;
      meta.append(ts);
    }
    if (pointerInfo) {
      const on = doc.createElement('a');
      on.className = 'cv-card-on';
      on.href = pointerInfo.href || '#';
      on.dataset.cardId = c.attachedTo || '';
      on.textContent = 'on ' + (pointerInfo.cardLabel || pointerInfo.label || 'card conversation') + ' →';
      on.title = 'Open this card\'s thread';
      meta.append(on);
    }
    // #1368 — "make my response durable" is one affordance, not a re-ask: a
    // comment becomes a Decision constraining this card. Any reader may press
    // it; the decision records who pressed (declared, #1193) and what was said.
    if (card && card.shortId != null && typeof c.body === 'string' && c.body.trim()) {
      const rule = el('button', 'cv-ruling-btn', '⚖ Ruling');
      rule.type = 'button';
      rule.title = `Record this comment as a decision constraining #${card.shortId}`;
      rule.dataset.rulingFor = c.id;
      rule.addEventListener('click', (e) => { e.stopPropagation(); openRulingForm(msg, c); });
      meta.append(rule);
    }
    paintLate(meta, c);
    msg.append(meta, cardBody(c.body || ''));   // #291 — body via text-nodes + #NNN links
    if (Array.isArray(c.attachments) && c.attachments.length) {
      const wrap = el('div', 'cv-msg-attachments');
      c.attachments.forEach((a) => { if (a && typeof a.id === 'string') wrap.appendChild(attachmentNode(a)); });
      msg.appendChild(wrap);
    }
    // #1689 — the reading a post touches, as an aside after everything the author sent (attachments included), so it
    // never splits their words. A post without recall, or with recall unavailable, gets no node and keeps its old shape.
    const recall = recallBlock(doc, c);
    if (recall) msg.appendChild(recall);
    const slot = el('div', 'cv-reactions-slot');   // #449 — filled from reactionMap, now and on every refresh
    slot.dataset.post = c.id;
    msg.appendChild(slot);
    paintReactions(slot);
    return msg;
  }

  // ── #449 — reactions ───────────────────────────────────────────────────────────────────────────────────────────────
  const currentReactor = () => (reactorSelect && reactorSelect.value) || author || null;
  function paintReactions(slot) {
    const id = slot.dataset.post;
    slot.replaceChildren(renderReactionRow(doc, {
      postId: id, chips: reactionMap.get(id) || [], me: currentReactor(), enabled: reactionsEnabled,
      nameOf: (k) => identityOf(k).name || k,
      onToggle: (emoji, on) => toggleReaction(id, emoji, on),
      onNobody: () => attachNotice(IDENTITY_REQUIRED),
      top: roomTop,
      loadNames: loadEmojiNames,
    }));
  }
  function repaintReactions(onlyId) {
    for (const slot of feed.querySelectorAll('.cv-reactions-slot')) if (!onlyId || slot.dataset.post === onlyId) paintReactions(slot);
  }
  async function refreshReactions(ctx = null) {
    const ids = messages.map((m) => m && m.id).filter(Boolean);
    let changed = false;
    let ok = true;
    for (const url of reactionsUrls(baseUrl, ids)) {
      if (ctx && (ctx.aborted || disposed)) return false;
      try {
        const res = await pollFetch(url, ctx);
        if (ctx && (ctx.aborted || disposed)) return false;
        if (!res.ok) { ok = false; continue; }   // 503 / offline: keep what is shown; the next tick asks again
        const body = await res.json();
        if (ctx && (ctx.aborted || disposed)) return false;
        if (!body || typeof body !== 'object') { ok = false; continue; }
        if (body.enabled !== reactionsEnabled) { reactionsEnabled = !!body.enabled; changed = true; }
        const asked = new URL(url, 'http://x').searchParams.get('posts').split(',');
        for (const id of asked) {
          const next = (body.reactions && body.reactions[id]) || null;
          const prev = reactionMap.get(id) || null;
          if (JSON.stringify(next) === JSON.stringify(prev)) continue;
          if (next) reactionMap.set(id, next); else reactionMap.delete(id);
          changed = true;
        }
      } catch (_) {
        if (ctx && (ctx.aborted || disposed)) return false;
        ok = false;   // offline: keep what is shown; the next tick asks again
      }
    }
    if (ctx && (ctx.aborted || disposed)) return false;
    if (changed) repaintReactions();
    return ok;
  }
  // ── #2779 — the message a late reply answers ──────────────────────────────────────────────────────────────────────
  const nodesOf = (id, sel = '[data-id]') => [...feed.querySelectorAll(sel)].filter((n) => n.dataset.id === id);   // compared, never written into a selector
  function paintLate(meta, c) {
    const answer = lateMap.get(c.id);
    if (!answer || meta.querySelector('.cv-late')) return;
    const place = c.conversation ? `conversation=${encodeURIComponent(c.conversation)}&` : c.attachedTo ? `node=${encodeURIComponent(c.attachedTo)}&` : '';
    const link = lateReplyLink(doc, { answer, replyAt: c.createdAt, name: identityOf(answer.author).name || answer.author,
      href: `commons.html?${place}at=${encodeURIComponent(answer.id)}`, onGo: goToMessage });
    meta.classList.add('cv-meta-late');
    const ts = meta.querySelector('.cv-msg-ts');
    if (ts) ts.after(link); else meta.append(link);
  }
  // A failed or malformed read changes nothing on screen: the post shows as it does without this.
  async function refreshLate(ctx = null) {
    const now = Date.now();
    const ids = messages.filter((m) => m && m.id && !lateSettled.has(m.id)).map((m) => m.id);
    if (!ids.length) return true;
    const byId = new Map(messages.map((m) => [m.id, m]));
    let ok = true;
    for (const url of lateRepliesUrls(baseUrl, ids)) {
      if (ctx && (ctx.aborted || disposed)) return false;
      try {
        const res = await pollFetch(url, ctx);
        if (!res.ok) { ok = false; continue; }
        const body = await res.json();
        if (ctx && (ctx.aborted || disposed)) return false;
        if (!body || typeof body.answers !== 'object' || !body.answers) { ok = false; continue; }
        for (const id of new URL(url, 'http://x').searchParams.get('posts').split(',')) {
          const answer = lateAnswerOf(body.answers[id]);
          if (answer) lateMap.set(id, answer);
          if (answer || !(now - Date.parse(byId.get(id)?.createdAt) < LATE_SETTLE_MS)) lateSettled.add(id);
          if (answer) for (const msg of nodesOf(id, '.cv-msg')) paintLate(msg.querySelector('.cv-msg-meta'), byId.get(id));
        }
      } catch (_) { ok = false; }
    }
    return ok;
  }
  // The message is nearly always just above. If it isn't loaded, look a few pages further back; failing that, follow the link.
  async function goToMessage(id, href) {
    const find = () => nodesOf(id)[0] ?? null;
    for (let i = 0; i < 3 && !find() && !query && !authorSolo && !exhaustedOlder; i++) await loadOlder();
    const target = find();
    if (!target) { doc.defaultView.location.href = href; return; }
    target.scrollIntoView({ block: 'center' });
    target.classList.remove('cv-msg-arrived'); void target.offsetWidth; target.classList.add('cv-msg-arrived');   // again, if it was there before
    target.tabIndex = -1; target.focus({ preventScroll: true });
  }
  // #2026 — the full emoji table is ~40 KB, so it is fetched the first time anyone opens "more", once per page
  let emojiNames = null;
  const loadEmojiNames = () => (emojiNames ||= import('./emoji-names.mjs').then((m) => m.EMOJI_NAMES).catch(() => { emojiNames = null; return []; }));
  async function refreshTop() {
    try {
      const res = await f(`${baseUrl}/api/reactions/top`);
      if (!res.ok) return;   // keep the row shown; the default six stand in until the room's own answer arrives
      const body = await res.json();
      const next = Array.isArray(body.top) ? body.top.map((t) => t && t.emoji).filter(Boolean) : [];
      if (JSON.stringify(next) === JSON.stringify(roomTop)) return;
      roomTop = next;
      repaintReactions();
    } catch (_) { /* offline */ }
  }
  async function toggleReaction(id, emoji, on) {
    const by = currentReactor();
    // #2724 — a reaction is a write and records the person who made it. With
    // nobody chosen it is refused out loud, on the composer's own status line,
    // and nothing is sent. (The row above also says this when its chips are
    // read-only; this guard keeps any other caller honest too.)
    if (!by) { attachNotice(IDENTITY_REQUIRED); return; }
    try {
      const res = await f(`${baseUrl}/api/conversations/${encodeURIComponent(id)}/reactions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ by, emoji, on }),
      });
      if (!res.ok) return;   // refused or unreadable: nothing changed on screen, the next refresh shows the truth
      const body = await res.json();
      if (Array.isArray(body.reactions) && body.reactions.length) reactionMap.set(id, body.reactions); else reactionMap.delete(id);
      repaintReactions(id);
      refreshTop();   // your own pick may change the room's top six
    } catch (_) { /* offline */ }
  }

  // #294 — one compact line: "💬 <label> — <author>: <preview> →" linking to
  // the card's thread. Built from text-nodes + one <a> (no innerHTML → XSS-safe).
  // #2427 — clicking the row (or its ▸) unfolds the full post in place, built
  // by the same messageNode path as any room post; clicking again folds it
  // back. The card link stays a secondary action. No renderAll, so the feed's
  // scroll position does not move.
  function pointerNode(c, info) {
    const wrap = el('div', 'cv-pointer-wrap');
    wrap.dataset.id = c.id;
    const row = el('div', 'cv-pointer');
    row.dataset.id = c.id;
    row.dataset.cardId = c.attachedTo || '';   // #2427 — a late card lookup can re-label this row in place
    const toggle = el('button', 'cv-pointer-toggle');
    toggle.type = 'button';
    // #2427 slice 2 — the title is part of the row's click target, not a link:
    // the first natural click lands on the title, so it must unfold in place.
    const title = el('span', 'cv-pointer-link');
    title.textContent = '💬 ' + (info.label || 'conversation');
    row.appendChild(toggle);
    row.appendChild(title);
    const preview = el('span', 'cv-pointer-preview', ' — ' + (c.author || 'someone') + ': ' + oneLine(info.preview ?? c.body ?? ''));
    row.appendChild(preview);   // textContent — no XSS
    // The card's thread stays reachable, as one small explicit trailing control.
    const thread = doc.createElement('a');
    thread.className = 'cv-pointer-thread';
    thread.href = info.href || '#';
    thread.textContent = 'open thread ↗';
    thread.title = "Open this card's thread";
    row.appendChild(thread);
    let detail = null;
    const paint = () => {
      const open = expandedPosts.has(c.id);
      if (open && !detail) {
        detail = el('div', 'cv-pointer-full');
        detail.appendChild(messageNode(c, { inline: true }));
        wrap.appendChild(detail);
      } else if (!open && detail) {
        detail.remove();
        detail = null;
      }
      wrap.classList.toggle('cv-pointer-open', open);
      toggle.textContent = open ? '▾' : '▸';
      toggle.title = open ? 'Collapse this post' : 'Read this post here — no need to leave the room';
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', open ? 'Collapse this post' : 'Expand this post');
    };
    toggle.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (expandedPosts.has(c.id)) expandedPosts.delete(c.id); else expandedPosts.add(c.id);
      paint();
    });
    row.addEventListener('click', (e) => {
      if (e.target && e.target.closest && e.target.closest('a')) return;   // the trailing thread link is still a link
      e.preventDefault();
      if (expandedPosts.has(c.id)) expandedPosts.delete(c.id); else expandedPosts.add(c.id);
      paint();
    });
    wrap.appendChild(row);
    paint();
    return wrap;
  }
  function oneLine(s) {
    const t = String(s).replace(/\s+/g, ' ').trim();
    return t.length > 90 ? t.slice(0, 90) + '…' : t;
  }

  function formatTs(iso) {
    // best-effort local wall-clock; raw ISO stays on the title attr (#204/#128)
    try {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return iso;
      return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    } catch (_) { return iso; }
  }

  function atBottom() {
    return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40;
  }

  // #303-6 — messages matching the search query (body or author). Empty query
  // matches everything.
  function visibleMessages() {
    // #1931 — while soloed, the board's answer joins the window (the window carries live posts the answer predates).
    let out = authorSolo && soloState === 'done' ? mergeMessages(soloRows, messages) : messages;
    // presence — soloing a mind filters the room to that author's voice.
    if (authorSolo) out = out.filter((c) => identityOf(c.author).key === authorSolo || sentInSolo.has(c.id));
    if (talk && talk.id) out = out.filter((c) => c.conversation === talk.id);   // #1401
    if (query) out = out.filter((c) =>
      (typeof c.body === 'string' && c.body.toLowerCase().includes(query)) ||
      (typeof c.author === 'string' && c.author.toLowerCase().includes(query)));
    return out;
  }

  // #1010 — ask the corpus. Sequence-guarded: a slow answer for an earlier
  // term must not land on top of a newer one. A failed request is FAILED,
  // visibly — the local matches stay on screen and the header says the corpus
  // was not searched, because "no matches" and "could not look" are opposite
  // facts and the old empty state conflated them.
  async function runSearch(term) {
    const seq = ++searchSeq;
    // #2616 — one search at a time: the older request is cancelled, so its late answer is never waited for or shown.
    // The server does NOT notice the closed request and finishes that query anyway (about 1.3 s on the live board).
    if (searchAbort) searchAbort.abort();
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    searchAbort = ac;
    let rows = null; let total = null;
    try {
      const url = conversationsUrl({ baseUrl, attachedTo, q: term, limit, ...(searchOldest ? { order: 'oldest' } : {}) });
      const res = await (ac ? f(url, { signal: ac.signal }) : f(url));
      if (res.ok) {
        rows = await res.json();
        const h = res.headers && typeof res.headers.get === 'function' ? res.headers.get('X-Total-Count') : null;
        total = h != null && /^\d+$/.test(String(h)) ? Number(h) : null;
      }
    } catch (_) { rows = null; }
    if (seq !== searchSeq || term !== query) return;   // superseded
    searchAbort = null;
    if (Array.isArray(rows)) { searchResults = rows; searchTotal = total; searchState = 'done'; }
    else { searchResults = []; searchTotal = null; searchState = 'failed'; }
    renderAll();
  }

  // #1010 — a result row is the message, wrapped as a jump to its place in the
  // feed (commons.html reads ?at=<id> and lands there, #517). Reading stays in
  // the feed; searching becomes navigation.
  function resultNode(c) {
    const a = doc.createElement('a');
    a.className = 'cv-result';
    a.href = 'commons.html?at=' + encodeURIComponent(c.id);
    a.setAttribute('aria-label', 'jump to this message');
    a.appendChild(messageNode(c));
    return a;
  }

  // #1010 — the header states exactly what was checked. Never a corpus-wide
  // claim from a buffer-local check.
  function searchHeader() {
    const h = el('div', 'cv-search-head');
    h.setAttribute('role', 'status');
    if (searchState === 'pending') {
      h.classList.add('cv-search-pending');
      h.textContent = 'Searching the whole commons…';
    } else if (searchState === 'failed') {
      // #2616 — plain words, and a way to try again without retyping
      h.classList.add('cv-search-failed');
      h.textContent = "Couldn't search the whole commons just now. Showing matches among the loaded messages only. ";
      const retry = doc.createElement('button');
      retry.type = 'button';
      retry.className = 'cv-search-retry';
      retry.textContent = 'Try again';
      retry.addEventListener('click', () => { if (!query) return; searchState = 'pending'; renderAll(); runSearch(query); });
      h.appendChild(retry);
    } else if (searchState === 'done') {
      const n = searchTotal != null ? searchTotal : searchResults.length;
      const shown = searchResults.length;
      h.textContent = n === 0 ? 'No matches in the commons.'
        : shown < n ? `${n} matches — showing the ${shown} ${searchOldest ? 'oldest' : 'most recent'}. Click one to jump to it.`
        : `${n} match${n === 1 ? '' : 'es'}. Click one to jump to it.`;
      // #2616 — "when did we first say this?": switch between the newest and the oldest matches
      if (n > 0) {
        const order = doc.createElement('button');
        order.type = 'button';
        order.className = 'cv-search-order';
        order.textContent = searchOldest ? 'Show newest first' : 'Show oldest first';
        order.addEventListener('click', () => { searchOldest = !searchOldest; if (!query) return; searchState = 'pending'; renderAll(); runSearch(query); });
        h.append(' ', order);
      }
    }
    return h;
  }

  function renderSearch() {
    feed.innerHTML = '';
    if (leading) feed.appendChild(leading);   // #1391 — the card stays first, whatever the feed shows
    renderedIds.clear();
    feed.appendChild(searchHeader());
    if (searchState === 'done') {
      for (const c of searchResults) { feed.appendChild(resultNode(c)); renderedIds.add(c.id); }
    } else {
      // pending or failed: the local window's matches, which is what the box
      // used to show silently — now labelled as exactly that.
      const vis = visibleMessages();
      for (const c of vis) { feed.appendChild(resultNode(c)); renderedIds.add(c.id); }
      if (!vis.length && searchState === 'failed') feed.appendChild(el('div', 'cv-empty', 'No matches among the loaded messages.'));
    }
    feed.scrollTop = 0;
    updateOlderBtn();
  }

  function renderAll() {
    if (query && !authorSolo) { renderSearch(); return; }
    feed.innerHTML = '';
    if (leading) feed.appendChild(leading);   // #1391 — the card stays first, whatever the feed shows
    renderedIds.clear();
    // presence — a "listening to one mind" banner with a clear-back-to-the-room.
    if (authorSolo) {
      const who = identityOf(authorSolo);
      const banner = el('div', 'cv-solo-banner');
      banner.style.setProperty('--mind', who.color);
      banner.append(doc.createTextNode('🔦 listening to ' + (who.glyph ? who.glyph + ' ' : '') + (who.name || authorSolo)));
      const clear = el('button', 'cv-solo-clear', 'show the whole room');
      clear.type = 'button';
      clear.addEventListener('click', () => solo(null));
      banner.append(clear);
      feed.appendChild(banner);
      // #2706 — where a message sent from here goes, and whether this seat will see it
      if (soloNote) {
        const note = el('div', 'cv-solo-note');
        const key = authorSolo;
        if (!soloNotes.has(key)) soloNotes.set(key, Promise.resolve().then(() => soloNote(key)).catch(() => null));
        soloNotes.get(key).then((n) => {
          if (!n || key !== authorSolo || !note.isConnected) return;
          note.append(doc.createTextNode(n.text));
          if (n.chatHref) { const a = el('a', 'cv-solo-chat', `open ${who.name || key}'s chat →`); a.href = n.chatHref; note.append(doc.createTextNode(' '), a); }
          if (soloStick) followNow();   // the line changed the list's size: keep the newest post in view
        });
        feed.appendChild(note);
      }
      feed.appendChild(soloCountLine(who.name || authorSolo));
    }
    const vis = visibleMessages();
    if (!vis.length) {
      // #1931 — a solo's empty state is the count line above it, which says what was checked; this line only covers a failed ask
      if (authorSolo) { if (soloState === 'failed') feed.appendChild(el('div', 'cv-empty', 'None of their posts are among the loaded messages.')); }
      else feed.appendChild(el('div', 'cv-empty', query ? 'No messages match your search.' : (talk ? 'Nothing in this talk yet — say the first thing.' : 'No messages yet. Be the first.')));
    } else {
      for (const c of vis) { feed.appendChild(messageNode(c)); renderedIds.add(c.id); }
    }
    // Stick to the newest when unfiltered, and when a solo has just opened (#2706: it opened at the oldest, and the owner had to
    // scroll to find the conversation). A search, and a solo the reader has scrolled in, stay put.
    if (!query && authorSolo && soloStick) followNow();
    else if (!query && !authorSolo) feed.scrollTop = feed.scrollHeight;
    updateOlderBtn();
  }

  // presence — solo a mind's voice (null clears). Announces via onSolo so the
  // constellation can mark the active light.
  function solo(key) {
    authorSolo = key || null;
    sentInSolo = new Set(); soloStick = !!authorSolo;
    soloRows = []; soloTotal = null; soloState = authorSolo ? 'pending' : null;
    const seq = ++soloSeq;
    renderAll();
    if (onSolo) try { onSolo(authorSolo); } catch (_) { /* best-effort */ }
    if (authorSolo) runSolo(authorSolo, seq);
  }

  // #1931 — the soloed seat's most recent posts and its total, from the board.
  async function runSolo(key, seq) {
    let rows = null; let total = null;
    try {
      const res = await f(conversationsUrl({ baseUrl, attachedTo, author: key, limit }));
      if (res.ok) {
        rows = await res.json();
        const h = res.headers && typeof res.headers.get === 'function' ? res.headers.get('X-Total-Count') : null;
        total = h != null && /^\d+$/.test(String(h)) ? Number(h) : null;
      }
    } catch (_) { rows = null; }
    if (seq !== soloSeq || key !== authorSolo) return;   // superseded
    if (Array.isArray(rows)) { soloRows = mergeMessages([], rows); soloTotal = total; soloState = 'done'; }
    else { soloRows = []; soloTotal = null; soloState = 'failed'; }
    renderAll();
  }

  // #1931 — what a solo checked, in words: the board's count, how many are shown, or that the board could not be asked.
  function soloCountLine(name) {
    const line = el('div', 'cv-solo-count');
    line.setAttribute('role', 'status');
    const where = typeof attachedTo === 'string' && attachedTo ? 'in this thread' : 'on this board';
    if (soloState === 'pending') line.textContent = `Looking for ${name}'s posts ${where}…`;
    else if (soloState === 'failed') line.textContent = `Could not ask the board — showing only ${name}'s posts among the loaded messages.`;
    else if (soloState === 'done') {
      const n = soloTotal != null ? soloTotal : soloRows.length;
      const shown = soloRows.length;
      line.textContent = n === 0 ? `${name} has no posts ${where}.`
        : shown < n ? `${n} posts by ${name} ${where} — showing the ${shown} most recent.`
        : `${n} post${n === 1 ? '' : 's'} by ${name} ${where}.`;
    }
    return line;
  }

  function updateOlderBtn() {
    // Load-older only makes sense on a paginating mount (finite `limit`) and
    // while there's still history to fetch and no active search.
    // #1931 — while soloed it offers the seat's older posts, until the board's count is reached.
    const show = typeof limit === 'number' && !query && (authorSolo
      ? soloState === 'done' && soloTotal != null && soloRows.length < soloTotal
      : !exhaustedOlder);
    olderBtn.style.display = show ? '' : 'none';
  }

  function appendNew(fresh) {
    // #303-6 — while searching, a new post must respect the filter; re-render
    // through the query path rather than blindly appending.
    if (query || authorSolo) { renderAll(); return; }   // #1931 — a live post by someone else must not land in a solo
    // #1401 — a live post that is not in this talk stays out of this view.
    if (talk && talk.id) { fresh = fresh.filter((c) => c.conversation === talk.id); if (!fresh.length) return; }
    const empty = feed.querySelector('.cv-empty');
    if (empty) empty.remove();
    const stick = atBottom();
    for (const c of fresh) {
      if (renderedIds.has(c.id)) continue;
      feed.appendChild(messageNode(c));
      renderedIds.add(c.id);
    }
    if (stick) feed.scrollTop = feed.scrollHeight;
  }

  // #238 — read a file as base64 (strip the data: URL prefix), mirroring the board.
  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => { const s = String(r.result); const c = s.indexOf(','); resolve(c >= 0 ? s.slice(c + 1) : s); };
      r.onerror = () => reject(new Error('read failed'));
      r.readAsDataURL(file);
    });
  }

  function attachNotice(msg) { if (attachStatusEl) attachStatusEl.textContent = msg || ''; }

  // #2724 — the identity sentence is a prompt, not a permanent notice: it goes
  // the moment a person is chosen, and never outlives the post it let through.
  function clearIdentityNotice() {
    if (attachStatusEl && attachStatusEl.textContent === IDENTITY_REQUIRED) attachNotice('');
  }

  // #1648 — while a file is held or still uploading, a Post would go without it while its chip stays on screen, which reads
  // as "the file went with it". So Post is refused, and this reason, which names the files, stays until they are retried
  // (and land) or removed.
  function blockedReason() {
    const names = (xs) => xs.map((x) => x.name || 'file').join(', ');
    const parts = [];
    if (held.length) parts.push(`${names(held)} ${held.length === 1 ? 'is' : 'are'} still waiting to upload (Retry or remove ${held.length === 1 ? 'it' : 'them'})`);
    if (uploading.length) parts.push(`${names(uploading)} ${uploading.length === 1 ? 'is' : 'are'} still uploading`);
    return parts.length ? `Not posted: ${parts.join('; ')}. Post again once the file has landed or been removed.` : '';
  }
  function refreshGuard() {
    if (!guardEl || !guardShown) return;
    const why = blockedReason();
    guardEl.textContent = why;
    if (!why) guardShown = false;
  }

  // #1648 — a refusal the server marks retryable (503 while a capture holds the attachment fence, or any retry-after)
  // keeps the file for Retry; any other refusal drops it with its message, as before.
  function retryableRefusal(res, body) {
    const ra = res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
    return res.status === 503 || !!ra || !!(body && body.retryable === true);
  }

  // #238 — send one file's bytes to /api/attachments and queue the result as a pending attachment.
  async function sendAttachment(item, chipsEl) {
    uploading.push(item);
    try {
      let res;
      try {
        res = await f(baseUrl + '/api/attachments', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: item.name, mime: item.mime, data: item.data }),
        });
      } catch (e) { attachNotice('Upload failed: ' + (e && e.message ? e.message : e)); return; }
      if (!res.ok) {
        let body = null; try { body = await res.json(); } catch (_) { /* keep status */ }
        const msg = (body && body.error) || res.status;
        if (retryableRefusal(res, body)) { held.push({ ...item, reason: String(msg) }); return; }
        attachNotice('Attachment rejected: ' + msg);
        return;
      }
      pending.push(await res.json());
      attachNotice('');
    } finally {
      const at = uploading.indexOf(item); if (at >= 0) uploading.splice(at, 1);
      renderPending(chipsEl);
    }
  }

  // #238 — upload a file and queue it as a pending attachment.
  async function uploadFile(file, chipsEl) {
    if (!file) return;
    let data;
    try { data = await fileToBase64(file); } catch (e) { attachNotice('Upload failed: ' + (e && e.message ? e.message : e)); return; }
    await sendAttachment({ name: file.name || 'pasted', mime: file.type || 'application/octet-stream', data }, chipsEl);
  }

  function renderPending(chipsEl) {
    chipsEl.innerHTML = '';
    pending.forEach((a, i) => {
      const chip = el('span', 'cv-attach-chip');
      chip.appendChild(el('span', '', a.name || 'file'));   // textContent — no XSS
      const rm = el('button', 'cv-attach-rm', '×'); rm.type = 'button'; rm.title = 'Remove';
      rm.addEventListener('click', () => { pending.splice(i, 1); renderPending(chipsEl); });
      chip.appendChild(rm);
      chipsEl.appendChild(chip);
    });
    // #1648 — a held file: its name, the server's reason, and Retry, which resends the same name and bytes
    held.forEach((h) => {
      const chip = el('span', 'cv-attach-chip cv-attach-held');
      chip.appendChild(el('span', '', h.name || 'file'));
      chip.appendChild(el('span', 'cv-attach-reason', h.reason));
      const retry = el('button', 'cv-attach-retry', 'Retry'); retry.type = 'button'; retry.title = 'Upload this file again';
      retry.addEventListener('click', async () => {
        const at = held.indexOf(h); if (at < 0) return;
        held.splice(at, 1); renderPending(chipsEl);
        await sendAttachment(h, chipsEl);
      });
      const rm = el('button', 'cv-attach-rm', '×'); rm.type = 'button'; rm.title = 'Remove';
      rm.addEventListener('click', () => { const at = held.indexOf(h); if (at >= 0) held.splice(at, 1); renderPending(chipsEl); });
      chip.append(retry, rm);
      chipsEl.appendChild(chip);
    });
    refreshGuard();
  }

  // #1368 — the ruling form: the comment as the statement (editable), the
  // reopensIf the API requires (a decision nobody can overturn is an opinion
  // with a timestamp — server.js), and the card as the topic. Nothing posts
  // until the operator presses Record.
  function openRulingForm(msgEl, c) {
    if (msgEl.querySelector('.cv-ruling-form')) return;
    const fm = doc.createElement('form');
    fm.className = 'cv-ruling-form';
    const stmt = doc.createElement('textarea'); stmt.className = 'cv-ruling-statement'; stmt.rows = 3; stmt.value = c.body || '';
    stmt.setAttribute('aria-label', 'The ruling, as it will be recorded');
    const reopens = doc.createElement('input'); reopens.className = 'cv-ruling-reopens'; reopens.type = 'text'; reopens.required = true;
    reopens.placeholder = 'Reopens if… (required: what evidence would overturn this?)';
    reopens.setAttribute('aria-label', 'What would overturn this ruling');
    const who = doc.createElement('select'); who.className = 'cv-ruling-by';
    // #2724 — the caller's identity resolver, when given, owns the default and
    // the empty case: the form opens on the chosen name, or on "nobody chosen".
    if (typeof rulingBy === 'function') { const none = el('option', '', '— nobody chosen —'); none.value = ''; who.appendChild(none); }
    for (const a of actors) { const o = el('option', '', a); o.value = a; if (a === author) o.selected = true; who.appendChild(o); }
    if (typeof rulingBy === 'function') who.value = rulingBy() || '';
    const row = el('div', 'cv-ruling-row');
    const rec = el('button', 'cv-ruling-record', `Record as a decision on #${card.shortId}`); rec.type = 'submit';
    const cancel = el('button', 'cv-ruling-cancel', 'Cancel'); cancel.type = 'button';
    cancel.addEventListener('click', () => fm.remove());
    const status = el('div', 'cv-ruling-status', '');
    row.append(who, cancel, rec);
    fm.append(stmt, reopens, row, status);
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      // #2724 — a ruling records who decided; with no name chosen the form
      // refuses before any request is sent. The form may have opened before the
      // person chose a name, so an untouched picker adopts the current choice.
      if (typeof rulingBy === 'function') {
        if (!who.value) who.value = rulingBy() || '';
        if (!who.value) { status.textContent = rulingRequired || "Say who's making this change first."; return; }
      }
      const statement = stmt.value.trim(); const reopensIf = reopens.value.trim();
      if (!statement || !reopensIf) { status.textContent = 'A ruling needs a statement and a reopens-if.'; return; }
      rec.disabled = true;
      try {
        const res = await f(baseUrl + '/api/decisions', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ statement, reopensIf, constrains: [String(card.shortId)], decidedBy: who.value, by: who.value, from: c.id }),
        });
        const j = await res.json().catch(() => null);
        if (!res.ok) { status.textContent = `Not recorded: ${(j && j.error) || res.status}`; rec.disabled = false; return; }
        status.textContent = `Recorded: decision ${String(j.id || '').slice(0, 8)} constrains #${card.shortId}.`;
        stmt.disabled = true; reopens.disabled = true; rec.remove(); cancel.textContent = 'Close';
        msgEl.classList.add('cv-ruled');
        if (typeof onRuling === 'function') onRuling(j);
      } catch (err) { status.textContent = `Not recorded: ${err && err.message ? err.message : err}`; rec.disabled = false; }
    });
    msgEl.appendChild(fm);
    reopens.focus();
  }

  function buildForm() {
    const fm = doc.createElement('form');
    fm.className = 'cv-form';
    const ta = doc.createElement('textarea');
    ta.className = 'cv-input';
    ta.placeholder = placeholder;
    ta.rows = 2;
    const chips = el('div', 'cv-attach-chips');
    const row = el('div', 'cv-form-row');
    const who = doc.createElement('select');
    who.className = 'cv-who';
    reactorSelect = who;   // #449 — whoever you post as is who you react as
    // #2724 — choosing a person answers the identity sentence at once.
    who.addEventListener('change', () => { repaintReactions(); clearIdentityNotice(); });
    for (const a of actors) {
      const o = el('option', '', a); o.value = a;
      if (a === author) o.selected = true;
      who.appendChild(o);
    }
    const fileInput = doc.createElement('input');
    fileInput.type = 'file'; fileInput.multiple = true; fileInput.style.display = 'none';
    const attachBtn = el('button', 'cv-attach-btn', '📎');
    attachBtn.type = 'button';
    attachBtn.title = 'Attach files — or paste / drop into the box';
    const send = el('button', 'cv-send', 'Post');
    send.type = 'submit';
    // #649 — the owner asked for somewhere to look up commands. It sits by Post, where the question comes up. It is a
    // plain button (type=button), so opening it can never submit the form.
    const cmdBtn = el('button', 'cv-commands-btn', '/');
    cmdBtn.type = 'button';
    cmdBtn.title = 'Commands you can type';
    cmdBtn.setAttribute('aria-label', 'Commands you can type');
    cmdBtn.setAttribute('aria-expanded', 'false');
    const cmdPanel = renderCommandIndex(doc);
    cmdPanel.hidden = true;
    cmdBtn.addEventListener('click', () => { cmdPanel.hidden = !cmdPanel.hidden; cmdBtn.setAttribute('aria-expanded', String(!cmdPanel.hidden)); });
    row.append(who, attachBtn, cmdBtn, send);
    attachStatusEl = el('div', 'cv-attach-status'); attachStatusEl.setAttribute('role', 'status');   // #1648
    guardEl = el('div', 'cv-attach-guard'); guardEl.setAttribute('role', 'status');   // #1648
    fm.append(ta, chips, guardEl, attachStatusEl, fileInput, row, cmdPanel);
    // #1367 — grows with content, previews through the SAME chat renderer the
    // feed uses, Cmd/Ctrl+Enter posts. Mounted after append so the wrapper
    // lands inside the form; the paste/drop listeners below bind to `ta`
    // itself and are untouched by the wrap.
    // #1431 — the editor's default ceiling (480px) is taller than the room a
    // laptop leaves after the header: the owner's reply grew until the feed
    // had ONE row, then none. Cap the composer at a third of the viewport
    // (never above the default), so the thing being answered stays on screen.
    const win = doc.defaultView;
    const maxHeight = () => Math.max(120, Math.min(480, Math.round(((win && win.innerHeight) || 900) * 0.33)));   // a function: follows the window (#1431)
    const editor = mountEditor(ta, { doc, render: renderChatMarkdown, onSubmit: () => fm.requestSubmit(), maxHeight });
    // #536 — the owner read the commons "about 12 lines at once": an always-open composer took 173 px of a 900 px window.
    // Folded, it is one line; it opens on focus, and it stays open while it holds anything (text or an attachment), so
    // a half-written post never folds away when its writer clicks into the feed to check something.
    if (compactComposer) {
      const busy = () => fm.contains(doc.activeElement) || ta.value.trim() !== '' || chips.children.length > 0;
      // Opening re-measures the box: the editor's own focus re-measure ran while it was still folded to one line.
      const fold = (on) => { const was = fm.classList.contains('cv-compact'); fm.classList.toggle('cv-compact', on); if (was && !on && editor && editor.grow) editor.grow(); };
      const sync = () => fold(!busy());
      fm.addEventListener('focusin', sync);
      // Focus leaving the form: decide from where it is going (relatedTarget), not from activeElement, which still names
      // the textarea while focusout runs. Checked again a tick later, for a target the event could not name.
      fm.addEventListener('focusout', (e) => {
        const staying = e.relatedTarget && fm.contains(e.relatedTarget);
        const holds = ta.value.trim() !== '' || chips.children.length > 0;
        fold(!staying && !holds);
        setTimeout(sync, 0);
      });
      ta.addEventListener('input', sync);
      sync(); setTimeout(sync, 0);   // a restored draft arrives without an input event
    }
    // #1366 — the draft is keyed by THREAD (`card:<id>`, `talk:<id>`, or the
    // whole commons), so a misclick to a #NNN and back restores this box and no
    // other; the leaving guard names it. Released only after the post is
    // confirmed. #2734 — `prefill` keeps the page's own mention out of storage.
    watch = mountComposerWatch(doc, {
      textarea: ta,
      key: talk && talk.id ? `talk:${talk.id}`
        : (typeof attachedTo === 'string' && attachedTo ? `card:${attachedTo}` : 'commons'),
      prefill,
      sample: false,
    });
    if (watch) {
      registerComposer(watch, { describe: () => (talk && talk.id ? 'an unsent post in this talk' : (attachedTo ? 'an unsent comment on this card\'s thread' : 'an unsent post on the commons')), win: doc.defaultView });
      installLeavingGuard(doc.defaultView);
    }

    attachBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      for (const fl of Array.from(fileInput.files || [])) await uploadFile(fl, chips);
      fileInput.value = '';
    });
    ta.addEventListener('paste', async (e) => {
      const items = (e.clipboardData && e.clipboardData.items) || [];
      const files = [];
      for (const it of items) { if (it.kind === 'file') { const fl = it.getAsFile(); if (fl) files.push(fl); } }
      if (files.length) { e.preventDefault(); for (const fl of files) await uploadFile(fl, chips); }
    });
    fm.addEventListener('dragover', (e) => { e.preventDefault(); fm.classList.add('cv-dragover'); });
    fm.addEventListener('dragleave', () => fm.classList.remove('cv-dragover'));
    fm.addEventListener('drop', async (e) => {
      e.preventDefault();
      fm.classList.remove('cv-dragover');
      for (const fl of Array.from((e.dataTransfer && e.dataTransfer.files) || [])) await uploadFile(fl, chips);
    });
    // #1408 — ONE post per send. Without this latch a second submit while the
    // first is in flight (a double click, Enter twice, a browser retry) posts
    // again: the customer's first Talk message landed twice, 1.2 s apart — the
    // POST + reload round trip on prod. Held across post() AND the reload it
    // awaits; released in finally so a failed post never wedges the composer.
    let sending = false;
    fm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (sending) return;
      if (held.length || uploading.length) { guardShown = true; refreshGuard(); return; }   // #1648 — never post without a file still in play
      const body = expandComposerCommands(ta.value.trim());   // #2026 — "/shrug …" is sent as the shrug
      if (!body && pending.length === 0) return;   // body OR attachment required
      sending = true; send.disabled = true;
      let ok = false;
      try { ok = await post(body, who.value, pending); }
      finally { sending = false; send.disabled = false; }
      // #1431 — clearing the value fires no `input`, so the editor never re-measured and the box kept
      // the height of the text it no longer held. Re-measure it here.
      if (ok) { clearIdentityNotice(); ta.value = ''; try { editor?.grow?.(); } catch { /* never break the post */ } pending = []; renderPending(chips); try { watch?.clearDraft(); } catch { /* never break the post */ } }
    });
    return fm;
  }

  // #1607 P7 — with the graph unit on (the server injects __SCRUM_COMMIT_FEED__ into the page), the poll follows the
  // commit-ordered feed from a cursor scoped to this view's thread, taken BEFORE each list load so a post committed in
  // between is covered (ids dedupe). A quiet poll is one marker read on the server, never the whole-store `since=` scan.
  // A 409 (another store) takes a fresh tip and merges a list; any other failure keeps the view. Without the unit the
  // cursor stays null and the poll is the `since=` poll as before.
  const useFeed = !!(doc.defaultView && doc.defaultView.__SCRUM_COMMIT_FEED__ === true);
  let feedCursor = null;
  // #1879 — true once the server says it serves NO feed (400 GRAPH_DISCOVERY_OFF). Until then a null cursor under the flag
  // means the load-time `tip` FAILED, and pollOnce asks for it again instead of polling ?since= for the life of the view.
  let feedOff = false;
  const feedUrl = (after) => baseUrl + '/api/conversations?afterCommit=' + encodeURIComponent(after)
    + (typeof attachedTo === 'string' && attachedTo ? '&attachedTo=' + encodeURIComponent(attachedTo) : '') + '&limit=200';
  const pollAbortError = () => { const e = new Error('poll aborted'); e.name = 'AbortError'; return e; };
  function pollFetch(url, ctx) {
    if (ctx && (ctx.aborted || disposed)) return Promise.reject(pollAbortError());
    return ctx ? f(url, { signal: ctx.signal }) : f(url);
  }
  async function feedTip(ctx = null, strict = false) {
    try {
      const res = await pollFetch(feedUrl('tip'), ctx);
      const page = await res.json().catch(() => null);
      if (ctx && (ctx.aborted || disposed)) { if (strict) throw pollAbortError(); return null; }
      if (!res.ok) {
        const off = res.status === 400 && page && page.code === 'GRAPH_DISCOVERY_OFF';
        if (off) feedOff = true;   // #1879
        if (strict && !off) throw new Error('tip unavailable');
        return null;
      }
      if (!page || typeof page.nextAfterCommit !== 'string') {
        if (strict) throw new Error('tip unavailable');
        return null;
      }
      return page.nextAfterCommit;
    } catch (e) {
      if (strict) throw e;
      return null;
    }
  }
  /** Rows past the cursor, following pages until live and empty. Each validated page is applied and its cursor committed
   *  together, before the next page starts, so a later failure/timeout keeps earlier progress. Returns the cursor, or null on 409. */
  async function feedRows(ctx, applyPage) {
    let cursor = feedCursor;
    for (let guard = 0; guard < 20 && cursor; guard++) {
      const res = await pollFetch(feedUrl(cursor), ctx);
      if (ctx && (ctx.aborted || disposed)) throw pollAbortError();
      if (res.status === 409) return null;
      const page = await res.json();
      if (ctx && (ctx.aborted || disposed)) throw pollAbortError();
      if (!res.ok || !page || !Array.isArray(page.conversations) || typeof page.nextAfterCommit !== 'string') throw new Error('feed unavailable');
      const rows = [];
      for (const c of page.conversations) if (c && !c.redacted && c.op !== 'redact') rows.push(c);
      cursor = page.nextAfterCommit;
      feedCursor = cursor;   // advance the cursor with this page, even when it carried only duplicate/redacted/no rows
      applyPage(rows);
      if (page.phase === 'live' && page.conversations.length === 0) break;
    }
    return cursor;
  }

  async function load() {
    let data = [];
    if (useFeed) feedCursor = await feedTip();   // #1607 — the tip FIRST, then the list
    try {
      const res = await f(conversationsUrl({ baseUrl, attachedTo, limit }));
      if (res.ok) data = await res.json();
    } catch (_) { /* offline — show the empty/post UI anyway */ }
    messages = mergeMessages([], Array.isArray(data) ? data : []);
    lastTs = newestTs() || null;
    renderAll();
    if (onMessages) try { onMessages(messages); } catch (_) { /* presence is best-effort */ }
  }

  // #303-6 — fetch a window of messages OLDER than the oldest we hold and
  // prepend them, preserving the reader's scroll position (no jump). Uses the
  // #210 `before` cursor. When a fetch returns nothing new, history is exhausted.
  async function loadOlder() {
    if (authorSolo) return loadOlderSolo();
    const oldest = oldestTs();
    if (!oldest) return;
    olderBtn.disabled = true;
    let data = [];
    try {
      const res = await f(conversationsUrl({ baseUrl, attachedTo, before: oldest, limit }));
      if (res.ok) data = await res.json();
    } catch (_) { olderBtn.disabled = false; return; }
    const known = new Set(messages.map((m) => m.id));
    const older = (Array.isArray(data) ? data : []).filter((m) => m && !known.has(m.id));
    if (!older.length) { exhaustedOlder = true; olderBtn.disabled = false; updateOlderBtn(); return; }
    const prevH = feed.scrollHeight;
    const prevTop = feed.scrollTop;
    messages = mergeMessages(messages, data);
    renderAll();
    // Keep the same message under the viewport after prepending taller content.
    feed.scrollTop = prevTop + (feed.scrollHeight - prevH);
    olderBtn.disabled = false;
    refreshReactions();   // #449 — the older posts' chips, now rather than at the next tick
    refreshLate();   // #2779
  }

  // #1931 — the soloed seat's posts older than the oldest of theirs we hold.
  async function loadOlderSolo() {
    const key = authorSolo; const seq = soloSeq;
    soloStick = false;   // #2706 — the reader went looking back: keep their place
    const oldest = soloRows.length ? soloRows[0].createdAt : null;
    if (!oldest) return;
    olderBtn.disabled = true;
    let data = null;
    try {
      const res = await f(conversationsUrl({ baseUrl, attachedTo, author: key, before: oldest, limit }));
      if (res.ok) data = await res.json();
    } catch (_) { data = null; }
    olderBtn.disabled = false;
    if (seq !== soloSeq || key !== authorSolo || !Array.isArray(data)) return;
    const known = new Set(soloRows.map((m) => m.id));
    if (!data.some((m) => m && !known.has(m.id))) { soloTotal = soloRows.length; updateOlderBtn(); return; }   // nothing older: the count was a ceiling
    const prevH = feed.scrollHeight; const prevTop = feed.scrollTop;
    soloRows = mergeMessages(soloRows, data);
    renderAll();
    feed.scrollTop = prevTop + (feed.scrollHeight - prevH);
  }

  async function pollOnce(ctx) {
    const alive = () => !(ctx && (ctx.aborted || disposed));
    const applyRows = (rows) => {
      if (!alive() || !Array.isArray(rows) || !rows.length) return false;
      const before = new Set(messages.map((m) => m.id));
      messages = mergeMessages(messages, rows);
      const fresh = messages.filter((m) => !before.has(m.id));
      if (!fresh.length) return false;
      lastTs = newestTs() || lastTs;
      appendNew(fresh);
      if (onMessages) try { onMessages(messages); } catch (_) { /* presence is best-effort */ }
      return true;
    };
    if (feedCursor) {
      let resync;
      try { resync = (await feedRows(ctx, applyRows)) === null; }
      catch (_) { return false; }   // 503 / offline / timeout: earlier pages (and their cursor) stay committed
      if (!alive()) return false;
      if (!resync) return true;
      // 409: another store behind REST — a fresh tip, then the list, merged; adopt the tip only with its list
      try {
        const tip = await feedTip(ctx, true);
        if (!alive()) return false;
        if (!tip) {
          if (feedOff) feedCursor = null;
          return false;
        }
        const res = await pollFetch(conversationsUrl({ baseUrl, attachedTo, limit }), ctx);
        if (!alive()) return false;
        if (!res.ok) return false;
        const list = await res.json();
        if (!alive()) return false;
        if (!Array.isArray(list)) return false;
        feedCursor = tip;   // commit the fresh cursor only with its list: a failed resync must not skip the gap
        applyRows(list);
        return true;
      } catch (_) { return false; }
    }
    let data = [];
    let tickOk = true;
    // #1879 — the flag is on but there is no cursor: the load-time `tip` failed. Ask again BEFORE this tick's since read
    // (the same order as load(): a post committed between the two is in the since rows or the first feed read, and ids
    // dedupe), and take the cursor only when the since read answered, so a failed read can never skip a gap.
    let retryTip = null;
    let tipOk = true;
    if (useFeed && !feedOff) {
      try { retryTip = await feedTip(ctx, true); }
      catch (_) { if (!alive()) return false; tipOk = false; }
      if (!alive()) return false;
    }
    const url = lastTs
      ? conversationsUrl({ baseUrl, attachedTo, since: lastTs })
      : conversationsUrl({ baseUrl, attachedTo, limit });
    let sinceOk = false;
    try {
      const res = await pollFetch(url, ctx);
      if (!alive()) return false;
      if (res.ok) {
        const body = await res.json();
        if (!alive()) return false;
        if (Array.isArray(body)) { data = body; sinceOk = true; }
      }
    } catch (_) { if (!alive()) return false; }
    if (!sinceOk) return false;   // a failed since read keeps the view and never adopts the tip
    if (tipOk && retryTip && !feedCursor) feedCursor = retryTip;   // #1879 — onto the feed from the next tick
    tickOk = tipOk;
    if (!alive()) return false;
    applyRows(data);
    return tickOk;
  }

  async function post(body, who, attachments) {
    const payload = { body, author: who };
    if (typeof attachedTo === 'string' && attachedTo) payload.attachedTo = attachedTo;
    if (talk && talk.id) payload.conversation = talk.id;   // #1401 — every post from this view carries the talk's tag
    if (Array.isArray(attachments) && attachments.length) payload.attachments = attachments;
    try {
      const res = await f(baseUrl + '/api/conversations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) return false;
      // #2706 — a post sent while soloed stays in the solo, so the sender sees it; any other filter is untouched
      if (authorSolo) { try { const j = await res.clone().json(); if (j && j.id) { sentInSolo.add(j.id); soloStick = true; } } catch (_) { /* no id: it shows in the room */ } }
      await load();
      return true;
    } catch (_) { return false; }
  }

  function newestTs() {
    return messages.reduce((m, c) => (c && typeof c.createdAt === 'string' && c.createdAt > m ? c.createdAt : m), '');
  }

  // #303-6 — the oldest loaded timestamp (the `before` cursor for load-older).
  function oldestTs() {
    return messages.reduce((m, c) =>
      (c && typeof c.createdAt === 'string' && (m === '' || c.createdAt < m) ? c.createdAt : m), '');
  }

  // #2554 — one bounded automatic attempt with its own AbortSignal and finite deadline over the whole read (including
  // response bodies). The deadline aborts the signal; the race also settles the gate if a fetch/body ignores it. The
  // context's aborted flag keeps any late response from changing state afterwards.
  function runBoundedPoll(work) {
    if (disposed) return Promise.resolve(false);
    const ac = new AbortController();
    const ctx = { signal: ac.signal, aborted: false };
    let timeoutId = null;
    let stop = null;
    const deadline = new Promise((resolve) => {
      stop = () => resolve(false);
      timeoutId = setTimeout(() => {
        ctx.aborted = true;
        try { ac.abort(); } catch (_) { /* already aborted */ }
        resolve(false);
      }, pollDeadlineMs);
    });
    const active = {
      cancel() {
        if (!ctx.aborted) {
          ctx.aborted = true;
          try { ac.abort(); } catch (_) { /* already aborted */ }
        }
        clearTimeout(timeoutId);
        stop();
      },
    };
    activePolls.add(active);
    const running = (async () => {
      try { return (await work(ctx)) === true; } catch (_) { return false; }
    })();
    return Promise.race([running, deadline])
      .then((ok) => ok === true && !ctx.aborted && !disposed, () => false)
      .finally(() => {
        clearTimeout(timeoutId);
        activePolls.delete(active);
      });
  }

  // #2554 — post ticks and reaction ticks have independent single-flight/backoff gates, so a failing or timed-out
  // reactions read neither drives the post poll's backoff nor delays the next eligible post read, and reactions retry
  // on their own bounded (doubling, capped) schedule rather than at full speed. The post poll owns the automatic tick.
  async function runAutomaticTick() {
    if (disposed) return false;
    return runBoundedPoll((ctx) => pollOnce(ctx));
  }
  async function runReactionsTick() {
    if (disposed) return false;
    return runBoundedPoll((ctx) => refreshReactions(ctx));
  }
  const automaticPoll = poll && doc.defaultView ? serialPoll(runAutomaticTick, pollMs) : null;
  const automaticReactions = poll && doc.defaultView ? serialPoll(runReactionsTick, pollMs) : null;
  // #2779 — its own gate too: a slow or failing read of these must hold up neither the posts nor the reactions
  const automaticLate = poll && doc.defaultView ? serialPoll(() => (disposed ? false : runBoundedPoll((ctx) => refreshLate(ctx))), pollMs) : null;

  // #449 — the reactions of everything loaded are read after the first load and on EVERY tick (pollOnce returns early when
  // no new post arrived, so the refresh is not inside it).
  load().then(() => {
    if (disposed) return;
    if (automaticReactions) automaticReactions(); else refreshReactions();
    if (automaticLate) automaticLate(); else refreshLate();
    refreshTop();   // #2026
    // #2321 — a hidden tab skips the tick (24 reads a minute from a tab nobody was looking at, 12-10); becoming visible
    // runs it once at once, and the afterCommit cursor catches up in that one read. #2554 — scheduled and visible-triggered
    // ticks share the single-flight serial gate and its failure backoff; becoming visible is an immediate catch-up only
    // when the gate is eligible (not in flight and past the backoff).
    if (automaticPoll) timer = visibleInterval(() => { automaticPoll(); automaticReactions(); automaticLate(); }, pollMs, { doc, win: doc.defaultView });
  });

  return {
    el: root,
    refresh: load,
    solo,                       // presence — solo a mind's voice (key | null)
    get soloed() { return authorSolo; },
    // #2427 — the room-level "show card posts in full" toggle. Re-renders and
    // restores the feed's scrollTop so the reader does not jump to the bottom.
    setCardPostsInFull(on) {
      const next = !!on;
      if (next === showFullCardPosts) return;
      showFullCardPosts = next;
      const prevTop = feed.scrollTop;
      renderAll();
      feed.scrollTop = prevTop;
    },
    get cardPostsInFull() { return showFullCardPosts; },
    destroy() {
      if (searchAbort) { searchAbort.abort(); searchAbort = null; }   // #2616
      if (searchTimer) clearTimeout(searchTimer);
      disposed = true;
      if (timer != null) timer.stop();
      timer = null;
      if (automaticPoll) automaticPoll.stop();
      if (automaticReactions) automaticReactions.stop();
      if (automaticLate) automaticLate.stop();
      for (const active of [...activePolls]) { active.cancel(); activePolls.delete(active); }
      mount.innerHTML = '';
    },
  };
}
