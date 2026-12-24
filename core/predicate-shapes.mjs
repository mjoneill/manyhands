/**
 * #1244 — WHAT SHAPE IS A PREDICATE'S OBJECT, ANSWERED FROM THE DATA.
 *
 * The predicate registry says what a predicate MEANS. It has never said what
 * shape its object takes, and that is the fact that actually costs hops: a
 * colleague asked which cards sit in a column used the RIGHT predicate
 * (`scrum:column`) with a literal where the graph holds an IRI
 * (`column:backlog`), got a clean zero, and could not tell that apart from
 * "no such cards exist". A seat holding all 23 definitions would have failed
 * identically — measured, not assumed.
 *
 * ⛔ THE SHAPE IS NOT WRITTEN DOWN, IT IS SAMPLED. An annotated registry is 23
 * chances to be wrong and goes stale the first time a projection changes. This
 * reads the live store, so it cannot disagree with the data: it IS the data.
 *
 * ⭐ AND THE ENGINE CLASSIFIES, NOT A REGEX. `isIRI()` is asked inside SPARQL
 * because string inspection cannot tell an IRI from a literal that contains a
 * colon — "2026-09-06T09:00:07.001Z" and "column:backlog" are indistinguishable
 * to a heuristic and trivially different to the store.
 *
 * #2362 — THE PRECOMPUTED PROFILE IS NOW THE PRODUCER (9f3f7c06, one
 * fact one home). `/api/predicates?shapes=1` serves the snapshot written by the
 * scheduled walk (scripts/predicate-profiles.py), stamped measuredAt + commitSeq;
 * the live per-request census is the bootstrap path only and is never consulted
 * once a snapshot exists. Objects come in THREE kinds: IRI, literal, and RDF 1.2
 * triple term — the third is what broke the census for every predicate in #1846.
 */

/**
 * One grouped query for every predicate at once: how many objects, how many of
 * them are IRIs, and one sample. Counting BOTH is what makes `mixed` sayable —
 * a majority vote would report a confident wrong shape, which is worse than
 * saying the shape varies.
 */
import { IRI, GRAPH_VOCABULARY } from './graph-vocabulary.mjs';   // #2440/#868 — one vocabulary, no engine import at boot

export const SHAPE_QUERY =
  'SELECT ?p (COUNT(?o) AS ?n) (SUM(IF(isIRI(?o),1,0)) AS ?iris) (SUM(IF(isTRIPLE(?o),1,0)) AS ?triples) (SAMPLE(?o) AS ?obj) '
  + 'WHERE { ?s ?p ?o } GROUP BY ?p';
// #1846 — `?triples`: an RDF 1.2 triple term (an Assertion's rdf:reifies object) is neither an IRI nor a literal, and
// isIRI() is false for it, so without its own count it would be reported as a confident `literal`.

/**
 * `none` is NOT "literal". A predicate that is registered and never used has no
 * shape to report, and reporting one would be inventing a fact about data that
 * does not exist — the failure this whole card is about, one layer up.
 */
export function shapeOf({ n, iris, triples } = {}) {
  const total = Number(n);
  const iriCount = Number(iris);
  const tripleCount = triples === undefined ? 0 : Number(triples);   // a row from before #1846 carries no triples count
  if (!Number.isFinite(total) || total <= 0) return 'none';
  if (!Number.isFinite(iriCount) || !Number.isFinite(tripleCount)) return 'unknown';
  if (iriCount === total) return 'iri';
  if (tripleCount === total) return 'triple';
  if (iriCount === 0 && tripleCount === 0) return 'literal';
  return 'mixed';
}

/** The prefix a seat must actually type. Only meaningful for an IRI. */
export function prefixOf(sample, shape) {
  if (shape !== 'iri' || typeof sample !== 'string') return null;
  const i = sample.indexOf(':');
  return i > 0 ? sample.slice(0, i) : null;
}

/**
 * Join the registry (what it MEANS) to the sample (what shape it TAKES).
 * A registered predicate with no rows still appears, carrying `none` — absence
 * is an answer here and must not look like omission.
 */
export function withObjectShapes(registry = [], sampleRows = [], { includeUnregistered = false } = {}) {
  const byPredicate = new Map();
  for (const r of sampleRows) {
    const name = r?.p;
    if (typeof name === 'string') byPredicate.set(name, r);
  }
  const shaped = (entry, row) => {
    const shape = shapeOf(row ?? {});
    const sample = row?.obj ?? null;
    return {
      ...entry,
      objectShape: {
        shape,
        prefix: prefixOf(sample, shape),
        sample: shape === 'none' ? null : sample,
        observed: shape === 'none' ? 0 : Number(row?.n ?? 0),
        means: shape === 'mixed'
          ? 'objects of more than one kind (IRI, literal, triple term) occur for this predicate — check before filtering'
          : shape === 'none'
            ? 'registered but never used: no shape to report, which is not the same as a literal'
            : shape === 'iri'
              ? 'the object is an IRI: filter against the prefixed form, never a quoted string'
              : shape === 'triple'
                ? 'the object is an RDF 1.2 triple term: unpack it with SUBJECT(?o), PREDICATE(?o), OBJECT(?o); results print it as <<( s p o )>>'
                : 'the object is a literal: filter against a quoted string',
      },
    };
  };
  const out = registry.map((entry) => shaped(entry, byPredicate.get(entry?.name)));
  if (!includeUnregistered) return out;
  // ⛔ THE REGISTRY IS NOT THE VOCABULARY. It holds 23 curated definitions; the
  // graph emits ~190 predicates. `scrum:column` — the predicate whose object
  // shape cost a colleague its whole hop budget — is EMITTED AND UNREGISTERED,
  // so a shapes answer restricted to the registry would not have prevented the
  // failure this card exists for. An unregistered predicate has no definition
  // and still has a shape, and the shape is the half that was missing.
  const known = new Set(registry.map((e) => e?.name));
  for (const [name, row] of byPredicate) {
    if (known.has(name)) continue;
    out.push(shaped({ name, definition: null, registered: false }, row));
  }
  return out;
}

/**
 * #2362 — serve the PRECOMPUTED PROFILE (one fact one home, 9f3f7c06).
 * The profile is keyed by (subject class, predicate) — status on Assertion is a
 * different shape than status on Blocker — so an entry carries BOTH the
 * per-predicate aggregate `objectShape` (the #1244 contract, unchanged) and the
 * class-keyed `subjectShapes` the zero-explainer will read. The stamps travel
 * with it: `measuredAt` and `commitSeq` come from the snapshot, never invented.
 */
export function withSnapshotShapes(registry = [], snapshot = null, { includeUnregistered = false } = {}) {
  const prof = snapshot?.predicates ?? {};
  const known = new Set(registry.map((e) => e?.name));
  const byPredicate = registry.map((entry) => [entry.name, entry]);
  if (includeUnregistered) {
    for (const name of Object.keys(prof)) {
      if (!known.has(name)) byPredicate.push([name, { name, definition: null, registered: false }]);
    }
  }
  const shaped = (entry, classes) => {
    // aggregate the (class, predicate) rows into the #1244 per-predicate shape
    // A subject with two rdf:types is counted under both classes, so this sum
    // can exceed distinct subjects; the shape stays right because iris and
    // triples scale together.
    let n = 0; let iris = 0; let triples = 0;
    const samples = [];
    const subjectShapes = {};
    const classesList = Object.entries(classes ?? {});
    for (const [cls, row] of classesList) {
      const rowN = Number(row.triples ?? 0);
      const rowIris = Number(row.kinds?.iri ?? 0);
      const rowTriples = Number(row.kinds?.triple ?? 0);
      n += rowN; iris += rowIris; triples += rowTriples;
      for (const s of (row.samples ?? []).slice(0, 2)) samples.push(s);
      subjectShapes[cls] = {
        shape: shapeOf({ n: rowN, iris: rowIris, triples: rowTriples }),
        observed: rowN,
        queryCount: Number(row.queryCount ?? 0),
        sample: (row.samples ?? [])[0]?.o ?? null,
      };
    }
    const shape = shapeOf({ n, iris, triples });
    const sample = samples[0]?.o ?? null;
    const means =
      shape === 'mixed'
        ? 'objects of MULTIPLE kinds occur for this predicate — check before filtering'
        : shape === 'none'
          ? 'not in the public graph: no shape to report, which is not the same as a literal'
          : shape === 'triple'
            ? 'the object is an RDF 1.2 triple term (a quoted reified triple): compare by term, not by string'
            : shape === 'iri'
              ? 'the object is an IRI: filter against the prefixed form, never a quoted string'
              : 'the object is a literal: filter against a quoted string';
    return {
      ...entry,
      objectShape: {
        shape,
        prefix: prefixOf(sample, shape),
        sample: shape === 'none' ? null : sample,
        observed: shape === 'none' ? 0 : n,
        means,
      },
      subjectShapes,
      measuredAt: snapshot?.measuredAt ?? null,
      commitSeq: snapshot?.commitSeq ?? null,
    };
  };
  const out = byPredicate.map(([name, entry]) => shaped(entry, prof[name]));
  // the registry keeps its order; unregistered snapshot predicates sort after it
  return [...registry.map((e) => out.find((o) => o.name === e.name)), ...byPredicate.filter(([n]) => !known.has(n)).map(([n, e]) => out.find((o) => o.name === n))];
}

// ── #2362 slice 3 — A ZERO EXPLAINED FROM THE PROFILE, NEVER FROM A QUERY ────
//
// A zero-row graph_query is byte-identical to a wrong pattern. The profile
// already records which subject classes and object kinds each predicate
// occurs with, so a zero can be read against that snapshot in memory: no
// store query, no census, nothing on the hot path (#885). The snapshot is the
// only source; a missing or malformed one explains nothing rather than guessing.
//
// The parser below is deliberately small: it reads the triple patterns and
// property lists a seat writes in a flat WHERE block, ignores FILTER/BIND and
// property paths, and reports only mismatches the profile can prove. A pattern
// it cannot parse is skipped, never guessed at.

// #2440 — full IRIs are the same vocabulary as prefixed names. Normalize the known namespace IRIs before parsing so
// `<https://scrumboard.local/ns#status>` is explained exactly as `scrum:status` is. An IRI outside those namespaces
// stays raw and gets a line naming the namespace the graph does use, never a silent zero.
const _PREFIX_BASES = Object.entries(IRI).sort((a, b) => b[1].length - a[1].length);
function _normalizeIriToken(t) {
  if (typeof t !== 'string' || !t.startsWith('<') || !t.endsWith('>')) return t;
  const iri = t.slice(1, -1);
  for (const [prefix, base] of _PREFIX_BASES) {
    if (iri.startsWith(base)) return `${prefix}:${iri.slice(base.length)}`;
  }
  return t;
}
const _rawIri = (t) => { const m = /^<([^>]*)>$/.exec(t ?? ''); return m ? m[1] : null; };
const _POST_HINT = 'a post in the commons is schema:Comment, with schema:text, schema:author and schema:dateCreated';
const _SHORTID_HINT = "a card's number is schema:identifier; scrum:shortId occurs on activity nodes.";
const _postTypeHint = (term) => term === 'schema:Post' || term === 'schema:ConversationPost' || term === 'schema:SocialMediaPosting'
  ? `no node is typed ${term}: ${_POST_HINT}.` : null;
const _KNOWN_PREFIX_NAMES = new Set(Object.keys(IRI));
function _localOf(path) { const k = Math.max(path.lastIndexOf('/'), path.lastIndexOf('#')); return path.slice(k + 1); }
function _realTermFor(local) {
  if (GRAPH_VOCABULARY.has(`schema:${local}`)) return `schema:${local}`;
  if (GRAPH_VOCABULARY.has(`scrum:${local}`)) return `scrum:${local}`;
  return null;
}
function _iriWhy(raw) {
  const iri = _rawIri(raw); if (!iri) return null;
  // <entity:uuid> wraps a prefixed name in angle brackets; our answers print entity:uuid without them.
  const wrapped = /^([A-Za-z][\w-]*):([A-Za-z0-9_-]+)$/.exec(iri);
  if (wrapped && _KNOWN_PREFIX_NAMES.has(wrapped[1])) {
    return `${raw} wraps a prefixed name in angle brackets; write ${iri} without the brackets.`;
  }
  // http://schema.org/... is a wrong scheme; the schema terms live at https://schema.org/.
  if (/^http:\/\/schema\.org\//i.test(iri)) {
    const local = _localOf(iri);
    const real = _realTermFor(local);
    return `${raw} uses http://schema.org; the graph's schema namespace is https://schema.org/ (prefix schema:).`
      + (real ? ` Use ${real} instead.` : '');
  }
  if (/^https?:\/\/scrumboard\.local(?:\/|$)/i.test(iri)) {
    const goodScheme = /^https:\/\//i.test(iri);
    const after = iri.replace(/^https?:\/\/scrumboard\.local\/?/i, '');
    const local = _localOf(after);
    const schemeLine = goodScheme ? '' : ` (the graph uses https://scrumboard.local/, not http://)`;
    if (/^card\//i.test(after)) {
      const num = after.slice(5).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40);
      return `${raw} is not a card address${schemeLine}: a card is an entity IRI (https://scrumboard.local/entity/<id>); `
        + `find a card by its number with { ?c schema:identifier ${JSON.stringify(num || '<number>')} }.`;
    }
    const postPath = /^(?:post|posts|comment|comments|conversation-post|conversation-posts)\/(.+)$/i.exec(after);
    if (postPath) {
      const uuid = postPath[1].replace(/[^A-Za-z0-9_-]/g, '').slice(0, 80);
      return `${raw} is not a post address${schemeLine}: a post is entity:${uuid || '<uuid>'}.`;
    }
    if (/^kind\//i.test(after)) {
      if (/^Post$/i.test(local)) return `${raw} is not a kind the graph uses${schemeLine}: ${_POST_HINT}.`;
      return null;   // kind/ is a real namespace: an honest zero on another kind is not a wrong address
    }
    if (local === 'shortId') {
      return `${raw} is not a term the graph uses${schemeLine}: ${_SHORTID_HINT}`;
    }
    if (/^schema\//i.test(after)) {
      const real = _realTermFor(local);
      if (real) return `${raw} is not a term the graph uses${schemeLine}: schema terms live at https://schema.org/ (prefix schema:) — use ${real}.`;
      return `${raw} is not in a namespace the graph uses${schemeLine}: schema terms live at https://schema.org/ (prefix schema:) and scrum terms at https://scrumboard.local/ns# (prefix scrum:).`;
    }
    if (/^predicate\//i.test(after)) {
      const real = _realTermFor(local);
      return real ? `${raw} is not a term the graph uses${schemeLine}: use ${real}.` : null;
    }
    if (/^ontology#/i.test(after) || /^ontology(?:\/|$)/i.test(after) || /^ns#/i.test(after)) {
      if (/^ontology#Card$/i.test(after)) return `${raw} is not in a namespace the graph uses${schemeLine}: the scrum namespace is https://scrumboard.local/ns# (prefix scrum:) — a card is scrum:Card (also schema:CreativeWork).`;
      const real = _realTermFor(local);
      return real ? `${raw} is not a term the graph uses${schemeLine}: use ${real}.` : null;
    }
    // No catch-all here: entity, source, memory, decision, kind, delivery and the other real instance namespaces must
    // keep their honest zeros (review of 280238a0).
  }
  return null;
}

const _TOK = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|<[^>]*>|[?$][A-Za-z_]\w*|[A-Za-z][\w-]*:[A-Za-z0-9_-]+|[{}.;,()\[\]]|\^\^|[A-Za-z_]\w*|\d+(?:\.\d+)?|[\^*+?/|!]/g;
// #2577 review — property-path operators are tokens, never silently dropped: dropped, `^p` read as `p` and the subject
// and object swapped meaning. `^p` and `p+` are folded into one predicate token below; any other operator leaves a
// token no pattern accepts, so the chunk is skipped rather than guessed at.
const _PRED_RE = /^[A-Za-z][\w-]*:[A-Za-z0-9_-]+$|^<[^>]*>$/;

function _tokens(s) {
  _TOK.lastIndex = 0;
  const out = [];
  let m;
  while ((m = _TOK.exec(s))) out.push(_normalizeIriToken(m[0]));
  const merged = [];
  for (let i = 0; i < out.length; i++) {
    let t = out[i];
    if (t === '^' && _PRED_RE.test(out[i + 1] ?? '')) { t = `^${out[i + 1]}`; i++; }
    if (_PRED_RE.test(t.replace(/^\^/, '')) && out[i + 1] === '+') { t = `${t}+`; i++; }
    merged.push(t);
  }
  return merged;
}

/** A predicate token as written (`^p`, `p+`, `p`) → the triple it stands for, read in the forward direction. */
function _triple(s, p, o) {
  if (p === 'a') return { s, p, o };
  const inverse = p.startsWith('^');
  const plus = p.endsWith('+');
  const name = p.slice(inverse ? 1 : 0, plus ? -1 : undefined);
  const t = inverse ? { s: o, p: name, o: s } : { s, p: name, o };
  if (plus) t.path = 'oneOrMore';
  return t;
}

function _matchingBrace(s, start) {
  let depth = 0;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || c === "'") {
      const q = c;
      i++;
      while (i < s.length) { if (s[i] === '\\') { i += 2; continue; } if (s[i] === q) break; i++; }
      continue;
    }
    if (c === '<') { const j = s.indexOf('>', i); if (j >= 0) { i = j; continue; } }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

const _SKIP_CHUNK = /^(FILTER|BIND|VALUES|MINUS|SERVICE|GRAPH|UNION|OPTIONAL)\b/i;
// #2577 review — read at the END of the text before the brace: `?c p ?o FILTER NOT EXISTS {`, `FILTER(NOT EXISTS {` and
// `FILTER (!EXISTS {` all open a group that may legitimately match nothing, and none of them starts the chunk.
const _SKIP_GROUP_BEFORE = /\b(?:OPTIONAL|MINUS|EXISTS)\s*$/i;
const _SUBJECT_KINDS = { var: /^[?$]/, pref: /^[A-Za-z][\w-]*:[A-Za-z0-9_-]+$/, iri: /^<[^>]*>$/, lit: /^["']/ };
const _OK_TOKEN = (t, pred = false) => (pred
  ? (t === 'a' || _SUBJECT_KINDS.var.test(t) || _PRED_RE.test(t.replace(/^\^/, '').replace(/\+$/, '')))
  : (_SUBJECT_KINDS.var.test(t) || _SUBJECT_KINDS.pref.test(t) || _SUBJECT_KINDS.iri.test(t) || _SUBJECT_KINDS.lit.test(t) || /^\d+(?:\.\d+)?$/.test(t)));

function _splitTokens(tokens, sep) {
  const out = []; let cur = []; let depth = 0;
  for (const t of tokens) {
    if (t === '(' || t === '[') depth++;
    if (t === ')' || t === ']') depth = Math.max(0, depth - 1);
    if (t === sep && depth === 0) { out.push(cur); cur = []; } else cur.push(t);
  }
  out.push(cur);
  return out;
}

function _kindOf(raw) {
  if (_SUBJECT_KINDS.var.test(raw)) return 'var';
  if (_SUBJECT_KINDS.pref.test(raw) || _SUBJECT_KINDS.iri.test(raw)) return 'iri';
  if (_SUBJECT_KINDS.lit.test(raw) || /^\d/.test(raw)) return 'literal';
  return null;
}

function _literalValue(raw) {
  if (!/^["']/.test(raw)) return raw;
  return raw.slice(1, -1).replace(/\\(["'\\])/g, '$1');
}

function _sampleObject(o) {
  if (typeof o !== 'string') return null;
  const i = o.indexOf('/');
  return i > 0 && !o.startsWith('http') ? `${o.slice(0, i)}:${o.slice(i + 1)}` : o;
}

function _parseChunk(chunk, triples) {
  const toks = _tokens(chunk);
  if (!toks.length) return;
  let subject = null;
  const semi = _splitTokens(toks, ';');
  for (let gi = 0; gi < semi.length; gi++) {
    const parts = _splitTokens(semi[gi], ',');
    let pred = null;
    for (let pi = 0; pi < parts.length; pi++) {
      const g = parts[pi];
      if (!g.length) continue;
      if (gi === 0 && pi === 0) {
        if (g.length !== 3) return;
        if (!_OK_TOKEN(g[0]) || !(g[1] === 'a' || _OK_TOKEN(g[1], true)) || !_OK_TOKEN(g[2])) return;
        subject = g[0]; pred = g[1];
        triples.push(_triple(subject, pred, g[2]));
      } else if (gi === 0 && pi > 0) {
        if (g.length !== 1 || !_OK_TOKEN(g[0]) || !pred) return;
        triples.push(_triple(subject, pred, g[0]));
      } else {
        if (pi === 0) {
          if (g.length !== 2) return;
          if (!_OK_TOKEN(g[0], true) || !_OK_TOKEN(g[1])) return;
          pred = g[0];
          triples.push(_triple(subject, pred, g[1]));
        } else {
          if (g.length !== 1 || !_OK_TOKEN(g[0]) || !pred) return;
          triples.push(_triple(subject, pred, g[0]));
        }
      }
    }
  }
}

function _splitUnion(text) {
  const parts = []; let start = 0; let i = 0;
  const isWord = (c) => /[A-Za-z0-9_]/.test(c);
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'") {
      const q = c; i++;
      while (i < text.length) { if (text[i] === '\\') { i += 2; continue; } if (text[i] === q) { i++; break; } i++; }
      continue;
    }
    if (c === '<') { const j = text.indexOf('>', i); if (j >= 0) { i = j + 1; continue; } }
    if (c === '{') { const e = _matchingBrace(text, i); i = e < 0 ? text.length : e + 1; continue; }
    if (text.slice(i, i + 5).toUpperCase() === 'UNION' && !isWord(text[i - 1] ?? ' ') && !isWord(text[i + 5] ?? ' ')) {
      parts.push(text.slice(start, i));
      i += 5; start = i; continue;
    }
    i++;
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

function _parseExpr(text) {
  const out = [];
  for (const part of _splitUnion(text)) out.push(..._parsePart(part));
  return out;
}

function _parsePart(text) {
  // One UNION branch: the class map for this branch is built later from its own
  // triples only. Braces under OPTIONAL / MINUS / FILTER NOT EXISTS are skipped
  // outright — those patterns may legitimately match nothing and cannot be the
  // reason a required pattern returned zero.
  let branches = [[]];
  let cur = ''; let i = 0;
  const flush = () => {
    const t = cur.trim(); cur = '';
    if (!t || _SKIP_CHUNK.test(t)) return;
    for (const b of branches) _parseChunk(t, b);
  };
  while (i < text.length) {
    const c = text[i];
    if (c === '"' || c === "'") {
      const q = c; let j = i + 1;
      while (j < text.length) { if (text[j] === '\\') { j += 2; continue; } if (text[j] === q) { j++; break; } j++; }
      cur += text.slice(i, j); i = j; continue;
    }
    if (c === '<') { const j = text.indexOf('>', i); if (j >= 0) { cur += text.slice(i, j + 1); i = j + 1; continue; } }
    if (c === '{') {
      const e = _matchingBrace(text, i);
      const inner = text.slice(i + 1, e < 0 ? text.length : e);
      const before = cur.trim();
      const skip = _SKIP_GROUP_BEFORE.test(before);
      cur = '';
      if (!skip) {
        flush();                                          // e.g. a pattern ending right before a bare group
        const innerBranches = _parseExpr(inner);
        const next = [];
        for (const b of branches) for (const ib of innerBranches) next.push([...b, ...ib]);
        branches = next;
      }
      i = e < 0 ? text.length : e + 1; continue;
    }
    if (c === '.') { flush(); i++; continue; }
    cur += c; i++;
  }
  flush();
  return branches;
}

/** The simple triple patterns in a SELECT's WHERE block. Exported for tests. */
function _branchesOf(sparql) {
  if (typeof sparql !== 'string') return [];
  const start = sparql.indexOf('{');
  if (start < 0) return [];
  const end = _matchingBrace(sparql, start);
  const body = sparql.slice(start + 1, end < 0 ? sparql.length : end);
  return _parseExpr(body).filter((b) => b.length);
}

export function triplePatternsOf(sparql) {
  return _branchesOf(sparql).flat();
}

function _aggregateShape(classes) {
  let n = 0; let iris = 0; let literal = 0; let triple = 0; const samples = [];
  for (const row of Object.values(classes ?? {})) {
    n += Number(row.triples ?? 0);
    iris += Number(row.kinds?.iri ?? 0);
    literal += Number(row.kinds?.literal ?? 0);
    triple += Number(row.kinds?.triple ?? 0);
    for (const s of (row.samples ?? [])) if (s?.o != null) samples.push(s.o);
  }
  return { shape: shapeOf({ n, iris, triples: triple }), literal, iris, triple, n, samples };
}

function _objectMismatch(pred, okind, shape, sample) {
  if (!okind || okind === 'var' || shape === 'none' || shape === 'mixed' || shape === 'unknown') return null;
  if (okind === 'literal' && (shape === 'iri' || shape === 'triple')) {
    const sug = _sampleObject(sample);
    return shape === 'iri'
      ? `${pred} takes an IRI${sug ? ` (e.g. ${sug})` : ''}, not a quoted string — filter against the prefixed form.`
      : `${pred} takes an RDF 1.2 triple term, not a quoted string.`;
  }
  if (okind === 'iri' && shape === 'literal') return `${pred} takes a quoted literal, not an IRI — filter against a quoted string.`;
  if (okind === 'iri' && shape === 'triple') return `${pred} takes an RDF 1.2 triple term, not an IRI.`;
  return null;
}

function _alternativeOnClass(prof, cls, value) {
  const needle = String(value).toLowerCase();
  let best = null;
  for (const [pred, classes] of Object.entries(prof ?? {})) {
    const row = classes?.[cls];
    if (!row || Number(row.kinds?.iri ?? 0) === 0) continue;
    for (const s of (row.samples ?? [])) {
      const obj = _sampleObject(s?.o);
      if (!obj) continue;
      const tail = obj.slice(Math.max(obj.lastIndexOf('/'), obj.lastIndexOf(':')) + 1).toLowerCase();
      if (tail !== needle) continue;
      const score = Number(row.triples ?? 0);
      if (!best || score > best.score) best = { pred, object: obj, score };
    }
  }
  return best;
}

/**
 * #2577 — THE MISLEADING ZERO. A concept's definition is stored only as a CLAIM: an Assertion whose rdf:reifies object
 * is the triple term <<( concept:x skos:definition "..." )>>. The plain triple is never asserted, so the direct question
 * answers zero while a claim holds the answer. The snapshot's `reifiedPredicates` (scripts/predicate-profiles.py)
 * counts, per predicate, the live claims holding it and the plain triples stating it. Only plainTriples === 0 proves
 * the pattern cannot match as written. Whether a claim exists for THIS subject is not checked here (no store query on
 * this path, #885), so the line says so, and the query it suggests answers that.
 */
function _reifiedOnly(pred, reified) {
  if (!reified || typeof reified !== 'object') return null;
  const full = /^<([^>]*)>$/.exec(pred)?.[1];
  for (const [name, row] of Object.entries(reified)) {
    if (!row || Number(row.plainTriples ?? 1) !== 0 || !(Number(row.claims) > 0)) continue;
    if (name === pred || (full && row.iri === full)) return { name, claims: Number(row.claims) };
  }
  return null;
}

function _claimsLine(t, hit, measuredAt) {
  // the caller's own named nodes stay in the suggestion, at the end they were named in (after an inverse path is read
  // forward, by _triple): dropping one sends the seat from one misleading answer to another
  const subjectFilter = (_SUBJECT_KINDS.var.test(t.s) ? '' : ` FILTER(SUBJECT(?t) = ${t.s})`)
    + (_SUBJECT_KINDS.var.test(t.o) ? '' : ` FILTER(OBJECT(?t) = ${t.o})`);
  const claims = hit.claims === 1 ? '1 claim held it' : `${hit.claims} claims held it`;
  // a count from a snapshot, not from now (review of 5d9b00a3): the line says when it was measured
  const when = measuredAt ? `the predicate profile measured at ${measuredAt}` : 'the predicate profile (no measurement time recorded)';
  return `${t.p}: ${when} found no plain triple stating it, while ${claims}, each inside an RDF 1.2 triple term on a `
    + 'scrum:Assertion (rdf:reifies), so this zero does not mean nothing is stored. Ask through the claim: '
    + `\`SELECT ?claim ?status ?s ?o WHERE { ?claim rdf:reifies ?t . FILTER(PREDICATE(?t) = ${t.p})${subjectFilter} `
    + 'OPTIONAL { ?claim scrum:status ?status } BIND(SUBJECT(?t) AS ?s) BIND(OBJECT(?t) AS ?o) }`. '
    + (t.path === 'oneOrMore' ? 'It follows one step only, not the whole path. ' : '')
    + 'What comes back are claims, not confirmed facts: scrum:status says who stands behind each one '
    + '(machine-consolidated means a model wrote it and no person has confirmed it). '
    + 'Whether a claim exists for these nodes was not checked; that query answers it.';
}

const _RDF_TYPE_IRI = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>';
const _isType = (p) => p === 'a' || p === 'rdf:type' || p === _RDF_TYPE_IRI;
const _isPrefLabel = (p) => p === 'skos:prefLabel' || p === '<http://www.w3.org/2004/02/skos/core#prefLabel>';
const _isSkosConcept = (o) => o === 'skos:Concept' || o === '<http://www.w3.org/2004/02/skos/core#Concept>';
const _measured = (measuredAt) => (measuredAt ? `the predicate profile measured at ${measuredAt}` : 'the predicate profile (no measurement time recorded)');

/**
 * #2597 — THE CONCEPT ZEROS. A concept is a `concept/…` IRI. Most are named only inside claims (the subject of an
 * rdf:reifies triple term); some also carry a plain `a schema:DefinedTerm`. None is typed skos:Concept and none has a
 * skos:prefLabel, so `?c a skos:Concept` and `?c skos:prefLabel ?l` both answer nothing. The snapshot's `concepts`
 * (scripts/predicate-profiles.py) holds the counts that prove it, plain and claimed together; a snapshot without it
 * claims nothing.
 */
function _conceptsKnown(concepts) {
  return concepts && typeof concepts === 'object' && Number(concepts.inClaims) > 0 && typeof concepts.prefix === 'string';
}

function _conceptCountQuery(concepts) {
  return `SELECT (COUNT(DISTINCT ?c) AS ?n) WHERE { ?claim rdf:reifies ?t . BIND(SUBJECT(?t) AS ?c) `
    + `FILTER(STRSTARTS(STR(?c), "${concepts.prefix}")) }`;
}

function _conceptTypeLine(t, concepts, measuredAt) {
  if (!_isSkosConcept(t.o) || !_conceptsKnown(concepts) || Number(concepts.skosConceptTyped ?? 1) !== 0) return null;
  const typed = Object.entries(concepts.typedPlain ?? {}).filter(([, n]) => Number(n) > 0)
    .map(([cls, n]) => `${n} of them also carry a plain a ${cls}`);
  return `skos:Concept: by ${_measured(measuredAt)}, no node is typed skos:Concept, plain or inside a claim, so this zero `
    + `does not mean there are no concepts. The graph's concepts are ${concepts.prefix}… IRIs: ${concepts.inClaims} concepts `
    + `are named in live claims, as the subject of an RDF 1.2 triple term on a scrum:Assertion (rdf:reifies)`
    + (typed.length ? `; ${typed.join('; ')}` : '') + '. '
    + `Count them through the claims: \`${_conceptCountQuery(concepts)}\`. To list them, start it with SELECT DISTINCT ?c instead, and add a LIMIT.`;
}

function _prefLabelLine(concepts, measuredAt) {
  if (!_conceptsKnown(concepts) || Number(concepts.prefLabel ?? 1) !== 0) return null;
  return `skos:prefLabel: by ${_measured(measuredAt)}, no skos:prefLabel is stored, plain or inside a claim. A concept's name is `
    + `the end of its IRI with hyphens read as spaces (${concepts.prefix}daily-scrum is "daily scrum"); other names for it are `
    + 'skos:altLabel claims, reached through rdf:reifies like any claim.';
}

/**
 * #2597 — a COUNT that answers 0 is one row, not an empty answer, so the zero path never saw it. It is a zero when the
 * query projects a COUNT, has no GROUP BY (a grouped zero is simply absent), and its one row holds only zeros.
 */
export function isZeroCountAnswer(sparql, result) {
  if (typeof sparql !== 'string' || !result || result.ask !== undefined) return false;
  if (result.returned !== 1 || !Array.isArray(result.rows) || result.rows.length !== 1) return false;
  const head = sparql.slice(0, Math.max(0, sparql.indexOf('{')));
  if (!/\bCOUNT\s*\(/i.test(head) || /\bGROUP\s+BY\b/i.test(sparql)) return false;
  const vals = Object.values(result.rows[0] ?? {});
  return vals.length > 0 && vals.every((v) => /^0+(?:\.0+)?$/.test(String(v?.value ?? v)));
}

function _explainBranch(triples, prof, reified, measuredAt, concepts) {
  const classesByVar = new Map();
  for (const t of triples) {
    if (_isType(t.p) && _SUBJECT_KINDS.var.test(t.s) && _SUBJECT_KINDS.pref.test(t.o)) {
      if (!classesByVar.has(t.s)) classesByVar.set(t.s, []);
      classesByVar.get(t.s).push(t.o);
    }
  }
  const lines = [];
  const seen = new Set();
  const add = (line) => { if (line && !seen.has(line)) { seen.add(line); lines.push(line); } };

  for (const t of triples) {
    for (const term of [t.s, t.p, t.o]) { const why = _iriWhy(term); if (why) add(why); }
    if (t.p === 'scrum:shortId') add(_SHORTID_HINT);
    if (_isType(t.p)) { add(_conceptTypeLine(t, concepts, measuredAt)); add(_postTypeHint(t.o)); continue; }
    if (_isPrefLabel(t.p)) {
      const line = _prefLabelLine(concepts, measuredAt);
      if (line) { add(line); continue; }
    }
    const hit = _reifiedOnly(t.p, reified);
    if (hit) { add(_claimsLine(t, hit, measuredAt)); continue; }
    const classes = prof[t.p];
    if (!classes) continue;
    const declared = classesByVar.get(t.s) ?? null;
    const cls = declared && declared.length ? declared[0] : null;
    const okind = _kindOf(t.o);

    if (cls) {
      const row = classes[cls];
      if (!row) {
        const others = Object.entries(classes)
          .sort((a, b) => Number(b[1].triples ?? 0) - Number(a[1].triples ?? 0))
          .map(([c]) => c);
        let line = `no ${cls} has ever had ${t.p} — it occurs on ${others.join(', ')}.`;
        if (okind === 'literal') {
          const alt = _alternativeOnClass(prof, cls, _literalValue(t.o));
          if (alt) line += ` For a ${cls}, use ${alt.pred} ${alt.object} (an IRI, not a quoted string).`;
        }
        add(line);
      } else {
        const shape = shapeOf({ n: Number(row.triples ?? 0), iris: Number(row.kinds?.iri ?? 0), triples: Number(row.kinds?.triple ?? 0) });
        add(_objectMismatch(t.p, okind, shape, (row.samples ?? [])[0]?.o));
      }
    } else {
      const agg = _aggregateShape(classes);
      add(_objectMismatch(t.p, okind, agg.shape, agg.samples[0]));
    }
  }
  return lines;
}

/**
 * Explain a zero-row SELECT from the profile snapshot. Returns a string or null.
 * Never queries a store: the snapshot already holds every fact it cites.
 * Every UNION branch must carry a proven mismatch; one clean branch means the
 * zero may come from a valid pattern, so nothing is claimed.
 */
export function explainZero(sparql, snapshot) {
  const prof = snapshot?.predicates;
  if (!prof || typeof prof !== 'object') return null;
  const branches = _branchesOf(sparql);
  if (!branches.length) return null;
  const out = []; const seen = new Set();
  for (const triples of branches) {
    const lines = _explainBranch(triples, prof, snapshot.reifiedPredicates, snapshot.measuredAt, snapshot.concepts);
    if (!lines.length) return null;
    for (const line of lines) if (!seen.has(line)) { seen.add(line); out.push(line); }
  }
  return out.length ? out.join(' ') : null;
}
