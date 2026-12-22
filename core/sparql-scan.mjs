/**
 * #2527 — a SPARQL query's tokens, read the way the engine reads them, BEFORE it is parsed: so a keyword is found where
 * the engine would find it, and a query too deep or too long for the parser is refused before it reaches it.
 *
 * The engine is the boundary for what a query may DO; this scan answers two questions the engine cannot be asked
 * safely: "does this query contain the SERVICE keyword?" (a federated call out of this machine) and "will parsing it
 * exhaust the parser's stack?" (measured 2026-12-22 on pyoxigraph 0.5.11 at the executor's 256 MB request stack: braces
 * nested 30k deep parse and 100k kill the process; a 100k `+` chain or UNION chain kills it too). Regex stripping is not
 * enough for the first: `<[^>]*>` read `FILTER(1 < 2) SERVICE <x>` as one IRI, and a quote inside a `#` comment opened a
 * "string" that hid the keyword. So this is a tokenizer:
 *   - strings: '…' "…" '''…''' """…""", backslash escapes honoured (the engine decodes \u escapes only inside them, so
 *     nothing outside a string can be spelled with one: measured, a \u outside a string is a syntax error);
 *   - IRIs: `<` then no whitespace or <>"{}|^`\ then `>`; anything else after `<` is the less-than operator;
 *   - comments: `#` to the end of the line, outside strings and IRIs;
 *   - variables (?x $x), language tags (@en), prefixed names and blank nodes (anything with a `:`), numbers;
 *   - every other bare word is a keyword candidate, compared case-insensitively.
 * The Python twin is graph-executor/sparql_scan.py; both run tests/fixtures/sparql-scan-cases.json, so they cannot drift.
 */
export const SCAN_LIMITS = Object.freeze({ maxDepth: 1000, maxTokens: 20000, maxBytes: 1024 * 1024 });

const WORD = /[A-Za-z0-9_\-\u00B7\u00C0-\uFFFF]/;
// a name STARTS with a letter, digit or underscore: a `-` before a word is the minus operator, so `-SERVICE` is two tokens
const WORD_START = /[A-Za-z0-9_\u00C0-\uFFFF]/;
const IRI_BAD = /[\s<>"{}|^`\\]/;

export function scanSparql(text) {
  const s = String(text ?? '');
  const n = s.length;
  let i = 0, depth = 0, maxDepth = 0, tokens = 0, service = false, unterminated = null;
  while (i < n) {
    const c = s[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i += 1; continue; }
    if (c === '#') { while (i < n && s[i] !== '\n' && s[i] !== '\r') i += 1; continue; }
    tokens += 1;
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
      if (!closed) { unterminated = 'string'; i = n; break; }
      i = j; continue;
    }
    if (c === '<') {
      let j = i + 1;
      while (j < n && !IRI_BAD.test(s[j])) j += 1;
      if (j < n && s[j] === '>') { i = j + 1; continue; }   // an IRI
      i += 1; continue;                                       // the operator < (or <=)
    }
    if (c === '?' || c === '$' || c === '@') {   // a variable or a language tag: a name, never a keyword
      let j = i + 1;
      while (j < n && (WORD.test(s[j]) || (s[j] === '.' && j + 1 < n && WORD.test(s[j + 1])))) j += 1;
      i = j; continue;
    }
    if (WORD_START.test(c) || c === ':') {
      let j = i;
      while (j < n && (WORD.test(s[j]) || s[j] === ':' || (s[j] === '.' && j + 1 < n && (WORD.test(s[j + 1]) || s[j + 1] === ':')))) j += 1;
      const word = s.slice(i, j);
      if (!word.includes(':') && !/^[0-9]/.test(word) && word.toUpperCase() === 'SERVICE') service = true;
      i = j; continue;
    }
    if (c === '(' || c === '{' || c === '[') { depth += 1; if (depth > maxDepth) maxDepth = depth; }
    else if (c === ')' || c === '}' || c === ']') depth = Math.max(0, depth - 1);
    i += 1;
  }
  return { service, maxDepth, tokens, unterminated };
}

/** The refusal, or null. `bytes` is the UTF-8 length when the caller has it (the executor does); text length otherwise. */
export function sparqlRefusal(text, { limits = SCAN_LIMITS, bytes = null } = {}) {
  const size = bytes ?? Buffer.byteLength(String(text ?? ''), 'utf8');
  if (size > limits.maxBytes) return { code: 'QUERY_TOO_LARGE', reason: `a query may be at most ${limits.maxBytes} bytes; this one is ${size}` };
  const r = scanSparql(text);
  if (r.maxDepth > limits.maxDepth) return { code: 'QUERY_TOO_DEEP', reason: `a query may nest brackets at most ${limits.maxDepth} deep; this one nests ${r.maxDepth}` };
  if (r.tokens > limits.maxTokens) return { code: 'QUERY_TOO_LONG', reason: `a query may have at most ${limits.maxTokens} tokens; this one has ${r.tokens}` };
  if (r.service) return { code: 'SERVICE_REFUSED', reason: 'a query is answered from this store alone, never forwarded to another endpoint: rewrite it without SERVICE' };
  return null;
}
