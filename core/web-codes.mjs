/**
 * #2604 — web codes ("&#x27;", "&ndash;") that a page saved before the page-saver decoded them (#2302) left in its stored
 * sentences. Storage keeps them, since a stored sentence must match its saved page byte for byte; what SHOWS a sentence,
 * MATCHES its words or EMBEDS it decodes them here. One pass, so a page ABOUT a code ("&amp;amp;") still reads "&amp;".
 * A named code not in this list, a number that is not a character, and a bare "&" are left as written.
 */
const NAMED_CODES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™', middot: '·', bull: '•', deg: '°', times: '×' };
// A character nobody can see stays written as its code: a control (tab and newline too, since a sentence is one line, and
// C1 such as &#146;), a zero-width character, or a direction mark. Decoded, a saved page could put a terminal escape or a
// text-direction flip into an agent's answer, where the written code is harmless visible text.
const UNSEEN = (cp) => cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) || cp === 0xad || cp === 0x061c || cp === 0x180e
  || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0x2028 && cp <= 0x202e) || (cp >= 0x2060 && cp <= 0x206f) || cp === 0xfeff
  || (cp >= 0xfff9 && cp <= 0xfffb) || (cp >= 0xe0000 && cp <= 0xe007f);
export function decodeWebCodes(text) {
  return String(text ?? '').replace(/&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z]{2,8}));/g, (whole, hex, dec, name) => {
    if (name) return Object.hasOwn(NAMED_CODES, name) ? NAMED_CODES[name] : whole;
    const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) && !UNSEEN(cp) ? String.fromCodePoint(cp) : whole;
  });
}
