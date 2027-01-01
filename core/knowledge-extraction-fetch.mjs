/**
 * #1810 PR B — the fetcher (R9e, destinations). The service runs on the LAN, so a shared link is a request it makes
 * on the owner's behalf from INSIDE the network. Nothing here connects to a destination it has not checked.
 *
 * Before EVERY connection, the first one included: the scheme must be https (http only behind an explicit knob the
 * tests use for a loopback server); the host is resolved, and loopback, private, link-local, carrier-grade-NAT and
 * unspecified addresses are refused, for a literal IP and for every address a name resolves to alike (one private
 * answer among several is enough). Redirects are followed BY HAND (redirect: 'manual'), each hop checked the same
 * way, at most MAX_HOPS. The body is bounded in bytes and must be a text type; HTML is reduced to lines.
 *
 * THE CONNECTION IS PINNED to the address that was checked (51204/51205): the request is made with http(s).request
 * and a `lookup` that returns that address, so there is no second resolution and a resolver that answers differently
 * moments later cannot swap the destination. A `request` seam is injected in tests; the default is the pinned one.
 */
import { unreadOrNothing } from './knowledge-unread-images.mjs';
import { fork } from 'node:child_process';
import dns from 'node:dns/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { fileURLToPath } from 'node:url';

export const MAX_HOPS = 5;
/**
 * #2644 — the TEXT limit: the most text a fetched page hands on, which is what bounds paid calls. Before #2644 the page
 * cap bounded the text by accident (text is never longer than its page); now the two are separate numbers.
 */
export const DEFAULT_MAX_BYTES = 3_000_000;
/** #2644 — the PAGE limit: the raw download. A 3.6 MB report was refused at 3 MB, most of it script and layout. */
export const DEFAULT_PAGE_MAX_BYTES = 10_000_000;
/** How a limit or a size is said to a person: megabytes for anything a page could be, bytes for the tiny caps tests use. */
export const sizeWords = (n) => (n >= 1e6 ? `${Number((n / 1e6).toFixed(1))} MB` : `${n.toLocaleString('en-US')} bytes`);
const TEXT_TYPES = /^(text\/|application\/(xhtml\+xml|xml|json|ld\+json|rss\+xml|atom\+xml))/i;
/** #2256: a PDF is read when a converter is configured, under its own cap: the two PDFs in the log were refused, one at 7.8 MB. */
const PDF_TYPE = /^application\/(x-)?pdf\b/i;
export const DEFAULT_PDF_MAX_BYTES = 25_000_000;
/**
 * #2645 — how long `/extract` lets page cleanup run before stopping it. A page with thousands of unclosed opening tags
 * makes htmlToText/mainContentHtml run for minutes; a synchronous regex loop cannot be interrupted by a timer in the
 * same process, so cleanup runs in a forked process and this parent kills it at the limit.
 */
export const CLEAN_TIMEOUT_MS = 10_000;

export class RefusedDestination extends Error {
  constructor(url, why) { super(`refused destination ${url}: ${why}`); this.name = 'RefusedDestination'; this.url = url; this.why = why; }
}

// ── what is not public, as RANGES, never as text patterns (51203: the URL parser rewrites `[::ffff:127.0.0.1]` into hex,
// `[::ffff:7f00:1]`, and a dotted-form pattern let a bracketed link reach the LAN) ─────────────────────────────────────────
const V4_NOT_PUBLIC = [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]];
const V6_NOT_PUBLIC = [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]];   // unspecified, loopback, unique-local, link-local, multicast
const BLOCK = new net.BlockList();
for (const [n, p] of V4_NOT_PUBLIC) BLOCK.addSubnet(n, p, 'ipv4');
for (const [n, p] of V6_NOT_PUBLIC) BLOCK.addSubnet(n, p, 'ipv6');

/** The 16 bytes of an IPv6 literal (any textual form, a trailing dotted v4 included), or null if it is not one. */
export function v6Bytes(text) {
  let t = String(text).trim().replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!net.isIPv6(t)) return null;
  const halves = t.split('::');
  if (halves.length > 2) return null;
  const groups = (part) => (part === '' ? [] : part.split(':'));
  let left = groups(halves[0]), right = halves.length === 2 ? groups(halves[1]) : [];
  const tail = right.length ? right : left;
  if (tail.length && tail[tail.length - 1].includes('.')) {   // a trailing dotted v4 is two groups
    const d = tail.pop().split('.').map(Number);
    if (d.length !== 4 || d.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return null;
    tail.push(((d[0] << 8) | d[1]).toString(16), ((d[2] << 8) | d[3]).toString(16));
  }
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const all = [...left, ...new Array(Math.max(0, missing)).fill('0'), ...right];
  if (all.length !== 8) return null;
  const out = [];
  for (const g of all) { const n = parseInt(g, 16); if (!Number.isInteger(n) || n < 0 || n > 0xffff) return null; out.push(n >> 8, n & 0xff); }
  return out;
}
const dotted = (b) => b.join('.');

/** Not public: a non-address, or any address in the ranges above, or an IPv6 that EMBEDS a non-public IPv4 (mapped ::ffff:0:0/96,
 *  compatible ::/96, NAT64 64:ff9b::/96 and local-use 64:ff9b:1::/48, 6to4 2002::/16, Teredo 2001::/32 whose tail is complemented).
 *  A public v4 embedded any of those ways stays public: the EMBEDDED address is what is judged, never the prefix. */
export function isPrivateAddress(ip) {
  if (typeof ip !== 'string' || !ip.trim()) return true;
  const a = ip.trim().replace(/^\[|\]$/g, '');
  if (net.isIPv4(a)) return BLOCK.check(a, 'ipv4');
  const b = v6Bytes(a);
  if (!b) return true;   // not an address at all
  if (BLOCK.check(a.split('%')[0], 'ipv6')) return true;
  const zero = (from, to) => b.slice(from, to).every((x) => x === 0);
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return isPrivateAddress(dotted(b.slice(12)));      // ::ffff:a.b.c.d
  if (zero(0, 12)) return isPrivateAddress(dotted(b.slice(12)));                                           // ::a.b.c.d (compatible)
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return isPrivateAddress(dotted(b.slice(12)));   // 64:ff9b::/96 NAT64
  if (b[0] === 0x20 && b[1] === 0x02) return isPrivateAddress(dotted(b.slice(2, 6)));                       // 2002::/16 6to4
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b[4] === 0x00 && b[5] === 0x01) return isPrivateAddress(dotted(b.slice(12)));   // 64:ff9b:1::/48 local-use NAT64 (RFC 8215)
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return isPrivateAddress(dotted(b.slice(12).map((x) => x ^ 0xff)));   // 2001::/32 Teredo: the client v4 is the COMPLEMENTED tail (RFC 4380 §4)
  return false;
}

/** A readable text from a page: scripts and styles gone, block tags to lines, tags stripped, a few entities decoded. */
// #2303 — CHARACTER REFERENCES, decoded in ONE pass. The old six sequential replaces left `&#x27;` (263 times in the
// stored texts), `&#34;`, `&middot;`, `&rsquo;`… raw in the extractor's input, and decoded `&amp;lt;` TWICE, to "<". Decoded:
// every numeric reference (HTML spec: 0, a surrogate or past U+10FFFF → U+FFFD; 128–159 read as Windows-1252, as browsers do;
// the ";" is required) and the HTML 4.01 named set plus &apos;. Any other name stays as written. The code points below
// were taken from an independent HTML decoder (HTML5 values, so &lang; is U+27E8), not typed.
const NAMED_REFS = new Map((
  'nbsp:a0 iexcl:a1 cent:a2 pound:a3 curren:a4 yen:a5 brvbar:a6 sect:a7 uml:a8 copy:a9 ordf:aa laquo:ab not:ac ' +
  'shy:ad reg:ae macr:af deg:b0 plusmn:b1 sup2:b2 sup3:b3 acute:b4 micro:b5 para:b6 middot:b7 cedil:b8 sup1:b9 ' +
  'ordm:ba raquo:bb frac14:bc frac12:bd frac34:be iquest:bf Agrave:c0 Aacute:c1 Acirc:c2 Atilde:c3 Auml:c4 ' +
  'Aring:c5 AElig:c6 Ccedil:c7 Egrave:c8 Eacute:c9 Ecirc:ca Euml:cb Igrave:cc Iacute:cd Icirc:ce Iuml:cf ETH:d0 ' +
  'Ntilde:d1 Ograve:d2 Oacute:d3 Ocirc:d4 Otilde:d5 Ouml:d6 times:d7 Oslash:d8 Ugrave:d9 Uacute:da Ucirc:db ' +
  'Uuml:dc Yacute:dd THORN:de szlig:df agrave:e0 aacute:e1 acirc:e2 atilde:e3 auml:e4 aring:e5 aelig:e6 ccedil:e7 ' +
  'egrave:e8 eacute:e9 ecirc:ea euml:eb igrave:ec iacute:ed icirc:ee iuml:ef eth:f0 ntilde:f1 ograve:f2 oacute:f3 ' +
  'ocirc:f4 otilde:f5 ouml:f6 divide:f7 oslash:f8 ugrave:f9 uacute:fa ucirc:fb uuml:fc yacute:fd thorn:fe yuml:ff ' +
  'fnof:192 Alpha:391 Beta:392 Gamma:393 Delta:394 Epsilon:395 Zeta:396 Eta:397 Theta:398 Iota:399 Kappa:39a ' +
  'Lambda:39b Mu:39c Nu:39d Xi:39e Omicron:39f Pi:3a0 Rho:3a1 Sigma:3a3 Tau:3a4 Upsilon:3a5 Phi:3a6 Chi:3a7 ' +
  'Psi:3a8 Omega:3a9 alpha:3b1 beta:3b2 gamma:3b3 delta:3b4 epsilon:3b5 zeta:3b6 eta:3b7 theta:3b8 iota:3b9 ' +
  'kappa:3ba lambda:3bb mu:3bc nu:3bd xi:3be omicron:3bf pi:3c0 rho:3c1 sigmaf:3c2 sigma:3c3 tau:3c4 upsilon:3c5 ' +
  'phi:3c6 chi:3c7 psi:3c8 omega:3c9 thetasym:3d1 upsih:3d2 piv:3d6 bull:2022 hellip:2026 prime:2032 Prime:2033 ' +
  'oline:203e frasl:2044 weierp:2118 image:2111 real:211c trade:2122 alefsym:2135 larr:2190 uarr:2191 rarr:2192 ' +
  'darr:2193 harr:2194 crarr:21b5 lArr:21d0 uArr:21d1 rArr:21d2 dArr:21d3 hArr:21d4 forall:2200 part:2202 ' +
  'exist:2203 empty:2205 nabla:2207 isin:2208 notin:2209 ni:220b prod:220f sum:2211 minus:2212 lowast:2217 ' +
  'radic:221a prop:221d infin:221e ang:2220 and:2227 or:2228 cap:2229 cup:222a int:222b there4:2234 sim:223c ' +
  'cong:2245 asymp:2248 ne:2260 equiv:2261 le:2264 ge:2265 sub:2282 sup:2283 nsub:2284 sube:2286 supe:2287 ' +
  'oplus:2295 otimes:2297 perp:22a5 sdot:22c5 lceil:2308 rceil:2309 lfloor:230a rfloor:230b lang:27e8 rang:27e9 ' +
  'loz:25ca spades:2660 clubs:2663 hearts:2665 diams:2666 quot:22 amp:26 lt:3c gt:3e apos:27 OElig:152 oelig:153 ' +
  'Scaron:160 scaron:161 Yuml:178 circ:2c6 tilde:2dc ensp:2002 emsp:2003 thinsp:2009 zwnj:200c zwj:200d lrm:200e ' +
  'rlm:200f ndash:2013 mdash:2014 lsquo:2018 rsquo:2019 sbquo:201a ldquo:201c rdquo:201d bdquo:201e dagger:2020 ' +
  'Dagger:2021 permil:2030 lsaquo:2039 rsaquo:203a euro:20ac'
).split(' ').map((p) => { const i = p.indexOf(':'); return [p.slice(0, i), parseInt(p.slice(i + 1), 16)]; }));
const WIN1252 = { 128: 0x20ac, 130: 0x201a, 131: 0x192, 132: 0x201e, 133: 0x2026, 134: 0x2020, 135: 0x2021, 136: 0x2c6, 137: 0x2030, 138: 0x160, 139: 0x2039, 140: 0x152, 142: 0x17d, 145: 0x2018, 146: 0x2019, 147: 0x201c, 148: 0x201d, 149: 0x2022, 150: 0x2013, 151: 0x2014, 152: 0x2dc, 153: 0x2122, 154: 0x161, 155: 0x203a, 156: 0x153, 158: 0x17e, 159: 0x178 };
function numericRef(digits, hex) {
  let cp = parseInt(digits, hex ? 16 : 10);
  if (!Number.isFinite(cp) || cp === 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return '\uFFFD';
  if (WIN1252[cp]) cp = WIN1252[cp];
  return String.fromCodePoint(cp);
}
export function decodeCharRefs(s) {
  return String(s).replace(/&(?:#([xX])([0-9a-fA-F]{1,8})|#([0-9]{1,10})|([A-Za-z][A-Za-z0-9]{1,31}));/g, (m, x, hexDigits, dec, name) => {
    if (hexDigits !== undefined) return numericRef(hexDigits, true);
    if (dec !== undefined) return numericRef(dec, false);
    const cp = NAMED_REFS.get(name);
    return cp === undefined ? m : String.fromCodePoint(cp);
  });
}

export function htmlToText(html) {
  const stripped = String(html)
    .replace(/<script[\s\S]*?<\/script\b[^<>]*>/gi, ' ').replace(/<style[\s\S]*?<\/style\b[^<>]*>/gi, ' ')
    .replace(/<\/(p|div|section|article|h[1-6]|li|blockquote|pre|tr|title|head|body|html)\s*>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeCharRefs(stripped)   // #2303 — AFTER the tags are gone, so a decoded "&lt;b&gt;" is text, never a tag
    .split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

// #2290 — A PAGE IS READ AS ITS ARTICLE. The rule, read from the real pages it was built for (landmark tags only):
//   1. exactly one <main> → keep it;  2. else exactly one <article> → keep it;  3. else the page without <header>/<footer>;
//   4. inside what is kept, drop <nav> and role="navigation";  5. KEEP <aside> (a blog's note and key-point callouts are
//   asides inside its article);  6. keep the <title>.  No word is a trigger. String-level, no parser: an element is found
//   by counting opens and closes of ITS OWN name only, so other unclosed tags (<p>, <li>) cannot confuse it, and an
//   element that never closes loses only its opening tag, never the rest of the page.
const openTag = (name) => new RegExp(`<${name}(?=[\\s>/])[^>]*>`, 'gi');
function elementSpan(html, start, name) {
  const re = new RegExp(`<(\\/?)${name}(?=[\\s>/])[^>]*>`, 'gi');
  re.lastIndex = start;
  let depth = 0; let innerStart = -1; let m;
  while ((m = re.exec(html))) {
    if (!m[1]) { if (depth === 0) innerStart = re.lastIndex; depth++; }
    else if (--depth === 0) return { start, end: re.lastIndex, innerStart, innerEnd: m.index };
  }
  return null;   // never closed
}
/** Remove every element whose opening tag matches `open` (a global regex capturing the tag name in group 1, or a fixed name). */
function removeElements(html, open, fixedName = null) {
  let out = html; let from = 0;
  for (;;) {
    open.lastIndex = from;
    const m = open.exec(out);
    if (!m) return out;
    const name = (fixedName ?? m[1]).toLowerCase();
    const span = elementSpan(out, m.index, name);
    const end = span ? span.end : m.index + m[0].length;   // unclosed: the opening tag only
    out = out.slice(0, m.index) + ' ' + out.slice(end);
    from = m.index;
  }
}
/** The inner HTML of the ONE element with this name, or null when there are none, several, or it never closes. */
function onlyInner(html, name) {
  const opens = [...html.matchAll(openTag(name))];
  if (opens.length !== 1) return null;
  const span = elementSpan(html, opens[0].index, name);
  return span ? html.slice(span.innerStart, span.innerEnd) : null;
}
// The intake's hollow floor (#2256 B2): a text under it is "often page chrome". A kept part this short means the rule
// picked the wrong element (an app shell's <main> holding only "Log in Sign up", with the post OUTSIDE it, measured on
// the live rescore), so the next candidate is tried; when none reaches it, the page is returned unstripped.
export const ARTICLE_MIN_CHARS = 700;
// #2302 — a <section> that is mostly link text AND TRAILS what is kept (no visible text after it) is a list of OTHER
// pages: "Related articles" cards at the end of a news post's <article>, 0.90 link text, where every body section on the
// stored pages is 0.03–0.08. Only a TRAILING one goes: a byline or a release header is just as link-dense (author,
// "View on GitHub", contributor lists, npm and CI links) but sits BEFORE its body, and its date, author and version are
// claims (a releases page lost each release's version line, a cookbook page its date, author and archived warning,
// when every link-dense section was dropped: the first review of this card, on 43 bench links). Under 3 links is a
// "read the paper" line, kept. <aside> is not judged: #2290 keeps asides (callouts; a table-of-contents rail is 0.70).
// Characters are counted without whitespace, so layout does not move the ratio.
export const LINK_LIST_SHARE = 0.5;
export const LINK_LIST_MIN_LINKS = 3;
const visible = (h) => htmlToText(h).replace(/\s+/g, '').length;
function isLinkList(sectionHtml) {
  const links = [...sectionHtml.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a\s*>/gi)];
  if (links.length < LINK_LIST_MIN_LINKS) return false;
  const all = visible(sectionHtml);
  return all > 0 && links.reduce((n, m) => n + visible(m[1]), 0) / all >= LINK_LIST_SHARE;
}
/** Drop trailing link-list sections, one at a time from the end: a related list followed only by a share/tags list goes
 *  too, because once the last one is gone the one before it trails. */
function dropLinkLists(html) {
  let out = html;
  for (;;) {
    const open = openTag('section');
    let drop = null; let m;
    while ((m = open.exec(out))) {
      const span = elementSpan(out, m.index, 'section');
      if (span && isLinkList(out.slice(span.start, span.end)) && visible(out.slice(span.end)) === 0) { drop = span; break; }   // the outermost trailing one
    }
    if (!drop) return out;
    out = out.slice(0, drop.start) + ' ' + out.slice(drop.end);
  }
}
export function mainContentHtml(html) {
  const s = String(html).replace(/<script[\s\S]*?<\/script\b[^<>]*>/gi, ' ').replace(/<style[\s\S]*?<\/style\b[^<>]*>/gi, ' ').replace(/<!--[\s\S]*?-->/g, ' ');
  const title = (s.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1];
  const tidy = (k) => dropLinkLists(removeElements(removeElements(k, openTag('nav'), 'nav'), /<([a-zA-Z][\w-]*)\b[^>]*\brole\s*=\s*["']?navigation\b[^>]*>/gi));
  const body = onlyInner(s, 'body') ?? s;
  const main = onlyInner(s, 'main');
  // #2302 — when the one <main> holds exactly one <article>, main is kept only UP TO THE END of that article: what FOLLOWS
  // it in main (a pricing call to action, a newsletter form) is page furniture. What PRECEDES it stays, because a byline
  // can sit there (a cookbook page's date, author and archived warning are in main, ahead of its article). An <article>
  // outside main is not preferred, and the floor still decides.
  const mainToArticleEnd = (() => {
    if (main == null) return null;
    const opens = [...main.matchAll(openTag('article'))];
    if (opens.length !== 1) return null;
    const span = elementSpan(main, opens[0].index, 'article');
    return span ? main.slice(0, span.end) : null;
  })();
  const candidates = [mainToArticleEnd, main, onlyInner(s, 'article'), removeElements(removeElements(body, openTag('header'), 'header'), openTag('footer'), 'footer')];
  for (const c of candidates) {
    if (c == null) continue;
    const kept = tidy(c);
    if (htmlToText(kept).length >= ARTICLE_MIN_CHARS) return (title && !/<title[\s>]/i.test(kept) ? `<title>${title}</title>` : '') + kept;
  }
  return s;   // nothing reaches the floor: the whole page, unstripped; the intake's own hollow check decides
}
/** What the extractor and the scorer read from an HTML page: its article, as text (#2290). */
export const articleText = (html) => htmlToText(mainContentHtml(html));

const CLEAN_WORKER = fileURLToPath(new URL('./knowledge-extraction-clean-worker.mjs', import.meta.url));
const timeoutWords = (ms) => (ms % 1000 === 0 ? `${ms / 1000} second${ms === 1000 ? '' : 's'}` : `${ms} ms`);
/**
 * #2645 review — the child only cleans a stranger's page: it gets an EMPTY environment (the extractor's environment
 * carries the model key), no inherited node flags, and a quiet IPC channel. The parent talks to it only by messages.
 */
export const CLEAN_CHILD_FORK_OPTIONS = Object.freeze({
  stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  serialization: 'advanced',
  env: {},
  execArgv: [],
});

/**
 * #2645 — run page cleanup in its own process and return { text, images }. On timeout the child is killed, so the
 * synchronous cleaning cannot keep `/extract` (or the next share) waiting. Its message is what the sharer is told.
 */
export function cleanHtmlInOwnProcess(html, timeoutMs = CLEAN_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = fork(CLEAN_WORKER, [], CLEAN_CHILD_FORK_OPTIONS);
    } catch (e) { reject(e); return; }
    let settled = false;
    let timedOut = false;
    let timer = null;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err); else resolve(value);
    };
    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish(new Error(`cleaning this page took longer than ${timeoutWords(timeoutMs)}; I stopped and read nothing from it`));
    }, timeoutMs);
    child.once('message', (m) => {
      if (timedOut) return;
      if (m?.ok) finish(null, { text: String(m.text ?? ''), images: m.images });
      else finish(new Error(String(m?.error ?? 'page cleanup failed')));
    });
    child.once('error', (e) => finish(e));
    child.once('exit', (code, signal) => {
      if (timedOut) return;
      finish(new Error(`page cleanup stopped before answering (exit ${code ?? signal ?? 'unknown'})`));
    });
    try { child.send({ html }); }
    catch (e) { try { child.kill('SIGKILL'); } catch { /* already gone */ } finish(e); }
  });
}

const defaultResolve = (host) => dns.lookup(host, { all: true, verbatim: true });

/**
 * The default request: http(s).request to `url`, CONNECTED TO `address` through a `lookup` that returns it and nothing
 * else, with TLS still verifying the url's hostname (servername is the hostname, not the address). Bytes are bounded
 * while streaming. Returns { status, headers: { get }, text }.
 */
export function pinnedRequest({ url, address, family, headers = {}, timeoutMs = 30_000, maxBytes = DEFAULT_PAGE_MAX_BYTES }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, {
      method: 'GET', headers,
      // the address that was CHECKED; no resolver is consulted here. Node ≥20 asks with {all:true} (autoSelectFamily) and
      // expects an ARRAY; a string there is 'Invalid IP address: undefined' (51221, run on node 22 and 24)
      lookup: (_host, opts, cb) => (opts && opts.all ? cb(null, [{ address, family }]) : cb(null, address, family)),
      servername: u.hostname, timeout: timeoutMs,
    }, (res) => {
      // #2256: the cap may depend on the kind of body (a PDF gets its own); `maxBytes` is a number or a function of the content type
      const type = String(res.headers['content-type'] ?? '');
      const cap = typeof maxBytes === 'function' ? maxBytes(type) : maxBytes;
      const what = PDF_TYPE.test(type) ? 'PDF' : 'page';
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > cap) { res.destroy(); return reject(new Error(`fetch: this ${what} is ${sizeWords(declared)}, bigger than the ${sizeWords(cap)} I can read`)); }
      const chunks = []; let size = 0;
      res.on('data', (c) => { size += c.length; if (size > cap) { res.destroy(); reject(new Error(`fetch: this ${what} is bigger than the ${sizeWords(cap)} I can read`)); return; } chunks.push(c); });
      // the raw bytes travel too: a PDF decoded as UTF-8 on the way is a different, broken file (#2256)
      res.on('end', () => { const bytes = Buffer.concat(chunks); resolve({ status: res.statusCode, headers: { get: (k) => res.headers[String(k).toLowerCase()] ?? null }, text: bytes.toString('utf8'), bytes }); });
      res.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(new Error('fetch: timeout')); });
    req.on('error', reject);
    req.end();
  });
}

export function createFetcher({ allowHttp = false, allowPrivate = false, maxBytes = DEFAULT_PAGE_MAX_BYTES, textMaxBytes = DEFAULT_MAX_BYTES, maxHops = MAX_HOPS, resolve = defaultResolve, request = pinnedRequest, timeoutMs = 30_000, userAgent = 'manyhands-extractor/1810', convertPdf = null, pdfMaxBytes = DEFAULT_PDF_MAX_BYTES, cleanTimeoutMs = CLEAN_TIMEOUT_MS, cleanHtml = cleanHtmlInOwnProcess } = {}) {
  // #2256: with a converter, a PDF is read under its own cap; without one, it is refused as before
  const capFor = (type) => (convertPdf && PDF_TYPE.test(type) ? pdfMaxBytes : maxBytes);
  const accept = `text/html, text/plain;q=0.9, ${convertPdf ? 'application/pdf;q=0.8, ' : ''}*/*;q=0.1`;
  /** The check: scheme, then the literal or every resolved address. Returns the url AND the address to connect to. Never connects. */
  async function check(urlText) {
    let u;
    try { u = new URL(urlText); } catch { throw new RefusedDestination(urlText, 'not a url'); }
    if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) throw new RefusedDestination(urlText, `scheme ${u.protocol} (https only)`);
    if (u.username || u.password) throw new RefusedDestination(urlText, 'credentials in the url');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!allowPrivate && (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local'))) throw new RefusedDestination(urlText, `host ${host} is local`);
    if (net.isIP(host)) {
      if (!allowPrivate && isPrivateAddress(host)) throw new RefusedDestination(urlText, `address ${host} is not public`);
      return { u, address: host, family: net.isIPv6(host) ? 6 : 4 };
    }
    let answers;
    try { answers = await resolve(host); } catch (e) { throw new Error(`fetch: could not resolve ${host} (${e?.code ?? e?.message ?? e})`); }
    const addrs = (answers || []).map((x) => (typeof x === 'string' ? { address: x, family: x.includes(':') ? 6 : 4 } : x)).filter((x) => x && x.address);
    if (!addrs.length) throw new Error(`fetch: could not resolve ${host} (no addresses)`);
    if (!allowPrivate) { const bad = addrs.find((x) => isPrivateAddress(x.address)); if (bad) throw new RefusedDestination(urlText, `${host} resolves to ${bad.address}, which is not public`); }
    return { u, address: addrs[0].address, family: addrs[0].family ?? (addrs[0].address.includes(':') ? 6 : 4) };   // CONNECT TO THIS ONE
  }

  /** Fetch a shared link safely. Returns { text, encodingFormat, finalUrl }. */
  return async function fetchSource(urlText) {
    let current = String(urlText);
    for (let hop = 0; hop <= maxHops; hop++) {
      const { u, address, family } = await check(current);   // before EVERY connection, the first included
      const res = await request({ url: u.href, address, family, headers: { accept, 'user-agent': userAgent }, timeoutMs, maxBytes: capFor });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location');
        if (!loc) throw new Error(`fetch: ${res.status} without a Location`);
        if (hop === maxHops) throw new Error(`fetch: more than ${maxHops} redirects (hops)`);
        current = new URL(loc, u.href).href;   // a relative Location resolves against the hop; it is CHECKED on the next pass
        continue;
      }
      if (res.status < 200 || res.status >= 300) throw new Error(`fetch: ${res.status}`);
      const type = (res.headers.get('content-type') || '').trim();
      if (convertPdf && PDF_TYPE.test(type)) {
        const bytes = Buffer.isBuffer(res.bytes) ? res.bytes : Buffer.from(String(res.text ?? ''), 'latin1');
        if (bytes.length > pdfMaxBytes) throw new Error(`fetch: this PDF is bigger than the ${sizeWords(pdfMaxBytes)} I can read`);
        // a login page or an error page served as application/pdf is not a PDF: refuse it before converting anything
        if (!bytes.subarray(0, 1024).toString('latin1').includes('%PDF-')) throw new Error('fetch: served as application/pdf but is not a PDF (no %PDF- header)');
        // #2486: a converter may also count the images it could not read; one that returns only text is read as before
        const got = await convertPdf(bytes);
        const unreadImages = typeof got === 'string' ? undefined : unreadOrNothing(got?.unreadImages);
        return { text: typeof got === 'string' ? got : String(got?.text ?? ''), encodingFormat: 'application/pdf', finalUrl: u.href, ...(unreadImages ? { unreadImages } : {}) };
      }
      if (type && !TEXT_TYPES.test(type)) throw new Error(`fetch: unsupported content type ${type.split(';')[0]} (text only)`);
      const body = String(res.text ?? '');
      if (Buffer.byteLength(body, 'utf8') > maxBytes) throw new Error(`fetch: this page is bigger than the ${sizeWords(maxBytes)} I can read`);
      const html = /html/i.test(type) || /^\s*<(!doctype|html)/i.test(body);
      // #2645 — clean the HTML in its own process: a broken page can make the cleanup regex run for minutes, and a
      // timer in this process could not stop it. The orphaned child is killed at the limit and the fetch fails with
      // the reason the sharer reads, leaving the next share free to run.
      let text = body;
      let unreadImages;
      if (html) {
        const cleaned = await cleanHtml(body, cleanTimeoutMs);
        text = String(cleaned?.text ?? '');
        // #2266: an HTML page also returns its raw body: a reader that needs what the text drops (a course's index lives
        // in an attribute) takes it from here; everything else reads `text`, which is unchanged
        // #2486: the article's images are part of the work, and the text cannot carry them: counted, so the run can say so
        unreadImages = unreadOrNothing({ count: cleaned?.images });
      }
      // #2644 — the text handed on keeps its own limit, whatever the page limit is
      const textBytes = Buffer.byteLength(text, 'utf8');
      if (Number.isFinite(textMaxBytes) && textBytes > textMaxBytes) {
        throw new Error(`fetch: this page's text is ${sizeWords(textBytes)}, more than the ${sizeWords(textMaxBytes)} I can read; nothing was sent anywhere`);
      }
      return { text, encodingFormat: html ? 'text/html' : 'text/plain', finalUrl: u.href, ...(html ? { raw: body } : {}), ...(unreadImages ? { unreadImages } : {}) };
    }
    throw new Error(`fetch: more than ${maxHops} redirects (hops)`);
  };
}
