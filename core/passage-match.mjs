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

/** The words of a text, each with where it starts and ends. `markup: 'hidden'` is for document text only. */
export function wordsOfText(raw, { markup = 'counts', captions = false } = {}) {
  const s = markup === 'hidden' ? hideMarkup(String(raw ?? ''), captions) : String(raw ?? '');
  const out = [];
  for (const m of s.matchAll(/(?:(?<![\p{L}\p{N}])[-\u2212](?=[$€£]?\p{N}))?(?:[$€£](?=\p{N}))?[\p{L}\p{N}]+(?:-[ \t]*\r?\n[ \t]*(?=\p{Ll})[\p{L}\p{N}]+)*(?:(?<=\p{N})%)?/gu)) {
    out.push({ w: m[0].replace(/-[ \t]*\r?\n[ \t]*/g, '').replace('\u2212', '-').toLowerCase(), start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** Does the stored sentence hold the same words, in the same order, as the document's raw span? The writer's check. */
export function sameWords(sentence, span) {
  const x = wordsOfText(sentence).map((t) => t.w);
  for (const captions of [false, true]) {
    const y = wordsOfText(span, { markup: 'hidden', captions }).map((t) => t.w);
    if (x.length && x.length === y.length && x.every((w, i) => w === y[i])) return true;
  }
  return false;
}

/** Read a document once: its passages joined by line breaks, so a sentence may run on into the next passage. */
export function readPassages(passages) {
  const starts = []; let raw = '';
  for (const p of passages) { starts.push(raw.length); raw += `${p.text}\n`; }
  const index = (captions) => {
    const words = wordsOfText(raw, { markup: 'hidden', captions }); const at = new Map(); let joined = ' ';
    words.forEach((t, i) => { at.set(joined.length, i); joined += `${t.w} `; });
    return { words, at, joined };
  };
  return { passages, starts, raw, plain: index(false), captions: index(true) };
}

/**
 * Where `sentence` sits: { passage, index, lastIndex, span, times } or null. `span` is the document's own raw text for the
 * whole sentence, line breaks kept. `times` says how often those words occur; the first place is used.
 */
export function placeSentence(doc, sentence) {
  const words = wordsOfText(sentence).map((t) => t.w); if (!words.length) return null;
  for (const captions of [false, true]) {
    const { words: W, at, joined } = captions ? doc.captions : doc.plain; const need = ` ${words.join(' ')} `;
    const first = joined.indexOf(need); if (first < 0) continue;
    let times = 0; for (let p = first; p >= 0; p = joined.indexOf(need, p + 1)) times += 1;
    const a = at.get(first + 1); const from = W[a].start; const to = W[a + words.length - 1].end;
    const blockAt = (x) => { let k = 0; while (k + 1 < doc.starts.length && doc.starts[k + 1] <= x) k += 1; return k; };
    const index = blockAt(from);
    return { passage: doc.passages[index].iri, index, lastIndex: blockAt(to - 1), span: doc.raw.slice(from, to), times };
  }
  return null;
}
