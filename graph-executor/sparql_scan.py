"""#2527 — the Python twin of core/sparql-scan.mjs: a query's tokens, read the way the engine reads them, before it is
parsed. See that file for why a tokenizer and not a regex, and for the measured limits. Both run
tests/fixtures/sparql-scan-cases.json, so the two cannot drift."""

MAX_DEPTH = 1000
MAX_TOKENS = 20000
MAX_BYTES = 1024 * 1024
_IRI_BAD = set(' \t\n\r\f\v<>"{}|^`\\')


def _word(c):
    return c.isalnum() or c in '_-\u00b7' or ord(c) >= 0xC0


def _word_start(c):
    # a `-` before a word is the minus operator, so `-SERVICE` is two tokens
    return (c.isascii() and (c.isalnum() or c == '_')) or ord(c) >= 0xC0


def scan(text):
    s = text or ''
    n = len(s)
    i = depth = max_depth = tokens = 0
    service = False
    unterminated = None
    while i < n:
        c = s[i]
        if c in ' \t\n\r':
            i += 1
            continue
        if c == '#':
            while i < n and s[i] not in '\n\r':
                i += 1
            continue
        tokens += 1
        if c in '"\'':
            long_ = s.startswith(c * 3, i)
            q = c * 3 if long_ else c
            j = i + len(q)
            closed = False
            while j < n:
                if s[j] == '\\':
                    j += 2
                    continue
                if not long_ and s[j] in '\n\r':
                    break
                if s.startswith(q, j):
                    j += len(q)
                    closed = True
                    break
                j += 1
            if not closed:
                unterminated = 'string'
                break
            i = j
            continue
        if c == '<':
            j = i + 1
            while j < n and s[j] not in _IRI_BAD:
                j += 1
            i = j + 1 if j < n and s[j] == '>' else i + 1
            continue
        if c in '?$@':
            j = i + 1
            while j < n and (_word(s[j]) or (s[j] == '.' and j + 1 < n and _word(s[j + 1]))):
                j += 1
            i = j
            continue
        if _word_start(c) or c == ':':
            j = i
            while j < n and (_word(s[j]) or s[j] == ':' or (s[j] == '.' and j + 1 < n and (_word(s[j + 1]) or s[j + 1] == ':'))):
                j += 1
            word = s[i:j]
            if ':' not in word and not word[0].isdigit() and word.upper() == 'SERVICE':
                service = True
            i = j
            continue
        if c in '({[':
            depth += 1
            max_depth = max(max_depth, depth)
        elif c in ')}]':
            depth = max(0, depth - 1)
        i += 1
    return {'service': service, 'maxDepth': max_depth, 'tokens': tokens, 'unterminated': unterminated}


def refusal(text, nbytes=None):
    """The refusal as (code, reason), or None."""
    size = len(text.encode('utf-8')) if nbytes is None else nbytes
    if size > MAX_BYTES:
        return 'QUERY_TOO_LARGE', f'a query may be at most {MAX_BYTES} bytes; this one is {size}'
    r = scan(text)
    if r['maxDepth'] > MAX_DEPTH:
        return 'QUERY_TOO_DEEP', f'a query may nest brackets at most {MAX_DEPTH} deep; this one nests {r["maxDepth"]}'
    if r['tokens'] > MAX_TOKENS:
        return 'QUERY_TOO_LONG', f'a query may have at most {MAX_TOKENS} tokens; this one has {r["tokens"]}'
    if r['service']:
        return 'SERVICE_REFUSED', 'a query is answered from this store alone, never forwarded to another endpoint: rewrite it without SERVICE'
    return None
