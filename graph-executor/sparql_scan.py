"""#2527 — the Python twin of core/sparql-scan.mjs: a SPARQL request read before it is parsed. See that file for the two
passes (blank strings, IRIs and comments; then refuse a guarded keyword anywhere outside a variable or a prefixed name's
local part), why they do not try to match the engine's word breaks, and the measured limits. Both run
tests/fixtures/sparql-scan-cases.json, so the two cannot drift."""

MAX_DEPTH = 1000
MAX_TOKENS = 20000
MAX_BYTES = 1024 * 1024
MAX_CHAIN = 10000
_IRI_BAD = set(chr(c) for c in range(0x21)) | set('<>"{}|^`\\')   # the grammar's IRIREF exclusions, exactly


def _name_char(c):          # a variable's characters: no dot, no hyphen
    return c.isalnum() or c == '_'


def _word_char(c):          # what a bare word, number or prefixed name may hold
    return c.isalnum() or c in '_-:.\u00b7'


def _word_start(c):
    return c.isalnum() or c in '_:'


def _blank_pass(s):
    n = len(s)
    out = []
    i = depth = max_depth = tokens = 0
    unterminated = None
    escape = False
    while i < n:
        c = s[i]
        if c in ' \t\n\r':
            out.append(' ')
            i += 1
            continue
        if c == '#':
            st = i
            while i < n and s[i] not in '\n\r':
                i += 1
            out.append(' ' * (i - st))
            continue
        tokens += 1
        if c == '\\':                      # outside a string: refused (see core/sparql-scan.mjs)
            escape = True
            out.append(' ')
            i += 1
            continue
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
                out.append(' ' * (n - i))
                break
            out.append(' ' * (min(j, n) - i))
            i = j
            continue
        if c == '<':
            j = i + 1
            while j < n and s[j] not in _IRI_BAD:
                j += 1
            if j < n and s[j] == '>':      # an IRI
                out.append(' ' * (j + 1 - i))
                i = j + 1
                continue
            if j < n and s[j] == '\\':     # the engine may read on past an escape as ONE address: refused
                escape = True
            out.append(c)                  # the operator < (or <=)
            i += 1
            continue
        if c in '({[':
            depth += 1
            max_depth = max(max_depth, depth)
        elif c in ')}]':
            depth = max(0, depth - 1)
        out.append(c)
        i += 1
    return ''.join(out), max_depth, tokens, unterminated, escape


def _unsafe_parts(word):
    colon = word.find(':')
    if colon < 0:
        return [word]
    local = word[colon + 1:]
    dot = local.find('.')
    return [word[:colon], '' if dot < 0 else local[dot:]]


def _keyword_pass(b, keywords):
    # the LONGEST chain directly inside one bracket group; see core/sparql-scan.mjs keywordPass
    n = len(b)
    found = set()
    groups = [['{', 0]]
    chain = i = 0

    def op():
        nonlocal chain
        groups[-1][1] += 1
        chain = max(chain, groups[-1][1])
    while i < n:
        c = b[i]
        if c in '?$':                      # a variable: its name is never a keyword
            j = i + 1
            while j < n and _name_char(b[j]):
                j += 1
            i = j
            continue
        if c == '@':                       # a language tag, exactly as the grammar reads one
            j = i + 1
            while j < n and b[j].isascii() and b[j].isalpha():
                j += 1
            if j > i + 1:
                while j + 1 < n and b[j] == '-' and b[j + 1].isascii() and b[j + 1].isalnum():
                    j += 1
                    while j < n and b[j].isascii() and b[j].isalnum():
                        j += 1
            i = j if j > i + 1 else i + 1
            continue
        if _word_start(c):
            j = i
            while j < n and _word_char(b[j]):
                j += 1
            word = b[i:j]
            for part in _unsafe_parts(word):
                up = part.upper()
                for k in keywords:
                    if k in up:
                        found.add(k)
            if word.upper() == 'UNION':
                op()
            i = j
            continue
        if c in '({[':
            groups.append([c, 0])
            i += 1
            continue
        if c in ')}]':
            if len(groups) > 1:
                groups.pop()
            i += 1
            continue
        if c == '^' and i + 1 < n and b[i + 1] == '^':   # a datatype marker, not the inverse-path operator
            i += 2
            continue
        if c in '-+' and groups[-1][0] != '(' and i + 1 < n and b[i + 1] in '0123456789.':   # a number's sign
            i += 1
            continue
        if c in '+-*/|^&':
            op()
        i += 1
    return found, chain


def scan(text, update=False):
    blanked, max_depth, tokens, unterminated, escape = _blank_pass(text or '')
    found, chain = _keyword_pass(blanked, ('SERVICE', 'LOAD') if update else ('SERVICE',))
    return {'service': 'SERVICE' in found, 'load': 'LOAD' in found, 'chain': chain, 'maxDepth': max_depth,
            'tokens': tokens, 'unterminated': unterminated, 'escape': escape}


def refusal(text, nbytes=None, update=False):
    """The refusal as (code, reason), or None. update=True is the /update rule: SERVICE and LOAD refused, depth and chain
    limits applied, no token limit (a real write can be large) and no byte limit here (the executor has its own)."""
    size = len(text.encode('utf-8')) if nbytes is None else nbytes
    if not update and size > MAX_BYTES:
        return 'QUERY_TOO_LARGE', f'a query may be at most {MAX_BYTES} bytes; this one is {size}'
    r = scan(text, update=update)
    if r['escape']:
        return 'QUERY_UNSCANNABLE', 'a backslash outside a string cannot be checked before parsing: write that name as a full <address> instead'
    if r['unterminated']:
        return 'QUERY_UNSCANNABLE', 'a string in this request never closes, so what follows it cannot be checked before parsing'
    if r['maxDepth'] > MAX_DEPTH:
        return 'QUERY_TOO_DEEP', f'a request may nest brackets at most {MAX_DEPTH} deep; this one nests {r["maxDepth"]}'
    if r['chain'] > MAX_CHAIN:
        return 'QUERY_TOO_LONG', f'a request may chain at most {MAX_CHAIN} operators; this one chains {r["chain"]}'
    if not update and r['tokens'] > MAX_TOKENS:
        return 'QUERY_TOO_LONG', f'a query may have at most {MAX_TOKENS} tokens; this one has {r["tokens"]}'
    if r['service']:
        return 'SERVICE_REFUSED', 'a request is answered from this store alone, never forwarded to another endpoint: rewrite it without SERVICE'
    if r['load']:
        return 'LOAD_REFUSED', 'an update may not LOAD a document from another address: send the triples themselves'
    return None
