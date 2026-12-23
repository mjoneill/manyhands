/**
 * #2604 — web codes ("&#x27;", "&ndash;") that a page saved before the page-saver decoded them (#2302) left in its stored
 * sentences. Storage keeps them, since a stored sentence must match its saved page byte for byte; what SHOWS a sentence,
 * MATCHES its words or EMBEDS it decodes them here. One pass, so a page ABOUT a code ("&amp;amp;") still reads "&amp;".
 * A named code not in this list, a number that is not a character, and a bare "&" are left as written.
 */
const NAMED_CODES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™', middot: '·', bull: '•', deg: '°', times: '×' };
export function decodeWebCodes(text) {
  return String(text ?? '').replace(/&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z]{2,8}));/g, (whole, hex, dec, name) => {
    if (name) return Object.hasOwn(NAMED_CODES, name) ? NAMED_CODES[name] : whole;
    const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : whole;
  });
}
