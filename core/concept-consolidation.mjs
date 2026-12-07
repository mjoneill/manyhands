/**
 * #2278 GRAPH mode: the consolidation pass that runs AFTER an extraction is published and joins a source's concepts to the
 * rest of the graph. This module is its deterministic tier (steps 0 and 2 of the card's design): no model, no graph writes.
 *
 * Why folding and head terms, never a frequency floor (measured on 7 extracted sources, 5,871 concepts, against 35 concepts
 * the agents guide teaches): 28/35 exist as a concept once a leading article and a plural are folded, and 33/35 exist
 * exactly or inside a longer phrase-concept, because every claim's subject and object is minted as a concept
 * (`the-task-ledger-containing-facts-guesses-and-plan`). A ">= 2 mentions" floor would keep only 20/35: a source names a
 * term of art once and moves on. Deciding which candidates ARE terms of art is the model step, not this one.
 *
 * Nothing here rewrites a concept IRI (`conceptIri` is untouched: changing its slug rule would split every concept already
 * in the graph). Folded slugs are a comparison space; what the pass writes later are aliases and relations ON TOP.
 */
const CONCEPT = 'https://scrumboard.local/concept/';
const ARTICLES = new Set(['the', 'a', 'an']);
/** A head-term search looks at sub-slugs of at most this many words. */
export const HEAD_TERM_MAX_WORDS = 5;

/** Fold one word's plural: -ies → -y, a final -s dropped, except -ss/-us/-is ("class", "status", "analysis"). */
function foldWord(w) {
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 3 && w.endsWith('s') && !/(ss|us|is)$/.test(w)) return w.slice(0, -1);
  return w;
}

/** Strip ONE leading article (never the whole slug) and fold the LAST word's plural. An encoded slug passes through. */
export function foldSlug(slug) {
  const s = String(slug);
  if (s.includes('%')) return s;
  const words = s.split('-').filter(Boolean);
  // "a-b-test" is A/B test: an 'a' before a single LETTER is a letter itself, not an article ("the-5-step-plan" still strips)
  if (words.length > 1 && ARTICLES.has(words[0]) && !/^[a-z]$/.test(words[1])) words.shift();
  if (words.length) words[words.length - 1] = foldWord(words[words.length - 1]);
  return words.join('-');
}

/** A concept IRI, or a free name such as a card keyword, as a folded slug: one comparison space for both. */
export function slugOf(iriOrName) {
  const v = String(iriOrName);
  if (v.startsWith(CONCEPT)) return foldSlug(v.slice(CONCEPT.length));
  return foldSlug(v.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''));
}

/**
 * The longest sub-slugs of a phrase-concept (3+ words once folded) that stand alone as a concept in `known`, without
 * overlap, longest first then left to right. A two-word slug is itself the term, so nothing is cut from it. Each sub-slug is
 * folded before matching, so `tool-descriptions` inside a phrase finds `tool-description`.
 */
export function headTerms(phrase, known) {
  const words = foldSlug(phrase).split('-').filter(Boolean);
  if (words.length < 3) return [];
  const taken = new Array(words.length).fill(false); const out = [];
  for (let n = Math.min(HEAD_TERM_MAX_WORDS, words.length - 1); n >= 1; n -= 1) {
    for (let i = 0; i + n <= words.length; i += 1) {
      if (taken.slice(i, i + n).some(Boolean)) continue;
      const sub = foldSlug(words.slice(i, i + n).join('-'));
      if (known.has(sub)) { out.push(sub); for (let k = i; k < i + n; k += 1) taken[k] = true; }
    }
  }
  return out;
}

/** Per source: its folded concept slugs plus the head terms cut from them, where "known" is every folded slug of ANY source. */
export function candidateTerms(sources) {
  const folded = Object.fromEntries(Object.entries(sources).map(([s, iris]) => [s, new Set(iris.map(slugOf))]));
  const known = new Set(Object.values(folded).flatMap((set) => [...set]));
  return Object.fromEntries(Object.entries(folded).map(([s, set]) => {
    const out = new Set(set);
    for (const slug of set) for (const h of headTerms(slug, known)) out.add(h);
    return [s, out];
  }));
}

/** Original slugs that fold to one slug, across all sources: the aliases step 2 records. A slug alone forms no group. */
export function aliasGroups(sources) {
  const groups = {};
  for (const iris of Object.values(sources)) {
    for (const iri of iris) {
      const raw = String(iri).startsWith(CONCEPT) ? String(iri).slice(CONCEPT.length) : String(iri);
      (groups[foldSlug(raw)] ??= new Set()).add(raw);
    }
  }
  return Object.fromEntries(Object.entries(groups).filter(([, set]) => set.size > 1));
}

/**
 * The card's measure: a source's selected concept is CONNECTED if its folded slug is selected in ANOTHER source or is a
 * card keyword. Appearing twice in its own source connects nothing.
 */
export function connectedShare(selected, cardKeywords = []) {
  const kw = new Set(cardKeywords.map(slugOf));
  const perSource = {}; let connected = 0; let total = 0;
  for (const [s, set] of Object.entries(selected)) {
    let c = 0;
    for (const slug of set) {
      if (kw.has(slug) || Object.entries(selected).some(([t, other]) => t !== s && other.has(slug))) c += 1;
    }
    perSource[s] = { connected: c, total: set.size }; connected += c; total += set.size;
  }
  return { perSource, connected, total, share: total ? connected / total : 0 };
}
