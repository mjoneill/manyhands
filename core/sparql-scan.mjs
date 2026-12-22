/**
 * #2527 — a SPARQL request read BEFORE it is parsed: so a request that would call out of this machine, or exhaust the
 * parser's stack, is refused before the engine ever sees it.
 *
 * Measured 2026-12-22 on pyoxigraph 0.5.11 at the executor's 256 MB request stack: braces nested 30k deep parse and 100k
 * kill the process; a 100k `+` chain or UNION chain kills it too (10k of each parse).
 *
 * TWO PASSES, and the second does not try to agree with the engine about word breaks. That is the audit's lesson
 * (e0d61d38): the engine ends a name at a dot, so `?o.SERVICE`, `1.SERVICE` and `"a"@en.SERVICE` reached it as the
 * keyword while a word-matching scan read each as one name.
 *   1. A tokenizer finds strings (single, double, and the triple-quoted forms, backslash escapes honoured), IRIs (`<`,
 *      then no whitespace or any of <>"{}|^`\, then `>`; otherwise `<` is the operator) and `#` comments. It counts
 *      tokens and bracket depth, and BLANKS all three out. The IRI rule is the grammar's own (IRIREF: no character at or
 *      below U+0020 and none of <>"{}|^`\), spelled the same in both copies.
 *      REFUSE WHEN UNSURE (audit round 2): the engine reads a backslash OUTSIDE a string as part of a name (`ex:p\#b`,
 *      `ex:p\'b`), so the `#` or quote after it would blank the rest from this scan while the engine still reads it. A
 *      backslash anywhere outside a string, and a string this scan cannot see close, are refused (QUERY_UNSCANNABLE):
 *      everything after either is text this scan would be blind to. A name holding an escape must be written as a full
 *      address instead.
 *   2. In what is left, a guarded keyword (SERVICE; LOAD as well for an update) is refused wherever it appears and
 *      whatever it is glued to (`1SERVICE`, `trueSERVICE`, `SERVICESILENT`, `SERVICEex:x`), EXCEPT inside a variable's
 *      name (?x $x, which cannot hold a dot), inside a language tag read exactly as the grammar does (@ letters, then
 *      hyphen-joined letters or digits: `@en1SERVICE` ends the tag at `en`), or inside the local part of a prefixed name before any dot
 *      (`schema:serviceType`). A few legal but odd names are refused too (`ex:a.service`): the price of not matching the
 *      engine's word breaks. The same pass counts chain operators (+ - * / | ^ && || and UNION) outside names, numbers
 *      and the `^^` datatype marker, and the limit is on the longest chain in ONE group, not the total.
 * The Python twin is graph-executor/sparql_scan.py; both run tests/fixtures/sparql-scan-cases.json, so they cannot drift.
 */
export const SCAN_LIMITS = Object.freeze({ maxDepth: 1000, maxTokens: 20000, maxBytes: 1024 * 1024, maxChain: 10000 });

const IRI_BAD = /[\u0000-\u0020<>"{}|^`\\]/;   // the grammar's IRIREF exclusions, exactly
const isNameChar = (c) => /[\p{L}\p{N}_]/u.test(c);            // a variable's characters: no dot, no hyphen
const isWordChar = (c) => /[\p{L}\p{N}_\-:.\u00B7]/u.test(c);   // what a bare word, number or prefixed name may hold
const isWordStart = (c) => /[\p{L}\p{N}_:]/u.test(c);
const isAsciiLetter = (c) => /[A-Za-z]/.test(c ?? '');
const isAsciiAlnum = (c) => /[A-Za-z0-9]/.test(c ?? '');

/** Pass 1: tokens, depth, and the text with strings, IRIs and comments blanked to spaces. */
function blankPass(s) {
  const n = s.length;
  const out = [];
  let i = 0, depth = 0, maxDepth = 0, tokens = 0, unterminated = null, escape = false;
  const blank = (from, to) => { for (let k = from; k < to; k += 1) out.push(' '); };
  while (i < n) {
    const c = s[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { out.push(' '); i += 1; continue; }
    if (c === '#') { const st = i; while (i < n && s[i] !== '\n' && s[i] !== '\r') i += 1; blank(st, i); continue; }
    tokens += 1;
    if (c === '\\') { escape = true; out.push(' '); i += 1; continue; }   // outside a string: refused, see the note above
    if (c === '"' || c === "'") {
      const long = s.startsWith(c.repeat(3), i);
      const q = long ? c.repeat(3) : c;
      let j = i + q.length, closed = false;
      while (j < n) {
        if (s[j] === '\\') { j += 2; continue; }
        if (!long && (s[j] === '\n' || s[j] === '\r')) break;
        if (s.startsWith(q, j)) { j += q.length; closed = true; break; }
        j += 1;
      }
      if (!closed) { unterminated = 'string'; blank(i, n); i = n; break; }
      blank(i, Math.min(j, n)); i = j; continue;
    }
    if (c === '<') {
      let j = i + 1;
      while (j < n && !IRI_BAD.test(s[j])) j += 1;
      if (j < n && s[j] === '>') { blank(i, j + 1); i = j + 1; continue; }   // an IRI
      if (j < n && s[j] === '\\') escape = true;   // the engine may read on past an escape as ONE address (`<http://#e/o\u0027>`): refused
      out.push(c); i += 1; continue;                                         // the operator < (or <=)
    }
    if (c === '(' || c === '{' || c === '[') { depth += 1; if (depth > maxDepth) maxDepth = depth; }
    else if (c === ')' || c === '}' || c === ']') depth = Math.max(0, depth - 1);
    out.push(c); i += 1;
  }
  return { blanked: out.join(''), maxDepth, tokens, unterminated, escape };
}

/** The stretches of one bare word a keyword may not hide in: all of it, except a prefixed name's local part up to its first dot. */
function unsafeParts(word) {
  const colon = word.indexOf(':');
  if (colon < 0) return [word];
  const local = word.slice(colon + 1);
  const dot = local.indexOf('.');
  return [word.slice(0, colon), dot < 0 ? '' : local.slice(dot)];
}

/**
 * Pass 2, on the blanked text: guarded keywords outside names, and the LONGEST CHAIN, the most chain operators directly
 * inside any one bracket group (or the top level). What exhausts the parser is one long chain; a real publish carries
 * two small FILTERs per assertion, thousands of them, each its own group (#2397 B4b, 11,921 operators in all). In a
 * `{ }` or `[ ]` group a sign straight before a digit is a number's sign, not an operator; inside `( )` it counts.
 */
function keywordPass(b, keywords) {
  const n = b.length;
  const found = new Set();
  const groups = [{ kind: '{', ops: 0 }];
  let chain = 0, i = 0;
  const op = () => { const g = groups[groups.length - 1]; g.ops += 1; if (g.ops > chain) chain = g.ops; };
  while (i < n) {
    const c = b[i];
    if (c === '?' || c === '$') {   // a variable: its name is never a keyword
      let j = i + 1;
      while (j < n && isNameChar(b[j])) j += 1;
      i = j; continue;
    }
    if (c === '@') {   // a language tag, exactly as the grammar reads one: @ letters, then (- letters-or-digits)*
      let j = i + 1;
      while (j < n && isAsciiLetter(b[j])) j += 1;
      if (j > i + 1) while (b[j] === '-' && j + 1 < n && isAsciiAlnum(b[j + 1])) { j += 1; while (j < n && isAsciiAlnum(b[j])) j += 1; }
      i = j > i + 1 ? j : i + 1; continue;
    }
    if (isWordStart(c)) {
      let j = i;
      while (j < n && isWordChar(b[j])) j += 1;
      const word = b.slice(i, j);
      for (const part of unsafeParts(word)) {
        const up = part.toUpperCase();
        for (const k of keywords) if (up.includes(k)) found.add(k);
      }
      if (word.toUpperCase() === 'UNION') op();
      i = j; continue;
    }
    if (c === '(' || c === '{' || c === '[') { groups.push({ kind: c, ops: 0 }); i += 1; continue; }
    if (c === ')' || c === '}' || c === ']') { if (groups.length > 1) groups.pop(); i += 1; continue; }
    if (c === '^' && b[i + 1] === '^') { i += 2; continue; }   // a datatype marker, not the inverse-path operator
    if ((c === '-' || c === '+') && groups[groups.length - 1].kind !== '(' && /[0-9.]/.test(b[i + 1] ?? '')) { i += 1; continue; }   // a number's sign
    if ('+-*/|^&'.includes(c)) op();
    i += 1;
  }
  return { found, chain };
}

export function scanSparql(text, { update = false } = {}) {
  const p = blankPass(String(text ?? ''));
  const k = keywordPass(p.blanked, update ? ['SERVICE', 'LOAD'] : ['SERVICE']);
  return { service: k.found.has('SERVICE'), load: k.found.has('LOAD'), chain: k.chain, maxDepth: p.maxDepth, tokens: p.tokens, unterminated: p.unterminated, escape: p.escape };
}

/**
 * The refusal, or null. `bytes` is the UTF-8 length when the caller has it (the executor does); text length otherwise.
 * `update: true` is the /update rule: SERVICE and LOAD refused, the depth and chain limits applied, no token limit (a
 * real write can be large), and no byte limit here (the executor has its own, higher one for /update).
 */
export function sparqlRefusal(text, { limits = SCAN_LIMITS, bytes = null, update = false } = {}) {
  const size = bytes ?? Buffer.byteLength(String(text ?? ''), 'utf8');
  if (!update && size > limits.maxBytes) return { code: 'QUERY_TOO_LARGE', reason: `a query may be at most ${limits.maxBytes} bytes; this one is ${size}` };
  const r = scanSparql(text, { update });
  if (r.escape) return { code: 'QUERY_UNSCANNABLE', reason: 'a backslash outside a string cannot be checked before parsing: write that name as a full <address> instead' };
  if (r.unterminated) return { code: 'QUERY_UNSCANNABLE', reason: 'a string in this request never closes, so what follows it cannot be checked before parsing' };
  if (r.maxDepth > limits.maxDepth) return { code: 'QUERY_TOO_DEEP', reason: `a request may nest brackets at most ${limits.maxDepth} deep; this one nests ${r.maxDepth}` };
  if (r.chain > limits.maxChain) return { code: 'QUERY_TOO_LONG', reason: `a request may chain at most ${limits.maxChain} operators; this one chains ${r.chain}` };
  if (!update && r.tokens > limits.maxTokens) return { code: 'QUERY_TOO_LONG', reason: `a query may have at most ${limits.maxTokens} tokens; this one has ${r.tokens}` };
  if (r.service) return { code: 'SERVICE_REFUSED', reason: 'a request is answered from this store alone, never forwarded to another endpoint: rewrite it without SERVICE' };
  if (r.load) return { code: 'LOAD_REFUSED', reason: 'an update may not LOAD a document from another address: send the triples themselves' };
  return null;
}
