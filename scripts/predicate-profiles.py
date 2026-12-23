#!/usr/bin/env python3
"""
predicate-profiles.py — #2362 slice 1: the precomputed predicate-profile snapshot.

For every (subject class, scrum:/schema: predicate) pair in use, record (from the LIVE graph store, read-only):
  - triple count per pair  (status on Assertion is a different shape than status on Blocker — 0215c01c)
  - object kind(s) with counts
  - two real example triples
  - how many graph-query log rows name the predicate

Precedent: GET /api/predicates?shapes=1 (#1645) is the LIVE census but is broken by #1846
(a reifier triple-term crashes the shapes walk for every predicate). This script is the offline
(read-only store walk) snapshot that sidesteps the bug and feeds the zero-explainer.

Design rules (a329fd89):
  - reads a PRECOMPUTED snapshot; never runs on graph_query's hot path (#885)
  - a query is a query: unattributed rows count too
  - output is the machine profile the drafts stand on; definitions come AFTER
  - the snapshot is the PRODUCER for the served surface /api/predicates?shapes=1
    (#1645), one fact one home (9f3f7c06): it carries measuredAt + commitSeq,
    the endpoint serves it with both, and the live per-request census goes away.

The snapshot is written under the board's state dir ($SCRUM_DATA_DIR, never /tmp):
  $SCRUM_DATA_DIR/predicate-profiles.json
  (the endpoint reads the same path; SCRUM_PREDICATE_PROFILES_FILE overrides both).
  SCRUM_DATA_DIR is REQUIRED — the script exits with its NAME when it is missing.

Usage (paths are examples — pass the live ones as arguments):
  <executor-venv>/bin/python scripts/predicate-profiles.py \
      --store <graph-data>/store-<...> \
      --query-log <path>/graph-query-log.jsonl \
      --out $SCRUM_DATA_DIR/predicate-profiles.json

Runs off the live store path stably (store opened read-only); pure over the store
in ONE pass so it is O(quads), like vocabularyDrift (#1645 precedent). The JSON
snapshot is what the future zero-explainer serves — statically.
"""
import argparse, datetime, json, re, sys, os
from collections import Counter, defaultdict
from urllib.parse import urlparse

# The board's state dir (SCRUM_DATA_DIR) is REQUIRED, never /tmp and never a
# hard-coded private path (9f3f7c06: state dir with measuredAt + commitSeq).

# Commit marker graph: the store's own epoch:commitSeq (Q_POSITION, core/logborn-unit.mjs)
BOOKKEEPING = '<urn:scrum:bookkeeping:executor>'
MARKER = '<urn:ex:dataset>'
Q_POSITION = f'SELECT ?e ?seq WHERE {{ GRAPH {BOOKKEEPING} {{ {MARKER} <urn:ex:epoch> ?e ; <urn:ex:commitSeq> ?seq }} }}'

def write_snapshot(out_path, payload):
    """Write the snapshot atomically: temp in the same dir, fsync, os.replace.
    The endpoint reads this path on every ?shapes=1 request; a direct write that
    was interrupted or read mid-write would surface as PROFILE_UNREADABLE (503)
    to a live query. os.replace is atomic on POSIX, so readers see old or new,
    never a partial file."""
    out_dir = os.path.dirname(os.path.abspath(out_path))
    os.makedirs(out_dir, exist_ok=True)
    tmp = out_path + '.tmp'
    try:
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(payload, f, indent=1, sort_keys=True)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, out_path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def main():
    data_dir = os.environ.get('SCRUM_DATA_DIR')
    if not data_dir:
        print('predicate-profiles: missing SCRUM_DATA_DIR (its NAME, not its value)', file=sys.stderr)
        sys.exit(2)
    ap = argparse.ArgumentParser()
    ap.add_argument('--store', required=True)
    ap.add_argument('--query-log', required=True)
    ap.add_argument('--out', required=False, default=None)
    args = ap.parse_args()
    out_path = args.out or os.path.join(data_dir, 'predicate-profiles.json')

    import pyoxigraph as px
    store = px.Store.read_only(args.store)
    if not store:
        sys.exit('REFUSED: store could not be opened read-only')

    # measuredAt + commitSeq the endpoint serves with the profile (9f3f7c06)
    measured_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
    commit_seq = None
    try:
        rows = list(store.query(Q_POSITION))
        if len(rows) == 1:
            commit_seq = f"{rows[0][0].value}:{rows[0][1].value}"
    except Exception:
        pass  # a missing marker must not kill the profile; commit_seq stays None and the snapshot says so

    # one pass: per predicate -> {subjectTypes, objectKinds, samples, n}; plus subject -> type index
    prof = defaultdict(lambda: {'subjectTypes': Counter(), 'objectKinds': Counter(), 'kinds': Counter(), 'samples': [], 'n': 0})
    stype = {}
    RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'

    def short(v):
        s = v.value if hasattr(v, 'value') else str(v)
        for prefix, tag in (('http://www.w3.org/ns/prov#', 'prov:'), ('https://schema.org/', 'schema:'), ('http://schema.org/', 'schema:'), ('http://www.w3.org/2000/01/rdf-schema#', 'rdfs:'), ('http://www.w3.org/1999/02/22-rdf-syntax-ns#', 'rdf:'), ('https://scrumboard.local/ns#', 'scrum:'), ('https://scrumboard.local/scrum/', 'scrum:'), ('https://scrumboard.local/schema/', 'schema:'), ('http://www.w3.org/2004/02/skos/core#', 'skos:')):
            if s.startswith(prefix):
                return tag + s[len(prefix):]
        if 'scrumboard.local/' in s:
            i = s.find('scrumboard.local/')
            return s[i + len('scrumboard.local/'):]
        return s

    def typeOf(subj):
        ts = [short(t) for t in stype.get(subj, [])]
        out = [t for t in ts if t.startswith('scrum:') or t.startswith('schema:') or t.startswith('prov:')]
        return out or ['(unknown-subject)']

    # pass 1: subject -> types index (every rdf:type, not just the first); pass 2: (class, predicate) profiles
    # BOTH passes read ONLY the default graph — the store itself skips the named
    # graphs (<urn:scrum:bookkeeping:...> internals graph_query cannot see, #1638,
    # 2a19cd6d; 98c07859: pass graph_name so pyoxigraph does the
    # skipping instead of walking 2.42M quads and discarding each in Python).

    # RDF 1.2 triple terms are a third object kind (#1846: a reifier object crashed
    # the shapes walk). pyoxigraph exposes them as px.Triple.
    def obj_kind(o):
        if isinstance(o, px.NamedNode):
            return 'iri'
        if isinstance(o, px.Literal):
            return 'literal'
        if isinstance(o, px.Triple):
            return 'triple'
        return 'other'

    for q in store.quads_for_pattern(None, None, None, graph_name=px.DefaultGraph()):
        if q.predicate.value == RDF_TYPE:
            stype.setdefault(q.subject.value, []).append(q.object)
    # #2577 — a predicate held only inside a live claim (rdf:reifies <<( s p o )>>) and never stated as a plain triple
    # answers a direct question with a misleading zero. Count both, for every namespace, so the zero-explainer can say
    # so. scrum:withdrawnReifies is deliberately not counted: a withdrawn claim holds nothing.
    RDF_REIFIES = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies'
    plain = Counter()
    reified = {}
    # #2597 — a concept (a CONCEPT_PREFIX IRI) is mostly named only inside claims, and is never typed skos:Concept or
    # given a skos:prefLabel, so `?c a skos:Concept` and `?c skos:prefLabel ?l` answer nothing. Measure what proves
    # it: the concepts live claims name, the plain types concepts carry, and skos:Concept / skos:prefLabel uses, plain
    # and claimed together.
    CONCEPT_PREFIX = 'https://scrumboard.local/concept/'
    SKOS_CONCEPT = 'http://www.w3.org/2004/02/skos/core#Concept'
    SKOS_PREFLABEL = 'http://www.w3.org/2004/02/skos/core#prefLabel'
    concept_subjects = set()
    concept_types = Counter()
    skos_concept_typed = 0
    pref_label = 0

    def concept_uses(subj, pred, obj):
        nonlocal skos_concept_typed, pref_label
        if pred.value == RDF_TYPE and isinstance(obj, px.NamedNode) and obj.value == SKOS_CONCEPT:
            skos_concept_typed += 1
        if pred.value == SKOS_PREFLABEL:
            pref_label += 1

    for q in store.quads_for_pattern(None, None, None, graph_name=px.DefaultGraph()):
        plain[q.predicate.value] += 1
        concept_uses(q.subject, q.predicate, q.object)
        if q.predicate.value == RDF_TYPE and isinstance(q.subject, px.NamedNode) and q.subject.value.startswith(CONCEPT_PREFIX):
            concept_types[short(q.object)] += 1
        if q.predicate.value == RDF_REIFIES and isinstance(q.object, px.Triple):
            inner = q.object.predicate.value
            row = reified.setdefault(inner, {'iri': inner, 'claims': 0})
            row['claims'] += 1
            t = q.object
            concept_uses(t.subject, t.predicate, t.object)
            if isinstance(t.subject, px.NamedNode) and t.subject.value.startswith(CONCEPT_PREFIX):
                concept_subjects.add(t.subject.value)
        p = short(q.predicate)
        if not (p.startswith('scrum:') or p.startswith('schema:')):
            continue
        for t in typeOf(q.subject.value):
            key = (t, p)
            row = prof[key]
            row['n'] += 1
            row['kinds'][obj_kind(q.object)] += 1
            if len(row['samples']) < 2:
                row['samples'].append({
                    's': short(q.subject)[:120],
                    'p': p,
                    'o': short(q.object)[:120],
                })
            # object kind BY PREFIX: what an IRI-themed query would type
            ot = short(q.object)
            if ot.startswith('scrum:') or ot.startswith('schema:') or ot.startswith('prov:'):
                row['objectKinds'][ot] += 1

    # query-log counts: every row counts, attributed or not
    log = Counter()
    try:
        with open(args.query_log, encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    d = json.loads(line)
                except Exception:
                    continue
                qtext = d.get('query') or d.get('q') or d.get('text') or ''
                for m in re.findall(r'(?:scrum|schema|prov):[A-Za-z0-9_]+', qtext):
                    log[m] += 1
    except FileNotFoundError:
        print(f'WARN: query log not found at {args.query_log}', file=sys.stderr)

    out = {}
    for (cls, pred), row in sorted(prof.items(), key=lambda kv: -kv[1]['n']):
        out.setdefault(pred, {})[cls] = {
            'triples': row['n'],
            'kinds': dict(row['kinds']),
            'objectKinds': dict(row['objectKinds'].most_common(6)),
            'samples': row['samples'],
            'queryCount': log[pred],
        }
    write_snapshot(out_path, {
        'measuredAt': measured_at,
        'commitSeq': commit_seq,
        'predicates': out,
        'reifiedPredicates': {short(px.NamedNode(iri)): {**row, 'plainTriples': plain[iri]} for iri, row in sorted(reified.items())},
        'concepts': {
            'prefix': CONCEPT_PREFIX,
            'inClaims': len(concept_subjects),
            'typedPlain': dict(sorted(concept_types.items())),
            'skosConceptTyped': skos_concept_typed,
            'prefLabel': pref_label,
        },
    })
    print(f'wrote {len(out)} predicate profiles ({sum(len(v) for v in out.values())} class-predicate rows) to {out_path}')
    print(f'  measuredAt={measured_at} commitSeq={commit_seq}')

if __name__ == '__main__':
    main()
