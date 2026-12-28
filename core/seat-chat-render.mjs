/**
 * #2656 — lays out a seat's chat (core/seat-chat-view.mjs) as DOM. Every piece of text from a post, a lookup or a
 * reply goes in through textContent: nothing from the board is ever parsed as HTML, so a hostile post is shown, not run.
 * `doc` is the document (handed in, so a test can pass one that refuses HTML).
 */
import { viewLine, unkeptNoteLine, heldLine } from './seat-chat-view.mjs';
import { countRows } from './guest-counts.mjs';   // #2729 slice 2 — the counts at the top of the page

const fmtNum = (n) => (Number.isFinite(n) ? n.toLocaleString('en-US') : 'not recorded');
const fmtMs = (ms) => (Number.isFinite(ms) ? (ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s` : `${ms} ms`) : 'not recorded');
export const fmtTime = (iso) => {
  if (typeof iso !== 'string' || Number.isNaN(Date.parse(iso))) return 'an unknown time';
  const d = new Date(iso); const now = new Date();
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return d.toDateString() === now.toDateString() ? `${hm} today` : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${hm}`;
};

function el(doc, tag, cls, text) {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = String(text);
  return e;
}

function argsText(asked) {
  if (asked == null) return '';
  if (typeof asked !== 'object') return String(asked);
  return Object.entries(asked).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(', ');
}

// `bodyInto(node, text)` fills a post's or a reply's body. The default is textContent; the page hands in the room's own
// escape-first renderer (core/render.mjs renderChatMarkdown), so bold and lists read as they do in the room.
const plainBody = (node, text) => { node.textContent = String(text ?? ''); };
export function renderTurn(doc, turn, { name = 'the seat', seeStart = false, nameOf = (k) => k, bodyInto = plainBody } = {}) {
  const body = (text) => { const b = el(doc, 'div', 'sc-body'); bodyInto(b, text); return b; };
  const li = el(doc, 'li', 'sc-turn');
  li.dataset.turn = turn.id ?? '';
  if (seeStart) li.append(el(doc, 'div', 'sc-seestart', `${name}'s view on the newest wake begins here. Turns above are on the record, but ${name} didn't see them.`));
  for (const p of turn.asked) {
    const box = el(doc, 'div', `sc-asked${p.redacted ? ' sc-redacted' : ''}${p.unreadable ? ' sc-unreadable' : ''}`);
    const head = el(doc, 'div', 'sc-head');
    head.append(el(doc, 'span', 'sc-who', p.author ? nameOf(p.author) : (p.redacted ? 'redacted' : '?')), el(doc, 'span', 'sc-when', fmtTime(p.at)));
    box.append(head, p.redacted || p.unreadable ? el(doc, 'div', 'sc-body', p.text) : body(p.text));
    li.append(box);
  }
  if (!turn.asked.length) li.append(el(doc, 'div', 'sc-asked sc-unreadable', turn.kind ? `woken by: ${turn.kind}` : 'what woke this wake is not on the record'));
  if (turn.hops.length) {
    const ol = el(doc, 'ol', 'sc-hops');
    for (const h of turn.hops) {
      const row = el(doc, 'li', `sc-hop${h.ok ? '' : ' sc-hop-failed'}`);
      row.append(el(doc, 'code', null, h.name), el(doc, 'span', 'sc-hop-args', argsText(h.asked)),
        el(doc, 'span', 'sc-hop-rows', h.ok ? `${h.rows} row${h.rows === 1 ? '' : 's'}` : (h.error ? `failed: ${h.error}` : 'failed')));
      // #2657 — what the lookup returned, as text, folded; or which lookup it was and why its text is gone
      if (h.kept?.text != null) {
        const d = el(doc, 'details', 'sc-hop-result');
        d.append(el(doc, 'summary', null, 'what it returned'), el(doc, 'pre', 'sc-hop-text', h.kept.text));
        row.append(d);
      } else if (h.kept?.removed) {
        const why = h.kept.removed.because === 'post-taken-out' ? 'a post it held was taken out'
          : h.kept.removed.because === 'message-taken-out' ? 'a private chat message it held was taken out'
          : h.kept.removed.because === 'expired' ? `kept for ${Number.isInteger(h.kept.removed.keepDays) ? h.kept.removed.keepDays : 'a set number of'} days` : 'removed';
        row.append(el(doc, 'span', 'sc-hop-gone', `result removed: ${why}`));
      }
      ol.append(row);
    }
    li.append(ol);
  }
  if (turn.reasoning) li.append(el(doc, 'div', 'sc-thought', turn.reasoning));
  const reply = el(doc, 'div', `sc-reply${turn.reply ? '' : ' sc-noreply'}`);
  const rh = el(doc, 'div', 'sc-head');
  rh.append(el(doc, 'span', 'sc-who', name), el(doc, 'span', 'sc-when', fmtTime(turn.at)));
  reply.append(rh, turn.reply ? body(turn.reply.text) : el(doc, 'div', 'sc-body', turn.none));
  // #2729 — a reply whose withheld state could not be kept (stored or cleared).
  if (turn.held) reply.append(el(doc, 'div', 'sc-held', heldLine(turn.held)));
  const det = el(doc, 'details', 'sc-meta');
  det.append(el(doc, 'summary', null, 'details'));
  const m = turn.meta;
  const dl = el(doc, 'dl');
  const add = (k, v) => { dl.append(el(doc, 'dt', null, k), el(doc, 'dd', null, v)); };
  add('time taken', fmtMs(m.latencyMs));
  add('tokens in', fmtNum(m.tokensIn));
  add('already read', fmtNum(m.cachedPromptTokens));
  add('tokens out', fmtNum(m.tokensOut));
  add('thinking tokens', Number.isFinite(m.reasoningTokens) ? `${fmtNum(m.reasoningTokens)} (the text wasn't kept)` : 'not recorded');
  add('lookups', `${m.lookups.used}${m.lookups.limit != null ? ` of ${m.lookups.limit}` : ''}`);
  add('model', m.model ?? 'not recorded');
  add('prompt version', m.promptVersion ? String(m.promptVersion).split('/').slice(-2).join('/') : 'not recorded');
  add('cost', m.costMeasured ? `$${Number(m.cost).toFixed(4)}` : (Number(m.cost) > 0 ? `$${Number(m.cost).toFixed(4)} (estimated)` : 'not priced'));
  det.append(dl);
  reply.append(det);
  li.append(reply);
  // #2729 — the notes this wake tried to keep and could not, under its own turn: what went wrong and its reason.
  if (turn.notes && turn.notes.unkept.length) {
    const ul = el(doc, 'ul', 'sc-notes');
    for (const n of turn.notes.unkept) ul.append(el(doc, 'li', `sc-note sc-note-unkept${n.why === 'save-failed' ? ' sc-note-save' : ''}`, unkeptNoteLine(n)));
    li.append(ul);
  }
  return li;
}

/** The fullness bar and the "can see back to" line. */
export function renderGauge(doc, view, { name = 'the seat' } = {}) {
  const box = el(doc, 'div', 'sc-gauge');
  const f = view.fullness;
  if (view.mode === 'conversation' && f.budget) {
    const bar = el(doc, 'div', 'sc-bar');
    const fill = el(doc, 'i');
    const pct = Math.max(0, Math.min(100, f.pct ?? 0));
    fill.style.width = `${pct}%`;
    bar.append(fill);
    let label;
    if (f.pageTokens != null) {
      const limit = Number.isFinite(f.contextWindow) && f.contextWindow > 0 ? f.contextWindow : null;
      const over = f.pageTokens > f.budget;
      label = `newest wake: ${f.estimated ? 'about ' : ''}${fmtNum(f.pageTokens)} tokens${f.estimated ? ', estimated' : ''}; the page is built to about ${fmtNum(f.budget)}`
        + (over ? ' (a rough count, so a little over is normal)' : '')
        + (limit != null
          ? `; this model can take ${fmtNum(limit)} (${pct}%)`
          : `; this model's own limit isn't on record`)
        + (f.conversationTokens != null ? `; earlier turns took about ${fmtNum(f.conversationTokens)} of the ${fmtNum(f.conversationRoom)} they had room for` : '');
    } else {
      label = `budget ${fmtNum(f.budget)} tokens; the newest wake did not record its size`;
    }
    box.append(bar, el(doc, 'div', 'sc-barlabel', label));
  }
  box.append(el(doc, 'p', 'sc-seeback', viewLine(name, view.view, view.mode, { fmt: fmtTime })));
  return box;
}

/**
 * #2729 slice 2 — THE COUNTS AT THE TOP OF THE PAGE. One line per number, and — for each wake kind that is non-zero —
 * ONE link to its newest matching turn. Numbers and times only: no note's words, no argument, no reason, no reply.
 * `onLink(id, kind)` is handed the turn's id; the page loads older turns until it is found (or says it couldn't be).
 */
export function renderCounts(doc, counts, { onLink = null } = {}) {
  const box = el(doc, 'div', 'sc-counts');
  for (const row of countRows(counts)) {
    const p = el(doc, 'p', `sc-count-line sc-count-${row.kind}`);
    p.append(el(doc, 'span', 'sc-count-text', row.text));
    if (row.link?.id) {
      const a = el(doc, 'a', 'sc-count-link', `newest ${fmtTime(row.link.at)}`);
      a.setAttribute('href', `#${row.link.id}`);
      a.dataset.turn = row.link.id;
      a.dataset.kind = row.kind;
      if (typeof onLink === 'function') a.onclick = (e) => { if (e && typeof e.preventDefault === 'function') e.preventDefault(); onLink(row.link.id, row.kind); };
      p.append(a);
    }
    box.append(p);
  }
  return box;
}
