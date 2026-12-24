/**
 * #2589: where a sentence sits in a saved document, when the page broke its lines, tables or words.
 *
 * Two texts match when they hold the same words in the same order, none added and none missing. Case, spacing,
 * punctuation, table bars and formatting marks don't count. A word the page split with a hyphen at a line end is
 * joined; nothing else moves a word boundary ("the rapist" is not "therapist"). A minus, a percent sign or a currency
 * sign on a number is part of the number.
 *
 * Markup is hidden only in the DOCUMENT's text. A stored sentence is shown to people as written, so every word in it
 * counts, markup included: store readableSentence(), or it is refused.
 */
const HIDE = [
  /<!--[\s\S]*?-->/g,                                             // comments
  /<\/?[a-zA-Z][^>\n]*>/g,                                        // tags
];
const PICTURE = /\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)|!\[[^\]]*\]\([^)]*\)/g;
const LINK = /\[([^\]]+)\]\(([^)]*)\)/g;
const CUT_LINK = /\]\([^)\n]*\)/g;                                // the end of a link whose start lies outside this text
const blank = (s, re, keep = null) => s.replace(re, (m, inner) => {
  if (!keep) return ' '.repeat(m.length);                         // same length, so every offset still points at the raw text
  return ` ${inner}${' '.repeat(m.length - inner.length - 1)}`;
});

/** A document's text with its markup blanked out, the same length, so every offset still points at the raw text. */
function hideMarkup(raw, captions) {
  let s = raw;
  if (captions) {                                                 // a picture's description is a sentence too: keep it, hide its tag
    s = s.replace(/<img\b[^>]*?\balt=("[^"]*"|'[^']*')[^>]*>/gi, (m, alt) => {
      const at = m.indexOf(alt); return ' '.repeat(at) + ` ${alt.slice(1, -1)} ` + ' '.repeat(m.length - at - alt.length);
    });
  }
  for (const re of HIDE) s = blank(s, re);
  if (!captions) s = blank(s, PICTURE);
  s = blank(s, LINK, true);
  return blank(s, CUT_LINK);
}

/** A sentence as a person reads it: markup gone, link text kept, one line. This is what gets stored and shown. */
export function readableSentence(raw) {
  for (const captions of [false, true]) {
    const t = hideMarkup(String(raw ?? ''), captions).replace(/-[ \t]*\r?\n[ \t]*(?=\p{Ll})/gu, '').replace(/\s+/g, ' ').trim();
    if (/[\p{L}\p{N}]/u.test(t)) return t;
  }
  return '';
}

/** Blank character ranges in a same-length copy: offsets of everything left still point at the raw page. */
function maskRanges(text, ranges) {
  let s = String(text ?? '');
  if (!Array.isArray(ranges) || !ranges.length) return s;
  for (const [a0, b0] of [...ranges].sort((x, y) => y[0] - x[0])) {
    const a = Math.max(0, Math.min(s.length, a0)); const b = Math.max(a, Math.min(s.length, b0));
    if (b > a) s = s.slice(0, a) + s.slice(a, b).replace(/[^\n]/g, ' ') + s.slice(b);
  }
  return s;
}

/** The words of a text, each with where it starts and ends. `markup: 'hidden'` is for document text only. */
export function wordsOfText(raw, { markup = 'counts', captions = false, mask = null } = {}) {
  let s = String(raw ?? '');
  if (mask && mask.length) s = maskRanges(s, mask);
  s = markup === 'hidden' ? hideMarkup(s, captions) : s;
  const out = [];
  for (const m of s.matchAll(/(?:(?<![\p{L}\p{N}])[-\u2212](?=[$€£]?\p{N}))?(?:[$€£](?=\p{N}))?[\p{L}\p{N}]+(?:-[ \t]*\r?\n[ \t]*(?=\p{Ll})[\p{L}\p{N}]+)*(?:(?<=\p{N})%)?/gu)) {
    out.push({ w: m[0].replace(/-[ \t]*\r?\n[ \t]*/g, '').replace('\u2212', '-').toLowerCase(), start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** Does the stored sentence hold the same words, in the same order, as the document's raw span? The writer's check. */
export function sameWords(sentence, span, { mask = null } = {}) {
  const x = wordsOfText(sentence).map((t) => t.w);
  for (const captions of [false, true]) {
    const y = wordsOfText(span, { markup: 'hidden', captions, mask }).map((t) => t.w);
    if (x.length && x.length === y.length && x.every((w, i) => w === y[i])) return true;
  }
  return false;
}

/** Read a document once: its passages joined by line breaks, so a sentence may run on into the next passage. */
export function readPassages(passages, { skips = [] } = {}) {
  const starts = []; let raw = '';
  for (const p of passages) { starts.push(raw.length); raw += `${p.text}\n`; }
  const index = (text, captions) => {
    const words = wordsOfText(text, { markup: 'hidden', captions }); const at = new Map(); let joined = ' ';
    words.forEach((t, i) => { at.set(joined.length, i); joined += `${t.w} `; });
    return { words, at, joined };
  };
  const masked = (Array.isArray(skips) ? skips : []).map((ranges) => {
    const text = maskRanges(raw, ranges);
    return { ranges, plain: index(text, false), captions: index(text, true) };
  });
  return { passages, starts, raw, plain: index(raw, false), captions: index(raw, true), skipped: masked };
}

/**
 * Where `sentence` sits: { passage, index, lastIndex, span, times } or null. `span` is the document's own raw text for the
 * whole sentence, line breaks kept. `times` says how often those words occur; the first place is used.
 */
export function placeSentence(doc, sentence) {
  const words = wordsOfText(sentence).map((t) => t.w); if (!words.length) return null;
  const find = (index) => {
    const { words: W, at, joined } = index; const need = ` ${words.join(' ')} `;
    const first = joined.indexOf(need); if (first < 0) return null;
    let times = 0; for (let p = first; p >= 0; p = joined.indexOf(need, p + 1)) times += 1;
    const a = at.get(first + 1); const from = W[a].start; const to = W[a + words.length - 1].end;
    const blockAt = (x) => { let k = 0; while (k + 1 < doc.starts.length && doc.starts[k + 1] <= x) k += 1; return k; };
    const idx = blockAt(from);
    return { passage: doc.passages[idx].iri, index: idx, lastIndex: blockAt(to - 1), span: doc.raw.slice(from, to), times, from, to };
  };
  for (const captions of [false, true]) {
    const hit = find(captions ? doc.captions : doc.plain);
    if (hit) return hit;
  }
  for (const masked of doc.skipped || []) {
    const lo = Math.min(...masked.ranges.map(([a]) => a)); const hi = Math.max(...masked.ranges.map(([, b]) => b));
    for (const captions of [false, true]) {
      const hit = find(captions ? masked.captions : masked.plain);
      if (!hit) continue;
      // A sentence may step over ONE listed break, and only if it has words on both sides of it:
      // the span starts before the first skipped line and ends after the last. Anything else fails.
      if (hit.from < lo && hit.to > hi) return { ...hit, usedSkip: true, maskRanges: masked.ranges };
    }
  }
  return null;
}
