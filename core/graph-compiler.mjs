/**
 * #1558 slice — the D2 write compiler (#1565 D2 v1; proofs pre-registered in
 * scrum-board diagnostics/slice-1558-measurement/PREREG-D2-COMPILER-PROOFS.md,
 * amendments A0–A5).
 *
 * An INTENTION becomes ONE guarded `DELETE/INSERT … WHERE` (multi-operation
 * requests are forbidden). Three guard categories, enforced statically:
 *
 *   DOMAIN   every domain triple carries a ?d_ variable, and every ?d_ variable
 *            is `IF(BOUND(?ok), x, ?u)`: bound only when the duplicate guard AND
 *            every precondition pass (?ok is bound only inside the OPTIONAL that
 *            holds them all).
 *   NEW-OP   the receipt and the commit-marker bump carry an ?n_ / ?s variable,
 *            bound whenever the duplicate guard passes, so a PRECONDITION_FAILED
 *            receipt still enters the commit sequence.
 *   REPLAY   the duplicate guard is a top-level FILTER: an existing receipt for
 *            the opId leaves NO solution, so nothing at all is written.
 *
 * Template triples use only IRIs and variables (no literals), one per line, so
 * the static checker can read the categories back from the TEXT by its own
 * rules (subject + predicate), never from labels the compiler chose (A2 #2).
 *
 * Kinds: correction, assertion (binding or a non-binding observation), and the
 * trial-seeding kinds grant and rule.
 *
 * Literal domain (A5): IRIs, plain and language-tagged strings, xsd:boolean,
 * xsd:integer and xsd:dateTime with Z. The compiler OWNS their canonical forms;
 * anything else is a pre-dispatch REJECTED.
 */
import { createHash } from 'node:crypto';
import * as RF from './refusal-record.mjs';   // #1762 S2 — the refusal registries, shared with the builder
import { EX, NS, RECEIPT_PREDICATES, MARKER_SUBJECT, MARKER_PREDICATES, LG, LG_NS, lgMetaPredicate, BK, BOOKKEEPING_PREDICATES, isBookkeeping, POSTSEQ_TERMS, ORIGIN_TERMS, PT, PRIVATE_TEXT_PREDICATES, isPrivateText, MAX_CUT_LINKS } from './graph-vocab.mjs';
import { reserveOpId as _reserveOpId, canonReservationBatch as _canonReservationBatch, reserveDigestBody as _reserveDigestBody, canonAnnouncementDraft } from './postseq-reserve.mjs';
import { announcePostId, opIdFor as announceOpIdFor, postCreateIntention as announcePostCreateIntention } from './announce-outbox.mjs';
import { CRI, cardNames, jsonDigest, namesListOf } from './card-ref-index.mjs';   // #1744 — the derived card reference index
import { isOpenDelivery, IN_TURN_STATES } from './delivery.mjs';   // #2380 — the open marker is the drain rule, computed in ONE place
const IN_TURN = new Set(IN_TURN_STATES);   // #1776 — the in-turn marker's rule: the latest step's state, nothing else
import { ENTRY_FAULTS } from './cut-entries.mjs';   // #1438 — the rules an entry can break, as fixed codes
import { sameWords } from './passage-match.mjs';   // #2589 — the writer holds a statement span to the exact same source words

export const DIGEST_V = 1;
/** The literal canonicalization policy (A5). Bound into every digest; bump it if a canonical form changes. */
export const CANON_V = 'slice-a5-1';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
export const SUPPORTED_DATATYPES = Object.freeze([`${XSD}boolean`, `${XSD}integer`, `${XSD}dateTime`]);

export class ValidationError extends Error {
  constructor(reason) { super(reason); this.reason = reason; }
}
const fail = (r) => { throw new ValidationError(r); };

// ---------- terms ----------

const IRI_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s<>"{}|^`\\]+$/;
export function checkIri(v, what) {
  if (typeof v !== 'string' || !IRI_RE.test(v)) fail(`${what}: not an absolute IRI: ${JSON.stringify(v)}`);
  if (v.startsWith('_:')) fail(`${what}: blank nodes are forbidden in intentions`);
  return v;
}
const ref = (v) => `<${v}>`;

function canonInteger(lex) {
  const m = /^\s*([+-]?)0*(\d+)\s*$/.exec(lex);
  if (!m) fail(`not an xsd:integer: ${JSON.stringify(lex)}`);
  const digits = m[2];
  return (m[1] === '-' && digits !== '0') ? `-${digits}` : digits;
}
function canonBoolean(lex) {
  const t = String(lex).trim();
  if (t === 'true' || t === '1') return 'true';
  if (t === 'false' || t === '0') return 'false';
  fail(`not an xsd:boolean: ${JSON.stringify(lex)}`);
}
function canonDateTime(lex) {
  const m = /^(\d{4,}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?Z$/.exec(String(lex).trim());
  if (!m) fail(`xsd:dateTime must carry an explicit Z (no offset, no missing timezone): ${JSON.stringify(lex)}`);
  const frac = (m[2] || '').replace(/0+$/, '');
  return `${m[1]}${frac === '.' ? '' : frac}Z`;
}

/** A term {type:'uri'|'literal', value, datatype?, lang?} → canonical N-Triples term text. */
export function canonTerm(t, what = 'term') {
  if (!t || typeof t !== 'object') fail(`${what}: missing term`);
  if (t.type === 'bnode') fail(`${what}: blank nodes are forbidden in intentions`);
  if (t.type === 'uri') return ref(checkIri(t.value, what));
  if (t.type !== 'literal') fail(`${what}: unknown term type ${JSON.stringify(t.type)}`);
  if (typeof t.value !== 'string') fail(`${what}: literal value must be a string (no JS numbers)`);
  if (t.lang != null && t.datatype != null) fail(`${what}: a literal cannot carry both a language tag and a datatype`);
  if (t.lang != null) {
    if (!/^[a-zA-Z]+(-[a-zA-Z0-9]+)*$/.test(t.lang)) fail(`${what}: bad language tag`);
    return `${JSON.stringify(t.value)}@${t.lang.toLowerCase()}`;
  }
  if (t.datatype == null || t.datatype === `${XSD}string`) return JSON.stringify(t.value);
  if (t.datatype === `${XSD}integer`) return `"${canonInteger(t.value)}"^^<${XSD}integer>`;
  if (t.datatype === `${XSD}boolean`) return `"${canonBoolean(t.value)}"^^<${XSD}boolean>`;
  if (t.datatype === `${XSD}dateTime`) return `"${canonDateTime(t.value)}"^^<${XSD}dateTime>`;
  fail(`${what}: unsupported datatype ${t.datatype} (slice literal domain, A5)`);
}

const intLit = (n, what) => {
  const s = typeof n === 'number' ? (Number.isSafeInteger(n) ? String(n) : fail(`${what}: unsafe integer`)) : n;
  if (typeof s !== 'string') fail(`${what}: integer required`);
  const c = canonInteger(s);
  if (c.startsWith('-')) fail(`${what}: must be >= 0`);
  return c;
};

// ---------- validation + digest ----------

const KINDS = ['correction', 'assertion', 'grant', 'rule'];
const FIELDS = {
  correction: ['kind', 'opId', 'actor', 'targets', 'newAssertion', 'authority', 'evidence'],
  assertion: ['kind', 'opId', 'actor', 'targets', 'newAssertion', 'authority', 'evidence'],
  grant: ['kind', 'opId', 'actor', 'grant', 'evidence'],
  rule: ['kind', 'opId', 'actor', 'rule', 'evidence'],
};
const bool = (v, what, dflt) => (v === undefined ? dflt : (typeof v === 'boolean' ? v : fail(`${what} must be a boolean`)));

function canonAuthority(a) {
  return {
    grant: checkIri(a.grant, 'authority.grant'),
    grantRev: intLit(a.grantRev, 'authority.grantRev'),
    rule: checkIri(a.rule, 'authority.rule'),
    ruleRev: intLit(a.ruleRev, 'authority.ruleRev'),
  };
}

/**
 * Validate an intention and return its canonical form. Throws ValidationError
 * (→ REJECTED, return-only, no receipt, no opId reserved).
 *
 * Kinds: correction (retires ≥1 binding target; authority with mayRetire),
 * assertion (binding needs an authority; a NON-binding observation needs none —
 * if one is given it is checked and bound), grant and rule (trial seeding; the
 * only precondition is a fresh IRI — WHO may create them is unchecked, #1559).
 */
export function canonicalize(intention) {
  const i = intention || {};
  if (typeof i.kind === 'string' && LG_KINDS.includes(i.kind)) return canonicalizeLg(i); // #1562
  if (POSTSEQ_KINDS.includes(i.kind)) return canonicalizePostseqReserve(i);   // #1629 slice 1
  if (i.kind === SETTLE_KIND) return canonicalizeSettle(i);   // #1629 slice 3
  if (RECORD_KINDS.includes(i.kind)) return canonicalizeRecord(i);   // #1561 — the log-born unit's kinds
  if (!KINDS.includes(i.kind)) fail(`kind must be one of ${[...KINDS, ...RECORD_KINDS, ...LG_KINDS, ...POSTSEQ_KINDS, SETTLE_KIND].join(', ')}`);
  for (const k of Object.keys(i)) if (!FIELDS[i.kind].includes(k)) fail(`unknown field ${k} for kind ${i.kind}`);
  const opId = checkIri(i.opId, 'opId');
  if (!opId.startsWith(`${NS}op/`)) fail(`opId must be under ${NS}op/`);
  const actor = checkIri(i.actor, 'actor');
  const evidence = [...new Set((i.evidence || []).map((e, k) => checkIri(e, `evidence[${k}]`)))].sort();
  const base = { kind: i.kind, opId, actor, evidence, targets: [], newAssertion: null, authority: null, grant: null, rule: null };

  if (i.kind === 'grant') {
    const g = i.grant || {};
    const grant = {
      iri: checkIri(g.iri, 'grant.iri'),
      grantee: checkIri(g.grantee, 'grant.grantee'),
      scope: checkIri(g.scope, 'grant.scope'),
      mayRetire: bool(g.mayRetire, 'grant.mayRetire', false),
      rev: intLit(g.rev ?? '1', 'grant.rev'),
    };
    for (const k of Object.keys(g)) if (!['iri', 'grantee', 'scope', 'mayRetire', 'rev'].includes(k)) fail(`unknown field grant.${k}`);
    if (grant.iri === opId) fail('the grant IRI equals the opId');
    return { ...base, grant };
  }
  if (i.kind === 'rule') {
    const r = i.rule || {};
    for (const k of Object.keys(r)) if (k !== 'iri') fail(`unknown field rule.${k}`);
    const rule = { iri: checkIri(r.iri, 'rule.iri') };
    if (rule.iri === opId) fail('the rule IRI equals the opId');
    return { ...base, rule };
  }

  const targets = (i.targets || []).map((t, k) => ({
    iri: checkIri(t?.iri, `targets[${k}].iri`),
    expectedVersion: intLit(t?.expectedVersion, `targets[${k}].expectedVersion`),
  }));
  if (i.kind === 'correction' && targets.length === 0) fail('a correction retires at least one target');
  if (i.kind === 'assertion' && targets.length !== 0) fail('a plain assertion retires nothing');
  if (new Set(targets.map((t) => t.iri)).size !== targets.length) fail('duplicate target');
  targets.sort((a, b) => (a.iri < b.iri ? -1 : a.iri > b.iri ? 1 : 0));

  const n = i.newAssertion || {};
  for (const k of Object.keys(n)) if (!['iri', 'subject', 'predicate', 'value', 'scope', 'binding'].includes(k)) fail(`unknown field newAssertion.${k}`);
  const newA = {
    iri: checkIri(n.iri, 'newAssertion.iri'),
    subject: checkIri(n.subject, 'newAssertion.subject'),
    predicate: checkIri(n.predicate, 'newAssertion.predicate'),
    value: canonTerm(n.value, 'newAssertion.value'),
    scope: checkIri(n.scope, 'newAssertion.scope'),
    binding: bool(n.binding, 'newAssertion.binding', true),
  };
  if (i.kind === 'correction' && !newA.binding) fail('a correction must be binding');
  if (targets.some((t) => t.iri === newA.iri)) fail('self-retirement: the new assertion is also a target');
  if (newA.iri === opId) fail('the new assertion IRI equals the opId');

  let authority = null;
  if (i.authority != null) authority = canonAuthority(i.authority);
  else if (newA.binding) fail('a binding assertion needs an authority (grant + rule revisions)');
  return { ...base, targets, newAssertion: newA, authority };
}

/** The digest binds EVERY caller-controlled semantic input; nothing system-generated. */
export function digestOf(c) {
  if (c.lg) return digestLg(c); // #1562
  if (c.postseq) return digestPostseq(c);   // #1629 slice 1
  if (c.settle) return digestSettle(c);   // #1629 slice 3
  if (c.record) return recordDigest(c);   // #1561
  const lines = [`digestV ${DIGEST_V}`, `canonV ${CANON_V}`, `kind ${c.kind}`, `opId ${ref(c.opId)}`, `actor ${ref(c.actor)}`];
  if (c.grant) {
    lines.push(`grant.iri ${ref(c.grant.iri)}`, `grant.grantee ${ref(c.grant.grantee)}`, `grant.scope ${ref(c.grant.scope)}`,
      `grant.mayRetire ${c.grant.mayRetire}`, `grant.rev ${c.grant.rev}`);
  } else if (c.rule) {
    lines.push(`rule.iri ${ref(c.rule.iri)}`);
  } else {
    const N = c.newAssertion;
    lines.push(...c.targets.map((t) => `target ${ref(t.iri)} ${t.expectedVersion}`),
      `new ${ref(N.iri)}`, `new.subject ${ref(N.subject)}`, `new.predicate ${ref(N.predicate)}`,
      `new.value ${N.value}`, `new.scope ${ref(N.scope)}`, `new.binding ${N.binding}`,
      c.authority ? `grant ${ref(c.authority.grant)} ${c.authority.grantRev}` : 'grant none',
      c.authority ? `rule ${ref(c.authority.rule)} ${c.authority.ruleRev}` : 'rule none');
  }
  lines.push(...c.evidence.map((e) => `evidence ${ref(e)}`));
  return createHash('sha256').update(lines.join('\n') + '\n').digest('hex');
}

// ---------- compile ----------

const ok = (expr, v) => `  BIND(IF(BOUND(?ok), ${expr}, ?u) AS ?d_${v})`;
const nb = (expr, v) => `  BIND(${expr} AS ?n_${v})`;
// #1638 — a node is fresh only when it holds NO triples in EITHER graph: its domain triples live in the default graph,
// its bookkeeping (ver, recordedBy, entityJson, a receipt that named it as target) in the bookkeeping graph.
const inEither = (pattern) => `{ ${pattern} } UNION { GRAPH ${BK} { ${pattern} } }`;
const fresh = (iri) => [`    FILTER NOT EXISTS { ${inEither(`${iri} ?fp ?fo`)} }`, `    FILTER NOT EXISTS { ${inEither(`?fs ?fp2 ${iri}`)} }`];
// #1626 — fresh as a SUBJECT only: the node holds no triples, though other nodes may already point at it (an imported
// post that deliveries or model calls referenced before it reached the graph). Used by post.import only.
const freshSubject = (iri) => [`    FILTER NOT EXISTS { ${inEither(`${iri} ?fp ?fo`)} }`];

// #1638 — WHERE BOOKKEEPING LIVES. Every bookkeeping triple (isBookkeeping, core/graph-vocab.mjs) sits inside
// `GRAPH <BOOKKEEPING_GRAPH> { … }`, in the DELETE and INSERT templates and in every WHERE read of it; domain triples stay
// outside. Each update is still ONE request. staticCheck reads the graph of every template triple back from the TEXT.
/** The top of every guarded update's WHERE: the duplicate guard (a receipt for this opId) and the commit-marker read. */
const dupGuard = (OP) => [
  `  OPTIONAL { GRAPH ${BK} { ${OP} ${EX.digest} ?dup } }`,
  `  FILTER(!BOUND(?dup))`,
  `  GRAPH ${BK} { ${EX.dataset} ${EX.commitSeq} ?s . }`,
  `  BIND(?s + 1 AS ?s1)`,
];
/** Template lines (domain, then bookkeeping inside its GRAPH block) for one DELETE or INSERT. */
// #2657 — a third block: the private text graph (core/graph-vocab.mjs PT), present only when a write keeps or removes text
const named = (g, lines) => (lines.length ? [`  GRAPH ${g} {`, ...lines.map((l) => `  ${l}`), `  }`] : []);
const template = (domain, bk, pt = []) => [...domain, ...named(BK, bk), ...named(PT, pt)].join('\n');
const assemble = (del, bDel, ins, bIns, where, tDel = [], tIns = []) => `DELETE {\n${template(del, bDel, tDel)}\n}\nINSERT {\n${template(ins, bIns, tIns)}\n}\nWHERE {\n${where.join('\n')}\n}\n`;

/**
 * Compile a validated intention to ONE SPARQL update. Returns
 * { sparql, digest, canonical }. Throws ValidationError.
 */
export function compile(intention) {
  const c = canonicalize(intention);
  if (c.lg) return compileLg(c, digestOf(c)); // #1562: same template, same staticCheck
  if (c.postseq) return compilePostseqReserve(c, digestOf(c));   // #1629 slice 1: same template, same staticCheck
  if (c.settle) return compileSettle(c, digestOf(c));   // #1629 slice 3: same template, same staticCheck
  if (c.record) return compileRecord(c);   // #1561
  const digest = digestOf(c);
  const OP = ref(c.opId);

  const del = [];
  const ins = [];
  const where = [];
  const pre = [];
  const dBinds = [];
  const nBinds = [];
  const dIns = [];
  const bDel = [];   // #1638 — bookkeeping templates (inside GRAPH <bk>)
  const bIns = [];

  // --- duplicate guard (top level) + marker ---
  where.push(...dupGuard(OP));

  dBinds.push(ok(OP, 'op'));
  c.evidence.forEach((e, k) => dBinds.push(ok(ref(e), `ev${k}`)));

  if (c.grant) {
    const G = c.grant;
    pre.push(...fresh(ref(G.iri)));
    dBinds.push(ok(ref(G.iri), 'g'), ok(EX.Grant, 'Grant'), ok(ref(G.grantee), 'grantee'), ok(ref(G.scope), 'scope'),
      ok(String(G.mayRetire), 'mayRetire'), ok('true', 'active'), ok(G.rev, 'rev'));
    dIns.push(`  ?d_g a ?d_Grant .`, `  ?d_g ${EX.grantee} ?d_grantee .`, `  ?d_g ${EX.scope} ?d_scope .`,
      `  ?d_g ${EX.mayRetire} ?d_mayRetire .`, `  ?d_g ${EX.active} ?d_active .`, `  ?d_g ${EX.rev} ?d_rev .`);
    bIns.push(`  ?d_g ${EX.recordedBy} ?d_op .`);
    c.evidence.forEach((_, k) => dIns.push(`  ?d_g ${EX.evidence} ?d_ev${k} .`));
  } else if (c.rule) {
    pre.push(...fresh(ref(c.rule.iri)));
    dBinds.push(ok(ref(c.rule.iri), 'r'), ok('1', 'one'));
    dIns.push(`  ?d_r ${EX.rev} ?d_one .`);
    bIns.push(`  ?d_r ${EX.recordedBy} ?d_op .`);
    c.evidence.forEach((_, k) => dIns.push(`  ?d_r ${EX.evidence} ?d_ev${k} .`));
  } else {
    const N = c.newAssertion;
    const T = c.targets;
    T.forEach((t, k) => {
      pre.push(`    GRAPH ${BK} { ${ref(t.iri)} ${EX.ver} ?v${k} . }`);   // #1638 — the version stamp is bookkeeping
      pre.push(`    ${ref(t.iri)} ${EX.status} ${EX.current} ; ${EX.scope} ${ref(N.scope)} ;`);
      pre.push(`      ${EX.subject} ${ref(N.subject)} ; ${EX.predicate} ${ref(N.predicate)} ; ${EX.binding} true .`);
      pre.push(`    FILTER(?v${k} = ${t.expectedVersion})`);
    });
    if (c.authority) {
      const A = c.authority;
      pre.push(`    ${ref(A.grant)} ${EX.grantee} ${ref(c.actor)} ; ${EX.scope} ${ref(N.scope)} ; ${EX.active} true ; ${EX.rev} ?gr .`);
      if (T.length) pre.push(`    ${ref(A.grant)} ${EX.mayRetire} true .`);
      pre.push(`    FILTER(?gr = ${A.grantRev})`);
      pre.push(`    ${ref(A.rule)} ${EX.rev} ?rr .`);
      pre.push(`    FILTER(?rr = ${A.ruleRev})`);
    }
    pre.push(...fresh(ref(N.iri))); // fresh replacement identity (also rules out cycles)

    T.forEach((t, k) => nBinds.push(nb(ref(t.iri), `target${k}`)));

    dBinds.push(ok(ref(N.iri), 'new'), ok(EX.Assertion, 'Assertion'), ok(ref(N.subject), 'subject'),
      ok(ref(N.predicate), 'predicate'), ok(N.value, 'value'), ok(ref(N.scope), 'scope'),
      ok(String(N.binding), 'binding'), ok(EX.current, 'current'), ok('1', 'one'), ok(ref(c.actor), 'author'));
    if (T.length) dBinds.push(ok(EX.retired, 'retired'));
    T.forEach((t, k) => dBinds.push(ok(ref(t.iri), `t${k}`), ok(`?v${k}`, `oldv${k}`), ok(`?v${k} + 1`, `nv${k}`)));

    dIns.push(`  ?d_new a ?d_Assertion .`, `  ?d_new ${EX.subject} ?d_subject .`, `  ?d_new ${EX.predicate} ?d_predicate .`,
      `  ?d_new ${EX.value} ?d_value .`, `  ?d_new ${EX.scope} ?d_scope .`, `  ?d_new ${EX.binding} ?d_binding .`,
      `  ?d_new ${EX.status} ?d_current .`, `  ?d_new ${EX.author} ?d_author .`);
    bIns.push(`  ?d_new ${EX.ver} ?d_one .`, `  ?d_new ${EX.recordedBy} ?d_op .`);
    c.evidence.forEach((_, k) => dIns.push(`  ?d_new ${EX.evidence} ?d_ev${k} .`));
    T.forEach((_, k) => {
      dIns.push(`  ?d_new ${EX.supersedes} ?d_t${k} .`);
      del.push(`  ?d_t${k} ${EX.status} ?d_current .`);
      bDel.push(`  ?d_t${k} ${EX.ver} ?d_oldv${k} .`);
      dIns.push(`  ?d_t${k} ${EX.status} ?d_retired .`);
      bIns.push(`  ?d_t${k} ${EX.ver} ?d_nv${k} .`, `  ?d_t${k} ${EX.retiredBy} ?d_op .`);
    });
  }

  // --- preconditions: ?ok is bound only if ALL hold ---
  pre.push(`    BIND(true AS ?ok)`);
  where.push(`  OPTIONAL {`, ...pre, `  }`);

  // --- NEW-OP bindings (dup guard only) ---
  where.push(`  BIND(IF(BOUND(?ok), ${EX.APPLIED}, ${EX.PRECONDITION_FAILED}) AS ?n_outcome)`);
  where.push(nb(JSON.stringify(digest), 'digest'), nb(ref(c.actor), 'actor'), nb('NOW()', 'at'));
  if (c.authority) {
    where.push(nb(ref(c.authority.grant), 'grant'), nb(c.authority.grantRev, 'grantRev'),
      nb(ref(c.authority.rule), 'rule'), nb(c.authority.ruleRev, 'ruleRev'));
  }
  where.push(...nBinds);
  // --- DOMAIN bindings (dup guard + ALL preconditions) ---
  where.push(...dBinds);

  // --- templates: one triple per line, IRIs and variables only ---
  // the marker and the receipt are bookkeeping: they go in the bookkeeping graph block
  bDel.unshift(`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s .`);
  bIns.unshift(`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s1 .`);
  bIns.push(`  ${OP} ${EX.outcome} ?n_outcome .`, `  ${OP} ${EX.digest} ?n_digest .`, `  ${OP} ${EX.actor} ?n_actor .`,
    `  ${OP} ${EX.at} ?n_at .`, `  ${OP} ${EX.commitSeq} ?s1 .`);
  if (c.authority) {
    bIns.push(`  ${OP} ${EX.grant} ?n_grant .`, `  ${OP} ${EX.grantRev} ?n_grantRev .`,
      `  ${OP} ${EX.rule} ?n_rule .`, `  ${OP} ${EX.ruleRev} ?n_ruleRev .`);
  }
  c.targets.forEach((_, k) => bIns.push(`  ${OP} ${EX.target} ?n_target${k} .`));
  ins.push(...dIns);

  const sparql = assemble(del, bDel, ins, bIns, where);
  const check = staticCheck(sparql, c.opId);
  if (!check.ok) fail(`compiler rejected its own output: ${check.errors.join('; ')}`);
  return { sparql, digest, canonical: c };
}

// ---------- the static checker: categories from the TEXT, by its own rules ----------

const TRIPLE_RE = /^\s*(\S+) (\S+) (\S+) \.$/;
const GRAPH_OPEN_RE = /^\s*GRAPH (\S+) \{$/;
const escRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const angle = (t) => (/^<[^<>\s]+>$/.test(t) ? t : null);
/**
 * #1638 — which graph a template triple belongs in, from its CONSTANT terms (the same isBookkeeping the executor and the
 * migration use): 'BK' (bookkeeping graph), 'DOMAIN' (default graph), or 'WILD' (subject AND predicate are variables: a
 * wildcard that deletes or reads whatever the variables bind to, allowed in either graph).
 */
function graphOf(s, p) {
  const sc = angle(s), pc = angle(p);
  if (!sc && !pc) return 'WILD';
  if (pc && isPrivateText(pc)) return 'PT';   // #2657
  return isBookkeeping(sc || '', pc || '') ? 'BK' : 'DOMAIN';
}
/** The term that made graphOf say 'BK': the predicate when it is a bookkeeping predicate, else the subject. */
const bkReason = (s, p) => (angle(p) && isBookkeeping('', p) ? `predicate ${p}` : `subject ${s}`);

/**
 * Read a compiled update back and check every template triple carries its
 * category's guard AND sits in its graph. The category is derived from (subject, predicate) alone:
 *   RECEIPT  subject is the op IRI and predicate is a receipt predicate
 *   MARKER   subject is ex:dataset and predicate is a marker predicate
 *   DOMAIN   everything else
 * #1638 — and the graph is derived from the same pair (isBookkeeping, core/graph-vocab.mjs): a bookkeeping triple
 * (receipt, marker, ver, recordedBy, retiredBy, entityJson, anything on an op/selfcheck/dataset subject) must be inside
 * `GRAPH <urn:scrum:bookkeeping:executor> { … }`; a domain triple must NOT be; no other named graph is accepted anywhere.
 * (A triple whose subject and predicate are both variables is a wildcard and may sit in either graph.)
 */
export function staticCheck(sparql, opId) {
  const errors = [];
  const op = ref(opId);
  const block = (name) => {
    const m = new RegExp(`(?:^|\\n)${name} \\{\\n([\\s\\S]*?)\\n\\}`).exec(sparql);
    return m ? m[1].split('\n').filter((l) => l.trim()) : [];
  };
  const where = block('WHERE').join('\n');
  // #1791 / #1781 — the three TEXTUAL scans below (a second operation, a named graph, a bookkeeping predicate in the WHERE)
  // read the request with its string literals BLANKED: a literal is data, never syntax, and a post or record quoting
  // "…; delete the card", "GRAPH ?g {" or "?op <urn:ex:commitSeq> ?c" was refused as if it were the request's own. The
  // compiler's literals are double-quoted with \-escapes on one line (recLit, psqLit, JSON.stringify), so the bounds are exact.
  const unquote = (t) => t.replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
  const bareSparql = unquote(sparql), bareWhere = unquote(where);
  // every ?d_ variable must be defined only as IF(BOUND(?ok), x, ?u)
  const dDefs = {};
  // [^\n], never `.`: a JS `.` stops at U+2028/U+2029, which a JSON literal carries raw, so `.*` silently missed such a BIND
  // (the ok-guard check then never saw it, and the unbound-use check below refused a valid write: #1749 A8's payload)
  for (const m of where.matchAll(/BIND\(([^\n]*) AS \?(d_\w+)\)/g)) dDefs[m[2]] = m[1];
  for (const [v, expr] of Object.entries(dDefs)) {
    if (!/^IF\(BOUND\(\?ok\), [^\n]+, \?u\)$/.test(expr)) errors.push(`?${v} is not ok-guarded`);   // [^\n]: see dDefs above
  }
  // #1762 S1 (review 131) — every ?d_ variable a template USES must be DEFINED: a template variable with no binding is not an
  // error in SPARQL, it is a triple silently skipped, so a missing definition would commit the rest of the write without it
  // (the removed-binding sabotage: APPLIED, the card written, zero activities). Refused here, for every write kind.
  for (const name of ['DELETE', 'INSERT']) {
    for (const m of block(name).join('\n').matchAll(/\?(d_\w+)/g)) if (!(m[1] in dDefs)) errors.push(`?${m[1]} is used in the ${name} template but never bound (a triple would be silently skipped)`);
  }
  if ((where.match(/BIND\(true AS \?ok\)/g) || []).length !== 1) errors.push('?ok must be bound exactly once');
  if (!new RegExp(`^\\s*OPTIONAL \\{ GRAPH ${escRe(BK)} \\{ <[^>]+> <urn:ex:digest> \\?dup \\} \\}\\n\\s*FILTER\\(!BOUND\\(\\?dup\\)\\)`).test(where)) errors.push(`duplicate guard missing, not first, or not read from GRAPH ${BK}`);
  if (/;\s*(INSERT|DELETE)/i.test(bareSparql)) errors.push('multi-operation request');
  // one plain DELETE { } INSERT { } WHERE { } request: no WITH / USING / FROM redirecting the default graph
  if (!/^DELETE \{\n[\s\S]*?\n\}\nINSERT \{\n[\s\S]*?\n\}\nWHERE \{\n/.test(sparql)) errors.push('not a plain DELETE/INSERT/WHERE request (WITH, USING and FROM are not accepted)');
  // the only named graph anywhere in the request is the bookkeeping graph; #1749 (A7 v2) the recovery graph may be READ in WHERE
  // (the allocator guard asks whether a hold exists) and is never a template's target
  for (const m of bareSparql.matchAll(/\bGRAPH\s+(\S+)\s*\{/g)) {
    if (m[1] === BK || m[1] === PT) continue;   // #2657 — the private text graph, checked triple by triple below
    if (m[1] === POSTSEQ_TERMS.RECOVERY_GRAPH && bareWhere.includes(m[0]) && !unquote(block('DELETE').join('\n')).includes(m[0]) && !unquote(block('INSERT').join('\n')).includes(m[0])) continue;
    errors.push(`named graph ${m[1]} is not accepted: the only named graphs are ${BK} and ${PT}`);
  }
  // WHERE: a bookkeeping predicate is read only inside GRAPH <bk> { … } (strip those blocks, then look for it in triple position)
  {
    const open = `GRAPH ${BK} {`;
    let rest = '';
    for (let i = 0; i < bareWhere.length;) {
      const j = bareWhere.indexOf(open, i);
      if (j < 0) { rest += bareWhere.slice(i); break; }
      rest += bareWhere.slice(i, j);
      let d = 1; let k = j + open.length;
      while (k < bareWhere.length && d > 0) { if (bareWhere[k] === '{') d++; else if (bareWhere[k] === '}') d--; k++; }
      i = k;
    }
    for (const p of BOOKKEEPING_PREDICATES) {
      if (new RegExp(`(?:\\?\\w+|<[^<>\\s]+>|;) ${escRe(p)} `).test(rest)) errors.push(`WHERE reads bookkeeping predicate ${p} outside GRAPH ${BK}`);
    }
  }
  // #2657 — and a private text predicate is read only inside GRAPH <pt> { … }
  {
    const open = `GRAPH ${PT} {`;
    let rest = '';
    for (let i = 0; i < bareWhere.length;) {
      const j = bareWhere.indexOf(open, i);
      if (j < 0) { rest += bareWhere.slice(i); break; }
      rest += bareWhere.slice(i, j);
      let d = 1; let k = j + open.length;
      while (k < bareWhere.length && d > 0) { if (bareWhere[k] === '{') d++; else if (bareWhere[k] === '}') d--; k++; }
      i = k;
    }
    for (const p of PRIVATE_TEXT_PREDICATES) {
      if (new RegExp(`(?:\\?\\w+|<[^<>\\s]+>|;) ${escRe(p)} `).test(rest)) errors.push(`WHERE reads private text predicate ${p} outside GRAPH ${PT}`);
    }
  }

  const triples = [];
  // #1898 — a card.write lists its new lines as VALUES rows, inserted by one variable-only template line each for the domain
  // and the bookkeeping graph. Such a template says nothing about WHICH graph a line belongs in, so every row is read here
  // and held to the same rule a template triple is.
  for (const [vars, graph] of [['?xis ?xip ?xio', null], ['?xns ?xnp ?xno', BK]]) {
    const open = `VALUES (${vars}) {`, first = graph ? `{ GRAPH ${graph} { ${open}` : `{ ${open}`, last = graph ? '} } }' : '} }';
    const lines = where.split('\n');
    lines.forEach((l, at) => {
      if (!l.includes(open)) return;
      if (l.trim() !== first) { errors.push(`INSERT rows: ${open} does not open its own branch: ${l.trim().slice(0, 120)}`); return; }
      for (let k = at + 1; lines[k] != null && lines[k].trim() !== last; k++) {
        const m = /^\s*\((<[^<>\s]+>) (<[^<>\s]+>) (\S[^\n]*)\)$/.exec(lines[k]);
        if (!m) { errors.push(`INSERT rows: not a plain line: ${lines[k].trim().slice(0, 120)}`); continue; }
        const [, s, p, o] = m, want = graphOf(s, p);
        if (want === 'PT') errors.push(`INSERT rows: private text triple (predicate ${p}) is outside GRAPH ${PT}`);
        else if (want === 'BK' && graph === null) errors.push(`INSERT rows: bookkeeping triple (${bkReason(s, p)}) is in the default graph; it belongs in GRAPH ${BK}`);
        else if (want === 'DOMAIN' && graph === BK) errors.push(`INSERT rows: domain triple (predicate ${p}) is inside GRAPH ${BK}; bookkeeping only`);
        if (s === op || s === MARKER_SUBJECT) errors.push(`INSERT rows: a receipt or marker line is a template's, never a row: ${s} ${p}`);
        triples.push({ block: 'INSERT', s, p, o, cat: 'DOMAIN', graph: graph === null ? 'default' : graph, row: true });
      }
    });
  }
  for (const [name, lines] of [['DELETE', block('DELETE')], ['INSERT', block('INSERT')]]) {
    let graph = null;   // null = default graph; else the GRAPH term currently open
    for (const l of lines) {
      const g = GRAPH_OPEN_RE.exec(l);
      if (g) {
        if (graph !== null) errors.push(`${name}: nested GRAPH block: ${l.trim()}`);
        graph = g[1];
        continue;
      }
      if (l.trim() === '}') {
        if (graph === null) errors.push(`${name}: unbalanced '}' in template`);
        graph = null;
        continue;
      }
      const m = TRIPLE_RE.exec(l);
      if (!m) { errors.push(`${name}: unparseable template line: ${l.trim()}`); continue; }
      const [, s, p, o] = m;
      let cat = 'DOMAIN';
      if (s === op && RECEIPT_PREDICATES.includes(p)) cat = 'RECEIPT';
      else if (s === MARKER_SUBJECT && MARKER_PREDICATES.includes(p)) cat = 'MARKER';
      const vars = [s, p, o].filter((x) => x.startsWith('?'));
      const has = cat === 'DOMAIN'
        ? vars.some((v) => v.startsWith('?d_') && dDefs[v.slice(1)])
        : vars.some((v) => v.startsWith('?n_') || v === '?s' || v === '?s1');
      if (!has) errors.push(`${name} ${cat} triple lacks its guard variable: ${l.trim()}`);
      for (const term of [s, p, o]) {
        if (!(term.startsWith('?') || /^<[^>]+>$/.test(term) || term === 'a')) errors.push(`${name}: literal in template: ${l.trim()}`);
      }
      // #1638 — the receipt/marker subjects take only receipt/marker predicates, and sit in the bookkeeping graph with the rest
      const sc = angle(s);
      if (sc && cat === 'DOMAIN' && isBookkeeping(sc, '') ) {
        errors.push(`${name}: bookkeeping subject ${s} carries a non-receipt predicate ${p}: ${l.trim()}`);
      }
      const want = graphOf(s, p);
      const inBk = graph === BK;
      // #2657 — a private text triple sits in the private text graph, and nothing else does
      if (want === 'PT' && graph !== PT) errors.push(`${name}: private text triple (predicate ${p}) is outside GRAPH ${PT}: ${l.trim()}`);
      else if (graph === PT && want !== 'PT' && want !== 'WILD') errors.push(`${name}: only private text predicates sit inside GRAPH ${PT}: ${l.trim()}`);
      else if (graph === PT) { /* a private text triple, in its graph */ }
      else if (graph !== null && graph !== BK) { /* the named-graph error above already names it */ }
      else if (want === 'BK' && !inBk) errors.push(`${name}: bookkeeping triple (${bkReason(s, p)}) is in the default graph; it belongs in GRAPH ${BK}: ${l.trim()}`);
      else if (want === 'DOMAIN' && inBk) errors.push(`${name}: domain triple (${angle(p) ? `predicate ${p}` : `subject ${s}`}) is inside GRAPH ${BK}; bookkeeping only: ${l.trim()}`);
      triples.push({ block: name, s, p, o, cat, graph: graph === null ? 'default' : graph });
    }
    if (graph !== null) errors.push(`${name}: GRAPH block is not closed`);
  }
  return { ok: errors.length === 0, errors, triples };
}

// =====================================================================================
// #1561 — THE LOG-BORN UNIT'S RECORD KINDS: memory, decision, seat-state.
//
// The first real cutover unit (#1560 inventory, §2.10). Each write is ONE guarded
// DELETE/INSERT … WHERE through the same three-category discipline as the slice's
// kinds and the UNCHANGED staticCheck: domain triples carry ?d_ (ok-guarded), the
// receipt and marker carry ?n_ / ?s, the duplicate guard is the top-level FILTER.
//
// The CALLER sends a domain payload; the COMPILER owns the mapping to triples (the
// vocabulary below is the one the replica projects, so a fold written for the replica
// reads the executor's rows unchanged). An intention cannot name arbitrary triples.
//
// Optimistic versioning: a memory node carries `urn:ex:ver`, bumped by every revise.
// `memory.revise` is guarded by `target.expectedVersion` against it — the same
// expected-version precondition shape as a correction's target — so a writer whose
// read is stale gets PRECONDITION_FAILED and nothing of the domain changes.
//
// Identity history (RECORD_V 2): a revise REPLACES name/tags/priority/currentVersion/
// relatedTo, so it first records the values it replaces on a revision node,
// `<memory>/revision/<expectedVersion>` (a MemoryRevision: ofMemory, revision, the
// prior* values, recordedBy the op) — read from the STORE inside the same guarded
// update, never sent by the caller. Every revise appends one; none is ever rewritten.
// The flag-OFF event log kept each prior full state; this keeps the same history.
//
// Literals (record kinds only): plain strings, canonicalized by recLit — every ASCII
// character outside a small safe set, and U+0085/U+2028/U+2029, is written as a \uXXXX
// escape. So no literal can contain text the static checker reads as structure
// (`;`, `(`, `?`, `{`, a line terminator). Measured round-trip exact in Oxigraph for
// quotes, backslashes, a literal "A", control characters and astral characters.
// =====================================================================================

export const RECORD_V = 2;   // 2: memory.revise records the identity it replaces (a MemoryRevision node)
/** #1905 — a hand link's reason is one line: the line the claim would add to the card. */
export const ATTACH_REASON_MAX = 300;
export const RECORD_KINDS = Object.freeze(['memory.create', 'memory.revise', 'decision.create', 'decision.relate', 'seat.declare', 'seat.clear', 'person.import', 'post.create', 'post.import', 'post.write', 'post.redact', 'delivery.create', 'delivery.step', 'delivery.import', 'modelcall.create', 'card.write', 'entity.put', 'origin.prepare', 'refusal.record', 'extraction.publish', 'extraction.part', 'link.propose', 'link.attach', 'link.decide', 'link.show', 'recall.offer', 'recall.open', 'recall.read', 'delivery.retrieved', 'seat.latestFetched', 'delivery.received', 'consolidation.publish', 'consolidation.withdraw', 'delivery.markOpen', 'delivery.markInTurn', 'chat.redact', 'lookuptext.remove', 'cut.record', 'cutentry.write', 'cutentry.skip', 'entrytext.remove']);

const RS = 'https://scrumboard.local/ns#';
const RSC = 'https://schema.org/';
/** The domain vocabulary the record kinds write — the replica's own terms (core/graph-replica.mjs). */
export const LOGBORN_TERMS = Object.freeze({
  type: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
  Memory: `${RS}Memory`, MemoryVersion: `${RS}MemoryVersion`, MemoryRevision: `${RS}MemoryRevision`, Decision: `${RS}Decision`, SeatDeclaration: `${RS}SeatDeclaration`,
  identifier: `${RSC}identifier`, name: `${RSC}name`, author: `${RSC}author`, dateCreated: `${RSC}dateCreated`,
  owner: `${RS}owner`, tag: `${RS}tag`, priority: `${RS}priority`, currentVersion: `${RS}currentVersion`, relatedTo: `${RS}relatedTo`,
  ofMemory: `${RS}ofMemory`, version: `${RS}version`, body: `${RS}body`,
  revision: `${RS}revision`, priorName: `${RS}priorName`, priorTag: `${RS}priorTag`, priorPriority: `${RS}priorPriority`,
  priorCurrentVersion: `${RS}priorCurrentVersion`, priorRelatedTo: `${RS}priorRelatedTo`,
  // #2600 — an everyday question a sentence answers, and the finished-load record its load's last write carries
  answersQuestion: `${RS}answersQuestion`, questionTotal: `${RS}questionTotal`, questionSource: `${RS}questionSource`,
  statement: `${RS}statement`, decidedBy: `${RS}decidedBy`, constrains: `${RS}constrains`, reopensIf: `${RS}reopensIf`,
  supersedes: `${RS}supersedes`, duplicateOf: `${RS}duplicateOf`,
  declaredSeat: `${RS}declaredSeat`, mode: `${RS}mode`, acceptsRoutineWork: `${RS}acceptsRoutineWork`, constraint: `${RS}constraint`,
  note: `${RS}note`, declaredAt: `${RS}declaredAt`, expiresAt: `${RS}expiresAt`, role: `${RS}role`, endedAt: `${RS}endedAt`,
  ver: `${NS}ver`, recordedBy: `${NS}recordedBy`,
  // #1561 Person identity nodes (the replica's Person projection, plus the planner's whitelist)
  Person: `${RSC}Person`, glyph: `${RS}glyph`, resolved: `${RS}resolved`, aliases: `${RS}aliases`,
  // #1574 C3c — an announcement post (schema:Comment), written by the outbox publisher
  Comment: `${RSC}Comment`, text: `${RSC}text`, postSeq: `${RS}postSeq`, originOccurredAt: `${RS}originOccurredAt`,
  originMutation: `${RS}originMutation`, originSlot: `${RS}originSlot`, originActor: `${RS}originActor`, mentionsName: `${RS}mentionsName`,
  about: `${RSC}about`,   // #1574 R0 — a post's attachedTo, the existing document mapping
  // #1574 R4a — a redacted post's tombstone, and the other content predicates a post node can carry
  RedactedPost: `${RS}RedactedPost`, redactedBy: `${RS}redactedBy`, conversation: `${RS}conversation`, postMentionsCard: `${RS}postMentionsCard`,
  // #1574 U1–U4 — the rest of a document post, as copied by the backfill
  onBehalfOf: `${RS}onBehalfOf`, recovered: `${RS}recovered`, opId: `${RS}opId`,
  // #1574 U5 (decision f4940204) — an author-repair trail, kept as provenance literals: never an actor, never authority
  originalAuthorToken: `${RS}originalAuthorToken`, authorCorrectedAt: `${RS}authorCorrectedAt`, authorCorrectedBy: `${RS}authorCorrectedBy`,
  attachmentOf: `${RS}attachmentOf`, attachmentIndex: `${RS}attachmentIndex`, encodingFormat: `${RSC}encodingFormat`, contentSize: `${RSC}contentSize`,
  // #1582 unit 3 — deliveries and model calls, in the replica's own `scrum:` terms (core/graph-replica.mjs projectDelivery /
  // projectModelCall), so a reader of the graph form and a reader of the old projection name the same things.
  Delivery: `${RS}Delivery`, DeliveryStep: `${RS}DeliveryStep`, deliveredTo: `${RS}deliveredTo`, ofConversation: `${RS}ofConversation`,
  source: `${RS}source`, offeredAt: `${RS}offeredAt`, stepOf: `${RS}stepOf`, stepIndex: `${RS}stepIndex`, state: `${RS}state`,
  openFor: `${RS}openFor`,   // #2380 — on a delivery node exactly while the drain would take it (isOpenDelivery); value = its seat
  inTurnFor: `${RS}inTurnFor`,   // #1776 — on a delivery node exactly while its latest step is in a turn (IN_TURN_STATES); value = its seat
  at: `${RS}at`, attempt: `${RS}attempt`, reason: `${RS}reason`, traceId: `${RS}traceId`, ofModelCall: `${RS}ofModelCall`, creator: `${RS}creator`,
  ModelCall: `${RS}ModelCall`, agent: `${RS}agent`, model: `${RS}model`, usesModel: `${RS}usesModel`, calledAt: `${RS}calledAt`, cost: `${RS}cost`,
  producedPost: `${RS}producedPost`, postedText: `${RS}postedText`, requestId: `${RS}requestId`, entityJson: `${RS}entityJson`,
  // #2729 slice 2 — the numbers a model-call row carries: notes the wake could not keep, lookups that failed, and
  // whether the wake failed (0/1). Counted at save time; these names are the graph's, declared with the other ModelCall terms.
  notesNotKept: `${RS}notesNotKept`, failedLookups: `${RS}failedLookups`, failedWake: `${RS}failedWake`,
  // #1624 — the small-kinds entity.put primitive. Wake is the first projection; later kinds
  // add a row here AND a canonicalizeRecord/planRecord block. Wakes mint a node + edges that
  // mirror the replica's existing projectWake (graph-replica.mjs), so a reader of either store
  // sees the same triples.
  Wake: `${RS}Wake`, wokeSeat: `${RS}wokeSeat`, wokeAt: `${RS}wokeAt`,
  // #449 — a REACTION toggle: one append-only node per toggle (never an edit of the post). A post's reactions are the
  // fold of these nodes: for each (reactor, emoji) the latest reactedAt wins, and its reactionState says on or off.
  Reaction: `${RS}Reaction`, reactionTo: `${RS}reactionTo`, reactor: `${RS}reactor`, reactionEmoji: `${RS}reactionEmoji`,
  reactionState: `${RS}reactionState`, reactedAt: `${RS}reactedAt`,
  // #2660 — a guest's PERSONAL CHAT: its own kind, never a room post (no schema:Comment, no postSeq), so a reader that gathers
  // room posts leaves it out without being told to. The text has its own predicate, never schema:text and never entityJson.
  // A reply names every message it settles (chatAnswers); a ChatOutcome settles them with no text (silent) or counts a try (failed).
  ChatMessage: `${RS}ChatMessage`, RedactedChatMessage: `${RS}RedactedChatMessage`, ChatOutcome: `${RS}ChatOutcome`,
  chatSeat: `${RS}chatSeat`, chatAuthor: `${RS}chatAuthor`, chatAt: `${RS}chatAt`, chatText: `${RS}chatText`,
  chatAnswers: `${RS}chatAnswers`, chatOutcome: `${RS}chatOutcome`, chatReason: `${RS}chatReason`,
  // #1762 S2 — a refusal, content-free (core/refusal-record.mjs): identifiers and outcomes, never what was said
  RefusalRecord: `${RS}RefusalRecord`, refusedAction: `${RS}refusedAction`, route: `${RS}route`, status: `${RS}status`, code: `${RS}code`, rule: `${RS}rule`,
  entityKind: `${RS}entityKind`, entityId: `${RS}entityId`,
  wasAssociatedWith: 'http://www.w3.org/ns/prov#wasAssociatedWith', startedAtTime: 'http://www.w3.org/ns/prov#startedAtTime',
  // #1810 — the knowledge-extraction service (core/knowledge-extraction.mjs). An Assertion is an RDF 1.2 REIFIER: the
  // quoted triple is a term under rdf:reifies, never a fact; ASK on the bare triple stays false by construction.
  Assertion: `${RS}Assertion`, SourceVersion: `${RS}SourceVersion`, RejectedProposal: `${RS}RejectedProposal`, ExtractionReport: `${RS}ExtractionReport`,
  // #2396 — a large run's parts write their claims and rejections under these types; the run's finalising publish retypes
  // them to Assertion / RejectedProposal together with the report, so every reader keyed on `a Assertion` sees a run whole or not at all
  PendingAssertion: `${RS}PendingAssertion`, PendingRejectedProposal: `${RS}PendingRejectedProposal`,
  reifies: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies', wasDerivedFrom: 'http://www.w3.org/ns/prov#wasDerivedFrom',
  contentHash: `${RS}contentHash`, contentUrl: `${RSC}contentUrl`, retrievedAt: `${RS}retrievedAt`, retrievedFrom: `${RS}retrievedFrom`, url: `${RSC}url`, abstract: `${RSC}abstract`,
  assertionType: `${RS}assertionType`, assertedBy: `${RS}assertedBy`, expressedIn: `${RS}expressedIn`, anchorText: `${RS}anchorText`,
  lastPassage: `${RS}lastPassage`,   // #2589 — a statement that crosses passages keeps its first (`expressedIn`) and last passage
  ofRun: `${RS}ofRun`, rejectedOf: `${RS}rejectedOf`, proposedPredicate: `${RS}proposedPredicate`, gist: `${RS}gist`,
  outcome: `${RS}outcome`, proposals: `${RS}proposals`, spanInventions: `${RS}spanInventions`, providerFailures: `${RS}providerFailures`, publishedCount: `${RS}publishedCount`,
  // #1851 — a machine-proposed "this claim bears on this card" link (core/knowledge-linking.mjs), at link/<sha256(spanKey)>
  BearsOn: `${RS}BearsOn`, fromAssertion: `${RS}fromAssertion`, bearsOnCard: `${RS}bearsOnCard`, score: `${RS}score`, minScore: `${RS}minScore`,
  searchQuery: `${RS}searchQuery`, spanKey: `${RS}spanKey`, Card: `${RS}Card`,
  // #1905 — a link attached BY HAND (core/knowledge-linking.mjs attachIntention): the same BearsOn node, plus who attached it
  // and why. A link with attachedBy is a hand link; one without is the machine's, so no existing link needed a migration.
  attachedBy: `${RS}attachedBy`, attachReason: `${RS}attachReason`,
  LinkDecision: `${RS}LinkDecision`, ofLink: `${RS}ofLink`, linkVerdict: `${RS}linkVerdict`, workingOn: `${RS}workingOn`,
  // #1852 — the first time a link was put in front of a seat (core/knowledge-delivery.mjs), at <link>/shown/<sha256(actor)>
  LinkShowing: `${RS}LinkShowing`, shownTo: `${RS}shownTo`, shownOn: `${RS}shownOn`, shownVia: `${RS}shownVia`,
  // #1689 — ambient recall (core/knowledge-recall.mjs): a reading a room post was offered, at recall/<sha256(post, source)>; an
  // opening of one, at <offer>/opened/<sha256(actor)>; a seat's read of a post that carried one, at recall/read/<sha256(post, actor)>
  RecallOffer: `${RS}RecallOffer`, offerOn: `${RS}offerOn`, offeredSource: `${RS}offeredSource`,
  RecallOpening: `${RS}RecallOpening`, ofOffer: `${RS}ofOffer`, openedBy: `${RS}openedBy`, openedVia: `${RS}openedVia`,
  RecallRead: `${RS}RecallRead`, readOf: `${RS}readOf`, readBy: `${RS}readBy`,
  // #1902 — what a seat's own credential has RETRIEVED. A delivery row's mark sits on the delivery node itself, beside its
  // steps and never one of them (no version bump, no stepIndex), so a runner's next legal step is unaffected. The newest post
  // a seat's credential has fetched is ONE untyped node per seat at latest-fetched/<seat>, its values replaced, never lowered.
  retrievedAt: `${RS}retrievedAt`, retrievedBy: `${RS}retrievedBy`,
  latestFetchedBy: `${RS}latestFetchedBy`, latestFetchedPost: `${RS}latestFetchedPost`, latestFetchedSeq: `${RS}latestFetchedSeq`,
  latestFetchedPostAt: `${RS}latestFetchedPostAt`, latestFetchedAt: `${RS}latestFetchedAt`,
  // #1902 — the seat's own receipt for its delivery row: two triples ON the delivery node, beside its steps and never one of them
  // (no step node, no version bump), so the runner's next legal step and its expected version are unaffected
  receivedAt: `${RS}receivedAt`, receivedBy: `${RS}receivedBy`,
  // the run activity's input (written by the research verbs, not a record kind): recall.offer binds a claim to its source through it
  used: 'http://www.w3.org/ns/prov#used',
  // #2278 — the concept pass (core/concept-publish.mjs). Its links, definitions and aliases are Assertions like extraction's;
  // a WITHDRAWN one keeps its node and moves its quoted triple from rdf:reifies to withdrawnReifies, so raw SPARQL stops
  // matching it while nothing leaves the store. Restore moves it back.
  ConsolidationReport: `${RS}ConsolidationReport`, withdrawnReifies: `${RS}withdrawnReifies`, withdrawnAt: `${RS}withdrawnAt`, withdrawnBy: `${RS}withdrawnBy`,
  // #2657 — what one of a guest's lookups returned. The NODE is in the default graph (whose call, which hop, its size, the posts
  // it held, whether its text was removed and why); its TEXT is in the private text graph (core/graph-vocab.mjs PT), which the
  // public dataset cannot reach. Removal takes the text and leaves the node, so a page can still say which lookup it was.
  LookupResult: `${RS}LookupResult`, resultOf: `${RS}resultOf`, hopIndex: `${RS}hopIndex`, hopId: `${RS}hopId`,
  resultBytes: `${RS}resultBytes`, resultHasPost: `${RS}resultHasPost`, resultHasChat: `${RS}resultHasChat`, resultText: `${RS}resultText`,
  textRemovedAt: `${RS}textRemovedAt`, textRemovedBecause: `${RS}textRemovedBecause`,
  // #1438 — one node per cut of a guest's conversation: whose, the time range, how many turns, and every post and chat
  // message those turns carried. Its ENTRY's text is in the private text graph, written once; taking out a post or message
  // the cut carried takes the text (the node stays, so the page can say an entry was there and why it is gone).
  CutEntry: `${RS}CutEntry`, cutOf: `${RS}cutOf`, cutFrom: `${RS}cutFrom`, cutTo: `${RS}cutTo`, cutTurns: `${RS}cutTurns`,
  cutAt: `${RS}cutAt`, cutHasPost: `${RS}cutHasPost`, cutHasChat: `${RS}cutHasChat`, wakeMessage: `${RS}wakeMessage`, cutKeptWakes: `${RS}cutKeptWakes`, entryText: `${RS}entryText`, entryWrittenAt: `${RS}entryWrittenAt`,
  entrySkippedAt: `${RS}entrySkippedAt`, entrySkippedBecause: `${RS}entrySkippedBecause`,
  // a too-long entry's numbers, kept though its text is not: tokens as the page prints it, words, lines, turns cited
  refusedEntryFault: `${RS}refusedEntryFault`, refusedEntryFaultLine: `${RS}refusedEntryFaultLine`, refusedEntryFaultLines: `${RS}refusedEntryFaultLines`, refusedEntryFaultCount: `${RS}refusedEntryFaultCount`,
  refusedEntryFaultWords: `${RS}refusedEntryFaultWords`, refusedEntryFaultTurn: `${RS}refusedEntryFaultTurn`, refusedEntryFaultTurns: `${RS}refusedEntryFaultTurns`,
  refusedEntryTokens: `${RS}refusedEntryTokens`, refusedEntryWords: `${RS}refusedEntryWords`, refusedEntryLines: `${RS}refusedEntryLines`, refusedEntryCited: `${RS}refusedEntryCited`,
});
const TM = LOGBORN_TERMS;

const RECORD_FIELDS = {
  'memory.create': ['memory', 'versions'],
  'memory.revise': ['target', 'set', 'versions'],
  'decision.create': ['decision'],
  'decision.relate': ['target', 'supersedes', 'duplicateOf'],
  'seat.declare': ['seat', 'declaration', 'ends', 'at'],
  'seat.clear': ['seat', 'ends', 'at'],
  'person.import': [],
  'post.create': ['post'],   // #1574 C3c
  'post.import': ['post'],   // #1574 R0 — a document post copied into the graph
  'post.write': ['post'],    // #1574 R2 — an ordinary post written straight to the graph (the same node shape as post.import)
  'post.redact': ['post', 'authorityRef', 'occurredAt'],   // #1574 R4a — logical deletion of a post's content
  'delivery.create': ['delivery'],          // #1582 — a delivery and its `offered` step, both fresh
  'delivery.step': ['target', 'step'],      // #1582 — one step, guarded by the delivery's expected version (as memory.revise)
  'delivery.import': ['delivery'],          // #1582 migration — a document delivery and ALL its steps, fresh, in one update
  'modelcall.create': ['call'],             // #1582 — one ledger row, fresh at its derived IRI
  'card.write': ['parts', 'counter', 'pending', 'collections', 'origin', 'indexGuard', 'reads', 'walk'],       // #1598 — one or more cards, each guarded on its version, in ONE update; #1629 s2 — `origin` makes it an origin commit
  'entity.put': ['entity'],                 // #1624 — one generic storage primitive; the `kind` field selects the projection
  'origin.prepare': ['origin', 'plan'],     // #1629 s2 — the Prepared record of one origin: its descriptor and its frozen business plan
  'refusal.record': ['refusal'],            // #1762 S2 — one content-free refusal, fresh at the IRI its opId derives; never history
  'extraction.publish': ['run', 'source', 'assertions', 'rejected', 'report', 'promote'],   // #1810 — one run's whole output (source, reifiers, rejected, report) in ONE guarded update; #2396 — or, with `promote`, a large run's report and the retype of its parts
  'extraction.part': ['run', 'source', 'assertions', 'rejected', 'part', 'parts', 'at'],   // #2396 — one part of a large run: its claims and rejections, PENDING until the run's finalising publish
  'link.propose': ['links', 'at'],          // #1851 — one linking run's proposed BearsOn links, every claim and card checked, in ONE update
  'link.attach': ['link', 'at'],            // #1905 — one claim attached to one card BY HAND: the same BearsOn node, with who and why, and no search fields
  'link.decide': ['link', 'verdict', 'decision', 'workingOn', 'retiresWith', 'at'],   // #1851 — a seat's verdict on one link: one LinkDecision appended; #1852 — the status replaced by a confirm, or by a dismiss that names another seat's
  'link.show': ['showings', 'card', 'how', 'at'],   // #1852 — the links one answer showed a seat for the first time, one LinkShowing each, in ONE update
  'recall.offer': ['post', 'offers', 'at'],   // #1689 — the readings one room post was offered, one RecallOffer per source, in ONE update
  'recall.open': ['opening', 'offer', 'via', 'at'],   // #1689 — one offer opened, by a seat or by a browser with no seat
  'recall.read': ['read', 'post', 'at'],      // #1689 — a seat read a post that carried an offer
  'delivery.retrieved': ['target', 'seat', 'at'],   // #1902 — a seat's credential retrieved the post of its own delivery row: a mark ON the row, once
  'seat.latestFetched': ['node', 'seat', 'post', 'seq', 'postAt', 'at'],   // #1902 — the newest post a seat's credential has fetched: one node per seat, replaced upward only
  'delivery.received': ['target', 'seat', 'at'],   // #1902 — the row's own seat says its runtime holds the post: a mark ON the row, once
  'consolidation.publish': ['run', 'assertions', 'report'],   // #2278 — the concept pass's links, definitions and aliases, as Assertions of one run
  'consolidation.withdraw': ['run', 'direction', 'assertions', 'at'],   // #2278 — withdraw (or restore) a run's assertions: the quoted triple moves
  'delivery.markOpen': ['target', 'seat', 'version'],   // #2380 — the backfill: the open marker on a delivery written before stage A; ADDS only, guarded on version and state
  'delivery.markInTurn': ['target', 'seat', 'version'],   // #1776 — the backfill: the in-turn marker on a delivery written before stage A; ADDS only, guarded on version and state
  'chat.redact': ['chat', 'authorityRef', 'occurredAt'],   // #2660 — a guest chat message's text taken out; never a post.redact, never RedactedPost
  'lookuptext.remove': ['result', 'because'],   // #2657 — one lookup result's text taken out (its keep period ran out); the node stays
  'cut.record': ['cut'],                     // #1438 — one cut of a guest's conversation: its node, no text
  'cutentry.write': ['entry'],               // #1438 — the cut's entry text, written once, into the private text graph
  'cutentry.skip': ['entry', 'because', 'size', 'fault'],   // #1438 — the runner skipped the writer for this cut, and why (a refused entry with its numbers); never written after
  'entrytext.remove': ['entry', 'because'],  // #1438 — an entry's text taken out (its keep period ran out); the node stays
};

// #1762 S1b — the record kinds whose write records ONE ChangeActivity (part 0) when the intention carries `history`. The
// compiler DERIVES op, entityKind and prov:used from the record itself, so a caller cannot misname what it wrote; a caller
// supplies only `versionAfter`, and only where REST shows a version the record does not carry (a memory revise that adds
// no version). Imports are migrations, never history; a collection entity.put carries its history per part (S1).
const maxVersion = (versions) => {
  const ns = (versions || []).map((x) => x.version).filter((x) => x != null).map(BigInt);
  return ns.length ? String(ns.reduce((a, b) => (b > a ? b : a))) : 'unknown';
};
const RECORD_HISTORY = Object.freeze({
  'memory.create': (R) => ({ op: 'create', entityKind: 'memory', used: R.memory.iri, versionAfter: maxVersion(R.versions) }),
  'memory.revise': (R) => ({ op: 'update', entityKind: 'memory', used: R.target.iri, versionAfter: maxVersion(R.versions) }),
  'decision.create': (R) => ({ op: 'create', entityKind: 'decision', used: R.decision.iri }),
  'decision.relate': (R) => ({ op: 'update', entityKind: 'decision', used: R.target }),
  'seat.declare': (R) => ({ op: 'update', entityKind: 'seat-state', used: R.declaration.iri }),
  'seat.clear': (R) => ({ op: 'delete', entityKind: 'seat-state', used: R.ends }),
  'post.create': (R) => ({ op: 'post', entityKind: 'conversation', used: R.post.iri }),
  'post.write': (R) => ({ op: 'post', entityKind: 'conversation', used: R.post.iri }),
  'post.redact': (R) => ({ op: 'redact', entityKind: 'conversation', used: R.post.iri }),
  'delivery.create': (R) => ({ op: 'create', entityKind: 'delivery', used: R.delivery.iri }),
  'delivery.step': (R) => ({ op: 'update', entityKind: 'delivery', used: R.target.iri }),
  'modelcall.create': (R) => ({ op: 'create', entityKind: 'model-call', used: R.call.iri }),
  'entity.put': (R) => (R.entity.kind === 'wake' ? { op: 'create', entityKind: 'wake', used: R.entity.iri } : null),
});
export const RECORD_HISTORY_KINDS = Object.freeze(Object.keys(RECORD_HISTORY));
/** `history: true`, or `{ versionAfter }`, in canonical form: the derived facts, or null when the intention carries none. */
function canonRecordHistory(i, record) {
  if (i.history === undefined) return null;
  const h = RECORD_HISTORY[i.kind]?.(record);
  if (!h) fail(`history is not recorded for ${i.kind}${i.kind === 'entity.put' ? ` (${record.entity?.kind})` : ''}`);
  let versionAfter = h.versionAfter ?? 'unknown';
  if (i.history !== true) {
    obj(i.history, ['versionAfter'], 'history');
    const given = i.history.versionAfter === 'unknown' ? 'unknown' : intLit(i.history.versionAfter, 'history.versionAfter');
    if (versionAfter !== 'unknown' && given !== versionAfter) fail(`history.versionAfter ${given} contradicts the record's own version ${versionAfter}`);
    versionAfter = given;
  }
  return { op: h.op, entityKind: h.entityKind, used: checkIri(h.used, 'history.used'), versionAfter };
}

const SAFE_CH = /^[A-Za-z0-9 _.,:/@#+=*!~%&$-]$/;
/** A plain string literal in the record kinds' canonical form (see the header). */
export function recLit(s) {
  let out = '';
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if ((cp < 0x80 && !SAFE_CH.test(ch)) || cp === 0x85 || cp === 0x2028 || cp === 0x2029) out += `\\u${cp.toString(16).toUpperCase().padStart(4, '0')}`;
    else out += ch;
  }
  return `"${out}"`;
}

/** #2742 — the registered model nodes that read a run (optional): a short list of distinct IRIs. */
const reportModels = (m) => {
  if (m === undefined) return [];
  if (!Array.isArray(m) || m.length === 0 || m.length > 8) fail('report.models must be a list of 1 to 8 model nodes');
  const iris = m.map((k, i) => checkIri(k, `report.models[${i}]`));
  if (new Set(iris).size !== iris.length) fail('report.models lists a model twice');
  return iris;
};
const obj = (o, allowed, what) => {
  if (!o || typeof o !== 'object' || Array.isArray(o)) fail(`${what} must be an object`);
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail(`unknown field ${what}.${k}`);
  return o;
};
const rStr = (v, what) => {
  if (typeof v !== 'string') fail(`${what}: must be a string (no JS numbers or booleans)`);
  if (!v.isWellFormed()) fail(`${what}: not well-formed text (a lone surrogate)`);
  return v;
};
const rOpt = (v, what) => (v === undefined || v === null ? null : rStr(v, what));
const rOptIri = (v, what) => (v === undefined || v === null ? null : checkIri(v, what));
const rList = (v, what, each) => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) fail(`${what} must be an array`);
  return [...new Set(v.map((x, k) => each(x, `${what}[${k}]`)))].sort();
};
const rCount = (v, what) => (v === undefined || v === null ? null : intLit(v, what));

function canonVersions(list, what) {
  if (!Array.isArray(list)) fail(`${what} must be an array`);
  const out = list.map((x, k) => {
    obj(x, ['iri', 'version', 'body', 'author', 'dateCreated'], `${what}[${k}]`);
    return {
      iri: checkIri(x.iri, `${what}[${k}].iri`), version: rCount(x.version, `${what}[${k}].version`),
      body: rOpt(x.body, `${what}[${k}].body`), author: rOptIri(x.author, `${what}[${k}].author`),
      dateCreated: rOpt(x.dateCreated, `${what}[${k}].dateCreated`),
    };
  }).sort((a, b) => (a.iri < b.iri ? -1 : a.iri > b.iri ? 1 : 0));
  if (new Set(out.map((x) => x.iri)).size !== out.length) fail(`${what}: duplicate version IRI`);
  return out;
}
function canonMemoryState(s, what, withIdentity) {
  const keys = ['name', 'tags', 'priority', 'currentVersion', 'relatedTo'];
  obj(s, withIdentity ? ['iri', 'identifier', 'owner', ...keys] : keys, what);
  return {
    ...(withIdentity ? { iri: checkIri(s.iri, `${what}.iri`), identifier: rOpt(s.identifier, `${what}.identifier`), owner: rOptIri(s.owner, `${what}.owner`) } : {}),
    name: rOpt(s.name, `${what}.name`), tags: rList(s.tags, `${what}.tags`, rStr), priority: rOpt(s.priority, `${what}.priority`),
    currentVersion: rOptIri(s.currentVersion, `${what}.currentVersion`), relatedTo: rList(s.relatedTo, `${what}.relatedTo`, checkIri),
  };
}

/** #1582 — one delivery step node. `index` is the delivery's version this step makes (1 for the `offered` step of a create). */
function canonStep(s, what) {
  obj(s, ['iri', 'index', 'state', 'at', 'source', 'creator', 'attempt', 'reason', 'text', 'traceId', 'ofModelCall'], what);
  return {
    iri: checkIri(s.iri, `${what}.iri`), index: intLit(s.index, `${what}.index`), state: rStr(s.state, `${what}.state`),
    at: rStr(s.at, `${what}.at`), source: rStr(s.source, `${what}.source`), creator: rOpt(s.creator, `${what}.creator`),
    attempt: rCount(s.attempt, `${what}.attempt`), reason: rOpt(s.reason, `${what}.reason`), text: rOpt(s.text, `${what}.text`),
    traceId: rOpt(s.traceId, `${what}.traceId`), ofModelCall: rOptIri(s.ofModelCall, `${what}.ofModelCall`),
  };
}

// #1762 S2 (contract v2.2) — every field of a refusal is checked against the SAME closed registries the builder uses
// (core/refusal-record.mjs), so a direct `refusal.record` that skips the builder still cannot store an unregistered code,
// rule, route or action. The identity is re-derived here: a requestId-scoped opId must be the hash of (seat, route,
// requestId), and a node IRI must be its opId's, so a retried refusal cannot land a second record and two scopes never share.
function canonRefusal(r, opId) {
  obj(r, ['iri', 'route', 'refusedAction', 'status', 'code', 'rule', 'entityKind', 'entityId', 'requestId', 'associatedWith'], 'refusal');
  const iri = checkIri(r.iri, 'refusal.iri');
  if (iri !== RF.refusalIriOf(opId)) fail('refusal.iri must be the IRI its opId derives (refusalIriOf)');
  const listed = (v, k, ok, optional) => {
    if (optional && v === null) return null;
    if (v !== RF.UNLISTED && !(typeof v === 'string' && ok(v))) fail(`refusal.${k}: not in its registry (a refusal stores only registered values, else unlisted)`);
    return v;
  };
  const route = listed(r.route, 'route', (v) => RF.ROUTE_TEMPLATES.has(v) || Object.hasOwn(RF.ADAPTER_ROUTES, v));
  const refusedAction = r.refusedAction;
  if (refusedAction !== RF.refusedActionOf(route)) fail('refusal.refusedAction must be the action its route names');
  const code = listed(r.code ?? null, 'code', (v) => RF.REFUSAL_CODES.has(v), true);
  const rule = listed(r.rule ?? null, 'rule', (v) => RF.REFUSAL_RULES.has(v), true);
  const shaped = (v, k, re) => { if (v == null) return null; if (typeof v !== 'string' || !re.test(v)) fail(`refusal.${k}: not its id shape`); return v; };
  const entityKind = shaped(r.entityKind, 'entityKind', RF.ENTITY_KIND_RE);
  if (entityKind == null) fail('refusal.entityKind is required');
  const status = intLit(r.status, 'refusal.status');
  if (BigInt(status) < 400n || BigInt(status) > 599n) fail('refusal.status must be 400-599');
  const associatedWith = checkIri(r.associatedWith, 'refusal.associatedWith');
  if (!/^https:\/\/scrumboard\.local\/person\/[a-z0-9][a-z0-9_-]{0,63}$/.test(associatedWith) && associatedWith !== RF.REFUSAL_UNKNOWN) fail('refusal.associatedWith must be a seat Person IRI or scrum:unknown');
  const requestId = shaped(r.requestId, 'requestId', RF.REQUEST_ID_RE);
  if (requestId != null ? opId !== RF.refusalOpId(associatedWith, route, requestId) : !/^urn:ex:op\/refused\/fresh-[0-9a-f-]{36}$/.test(opId)) {
    fail('a refusal\'s opId is urn:ex:op/refused/<sha256(seat, route, requestId)> with a requestId, else refused/fresh-<uuid>');
  }
  return { iri, route, refusedAction, status, code, rule, entityKind, entityId: shaped(r.entityId, 'entityId', RF.ENTITY_ID_RE), requestId, associatedWith };
}

// #2278 — the concept pass writes ONLY these SKOS terms, each from one assertion type: a relation is broader/narrower/
// exactMatch to a concept IRI, an alias is exactMatch to its canonical concept, and a definition or scope note is a literal.
// #2589 — a statement is skos:note with the passage and verbatim span it rests on; an everydayName is skos:altLabel with
// no passage/span but a mandatory source (prov:wasDerivedFrom). Each literal predicate belongs to exactly ONE type, so a
// withdrawal can recover the kind from its quoted triple without ambiguity. A statement whose raw span crosses a passage
// boundary also carries the LAST passage it reaches (`lastPassage`), so one passage IRI never claims the whole span sits
// inside the first block.
const SKOS_NS = 'http://www.w3.org/2004/02/skos/core#';
const CONSOLIDATION_PREDICATES = Object.freeze({
  relation: [`${SKOS_NS}broader`, `${SKOS_NS}narrower`, `${SKOS_NS}exactMatch`], alias: [`${SKOS_NS}exactMatch`],
  definition: [`${SKOS_NS}definition`], scopeNote: [`${SKOS_NS}scopeNote`],
  statement: [`${SKOS_NS}note`], everydayName: [`${SKOS_NS}altLabel`],
  // #2600 — an everyday question a sentence answers: its subject is the SENTENCE's own assertion IRI (never a concept), so
  // two documents with one identical sentence keep two parents. A model suggested it; it is never the document's words.
  question: [LOGBORN_TERMS.answersQuestion],
});
const CONSOLIDATION_LITERAL = new Set(['definition', 'scopeNote', 'statement', 'everydayName', 'question']);
const ASSERTION_IRI_PREFIX = 'https://scrumboard.local/assertion/';
/** #2600 — the status a consolidation assertion carries while live: a question is a model's suggestion. */
const liveStatusOf = (triple) => (triple?.predicate === LOGBORN_TERMS.answersQuestion ? 'machine-suggested' : 'machine-consolidated');
function canonConsolidation(i) {
  const run = checkIri(i.run, 'run');
  const quoted = (t, type, what) => {
    const q = obj(t, ['subject', 'predicate', 'object', 'literal'], what);
    const predicate = checkIri(q.predicate, `${what}.predicate`);
    if (!CONSOLIDATION_PREDICATES[type].includes(predicate)) fail(`${what}.predicate must be one of the skos terms a ${type} writes: ${CONSOLIDATION_PREDICATES[type].join(', ')}`);
    if (CONSOLIDATION_LITERAL.has(type)) {
      if (q.object != null || q.literal == null) fail(`${what}: a ${type} quotes a literal, never an object`);
      return { subject: checkIri(q.subject, `${what}.subject`), predicate, object: null, literal: rStr(q.literal, `${what}.literal`) };
    }
    if (q.literal != null || q.object == null) fail(`${what}: a ${type} quotes an object (a concept IRI), never a literal`);
    return { subject: checkIri(q.subject, `${what}.subject`), predicate, object: checkIri(q.object, `${what}.object`), literal: null };
  };
  if (i.kind === 'consolidation.withdraw') {
    if (!['withdraw', 'restore'].includes(i.direction)) fail('direction must be withdraw or restore');
    const assertions = rList(i.assertions, 'assertions', (a, k) => {
      const x = obj(a, ['iri', 'triple'], k);
      const t = obj(x.triple, ['subject', 'predicate', 'object', 'literal'], `${k}.triple`);
      const type = Object.keys(CONSOLIDATION_PREDICATES).find((ty) => CONSOLIDATION_PREDICATES[ty].includes(t.predicate) && CONSOLIDATION_LITERAL.has(ty) === (t.literal != null));
      if (!type) fail(`${k}.triple is not one the concept pass writes`);
      return { iri: checkIri(x.iri, `${k}.iri`), triple: quoted(t, type, `${k}.triple`) };
    });
    if (!assertions.length) fail('a consolidation.withdraw names at least one assertion');
    return { run, direction: i.direction, assertions, at: rStr(i.at, 'at') };
  }
  const assertions = rList(i.assertions, 'assertions', (a, k) => {
    const x = obj(a, ['iri', 'type', 'triple', 'passage', 'lastPassage', 'span', 'spanMask', 'source'], k);
    const type = rStr(x.type, `${k}.type`);
    if (!CONSOLIDATION_PREDICATES[type]) fail(`${k}.type must be one of ${Object.keys(CONSOLIDATION_PREDICATES).join(', ')}`);
    const passage = rOptIri(x.passage, `${k}.passage`); const lastPassage = rOptIri(x.lastPassage, `${k}.lastPassage`);
    const span = rOpt(x.span, `${k}.span`);
    let spanMask = null;
    if (x.spanMask !== undefined && x.spanMask !== null) {
      if (type !== 'statement') fail(`${k}: only a statement carries spanMask`);
      if (!Array.isArray(x.spanMask) || !x.spanMask.length) fail(`${k}.spanMask must be a non-empty array of [start, end] ranges`);
      spanMask = x.spanMask.map((r, n) => {
        if (!Array.isArray(r) || r.length !== 2 || !Number.isInteger(r[0]) || !Number.isInteger(r[1]) || r[0] < 0 || r[1] <= r[0]) {
          fail(`${k}.spanMask[${n}] must be [start, end] with 0 <= start < end`);
        }
        return r;
      });
      if (span == null || spanMask.some(([, end]) => end > span.length)) fail(`${k}.spanMask must lie inside the span`);
    }
    const source = rOptIri(x.source, `${k}.source`);
    const triple = quoted(x.triple, type, `${k}.triple`);
    if (type === 'everydayName' || type === 'question') {
      if (source == null) fail(`${k}: an ${type} carries its source (prov:wasDerivedFrom)`);
      if (passage != null || lastPassage != null || span != null) fail(`${k}: an ${type} carries no passage and no span`);
      if (type === 'question' && !triple.subject.startsWith(ASSERTION_IRI_PREFIX)) {
        fail(`${k}: a question is about one sentence claim (${ASSERTION_IRI_PREFIX}…), never a concept`);
      }
    } else {
      if (source != null) fail(`${k}: only an everydayName or a question carries a source`);
      if (lastPassage != null && (passage == null || lastPassage === passage)) fail(`${k}: lastPassage needs a different first passage`);
      if (type !== 'statement' && lastPassage != null) fail(`${k}: only a statement carries lastPassage`);
      if (type !== 'alias' && (passage == null || span == null)) fail(`${k}: a ${type} carries the passage and the verbatim span it rests on`);
      if (type === 'statement' && span != null && !span.trim()) fail(`${k}: a statement carries a non-empty verbatim span`);
      if (type === 'statement' && !sameWords(triple.literal, span, spanMask ? { mask: spanMask } : {})) fail(`${k}: a statement span must hold the same words in the same order as its sentence`);
    }
    return { iri: checkIri(x.iri, `${k}.iri`), type, triple, passage, span,
      ...(spanMask == null ? {} : { spanMask }),
      ...(lastPassage == null ? {} : { lastPassage }), ...(source == null ? {} : { source }) };
  });
  if (!assertions.length) fail('a consolidation.publish carries at least one assertion');
  const rp = obj(i.report, ['iri', 'published', 'at', 'questionTotal', 'questionSource'], 'report');
  if (rp.published !== assertions.length) fail('report.published must equal the number of assertions this write carries');
  // #2600 — the LAST write of a question load says how many questions the whole load wrote, and for which document; the
  // door counts a document as covered only when that record exists and matches the load's live question claims
  let finished = {};
  if (rp.questionTotal != null || rp.questionSource != null) {
    if (!assertions.every((a) => a.type === 'question')) fail('report.questionTotal: only a write of questions records a finished question load');
    if (!Number.isInteger(rp.questionTotal) || rp.questionTotal < assertions.length) fail('report.questionTotal must be a whole number, at least this write\'s questions');
    const src = checkIri(rp.questionSource, 'report.questionSource');
    if (!assertions.every((a) => a.source === src)) fail('report.questionSource must be the source every question of the load was written for');
    finished = { questionTotal: String(rp.questionTotal), questionSource: src };
  }
  return { run, assertions, report: { iri: checkIri(rp.iri, 'report.iri'), published: String(rp.published), at: rStr(rp.at, 'report.at'), ...finished } };
}

function canonicalizeRecord(i) {
  const allowed = ['kind', 'opId', 'actor', 'evidence', 'people', ...RECORD_FIELDS[i.kind], ...(RECORD_HISTORY[i.kind] ? ['history'] : [])];   // #1762 S1b
  for (const k of Object.keys(i)) if (!allowed.includes(k)) fail(`unknown field ${k} for kind ${i.kind}`);
  const opId = checkIri(i.opId, 'opId');
  if (!opId.startsWith(`${NS}op/`)) fail(`opId must be under ${NS}op/`);
  const actor = checkIri(i.actor, 'actor');
  const evidence = [...new Set((i.evidence || []).map((e, k) => checkIri(e, `evidence[${k}]`)))].sort();
  const people = canonPeople(i.people ?? [], 'people');
  let record;
  if (i.kind === 'person.import') {
    if (!people.length) fail('a person.import carries at least one Person');
    record = {};
  } else if (i.kind === 'memory.create') {
    const memory = canonMemoryState(i.memory, 'memory', true);
    const versions = canonVersions(i.versions ?? [], 'versions');
    if (versions.some((v) => v.iri === memory.iri)) fail('a version IRI equals the memory IRI');
    record = { memory, versions };
  } else if (i.kind === 'memory.revise') {
    const t = obj(i.target, ['iri', 'expectedVersion'], 'target');
    const target = { iri: checkIri(t.iri, 'target.iri'), expectedVersion: intLit(t.expectedVersion, 'target.expectedVersion') };
    const set = canonMemoryState(i.set, 'set', false);
    const versions = canonVersions(i.versions ?? [], 'versions');
    if (versions.some((v) => v.iri === target.iri)) fail('a version IRI equals the memory IRI');
    record = { target, set, versions };
  } else if (i.kind === 'decision.create') {
    const d = obj(i.decision, ['iri', 'identifier', 'statement', 'decidedBy', 'constrains', 'reopensIf', 'dateCreated', 'supersedes', 'duplicateOf'], 'decision');
    record = { decision: {
      iri: checkIri(d.iri, 'decision.iri'), identifier: rOpt(d.identifier, 'decision.identifier'),
      statement: rOpt(d.statement, 'decision.statement'), decidedBy: rOptIri(d.decidedBy, 'decision.decidedBy'),
      constrains: rList(d.constrains, 'decision.constrains', rStr), reopensIf: rOpt(d.reopensIf, 'decision.reopensIf'),
      dateCreated: rOpt(d.dateCreated, 'decision.dateCreated'),
      supersedes: rList(d.supersedes, 'decision.supersedes', checkIri), duplicateOf: rList(d.duplicateOf, 'decision.duplicateOf', checkIri),
    } };
    const D = record.decision;
    if ([...D.supersedes, ...D.duplicateOf].includes(D.iri)) fail('a decision cannot relate to itself');
  } else if (i.kind === 'extraction.publish' || i.kind === 'extraction.part') {
    // #1810 — one run's whole output. The WRITER (core/knowledge-extraction.mjs) has already refused any quoted predicate
    // outside the registered set; the compiler checks shape only. Assertion and rejected IRIs are fresh (uuids, or
    // <run>/rejected/<n>); the SourceVersion's IRI is derived from its hash and is deliberately NOT fresh, so the same
    // bytes published by a second run re-assert the same triples instead of failing the precondition.
    const run = checkIri(i.run, 'run');
    const sv = obj(i.source, ['iri', 'contentHash', 'contentUrl', 'encodingFormat', 'retrievedAt', 'retrievedFrom', 'wasDerivedFrom', 'url', 'name', 'abstract'], 'source');
    const source = {
      iri: checkIri(sv.iri, 'source.iri'), contentHash: rStr(sv.contentHash, 'source.contentHash'), contentUrl: rStr(sv.contentUrl, 'source.contentUrl'),
      encodingFormat: rOpt(sv.encodingFormat, 'source.encodingFormat'), retrievedAt: rOpt(sv.retrievedAt, 'source.retrievedAt'), retrievedFrom: rOpt(sv.retrievedFrom, 'source.retrievedFrom'),
      wasDerivedFrom: rOptIri(sv.wasDerivedFrom, 'source.wasDerivedFrom'),
      url: rOpt(sv.url, 'source.url'), name: rOpt(sv.name, 'source.name'), abstract: rOpt(sv.abstract, 'source.abstract'),
    };
    const quoted = (t, what) => {
      const q = obj(t, ['subject', 'predicate', 'object', 'literal'], what);
      if ((q.object == null) === (q.literal == null)) fail(`${what} names exactly one of object (an IRI) or literal`);
      return { subject: checkIri(q.subject, `${what}.subject`), predicate: checkIri(q.predicate, `${what}.predicate`),
        object: q.object == null ? null : checkIri(q.object, `${what}.object`), literal: q.literal == null ? null : rStr(q.literal, `${what}.literal`) };
    };
    const assertions = rList(i.assertions, 'assertions', (a, k) => {
      const x = obj(a, ['iri', 'triple', 'type', 'passage', 'span', 'gist', 'proposedPredicate'], `assertions[${k}]`);
      return { iri: checkIri(x.iri, `assertions[${k}].iri`), triple: quoted(x.triple, `assertions[${k}].triple`), type: rStr(x.type, `assertions[${k}].type`),
        passage: checkIri(x.passage, `assertions[${k}].passage`), span: rStr(x.span, `assertions[${k}].span`),
        gist: rOpt(x.gist, `assertions[${k}].gist`), proposedPredicate: rOpt(x.proposedPredicate, `assertions[${k}].proposedPredicate`) };
    });
    const rejected = rList(i.rejected, 'rejected', (r, k) => {
      const x = obj(r, ['iri', 'reason', 'passage', 'span', 'type', 'detail'], `rejected[${k}]`);
      return { iri: checkIri(x.iri, `rejected[${k}].iri`), reason: rStr(x.reason, `rejected[${k}].reason`), passage: rOptIri(x.passage, `rejected[${k}].passage`),
        span: rOpt(x.span, `rejected[${k}].span`), type: rOpt(x.type, `rejected[${k}].type`), detail: rOpt(x.detail, `rejected[${k}].detail`) };
    });
    const num = (v, what) => { if (!Number.isInteger(v) || v < 0) fail(`${what} must be a non-negative integer`); return String(v); };
    if (i.kind === 'extraction.part') {
      // #2396 — one part of a large run. Its claims and rejections are written PENDING (planRecord), so no reader keyed on
      // `a Assertion` sees a run until its finalising publish retypes them with the report. A part never names the source:
      // a run that is never finished must not label it (R10b). It carries no report: the report is written last, alone.
      const pos = (v, what) => { if (!Number.isInteger(v) || v < 1) fail(`${what} must be a positive integer`); return v; };
      const parts = pos(i.parts, 'parts'); const part = pos(i.part, 'part');
      if (parts < 2) fail('parts must be at least 2: a run that fits one update is an extraction.publish');
      if (part >= parts) fail(`part ${part} of ${parts}: the last part is the run's finalising extraction.publish, so a part is numbered below parts`);
      if (assertions.length + rejected.length === 0) fail('an extraction.part carries at least one assertion or rejected proposal');
      if (source.name != null || source.abstract != null) fail('an extraction.part never names the source: only the run\'s finalising extraction.publish may (R10b)');
      record = { run, source, assertions, rejected, part: String(part), parts: String(parts), at: rStr(i.at, 'at') };
    } else {
      const rp = obj(i.report, ['iri', 'outcome', 'proposals', 'spanInventions', 'providerFailures', 'published', 'at', 'models'], 'report');
      const report = { iri: checkIri(rp.iri, 'report.iri'), outcome: rStr(rp.outcome, 'report.outcome'), proposals: num(rp.proposals, 'report.proposals'),
        spanInventions: num(rp.spanInventions, 'report.spanInventions'), providerFailures: num(rp.providerFailures, 'report.providerFailures'),
        published: num(rp.published, 'report.published'), at: rStr(rp.at, 'report.at'), models: reportModels(rp.models) };
      if (!['complete', 'partial', 'failed'].includes(report.outcome)) fail('report.outcome must be complete, partial or failed');
      if (report.outcome === 'complete' && report.published === '0') fail('a run that published nothing is never complete');
      if (i.promote == null) {
        if (report.published !== String(assertions.length)) fail(`report.published (${report.published}) must count this update's ${assertions.length} assertions`);
        record = { run, source, assertions, rejected, report };
      } else {
        // #2396 — the finalising publish of a large run: the report, and the retype of the run's pending parts, guarded on
        // their counts. NOTHING else rides in it: SPARQL Update instantiates the template once per retyped row, so a constant
        // beside the retype is paid N times (measured 12-18: 3,173 rows, 10 constants 164 ms, 300 constants 4.4 s, 1,400 30.4 s)
        // the EXPECTED ids, not counts: a missing claim plus an unexpected one in its place has the same count (review 03:32Z)
        const pr = obj(i.promote, ['assertions', 'rejected'], 'promote');
        const ids = (v, what) => {
          // checked on the array as given: rList canonicalises to a sorted SET, which would fold a repeat away silently
          if (Array.isArray(v) && new Set(v).size !== v.length) fail(`${what} names each id once`);
          return rList(v, what, (x, k) => checkIri(x, `${what}[${k}]`));
        };
        const promote = { assertions: ids(pr.assertions, 'promote.assertions'), rejected: ids(pr.rejected, 'promote.rejected') };
        if (assertions.length || rejected.length) fail('a finalising extraction.publish (promote) carries no assertions or rejected proposals: its parts wrote them');
        if (report.published !== String(promote.assertions.length)) fail(`report.published (${report.published}) must equal the ${promote.assertions.length} assertions it promotes: the report counts what the retype publishes`);
        record = { run, source, assertions, rejected, report, promote };
      }
    }
  } else if (i.kind === 'consolidation.publish' || i.kind === 'consolidation.withdraw') {
    record = canonConsolidation(i);
  } else if (i.kind === 'link.propose') {
    // #1851 — the IRI is derived from the span key (core/knowledge-linking.mjs linkIri), so a re-extracted claim names the SAME
    // node and the freshness guard refuses it: the compiler checks that derivation rather than trusting the caller's IRI.
    const unit = (v, what) => { if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) fail(`${what}: a score is a number in [0, 1]`); return String(v); };
    const links = rList(i.links, 'links', (l, what) => {
      const x = obj(l, ['iri', 'assertion', 'card', 'score', 'minScore', 'query', 'spanKey', 'model'], what);
      const spanKey = rStr(x.spanKey, `${what}.spanKey`);
      const iri = checkIri(x.iri, `${what}.iri`);
      if (iri !== `https://scrumboard.local/link/${createHash('sha256').update(spanKey).digest('hex')}`) fail(`${what}.iri must be link/<sha256(spanKey)>`);
      const query = rStr(x.query, `${what}.query`);
      if (!query.trim()) fail(`${what}.query is empty: a link records the text that found it`);
      return { iri, assertion: checkIri(x.assertion, `${what}.assertion`), card: checkIri(x.card, `${what}.card`), score: unit(x.score, `${what}.score`),
        minScore: unit(x.minScore, `${what}.minScore`), query, spanKey, model: rStr(x.model, `${what}.model`) };
    });
    if (links.length === 0) fail('a link.propose carries at least one link');
    if (new Set(links.map((l) => l.iri)).size !== links.length) fail('a link.propose names each link once');
    record = { links, at: rStr(i.at, 'at') };
  } else if (i.kind === 'link.attach') {
    // #1905 — a hand link carries no score, minScore, query or model: it was not found by a search, and inventing those to
    // pass link.propose's validator would be fabricating a measurement. It carries a REASON instead, required: the line this
    // claim would add to the card (#1899's rule as a field). The IRI is derived from the span key exactly as link.propose's
    // is, so a hand link and a machine link for the same claim and card are ONE node, and whichever comes second is refused.
    // Stricter than link.propose: the span key must name the card the link names, so a key minted for another card cannot
    // carry this one.
    const l = obj(i.link, ['iri', 'assertion', 'card', 'spanKey', 'reason'], 'link');
    const key = rStr(l.spanKey, 'link.spanKey');
    const iri = checkIri(l.iri, 'link.iri');
    if (iri !== `https://scrumboard.local/link/${createHash('sha256').update(key).digest('hex')}`) fail('link.iri must be link/<sha256(spanKey)>');
    const card = checkIri(l.card, 'link.card');
    const k = /^span:[0-9a-f]{64}\|([^|\s]+)$/.exec(key);
    if (!k || card !== `https://scrumboard.local/entity/${k[1]}`) fail('link.spanKey must be span:<sha256>|<card id> for the card the link names');
    const reason = typeof l.reason === 'string' ? l.reason.trim() : '';
    if (!reason) fail('link.reason is required: the one line this claim would add to the card. A link nobody can say why about is a guess');
    if (/[\r\n]/.test(reason)) fail('link.reason is one line');
    if (reason.length > ATTACH_REASON_MAX) fail(`link.reason is at most ${ATTACH_REASON_MAX} characters: one line, not a note`);
    record = { link: { iri, assertion: checkIri(l.assertion, 'link.assertion'), card, spanKey: key, reason }, at: rStr(i.at, 'at') };
  } else if (i.kind === 'link.decide') {
    // #1851 — a confirm names the card the seat was working on (steward 52709): it is the moment #1850's "used" count reads,
    // so it is never unattributed. A dismiss needs none. The decision node is fresh and lives under its link.
    const link = checkIri(i.link, 'link');
    if (!/^https:\/\/scrumboard\.local\/link\/[0-9a-f]{64}$/.test(link)) fail('link must be a link/<sha256> IRI');
    if (!['confirmed', 'dismissed'].includes(i.verdict)) fail('verdict must be confirmed or dismissed');
    const decision = checkIri(i.decision, 'decision');
    if (!decision.startsWith(`${link}/decision/`)) fail('decision must live under its link: <link>/decision/<id>');
    const workingOn = rOptIri(i.workingOn, 'workingOn');
    if (i.verdict === 'confirmed' && workingOn == null) fail('a confirm names workingOn, the card the seat was working on: an unattributed confirm cannot be counted as used');
    // #1852 — a dismiss is ONE SEAT'S and leaves the link's status alone. It retires the link for everyone only when it names
    // another seat's standing dismissal (`retiresWith`); the plan guards that the graph agrees. The field is in the record
    // only when present, as #1744's added fields are, so a write without it canonicalizes exactly as it did.
    const retiresWith = rOptIri(i.retiresWith, 'retiresWith');
    if (retiresWith != null) {
      if (i.verdict !== 'dismissed') fail('only a dismiss retires a link: retiresWith rides a dismissed verdict');
      if (!retiresWith.startsWith(`${link}/decision/`)) fail('retiresWith must be a decision of this link: <link>/decision/<id>');
      if (retiresWith === decision) fail('a dismiss cannot retire with itself: retiresWith names ANOTHER seat\'s dismissal');
    }
    record = { link, verdict: i.verdict, decision, workingOn, ...(retiresWith != null ? { retiresWith } : {}), at: rStr(i.at, 'at') };
  } else if (i.kind === 'link.show') {
    // #1852 — one node per (seat, link): the IRI is derived from the link and the ACTOR (core/knowledge-delivery.mjs showIri),
    // and the compiler checks that derivation, so a second showing names the same node and the freshness guard refuses it.
    // That is what keeps #1850's "shown" a count of links and never a count of re-reads.
    if (!['claim', 'get'].includes(i.how)) fail('how must be claim or get: the two places a link is delivered');
    const showings = rList(i.showings, 'showings', (x, what) => {
      const sh = obj(x, ['iri', 'link'], what);
      const link = checkIri(sh.link, `${what}.link`);
      if (!/^https:\/\/scrumboard\.local\/link\/[0-9a-f]{64}$/.test(link)) fail(`${what}.link must be a link/<sha256> IRI`);
      const iri = checkIri(sh.iri, `${what}.iri`);
      if (iri !== `${link}/shown/${createHash('sha256').update(actor).digest('hex')}`) fail(`${what}.iri must be <link>/shown/<sha256(actor)>`);
      return { iri, link };
    });
    if (showings.length === 0) fail('a link.show carries at least one showing');
    if (new Set(showings.map((x) => x.link)).size !== showings.length) fail('a link.show names each link once');
    record = { showings, card: checkIri(i.card, 'card'), how: i.how, at: rStr(i.at, 'at') };
  } else if (i.kind === 'recall.offer') {
    // #1689 — one node per (post, source): the IRI is derived from both (core/knowledge-recall.mjs offerIri) and checked here,
    // so a retry after a write that did land names the same node and is refused, never doubled. A post is a schema:Comment at
    // entity/<id>, which the plan checks; the post itself is never rewritten.
    const post = checkIri(i.post, 'post');
    if (!post.startsWith(ENTITY_IRI)) fail(`post must be a post's entity IRI (${ENTITY_IRI}<id>)`);
    const unit = (v, what) => { if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) fail(`${what}: a score is a number in [0, 1]`); return v; };
    const offers = rList(i.offers, 'offers', (x, what) => {
      const o = obj(x, ['iri', 'source', 'assertion', 'score', 'bar'], what);
      const source = checkIri(o.source, `${what}.source`);
      const iri = checkIri(o.iri, `${what}.iri`);
      if (iri !== `https://scrumboard.local/recall/${createHash('sha256').update(`${post}\n${source}`).digest('hex')}`) fail(`${what}.iri must be recall/<sha256(post "\\n" source)>`);
      const score = unit(o.score, `${what}.score`); const bar = unit(o.bar, `${what}.bar`);
      if (score < bar) fail(`${what}.score is below its bar: an offer is made only above it`);
      return { iri, source, assertion: checkIri(o.assertion, `${what}.assertion`), score: String(score), bar: String(bar) };
    });
    if (offers.length === 0) fail('a recall.offer carries at least one offer');
    if (new Set(offers.map((o) => o.source)).size !== offers.length) fail('a recall.offer names each source once');
    record = { post, offers, at: rStr(i.at, 'at') };
  } else if (i.kind === 'recall.open') {
    // #1689 — one node per (offer, opener), derived and checked. `via` says plainly whether a seat opened it or a browser with no
    // seat did (the board's own identity stands for that browser).
    const offer = checkIri(i.offer, 'offer');
    if (!/^https:\/\/scrumboard\.local\/recall\/[0-9a-f]{64}$/.test(offer)) fail('offer must be a recall/<sha256> IRI');
    const opening = checkIri(i.opening, 'opening');
    if (opening !== `${offer}/opened/${createHash('sha256').update(actor).digest('hex')}`) fail('opening must be <offer>/opened/<sha256(actor)>');
    if (!['seat', 'browser'].includes(i.via)) fail('via must be seat or browser');
    record = { opening, offer, via: i.via, at: rStr(i.at, 'at') };
  } else if (i.kind === 'recall.read') {
    // #1689 — one node per (post, seat), derived and checked: a re-read names the same node and is refused.
    const post = checkIri(i.post, 'post');
    if (!post.startsWith(ENTITY_IRI)) fail(`post must be a post's entity IRI (${ENTITY_IRI}<id>)`);
    const read = checkIri(i.read, 'read');
    if (read !== `https://scrumboard.local/recall/read/${createHash('sha256').update(`${post}\n${actor}`).digest('hex')}`) fail('read must be recall/read/<sha256(post "\\n" actor)>');
    record = { read, post, at: rStr(i.at, 'at') };
  } else if (i.kind === 'delivery.retrieved') {
    // #1902 — the actor IS the seat whose row it is: a mark records what that seat's own credential did, never a claim about it
    const target = checkIri(i.target, 'target');
    if (!/^https:\/\/scrumboard\.local\/delivery\/[A-Za-z0-9-]{1,64}$/.test(target)) fail('target must be a delivery IRI');
    const seat = rStr(i.seat, 'seat');
    if (!SEAT_KEY_RE.test(seat)) fail('seat must be a seat key');
    if (actor !== `urn:ex:seat/${seat}`) fail(`actor must be the seat's own (urn:ex:seat/${seat}): a mark is the seat's act`);
    record = { target, seat, at: rStr(i.at, 'at') };
  } else if (i.kind === 'delivery.markOpen' || i.kind === 'delivery.markInTurn') {
    // #2380 (open) and #1776 (in turn) — the backfill's one write. `version` is the delivery's version as the backfill READ it: the mark applies only if
    // the node is still at that version, so a step that lands between the read and this write makes it PRECONDITION_FAILED.
    const target = checkIri(i.target, 'target');
    if (!/^https:\/\/scrumboard\.local\/delivery\/[A-Za-z0-9-]{1,64}$/.test(target)) fail('target must be a delivery IRI');
    const seat = rStr(i.seat, 'seat');
    if (!SEAT_KEY_RE.test(seat)) fail('seat must be a seat key');
    record = { target, seat, version: intLit(i.version, 'version') };
  } else if (i.kind === 'seat.latestFetched') {
    const seat = rStr(i.seat, 'seat');
    if (!SEAT_KEY_RE.test(seat)) fail('seat must be a seat key');
    if (actor !== `urn:ex:seat/${seat}`) fail(`actor must be the seat's own (urn:ex:seat/${seat})`);
    const node = checkIri(i.node, 'node');
    if (node !== `${LATEST_FETCHED_IRI}${seat}`) fail(`node must be ${LATEST_FETCHED_IRI}<seat>`);
    const post = checkIri(i.post, 'post');
    if (!post.startsWith(ENTITY_IRI)) fail(`post must be a post's entity IRI (${ENTITY_IRI}<id>)`);
    if (!Number.isSafeInteger(i.seq) || i.seq <= 0) fail('seq must be a positive safe integer (the post\'s postSeq)');
    record = { node, seat, post, seq: String(i.seq), postAt: rOpt(i.postAt, 'postAt'), at: rStr(i.at, 'at') };
  } else if (i.kind === 'delivery.received') {
    // #1902 — the actor IS the seat whose row it is: a receipt records what that seat's own side did, never a claim about it
    const target = checkIri(i.target, 'target');
    if (!/^https:\/\/scrumboard\.local\/delivery\/[A-Za-z0-9-]{1,64}$/.test(target)) fail('target must be a delivery IRI');
    const seat = rStr(i.seat, 'seat');
    if (!SEAT_KEY_RE.test(seat)) fail('seat must be a seat key');
    if (actor !== `urn:ex:seat/${seat}`) fail(`actor must be the seat's own (urn:ex:seat/${seat}): a receipt is the seat's act`);
    record = { target, seat, at: rStr(i.at, 'at') };
  } else if (i.kind === 'post.create') {
    // #1574 C3c — every field comes from the outbox entry's frozen payload plus the two values the server fixed once
    // at the first publish attempt (publicationAt, postSeq). All of it is in `record`, so all of it is digest-covered.
    const p = obj(i.post, ['id', 'body', 'author', 'originActor', 'origin', 'occurredAt', 'publicationAt', 'postSeq', 'mentions'], 'post');
    const o = obj(p.origin, ['mutationId', 'slot'], 'post.origin');
    if (!Number.isSafeInteger(p.postSeq) || p.postSeq <= 0) fail('post.postSeq must be a positive safe integer');
    const seat = (v, what) => { const x = rStr(v, what); if (!x) fail(`${what} is empty`); return checkIri(`${PERSON_IRI}${x}`, what); };
    record = { post: {
      iri: checkIri(`${ENTITY_IRI}${rStr(p.id, 'post.id')}`, 'post.id'), body: rStr(p.body, 'post.body'),
      author: seat(p.author, 'post.author'), originActor: seat(p.originActor, 'post.originActor'),
      mutationId: rStr(o.mutationId, 'post.origin.mutationId'), slot: rStr(o.slot, 'post.origin.slot'),
      occurredAt: rStr(p.occurredAt, 'post.occurredAt'), publicationAt: rStr(p.publicationAt, 'post.publicationAt'),
      postSeq: p.postSeq, mentions: rList(p.mentions, 'post.mentions', rStr),
    } };
  } else if (i.kind === 'post.import' || i.kind === 'post.write') {
    // #1574 R0 (and R2's post.write, which writes the same shape) — a document post copied as it is stored: only the SETTLED fields exist here, so nothing unsettled can be
    // dropped on the way in (the backfill refuses a post that carries one). createdAt is the stored time, never now.
    const p = obj(i.post, ['id', 'body', 'author', 'createdAt', 'attachedTo', 'mentions', 'postSeq', 'conversation', 'onBehalfOf', 'recovered', 'opId', 'origin', 'attachments', 'originalAuthorToken', 'authorCorrectedAt', 'authorCorrectedBy'], 'post');
    if (!Number.isSafeInteger(p.postSeq) || p.postSeq <= 0) fail('post.postSeq must be a positive safe integer');
    const author = rStr(p.author, 'post.author'); if (!author) fail('post.author is empty');
    const about = rOpt(p.attachedTo, 'post.attachedTo');
    const iri = checkIri(`${ENTITY_IRI}${rStr(p.id, 'post.id')}`, 'post.id');
    const conv = rOpt(p.conversation, 'post.conversation');
    let origin = null;
    if (p.origin != null) {
      const o = obj(p.origin, ['mutationId', 'slot', 'occurredAt'], 'post.origin');
      origin = { mutationId: rStr(o.mutationId, 'post.origin.mutationId'), slot: rStr(o.slot, 'post.origin.slot'), occurredAt: rOpt(o.occurredAt, 'post.origin.occurredAt') };
    }
    if (p.attachments != null && !Array.isArray(p.attachments)) fail('post.attachments must be an array');
    const attachments = (p.attachments || []).map((a, k) => {
      const w = `post.attachments[${k}]`; obj(a, ['id', 'mime', 'name', 'size'], w);
      if (!Number.isSafeInteger(a.size) || a.size < 0) fail(`${w}.size must be a non-negative safe integer`);
      return { iri: checkIri(`${iri}/attachment/${k}`, `${w}`), index: k, id: rStr(a.id, `${w}.id`), mime: rStr(a.mime, `${w}.mime`), name: rStr(a.name, `${w}.name`), size: a.size };
    });
    record = { post: {
      iri, body: rStr(p.body, 'post.body'),
      author: checkIri(`${PERSON_IRI}${author}`, 'post.author'), createdAt: rStr(p.createdAt, 'post.createdAt'),
      about: about ? checkIri(`${ENTITY_IRI}${about}`, 'post.attachedTo') : null,
      mentions: rList(p.mentions, 'post.mentions', rStr), postSeq: p.postSeq,
      conversation: conv ? checkIri(`https://scrumboard.local/talk/${conv}`, 'post.conversation') : null,
      onBehalfOf: rOpt(p.onBehalfOf, 'post.onBehalfOf'), recovered: rOpt(p.recovered, 'post.recovered'), opId: rOpt(p.opId, 'post.opId'),
      origin, attachments,
      originalAuthorToken: rOpt(p.originalAuthorToken, 'post.originalAuthorToken'), authorCorrectedAt: rOpt(p.authorCorrectedAt, 'post.authorCorrectedAt'),
      authorCorrectedBy: rOpt(p.authorCorrectedBy, 'post.authorCorrectedBy'),
    } };
  } else if (i.kind === 'post.redact') {
    // #1574 R4a — content-free by construction: the intention names the post and nothing it said.
    const p = obj(i.post, ['id'], 'post');
    record = { post: { iri: checkIri(`${ENTITY_IRI}${rStr(p.id, 'post.id')}`, 'post.id') },
      authorityRef: rStr(i.authorityRef, 'authorityRef'), occurredAt: rStr(i.occurredAt, 'occurredAt') };
  } else if (i.kind === 'cut.record') {
    // #1438 — content-free: who, when, how many turns, and what the turns carried (posts and chat messages, by IRI)
    const c = obj(i.cut, ['iri', 'seat', 'from', 'to', 'turns', 'at', 'posts', 'chats', 'woke'], 'cut');
    const iri = checkIri(c.iri, 'cut.iri');
    if (!iri.startsWith(CUT_IRI)) fail(`cut.iri must be a cut (${CUT_IRI}…)`);
    const list = (v, what, prefix) => {
      if (!Array.isArray(v)) fail(`${what} must be a list`);
      if (v.length > MAX_CUT_LINKS) fail(`${what} holds at most ${MAX_CUT_LINKS}`);
      return [...new Set(v.map((x, j) => {
        const u = checkIri(x, `${what}[${j}]`);
        if (prefix && (!u.startsWith(prefix) || u.startsWith(`${CHAT_IRI}outcome/`))) fail(`${what}[${j}] must start with ${prefix}`);
        return u;
      }))].sort();
    };
    record = { cut: { iri, seat: rStr(c.seat, 'cut.seat'), from: rStr(c.from, 'cut.from'), to: rStr(c.to, 'cut.to'), turns: rCount(c.turns, 'cut.turns'),
      at: rStr(c.at, 'cut.at'), posts: list(c.posts ?? [], 'cut.posts', ENTITY_IRI), chats: list(c.chats ?? [], 'cut.chats', CHAT_IRI),
      // #2787 — which room post woke which of the cut's calls
      woke: ((v) => {
        if (!Array.isArray(v)) fail('cut.woke must be a list');
        if (v.length > MAX_CUT_LINKS) fail(`cut.woke holds at most ${MAX_CUT_LINKS}`);
        return v.map((w, j) => {
          const o = obj(w, ['call', 'post'], `cut.woke[${j}]`);
          return { call: list([o.call], `cut.woke[${j}].call`, CALL_IRI)[0], post: list([o.post], `cut.woke[${j}].post`, ENTITY_IRI)[0] };
        });
      })(c.woke ?? []), keptWakes: c.woke !== undefined } };
  } else if (i.kind === 'cutentry.write') {
    const e = obj(i.entry, ['iri', 'text', 'at'], 'entry');
    const iri = checkIri(e.iri, 'entry.iri');
    if (!iri.startsWith(CUT_IRI)) fail(`entry.iri must be a cut (${CUT_IRI}…)`);
    record = { entry: { iri, text: rStr(e.text, 'entry.text'), at: rStr(e.at, 'entry.at') } };
  } else if (i.kind === 'cutentry.skip') {
    const e = obj(i.entry, ['iri'], 'entry');
    const iri = checkIri(e.iri, 'entry.iri');
    if (!iri.startsWith(CUT_IRI)) fail(`entry.iri must be a cut (${CUT_IRI}…)`);
    if (!CUT_SKIP_REASONS.includes(i.because)) fail(`because must be one of ${CUT_SKIP_REASONS.join(', ')}`);
    // the refused entry's numbers, never its words: a too-long one's size, another one's fault. Left out when absent, so an intention
    // without them is the same record it was before this field existed
    let size = null;
    if (i.size !== undefined && i.size !== null) {
      if (i.because !== 'too-long') fail("size goes only with because 'too-long'");
      const z = obj(i.size, CUT_SKIP_SIZES, 'size');
      size = Object.fromEntries(CUT_SKIP_SIZES.map((k) => [k, rCount(z[k], `size.${k}`)]));
    }
    let fault = null;
    if (i.fault !== undefined && i.fault !== null) {
      if (i.because !== 'check-refused') fail("fault goes only with because 'check-refused'");
      const f = obj(i.fault, ['code', ...CUT_SKIP_FAULT_NUMBERS], 'fault');
      if (!ENTRY_FAULTS.includes(f.code)) fail(`fault.code must be one of ${ENTRY_FAULTS.join(', ')}`);
      fault = { code: f.code, ...Object.fromEntries(CUT_SKIP_FAULT_NUMBERS.map((k) => [k, rCount(f[k], `fault.${k}`)])) };
    }
    record = { entry: { iri }, because: i.because, ...(size ? { size } : {}), ...(fault ? { fault } : {}) };
  } else if (i.kind === 'entrytext.remove') {
    const e = obj(i.entry, ['iri'], 'entry');
    if (!LOOKUP_REMOVAL_REASONS.includes(i.because)) fail(`because must be one of ${LOOKUP_REMOVAL_REASONS.join(', ')}`);
    record = { entry: { iri: checkIri(e.iri, 'entry.iri') }, because: i.because };
  } else if (i.kind === 'lookuptext.remove') {
    // #2657 — content-free: it names the result and why its text goes ('expired': the guest's keep period ran out)
    const r = obj(i.result, ['iri'], 'result');
    if (!LOOKUP_REMOVAL_REASONS.includes(i.because)) fail(`because must be one of ${LOOKUP_REMOVAL_REASONS.join(', ')}`);
    record = { result: { iri: checkIri(r.iri, 'result.iri') }, because: i.because };
  } else if (i.kind === 'chat.redact') {
    // #2660 — content-free by construction, like post.redact: it names the message and nothing it said
    const ch = obj(i.chat, ['iri'], 'chat');
    const iri = checkIri(ch.iri, 'chat.iri');
    if (!iri.startsWith(CHAT_IRI)) fail(`chat.iri must be a chat message (${CHAT_IRI}…)`);
    record = { chat: { iri }, authorityRef: rStr(i.authorityRef, 'authorityRef'), occurredAt: rStr(i.occurredAt, 'occurredAt') };
  } else if (i.kind === 'delivery.create') {
    // #1582 — the delivery's IRI is DERIVED by the caller from (deliveredTo, ofConversation); fresh, so a second create of
    // the same pair is PRECONDITION_FAILED here and the route answers the existing node instead.
    const d = obj(i.delivery, ['iri', 'deliveredTo', 'ofConversation', 'source', 'offeredAt', 'step'], 'delivery');
    record = { delivery: {
      iri: checkIri(d.iri, 'delivery.iri'), deliveredTo: rStr(d.deliveredTo, 'delivery.deliveredTo'),
      ofConversation: checkIri(d.ofConversation, 'delivery.ofConversation'), source: rStr(d.source, 'delivery.source'),
      offeredAt: rStr(d.offeredAt, 'delivery.offeredAt'), step: canonStep(d.step, 'delivery.step'),
    } };
    if (record.delivery.step.index !== '1') fail('delivery.step.index of a create is 1');
  } else if (i.kind === 'delivery.import') {
    // #1582 migration — a delivery moved from the document with its whole history: steps 1..n in order, version n.
    const d = obj(i.delivery, ['iri', 'deliveredTo', 'ofConversation', 'source', 'offeredAt', 'steps'], 'delivery');
    if (!Array.isArray(d.steps) || !d.steps.length) fail('delivery.steps is a non-empty array');
    const steps = d.steps.map((x, k) => canonStep(x, `delivery.steps[${k}]`));
    steps.forEach((x, k) => { if (x.index !== String(k + 1)) fail(`delivery.steps[${k}].index must be ${k + 1}`); });
    record = { delivery: {
      iri: checkIri(d.iri, 'delivery.iri'), deliveredTo: rStr(d.deliveredTo, 'delivery.deliveredTo'),
      ofConversation: checkIri(d.ofConversation, 'delivery.ofConversation'), source: rStr(d.source, 'delivery.source'),
      offeredAt: rStr(d.offeredAt, 'delivery.offeredAt'), steps,
    } };
  } else if (i.kind === 'delivery.step') {
    // #1582 — the same expected-version guard as memory.revise: a step written against a stale read is PRECONDITION_FAILED.
    const t = obj(i.target, ['iri', 'expectedVersion', 'openFor', 'inTurnFor'], 'target');
    // #2380 — REQUIRED, a seat key or null: whether the delivery is open AFTER this step (isOpenDelivery on the caller's
    // post-step record). Required, not defaulted: a step that said nothing would leave the marker as it was, and a marker
    // that outlives the step it describes is the drift this field exists to prevent.
    if (!('openFor' in t)) fail('target.openFor is required (the seat while the delivery stays open after this step, else null)');
    // #1776 — REQUIRED likewise: the seat while the delivery is in a turn after this step, else null. It must agree with the
    // step's own state (a turn state ⇔ a seat), so a verdict that contradicts the step is refused, never written.
    if (!('inTurnFor' in t)) fail('target.inTurnFor is required (the seat while the delivery is in a turn after this step, else null)');
    const target = { iri: checkIri(t.iri, 'target.iri'), expectedVersion: intLit(t.expectedVersion, 'target.expectedVersion'),
      openFor: t.openFor === null ? null : rStr(t.openFor, 'target.openFor'),
      inTurnFor: t.inTurnFor === null ? null : rStr(t.inTurnFor, 'target.inTurnFor') };
    const step = canonStep(i.step, 'step');
    if (IN_TURN.has(step.state) !== (target.inTurnFor !== null)) {
      fail(`target.inTurnFor must be ${IN_TURN.has(step.state) ? 'the delivery\'s seat' : 'null'} for a ${JSON.stringify(step.state)} step`);
    }
    if (BigInt(step.index) !== BigInt(target.expectedVersion) + 1n) fail('step.index must be target.expectedVersion + 1');
    record = { target, step };
  } else if (i.kind === 'modelcall.create') {
    const m = obj(i.call, ['iri', 'agent', 'model', 'calledAt', 'cost', 'producedPost', 'postedText', 'requestId', 'entityJson',
      // #2729 slice 2 — the numbers counted as the row is saved. OPTIONAL: a row written before they existed, or a direct
      // caller that does not count, carries none and writes none. A present zero is a real zero and IS written.
      'notesNotKept', 'failedLookups', 'failedWake', 'results'], 'call');
    const call = {
      iri: checkIri(m.iri, 'call.iri'), agent: rStr(m.agent, 'call.agent'), model: rOpt(m.model, 'call.model'),
      calledAt: rStr(m.calledAt, 'call.calledAt'), cost: rStr(m.cost, 'call.cost'),
      producedPost: rOptIri(m.producedPost, 'call.producedPost'), postedText: rOpt(m.postedText, 'call.postedText'),
      requestId: rStr(m.requestId, 'call.requestId'), entityJson: rStr(m.entityJson, 'call.entityJson'),
    };
    // #2729 slice 2 — LEFT OUT OF THE CANONICAL RECORD WHEN ABSENT, so a request from before the numbers existed, resent
    // with the same requestId, canonicalises to exactly the old record and keeps its digest. A present zero is a real
    // zero and IS kept (and, below, written as its own triple).
    if (m.notesNotKept != null) call.notesNotKept = rCount(m.notesNotKept, 'call.notesNotKept');
    if (m.failedLookups != null) call.failedLookups = rCount(m.failedLookups, 'call.failedLookups');
    if (m.failedWake != null) call.failedWake = rCount(m.failedWake, 'call.failedWake');
    // #2657 — what the call's lookups returned, kept for the guest's own page and its next wake. OPTIONAL and left out when
    // absent, like the counts above, so a row without results canonicalises to exactly the old record.
    if (m.results != null) call.results = canonLookupResults(m.results, call.iri);
    record = { call };
  } else if (i.kind === 'refusal.record') {
    record = { refusal: canonRefusal(i.refusal, opId) };
  } else if (i.kind === 'card.write') {
    record = canonCardWrite(i);
    if (i.origin != null) record = canonOriginCommit(i, record, { opId, actor, evidence, people });   // #1629 s2
  } else if (i.kind === 'origin.prepare') {
    record = canonOriginPrepare(i, { opId, actor, evidence, people });   // #1629 s2
  } else if (i.kind === 'entity.put') {
    // #1624 — ONE generic storage primitive. The `kind` field on the entity selects which
    // allowlisted projection runs; only kinds explicitly listed here can be written through
    // it. Adding a new family = one row in the canonicalizeRecord/planRecord blocks. No new
    // authority is granted: the same actor + people + digest + fresh-IRI guards apply.
    // `entityJson` is the canonical wire JSON the writer chooses to persist; the wake
    // projection stores it on the node so a reader on either store reads the same wire.
    if (i.entity && i.entity.kind === 'collection') {
      // #1624 — the MUTABLE families (review 08:37Z): one or more collection entities in ONE guarded update, through the
      // same allowlisted entity.put (no second generic write API). See canonCollectionWrite.
      if (i.history !== undefined) fail('a collection entity.put carries its history on each part, not on the intention');   // #1762 S1b
      record = { entity: canonCollectionWrite(i.entity) };
      if (people.length) record.people = people;
      return { kind: i.kind, opId, actor, evidence, record, targets: [], newAssertion: null, authority: null, grant: null, rule: null };
    }
    if (i.entity && (i.entity.kind === 'chat' || i.entity.kind === 'chatOutcome')) {
      record = { entity: canonChatEntity(i.entity) };
    } else if (i.entity && i.entity.kind === 'reaction') {
      // #449 — append-only, like wake. `post` is the post's entity IRI; the plan requires it to be a LIVE post (a
      // Comment), so a reaction on an unknown or redacted post is PRECONDITION_FAILED and writes nothing.
      const e = obj(i.entity, ['kind', 'iri', 'post', 'seat', 'emoji', 'state', 'at', 'entityJson'], 'entity');
      const state = rStr(e.state, 'entity.state');
      if (state !== 'on' && state !== 'off') fail(`entity.state must be on or off (got ${JSON.stringify(state)})`);
      record = { entity: {
        kind: 'reaction', iri: checkIri(e.iri, 'entity.iri'), post: checkIri(e.post, 'entity.post'),
        seat: rStr(e.seat, 'entity.seat'), emoji: rStr(e.emoji, 'entity.emoji'), state,
        at: rStr(e.at, 'entity.at'), entityJson: rStr(e.entityJson, 'entity.entityJson'),
      } };
    } else {
    const e = obj(i.entity, ['kind', 'iri', 'seat', 'at', 'note', 'entityJson'], 'entity');
    if (e.kind === 'wake') {
      record = { entity: {
        kind: 'wake', iri: checkIri(e.iri, 'entity.iri'),
        seat: rStr(e.seat, 'entity.seat'),
        at: rStr(e.at, 'entity.at'),
        note: rOpt(e.note, 'entity.note'),
        entityJson: rStr(e.entityJson, 'entity.entityJson'),
      } };
    } else {
      fail(`entity.kind must be one of wake, reaction, chat, chatOutcome, collection (got ${JSON.stringify(e.kind)})`);
    }
    }
  } else if (i.kind === 'decision.relate') {
    const target = checkIri(i.target, 'target');
    const supersedes = rList(i.supersedes, 'supersedes', checkIri);
    const duplicateOf = rList(i.duplicateOf, 'duplicateOf', checkIri);
    if (!supersedes.length && !duplicateOf.length) fail('a relate names at least one relation');
    if ([...supersedes, ...duplicateOf].includes(target)) fail('a decision cannot relate to itself');
    record = { target, supersedes, duplicateOf };
  } else {
    const seat = checkIri(i.seat, 'seat');
    const ends = rOptIri(i.ends, 'ends');
    const at = rOpt(i.at, 'at');
    if (ends && !at) fail('ending an open declaration needs `at`');
    if (i.kind === 'seat.clear') {
      if (!ends) fail('a clear ends an open declaration: `ends` is required');
      record = { seat, ends, at };
    } else {
      const d = obj(i.declaration, ['iri', 'mode', 'acceptsRoutineWork', 'constraints', 'note', 'declaredAt', 'expiresAt', 'role', 'endedAt'], 'declaration');
      const arw = d.acceptsRoutineWork;
      if (arw !== undefined && arw !== null && arw !== 'true' && arw !== 'false') fail('declaration.acceptsRoutineWork must be "true", "false" or absent');
      const declaration = {
        iri: checkIri(d.iri, 'declaration.iri'), mode: rStr(d.mode, 'declaration.mode'),
        acceptsRoutineWork: arw ?? null, constraints: rList(d.constraints, 'declaration.constraints', rStr),
        note: rOpt(d.note, 'declaration.note'), declaredAt: rOpt(d.declaredAt, 'declaration.declaredAt'),
        expiresAt: rOpt(d.expiresAt, 'declaration.expiresAt'), role: rOptIri(d.role, 'declaration.role'),
        endedAt: rOpt(d.endedAt, 'declaration.endedAt'),
      };
      if (declaration.iri === ends) fail('the new declaration cannot end itself');
      record = { seat, declaration, ends, at };
    }
  }
  // Person identity effects ride the record, so the digest (which binds `record`) binds
  // them: a replay under the same opId with different Person effects is an
  // intent-collision. Absent when empty, so a Person-less intention's digest is unchanged.
  if (people.length) record.people = people;
  // #1762 S1b — the activity facts ride the record, so the digest binds them; absent when the intention carries none, so a
  // history-less intention's digest is unchanged.
  const history = canonRecordHistory(i, record);
  if (history) record.history = history;
  return { kind: i.kind, opId, actor, evidence, record, targets: [], newAssertion: null, authority: null, grant: null, rule: null };
}

/** The revision node a `memory.revise` at `expectedVersion` writes (derived from digested fields only). */
export const memoryRevisionIri = (memoryIri, expectedVersion) => `${memoryIri}/revision/${expectedVersion}`;
/**
 * #1561 — the Person identity payload of a record intention: the planner's `plan.create`
 * (core/graph-people.mjs), in its whitelist shape. Fields outside PERSON_PAYLOAD_FIELDS are
 * REFUSED (not dropped: the planner already projected them, so an extra field here is a
 * caller bug). Canonical: sorted by identifier, aliases a sorted set, glyph/name null when absent.
 */
export const PERSON_PAYLOAD_FIELDS = Object.freeze(['@type', '@id', 'identifier', 'name', 'scrum:glyph', 'scrum:resolved', 'scrum:aliases']);
export const PERSON_IRI = 'https://scrumboard.local/person/';
export const ENTITY_IRI = 'https://scrumboard.local/entity/';   // #1574 C3c — a post node
export const CHAT_IRI = 'https://scrumboard.local/chat/';   // #2660 — a guest chat message (and, under outcome/, a chat outcome)
export const CUT_IRI = 'https://scrumboard.local/cut/';   // #1438 — one cut of a guest's conversation
// #1438 — why the runner skipped writing a cut's entry: a post or chat message the cut carried was already taken out
export const CUT_SKIP_SIZES = Object.freeze(['tokens', 'words', 'lines', 'cited']);
export const CUT_SKIP_FAULT_NUMBERS = Object.freeze(['line', 'lines', 'bad', 'words', 'turn', 'turns']);   // beside a fault's code (ENTRY_FAULTS)
export const CUT_SKIP_REASONS = Object.freeze(['carried-gone', 'too-long', 'check-refused', 'turns-unmatched', 'no-answer']);   // final: a cut only waiting stays pending
const CALL_IRI = 'https://scrumboard.local/model-call/';
export { MAX_CUT_LINKS };
const CHAT_OUTCOMES = Object.freeze(['silent', 'failed']);

/** #2660 — a chat message ({kind:'chat'}) or a chat outcome ({kind:'chatOutcome'}), in canonical form. */
function canonChatEntity(e) {
  if (e.kind === 'chat') {
    const x = obj(e, ['kind', 'iri', 'seat', 'author', 'at', 'text', 'answers', 'entityJson'], 'entity');
    const iri = checkIri(x.iri, 'entity.iri');
    if (!iri.startsWith(CHAT_IRI) || iri.startsWith(`${CHAT_IRI}outcome/`)) fail(`entity.iri must be a chat message (${CHAT_IRI}<id>)`);
    const answers = rList(x.answers, 'entity.answers', checkIri);
    if (answers.includes(iri)) fail('a chat message cannot answer itself');
    return { kind: 'chat', iri, seat: rStr(x.seat, 'entity.seat'), author: rStr(x.author, 'entity.author'), at: rStr(x.at, 'entity.at'),
      text: rStr(x.text, 'entity.text'), answers, entityJson: rStr(x.entityJson, 'entity.entityJson') };
  }
  const x = obj(e, ['kind', 'iri', 'seat', 'answers', 'outcome', 'reason', 'at', 'entityJson'], 'entity');
  const iri = checkIri(x.iri, 'entity.iri');
  if (!iri.startsWith(`${CHAT_IRI}outcome/`)) fail(`entity.iri must be a chat outcome (${CHAT_IRI}outcome/<id>)`);
  const outcome = rStr(x.outcome, 'entity.outcome');
  if (!CHAT_OUTCOMES.includes(outcome)) fail(`entity.outcome must be one of ${CHAT_OUTCOMES.join(', ')} (got ${JSON.stringify(outcome)})`);
  const answers = rList(x.answers, 'entity.answers', checkIri);
  if (!answers.length) fail('entity.answers must name at least one chat message: an outcome settles or counts a try on something');
  return { kind: 'chatOutcome', iri, seat: rStr(x.seat, 'entity.seat'), answers, outcome, reason: rOpt(x.reason, 'entity.reason'),
    at: rStr(x.at, 'entity.at'), entityJson: rStr(x.entityJson, 'entity.entityJson') };
}

/**
 * #2660 — the plan for one chat node. Fresh, append-only. Every message it answers must already be a message OF THE SAME CHAT
 * (its chatSeat is this seat), live or taken out: a reply cannot settle another seat's message, or one that does not exist.
 */
function planChatEntity(W, { fresh, pre, add, I, L, ref, opId }) {
  const seat = `${PERSON_IRI}${encodeURIComponent(W.seat)}`;
  fresh.push(W.iri);
  W.answers.forEach((a, k) => pre.push(`    ${I(a)} ${I(TM.chatSeat)} ${I(seat)} . ${I(a)} ${I(TM.type)} ?xca${k} . FILTER(?xca${k} IN (${I(TM.ChatMessage)}, ${I(TM.RedactedChatMessage)}))`));
  add(W.iri, TM.type, I(W.kind === 'chat' ? TM.ChatMessage : TM.ChatOutcome));
  add(W.iri, TM.chatSeat, I(seat));
  add(W.iri, TM.chatAt, L(W.at));
  for (const a of W.answers) add(W.iri, TM.chatAnswers, I(a));
  if (W.kind === 'chat') {
    add(W.iri, TM.chatAuthor, I(`${PERSON_IRI}${encodeURIComponent(W.author)}`));
    add(W.iri, TM.chatText, L(W.text));
  } else {
    add(W.iri, TM.chatOutcome, L(W.outcome));
    add(W.iri, TM.chatReason, W.reason == null ? null : L(W.reason));
  }
  add(W.iri, TM.entityJson, L(W.entityJson));
  add(W.iri, TM.recordedBy, ref(opId));
}
export const LATEST_FETCHED_IRI = 'https://scrumboard.local/latest-fetched/';   // #1902 — one node per seat
const SEAT_KEY_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;   // #1902 — core/unit3-graph.mjs SEAT_RE
function canonPeople(list, what) {
  if (!Array.isArray(list)) fail(`${what} must be an array`);
  const out = list.map((x, k) => {
    const w = `${what}[${k}]`;
    obj(x, PERSON_PAYLOAD_FIELDS, w);
    if (x['@type'] !== 'Person') fail(`${w}.@type must be "Person"`);
    const identifier = rStr(x.identifier, `${w}.identifier`);
    if (!identifier) fail(`${w}.identifier is empty`);
    const iri = checkIri(x['@id'], `${w}.@id`);
    if (iri !== `${PERSON_IRI}${identifier}`) fail(`${w}: @id ${iri} is not ${PERSON_IRI}${identifier}`);
    const glyph = x['scrum:glyph'];
    const resolved = x['scrum:resolved'];
    if (resolved !== undefined && resolved !== null && typeof resolved !== 'boolean') fail(`${w}.scrum:resolved must be a boolean`);
    return {
      iri, identifier, name: rOpt(x.name, `${w}.name`), glyph: rOpt(glyph, `${w}.scrum:glyph`),
      resolved: typeof resolved === 'boolean' ? resolved : null,
      aliases: rList(x['scrum:aliases'], `${w}.scrum:aliases`, rStr),
    };
  }).sort((a, b) => (a.identifier < b.identifier ? -1 : a.identifier > b.identifier ? 1 : 0));
  if (new Set(out.map((p) => p.identifier)).size !== out.length) fail(`${what}: duplicate Person identifier`);
  return out;
}

// #2657 — one call's lookup results. Each is the text the model was handed for one hop, its size, and the posts it held
// (so taking a post out reaches every kept copy of it). The IRI sits under the call's own, so a result names its call twice.
export const LOOKUP_REMOVAL_REASONS = Object.freeze(['expired']);
export const MAX_LOOKUP_RESULTS = 64;
function canonLookupResults(list, callIri) {
  if (!Array.isArray(list)) fail('call.results must be a list');
  if (list.length > MAX_LOOKUP_RESULTS) fail(`call.results holds at most ${MAX_LOOKUP_RESULTS}`);
  const seen = new Set();
  return list.map((x, k) => {
    const r = obj(x, ['iri', 'index', 'hopId', 'bytes', 'posts', 'chats', 'text'], `call.results[${k}]`);
    const iri = checkIri(r.iri, `call.results[${k}].iri`);
    if (!iri.startsWith(`${callIri}/result/`)) fail(`call.results[${k}].iri must sit under the call (${callIri}/result/…)`);
    if (seen.has(iri)) fail(`call.results[${k}].iri is repeated`);
    seen.add(iri);
    if (!Array.isArray(r.posts)) fail(`call.results[${k}].posts must be a list`);
    const posts = [...new Set(r.posts.map((p, j) => checkIri(p, `call.results[${k}].posts[${j}]`)))].sort();
    // the private chat messages it held (#2657 review): optional, and absent when empty, so a result holding none
    // canonicalises exactly as before
    if (r.chats !== undefined && !Array.isArray(r.chats)) fail(`call.results[${k}].chats must be a list`);
    const chats = [...new Set((r.chats ?? []).map((c, j) => {
      const ci = checkIri(c, `call.results[${k}].chats[${j}]`);
      if (!ci.startsWith(CHAT_IRI) || ci.startsWith(`${CHAT_IRI}outcome/`)) fail(`call.results[${k}].chats[${j}] must be a chat message (${CHAT_IRI}<id>)`);
      return ci;
    }))].sort();
    return { iri, index: rCount(r.index, `call.results[${k}].index`), hopId: rOpt(r.hopId, `call.results[${k}].hopId`),
      bytes: rCount(r.bytes, `call.results[${k}].bytes`), posts, ...(chats.length ? { chats } : {}), text: rStr(r.text, `call.results[${k}].text`) };
  });
}

function recordDigest(c) {
  const lines = [`digestV ${DIGEST_V}`, `canonV ${CANON_V}`, `recordV ${RECORD_V}`, `kind ${c.kind}`,
    `opId ${ref(c.opId)}`, `actor ${ref(c.actor)}`, `record ${JSON.stringify(c.record)}`,
    ...c.evidence.map((e) => `evidence ${ref(e)}`)];
  return createHash('sha256').update(lines.join('\n') + '\n').digest('hex');
}

// ── Person DOMAIN effects (#1561) ──
// There is no hook: Person identity effects are the intention's own `people` payload (the
// planner's `plan.create`), canonicalized into `record.people` and therefore bound by the
// digest. Each is created only where NO typed node holds that IRI yet (a precondition, so
// an existing canonical identity is never overwritten), and its triples are ordinary
// ok-guarded DOMAIN inserts: a PRECONDITION_FAILED or replayed intention writes none of them.
// Nothing here ever DELETES a Person triple.

/** The domain plan of one record intention: what must hold, what is removed, what is added. */
function planRecord(c) {
  const R = c.record;
  const I = (iri) => ref(iri);
  const L = (s) => recLit(s);
  const pre = [];
  const fresh = [];
  const freshSubject = [];   // #1626
  const ins = [];          // [subject IRI, predicate IRI, object TEXT]
  const delAll = [];       // [{s, p, keep?:[subject, predicate]}]: every current value is removed (and, with keep, recorded there)
  const delAny = [];       // #1574 R4a [{s, keep:[predicate…]}]: every triple of s is removed except those predicates
  const delOwned = [];     // #1574 R4a [{owner, prefix}]: every triple of every node that is attachmentOf owner AND under prefix is removed
  const delLinked = [];    // #1582 [{link, owner, type, pred}]: every `pred` value on every node of `type` that `link`s to owner is removed
  const delEdges = [];     // #1689 [{arms}]: ONE triple (?EDGE ?EP ?EO) per match — a node whose ownership is not proven loses only its edge
  const delMatched = [];   // #1689 [{patterns}]: every triple of every node ?NODE one of the patterns proves, and its recordedBy in the bk graph
  const condIns = [];      // #1582 [{s, p, o, unless:[node, type]}]: inserted only where `node` is NOT of `type` when the update runs
  const insAt = [];        // #1762 S2 [[s, p]]: s p ?n_at, the receipt's own NOW(), ok-guarded through its subject
  const retype = [];       // #2396 [{arms:[{link, owner, from, to}]}]: every node that `link`s to owner with type `from` is retyped `to`, ONE UNION so rows are the sum
  let verGuard = null;
  let target;
  let dispatchHold = null;   // #1749 A8: the obligationId a dispatch intention settles or publishes
  const add = (s, p, o) => { if (o != null) ins.push([s, p, o]); };
  const versionNodes = (M, versions) => {
    for (const v of versions) {
      fresh.push(v.iri);
      add(v.iri, TM.type, I(TM.MemoryVersion)); add(v.iri, TM.ofMemory, I(M));
      add(v.iri, TM.version, v.version == null ? null : L(v.version)); add(v.iri, TM.body, v.body == null ? null : L(v.body));
      add(v.iri, TM.author, v.author && I(v.author)); add(v.iri, TM.dateCreated, v.dateCreated == null ? null : L(v.dateCreated));
      add(v.iri, TM.recordedBy, ref(c.opId));
    }
  };
  const mutable = (M, s) => {
    add(M, TM.name, s.name == null ? null : L(s.name));
    for (const t of s.tags) add(M, TM.tag, L(t));
    add(M, TM.priority, s.priority == null ? null : L(s.priority));
    add(M, TM.currentVersion, s.currentVersion && I(s.currentVersion));
    for (const r of s.relatedTo) add(M, TM.relatedTo, I(r));
  };
  if (c.kind === 'memory.create') {
    const M = R.memory.iri; target = null;   // a create names no receipt target: the receipt would make the new IRI non-fresh
    fresh.push(M);
    add(M, TM.type, I(TM.Memory));
    add(M, TM.identifier, R.memory.identifier == null ? null : L(R.memory.identifier));
    add(M, TM.owner, R.memory.owner && I(R.memory.owner));
    mutable(M, R.memory);
    add(M, TM.ver, '1');
    versionNodes(M, R.versions);
  } else if (c.kind === 'memory.revise') {
    const M = R.target.iri; target = M;
    pre.push(`    ${I(M)} ${I(TM.type)} ${I(TM.Memory)} .`, `    GRAPH ${BK} { ${I(M)} ${I(TM.ver)} ?xv . }`, `    FILTER(?xv = ${R.target.expectedVersion})`);   // #1638 — the version stamp is bookkeeping
    verGuard = M;
    // the identity this revise replaces, kept on a revision node (see the header: RECORD_V 2)
    const REV = memoryRevisionIri(M, R.target.expectedVersion);
    fresh.push(REV);
    add(REV, TM.type, I(TM.MemoryRevision)); add(REV, TM.ofMemory, I(M));
    add(REV, TM.revision, L(R.target.expectedVersion)); add(REV, TM.recordedBy, ref(c.opId));
    for (const [p, prior] of [[TM.name, TM.priorName], [TM.tag, TM.priorTag], [TM.priority, TM.priorPriority],
      [TM.currentVersion, TM.priorCurrentVersion], [TM.relatedTo, TM.priorRelatedTo]]) delAll.push({ s: M, p, keep: [REV, prior] });
    mutable(M, R.set);
    versionNodes(M, R.versions);
  } else if (c.kind === 'decision.create') {
    const D = R.decision; target = null;
    fresh.push(D.iri);
    for (const t of [...D.supersedes, ...D.duplicateOf]) pre.push(`    ${I(t)} ${I(TM.type)} ${I(TM.Decision)} .`);
    add(D.iri, TM.type, I(TM.Decision));
    add(D.iri, TM.identifier, D.identifier == null ? null : L(D.identifier));
    add(D.iri, TM.statement, D.statement == null ? null : L(D.statement));
    add(D.iri, TM.decidedBy, D.decidedBy && I(D.decidedBy));
    for (const t of D.constrains) add(D.iri, TM.constrains, L(t));
    add(D.iri, TM.reopensIf, D.reopensIf == null ? null : L(D.reopensIf));
    add(D.iri, TM.dateCreated, D.dateCreated == null ? null : L(D.dateCreated));
    for (const t of D.supersedes) add(D.iri, TM.supersedes, I(t));
    for (const t of D.duplicateOf) add(D.iri, TM.duplicateOf, I(t));
    add(D.iri, TM.recordedBy, ref(c.opId));
  } else if (c.kind === 'decision.relate') {
    target = R.target;
    for (const t of [R.target, ...R.supersedes, ...R.duplicateOf]) pre.push(`    ${I(t)} ${I(TM.type)} ${I(TM.Decision)} .`);
    for (const t of R.supersedes) add(R.target, TM.supersedes, I(t));
    for (const t of R.duplicateOf) add(R.target, TM.duplicateOf, I(t));
  } else if (c.kind === 'extraction.publish' || c.kind === 'extraction.part') {
    const X = R; target = null;
    const S = X.source.iri;
    // #2396 — a part's claims and rejections are PENDING; the finalising publish retypes them (below)
    const isPart = c.kind === 'extraction.part';
    const AT = isPart ? X.at : X.report.at;
    add(S, TM.type, I(TM.SourceVersion)); add(S, TM.contentHash, L(X.source.contentHash)); add(S, TM.contentUrl, L(X.source.contentUrl));
    add(S, TM.encodingFormat, X.source.encodingFormat == null ? null : L(X.source.encodingFormat));
    add(S, TM.retrievedAt, X.source.retrievedAt == null ? null : L(X.source.retrievedAt));
    add(S, TM.wasDerivedFrom, X.source.wasDerivedFrom && I(X.source.wasDerivedFrom));
    add(S, TM.url, X.source.url == null ? null : L(X.source.url));
    // #2181: the URL actually read, when it is not the one shared (an arXiv /abs/ link is read from /html/ or /pdf/)
    add(S, TM.retrievedFrom, X.source.retrievedFrom == null ? null : L(X.source.retrievedFrom));
    add(S, TM.name, X.source.name == null ? null : L(X.source.name)); add(S, TM.abstract, X.source.abstract == null ? null : L(X.source.abstract));
    add(S, TM.recordedBy, ref(c.opId));
    for (const a of X.assertions) {
      fresh.push(a.iri);
      const t = a.triple;
      add(a.iri, TM.type, I(isPart ? TM.PendingAssertion : TM.Assertion));
      // the quoted triple as a TERM: `<<( s p o )>>` rides the ok-guarded BIND like any other object text (probed on
      // pyoxigraph 0.5.11: accepted inside IF(BOUND(?ok), …, ?u); the bare triple is never asserted)
      add(a.iri, TM.reifies, `<<( ${I(t.subject)} ${I(t.predicate)} ${t.object != null ? I(t.object) : L(t.literal)} )>>`);
      add(a.iri, TM.assertionType, L(a.type)); add(a.iri, TM.status, L('machine-extracted')); add(a.iri, TM.assertedBy, I(c.actor));
      add(a.iri, TM.expressedIn, I(a.passage)); add(a.iri, TM.anchorText, L(a.span)); add(a.iri, TM.ofRun, I(X.run));
      add(a.iri, TM.gist, a.gist == null ? null : L(a.gist)); add(a.iri, TM.proposedPredicate, a.proposedPredicate == null ? null : L(a.proposedPredicate));
      add(a.iri, TM.dateCreated, L(AT)); add(a.iri, TM.recordedBy, ref(c.opId));
    }
    for (const r of X.rejected) {
      fresh.push(r.iri);
      add(r.iri, TM.type, I(isPart ? TM.PendingRejectedProposal : TM.RejectedProposal)); add(r.iri, TM.rejectedOf, I(X.run)); add(r.iri, TM.reason, L(r.reason));
      add(r.iri, TM.expressedIn, r.passage && I(r.passage)); add(r.iri, TM.anchorText, r.span == null ? null : L(r.span));
      add(r.iri, TM.assertionType, r.type == null ? null : L(r.type)); add(r.iri, TM.note, r.detail == null ? null : L(r.detail));
      add(r.iri, TM.recordedBy, ref(c.opId));
    }
    // a part writes no report: the report is written last, by the finalising publish
    const P = isPart ? null : X.report;
    if (!isPart && X.promote) {
      // #2396 — applies only if the run's pending claims (and rejections) are EXACTLY the expected ids: every expected id is
      // pending on this run, and the run holds no other pending one. So a report never certifies a run with a part missing,
      // substituted or extra. The ids ride in a flat VALUES (no nesting, so no stack depth); then ONE UNION retypes them
      const exact = (link, type, list, k) => {
        const all = `    { SELECT (COUNT(DISTINCT ?pg${k}) AS ?pgn${k}) WHERE { ?pg${k} ${I(link)} ${I(X.run)} ; ${I(TM.type)} ${I(type)} } }`;
        const mine = list.length === 0 ? `    BIND(0 AS ?pge${k})`
          : `    { SELECT (COUNT(DISTINCT ?pe${k}) AS ?pge${k}) WHERE { VALUES ?pe${k} { ${list.map(I).join(' ')} } ?pe${k} ${I(link)} ${I(X.run)} ; ${I(TM.type)} ${I(type)} } }`;
        return [all, mine, `    FILTER(?pgn${k} = ${list.length} && ?pge${k} = ${list.length})`];
      };
      pre.push(...exact(TM.ofRun, TM.PendingAssertion, X.promote.assertions, 0), ...exact(TM.rejectedOf, TM.PendingRejectedProposal, X.promote.rejected, 1));
      retype.push({ arms: [{ link: TM.ofRun, owner: X.run, from: TM.PendingAssertion, to: TM.Assertion },
        { link: TM.rejectedOf, owner: X.run, from: TM.PendingRejectedProposal, to: TM.RejectedProposal }] });
    }
    if (P) {
      fresh.push(P.iri);
      add(P.iri, TM.type, I(TM.ExtractionReport)); add(P.iri, TM.ofRun, I(X.run)); add(P.iri, TM.outcome, L(P.outcome));
      add(P.iri, TM.proposals, L(P.proposals)); add(P.iri, TM.spanInventions, L(P.spanInventions)); add(P.iri, TM.providerFailures, L(P.providerFailures));
      add(P.iri, TM.publishedCount, L(P.published)); add(P.iri, TM.at, L(P.at)); add(P.iri, TM.recordedBy, ref(c.opId));
      for (const m of P.models ?? []) add(P.iri, TM.usesModel, I(m));   // #2742: the registered model that read it, when the backup did
    }
  } else if (c.kind === 'consolidation.publish') {
    // #2278 — every assertion and the report are fresh; the quoted triple rides rdf:reifies exactly as extraction's does
    target = null;
    const quote = (t) => `<<( ${I(t.subject)} ${I(t.predicate)} ${t.object != null ? I(t.object) : L(t.literal)} )>>`;
    for (const a of R.assertions) {
      fresh.push(a.iri);
      add(a.iri, TM.type, I(TM.Assertion)); add(a.iri, TM.reifies, quote(a.triple));
      add(a.iri, TM.assertionType, L(a.type)); add(a.iri, TM.status, L(liveStatusOf(a.triple))); add(a.iri, TM.assertedBy, I(c.actor));
      // #2600 — a question lands only while its parent is a live statement read in the same source, checked in THIS update:
      // a parent withdrawn between the writer's read and this write refuses the whole write, so no question is orphaned
      if (a.type === 'question') {
        const k = pre.length;
        pre.push(`    FILTER EXISTS { ${I(a.triple.subject)} ${I(TM.type)} ${I(TM.Assertion)} ; ${I(TM.assertionType)} "statement" ; `
          + `${I(TM.reifies)} ?qpt${k} ; ${I(TM.expressedIn)} ?qpb${k} FILTER(STRSTARTS(STR(?qpb${k}), ${JSON.stringify(`${a.source}/block/`)})) }`);
      }
      add(a.iri, TM.expressedIn, a.passage && I(a.passage)); add(a.iri, TM.lastPassage, a.lastPassage && I(a.lastPassage));
      add(a.iri, TM.anchorText, a.span == null ? null : L(a.span));
      // #2589 — an everydayName carries only its source, on prov:wasDerivedFrom, never expressedIn or anchorText
      add(a.iri, TM.wasDerivedFrom, a.source == null ? null : I(a.source));
      add(a.iri, TM.ofRun, I(R.run)); add(a.iri, TM.dateCreated, L(R.report.at)); add(a.iri, TM.recordedBy, ref(c.opId));
    }
    fresh.push(R.report.iri);
    add(R.report.iri, TM.type, I(TM.ConsolidationReport)); add(R.report.iri, TM.ofRun, I(R.run));
    add(R.report.iri, TM.publishedCount, L(R.report.published)); add(R.report.iri, TM.at, L(R.report.at)); add(R.report.iri, TM.recordedBy, ref(c.opId));
    if (R.report.questionTotal != null) {
      add(R.report.iri, TM.questionTotal, L(R.report.questionTotal)); add(R.report.iri, TM.questionSource, I(R.report.questionSource));
    }
  } else if (c.kind === 'consolidation.withdraw') {
    // #2278 — each named assertion must be an Assertion OF THIS RUN that currently quotes exactly this triple on the side
    // the direction moves it FROM; one that does not fails the whole write, so nothing moves halfway
    target = null;
    const quote = (t) => `<<( ${I(t.subject)} ${I(t.predicate)} ${t.object != null ? I(t.object) : L(t.literal)} )>>`;
    const [from, to] = R.direction === 'withdraw' ? [TM.reifies, TM.withdrawnReifies] : [TM.withdrawnReifies, TM.reifies];
    // #2409 — and the run must BE a consolidation run (it has a ConsolidationReport): an extraction run's claims are Assertions
    // of their run too, and a restore would relabel them machine-consolidated. EXISTS, so a match never multiplies the row.
    pre.push(`    FILTER EXISTS { ?cr2409 ${I(TM.type)} ${I(TM.ConsolidationReport)} ; ${I(TM.ofRun)} ${I(R.run)} . }`);
    for (const a of R.assertions) {
      pre.push(`    ${I(a.iri)} ${I(TM.type)} ${I(TM.Assertion)} .`, `    ${I(a.iri)} ${I(TM.ofRun)} ${I(R.run)} .`, `    ${I(a.iri)} ${I(from)} ${quote(a.triple)} .`);
      delAll.push({ s: a.iri, p: from }, { s: a.iri, p: TM.status });
      add(a.iri, to, quote(a.triple)); add(a.iri, TM.status, L(R.direction === 'withdraw' ? 'withdrawn' : liveStatusOf(a.triple)));
    }
    delAll.push({ s: R.run, p: TM.withdrawnAt }, { s: R.run, p: TM.withdrawnBy });
    if (R.direction === 'withdraw') { add(R.run, TM.withdrawnAt, L(R.at)); add(R.run, TM.withdrawnBy, I(c.actor)); }
  } else if (c.kind === 'link.propose') {
    // #1851 — every link is fresh (its IRI is derived from span + card, so a re-proposal is refused here), its claim must be a
    // published scrum:Assertion and its card a scrum:Card; one failing link refuses the whole run, so a run is all or nothing.
    target = null;
    for (const l of R.links) {
      fresh.push(l.iri);
      pre.push(`    ${I(l.assertion)} ${I(TM.type)} ${I(TM.Assertion)} .`, `    ${I(l.card)} ${I(TM.type)} ${I(TM.Card)} .`);
      add(l.iri, TM.type, I(TM.BearsOn)); add(l.iri, TM.fromAssertion, I(l.assertion)); add(l.iri, TM.bearsOnCard, I(l.card));
      add(l.iri, TM.score, L(l.score)); add(l.iri, TM.minScore, L(l.minScore)); add(l.iri, TM.searchQuery, L(l.query));
      add(l.iri, TM.spanKey, L(l.spanKey)); add(l.iri, TM.model, L(l.model)); add(l.iri, TM.status, L('proposed'));
      add(l.iri, TM.dateCreated, L(R.at)); add(l.iri, TM.wasAssociatedWith, I(c.actor)); add(l.iri, TM.recordedBy, ref(c.opId));
    }
  } else if (c.kind === 'link.attach') {
    // #1905 — one fresh BearsOn node (so a pair the machine already linked, or someone already attached, is refused), from a
    // published claim to a real card. Status "proposed", as a machine link is born: the attach is the attacher's judgement that
    // the claim bears on the card, not a use of it, so no LinkDecision is written and nothing is counted as used.
    target = null;
    const l = R.link;
    fresh.push(l.iri);
    pre.push(`    ${I(l.assertion)} ${I(TM.type)} ${I(TM.Assertion)} .`, `    ${I(l.card)} ${I(TM.type)} ${I(TM.Card)} .`);
    add(l.iri, TM.type, I(TM.BearsOn)); add(l.iri, TM.fromAssertion, I(l.assertion)); add(l.iri, TM.bearsOnCard, I(l.card));
    add(l.iri, TM.spanKey, L(l.spanKey)); add(l.iri, TM.status, L('proposed')); add(l.iri, TM.dateCreated, L(R.at));
    add(l.iri, TM.attachedBy, I(c.actor)); add(l.iri, TM.attachReason, L(l.reason));
    add(l.iri, TM.wasAssociatedWith, I(c.actor)); add(l.iri, TM.recordedBy, ref(c.opId));
  } else if (c.kind === 'link.decide') {
    // #1851 — the link must be a BearsOn and a named card a Card; the decision is APPENDED
    target = null;
    pre.push(`    ${I(R.link)} ${I(TM.type)} ${I(TM.BearsOn)} .`);
    if (R.workingOn) pre.push(`    ${I(R.workingOn)} ${I(TM.type)} ${I(TM.Card)} .`);
    fresh.push(R.decision);
    // #1852 — the status is REPLACED (one value) by a confirm, and by a dismiss only when it retires the link. A plain
    // dismiss plans no status triple at all, so it cannot move the status whatever the caller sends. A retiring one binds
    // ?ok only if the decision it names is a dismissal OF THIS LINK by ANOTHER actor that she has not replaced since:
    // one seat can never retire a link alone, nor on the strength of a verdict its seat took back.
    // Two first dismissals that each read before the other landed both arrive plain, and the status stays; that is
    // accepted, because the next dismiss sees both and retires it.
    // Deliberately NOT here: "a human's single dismiss retires it". Nothing can tell a human seat from an agent seat
    // without naming seats, and no human can reach this write today (#1852).
    if (R.retiresWith) {
      const O = I(R.retiresWith);
      pre.push(`    ${O} ${I(TM.type)} ${I(TM.LinkDecision)} .`, `    ${O} ${I(TM.ofLink)} ${I(R.link)} .`, `    ${O} ${I(TM.linkVerdict)} ${L('dismissed')} .`,
        `    ${O} ${I(TM.decidedBy)} ?rw_by .`, `    ${O} ${I(TM.dateCreated)} ?rw_at .`, `    FILTER(?rw_by != ${I(c.actor)})`,
        `    FILTER NOT EXISTS { ?rw_n ${I(TM.ofLink)} ${I(R.link)} . ?rw_n ${I(TM.decidedBy)} ?rw_by . ?rw_n ${I(TM.dateCreated)} ?rw_nat FILTER(?rw_nat > ?rw_at) }`);
    }
    if (R.verdict === 'confirmed' || R.retiresWith) {
      delAll.push({ s: R.link, p: TM.status });
      add(R.link, TM.status, L(R.verdict));
    }
    add(R.decision, TM.type, I(TM.LinkDecision)); add(R.decision, TM.ofLink, I(R.link)); add(R.decision, TM.linkVerdict, L(R.verdict));
    add(R.decision, TM.decidedBy, I(c.actor)); add(R.decision, TM.workingOn, R.workingOn && I(R.workingOn));
    add(R.decision, TM.dateCreated, L(R.at)); add(R.decision, TM.recordedBy, ref(c.opId));
  } else if (c.kind === 'link.show') {
    // #1852 — every showing is fresh, and its link must be a BearsOn that bears on the card it was shown on; one failing
    // showing refuses the whole update. Nothing on the link itself is touched: being shown is not a verdict.
    target = null;
    for (const x of R.showings) {
      fresh.push(x.iri);
      pre.push(`    ${I(x.link)} ${I(TM.type)} ${I(TM.BearsOn)} .`, `    ${I(x.link)} ${I(TM.bearsOnCard)} ${I(R.card)} .`);
      add(x.iri, TM.type, I(TM.LinkShowing)); add(x.iri, TM.ofLink, I(x.link)); add(x.iri, TM.shownTo, I(c.actor));
      add(x.iri, TM.shownOn, I(R.card)); add(x.iri, TM.shownVia, L(R.how));
      add(x.iri, TM.dateCreated, L(R.at)); add(x.iri, TM.recordedBy, ref(c.opId));
    }
  } else if (c.kind === 'recall.offer') {
    // #1689 — every offer is fresh; the post must be a live schema:Comment (a redacted post is offered nothing), each claim a
    // scrum:Assertion and each source a scrum:SourceVersion. One failing offer refuses the whole update. The post is not touched.
    target = null;
    pre.push(`    ${I(R.post)} ${I(TM.type)} ${I(TM.Comment)} .`);
    for (const o of R.offers) {
      fresh.push(o.iri);
      pre.push(`    ${I(o.assertion)} ${I(TM.type)} ${I(TM.Assertion)} .`, `    ${I(o.source)} ${I(TM.type)} ${I(TM.SourceVersion)} .`);
      // the claim CAME FROM this source, by both ties the graph holds for every published claim (measured 251 of 251 on
      // 2026-11-14): its run used the source (how recall and the reading page name a claim's source), and its passage is one
      // of the source's blocks (written in the same extraction.publish as the claim). Either one missing refuses the offer.
      pre.push(`    FILTER EXISTS { ${I(o.assertion)} ${I(TM.ofRun)} ?xor . ?xor ${I(TM.used)} ${I(o.source)} }`,
        `    FILTER EXISTS { ${I(o.assertion)} ${I(TM.expressedIn)} ?xop FILTER(STRSTARTS(STR(?xop), ${JSON.stringify(`${o.source}/block/`)})) }`);
      add(o.iri, TM.type, I(TM.RecallOffer)); add(o.iri, TM.offerOn, I(R.post)); add(o.iri, TM.offeredSource, I(o.source));
      add(o.iri, TM.fromAssertion, I(o.assertion)); add(o.iri, TM.score, L(o.score)); add(o.iri, TM.minScore, L(o.bar));
      add(o.iri, TM.dateCreated, L(R.at)); add(o.iri, TM.wasAssociatedWith, I(c.actor)); add(o.iri, TM.recordedBy, ref(c.opId));
    }
  } else if (c.kind === 'recall.open') {
    target = null;
    pre.push(`    ${I(R.offer)} ${I(TM.type)} ${I(TM.RecallOffer)} .`);
    fresh.push(R.opening);
    add(R.opening, TM.type, I(TM.RecallOpening)); add(R.opening, TM.ofOffer, I(R.offer)); add(R.opening, TM.openedBy, I(c.actor));
    add(R.opening, TM.openedVia, L(R.via)); add(R.opening, TM.dateCreated, L(R.at)); add(R.opening, TM.recordedBy, ref(c.opId));
  } else if (c.kind === 'recall.read') {
    // a read is counted only for a post that carries at least one offer: "noticed" is measured against "carried"
    target = null;
    pre.push(`    ${I(R.post)} ${I(TM.type)} ${I(TM.Comment)} .`,
      `    FILTER EXISTS { ?rr_o ${I(TM.type)} ${I(TM.RecallOffer)} . ?rr_o ${I(TM.offerOn)} ${I(R.post)} }`);
    fresh.push(R.read);
    add(R.read, TM.type, I(TM.RecallRead)); add(R.read, TM.readOf, I(R.post)); add(R.read, TM.readBy, I(c.actor));
    add(R.read, TM.dateCreated, L(R.at)); add(R.read, TM.recordedBy, ref(c.opId));
  } else if (c.kind === 'delivery.retrieved') {
    // #1902 — two triples ON the delivery node, guarded: it is a delivery, it is THIS seat's, and it carries no mark yet. No
    // version bump and no step node: the stages the runner drives (offered … published) read exactly as before.
    const D = R.target; target = null;
    pre.push(`    ${I(D)} ${I(TM.type)} ${I(TM.Delivery)} ; ${I(TM.deliveredTo)} ${L(R.seat)} .`, `    FILTER NOT EXISTS { ${I(D)} ${I(TM.retrievedAt)} ?xra }`);
    add(D, TM.retrievedAt, L(R.at)); add(D, TM.retrievedBy, I(c.actor));
  } else if (c.kind === 'delivery.markOpen') {
    // #2380 — ONE triple, ADDED only. Guarded: a delivery of this seat, still at the version the backfill read, whose step at
    // that index is offered, queued or failed (the pre-marker selector's rule, a safe superset of isOpenDelivery), and with no
    // marker yet. No version bump and no step: the delivery's history reads exactly as before.
    const D = R.target; target = null;
    pre.push(`    ${I(D)} ${I(TM.type)} ${I(TM.Delivery)} ; ${I(TM.deliveredTo)} ${L(R.seat)} .`,
      `    GRAPH ${BK} { ${I(D)} ${I(TM.ver)} ?xmv . }`, `    FILTER(?xmv = ${R.version})`,
      `    ?xms ${I(TM.stepOf)} ${I(D)} ; ${I(TM.stepIndex)} ?xmi ; ${I(TM.state)} ?xmst . FILTER(?xmi = ${R.version} && ?xmst IN ("offered", "queued", "failed"))`,
      `    FILTER NOT EXISTS { ${I(D)} ${I(TM.openFor)} ?xmo }`);
    add(D, TM.openFor, L(R.seat));
  } else if (c.kind === 'delivery.markInTurn') {
    // #1776 — the same shape for the in-turn marker: guarded on the version the backfill read, a latest step in a turn at
    // that index, and no marker yet. ADDS only; no version bump and no step.
    const D = R.target; target = null;
    pre.push(`    ${I(D)} ${I(TM.type)} ${I(TM.Delivery)} ; ${I(TM.deliveredTo)} ${L(R.seat)} .`,
      `    GRAPH ${BK} { ${I(D)} ${I(TM.ver)} ?xtv . }`, `    FILTER(?xtv = ${R.version})`,
      `    ?xts ${I(TM.stepOf)} ${I(D)} ; ${I(TM.stepIndex)} ?xti ; ${I(TM.state)} ?xtst . FILTER(?xti = ${R.version} && ?xtst IN (${IN_TURN_STATES.map((x) => JSON.stringify(x)).join(', ')}))`,
      `    FILTER NOT EXISTS { ${I(D)} ${I(TM.inTurnFor)} ?xto }`);
    add(D, TM.inTurnFor, L(R.seat));
  } else if (c.kind === 'seat.latestFetched') {
    // #1902 — one node per seat, its values REPLACED, and only upward: an equal or lower sequence is PRECONDITION_FAILED.
    const N = R.node; target = null;
    pre.push(`    FILTER NOT EXISTS { ${I(N)} ${I(TM.latestFetchedSeq)} ?xlf FILTER(?xlf >= ${R.seq}) }`);
    for (const p of [TM.latestFetchedPost, TM.latestFetchedSeq, TM.latestFetchedPostAt, TM.latestFetchedAt]) delAll.push({ s: N, p });
    add(N, TM.latestFetchedBy, I(c.actor)); add(N, TM.latestFetchedPost, I(R.post)); add(N, TM.latestFetchedSeq, R.seq);
    add(N, TM.latestFetchedPostAt, R.postAt == null ? null : L(R.postAt)); add(N, TM.latestFetchedAt, L(R.at));
  } else if (c.kind === 'delivery.received') {
    // #1902 — two triples ON the delivery node, guarded: it is a delivery, it is THIS seat's, and it holds no receipt yet. No
    // version bump and no step node: the steps the runner drives (offered … published) and their expected version read as before.
    const D = R.target; target = null;
    pre.push(`    ${I(D)} ${I(TM.type)} ${I(TM.Delivery)} ; ${I(TM.deliveredTo)} ${L(R.seat)} .`, `    FILTER NOT EXISTS { ${I(D)} ${I(TM.receivedAt)} ?xrc }`);
    add(D, TM.receivedAt, L(R.at)); add(D, TM.receivedBy, I(c.actor));
  } else if (c.kind === 'post.create') {
    const P = R.post; target = null;   // a create: the post IRI must be fresh
    dispatchHold = `${P.mutationId}:${P.slot}`;   // #1749 A8: the announcement is a dispatch of this obligation
    fresh.push(P.iri);
    add(P.iri, TM.type, I(TM.Comment));
    add(P.iri, TM.text, L(P.body));
    add(P.iri, TM.author, I(P.author));
    add(P.iri, TM.dateCreated, L(P.publicationAt));
    add(P.iri, TM.postSeq, String(P.postSeq));   // a bare integer token: an xsd:integer literal (logical order, not discovery)
    add(P.iri, TM.originOccurredAt, L(P.occurredAt));
    add(P.iri, TM.originMutation, L(P.mutationId));
    add(P.iri, TM.originSlot, L(P.slot));
    add(P.iri, TM.originActor, I(P.originActor));
    for (const m of P.mentions) add(P.iri, TM.mentionsName, L(m));
    add(P.iri, TM.recordedBy, ref(c.opId));
    pre.push(...reservedPostGuard(P));   // #1629 s3 G-R — a reservation behind this postId binds the post, in this update
  } else if (c.kind === 'post.import' || c.kind === 'post.write') {
    const P = R.post; target = null;   // a create: the post IRI must be fresh
    // #1626 — an IMPORT copies a post that already existed in the document, so other graph nodes may reference it already
    // (a delivery's ofConversation, a model call's producedPost): it needs only to hold no triples itself. A WRITE (a
    // brand-new post) keeps the full guard: nothing may point at an id that has never existed.
    if (c.kind === 'post.import') freshSubject.push(P.iri); else fresh.push(P.iri);
    add(P.iri, TM.type, I(TM.Comment));
    add(P.iri, TM.text, L(P.body));
    add(P.iri, TM.author, I(P.author));
    add(P.iri, TM.dateCreated, L(P.createdAt));
    add(P.iri, TM.about, P.about && I(P.about));
    for (const m of P.mentions) add(P.iri, TM.mentionsName, L(m));
    add(P.iri, TM.postSeq, String(P.postSeq));   // the STORED number, an xsd:integer: never renumbered
    // #1574 U1–U4 — the talk tag (a grouping, not access control), the DECLARED onBehalfOf (a literal, never proof), provenance strings
    add(P.iri, TM.conversation, P.conversation && I(P.conversation));
    add(P.iri, TM.onBehalfOf, P.onBehalfOf == null ? null : L(P.onBehalfOf));
    add(P.iri, TM.recovered, P.recovered == null ? null : L(P.recovered));
    add(P.iri, TM.opId, P.opId == null ? null : L(P.opId));
    for (const k of ['originalAuthorToken', 'authorCorrectedAt', 'authorCorrectedBy']) add(P.iri, TM[k], P[k] == null ? null : L(P[k]));
    if (P.origin) {
      add(P.iri, TM.originMutation, L(P.origin.mutationId)); add(P.iri, TM.originSlot, L(P.origin.slot));
      add(P.iri, TM.originOccurredAt, P.origin.occurredAt == null ? null : L(P.origin.occurredAt));
    }
    for (const A of P.attachments) {   // one fresh node per attachment, by array index; the bytes stay on disk
      fresh.push(A.iri);
      add(A.iri, TM.attachmentOf, I(P.iri)); add(A.iri, TM.attachmentIndex, String(A.index));
      add(A.iri, TM.identifier, L(A.id)); add(A.iri, TM.name, L(A.name)); add(A.iri, TM.encodingFormat, L(A.mime)); add(A.iri, TM.contentSize, String(A.size));
      add(A.iri, TM.recordedBy, ref(c.opId));
    }
    add(P.iri, TM.recordedBy, ref(c.opId));
  } else if (c.kind === 'delivery.import') {
    // #1582 migration — the delivery node at version n and its n steps, all fresh: a re-run replays the receipt, and a
    // node already in the graph (a delivery created live since) is PRECONDITION_FAILED, never overwritten.
    const X = R.delivery; const D = X.iri; target = null;
    fresh.push(D);
    add(D, TM.type, I(TM.Delivery)); add(D, TM.deliveredTo, L(X.deliveredTo)); add(D, TM.ofConversation, I(X.ofConversation));
    add(D, TM.source, L(X.source)); add(D, TM.offeredAt, L(X.offeredAt)); add(D, TM.ver, String(X.steps.length)); add(D, TM.recordedBy, ref(c.opId));
    // #2380 — an imported delivery carries the marker its history earns, by the same rule as a live one
    const wire = { state: X.steps.at(-1).state, events: X.steps.map((x) => ({ state: x.state, ...(x.reason != null ? { reason: x.reason } : {}) })) };
    if (isOpenDelivery(wire)) add(D, TM.openFor, L(X.deliveredTo));
    if (IN_TURN.has(X.steps.at(-1).state)) add(D, TM.inTurnFor, L(X.deliveredTo));   // #1776 — by the same rule as a live step
    for (const S of X.steps) {
      fresh.push(S.iri);
      add(S.iri, TM.type, I(TM.DeliveryStep)); add(S.iri, TM.stepOf, I(D)); add(S.iri, TM.stepIndex, S.index);
      add(S.iri, TM.state, L(S.state)); add(S.iri, TM.at, L(S.at)); add(S.iri, TM.source, L(S.source));
      add(S.iri, TM.creator, S.creator == null ? null : L(S.creator)); add(S.iri, TM.attempt, S.attempt == null ? null : S.attempt);
      add(S.iri, TM.reason, S.reason == null ? null : L(S.reason)); add(S.iri, TM.text, S.text == null ? null : L(S.text));
      add(S.iri, TM.traceId, S.traceId == null ? null : L(S.traceId)); add(S.iri, TM.ofModelCall, S.ofModelCall && I(S.ofModelCall));
      if (S.ofModelCall) pre.push(`    ${I(S.ofModelCall)} ${I(TM.type)} ${I(TM.ModelCall)} .`);
      add(S.iri, TM.recordedBy, ref(c.opId));
    }
  } else if (c.kind === 'delivery.create' || c.kind === 'delivery.step') {
    // #1582 — a delivery node carries `urn:ex:ver` (its version = the index of its latest step). A create makes the node
    // at ver 1 with its `offered` step; a step is guarded on the expected version (the memory.revise shape), bumps it, and
    // adds ONE fresh step node whose stepIndex is the new version, so a delivery's steps are ordered by construction.
    let D, S;
    if (c.kind === 'delivery.create') {
      const X = R.delivery; D = X.iri; S = X.step; target = null;
      fresh.push(D);
      add(D, TM.type, I(TM.Delivery)); add(D, TM.deliveredTo, L(X.deliveredTo)); add(D, TM.ofConversation, I(X.ofConversation));
      add(D, TM.source, L(X.source)); add(D, TM.offeredAt, L(X.offeredAt)); add(D, TM.ver, '1'); add(D, TM.recordedBy, ref(c.opId));
      add(D, TM.openFor, L(X.deliveredTo));   // #2380 — an offered delivery is open
    } else {
      D = R.target.iri; S = R.step; target = D;
      // #2380 — the marker is replaced in THIS guarded update, so it describes the step it lands with
      delAll.push({ s: D, p: TM.openFor });
      if (R.target.openFor != null) {
        // the verdict can only name the delivery's own seat: a wrong-seat marker is impossible, not merely unlikely
        pre.push(`    ${I(D)} ${I(TM.deliveredTo)} ${L(R.target.openFor)} .`);
        add(D, TM.openFor, L(R.target.openFor));
      }
      // #1776 — the in-turn marker, replaced the same way and guarded the same way
      delAll.push({ s: D, p: TM.inTurnFor });
      if (R.target.inTurnFor != null) {
        pre.push(`    ${I(D)} ${I(TM.deliveredTo)} ${L(R.target.inTurnFor)} .`);
        add(D, TM.inTurnFor, L(R.target.inTurnFor));
      }
      pre.push(`    ${I(D)} ${I(TM.type)} ${I(TM.Delivery)} .`, `    GRAPH ${BK} { ${I(D)} ${I(TM.ver)} ?xv . }`, `    FILTER(?xv = ${R.target.expectedVersion})`);   // #1638
      verGuard = D;
      if (S.ofModelCall) pre.push(`    ${I(S.ofModelCall)} ${I(TM.type)} ${I(TM.ModelCall)} .`);   // a step names a ledger row that exists
    }
    fresh.push(S.iri);
    add(S.iri, TM.type, I(TM.DeliveryStep)); add(S.iri, TM.stepOf, I(D)); add(S.iri, TM.stepIndex, S.index);
    add(S.iri, TM.state, L(S.state)); add(S.iri, TM.at, L(S.at)); add(S.iri, TM.source, L(S.source));
    add(S.iri, TM.creator, S.creator == null ? null : L(S.creator)); add(S.iri, TM.attempt, S.attempt == null ? null : S.attempt);
    add(S.iri, TM.reason, S.reason == null ? null : L(S.reason)); add(S.iri, TM.text, S.text == null ? null : L(S.text));
    add(S.iri, TM.traceId, S.traceId == null ? null : L(S.traceId)); add(S.iri, TM.ofModelCall, S.ofModelCall && I(S.ofModelCall));
    add(S.iri, TM.recordedBy, ref(c.opId));
  } else if (c.kind === 'refusal.record') {
    // #1762 S2 — one fresh node; `unlisted` is the IRI scrum:unlisted; its time is the receipt's own NOW() (insAt)
    const F = R.refusal; target = null;
    const tok = (v) => (v === RF.UNLISTED ? I(`${RS}unlisted`) : L(v));
    fresh.push(F.iri);
    add(F.iri, TM.type, I(TM.RefusalRecord)); add(F.iri, TM.route, tok(F.route)); add(F.iri, TM.refusedAction, tok(F.refusedAction));
    add(F.iri, TM.status, F.status); add(F.iri, TM.code, F.code == null ? null : tok(F.code)); add(F.iri, TM.rule, F.rule == null ? null : tok(F.rule));
    add(F.iri, TM.entityKind, L(F.entityKind)); add(F.iri, TM.entityId, F.entityId == null ? null : L(F.entityId));
    add(F.iri, TM.requestId, F.requestId == null ? null : L(F.requestId)); add(F.iri, TM.wasAssociatedWith, I(F.associatedWith));
    add(F.iri, TM.recordedBy, ref(c.opId));
    insAt.push([F.iri, TM.startedAtTime]);
  } else if (c.kind === 'modelcall.create') {
    const M = R.call; target = null;
    fresh.push(M.iri);
    add(M.iri, TM.type, I(TM.ModelCall)); add(M.iri, TM.agent, L(M.agent)); add(M.iri, TM.model, M.model == null ? null : L(M.model));
    add(M.iri, TM.calledAt, L(M.calledAt)); add(M.iri, TM.cost, L(M.cost)); add(M.iri, TM.requestId, L(M.requestId));
    // #2729 slice 2 — THE NUMBERS THE SAVE COUNTED, their own DOMAIN triples so the guest page's aggregate reads them
    // without the whole entityJson (one compact query over ids, times and three numbers). A zero is written per the
    // `add` rule (non-null → "0"); a number never counted is ABSENCE (no triple), never a confident zero.
    add(M.iri, TM.notesNotKept, M.notesNotKept == null ? null : L(M.notesNotKept));
    add(M.iri, TM.failedLookups, M.failedLookups == null ? null : L(M.failedLookups));
    add(M.iri, TM.failedWake, M.failedWake == null ? null : L(M.failedWake));
    add(M.iri, TM.producedPost, M.producedPost && I(M.producedPost));
    // #1582 point 6 — THE REDACTION GUARD IS IN THIS UPDATE, not the route's: postedText is inserted only if, when this
    // update executes, the produced post is NOT a RedactedPost. So a redaction landing between a route's read and this
    // write cannot leave a copy (the executor serialises updates). The call itself is recorded either way, without the text.
    if (M.postedText != null) {
      // #2660 — a chat reply is a producedPost too: a call recorded after its message was taken out keeps no copy either
      if (M.producedPost) condIns.push({ s: M.iri, p: TM.postedText, o: L(M.postedText), unless: [M.producedPost, TM.RedactedPost, TM.RedactedChatMessage] });
      else add(M.iri, TM.postedText, L(M.postedText));
    }
    add(M.iri, TM.entityJson, L(M.entityJson)); add(M.iri, TM.recordedBy, ref(c.opId));
    // #2657 — each lookup result: its node here, its text in the private text graph. The text is withheld (the node is still
    // written) when a post it holds has already been taken out, in this same update, as the postedText guard above does.
    for (const r of M.results || []) {
      fresh.push(r.iri);
      add(r.iri, TM.type, I(TM.LookupResult)); add(r.iri, TM.resultOf, I(M.iri)); add(r.iri, TM.hopIndex, L(r.index));
      add(r.iri, TM.hopId, r.hopId == null ? null : L(r.hopId)); add(r.iri, TM.resultBytes, L(r.bytes));
      for (const p of r.posts) add(r.iri, TM.resultHasPost, I(p));
      for (const ch of r.chats || []) add(r.iri, TM.resultHasChat, I(ch));
      add(r.iri, TM.recordedBy, ref(c.opId));
      const gone = [...r.posts.map((p) => [p, TM.RedactedPost]), ...(r.chats || []).map((ch) => [ch, TM.RedactedChatMessage])];
      if (gone.length) condIns.push({ s: r.iri, p: TM.resultText, o: L(r.text), unlessAny: gone });
      else add(r.iri, TM.resultText, L(r.text));
    }
  } else if (c.kind === 'cut.record') {
    // #1438 — a fresh node: recording the same cut twice is refused, so a retried cut never makes a second one
    const X = R.cut.iri; target = X; fresh.push(X);
    add(X, TM.type, I(TM.CutEntry)); add(X, TM.cutOf, I(`${PERSON_IRI}${encodeURIComponent(R.cut.seat)}`));
    add(X, TM.cutFrom, L(R.cut.from)); add(X, TM.cutTo, L(R.cut.to)); add(X, TM.cutTurns, L(R.cut.turns)); add(X, TM.cutAt, L(R.cut.at));
    for (const p of R.cut.posts) add(X, TM.cutHasPost, I(p));
    for (const ch of R.cut.chats) add(X, TM.cutHasChat, I(ch));
    for (const w of R.cut.woke) add(w.call, TM.wakeMessage, I(w.post));   // #2787 — on the call: which post it answered
    // said even when no post woke any: the page tells "nobody spoke" from "this cut is from before the board kept it"
    if (R.cut.keptWakes) add(X, TM.cutKeptWakes, L('true'));
    add(X, TM.recordedBy, ref(c.opId));
  } else if (c.kind === 'cutentry.write') {
    // #1438 — WRITTEN ONCE. The precondition is a recorded cut with no text and no removal, none of whose posts or chat
    // messages has been taken out: a second write, a write after removal, or a write drawing on a removed post is refused.
    const X = R.entry.iri; target = X;
    pre.push(`    ${I(X)} ${I(TM.type)} ${I(TM.CutEntry)} .`,
      `    FILTER NOT EXISTS { GRAPH ${PT} { ${I(X)} ${I(TM.entryText)} ?xet . } }`,
      `    FILTER NOT EXISTS { ${I(X)} ${I(TM.textRemovedAt)} ?xer . }`,
      `    FILTER NOT EXISTS { ${I(X)} ${I(TM.entrySkippedAt)} ?xes . }`,
      `    FILTER NOT EXISTS { ${I(X)} ${I(TM.cutHasPost)} ?xep . ?xep ${I(TM.type)} ${I(TM.RedactedPost)} . }`,
      `    FILTER NOT EXISTS { ${I(X)} ${I(TM.cutHasChat)} ?xec . ?xec ${I(TM.type)} ${I(TM.RedactedChatMessage)} . }`);
    add(X, TM.entryText, L(R.entry.text)); add(X, TM.entryWrittenAt, L(R.entry.at));
  } else if (c.kind === 'cutentry.skip') {
    // #1438 — recorded once, only on a cut with no text: a skipped cut is then never written (cutentry.write refuses it)
    const X = R.entry.iri; target = X;
    pre.push(`    ${I(X)} ${I(TM.type)} ${I(TM.CutEntry)} .`,
      `    FILTER NOT EXISTS { GRAPH ${PT} { ${I(X)} ${I(TM.entryText)} ?xet . } }`,
      `    FILTER NOT EXISTS { ${I(X)} ${I(TM.entrySkippedAt)} ?xes . }`);
    add(X, TM.entrySkippedBecause, L(R.because));
    if (R.size) for (const [k, p] of [['tokens', TM.refusedEntryTokens], ['words', TM.refusedEntryWords], ['lines', TM.refusedEntryLines], ['cited', TM.refusedEntryCited]]) if (R.size[k] != null) add(X, p, L(R.size[k]));
    if (R.fault) for (const [k, p] of [['code', TM.refusedEntryFault], ['line', TM.refusedEntryFaultLine], ['lines', TM.refusedEntryFaultLines], ['bad', TM.refusedEntryFaultCount], ['words', TM.refusedEntryFaultWords], ['turn', TM.refusedEntryFaultTurn], ['turns', TM.refusedEntryFaultTurns]]) if (R.fault[k] != null) add(X, p, L(R.fault[k]));
    insAt.push([X, TM.entrySkippedAt]);
  } else if (c.kind === 'entrytext.remove') {
    const X = R.entry.iri; target = X;
    pre.push(`    ${I(X)} ${I(TM.type)} ${I(TM.CutEntry)} .`, `    GRAPH ${PT} { ${I(X)} ${I(TM.entryText)} ?xet . }`);
    delAll.push({ s: X, p: TM.entryText });
    add(X, TM.textRemovedBecause, L(R.because));
    insAt.push([X, TM.textRemovedAt]);
  } else if (c.kind === 'lookuptext.remove') {
    // #2657 — the text goes and the node stays, marked when and why. The precondition is a result whose text is still there,
    // so a second removal is PRECONDITION_FAILED and never adds a second marker.
    const X = R.result.iri; target = X;
    pre.push(`    ${I(X)} ${I(TM.type)} ${I(TM.LookupResult)} .`, `    GRAPH ${PT} { ${I(X)} ${I(TM.resultText)} ?xrt . }`);
    delAll.push({ s: X, p: TM.resultText });
    add(X, TM.textRemovedBecause, L(R.because));
    insAt.push([X, TM.textRemovedAt]);
  } else if (c.kind === 'entity.put') {
    // #1624 — the wake projection: ONE fresh node + FOUR domain triples + entityJson,
    // mirroring the replica's projectWake (graph-replica.mjs) so a reader of either store
    // reads the same triples. wokeSeat is a person IRI (the actor's `by`, declared at the
    // route); wokeAt is an ISO timestamp; entityJson is the canonical wire JSON the writer
    // chose to persist (the wake reader reads it as the document-shaped entity, so its wire
    // is the wire the document path would have answered).
    const W = R.entity;
    target = null;
    if (W.kind === 'chat' || W.kind === 'chatOutcome') {
      planChatEntity(W, { fresh, pre, add, I, L, ref, opId: c.opId });
    } else if (W.kind === 'reaction') {
      // #449 — ONE fresh node; the post must be a LIVE post (a redaction removes its Comment type, so this refuses it).
      fresh.push(W.iri);
      pre.push(`    ${I(W.post)} ${I(TM.type)} ${I(TM.Comment)} .`);
      add(W.iri, TM.type, I(TM.Reaction));
      add(W.iri, TM.reactionTo, I(W.post));
      add(W.iri, TM.reactor, I(`${PERSON_IRI}${encodeURIComponent(W.seat)}`));
      add(W.iri, TM.reactionEmoji, L(W.emoji));
      add(W.iri, TM.reactionState, L(W.state));
      add(W.iri, TM.reactedAt, L(W.at));
      add(W.iri, TM.entityJson, L(W.entityJson));
      add(W.iri, TM.recordedBy, ref(c.opId));
    } else {
    fresh.push(W.iri);
    add(W.iri, TM.type, I(TM.Wake));
    add(W.iri, TM.wokeSeat, I(`${PERSON_IRI}${encodeURIComponent(W.seat)}`));
    add(W.iri, TM.wokeAt, L(W.at));
    add(W.iri, TM.text, W.note == null ? null : L(W.note));
    add(W.iri, TM.entityJson, L(W.entityJson));
    add(W.iri, TM.recordedBy, ref(c.opId));
    }
  } else if (c.kind === 'chat.redact') {
    // #2660 — LOGICAL deletion of one chat message's text: the precondition is a LIVE chat message. Its text goes, its type is
    // swapped for the chat marker (never RedactedPost, which room readers treat as a room post's tombstone), and who, when and
    // which chat are kept. In the SAME update, the postedText of any model call whose producedPost is this message goes too.
    const C = R.chat.iri; target = C;
    pre.push(`    ${I(C)} ${I(TM.type)} ${I(TM.ChatMessage)} .`);
    delAll.push({ s: C, p: TM.chatText });
    delAll.push({ s: C, p: TM.type });
    delLinked.push({ link: TM.producedPost, owner: C, type: TM.ModelCall, pred: TM.postedText });
    // #2657 review — and every kept lookup result that held this message loses its text (its node, which says so, stays)
    delLinked.push({ link: TM.resultHasChat, owner: C, type: TM.LookupResult, pred: TM.resultText });
    // #1438 — and every cut entry whose turns carried it
    delLinked.push({ link: TM.cutHasChat, owner: C, type: TM.CutEntry, pred: TM.entryText });
    add(C, TM.type, I(TM.RedactedChatMessage));
    add(C, TM.redactedBy, ref(c.opId));
  } else if (c.kind === 'post.redact') {
    // #1574 R4a — LOGICAL deletion only: every content triple of the post is deleted and the node is left as a tombstone
    // (RedactedPost, its original postSeq and recordedBy, and redactedBy = this operation). The precondition is a LIVE
    // post: an unknown target, or one already redacted, is PRECONDITION_FAILED and changes nothing. This does NOT make
    // the text physically unrecoverable from the store's files; that is the physical slice, not this kind.
    const P = R.post.iri; target = P;
    pre.push(`    ${I(P)} ${I(TM.type)} ${I(TM.Comment)} ; ${I(TM.postSeq)} ?xps .`);
    // An ALLOW-list, not a deny-list: every default-graph triple of the post goes except the one the tombstone keeps, so a field added
    // later (or one this list never knew) cannot survive a redaction; and every node under the post's attachment prefix
    // goes with it (attachments go with a redacted post).
    // #1638 — the tombstone's recordedBy lives in the bookkeeping graph, where this default-graph wipe never reaches; it stays.
    delAny.push({ s: P, keep: [TM.postSeq] });
    // Attachment nodes go only when ownership is PROVEN twice (attachmentOf the post AND under the post's attachment prefix).
    // Anything ambiguous refuses the whole redaction rather than widening what is deleted: a node under the prefix that
    // does not say it belongs to this post, or a node that says it belongs to this post but lives elsewhere.
    const AP = `${P}/attachment/`;
    pre.push(`    FILTER NOT EXISTS { ?xa1 ${I(TM.attachmentOf)} ${I(P)} FILTER(!STRSTARTS(STR(?xa1), ${JSON.stringify(AP)})) }`);
    pre.push(`    FILTER NOT EXISTS { ${inEither('?xa2 ?xa2p ?xa2o')} FILTER(STRSTARTS(STR(?xa2), ${JSON.stringify(AP)})) FILTER NOT EXISTS { ?xa2 ${I(TM.attachmentOf)} ${I(P)} } }`);   // #1638 — a node under the prefix in EITHER graph
    delOwned.push({ owner: P, prefix: AP });
    // #1582 point 6 — a model call that quoted this post keeps no copy of its text: in the SAME update, every
    // `postedText` on a ModelCall whose producedPost is this post is deleted.
    delLinked.push({ link: TM.producedPost, owner: P, type: TM.ModelCall, pred: TM.postedText });
    // #2657 — and every kept lookup result that held this post loses its text (its node, which says it held the post, stays)
    delLinked.push({ link: TM.resultHasPost, owner: P, type: TM.LookupResult, pred: TM.resultText });
    // #1438 — and every cut entry whose turns carried this post loses its text (its node stays)
    delLinked.push({ link: TM.cutHasPost, owner: P, type: TM.CutEntry, pred: TM.entryText });
    // #1689 — the post's recall records go too. An offer holds no text, but "this post touched that source" says what the post
    // was about, which is what a redaction exists to stop. Offer and read IRIs are HASHES of the post (offerIri, readIri in
    // core/knowledge-recall.mjs), so the proof that a node is the post's is its IRI's own derivation, recomputed here among the
    // nodes that name the post by an edge, whatever their type:
    //   an offer  — offerOn P, offeredSource ?s, and IRI = recall/ + sha256(P "\n" ?s);
    //   a read    — readOf P, readBy ?a,         and IRI = recall/read/ + sha256(P "\n" ?a);
    //   an opening — ofOffer such an offer, and IRI under <that offer>/opened/ (it carries the offer's hash in its own IRI).
    // A proven node goes WHOLE, with its recordedBy in the bookkeeping graph: left anywhere, a derived IRI lets anyone confirm
    // "did post P touch source S" by hashing a guess.
    // A node that names the post through one of those edges WITHOUT the proof carries no hash of the post: it is never deleted
    // whole (that would widen the delete to a node whose ownership is not proven) and never refuses the redaction; only its
    // naming edge goes (offerOn P; readOf P; ofOffer one of P's offers, proven or not), so nothing left names the post or one
    // of its offer IRIs, and it keeps its other triples.
    // OUT OF SCOPE: a node sitting at a derived IRI that names the post by NO edge (or an /opened/ node with no ofOffer). Finding
    // it would mean hashing every offer in the store on every redaction; making one takes a raw write plus a removed edge.
    // WHY THIS DIFFERS FROM THE ATTACHMENT RULE ABOVE, which refuses on ambiguity: an attachment holds CONTENT, so an unproven
    // one can be neither deleted (it may be someone else's) nor left (it may be this post's text), and refusing is the only
    // safe answer. A recall node holds no text: cutting its edge to the post removes everything it said about the post,
    // while refusing would leave the post's TEXT up because of a node with none. A privacy action must not fail on that side.
    const derived = (n, base, other) => `FILTER(STR(${n}) = CONCAT(${JSON.stringify(base)}, SHA256(CONCAT(STR(${I(P)}), "\\n", STR(${other})))))`;
    const offerProof = (n) => `${n} ${I(TM.offerOn)} ${I(P)} ; ${I(TM.offeredSource)} ${n}s . ${derived(n, 'https://scrumboard.local/recall/', `${n}s`)}`;
    const openingProof = (n, o) => `${offerProof(o)} ${n} ${I(TM.ofOffer)} ${o} . FILTER(STRSTARTS(STR(${n}), CONCAT(STR(${o}), "/opened/")))`;
    const readProof = (n) => `${n} ${I(TM.readOf)} ${I(P)} ; ${I(TM.readBy)} ${n}a . ${derived(n, 'https://scrumboard.local/recall/read/', `${n}a`)}`;
    delMatched.push({ patterns: [offerProof('?NODE'), openingProof('?NODE', '?NODEo'), readProof('?NODE')] });
    // the unproven: ONE edge each, ?EDGE ?EP ?EO; the proof is re-checked inside NOT EXISTS with its own variables
    delEdges.push({ arms: [
      `?EDGE ${I(TM.offerOn)} ${I(P)} . FILTER NOT EXISTS { ${offerProof('?EDGE')} } BIND(${I(TM.offerOn)} AS ?EP) BIND(${I(P)} AS ?EO)`,
      `?EDGE ${I(TM.readOf)} ${I(P)} . FILTER NOT EXISTS { ${readProof('?EDGE')} } BIND(${I(TM.readOf)} AS ?EP) BIND(${I(P)} AS ?EO)`,
      `?EO ${I(TM.offerOn)} ${I(P)} . ?EDGE ${I(TM.ofOffer)} ?EO . FILTER NOT EXISTS { ${openingProof('?EDGE', '?EO')} } BIND(${I(TM.ofOffer)} AS ?EP)`,
    ] });
    add(P, TM.type, I(TM.RedactedPost));
    add(P, TM.redactedBy, ref(c.opId));
  } else if (c.kind === 'person.import') {
    target = null;   // only the Person nodes below; like a create, it names no receipt target
  } else {
    // seat.declare / seat.clear: at most ONE open declaration per seat, held by the graph
    const closedImport = c.kind === 'seat.declare' && R.declaration.endedAt != null;
    target = R.ends;   // the open declaration this write ends, if any (never the new one: see memory.create)
    if (R.ends) {
      pre.push(`    ${I(R.ends)} ${I(TM.type)} ${I(TM.SeatDeclaration)} ; ${I(TM.declaredSeat)} ${I(R.seat)} .`);
      pre.push(`    FILTER NOT EXISTS { ${I(R.ends)} ${I(TM.endedAt)} ?xe }`);
      add(R.ends, TM.endedAt, L(R.at));
    }
    if (!closedImport) {
      pre.push(`    FILTER NOT EXISTS { ?xo ${I(TM.type)} ${I(TM.SeatDeclaration)} ; ${I(TM.declaredSeat)} ${I(R.seat)} . FILTER NOT EXISTS { ?xo ${I(TM.endedAt)} ?xoe }${R.ends ? ` FILTER(?xo != ${I(R.ends)})` : ''} }`);
    }
    if (c.kind === 'seat.declare') {
      const d = R.declaration;
      fresh.push(d.iri);
      add(d.iri, TM.type, I(TM.SeatDeclaration)); add(d.iri, TM.declaredSeat, I(R.seat)); add(d.iri, TM.mode, L(d.mode));
      add(d.iri, TM.acceptsRoutineWork, d.acceptsRoutineWork == null ? null : L(d.acceptsRoutineWork));
      for (const x of d.constraints) add(d.iri, TM.constraint, L(x));
      add(d.iri, TM.note, d.note == null ? null : L(d.note));
      add(d.iri, TM.declaredAt, d.declaredAt == null ? null : L(d.declaredAt));
      add(d.iri, TM.expiresAt, d.expiresAt == null ? null : L(d.expiresAt));
      add(d.iri, TM.role, d.role && I(d.role));
      add(d.iri, TM.endedAt, d.endedAt == null ? null : L(d.endedAt));
      add(d.iri, TM.recordedBy, ref(c.opId));
    }
  }
  for (const P of R.people || []) {
    pre.push(`    FILTER NOT EXISTS { ${I(P.iri)} ${I(TM.type)} ?xpt }`);
    add(P.iri, TM.type, I(TM.Person));
    add(P.iri, TM.identifier, L(P.identifier));
    add(P.iri, TM.name, P.name == null ? null : L(P.name));
    add(P.iri, TM.glyph, P.glyph == null ? null : L(P.glyph));
    add(P.iri, TM.resolved, P.resolved == null ? null : L(String(P.resolved)));
    for (const a of P.aliases) add(P.iri, TM.aliases, L(a));
    add(P.iri, TM.recordedBy, ref(c.opId));
  }
  return { target, pre, fresh, freshSubject, ins, delAll, delAny, delOwned, delLinked, delMatched, delEdges, condIns, insAt, retype, verGuard, dispatchHold };
}

function compileRecord(c) {
  if (c.kind === 'origin.prepare') return compileOriginPrepare(c);   // #1629 s2
  if (c.kind === 'card.write') return compileCardWrite(c);   // #1598
  if (c.kind === 'entity.put' && c.record.entity.kind === 'collection') return compileCollectionWrite(c);   // #1624
  const digest = recordDigest(c);
  const OP = ref(c.opId);
  const plan = planRecord(c);
  const where = [];
  const pre = [...plan.pre];
  const top = [];
  const dBinds = [];
  const del = [];
  const dIns = [];
  const bDel = [];   // #1638 — bookkeeping templates (inside GRAPH <bk>)
  const bIns = [];
  const tDel = [];   // #2657 — private text templates (inside GRAPH <pt>)
  const tIns = [];
  const names = new Map();
  const v = (text) => {
    let n = names.get(text);
    if (!n) { n = `r${names.size}`; names.set(text, n); dBinds.push(ok(text, n)); }
    return `?d_${n}`;
  };

  where.push(...dupGuard(OP));

  for (const iri of plan.fresh) pre.push(...fresh(ref(iri)));
  for (const iri of plan.freshSubject || []) pre.push(...freshSubject(ref(iri)));   // #1626
  if (plan.dispatchHold) dispatchHoldClauses({ obligationId: plan.dispatchHold, OP, pre, dBinds, bIns });   // #1749 A8
  if (plan.verGuard) {
    dBinds.push(ok('?xv', 'xvOld'), ok('?xv + 1', 'xvNew'));
    bDel.push(`  ${v(ref(plan.verGuard))} ${EX.ver} ?d_xvOld .`);
    bIns.push(`  ${v(ref(plan.verGuard))} ${EX.ver} ?d_xvNew .`);
  }
  plan.delAll.forEach(({ s, p, keep }, k) => {
    // #2657 — a private text value is read and removed inside its own graph, and is never kept anywhere else
    const priv = isPrivateText(p);
    if (priv && keep) fail(`delAll: a private text value (${p}) is never copied elsewhere`);
    top.push(priv ? `  OPTIONAL { GRAPH ${PT} { ${ref(s)} ${ref(p)} ?xd${k} } }` : `  OPTIONAL { ${ref(s)} ${ref(p)} ?xd${k} }`);
    dBinds.push(ok(`?xd${k}`, `xd${k}`));
    (priv ? tDel : del).push(`  ${v(ref(s))} ${ref(p)} ?d_xd${k} .`);
    if (keep) dIns.push(`  ${v(ref(keep[0]))} ${ref(keep[1])} ?d_xd${k} .`);
  });
  (plan.delAny || []).forEach(({ s, keep }, k) => {
    top.push(`  OPTIONAL { ${ref(s)} ?xap${k} ?xao${k} FILTER(?xap${k} NOT IN (${keep.map(ref).join(', ')})) }`);
    dBinds.push(ok(`?xap${k}`, `xap${k}`), ok(`?xao${k}`, `xao${k}`));
    del.push(`  ${v(ref(s))} ?d_xap${k} ?d_xao${k} .`);
  });
  (plan.delOwned || []).forEach(({ owner, prefix }, k) => {
    // #1638 — the attachment's default-graph triples go (wildcard), and so does its recordedBy in the bookkeeping graph
    // (read INSIDE this optional, where ?xs is bound: a free read would bind every recordedBy in the store).
    top.push(`  OPTIONAL { ?xs${k} ${ref(LOGBORN_TERMS.attachmentOf)} ${ref(owner)} . ?xs${k} ?xsp${k} ?xso${k} FILTER(STRSTARTS(STR(?xs${k}), ${JSON.stringify(prefix)})) OPTIONAL { GRAPH ${BK} { ?xs${k} ${EX.recordedBy} ?xsr${k} } } }`);
    dBinds.push(ok(`?xs${k}`, `xs${k}`), ok(`?xsp${k}`, `xsp${k}`), ok(`?xso${k}`, `xso${k}`), ok(`?xsr${k}`, `xsr${k}`));
    del.push(`  ?d_xs${k} ?d_xsp${k} ?d_xso${k} .`);
    bDel.push(`  ?d_xs${k} ${EX.recordedBy} ?d_xsr${k} .`);
  });
  (plan.delLinked || []).forEach(({ link, owner, type, pred }, k) => {
    // #2657 — a private text value is read and removed inside its own graph
    const priv = isPrivateText(pred);
    top.push(priv
      ? `  OPTIONAL { ?xl${k} ${ref(link)} ${ref(owner)} ; ${ref(LOGBORN_TERMS.type)} ${ref(type)} . GRAPH ${PT} { ?xl${k} ${ref(pred)} ?xlo${k} } }`
      : `  OPTIONAL { ?xl${k} ${ref(link)} ${ref(owner)} ; ${ref(LOGBORN_TERMS.type)} ${ref(type)} ; ${ref(pred)} ?xlo${k} }`);
    dBinds.push(ok(`?xl${k}`, `xl${k}`), ok(`?xlo${k}`, `xlo${k}`));
    (priv ? tDel : del).push(`  ?d_xl${k} ${ref(pred)} ?d_xlo${k} .`);
  });
  (plan.delMatched || []).forEach(({ patterns }, k) => {
    // #1689 — ONE optional over a UNION of the proven node sets, so its rows are the SUM of their triples, never a product;
    // the bookkeeping recordedBy is read inside it, where ?xm is bound (a free read would bind every recordedBy in the store)
    const n = `?xm${k}`;
    // each arm reads the node's triples itself, where the node is bound by its proof (joined after the UNION, the engine
    // reads every triple in the store first: measured 2026-11-14 with 20,000 other posts' recall records: ~1.3 s per redaction that way, ~0.35 s this way)
    const arms = patterns.map((p) => `{ ${p.replaceAll('?NODEo', `?xmq${k}`).replaceAll('?NODE', n)} ${n} ?xmp${k} ?xmo${k} . }`).join(' UNION ');
    top.push(`  OPTIONAL { ${arms} OPTIONAL { GRAPH ${BK} { ${n} ${EX.recordedBy} ?xmr${k} } } }`);
    dBinds.push(ok(n, `xm${k}`), ok(`?xmp${k}`, `xmp${k}`), ok(`?xmo${k}`, `xmo${k}`), ok(`?xmr${k}`, `xmr${k}`));
    del.push(`  ?d_xm${k} ?d_xmp${k} ?d_xmo${k} .`);
    bDel.push(`  ?d_xm${k} ${EX.recordedBy} ?d_xmr${k} .`);
  });
  (plan.delEdges || []).forEach(({ arms }, k) => {
    // #1689 — ONE optional over a UNION, as above: the rows are the sum of the edges, never a product; nothing else of the node
    const sub = (a) => a.replaceAll('?EDGE', `?xe${k}`).replaceAll('?EP', `?xep${k}`).replaceAll('?EO', `?xeo${k}`);
    top.push(`  OPTIONAL { ${arms.map((a) => `{ ${sub(a)} }`).join(' UNION ')} }`);
    dBinds.push(ok(`?xe${k}`, `xe${k}`), ok(`?xep${k}`, `xep${k}`), ok(`?xeo${k}`, `xeo${k}`));
    del.push(`  ?d_xe${k} ?d_xep${k} ?d_xeo${k} .`);
  });
  (plan.retype || []).forEach(({ arms }, k) => {
    // #2396 — ONE optional over a UNION, so a node of either arm is one row, never a product; each arm binds the type it
    // leaves and the type it takes, so one DELETE and one INSERT template serve every arm
    const n = `?xt${k}`, T = ref(LOGBORN_TERMS.type);
    top.push(`  OPTIONAL { ${arms.map((a) => `{ ${n} ${ref(a.link)} ${ref(a.owner)} ; ${T} ${ref(a.from)} . BIND(${ref(a.from)} AS ?xtf${k}) BIND(${ref(a.to)} AS ?xtt${k}) }`).join(' UNION ')} }`);
    dBinds.push(ok(n, `xt${k}`), ok(`?xtf${k}`, `xtf${k}`), ok(`?xtt${k}`, `xtt${k}`));
    del.push(`  ?d_xt${k} ${T} ?d_xtf${k} .`);
    dIns.push(`  ?d_xt${k} ${T} ?d_xtt${k} .`);
  });
  (plan.condIns || []).forEach(({ s, p, o, unless, unlessAny }, k) => {
    // ?xcn is never bound, so IF(...) yields an UNBOUND ?xc (no triple) when the node IS of the type, else the literal
    // #2660 — `unless` is [node, type, type…]: the node being of ANY of the types withholds the triple
    // #2657 — `unlessAny` is a list of such [node, type…]: ANY of them holding withholds it
    const one = ([node, ...types], j) => (types.length === 1 ? `${ref(node)} ${ref(LOGBORN_TERMS.type)} ${ref(types[0])}` : `${ref(node)} ${ref(LOGBORN_TERMS.type)} ?xct${k}_${j} FILTER(?xct${k}_${j} IN (${types.map(ref).join(', ')}))`);
    const conds = (unlessAny || [unless]).map((u, j) => `EXISTS { ${one(u, j)} }`);
    top.push(`  BIND(IF(${conds.join(' || ')}, ?xcn${k}, ${o}) AS ?xc${k})`);
    dBinds.push(ok(`?xc${k}`, `xc${k}`));
    (isPrivateText(p) ? tIns : dIns).push(`  ${v(ref(s))} ${ref(p)} ?d_xc${k} .`);   // #2657
  });
  // #1638 — route each planned triple by the one definition of bookkeeping (ver, recordedBy, entityJson… go to the bk graph)
  for (const [s, p, o] of plan.ins) (isPrivateText(p) ? tIns : isBookkeeping(s, p) ? bIns : dIns).push(`  ${v(ref(s))} ${ref(p)} ${v(o)} .`);   // #2657
  for (const [s, p] of plan.insAt || []) dIns.push(`  ${v(ref(s))} ${ref(p)} ?n_at .`);   // #1762 S2
  // #1762 S1b — the record's ONE activity (part 0), in the same ok-guarded data INSERT as the record: APPLIED commits both,
  // a refused or replayed write inserts neither. No card-only facts: entityKind is set.
  if (c.record.history) {
    const { used, ...H } = c.record.history;
    historyActivityQuads(c, { iri: used, history: H }, 0).forEach((t) => dIns.push(`  ${v(t[0])} ${v(t[1])} ${t[2] === '?n_at' ? '?n_at' : v(t[2])} .`));
  }

  pre.push(`    BIND(true AS ?ok)`);
  where.push(`  OPTIONAL {`, ...pre, `  }`);
  where.push(...top);
  where.push(`  BIND(IF(BOUND(?ok), ${EX.APPLIED}, ${EX.PRECONDITION_FAILED}) AS ?n_outcome)`);
  where.push(nb(JSON.stringify(digest), 'digest'), nb(ref(c.actor), 'actor'), nb('NOW()', 'at'));
  if (plan.target) where.push(nb(ref(plan.target), 'target0'));
  where.push(...dBinds);

  bDel.unshift(`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s .`);
  bIns.unshift(`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s1 .`,
    `  ${OP} ${EX.outcome} ?n_outcome .`, `  ${OP} ${EX.digest} ?n_digest .`, `  ${OP} ${EX.actor} ?n_actor .`,
    `  ${OP} ${EX.at} ?n_at .`, `  ${OP} ${EX.commitSeq} ?s1 .`, ...(plan.target ? [`  ${OP} ${EX.target} ?n_target0 .`] : []));

  const sparql = assemble(del, bDel, dIns, bIns, where, tDel, tIns);
  const check = staticCheck(sparql, c.opId);
  if (!check.ok) fail(`compiler rejected its own output: ${check.errors.join('; ')}`);
  return { sparql, digest, canonical: c };
}

// ---------- #1598: card.write — one or more cards in ONE guarded update ----------
//
// The server projects each card with the replica's own projection (core/cards-graph.mjs) and sends the quads; the
// compiler VALIDATES that every quad belongs to the card it is written for, adds the version guard, and owns deletion.
//
//   GUARD (one conjunctive ?ok across all parts, review 05:56Z): each update part's `urn:ex:ver` equals its
//   expectedVersion; each create part's subject holds nothing yet; the shortId counter (when present) equals its
//   expected value. Any stale part means NOTHING lands.
//   DELETE (one top-level OPTIONAL, a UNION over the owned triples of every update part, so rows are the SUM of the
//   parts' triples, never their product): the card subject; derived Blocker/ReleaseCondition nodes reached by their
//   back-link and under `<card>/`; check nodes reached by hasCheck; inbound `dependsOn`; RDF-list cells hanging off the
//   card (blank nodes); and the part's PRIOR quads, which reach derived nodes with no back-link (DependencyRecord).
//   SHARED nodes (concepts, commits, unresolved references) are inserted idempotently and NEVER deleted by a card write.
//   INSERT: the new quads, `urn:ex:ver`, `entityJson` (the REST wire state) and recordedBy, all ok-guarded.
// A card write never touches a column node: a quad naming a column as SUBJECT is refused.

const CW = Object.freeze({
  scrum: 'https://scrumboard.local/ns#', schema: 'https://schema.org/', rdfType: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
  rdfRest: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#rest',
  check: 'https://scrumboard.local/check/', concept: 'https://scrumboard.local/concept/', commit: 'https://scrumboard.local/commit/',
  unresolved: 'https://scrumboard.local/unresolved/', counter: 'https://scrumboard.local/counter/nextShortId',
});
const CW_SHARED_PREFIXES = [CW.concept, CW.commit, CW.unresolved];
const CW_SHARED_PREDICATES = new Set([CW.rdfType, `${CW.schema}name`, `${CW.schema}identifier`]);
// #1638 — a caller never writes bookkeeping: every predicate the one definition lists is reserved to the compiler
const CW_RESERVED_PREDICATES = new Set([`${NS}ver`, `${NS}recordedBy`, `${CW.scrum}entityJson`, ...BOOKKEEPING_PREDICATES.map((p) => p.slice(1, -1))]);
const unref = (t) => (t.startsWith('<') ? t.slice(1, -1) : null);
/**
 * A card.write term: validated by canonTerm, then a plain or language-tagged literal is re-encoded with recLit, which
 * escapes everything outside a safe ASCII set (`;` included). Card text is free text: "…; delete the old one" written
 * as a raw literal makes staticCheck read a second operation (measured: 10 of 1,491 live cards in the #1598
 * rehearsal). Typed literals (integer, boolean, dateTime) have lexical forms that cannot carry one.
 */
function cardTerm(term, what) {
  // Projections also carry decimals and doubles (a model's cost); canonTerm's slice domain does not, so they are checked
  // here: a strict lexical form, never a value that could carry anything but a number.
  if (term && term.type === 'literal' && (term.datatype === `${XSD}decimal` || term.datatype === `${XSD}double`)) {
    const lex = typeof term.value === 'string' ? term.value.trim() : '';
    const okLex = term.datatype === `${XSD}decimal` ? /^[+-]?(\d+(\.\d*)?|\.\d+)$/.test(lex) : /^([+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?|INF|-INF|NaN)$/.test(lex);
    if (!okLex) fail(`${what}: not an ${term.datatype.slice(XSD.length)}: ${JSON.stringify(term.value)}`);
    return `"${lex}"^^<${term.datatype}>`;
  }
  const t = canonTerm(term, what);
  if (term.type !== 'literal' || (term.datatype != null && term.datatype !== `${XSD}string`)) return t;
  return term.lang != null ? `${recLit(term.value)}@${term.lang.toLowerCase()}` : recLit(term.value);
}

/** Classify one canonical quad for the card `iri`: 'owned' | 'shared' | 'dependsOn'. Refuses anything else. */
function cardQuadClass([s, p, o], iri, id, what) {
  const S = unref(s), P = unref(p);
  if (S == null || P == null) fail(`${what}: subject and predicate must be IRIs`);
  if (CW_RESERVED_PREDICATES.has(P)) fail(`${what}: ${P} is written by the compiler, not the caller`);
  if (S === iri || S.startsWith(`${iri}/`) || S.startsWith(`${CW.check}${id}-`)) return 'owned';
  if (CW_SHARED_PREFIXES.some((x) => S.startsWith(x))) {
    if (!CW_SHARED_PREDICATES.has(P)) fail(`${what}: a shared node carries only type, name and identifier`);
    return 'shared';
  }
  if (S.startsWith(PERSON_IRI) && P === `${CW.scrum}dependsOn` && o === ref(iri)) return 'dependsOn';
  fail(`${what}: ${S} is not owned by ${iri}`);
}

// #1762 S1 — one part's event-time facts (contract on #1762 "S1 CONTRACT"). Values are closed: op from a fixed list, ids
// and columns as short safe strings, versions as integers or 'unknown'. Nothing free-text rides an activity.
const HISTORY_OPS = Object.freeze(['create', 'update', 'delete', 'move', 'claim', 'release', 'reproject']);   // reproject: references re-derived, the card itself unchanged
const SAFE_HISTORY_ID = /^[A-Za-z0-9._~-]{1,100}$/;
function canonCardHistory(h, w, isRemove) {
  obj(h, ['op', 'shortId', 'holder', 'columnBefore', 'columnAfter', 'versionAfter'], w);
  if (!HISTORY_OPS.includes(h.op)) fail(`${w}.op must be one of ${HISTORY_OPS.join(', ')}`);
  if ((h.op === 'delete') !== isRemove) fail(`${w}.op: a remove part is exactly a delete`);
  const idOrNull = (x, f) => (x == null ? null : (typeof x === 'string' && SAFE_HISTORY_ID.test(x) ? x : fail(`${w}.${f} must be a short safe id or null`)));
  const col = (x, f) => (x === 'unknown' ? 'unknown' : idOrNull(x, f));
  const shortId = h.shortId == null ? null : intLit(h.shortId, `${w}.shortId`);
  const versionAfter = h.versionAfter === 'unknown' ? 'unknown' : intLit(h.versionAfter, `${w}.versionAfter`);
  if (h.columnAfter == null) fail(`${w}.columnAfter is required (a column id or 'unknown')`);
  const out = { op: h.op, shortId, holder: idOrNull(h.holder, 'holder'), columnAfter: col(h.columnAfter, 'columnAfter'), versionAfter };
  if ('columnBefore' in h) out.columnBefore = h.columnBefore === null ? null : col(h.columnBefore, 'columnBefore');
  if ((h.op === 'create' || h.op === 'move') && !('columnBefore' in out)) fail(`${w}.columnBefore is required on a ${h.op}`);
  return out;
}

function canonEntityHistory(h, w, isRemove) {
  obj(h, ['op', 'entityKind', 'versionAfter'], w);
  if (!['create', 'update', 'delete'].includes(h.op)) fail(`${w}.op must be create, update or delete`);
  if ((h.op === 'delete') !== isRemove) fail(`${w}.op: a remove part is exactly a delete`);
  if (typeof h.entityKind !== 'string' || !SAFE_HISTORY_ID.test(h.entityKind)) fail(`${w}.entityKind must be a short safe kind`);
  return { op: h.op, entityKind: h.entityKind, versionAfter: h.versionAfter === 'unknown' ? 'unknown' : intLit(h.versionAfter, `${w}.versionAfter`) };
}

function canonCardWrite(i, { origin = i.origin != null } = {}) {
  if (!Array.isArray(i.parts) || (!i.parts.length && i.counter == null && !(Array.isArray(i.collections) && i.collections.length))) fail('card.write.parts is a non-empty array (or empty, with a counter or collections)');
  const parts = i.parts.map((x, k) => {
    const w = `parts[${k}]`;
    obj(x, ['iri', 'expectedVersion', 'version', 'quads', 'prior', 'json', 'remove', 'importDigest', 'history', ...(origin ? ['reason'] : [])], w);
    const history = x.history == null ? null : canonCardHistory(x.history, `${w}.history`, x.remove === true);
    // #1744 — a non-subject part of an origin plan says WHY it rides the write; bindOriginPlan checks it against the route
    if (x.reason != null && !ORIGIN_PART_REASONS.includes(x.reason)) fail(`${w}.reason must be one of ${ORIGIN_PART_REASONS.join(', ')}`);
    // A REMOVE part (a card deleted): guarded on its version, every owned triple deleted, nothing inserted.
    if (x.remove === true) {
      const iri = checkIri(x.iri, `${w}.iri`);
      if (!iri.startsWith(ENTITY_IRI) || !/^[A-Za-z0-9-]{1,64}$/.test(iri.slice(ENTITY_IRI.length))) fail(`${w}.iri must be ${ENTITY_IRI}<card id>`);
      const id = iri.slice(ENTITY_IRI.length);
      if (x.quads != null || x.json != null || x.version != null) fail(`${w}: a remove part carries no quads, json or version`);
      const expectedVersion = intLit(x.expectedVersion, `${w}.expectedVersion`);
      if (!Array.isArray(x.prior)) fail(`${w}.prior must be an array`);
      const prior = x.prior.map((q, n) => {
        if (!Array.isArray(q) || q.length !== 3) fail(`${w}.prior[${n}] is [s, p, o]`);
        const t = q.map((term, j) => cardTerm(term, `${w}.prior[${n}][${j}]`));
        if (cardQuadClass(t, iri, id, `${w}.prior[${n}]`) === 'shared') fail(`${w}.prior[${n}]: a shared node is never deleted by a card write`);
        return t;
      });
      return { iri, remove: true, expectedVersion, prior: [...new Map(prior.map((t) => [t.join(' '), t])).values()].sort((a, b) => (a.join(' ') < b.join(' ') ? -1 : 1)), ...(history ? { history } : {}) };
    }
    if (x.remove != null && x.remove !== false) fail(`${w}.remove must be true or absent`);
    const iri = checkIri(x.iri, `${w}.iri`);
    if (!iri.startsWith(ENTITY_IRI) || !/^[A-Za-z0-9-]{1,64}$/.test(iri.slice(ENTITY_IRI.length))) fail(`${w}.iri must be ${ENTITY_IRI}<card id>`);
    const id = iri.slice(ENTITY_IRI.length);
    const expectedVersion = x.expectedVersion == null ? null : intLit(x.expectedVersion, `${w}.expectedVersion`);
    const version = intLit(x.version, `${w}.version`);
    if (expectedVersion != null && BigInt(version) <= BigInt(expectedVersion)) fail(`${w}.version must be above expectedVersion`);
    const quadList = (list, label, allowShared) => {
      if (!Array.isArray(list)) fail(`${w}.${label} must be an array`);
      const out = list.map((q, n) => {
        if (!Array.isArray(q) || q.length !== 3) fail(`${w}.${label}[${n}] is [s, p, o]`);
        const t = q.map((term, j) => cardTerm(term, `${w}.${label}[${n}][${j}]`));
        const cls = cardQuadClass(t, iri, id, `${w}.${label}[${n}]`);
        if (cls === 'shared' && !allowShared) fail(`${w}.${label}[${n}]: a shared node is never deleted by a card write`);
        return t;
      });
      return [...new Map(out.map((t) => [t.join(' '), t])).values()].sort((a, b) => (a.join(' ') < b.join(' ') ? -1 : 1));
    };
    const quads = quadList(x.quads, 'quads', true);
    if (!quads.some(([s, p]) => s === ref(iri) && p === ref(CW.rdfType))) fail(`${w}.quads must type the card`);
    const prior = expectedVersion == null ? (x.prior == null || (Array.isArray(x.prior) && !x.prior.length) ? [] : fail(`${w}.prior: a create has no prior state`)) : quadList(x.prior ?? [], 'prior', false);
    // #1598 (review 06:27Z) — a migrated card records the sha-256 of the document card it came from, on its own node
    // `<card>/import` (no card write deletes it), so the file's copy can later be removed only when its lineage matches.
    let importDigest = null;
    if (x.importDigest != null) {
      if (expectedVersion != null) fail(`${w}.importDigest: only a create records where it came from`);
      if (typeof x.importDigest !== 'string' || !/^[0-9a-f]{64}$/.test(x.importDigest)) fail(`${w}.importDigest must be a sha-256 hex digest`);
      importDigest = x.importDigest;
    }
    return { iri, expectedVersion, version, quads, prior, json: rStr(x.json, `${w}.json`), ...(importDigest ? { importDigest } : {}), ...(x.reason != null ? { reason: x.reason } : {}), ...(history ? { history } : {}) };
  }).sort((a, b) => (a.iri < b.iri ? -1 : 1));
  if (new Set(parts.map((p) => p.iri)).size !== parts.length) fail('card.write: a card appears in two parts');
  // #1762 S1 — FAIL CLOSED: history is all or nothing. A write where some parts carry their activity facts and some do not
  // would commit a change with no record of it, so it is refused before it is compiled.
  if (parts.some((p) => p.history) && !parts.every((p) => p.history)) fail('card.write: history must be on every part or on none');
  // #1598 K4 — an announcement committed with a card change rides the SAME update as a PendingAnnouncement node under the
  // card (`<card>/announce/<mutationId>`, never deleted by a card write), so a crash after this update cannot leave a
  // claim whose announcement was never queued: the boot re-queues any the document does not know.
  const pending = (i.pending ?? []).map((x, k) => {
    const w = `pending[${k}]`;
    obj(x, ['card', 'mutationId', 'json'], w);
    const card = checkIri(x.card, `${w}.card`);
    if (!parts.some((p) => p.iri === card && !p.remove)) fail(`${w}.card must be a card this write creates or updates`);
    if (typeof x.mutationId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(x.mutationId)) fail(`${w}.mutationId must be 1-64 characters of [A-Za-z0-9-]`);
    return { iri: `${card}/announce/${x.mutationId}`, json: rStr(x.json, `${w}.json`) };
  }).sort((a, b) => (a.iri < b.iri ? -1 : 1));
  let counter = null;
  if (i.counter != null) {
    const c = obj(i.counter, ['expected', 'next'], 'counter');
    counter = { expected: c.expected == null ? null : intLit(c.expected, 'counter.expected'), next: intLit(c.next, 'counter.next') };
    if (counter.expected != null && BigInt(counter.next) <= BigInt(counter.expected)) fail('counter.next must be above counter.expected');
  }
  // #1624 — collection entities written in the SAME update as the cards (e.g. an agent's retire releases its cards).
  const collections = i.collections == null ? [] : canonCollectionWrite({ kind: 'collection', parts: i.collections }).parts;
  if (!parts.length && !collections.length && i.counter == null) fail('card.write carries no part');
  { const all = [...parts, ...collections]; if (all.some((p) => p.history) && !all.every((p) => p.history)) fail('card.write: history must be on every part (cards and collections) or on none'); }   // #1762 S1
  // #1744 — `indexGuard: true` makes a write that adds or removes a shortId prove the reference index is complete and that it
  // re-projects EVERY card naming that shortId (contract v2 V2-2, F2). `indexGuard: 'marker'` (mode on, finding 5) is the same
  // proof, required only once the store holds the completion marker: before the backfill it admits the write, after it the
  // index can no longer be bypassed by leaving an environment variable unset. Absent = maintained but not enforced.
  if (i.indexGuard != null && i.indexGuard !== true && i.indexGuard !== 'marker') fail('indexGuard must be true, "marker" or absent');
  // #1744 — the entities a wiki-create plan READ (its parent and the apex chain), each pinned at the version it saw (F4)
  let reads = [];
  if (i.reads != null) {
    if (!origin) fail('reads ride an origin plan only');
    if (!Array.isArray(i.reads)) fail('reads must be an array');
    reads = i.reads.map((r, k) => {
      obj(r, ['iri', 'version'], `reads[${k}]`);
      const iri = checkIri(r.iri, `reads[${k}].iri`);
      if (!iri.startsWith(ENTITY_IRI)) fail(`reads[${k}].iri must be ${ENTITY_IRI}<card id>`);
      return { iri, version: intLit(r.version, `reads[${k}].version`) };
    }).sort((a, b) => (a.iri < b.iri ? -1 : 1));
    if (new Set(reads.map((r) => r.iri)).size !== reads.length) fail('reads: an entity appears twice');
  }
  // #1744 — a done-move's sibling walk names its anchor (absent: siblings at or after the new order; null: from the top;
  // an iri: after that card), so the compiler can prove the shifted set is the walk, exactly (contract v2 V2-3)
  let walk = null;
  if (i.walk != null) {
    if (!origin) fail('walk rides an origin plan only');
    obj(i.walk, ['anchor'], 'walk');
    walk = { anchor: i.walk.anchor === null ? null : i.walk.anchor === undefined ? undefined : checkIri(i.walk.anchor, 'walk.anchor') };
    if (walk.anchor !== null && walk.anchor !== undefined && !walk.anchor.startsWith(ENTITY_IRI)) fail('walk.anchor must be a card iri');
    if (walk.anchor === undefined) walk = {};
  }
  return { parts, counter, ...(pending.length ? { pending } : {}), ...(collections.length ? { collections } : {}), ...(i.indexGuard != null ? { indexGuard: i.indexGuard } : {}), ...(reads.length ? { reads } : {}), ...(walk ? { walk } : {}) };
}

/**
 * #1744 — the reference-index completeness guard, as WHERE clauses inside the write's one ?ok OPTIONAL (contract v2 V2-2, F2).
 * It binds ?ok only if: the completion marker is exactly true; and, for every shortId this write adds or removes, every
 * card whose coverage names it is a part of this write (so a new, changed or deleted referrer since prepare refuses).
 * #1769: it no longer re-proves the whole index's internal consistency (indexInvariantClauses) inside every write — that
 * proof is the verifier's; see the comment in the body.
 */
/** #1769 — the completion marker reads exactly `true` (an xsd:boolean) and nothing else: the part of the index's health a
 * WRITE depends on. O(1): two triple patterns on one subject. */
function indexMarkerClauses() {
  return [
    `    GRAPH ${BK} { ${ref(CRI.marker)} ${ref(CRI.complete)} "true"^^<http://www.w3.org/2001/XMLSchema#boolean> . }`,
    // and NOTHING else (#116 review, finding 2): a marker reading both true and false is not complete
    `    FILTER NOT EXISTS { GRAPH ${BK} { ${ref(CRI.marker)} ${ref(CRI.complete)} ?ixmo . } FILTER(!sameTerm(?ixmo, "true"^^<http://www.w3.org/2001/XMLSchema#boolean>)) }`,
  ];
}

function indexInvariantClauses() {
  const VER = ref(`${NS}ver`), JSONP = ref(`${CW.scrum}entityJson`), CARD = ref(`${CW.scrum}Card`), TYPE = ref(CW.rdfType);
  const IV = ref(CRI.indexedVersion), ID = ref(CRI.indexedJsonDigest), IN = ref(CRI.namesShortId), IC = ref(CRI.namesCount), IS = ref(CRI.namesSum), IL = ref(CRI.namesList);
  const INT = `<http://www.w3.org/2001/XMLSchema#integer>`;
  const covOf = (cardVar, out) => `BIND(IRI(CONCAT(${JSON.stringify(CRI.card(''))}, STRAFTER(STR(${cardVar}), ${JSON.stringify(ENTITY_IRI)}))) AS ${out})`;
  const out = [
    ...indexMarkerClauses(),
    `    FILTER NOT EXISTS { ?ixc ${TYPE} ${CARD} . GRAPH ${BK} { ?ixc ${VER} ?ixv ; ${JSONP} ?ixj . } ${covOf('?ixc', '?ixn')}`,
    `      FILTER NOT EXISTS { GRAPH ${BK} { ?ixn ${IV} ?ixv2 ; ${ID} ?ixd . } FILTER(?ixv2 = ?ixv && ?ixd = SHA256(STR(?ixj))) } }`,
    `    FILTER NOT EXISTS { GRAPH ${BK} { ?ixa ${IV} ?ixa1 , ?ixa2 . } FILTER(!sameTerm(?ixa1, ?ixa2)) }`,
    `    FILTER NOT EXISTS { GRAPH ${BK} { ?ixb ${ID} ?ixb1 , ?ixb2 . } FILTER(!sameTerm(?ixb1, ?ixb2)) }`,
    `    FILTER NOT EXISTS { GRAPH ${BK} { ?ixo ${IV} ?ixov . } BIND(IRI(CONCAT(${JSON.stringify(ENTITY_IRI)}, STRAFTER(STR(?ixo), ${JSON.stringify(CRI.card(''))}))) AS ?ixoc) FILTER NOT EXISTS { ?ixoc ${TYPE} ${CARD} } }`,
    `    FILTER NOT EXISTS { GRAPH ${BK} { ?ixt ${IN} ?ixtn . } FILTER(DATATYPE(?ixtn) != ${INT}) }`,
    `    FILTER NOT EXISTS { GRAPH ${BK} { ?ixm ${IV} ?ixmv . } FILTER NOT EXISTS { GRAPH ${BK} { ?ixm ${IC} ?ixmc ; ${IS} ?ixms . } } }`,
    `    FILTER NOT EXISTS { { SELECT ?ixg (COUNT(?ixgn) AS ?ixgk) (SUM(?ixgn) AS ?ixgs) WHERE { GRAPH ${BK} { ?ixg ${IV} ?ixgv . OPTIONAL { ?ixg ${IN} ?ixgn . } } } GROUP BY ?ixg }`,
    `      GRAPH ${BK} { ?ixg ${IC} ?ixgc ; ${IS} ?ixgt . } FILTER(?ixgk != ?ixgc || ?ixgs != ?ixgt) }`,
    // (the parentheses matter: the engine reads `a - b + 1` as `a - (b + 1)`, measured)
    // the EXACT name set (F2): one namesList per node; every name triple is IN it; its length is namesCount. With the name
    // triples distinct and counted above, that makes the triples and the list the same set
    `    FILTER NOT EXISTS { GRAPH ${BK} { ?ixh ${IV} ?ixhv . } FILTER NOT EXISTS { GRAPH ${BK} { ?ixh ${IL} ?ixhl . } } }`,
    `    FILTER NOT EXISTS { GRAPH ${BK} { ?ixe ${IL} ?ixe1 , ?ixe2 . } FILTER(!sameTerm(?ixe1, ?ixe2)) }`,
    `    FILTER NOT EXISTS { GRAPH ${BK} { ?ixl ${IN} ?ixln ; ${IL} ?ixll . } FILTER(!CONTAINS(CONCAT(",", STR(?ixll), ","), CONCAT(",", STR(?ixln), ","))) }`,
    `    FILTER NOT EXISTS { GRAPH ${BK} { ?ixq ${IL} ?ixql ; ${IC} ?ixqc . } BIND(IF(STR(?ixql) = "", 0, (STRLEN(STR(?ixql)) - STRLEN(REPLACE(STR(?ixql), ",", ""))) + 1) AS ?ixqk) FILTER(?ixqk != ?ixqc) }`,
  ];
  return out;
}

/** #1744 — the index's health alone, as a read: one row when the invariant holds, none when it does not (the server's diagnosis). */
/** #1744 — whether the completion marker exists at all, in any state: one row when it does (the marker-keyed guard's key). */
export const cardRefIndexMarkerSparql = () => `SELECT ?ixmk WHERE { GRAPH ${BK} { ${ref(CRI.marker)} ${ref(CRI.complete)} ?ixmk . } } LIMIT 1`;
/** #1769 — every value the completion marker holds (no LIMIT): complete is exactly one xsd:boolean `true`. */
export const cardRefIndexMarkerValuesSparql = () => `SELECT ?ixmk WHERE { GRAPH ${BK} { ${ref(CRI.marker)} ${ref(CRI.complete)} ?ixmk . } }`;
export const cardRefIndexHealthySparql = () => `SELECT ?ixok WHERE {\n${indexInvariantClauses().join('\n')}\n    BIND(true AS ?ixok)\n} LIMIT 1`;

function indexGuardClauses(R) {
  // only a write that ADDS or REMOVES a shortId depends on the index; a plain update maintains it but is not held by it
  if (!R.parts.some((P) => P.remove || P.expectedVersion == null)) return [];
  const IN = ref(CRI.namesShortId), INT = `<http://www.w3.org/2001/XMLSchema#integer>`;
  // #1769 — the MARKER only, never the whole-index invariant: that is a scan of every card (a SHA256 of each stored JSON,
  // the re-aggregation of every coverage node), measured at 31–34 s on the real board's 1,633 cards, inside every create
  // and delete. The whole-index proof is the JS verifier's (core/card-ref-index-verify.mjs), which is strictly stronger
  // and runs before every enforced start, at READY and on its schedule, latching the marker false on a violation — and a
  // false marker refuses here. What this guard alone cannot see between verifications is a coverage node made wrong by a
  // writer that bypassed the compiler; the #1748 write floor refuses such writers at the executor.
  const out = indexMarkerClauses();
  const covs = R.parts.map((P) => ref(CRI.card(P.iri.slice(ENTITY_IRI.length))));
  const notIn = covs.length ? ` FILTER(?ixr NOT IN (${covs.join(', ')}))` : '';
  R.parts.forEach((P, k) => {
    let S = null;
    if (P.remove) {   // the removed card's shortId, from its public identifier
      out.push(`    ${ref(P.iri)} ${ref('https://schema.org/identifier')} ?ixrm${k} .`);
      S = `xsd:integer(?ixrm${k})`.replace('xsd:integer', INT);
    } else if (P.expectedVersion == null) {
      // a create's shortId: a positive safe integer, and the SAME one its public identifier triple carries. Anything else
      // refuses (fail closed): a guard that silently added no namer clause would admit the create unproven
      const sid = JSON.parse(P.json).shortId;
      if (!Number.isSafeInteger(sid) || sid < 1) fail(`an index-guarded create needs an integer shortId (${P.iri})`);
      const idq = P.quads.filter((q) => q[0] === ref(P.iri) && q[1] === ref('https://schema.org/identifier'));
      if (idq.length !== 1 || !new RegExp(`^"${sid}"(\\^\\^.*)?$`).test(idq[0][2])) fail(`an index-guarded create's identifier triple is not its JSON shortId ${sid} (${P.iri})`);
      S = `"${sid}"^^${INT}`;
    }
    if (S) out.push(`    FILTER NOT EXISTS { GRAPH ${BK} { ?ixr ${IN} ?ixrs . } FILTER(?ixrs = ${S})${notIn} }`);
  });
  return out;
}

/**
 * The stored structure a card.write REPLACES for one existing card, as UNION branches binding (s p o): its own triples, its
 * blocker and release-condition children, its checks, the dependsOn back-links, and its list nodes. One definition, used by
 * the delete itself and by the reference-resolve proof (#1744), so what is proved is what is deleted.
 */
function cardStructureBranches(iri, k, [xs, xp, xo] = ['?xs', '?xp', '?xo'], x = 'x') {
  const I = ref(iri);
  const back = (pred, type) => `    { ${xs} ${ref(`${CW.scrum}${pred}`)} ${I} ; ${ref(CW.rdfType)} ${ref(`${CW.scrum}${type}`)} . FILTER(STRSTARTS(STR(${xs}), ${JSON.stringify(`${iri}/`)})) ${xs} ${xp} ${xo} }`;
  return [
    `    { ${I} ${xp} ${xo} BIND(${I} AS ${xs}) }`,
    back('blocks', 'Blocker'),
    back('ofCard', 'ReleaseCondition'),
    `    { ${I} ${ref(`${CW.scrum}hasCheck`)} ${xs} . ${xs} ${xp} ${xo} }`,
    `    { ${xs} ${ref(`${CW.scrum}dependsOn`)} ${I} BIND(${ref(`${CW.scrum}dependsOn`)} AS ${xp}) BIND(${I} AS ${xo}) }`,
    `    { ${I} ?${x}l${k} ?${x}h${k} FILTER(isBlank(?${x}h${k})) ?${x}h${k} ${ref(CW.rdfRest)}* ${xs} . ${xs} ${xp} ${xo} }`,
    // #1787 — the card's attachment nodes, ALL of their triples, whatever they hold: proven owned twice (linked to this card
    // by attachmentOf AND under its /attachment/ prefix, as the post path does). Without this a write deleted only the
    // triples its prior projection named, so a stale or extra attachment fact survived every rewrite (#138 review).
    `    { ${xs} ${ref(`${CW.scrum}attachmentOf`)} ${I} . FILTER(STRSTARTS(STR(${xs}), ${JSON.stringify(`${iri}/attachment/`)})) ${xs} ${xp} ${xo} }`,
  ];
}

/**
 * #1744 D6 — what resolving #N changes in ONE card's projection, from its JSON alone: `add` = the triples projecting it with
 * #N → the new card gives and projecting it with #N unresolved does not; `rem` = the reverse, minus the shared nodes (the
 * unresolved node itself, concepts, commits), which a card write never deletes. Other names resolve identically in both.
 */
const SHARED_SUBJECT_PREFIXES = ['https://scrumboard.local/unresolved/', 'https://scrumboard.local/concept/', 'https://scrumboard.local/commit/'];
// The card projector (cards-graph.mjs cardQuads) REGISTERS itself on load: importing it here would put the oxigraph package
// in server.js's static import graph, which must boot with no npm dependencies (#868). A reference-resolve part compiled
// with no projector loaded is refused, never admitted unproven.
let projectCard = null;
export function registerCardProjector(fn) { projectCard = fn; }
function resolutionDiff(card, N, newId) {
  if (!projectCard) fail('a reference-resolve part needs the card projector (cards-graph.mjs), which is not loaded');
  const proj = (map) => projectCard(card, map).map((q) => q.map((t, j) => cardTerm(t, `resolution[${j}]`)));
  const A = proj(new Map([[Number(N), newId]])), B = proj(new Map());
  const key = (q) => q.join(' ');
  const a = new Set(A.map(key)), b = new Set(B.map(key));
  const shared = (q) => SHARED_SUBJECT_PREFIXES.some((x) => q[0].startsWith(`<${x}`));
  return { add: A.filter((q) => !b.has(key(q))), rem: B.filter((q) => !a.has(key(q)) && !shared(q)) };
}

/**
 * #1744 — a wiki-create's `reference-resolve` parts (contract v1 D6, F4): each is an EXISTING card whose stored JSON is
 * byte-identical to the part's (no semantic edit rides this reason) and whose coverage names the new #N. Its triples are
 * tied to that JSON by an exact diff against the structure the write replaces (D6): every ADDED triple re-points a stored
 * (subject, predicate) edge from the unresolved #N to the new card, and every REMOVED triple, own or child, is such an edge
 * with its resolved twin added. Nothing else may change under this reason (F4).
 */
function referenceResolveClauses(R) {
  const JSONP = ref(`${CW.scrum}entityJson`), IN = ref(CRI.namesShortId), INT = `<http://www.w3.org/2001/XMLSchema#integer>`;
  const NEW = ref(`${ENTITY_IRI}${R.origin.provenance.cardId}`);
  const subject = R.parts.find((P) => P.iri === `${ENTITY_IRI}${R.origin.provenance.cardId}`);
  const N = JSON.parse(subject.json).shortId;
  const UNRES = ref(`https://scrumboard.local/unresolved/${N}`);
  const out = [];
  // the NEW page's own resolver facts (F4, V2-1), still true at commit: every card it points at exists, and every #M it
  // records as unresolved still has no card. A card deleted, or a #M created, between prepare and commit refuses the create.
  const own = subject.iri, UNRES_NS = 'https://scrumboard.local/unresolved/';
  const objs = [...new Set(subject.quads.map((q) => q[2]))];
  for (const [i, o] of objs.entries()) {
    const iri = o.startsWith('<') && o.endsWith('>') ? o.slice(1, -1) : null;
    if (!iri) continue;
    if (iri.startsWith(ENTITY_IRI) && iri !== own && !iri.startsWith(`${own}/`)) out.push(`    FILTER EXISTS { ${o} ${ref(CW.rdfType)} ?rft${i} }`);
    const m = iri.startsWith(UNRES_NS) ? /^(\d+)$/.exec(iri.slice(UNRES_NS.length)) : null;
    if (m) out.push(`    FILTER NOT EXISTS { ?rfu${i} ${ref(CW.rdfType)} ${ref(`${CW.scrum}Card`)} ; ${ref('https://schema.org/identifier')} ?rfi${i} . FILTER(STR(?rfi${i}) = "${m[1]}") }`);
  }
  const NONE = '(<urn:ex:none> <urn:ex:none> <urn:ex:none>)';
  const tuples = (xs) => xs.map((q) => `(${q.join(' ')})`).join(' ') || NONE;
  R.parts.forEach((P, k) => {
    if (P.reason !== 'reference-resolve') return;
    const I = ref(P.iri), COV = ref(CRI.card(P.iri.slice(ENTITY_IRI.length)));
    const values = P.quads.map((q) => `(${q.join(' ')})`).join(' ');
    const diff = resolutionDiff(JSON.parse(P.json), N, R.origin.provenance.cardId);
    // every triple the resolution must add is IN the part (none silently left unresolved)
    const have = new Set(P.quads.map((q) => q.join(' ')));
    for (const q of diff.add) if (!have.has(q.join(' '))) fail(`reference-resolve part ${P.iri} omits the resolved triple ${q.join(' ')}`);
    // and every triple the resolution REMOVES is gone from the part: a stale edge to the unresolved #N may not ride beside
    // its resolved twin (D6: the part IS the projection with #N resolved)
    for (const q of diff.rem) if (have.has(q.join(' '))) fail(`reference-resolve part ${P.iri} keeps the stale unresolved triple ${q.join(' ')}`);
    out.push(
      `    GRAPH ${BK} { ${I} ${JSONP} ?rrj${k} . } FILTER(STR(?rrj${k}) = ${recLit(P.json)})`,
      `    GRAPH ${BK} { ${COV} ${IN} "${N}"^^${INT} . }`,
      // D6 — the part's triples are the projection of its UNCHANGED JSON with #N resolved: the only triples it may add are
      // those that projecting the JSON with #N → the new card gives and projecting it with #N unresolved does not (A − B),
      // and the only stored triples it may drop are the reverse (B − A). Both sets come from the JSON, never from the caller.
      `    FILTER NOT EXISTS { VALUES (?rqs${k} ?rqp${k} ?rqo${k}) { ${values} } FILTER NOT EXISTS { ?rqs${k} ?rqp${k} ?rqo${k} } FILTER NOT EXISTS { VALUES (?ras${k} ?rap${k} ?rao${k}) { ${tuples(diff.add)} } FILTER(sameTerm(?ras${k}, ?rqs${k}) && sameTerm(?rap${k}, ?rqp${k}) && sameTerm(?rao${k}, ?rqo${k})) } }`,
      `    FILTER NOT EXISTS { { ${cardStructureBranches(P.iri, k, [`?res${k}`, `?rep${k}`, `?reo${k}`], 're').join(' UNION ')} } FILTER NOT EXISTS { VALUES (?rvs${k} ?rvp${k} ?rvo${k}) { ${values} } FILTER(sameTerm(?rvs${k}, ?res${k}) && sameTerm(?rvp${k}, ?rep${k}) && sameTerm(?rvo${k}, ?reo${k})) } FILTER NOT EXISTS { VALUES (?rds${k} ?rdp${k} ?rdo${k}) { ${tuples(diff.rem)} } FILTER(sameTerm(?rds${k}, ?res${k}) && sameTerm(?rdp${k}, ?rep${k}) && sameTerm(?rdo${k}, ?reo${k})) } }`,
    );
  });
  return out;
}

/** #1744 — the stored-state half of a done-move's proof (V2-3): see bindDoneMovePlan for the half checked from the parts. */
function doneMoveClauses(R) {
  const JSONP = ref(`${CW.scrum}entityJson`), COLP = ref('https://scrumboard.local/ns#column'), IDP = ref('https://schema.org/identifier');
  const CARD = ref(`${CW.scrum}Card`), TYPE = ref(CW.rdfType), INT = `<http://www.w3.org/2001/XMLSchema#integer>`;
  const subject = R.parts.find((P) => P.reason == null);
  if (!subject) fail('a done-move plan holds a subject part with no reason');
  const sj = JSON.parse(subject.json);
  const at = Number(sj.order);
  const COL = ref(`https://scrumboard.local/column/${encodeURIComponent(sj.column)}`);   // core/jsonld.mjs columnIri
  const sibs = R.parts.filter((P) => P.reason === 'sibling-order');
  const out = [];
  const anchor = R.walk?.anchor;
  if (anchor) out.push(`    ${ref(anchor)} ${ORDER_P} ?wao ; ${IDP} ?was .`);
  sibs.forEach((P, k) => {
    const I = ref(P.iri);
    const j = JSON.parse(P.json);
    const old = priorOrderOf(P);
    // a listed sibling is IN the walk: after the anchor by (order, shortId), when there is one (V2-3: no surplus part)
    if (anchor) out.push(`    FILTER(${old} > ?wao || (${old} = ?wao && ${j.shortId} > ${INT}(?was)))`);
    // the stored JSON is the new JSON with ONLY order and version reverted. bumpCardVersion maps an integer v ≥ 0 to v + 1 and
    // anything else to 1, so a new version of 1 may come from 0, null, or no version key at all (it was appended last): an
    // exact comparison against that closed set, never a looser one
    const candidates = [JSON.stringify({ ...j, order: old, version: j.version - 1 })];
    if (j.version === 1) {
      candidates.push(JSON.stringify({ ...j, order: old, version: null }));
      const { version: _v, ...rest } = j; candidates.push(JSON.stringify({ ...rest, order: old }));
    }
    out.push(`    GRAPH ${BK} { ${I} ${JSONP} ?wsj${k} . } FILTER(STR(?wsj${k}) IN (${[...new Set(candidates)].map(recLit).join(', ')}))`);
    // only its order triple changes
    out.push(`    FILTER NOT EXISTS { VALUES (?wqs${k} ?wqp${k} ?wqo${k}) { ${P.quads.map((q) => `(${q.join(' ')})`).join(' ')} } FILTER NOT EXISTS { ?wqs${k} ?wqp${k} ?wqo${k} } FILTER(!(sameTerm(?wqs${k}, ${I}) && sameTerm(?wqp${k}, ${ORDER_P}) && sameTerm(?wqo${k}, "${j.order}"^^${INT}))) }`);
    // nothing else is dropped: every stored triple of the card's WHOLE replaced structure (own, children such as blockers and
    // checks, back-links, list nodes) the part does not keep is its old order triple (V2-3: no other quad delta)
    out.push(`    FILTER NOT EXISTS { { ${cardStructureBranches(P.iri, k, [`?wes${k}`, `?wep${k}`, `?weo${k}`], 'we').join(' UNION ')} } FILTER NOT EXISTS { VALUES (?wvs${k} ?wvp${k} ?wvo${k}) { ${P.quads.map((q) => `(${q.join(' ')})`).join(' ')} } FILTER(sameTerm(?wvs${k}, ?wes${k}) && sameTerm(?wvp${k}, ?wep${k}) && sameTerm(?wvo${k}, ?weo${k})) } FILTER(!(sameTerm(?wes${k}, ${I}) && sameTerm(?wep${k}, ${ORDER_P}) && sameTerm(?weo${k}, "${old}"^^${INT}))) }`);
  });
  // no card outside the plan sits where the walk would reach: order in [lower, at + m], lower by the anchor
  const top = at + sibs.length;
  const listed = R.parts.map((P) => ref(P.iri)).join(', ');
  let range;
  if (anchor === null) range = `FILTER(?wyo <= ${top})`;
  else if (anchor) {
    range = `FILTER(?wyo <= ${top} && (?wyo > ?wao || (?wyo = ?wao && ${INT}(?wys) > ${INT}(?was))))`;
  } else range = `FILTER(?wyo >= ${at} && ?wyo <= ${top})`;
  out.push(`    FILTER NOT EXISTS { ?wy ${TYPE} ${CARD} ; ${COLP} ${COL} ; ${ORDER_P} ?wyo ; ${IDP} ?wys . FILTER(?wy NOT IN (${listed})) ${range} }`);
  return out;
}

// #1762 S1 — the activity node of part k of a card.write, as triples (contract on #1762 "S1 CONTRACT"). They ride the
// write's own data INSERT, whose template binds only when the write's preconditions hold (?ok): APPLIED commits the change
// and its activity together, and a refused write inserts neither. `?n_at` is the receipt's own NOW().
const SCRUM_NS = 'https://scrumboard.local/ns#', PROV_NS = 'http://www.w3.org/ns/prov#', ACTIVITY_NS = 'https://scrumboard.local/activity/';
const PERSON_NS = 'https://scrumboard.local/person/';
export const changeActivityIri = (opId, k) => `${ACTIVITY_NS}op-${createHash('sha256').update(opId).digest('hex').slice(0, 32)}-${k}`;
// #1762 S1b — the activity names a PERSON: the log-born kinds' actor is the slice's authenticated seat IRI (urn:ex:seat/<key>),
// the same seat as person/<key>; every other actor already is a person IRI.
const activityAgent = (actor) => (actor.startsWith('urn:ex:seat/') ? `${PERSON_NS}${actor.slice('urn:ex:seat/'.length)}` : actor);
function historyActivityQuads(c, P, k) {
  const H = P.history, A = ref(changeActivityIri(c.opId, k)), S = (n) => ref(SCRUM_NS + n), PR = (n) => ref(PROV_NS + n);
  const term = (x) => (x === 'unknown' ? S('unknown') : x === null ? S('none') : null);
  const out = [
    [A, ref(CW.rdfType), PR('Activity')], [A, ref(CW.rdfType), S('ChangeActivity')],
    [A, S('op'), recLit(H.op)], [A, S('entityKind'), recLit(H.entityKind ?? 'card')], [A, PR('used'), ref(P.iri)],
    [A, PR('wasAssociatedWith'), ref(activityAgent(c.actor))], [A, PR('startedAtTime'), '?n_at'],
    [A, S('part'), String(k)], [A, S('recordedBy'), ref(c.opId)],
    [A, S('versionAfter'), H.versionAfter === 'unknown' ? S('unknown') : H.versionAfter],
  ];
  if (H.entityKind != null) return out;   // a collection entity: no card-only facts
  out.push([A, S('holderAtWrite'), H.holder == null ? S('none') : ref(PERSON_NS + encodeURIComponent(H.holder))],
    [A, S('columnAfter'), term(H.columnAfter) ?? recLit(H.columnAfter)]);
  if (H.shortId != null) out.push([A, S('shortId'), recLit(String(H.shortId))]);
  if ('columnBefore' in H) out.push([A, S('columnBefore'), term(H.columnBefore) ?? recLit(H.columnBefore)]);
  return out;
}

function compileCardWrite(c) {
  const digest = recordDigest(c);
  const OP = ref(c.opId);
  const R = c.record;
  const VER = ref(`${NS}ver`), REC = ref(`${NS}recordedBy`), JSONP = ref(`${CW.scrum}entityJson`), CTR = ref(CW.counter);
  const where = [], pre = [], top = [], dBinds = [], del = [], dIns = [], bDel = [], bIns = [];
  const names = new Map();
  const v = (text) => {
    let n = names.get(text);
    if (!n) { n = `r${names.size}`; names.set(text, n); dBinds.push(ok(text, n)); }
    return `?d_${n}`;
  };
  where.push(...dupGuard(OP));

  const branches = [];
  // #1898 — the lines this write ADDS, as rows of one VALUES branch per graph. The WHERE has one solution per stored line it
  // replaces, and a template triple is written once per solution: with a template triple (and its bound values) per NEW line,
  // an edit cost old lines x new lines, 4.1 s for a card naming 237 others. As rows they add: old lines + new lines.
  //
  // A LINE THAT STAYS IS NEVER REMOVED: the rows to remove are the stored lines MINUS the new ones. The engine applies an
  // update solution by solution, in whatever order the solutions come, not every delete before every insert (measured on
  // pyoxigraph 0.5.11: rows inside an OPTIONAL came inserts first, and a line both written and removed was gone). With a
  // template per line every solution wrote everything again, which hid it. The stored JSON is compared by its digest, so that
  // the text is not sent a third time.
  const newRows = [], newBkRows = [], oldRows = [], oldBkRows = [];
  R.parts.forEach((P, k) => {
    const I = ref(P.iri);
    // #1744 — the card's reference-index coverage node is maintained by the COMPILER in this same update, for every part: the
    // old node is deleted (a create clears any orphan; a remove leaves none) and, unless the card is removed, the new one is
    // derived from the part's own version and stored JSON. Callers never send it (cardQuadClass refuses its predicates).
    const COV = ref(CRI.card(P.iri.slice(ENTITY_IRI.length)));
    oldBkRows.push(bkBranch(COV));
    if (!P.remove) {
      const nms = cardNames(JSON.parse(P.json));
      newBkRows.push([COV, ref(CRI.indexedVersion), P.version], [COV, ref(CRI.indexedJsonDigest), recLit(jsonDigest(P.json))],
        [COV, ref(CRI.namesCount), intLit(String(nms.length), 'namesCount')], [COV, ref(CRI.namesSum), intLit(String(nms.reduce((a, b) => a + b, 0)), 'namesSum')],
        [COV, ref(CRI.namesList), recLit(namesListOf(nms))]);
      for (const n of nms) newBkRows.push([COV, ref(CRI.namesShortId), intLit(String(n), 'namesShortId')]);
    }
    if (P.expectedVersion == null) pre.push(...freshSubject(I));
    else {
      pre.push(`    GRAPH ${BK} { ${I} ${VER} ?xv${k} . }`, `    FILTER(?xv${k} = ${P.expectedVersion})`);   // #1638 — the version stamp is bookkeeping
      // #1638 — the card's bookkeeping (ver, recordedBy, entityJson) goes with it: read inside the bk graph, deleted there.
      // #1666 — as one more UNION branch, so its rows ADD; a top-level OPTIONAL per card multiplied them (3^N × the rest).
      oldBkRows.push(P.remove ? bkBranch(I) : `    { GRAPH ${BK} { ${I} ?xbp ?xbo FILTER(!(sameTerm(?xbp, ${JSONP}) && SHA256(STR(?xbo)) = "${jsonDigest(P.json)}")) } BIND(${I} AS ?xbs) }`);
      oldRows.push(...cardStructureBranches(P.iri, k));
      if (P.prior.length) oldRows.push(`    { VALUES (?xs ?xp ?xo) {\n${P.prior.map((q) => `      (${q.join(' ')})`).join('\n')}\n    } }`);
    }
    // #1762 S1 — the time is the receipt's own NOW(), a variable, so that one line stays a template triple
    if (P.history) historyActivityQuads(c, P, k).forEach((t) => (t[2] === '?n_at' ? dIns.push(`  ${v(t[0])} ${v(t[1])} ?n_at .`) : newRows.push(t)));
    if (P.remove) return;
    if (P.importDigest) {
      const IMP = ref(`${P.iri}/import`);
      dIns.push(`  ${v(IMP)} ${ref(CW.rdfType)} ${v(ref(`${CW.scrum}CardImport`))} .`, `  ${v(IMP)} ${ref(`${CW.scrum}sourceDigest`)} ${v(recLit(P.importDigest))} .`);
    }
    newRows.push(...P.quads);
    newBkRows.push([I, VER, P.version], [I, REC, OP], [I, JSONP, recLit(P.json)]);
  });
  // one VALUES block of lines; the bookkeeping ones inside GRAPH <bk>, as every bookkeeping line of an update is
  const linesOf = (rows, x, bk) => {
    const values = `VALUES (?${x}s ?${x}p ?${x}o) {\n${[...new Set(rows.map((q) => `      (${q.join(' ')})`))].join('\n')}\n    }`;
    return bk ? `{ GRAPH ${BK} { ${values} } }` : `{ ${values} }`;
  };
  for (const { old, x, stay, bk } of [{ old: oldRows, x: 'x', stay: newRows, bk: false }, { old: oldBkRows, x: 'xb', stay: newBkRows.filter((q) => q[1] !== JSONP), bk: true }]) {
    if (old.length) branches.push(`    { {\n${old.join('\n    UNION\n')}\n    }${stay.length ? ` MINUS ${linesOf(stay, x, bk)}` : ''} }`);
  }
  for (const { rows, x, bk } of [{ rows: newRows, x: 'xi', bk: false }, { rows: newBkRows, x: 'xn', bk: true }]) {
    if (!rows.length) continue;
    branches.push(`    ${linesOf(rows, x, bk)}`);
    dBinds.push(ok(`?${x}s`, `${x}s`), ok(`?${x}p`, `${x}p`), ok(`?${x}o`, `${x}o`));
    (bk ? bIns : dIns).push(`  ?d_${x}s ?d_${x}p ?d_${x}o .`);
  }
  collectionClauses(R.collections || [], { OP, v, pre, top, branches, dIns, bIns, bDel, dBinds, tag: 'c', history: { c, offset: R.parts.length } });
  for (const A of R.pending || []) {
    pre.push(...freshSubject(ref(A.iri)));
    dIns.push(`  ${v(ref(A.iri))} ${ref(CW.rdfType)} ${v(ref(`${CW.scrum}PendingAnnouncement`))} .`);
    bIns.push(`  ${v(ref(A.iri))} ${JSONP} ${v(recLit(A.json))} .`);   // #1638 — the announcement's entityJson copy is bookkeeping
  }
  if (R.counter) {
    if (R.counter.expected == null) pre.push(`    FILTER NOT EXISTS { GRAPH ${BK} { ${CTR} ${VER} ?xcf } }`);
    else {
      pre.push(`    GRAPH ${BK} { ${CTR} ${VER} ?xc . }`, `    FILTER(?xc = ${R.counter.expected})`);
      dBinds.push(ok('?xc', 'xcOld'));
      bDel.push(`  ${v(CTR)} ${VER} ?d_xcOld .`);
    }
    bIns.push(`  ${v(CTR)} ${VER} ${v(R.counter.next)} .`);
  }
  // #1744 — a wiki-create commit is ALWAYS index-guarded (its parts must be exactly the cards naming the new #N), pins every
  // entity its plan read (the parent and apex chain, F4), and proves each reference-resolve part changes nothing but the
  // edge into the new card
  const wikiCreate = R.origin?.route === WIKI_CREATE_ROUTE;
  if (R.indexGuard === 'marker' && !wikiCreate) {
    // either no completion marker exists at all (the index is not yet backfilled), or the full proof holds; a marker in any
    // other state than complete true keys the proof too, and the proof then refuses
    const g = indexGuardClauses(R);
    if (g.length) pre.push(`    { FILTER NOT EXISTS { GRAPH ${BK} { ${ref(CRI.marker)} ${ref(CRI.complete)} ?ixmk . } } }`, `    UNION`, `    {`, ...g, `    }`);
  } else if (R.indexGuard || wikiCreate) pre.push(...indexGuardClauses(R));
  (R.reads || []).forEach((r, k) => pre.push(`    GRAPH ${BK} { ${ref(r.iri)} ${VER} ?xrd${k} . }`, `    FILTER(?xrd${k} = ${r.version})`));
  if (wikiCreate) pre.push(...referenceResolveClauses(R));
  if (R.origin?.route === 'done-nudge' && R.parts.some((P) => P.reason === 'sibling-order')) pre.push(...doneMoveClauses(R));   // #1744
  if (R.origin) originCommitClauses(c, digest, { OP, v, pre, dBinds, bDel, bIns });   // #1629 s2 — absent, nothing here runs
  pre.push(`    BIND(true AS ?ok)`);
  where.push(`  OPTIONAL {`, ...pre, `  }`);
  where.push(...top);
  if (branches.length) {
    where.push(`  OPTIONAL {`, branches.join('\n    UNION\n'), `  }`);
    dBinds.push(ok('?xs', 'xs'), ok('?xp', 'xp'), ok('?xo', 'xo'));
    del.push(`  ?d_xs ?d_xp ?d_xo .`);
    if (oldBkRows.length || branches.some(isBkBranch)) {   // #1666 — a bk row leaves ?xs unbound and a data row leaves ?xbs unbound: each template skips the other's
      dBinds.push(ok('?xbs', 'xbs'), ok('?xbp', 'xbp'), ok('?xbo', 'xbo'));
      bDel.push(`  ?d_xbs ?d_xbp ?d_xbo .`);
    }
  }
  where.push(`  BIND(IF(BOUND(?ok), ${EX.APPLIED}, ${EX.PRECONDITION_FAILED}) AS ?n_outcome)`);
  where.push(nb(JSON.stringify(digest), 'digest'), nb(ref(c.actor), 'actor'), nb('NOW()', 'at'), nb(ref(R.parts.length ? R.parts[0].iri : (R.collections?.length ? R.collections[0].iri : CW.counter)), 'target0'));
  where.push(...dBinds);
  bDel.unshift(`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s .`);
  bIns.unshift(`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s1 .`,
    `  ${OP} ${EX.outcome} ?n_outcome .`, `  ${OP} ${EX.digest} ?n_digest .`, `  ${OP} ${EX.actor} ?n_actor .`,
    `  ${OP} ${EX.at} ?n_at .`, `  ${OP} ${EX.commitSeq} ?s1 .`, `  ${OP} ${EX.target} ?n_target0 .`);
  const sparql = assemble(del, bDel, dIns, bIns, where);
  const check = staticCheck(sparql, c.opId);
  if (!check.ok) fail(`compiler rejected its own output: ${check.errors.join('; ')}`);
  return { sparql, digest, canonical: c };
}

// ---------- #1629 slice 2: origin.prepare, and the origin-bearing card.write commit ----------
//
// r3 on #1629 (frozen with the rows, card v117). One origin = one business change that owes N announcements:
//   origin.prepare   writes ONE Prepared node: the canonical descriptor and plan, their digests, the identity, and
//                    occurredAt = the executor's NOW(). Nothing else: no allocator, no business quad, no Origin.
//   card.write+origin the commit: the plan's business change, the Origin, N Obligations, N slice-1 reservations, the
//                    allocator advance and `prepared committedBy <op>`, all under the ONE ?ok guard, which also holds the
//                    COMPLETE prepared match (§4 guard 3: byte-equal stored JSON, every field singular, no committedBy).
// The receipt is card.write's, unchanged; its digest binds the origin. Every digest is derived here, never sent.

/** r3 §1: the permanent mutation namespace. Generated once (Python uuid4, 2026-10-20T03:46:33Z); never regenerated. */
export const ORIGIN_NAMESPACE = 'cd807138-eefc-40d2-9a80-525e666e6269';
export const ORIGIN_PART_REASONS = Object.freeze(['reference-resolve', 'sibling-order']);   // #1744 (v1 D6)
/** #1744 — the page create: a NEW card, its counter advance and its reference re-projections, as one origin (slot `wiki`). */
export const WIKI_CREATE_ROUTE = 'wiki-create';
export const ORIGIN_CARD_ROUTES = Object.freeze(['claim', 'release', 'done-nudge', 'wiki']);
export const ORIGIN_AGENT_ROUTES = Object.freeze(['agent-rest', 'agent-retire']);
export const ORIGIN_ROUTES = Object.freeze([...ORIGIN_CARD_ROUTES, ...ORIGIN_AGENT_ROUTES, WIKI_CREATE_ROUTE]);   // #1744
const ORIGIN_SLOT_RE = /^[a-z][a-z0-9-]{0,31}$/;
/** The agent entity IRI for a seat: the rule #1624's agent route uses (server.js:5003 at 429e487). */
export const originAgentIri = (seat) => `https://scrumboard.local/agent/${encodeURIComponent(seat)}`;
const nonEmpty = (v) => typeof v === 'string' && v !== '' && v.isWellFormed();

/** r3 §1: the closed 5-tuple key, a JSON array (never a slash join). Throws ValidationError on any bad field. */
export function originKeyOf(route, subject, requestKey, originActor) {
  if (!ORIGIN_ROUTES.includes(route)) fail(`origin route must be one of ${ORIGIN_ROUTES.join(', ')}`);
  for (const [k, x] of [['subject', subject], ['requestKey', requestKey], ['originActor', originActor]]) {
    if (!nonEmpty(x)) fail(`origin ${k} must be a non-empty well-formed string`);
  }
  return JSON.stringify(['origin-v1', route, subject, requestKey, originActor]);
}
/** UUIDv5 of the origin key under ORIGIN_NAMESPACE (RFC 4122, sha-1). */
export function mutationIdOf(originKey) {
  if (!nonEmpty(originKey)) fail('originKey must be a non-empty well-formed string');
  const ns = Buffer.from(ORIGIN_NAMESPACE.replace(/-/g, ''), 'hex');
  const h = createHash('sha1').update(ns).update(Buffer.from(originKey, 'utf8')).digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}
export const originPrepareOp = (mutationId) => `${ORIGIN_TERMS.PREPARE_OP_PREFIX}${mutationId}`;
export const originCommitOp = (mutationId) => `${ORIGIN_TERMS.COMMIT_OP_PREFIX}${mutationId}`;
export const originDescriptorDigest = (desc) => createHash('sha256').update(`originDescriptorV 1\n${JSON.stringify(desc)}`).digest('hex');
export const originPlanDigest = (plan) => createHash('sha256').update(`originPlanV 1\n${JSON.stringify(plan)}`).digest('hex');

/**
 * r3 §3: the closed descriptor, canonicalized (fixed key order, mentions sorted). `commit` admits the one commit-only
 * member, occurredAt (Q4 option (a)), and returns it beside the descriptor it is projected out of.
 */
export function canonOriginDescriptor(d, { commit = false } = {}) {
  obj(d, ['route', 'subject', 'requestKey', 'originActor', 'mutationId', 'provenance', 'slots', ...(commit ? ['occurredAt'] : [])], 'origin');
  const key = originKeyOf(d.route, d.subject, d.requestKey, d.originActor);
  const mutationId = mutationIdOf(key);
  if (d.mutationId !== mutationId) fail(`origin.mutationId ${JSON.stringify(d.mutationId)} is not the recomputed ${mutationId}`);
  let provenance;
  if (d.route === WIKI_CREATE_ROUTE) {
    // #1744 D2/V2-1 — the subject is the route's slot, the card id is DERIVED from the mutation (so a retry can't mint a
    // second card), the version is 1, and the frozen request digest is bound into the descriptor (and so its digest)
    if (d.subject !== 'wiki') fail('a wiki-create origin has subject "wiki"');
    const p = obj(d.provenance, ['cardId', 'version', 'requestDigest'], 'origin.provenance');
    if (p.cardId !== mutationIdOf(`${mutationId}:card`)) fail(`origin.provenance.cardId must be the derived ${mutationIdOf(`${mutationId}:card`)}`);
    if (p.version !== 1) fail('a wiki-create origin creates its card at version 1');
    if (typeof p.requestDigest !== 'string' || !/^[0-9a-f]{64}$/.test(p.requestDigest)) fail('origin.provenance.requestDigest must be a sha-256 hex digest');
    provenance = { cardId: p.cardId, version: 1, requestDigest: p.requestDigest };
  } else if (ORIGIN_CARD_ROUTES.includes(d.route)) {
    const p = obj(d.provenance, ['cardId', 'version'], 'origin.provenance');
    if (p.cardId !== d.subject) fail('origin.provenance.cardId must equal origin.subject');
    if (!Number.isSafeInteger(p.version) || p.version < 1) fail('origin.provenance.version must be a positive safe integer');
    provenance = { cardId: p.cardId, version: p.version };
  } else {
    const p = obj(d.provenance, ['agent', 'releasedCards'], 'origin.provenance');
    if (p.agent !== d.subject) fail('origin.provenance.agent must equal origin.subject');
    if (!Array.isArray(p.releasedCards) || !p.releasedCards.length) fail('origin.provenance.releasedCards is a non-empty array (zero released means no prepare)');
    if (p.releasedCards.some((x) => !nonEmpty(x))) fail('origin.provenance.releasedCards holds non-empty card ids');
    if (new Set(p.releasedCards).size !== p.releasedCards.length) fail('origin.provenance.releasedCards: a card appears twice');
    provenance = { agent: p.agent, releasedCards: [...p.releasedCards] };
  }
  if (!Array.isArray(d.slots) || !d.slots.length) fail('origin.slots is a non-empty array');
  const slots = d.slots.map((s, k) => {
    const w = `origin.slots[${k}]`;
    obj(s, ['slot', 'author', 'body', 'mentions', 'notify'], w);
    if (typeof s.slot !== 'string' || !ORIGIN_SLOT_RE.test(s.slot)) fail(`${w}.slot must match ${ORIGIN_SLOT_RE}`);
    if (!nonEmpty(s.author)) fail(`${w}.author is required`);
    if (!nonEmpty(s.body)) fail(`${w}.body is required`);
    if (!Array.isArray(s.mentions) || s.mentions.some((m) => typeof m !== 'string' || !m.isWellFormed())) fail(`${w}.mentions must be an array of strings`);
    if (typeof s.notify !== 'boolean') fail(`${w}.notify must be a boolean`);
    return { slot: s.slot, author: s.author, body: s.body, mentions: [...s.mentions].sort(), notify: s.notify };
  });
  if (new Set(slots.map((s) => s.slot)).size !== slots.length) fail('origin.slots: a slot appears twice');
  const descriptor = { route: d.route, subject: d.subject, requestKey: d.requestKey, originActor: d.originActor, mutationId, provenance, slots };
  if (!commit) return { descriptor, key };
  if (!nonEmpty(d.occurredAt) || !/^-?\d{4,}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(d.occurredAt)) fail('origin.occurredAt must be an xsd:dateTime lexical form, copied from readPreparedOrigin');
  return { descriptor, key, occurredAt: d.occurredAt };
}

/** The common fields of an origin intention (r3 §3 correction 3): people and evidence absent or empty, the actor frozen. */
function originCommon(descriptor, { actor, evidence, people }, opId, wantOp) {
  if (people.length) fail('an origin intention carries no people (Person effects would bypass planDigest)');
  if (evidence.length) fail('an origin intention carries no evidence');
  if (actor !== `${PERSON_IRI}${descriptor.originActor}`) fail(`actor must be ${PERSON_IRI}${descriptor.originActor}, the person of origin.originActor`);
  if (opId !== wantOp) fail(`opId must be ${wantOp}`);
}

/**
 * r3 §3 route-shape binding, STRUCTURAL: the descriptor's identity and provenance tie to the plan's parts. Plus g3, the
 * canonical-plan refusal: on an agent route, no released card's NEW quads may keep a claimedBy edge, to anyone.
 */
function bindOriginPlan(descriptor, plan) {
  if (plan.pending) fail('an origin plan carries no K4 pending announcement');
  if (descriptor.route === WIKI_CREATE_ROUTE) return bindWikiCreatePlan(descriptor, plan);
  if (plan.reads?.length) fail('only a wiki-create origin plan carries reads');
  if (plan.parts.some((p) => p.reason != null && p.reason !== 'sibling-order')) fail('a reference-resolve part rides a wiki-create origin only');
  if (descriptor.route === 'done-nudge' && plan.parts.length > 1) return bindDoneMovePlan(descriptor, plan);   // #1744
  if (plan.walk) fail('only a done-move origin plan carries a walk');
  if (plan.counter != null) fail('an origin plan carries no counter');
  const live = (p, w) => {
    if (p.remove) fail(`${w}: an origin plan removes nothing`);
    if (p.expectedVersion == null) fail(`${w}: an origin plan updates an existing entity (an expectedVersion), never creates one`);
  };
  if (ORIGIN_CARD_ROUTES.includes(descriptor.route)) {
    if (plan.parts.length !== 1) fail('a card-route origin plan holds exactly one card part');
    if (plan.collections?.length) fail('a card-route origin plan holds no collections');
    const [P] = plan.parts;
    live(P, 'parts[0]');
    if (P.iri !== `${ENTITY_IRI}${descriptor.subject}`) fail(`the card part must be ${ENTITY_IRI}${descriptor.subject}`);
    if (Number(P.version) !== descriptor.provenance.version) fail('origin.provenance.version must equal the card part\'s new version');
    return;
  }
  const C = plan.collections ?? [];
  if (C.length !== 1 || C[0].collection !== 'agents' || C[0].iri !== originAgentIri(descriptor.subject)) fail(`an agent-route origin plan holds exactly one collection part: the agents entity ${originAgentIri(descriptor.subject)}`);
  live(C[0], 'collections[0]');
  const want = descriptor.provenance.releasedCards.map((id) => `${ENTITY_IRI}${id}`);
  if (plan.parts.length !== want.length || plan.parts.some((p, k) => p.iri !== want[k])) fail('the card parts must be exactly origin.provenance.releasedCards, in that order');
  const claimed = ref(`${CW.scrum}claimedBy`);
  plan.parts.forEach((p, k) => {
    live(p, `parts[${k}]`);
    if (p.quads.some(([s, pr]) => s === ref(p.iri) && pr === claimed)) fail(`g3: released card ${p.iri} keeps a claimedBy edge`);
  });
}

/**
 * #1744 — a wiki-create plan (contract v1 D4–D6, v2 V2-1): exactly ONE create part, the derived card at version 1, whose JSON
 * names that id and the frozen shortId N; the counter advances exactly N → N+1; every other part is an EXISTING card riding as
 * `reference-resolve` (its JSON unchanged and its only edge changes into the new card: checked by the compiler against the
 * stored state, at commit); nothing is removed; no collections. The index guard is forced for this route at commit.
 */
function bindWikiCreatePlan(descriptor, plan) {
  if (plan.collections?.length) fail('a wiki-create plan holds no collections');
  const subject = `${ENTITY_IRI}${descriptor.provenance.cardId}`;
  const S = plan.parts.filter((p) => p.iri === subject);
  if (S.length !== 1) fail(`a wiki-create plan holds exactly one part for the derived card ${subject}`);
  const [P] = S;
  if (P.remove || P.expectedVersion != null || P.version !== '1') fail('the wiki-create subject part is a create at version 1');
  if (P.reason != null) fail('the wiki-create subject part carries no reason');
  let card;
  try { card = JSON.parse(P.json); } catch { fail('the wiki-create subject part carries card JSON'); }
  if (card.id !== descriptor.provenance.cardId || card.version !== 1 || !Number.isSafeInteger(card.shortId) || card.shortId < 1) fail('the wiki-create card JSON must carry the derived id, version 1 and a shortId');
  const N = String(card.shortId);
  if (!plan.counter || plan.counter.expected !== N || plan.counter.next !== String(card.shortId + 1)) fail(`a wiki-create plan advances the counter exactly ${N} → ${card.shortId + 1}`);
  for (const [k, p] of plan.parts.entries()) {
    if (p.iri === subject) continue;
    if (p.remove || p.expectedVersion == null) fail(`parts[${k}]: a wiki-create plan creates only its own card and removes nothing`);
    if (p.reason !== 'reference-resolve') fail(`parts[${k}]: every other part of a wiki-create plan rides as reference-resolve`);
  }
}

/** #1744 — the old order a sibling part's PRIOR quads give (the stored JSON comparison at commit proves it), or null. */
const ORDER_P = `<https://scrumboard.local/ns#order>`;
function priorOrderOf(P) {
  const q = (P.prior || []).find(([s, pr]) => s === ref(P.iri) && pr === ORDER_P);
  const m = q && /^"(-?\d+)"\^\^<http:\/\/www\.w3\.org\/2001\/XMLSchema#integer>$/.exec(q[2]);
  return m ? Number(m[1]) : null;
}
/**
 * #1744 (V2-3, F1) — a done-move's plan: the subject (into done at order `at`) plus its shifted siblings, each a
 * `sibling-order` part. Checked here from the parts alone: every sibling is an existing card staying in the subject's
 * column, its old order (from its prior quads) and shortId give the walk order (order asc, shortId asc), the new orders
 * are exactly at+1 … at+m in that order, and each old order is at most its new order − 1 (no gap was jumped). The rest is
 * proved against the STORED state at commit (doneMoveClauses): each sibling's stored JSON is its new JSON with only order and
 * version reverted, only its order triple changes, and no unlisted card sits where the walk would have reached.
 */
function bindDoneMovePlan(descriptor, plan) {
  if (plan.counter != null) fail('an origin plan carries no counter');
  if (plan.collections?.length) fail('a card-route origin plan holds no collections');
  const subject = `${ENTITY_IRI}${descriptor.subject}`;
  const S = plan.parts.filter((p) => p.iri === subject);
  if (S.length !== 1) fail(`a done-move plan holds exactly one part for its subject ${subject}`);
  const [P] = S;
  if (P.remove || P.expectedVersion == null) fail('the done-move subject is an existing card');
  if (P.reason != null) fail('the done-move subject part carries no reason');
  if (Number(P.version) !== descriptor.provenance.version) fail('origin.provenance.version must equal the card part\'s new version');
  const sj = JSON.parse(P.json);
  const at = Number(sj.order);
  if (!Number.isSafeInteger(at)) fail('the done-move subject has an integer order');
  const sibs = plan.parts.filter((p) => p.iri !== subject).map((p, k) => {
    if (p.remove || p.expectedVersion == null) fail(`sibling ${k}: a done-move shifts existing cards only`);
    if (p.reason !== 'sibling-order') fail(`sibling ${k}: every other part of a done-move rides as sibling-order`);
    const j = JSON.parse(p.json);
    if (j.column !== sj.column) fail(`sibling ${p.iri} is not in the subject's column`);
    const old = priorOrderOf(p);
    if (old == null) fail(`sibling ${p.iri}: its prior state carries no order`);
    if (!Number.isSafeInteger(j.order) || !Number.isSafeInteger(j.shortId)) fail(`sibling ${p.iri}: an integer order and shortId`);
    return { p, old, now: j.order, shortId: j.shortId };
  }).sort((a, b) => (a.old - b.old) || (a.shortId - b.shortId));
  const unanchored = plan.walk == null || plan.walk.anchor === undefined;
  sibs.forEach((x, k) => {
    // V2-3 — no surplus part: an unanchored walk starts at `at`, so a card below it is not in the walk (an anchored walk's
    // lower bound is the anchor's stored position, checked at commit by doneMoveClauses)
    if (unanchored && x.old < at) fail(`sibling ${x.p.iri} (order ${x.old}) is below the walk's start ${at}: it does not shift`);
    if (x.now !== at + k + 1) fail(`the walk gives sibling ${x.p.iri} order ${at + k + 1}, not ${x.now}`);
    if (x.old > x.now - 1) fail(`sibling ${x.p.iri} was past a gap (order ${x.old}): it does not shift`);
  });
}

/** A plan canonicalized by canonCardWrite itself, with pending and origin refused (r3 §3). */
function canonOriginPlan(plan) {
  obj(plan, ['parts', 'counter', 'collections', 'reads', 'walk'], 'plan');
  return canonCardWrite({ parts: plan.parts ?? [], counter: plan.counter, collections: plan.collections, reads: plan.reads, walk: plan.walk }, { origin: true });
}

/**
 * A STORED origin plan re-admitted (review v122): the reader's twin of canonOriginPlan + bindOriginPlan. The stored plan
 * holds canonical term strings, which canonCardWrite does not take as input, so this checks that form directly: exact
 * keys, canonical integers, sorted unique quads each owned by its part, parts in iri order, then the route binding.
 */
export function admitStoredOriginPlan(descriptor, plan) {
  const keys = (x, want, opt, w) => {
    if (!x || typeof x !== 'object' || Array.isArray(x)) fail(`${w} is an object`);
    const k = Object.keys(x);
    if (want.some((n) => !k.includes(n)) || k.some((n) => !want.includes(n) && !opt.includes(n))) fail(`${w} has keys ${JSON.stringify(k)}`);
  };
  const int = (s, w) => { if (typeof s !== 'string' || canonInteger(s) !== s || s.startsWith('-')) fail(`${w} is not a canonical integer`); };
  // a stored term is canonical only if the FORWARD rules (cardTerm) reproduce it byte for byte from its own parse
  const LIT = /^"((?:[^"\\]|\\.)*)"(?:@([^"]+)|\^\^<([^<>]*)>)?$/;
  const parseTerm = (t) => {
    if (t.startsWith('<') && t.endsWith('>')) return { type: 'uri', value: t.slice(1, -1) };
    const m = LIT.exec(t);
    if (!m) return null;
    let value;
    try { value = JSON.parse(`"${m[1]}"`); } catch { return null; }
    return { type: 'literal', value, ...(m[2] != null ? { lang: m[2] } : {}), ...(m[3] != null ? { datatype: m[3] } : {}) };
  };
  const isTerm = (t) => {
    if (typeof t !== 'string') return false;
    const p = parseTerm(t);
    if (!p) return false;
    try { return cardTerm(p, 'stored term') === t; } catch (e) { if (e instanceof ValidationError) return false; throw e; }
  };
  const quads = (list, w, each) => {
    if (!Array.isArray(list)) fail(`${w} is an array`);
    list.forEach((q, n) => {
      if (!Array.isArray(q) || q.length !== 3 || q.some((t) => !isTerm(t))) fail(`${w}[${n}] is three canonical terms`);
      if (n && !(list[n - 1].join(' ') < q.join(' '))) fail(`${w}[${n}] is out of canonical order`);
      each(q, `${w}[${n}]`);
    });
  };
  const versions = (p, w) => {
    int(p.version, `${w}.version`);
    if (p.expectedVersion === null && descriptor.route === WIKI_CREATE_ROUTE) { rStr(p.json, `${w}.json`); return; }   // #1744 — its create
    int(p.expectedVersion, `${w}.expectedVersion`);
    if (BigInt(p.version) <= BigInt(p.expectedVersion)) fail(`${w}.version must be above expectedVersion`);
    rStr(p.json, `${w}.json`);
  };
  const ordered = (list, w) => list.forEach((p, k) => { if (k && !(list[k - 1].iri < p.iri)) fail(`${w}[${k}] is out of iri order`); });
  keys(plan, ['parts', 'counter'], ['collections', 'reads', 'walk'], 'plan');
  if (plan.walk != null) { keys(plan.walk, [], ['anchor'], 'plan.walk'); if (plan.walk.anchor != null) checkIri(plan.walk.anchor, 'plan.walk.anchor'); }
  if (plan.counter != null) { keys(plan.counter, ['expected', 'next'], [], 'plan.counter'); int(plan.counter.expected, 'plan.counter.expected'); int(plan.counter.next, 'plan.counter.next'); }
  if (plan.reads != null) { if (!Array.isArray(plan.reads) || !plan.reads.length) fail('plan.reads, when present, is a non-empty array'); plan.reads.forEach((r, k) => { keys(r, ['iri', 'version'], [], `plan.reads[${k}]`); checkIri(r.iri, `plan.reads[${k}].iri`); int(r.version, `plan.reads[${k}].version`); if (k && !(plan.reads[k - 1].iri < r.iri)) fail(`plan.reads[${k}] is out of iri order`); }); }
  if (!Array.isArray(plan.parts)) fail('plan.parts is an array');
  plan.parts.forEach((p, k) => {
    const w = `plan.parts[${k}]`;
    keys(p, ['iri', 'expectedVersion', 'version', 'quads', 'prior', 'json'], ['reason', 'history'], w);
    if (p.reason != null && !ORIGIN_PART_REASONS.includes(p.reason)) fail(`${w}.reason is not a known part reason`);
    // #1762 S1 — a stored part's activity facts are admitted only in their own canonical form (as every other field is)
    if (p.history != null && JSON.stringify(canonCardHistory(p.history, `${w}.history`, false)) !== JSON.stringify(p.history)) fail(`${w}.history is not its own canonical form`);
    const iri = checkIri(p.iri, `${w}.iri`), id = iri.slice(ENTITY_IRI.length);
    if (!iri.startsWith(ENTITY_IRI) || !/^[A-Za-z0-9-]{1,64}$/.test(id)) fail(`${w}.iri must be ${ENTITY_IRI}<card id>`);
    versions(p, w);
    quads(p.quads, `${w}.quads`, (t, wq) => cardQuadClass(t, iri, id, wq));
    if (!p.quads.some(([s, pr]) => s === ref(iri) && pr === ref(CW.rdfType))) fail(`${w}.quads must type the card`);
    quads(p.prior, `${w}.prior`, (t, wq) => { if (cardQuadClass(t, iri, id, wq) === 'shared') fail(`${wq}: a shared node is never deleted by a card write`); });
  });
  ordered(plan.parts, 'plan.parts');
  if (plan.collections != null) {
    if (!Array.isArray(plan.collections) || !plan.collections.length) fail('plan.collections, when present, is a non-empty array');
    plan.collections.forEach((p, k) => {
      const w = `plan.collections[${k}]`;
      keys(p, ['collection', 'iri', 'expectedVersion', 'version', 'quads', 'prior', 'json'], ['unique', 'requires', 'history'], w);
      // #1762 S1 (review 131) — a stored collection part's activity facts are admitted only in their own canonical form
      if (p.history != null && JSON.stringify(canonEntityHistory(p.history, `${w}.history`, false)) !== JSON.stringify(p.history)) fail(`${w}.history is not its own canonical form`);
      if (typeof p.collection !== 'string' || !COLL_KEY_RE.test(p.collection)) fail(`${w}.collection must name a collection`);
      const iri = checkIri(p.iri, `${w}.iri`);
      versions(p, w);
      const own = (t, wq) => {
        if (t[0] !== ref(iri) && !t[0].startsWith(`<${iri}/list/`)) fail(`${wq}: subject ${t[0]} is not ${ref(iri)}`);
        if (CW_RESERVED_PREDICATES.has(unref(t[1])) || unref(t[1]) === `${CW.scrum}inCollection`) fail(`${wq}: ${t[1]} is written by the compiler`);
      };
      quads(p.quads, `${w}.quads`, own);
      quads(p.prior, `${w}.prior`, own);
      const iriTerm = (t, wt) => { if (!isTerm(t) || unref(t) == null) fail(`${wt} is an IRI term`); };
      if (p.unique != null) {
        if (!Array.isArray(p.unique) || !p.unique.length) fail(`${w}.unique, when present, is a non-empty array`);
        p.unique.forEach((u, n) => {
          keys(u, ['all'], [], `${w}.unique[${n}]`);
          if (!Array.isArray(u.all) || !u.all.length) fail(`${w}.unique[${n}].all is a non-empty array`);
          u.all.forEach((a, j) => {
            keys(a, ['predicate', 'value'], [], `${w}.unique[${n}].all[${j}]`);
            iriTerm(a.predicate, `${w}.unique[${n}].all[${j}].predicate`);
            if (!isTerm(a.value)) fail(`${w}.unique[${n}].all[${j}].value is a canonical term`);
          });
        });
      }
      if (p.requires != null) {
        if (!Array.isArray(p.requires) || !p.requires.length) fail(`${w}.requires, when present, is a non-empty array`);
        p.requires.forEach((r, n) => { iriTerm(r, `${w}.requires[${n}]`); if (n && !(p.requires[n - 1] < r)) fail(`${w}.requires[${n}] is out of order`); });
      }
    });
    ordered(plan.collections, 'plan.collections');
  }
  bindOriginPlan(descriptor, plan);
  // rebuilt in canonCardWrite's own key order, so a caller comparing its JSON to the stored bytes refuses a reordering
  const cardPart = (p) => ({ iri: p.iri, expectedVersion: p.expectedVersion, version: p.version, quads: p.quads, prior: p.prior, json: p.json, ...(p.reason != null ? { reason: p.reason } : {}), ...(p.history != null ? { history: p.history } : {}) });   // #1762 S1
  const collPart = (p) => ({ collection: p.collection, iri: p.iri, expectedVersion: p.expectedVersion, version: p.version, quads: p.quads, prior: p.prior, json: p.json,
    ...(p.unique ? { unique: p.unique.map((u) => ({ all: u.all.map((a) => ({ predicate: a.predicate, value: a.value })) })) } : {}), ...(p.requires ? { requires: p.requires } : {}), ...(p.history != null ? { history: p.history } : {}) });   // #1762 S1
  return { parts: plan.parts.map(cardPart), counter: plan.counter, ...(plan.collections ? { collections: plan.collections.map(collPart) } : {}), ...(plan.reads ? { reads: plan.reads.map((r) => ({ iri: r.iri, version: r.version })) } : {}), ...(plan.walk ? { walk: { ...plan.walk } } : {}) };
}

function canonOriginPrepare(i, common) {
  const { descriptor } = canonOriginDescriptor(i.origin);
  const plan = canonOriginPlan(i.plan);
  bindOriginPlan(descriptor, plan);
  originCommon(descriptor, common, common.opId, originPrepareOp(descriptor.mutationId));
  return { origin: descriptor, plan };
}

function canonOriginCommit(i, record, common) {
  if (record.pending) fail('origin and pending are mutually exclusive on a card.write');
  const { descriptor, occurredAt } = canonOriginDescriptor(i.origin, { commit: true });
  bindOriginPlan(descriptor, record);
  originCommon(descriptor, common, common.opId, originCommitOp(descriptor.mutationId));
  return originCommitRecord(descriptor, record, occurredAt);
}
/** The canonical record of an origin commit: the plan's own fields, then the origin (descriptor + occurredAt). */
const originCommitRecord = (descriptor, plan, occurredAt) => ({ parts: plan.parts, counter: plan.counter, ...(plan.collections?.length ? { collections: plan.collections } : {}), ...(plan.reads?.length ? { reads: plan.reads } : {}), ...(plan.walk ? { walk: plan.walk } : {}), origin: { ...descriptor, occurredAt } });
/** The plan half of an origin commit's record: what planDigest binds. */
const originPlanOf = (record) => ({ parts: record.parts, counter: record.counter, ...(record.collections?.length ? { collections: record.collections } : {}), ...(record.reads?.length ? { reads: record.reads } : {}), ...(record.walk ? { walk: record.walk } : {}) });

/**
 * r3 §2a.5a: the digest of the origin commit RECONSTRUCTED from stored canonical parts — the descriptor, the plan and the
 * Prepared occurredAt, the derived op and the frozen actor — with card.write's own digest function. A reader compares a
 * stored receipt digest to THIS, never to another stored string.
 */
export function originCommitDigest(descriptor, plan, occurredAt) {
  return recordDigest({ kind: 'card.write', opId: originCommitOp(descriptor.mutationId), actor: `${PERSON_IRI}${descriptor.originActor}`, evidence: [], record: originCommitRecord(descriptor, plan, occurredAt) });
}

const strLit = (s) => recLit(s);
const XSD_STRING = `<${XSD}string>`, XSD_DATETIME = `<${XSD}dateTime>`;
/** An exact plain string literal equal to `want` (no language tag, no other datatype). */
const plainEq = (x, want) => `    FILTER(isLiteral(${x}) && DATATYPE(${x}) = ${XSD_STRING} && LANG(${x}) = "" && STR(${x}) = ${strLit(want)})`;

function compileOriginPrepare(c) {
  const digest = recordDigest(c);
  const OP = ref(c.opId);
  const { origin: D, plan } = c.record;
  const T = ORIGIN_TERMS;
  const PREP = T.preparedSubject(D.mutationId);
  const where = [], pre = [], top = [], dBinds = [], del = [], dIns = [], bDel = [], bIns = [];
  const names = new Map();
  const v = (text) => {
    let n = names.get(text);
    if (!n) { n = `r${names.size}`; names.set(text, n); dBinds.push(ok(text, n)); }
    return `?d_${n}`;
  };
  where.push(...dupGuard(OP));
  pre.push(`    FILTER NOT EXISTS { ${inEither(`${PREP} ?xq_p ?xq_o`)} }`);   // Prepared absent (one per mutationId)
  // #1747 R1 — and no Origin: a native Origin follows its Prepared node, so one without it is an IMPORTED origin, which is
  // settled history and is never prepared again
  pre.push(`    FILTER NOT EXISTS { ${inEither(`${T.originSubject(D.mutationId)} ?xq_op ?xq_oo`)} }`);
  bIns.push(
    `  ${v(PREP)} a ${v(T.Prepared)} .`,
    `  ${v(PREP)} ${T.mutationId} ${v(strLit(D.mutationId))} .`,
    `  ${v(PREP)} ${T.originKeyJson} ${v(strLit(originKeyOf(D.route, D.subject, D.requestKey, D.originActor)))} .`,
    `  ${v(PREP)} ${T.route} ${v(strLit(D.route))} .`,
    `  ${v(PREP)} ${T.originActor} ${v(strLit(D.originActor))} .`,
    `  ${v(PREP)} ${T.descriptorJson} ${v(strLit(JSON.stringify(D)))} .`,
    `  ${v(PREP)} ${T.descriptorDigest} ${v(strLit(originDescriptorDigest(D)))} .`,
    `  ${v(PREP)} ${T.planJson} ${v(strLit(JSON.stringify(plan)))} .`,
    `  ${v(PREP)} ${T.planDigest} ${v(strLit(originPlanDigest(plan)))} .`,
    `  ${v(PREP)} ${T.occurredAt} ${v('?n_at')} .`,   // r3 §0 A: the prepare update's own NOW()
  );
  pre.push(`    BIND(true AS ?ok)`);
  where.push(`  OPTIONAL {`, ...pre, `  }`);
  where.push(...top);
  where.push(`  BIND(IF(BOUND(?ok), ${EX.APPLIED}, ${EX.PRECONDITION_FAILED}) AS ?n_outcome)`);
  where.push(nb(JSON.stringify(digest), 'digest'), nb(ref(c.actor), 'actor'), nb('NOW()', 'at'), nb(PREP, 'target0'));
  where.push(...dBinds);
  bDel.unshift(`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s .`);
  bIns.unshift(`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s1 .`,
    `  ${OP} ${EX.outcome} ?n_outcome .`, `  ${OP} ${EX.digest} ?n_digest .`, `  ${OP} ${EX.actor} ?n_actor .`,
    `  ${OP} ${EX.at} ?n_at .`, `  ${OP} ${EX.commitSeq} ?s1 .`, `  ${OP} ${EX.target} ?n_target0 .`);
  const sparql = assemble(del, bDel, dIns, bIns, where);
  const check = staticCheck(sparql, c.opId);
  if (!check.ok) fail(`compiler rejected its own output: ${check.errors.join('; ')}`);
  return { sparql, digest, canonical: c };
}

/**
 * The origin half of an origin commit, added to compileCardWrite's ONE update (r3 §4). Guards go into `pre` (the same
 * ?ok as every business guard); effects into the bookkeeping templates through `v` (ok-guarded).
 */
function originCommitClauses(c, digest, { OP, v, pre, dBinds, bDel, bIns }) {
  const R = c.record;
  const { occurredAt, ...D } = R.origin;
  const plan = originPlanOf(R);
  const T = ORIGIN_TERMS;
  const mid = D.mutationId;
  const PREP = T.preparedSubject(mid), ORIG = T.originSubject(mid);
  const N = D.slots.length;
  // guard 3 — the COMPLETE Prepared shape (§2a.7): typed, every field exactly once, byte-equal to THIS commit, uncommitted
  const fields = [['mutationId', 'xq_m', mid], ['originKeyJson', 'xq_k', originKeyOf(D.route, D.subject, D.requestKey, D.originActor)],
    ['route', 'xq_r', D.route], ['originActor', 'xq_a', D.originActor], ['descriptorJson', 'xq_d', JSON.stringify(D)],
    ['descriptorDigest', 'xq_dd', originDescriptorDigest(D)], ['planJson', 'xq_p', JSON.stringify(plan)], ['planDigest', 'xq_pd', originPlanDigest(plan)]];
  pre.push(`    GRAPH ${BK} { ${PREP} a ${T.Prepared} ; ${[...fields.map(([p, x]) => `${T[p]} ?${x}`), `${T.occurredAt} ?xq_o`].join(' ; ')} . }`);
  for (const [, x, want] of fields) pre.push(plainEq(`?${x}`, want));
  // Q4: the copied occurredAt equals the ONE stored xsd:dateTime, as its lexical form — no normalization, no clock
  pre.push(`    FILTER(isLiteral(?xq_o) && DATATYPE(?xq_o) = ${XSD_DATETIME} && STR(?xq_o) = ${strLit(occurredAt)})`);
  for (const [p, x] of [...fields.map(([p, x]) => [p, x]), ['occurredAt', 'xq_o']]) {
    pre.push(`    FILTER NOT EXISTS { GRAPH ${BK} { ${PREP} ${T[p]} ?${x}2 FILTER(!sameTerm(?${x}2, ?${x})) } }`);
  }
  pre.push(`    FILTER NOT EXISTS { GRAPH ${BK} { ${PREP} ${T.committedBy} ?xq_cb } }`);
  // closed shape, as the reader holds it: one rdf:type and no predicate outside the nine fields
  pre.push(`    FILTER NOT EXISTS { GRAPH ${BK} { ${PREP} a ?xq_t2 FILTER(!sameTerm(?xq_t2, ${T.Prepared})) } }`);
  pre.push(`    FILTER NOT EXISTS { GRAPH ${BK} { ${PREP} ?xq_x ?xq_y FILTER(?xq_x NOT IN (${[ref(CW.rdfType), ...fields.map(([p]) => T[p]), T.occurredAt].join(', ')})) } }`);
  // guard 3a — the agent routes' executor pre-state guards against the actual domain graph (g1 held, g2 complete)
  if (ORIGIN_AGENT_ROUTES.includes(D.route)) {
    const HOLDER = ref(`${PERSON_IRI}${D.subject}`), CLAIMED = ref(`${CW.scrum}claimedBy`);
    for (const P of R.parts) pre.push(`    ${ref(P.iri)} ${CLAIMED} ${HOLDER} .`);   // g1
    pre.push(`    FILTER NOT EXISTS { ?xq_h ${CLAIMED} ${HOLDER} ; ${ref(CW.rdfType)} ${ref(`${CW.scrum}Card`)} . FILTER(?xq_h NOT IN (${R.parts.map((P) => ref(P.iri)).join(', ')})) }`);   // g2
  }
  // guard 4 — origin absence: no Origin and no Obligation subject for any slot
  pre.push(`    FILTER NOT EXISTS { ${inEither(`${ORIG} ?xq_op ?xq_oo`)} }`);
  D.slots.forEach((s, k) => pre.push(`    FILTER NOT EXISTS { ${inEither(`${T.obligationSubject(mid, s.slot)} ?xq_bp${k} ?xq_bo${k}`)} }`));
  // #1629 s3 G-P — nothing may already sit at a slot's derived post IRI or at its deterministic publication op, in either
  // graph, as subject or object: a post written first at that postId would otherwise be reserved beside, not refused.
  // (Origin clauses only: a standalone postseq.reserve is unchanged.)
  D.slots.forEach((s, k) => {
    for (const [x, iri] of [['xg_p', ref(`${ENTITY_IRI}${announcePostId(mid, s.slot)}`)], ['xg_o', ref(announceOpIdFor(mid, s.slot))]]) {
      pre.push(`    FILTER NOT EXISTS { ${inEither(`${iri} ?${x}a${k} ?${x}b${k}`)} }`, `    FILTER NOT EXISTS { ${inEither(`?${x}c${k} ?${x}d${k} ${iri}`)} }`);
    }
  });
  // guards 5 and 6, and the reservations + allocator advance: the slice-1 clauses, unchanged (variables tagged `o`)
  const items = D.slots.map((s) => ({
    mode: 'announcement', mutationId: mid, slot: s.slot, postId: announcePostId(mid, s.slot),
    draft: canonAnnouncementDraft({ body: s.body, author: s.author, originActor: D.originActor, occurredAt, mentions: s.mentions, notify: s.notify }),
  }));
  allocationClauses({ items, N, OP, digest, v, pre, dBinds, bDel, bIns, t: 'o' });
  // the Origin, its Obligations, and the prepared link
  bIns.push(
    `  ${v(ORIG)} a ${v(T.Origin)} .`,
    `  ${v(ORIG)} ${T.mutationId} ${v(strLit(mid))} .`,
    `  ${v(ORIG)} ${T.originKeyJson} ${v(strLit(fields[1][2]))} .`,
    `  ${v(ORIG)} ${T.descriptorDigest} ${v(strLit(originDescriptorDigest(D)))} .`,
    `  ${v(ORIG)} ${T.planDigest} ${v(strLit(originPlanDigest(plan)))} .`,
    `  ${v(ORIG)} ${T.committedAt} ${v('?n_at')} .`,
    `  ${v(ORIG)} ${T.commitOp} ${v(OP)} .`,
    `  ${v(ORIG)} ${T.slotCount} ${v(psqSafeInt(N))} .`,
  );
  const provenanceJson = JSON.stringify(D.provenance);
  D.slots.forEach((s, k) => {
    const OB = T.obligationSubject(mid, s.slot);
    bIns.push(
      `  ${v(OB)} a ${v(T.Obligation)} .`,
      `  ${v(OB)} ${T.obligationId} ${v(strLit(`${mid}:${s.slot}`))} .`,
      `  ${v(OB)} ${T.mutationId} ${v(strLit(mid))} .`,
      `  ${v(OB)} ${T.slot} ${v(strLit(s.slot))} .`,
      `  ${v(OB)} ${T.index} ${v(psqSafeInt(k))} .`,
      `  ${v(OB)} ${T.status} ${v(strLit('pending'))} .`,
      `  ${v(OB)} ${T.mode} ${v(strLit('publisher'))} .`,
      `  ${v(OB)} ${T.provenanceJson} ${v(strLit(provenanceJson))} .`,
      `  ${v(OB)} ${T.reservation} ${v(POSTSEQ_TERMS.reservation(items[k].postId))} .`,
    );
  });
  bIns.push(`  ${v(PREP)} ${T.committedBy} ${v(OP)} .`);
}

// ---------- #1624: entity.put kind 'collection' — mutable small-kind entities in ONE guarded update ----------
//
// The K13 families that the document guarded with its write lock (procedures and their versions, runs, models,
// predicates, kinds, agents and their prompts): REST stages a locked write and commits the touched entities here, the
// same transaction shape as #1598's card.write (review 08:37Z: reuse that machinery through the single allowlisted
// entity.put). Each part is one entity of one collection:
//   GUARD   every part together: its `urn:ex:ver` equals expectedVersion (or its subject is fresh for a create), and
//           every declared UNIQUE value (e.g. a model key, a predicate name, a procedure + version number) is held by no
//           OTHER member of that collection. One stale or colliding part means nothing lands.
//   DELETE  each update/remove part's own subject (its projection is subject-only: measured for every family here) and
//           its prior quads.
//   INSERT  the projection, `scrum:inCollection "<key>"`, `urn:ex:ver`, `entityJson` and recordedBy.
// A quad whose subject is not the part's own IRI is refused: no part can write into another entity.

const COLL_KEY_RE = /^[a-z][A-Za-z0-9]{0,40}$/;

function canonCollectionWrite(e) {
  obj(e, ['kind', 'parts'], 'entity');
  if (!Array.isArray(e.parts) || !e.parts.length) fail('entity.parts is a non-empty array');
  const parts = e.parts.map((x, k) => {
    const w = `entity.parts[${k}]`;
    obj(x, ['collection', 'iri', 'expectedVersion', 'version', 'quads', 'prior', 'json', 'remove', 'unique', 'requires', 'history'], w);
    if (typeof x.collection !== 'string' || !COLL_KEY_RE.test(x.collection)) fail(`${w}.collection must name a collection`);
    const history = x.history == null ? null : canonEntityHistory(x.history, `${w}.history`, x.remove === true);   // #1762 S1
    const iri = checkIri(x.iri, `${w}.iri`);
    const own = (list, label) => {
      if (!Array.isArray(list)) fail(`${w}.${label} must be an array`);
      const out = list.map((q, n) => {
        if (!Array.isArray(q) || q.length !== 3) fail(`${w}.${label}[${n}] is [s, p, o]`);
        const t = q.map((term, j) => cardTerm(term, `${w}.${label}[${n}][${j}]`));
        // the entity's own subject, or a cell of a list it owns (`<iri>/list/…`, named by the server, see collections-unit)
        if (t[0] !== ref(iri) && !t[0].startsWith(`<${iri}/list/`)) fail(`${w}.${label}[${n}]: subject ${t[0]} is not ${ref(iri)}`);
        if (CW_RESERVED_PREDICATES.has(unref(t[1])) || unref(t[1]) === `${CW.scrum}inCollection`) fail(`${w}.${label}[${n}]: ${t[1]} is written by the compiler`);
        return t;
      });
      return [...new Map(out.map((t) => [t.join(' '), t])).values()].sort((a, b) => (a.join(' ') < b.join(' ') ? -1 : 1));
    };
    if (x.remove === true) {
      if (x.quads != null || x.json != null || x.version != null || x.unique != null || x.requires != null) fail(`${w}: a remove part carries no quads, json, version, unique or requires`);
      return { collection: x.collection, iri, remove: true, expectedVersion: intLit(x.expectedVersion, `${w}.expectedVersion`), prior: own(x.prior ?? [], 'prior'), ...(history ? { history } : {}) };
    }
    if (x.remove != null && x.remove !== false) fail(`${w}.remove must be true or absent`);
    const expectedVersion = x.expectedVersion == null ? null : intLit(x.expectedVersion, `${w}.expectedVersion`);
    const version = intLit(x.version, `${w}.version`);
    if (expectedVersion != null && BigInt(version) <= BigInt(expectedVersion)) fail(`${w}.version must be above expectedVersion`);
    // A unique entry is one {predicate, value} or a conjunction {all: [{predicate, value}, …]} (a procedure version is
    // unique by its procedure AND its number, not by either alone).
    const pair = (u, w2) => { obj(u, ['predicate', 'value'], w2); return { predicate: ref(checkIri(u.predicate, `${w2}.predicate`)), value: cardTerm(u.value, `${w2}.value`) }; };
    const unique = (x.unique ?? []).map((u, n) => {
      const w2 = `${w}.unique[${n}]`;
      if (u && Array.isArray(u.all)) {
        obj(u, ['all'], w2);
        if (!u.all.length) fail(`${w2}.all is a non-empty array`);
        return { all: u.all.map((a, j) => pair(a, `${w2}.all[${j}]`)) };
      }
      return { all: [pair(u, w2)] };
    });
    // A reference this write SETS: the subject it names must exist in the graph when the update runs (a concurrent
    // delete makes the write PRECONDITION_FAILED instead of leaving a dangling link). Never a lock on the target.
    if (x.requires != null && !Array.isArray(x.requires)) fail(`${w}.requires must be an array`);
    const requires = [...new Set((x.requires ?? []).map((r, n) => ref(checkIri(r, `${w}.requires[${n}]`))))].sort();
    return { collection: x.collection, iri, expectedVersion, version, quads: own(x.quads, 'quads'),
      prior: expectedVersion == null ? (x.prior == null || (Array.isArray(x.prior) && !x.prior.length) ? [] : fail(`${w}.prior: a create has no prior state`)) : own(x.prior ?? [], 'prior'),
      json: rStr(x.json, `${w}.json`), ...(unique.length ? { unique } : {}), ...(requires.length ? { requires } : {}), ...(history ? { history } : {}) };
  }).sort((a, b) => (a.iri < b.iri ? -1 : 1));
  if (new Set(parts.map((p) => p.iri)).size !== parts.length) fail('entity.parts: an entity appears in two parts');
  if (parts.some((p) => p.history) && !parts.every((p) => p.history)) fail('entity.parts: history must be on every part or on none');   // #1762 S1 — fail closed
  return { kind: 'collection', parts };
}

// #1666 — one update part's bookkeeping triples, as a branch of the deletion UNION (shared ?xbs ?xbp ?xbo).
const bkBranch = (I) => `    { GRAPH ${BK} { ${I} ?xbp ?xbo } BIND(${I} AS ?xbs) }`;
const isBkBranch = (b) => b.endsWith(' AS ?xbs) }');

/**
 * The clauses one set of collection parts contributes to an update: guards into `pre`, deletion branches into
 * `branches`, inserts into `dIns` (through `v`, the update's ?d_ binder). Shared by entity.put kind 'collection' and by
 * card.write's `collections` (a write that touches cards AND a collection entity is still ONE guarded update).
 */
function collectionClauses(parts, { OP, v, pre, top, branches, dIns, bIns, bDel, dBinds, tag, history = null }) {
  const VER = ref(`${NS}ver`), REC = ref(`${NS}recordedBy`), JSONP = ref(`${CW.scrum}entityJson`), INC = ref(`${CW.scrum}inCollection`);
  parts.forEach((P, k) => {
    const I = ref(P.iri), KEY = recLit(P.collection);
    if (P.expectedVersion == null) pre.push(...freshSubject(I));
    else {
      pre.push(`    GRAPH ${BK} { ${I} ${VER} ?xcv${tag}${k} . }`, `    ${I} ${INC} ${KEY} .`, `    FILTER(?xcv${tag}${k} = ${P.expectedVersion})`);   // #1638 — ver is bookkeeping
      // #1638 — the entity's bookkeeping (ver, recordedBy, entityJson) is deleted from the bk graph with its domain triples
      branches.push(bkBranch(I));   // #1666 — a UNION branch, never a top-level OPTIONAL (rows add, not multiply)
      branches.push(`    { ${I} ?xp ?xo BIND(${I} AS ?xs) }`);
      if (P.prior.length) branches.push(`    { VALUES (?xs ?xp ?xo) {\n${P.prior.map((q) => `      (${q.join(' ')})`).join('\n')}\n    } }`);
    }
    for (const U of P.unique || []) pre.push(`    FILTER NOT EXISTS { ?xu ${INC} ${KEY} ; ${U.all.map((a) => `${a.predicate} ${a.value}`).join(' ; ')} . FILTER(?xu != ${I}) }`);
    (P.requires || []).forEach((T, j) => pre.push(`    FILTER EXISTS { ${T} ?xrp${tag}${k}_${j} ?xro${tag}${k}_${j} }`));
    if (P.history && history) historyActivityQuads(history.c, P, history.offset + k).forEach((t) => dIns.push(`  ${v(t[0])} ${v(t[1])} ${t[2] === '?n_at' ? '?n_at' : v(t[2])} .`));   // #1762 S1
    if (P.remove) return;
    for (const [s, p, o] of P.quads) dIns.push(`  ${v(s)} ${v(p)} ${v(o)} .`);
    dIns.push(`  ${v(I)} ${INC} ${v(KEY)} .`);
    bIns.push(`  ${v(I)} ${VER} ${v(P.version)} .`, `  ${v(I)} ${REC} ${v(OP)} .`, `  ${v(I)} ${JSONP} ${v(recLit(P.json))} .`);
  });
}

function compileCollectionWrite(c) {
  const digest = recordDigest(c);
  const OP = ref(c.opId);
  const R = c.record.entity;
  const where = [], pre = [], top = [], dBinds = [], del = [], dIns = [], bDel = [], bIns = [], branches = [];
  const names = new Map();
  const v = (text) => {
    let n = names.get(text);
    if (!n) { n = `r${names.size}`; names.set(text, n); dBinds.push(ok(text, n)); }
    return `?d_${n}`;
  };
  where.push(...dupGuard(OP));
  collectionClauses(R.parts, { OP, v, pre, top, branches, dIns, bIns, bDel, dBinds, tag: 'c', history: { c, offset: 0 } });
  pre.push(`    BIND(true AS ?ok)`);
  where.push(`  OPTIONAL {`, ...pre, `  }`);
  where.push(...top);
  if (branches.length) {
    where.push(`  OPTIONAL {`, branches.join('\n    UNION\n'), `  }`);
    dBinds.push(ok('?xs', 'xs'), ok('?xp', 'xp'), ok('?xo', 'xo'));
    del.push(`  ?d_xs ?d_xp ?d_xo .`);
    if (branches.some(isBkBranch)) {   // #1666 — a bk row leaves ?xs unbound and a data row leaves ?xbs unbound: each template skips the other's
      dBinds.push(ok('?xbs', 'xbs'), ok('?xbp', 'xbp'), ok('?xbo', 'xbo'));
      bDel.push(`  ?d_xbs ?d_xbp ?d_xbo .`);
    }
  }
  where.push(`  BIND(IF(BOUND(?ok), ${EX.APPLIED}, ${EX.PRECONDITION_FAILED}) AS ?n_outcome)`);
  where.push(nb(JSON.stringify(digest), 'digest'), nb(ref(c.actor), 'actor'), nb('NOW()', 'at'), nb(ref(R.parts[0].iri), 'target0'));
  where.push(...dBinds);
  bDel.unshift(`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s .`);
  bIns.unshift(`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s1 .`,
    `  ${OP} ${EX.outcome} ?n_outcome .`, `  ${OP} ${EX.digest} ?n_digest .`, `  ${OP} ${EX.actor} ?n_actor .`,
    `  ${OP} ${EX.at} ?n_at .`, `  ${OP} ${EX.commitSeq} ?s1 .`, `  ${OP} ${EX.target} ?n_target0 .`);
  const sparql = assemble(del, bDel, dIns, bIns, where);
  const check = staticCheck(sparql, c.opId);
  if (!check.ok) fail(`compiler rejected its own output: ${check.errors.join('; ')}`);
  return { sparql, digest, canonical: c };
}

// ---------- #1562: LangGraph checkpoint-saver kinds ----------
//
// Five kinds — lg.put, lg.putWrites, lg.deleteThread, lg.runTransition, lg.reap — that
// compile through the SAME three-category template as the kinds above and are
// read back by the SAME staticCheck: a top-level duplicate guard, a commit-marker
// bump and a receipt bound whenever the guard passes, and every DOMAIN template
// triple carrying a ?d_ variable that is IF(BOUND(?ok), x, ?u).
//
// The PRECONDITION of every lg kind is the thread generation (deleteThread
// bumps it); put and putWrites also refuse a checkpoint deleteThread tombstoned
// (an old run's config); lg.runTransition also needs the branch head and status;
// lg.reap needs a tombstoned parent. The
// process-fact transition (design v0.2 §1) is computed in ?x_ helper bindings
// and then passed through the ?ok guard like every other domain value: the guard
// is necessary for a domain triple, and the transition may further leave a ?x_
// value unbound so its triple is skipped.
//
// The compiler, not the caller, mints every IRI and encodes every caller string
// (percent-encoding for identifiers, base64 for opaque payloads), so a literal in
// the update text is always inside [A-Za-z0-9+/=%._~!*'()-] and can never carry
// SPARQL syntax that the static checker would have to parse around.

export const LG_KINDS = Object.freeze(['lg.put', 'lg.putWrites', 'lg.deleteThread', 'lg.runTransition', 'lg.reap']);
/**
 * #1629 slice 1 — the postseq.reserve primitive: ONE compiler-owned guarded executor update that reserves N consecutive
 * numbers for an ordered batch of derived postIds (ordinary + announcement modes share the allocator). Compiles through
 * the SAME three-category discipline as every other kind: a top-level duplicate guard, a commit-marker bump, a receipt
 * bound whenever the guard passes, and EVERY DOMAIN template triple carrying a `?d_` (ok-guarded). The allocator and
 * reservations live in the bookkeeping graph, classified by the shared POSTSEQ_TERMS vocabulary (core/graph-vocab.mjs).
 */
export const POSTSEQ_RESERVE_KIND = 'postseq.reserve';
export const POSTSEQ_KINDS = Object.freeze([POSTSEQ_RESERVE_KIND]);
/** WRITES_IDX_MAP of @langchain/langgraph-checkpoint 1.1.5, pinned (a special write's idx is its channel's). */
export const LG_SPECIAL_IDX = Object.freeze({ __error__: -1, __scheduled__: -2, __interrupt__: -3, __resume__: -4 });
const LG_FIELDS = {
  'lg.put': ['scope', 'thread', 'ns', 'gen', 'cid', 'parentCid', 'step', 'payloadType', 'payload', 'metaType', 'metadata', 'meta', 'channelVersions', 'blobs'],
  'lg.putWrites': ['scope', 'thread', 'ns', 'gen', 'cid', 'taskId', 'resumer', 'writes'],
  'lg.deleteThread': ['scope', 'thread', 'gen'],
  'lg.runTransition': ['scope', 'thread', 'ns', 'gen', 'cid', 'to'],
  'lg.reap': ['scope', 'thread', 'ns', 'gen', 'cid', 'parentCid'],
};
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const SAFE_LIT_RE = /^[A-Za-z0-9+/=%._~!*'()-]*$/;
const SCOPE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const enc = encodeURIComponent;

const str = (v, what) => (typeof v === 'string' ? v : fail(`${what}: string required`));
const optStr = (v, what) => (v == null ? null : str(v, what));
const b64 = (v, what) => (typeof v === 'string' && B64_RE.test(v) ? v : fail(`${what}: base64 string required`));
/** Any safe integer, negative allowed (steps start at -1, special write idx are negative). */
const sint = (v, what) => {
  const s = typeof v === 'number' ? (Number.isSafeInteger(v) ? String(v) : fail(`${what}: unsafe integer`)) : v;
  if (typeof s !== 'string') fail(`${what}: integer required`);
  return canonInteger(s);
};
const optSint = (v, what) => (v == null ? null : sint(v, what));
const byKey = (k) => (a, b) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0);

/** IRI minting for the saver's records. Exported so reads use the identical spelling. */
export const lgMint = Object.freeze({
  scope: (scope) => `${LG_NS}${scope}`,
  thread: (scope, tid) => `${LG_NS}${scope}/thr/${enc(tid)}`,
  ns: (scope, tid, ns) => `${LG_NS}${scope}/thr/${enc(tid)}/ns:${enc(ns)}`,
  cp: (scope, tid, ns, cid) => `${lgMint.ns(scope, tid, ns)}/cp/${enc(cid)}`,
  write: (scope, tid, ns, cid, task, idx) => `${lgMint.cp(scope, tid, ns, cid)}/w/${enc(task)}/${idx}`,
  blob: (scope, tid, ns, ch, ver) => `${lgMint.ns(scope, tid, ns)}/blob/${enc(ch)}/${enc(ver)}`,
  branch: (scope, tid, ns, cid) => `${lgMint.ns(scope, tid, ns)}/branch/${enc(cid)}`,
});

function canonicalizeLg(i) {
  for (const k of Object.keys(i)) if (!['kind', 'opId', 'actor', 'lg'].includes(k)) fail(`unknown field ${k} for kind ${i.kind}`);
  const opId = checkIri(i.opId, 'opId');
  if (!opId.startsWith(`${NS}op/`)) fail(`opId must be under ${NS}op/`);
  const actor = checkIri(i.actor, 'actor');
  const g = i.lg || {};
  for (const k of Object.keys(g)) if (!LG_FIELDS[i.kind].includes(k)) fail(`unknown field lg.${k} for kind ${i.kind}`);
  const scope = str(g.scope, 'lg.scope');
  if (!SCOPE_RE.test(scope)) fail('lg.scope must match [A-Za-z0-9_-]{1,64}');
  const out = { scope, thread: str(g.thread, 'lg.thread'), gen: intLit(g.gen, 'lg.gen') };
  if (i.kind !== 'lg.deleteThread') {
    out.ns = str(g.ns, 'lg.ns');
    out.cid = str(g.cid, 'lg.cid');
    if (out.cid === '') fail('lg.cid must be non-empty');
  }
  if (i.kind === 'lg.put') {
    out.parentCid = optStr(g.parentCid, 'lg.parentCid');
    out.step = optSint(g.step, 'lg.step');
    out.payloadType = str(g.payloadType, 'lg.payloadType');
    out.payload = b64(g.payload, 'lg.payload');
    out.metaType = str(g.metaType, 'lg.metaType');
    out.metadata = b64(g.metadata, 'lg.metadata');
    out.meta = (g.meta || []).map((m, k) => ({ key: str(m?.key, `lg.meta[${k}].key`), value: b64(m?.value, `lg.meta[${k}].value`) })).sort(byKey('key'));
    if (new Set(out.meta.map((m) => m.key)).size !== out.meta.length) fail('duplicate metadata key');
    out.channelVersions = (g.channelVersions || []).map((v, k) => ({ channel: str(v?.channel, `lg.channelVersions[${k}].channel`), version: str(v?.version, `lg.channelVersions[${k}].version`) })).sort(byKey('channel'));
    if (new Set(out.channelVersions.map((v) => v.channel)).size !== out.channelVersions.length) fail('duplicate channel in channelVersions');
    out.blobs = (g.blobs || []).map((b, k) => ({
      channel: str(b?.channel, `lg.blobs[${k}].channel`), version: str(b?.version, `lg.blobs[${k}].version`),
      type: str(b?.type, `lg.blobs[${k}].type`), value: b64(b?.value ?? '', `lg.blobs[${k}].value`),
    })).sort(byKey('channel'));
    if (new Set(out.blobs.map((b) => b.channel)).size !== out.blobs.length) fail('duplicate channel in blobs');
  } else if (i.kind === 'lg.putWrites') {
    out.taskId = str(g.taskId, 'lg.taskId');
    out.resumer = optStr(g.resumer, 'lg.resumer');
    if (!Array.isArray(g.writes) || g.writes.length === 0) fail('lg.writes: at least one write');
    out.writes = g.writes.map((w, k) => {
      const channel = str(w?.channel, `lg.writes[${k}].channel`);
      const idx = sint(w?.idx, `lg.writes[${k}].idx`);
      const special = LG_SPECIAL_IDX[channel];
      if (special !== undefined ? idx !== String(special) : idx.startsWith('-')) fail(`lg.writes[${k}].idx ${idx} does not match channel ${channel}`);
      return { idx, channel, type: str(w?.type, `lg.writes[${k}].type`), value: b64(w?.value ?? '', `lg.writes[${k}].value`), assignee: optStr(w?.assignee, `lg.writes[${k}].assignee`) };
    });
    if (new Set(out.writes.map((w) => w.idx)).size !== out.writes.length) fail('duplicate write idx in one batch');
  } else if (i.kind === 'lg.runTransition') {
    if (!['done', 'failed'].includes(g.to)) fail('lg.to must be done or failed');
    out.to = g.to;
  } else if (i.kind === 'lg.reap') {
    out.parentCid = str(g.parentCid, 'lg.parentCid');
    if (out.parentCid === '') fail('lg.parentCid must be non-empty');
  }
  return { kind: i.kind, opId, actor, evidence: [], targets: [], newAssertion: null, authority: null, grant: null, rule: null, lg: out };
}

function digestLg(c) {
  const body = createHash('sha256').update(JSON.stringify(c.lg)).digest('hex');
  const lines = [`digestV ${DIGEST_V}`, `canonV ${CANON_V}`, `kind ${c.kind}`, `opId ${ref(c.opId)}`, `actor ${ref(c.actor)}`, `lg ${body}`];
  return createHash('sha256').update(lines.join('\n') + '\n').digest('hex');
}

/** A caller string as a SPARQL literal: percent-encoded, so always inside SAFE_LIT_RE. */
const elit = (s) => `"${enc(s)}"`;
const blit = (s) => {
  if (!SAFE_LIT_RE.test(s)) fail('internal: unsafe literal');
  return `"${s}"`;
};

function compileLg(c, digest) {
  const g = c.lg;
  const OP = ref(c.opId);
  const SCOPE = ref(lgMint.scope(g.scope));
  const THR = ref(lgMint.thread(g.scope, g.thread));
  const where = [];
  const pre = [];
  const xs = [];
  const dBinds = [];
  const del = [];
  const ins = [];
  const D = (name, expr) => { dBinds.push(ok(expr, name)); return `?d_${name}`; };
  const T = (list, s, p, o) => list.push(`  ${s} ${p} ${o} .`);

  where.push(...dupGuard(OP));
  D('op', OP);

  // precondition: the thread generation the caller read (deleteThread bumps it). This is the
  // write FENCE against deleteThread: it sits in the same WHERE as the write, so the executor
  // evaluates it atomically with it, and every domain triple is gated on ?ok — an lg.* write
  // that lands after the generation moved is PRECONDITION_FAILED and writes nothing
  // (tests/langgraph-saver-fences.test.mjs).
  //
  // The generation a caller reads is the CURRENT one, so it cannot fence an OLD run that reads
  // it after the delete. That run's config still names its old checkpoint id, and deleteThread
  // tombstones every checkpoint it removes (<cp> lg:deletedInGen g). So, also in this WHERE:
  // a put whose PARENT, or a putWrites whose CHECKPOINT, is tombstoned and not live again is
  // refused (PRECONDITION_FAILED). A checkpoint that is neither live nor tombstoned is still
  // accepted for putWrites: that is writes-before-put (async durability).
  const tomb = (X) => `    FILTER NOT EXISTS { ${X} ${LG.deletedInGen} ?x_tg_any . FILTER NOT EXISTS { ${X} ${LG.inThread} ${THR} } }`;
  if (g.gen === '0') pre.push(`    FILTER NOT EXISTS { ${THR} ${LG.gen} ?x_anyGen }`);
  else pre.push(`    ${THR} ${LG.gen} ?x_g .`, `    FILTER(?x_g = ${g.gen})`);

  const common = () => ({ thr: D('thr', THR), scope: D('scope', SCOPE), tid: D('tid', elit(g.thread)) });

  if (c.kind === 'lg.deleteThread') {
    pre.push(`    OPTIONAL { ?x_n ${LG.inThread} ${THR} . ?x_n ?x_p ?x_o }`);
    T(del, D('n', '?x_n'), D('p', '?x_p'), D('o', '?x_o'));
    // tombstone every checkpoint removed here with the generation it belonged to
    xs.push(`  BIND(IF(EXISTS { ?x_n a ${LG.Checkpoint} }, ?x_n, ?u) AS ?x_tc)`);
    T(ins, D('tc', '?x_tc'), LG.deletedInGen, D('tg', g.gen));
    const thr = D('thr', THR);
    if (g.gen !== '0') T(del, thr, LG.gen, D('og', '?x_g'));
    T(ins, thr, LG.gen, D('ng', String(Number(g.gen) + 1)));
  } else if (c.kind === 'lg.reap') {
    // after a put was refused because its parent is tombstoned: that put's checkpoint can never be
    // stored, so tombstone it too (a later putWrites for it is then refused) and remove any of its
    // writes that were accepted as writes-before-put in the meantime
    const C = ref(lgMint.cp(g.scope, g.thread, g.ns, g.cid));
    const P = ref(lgMint.cp(g.scope, g.thread, g.ns, g.parentCid));
    pre.push(`    ${P} ${LG.deletedInGen} ?x_ptg .`, `    FILTER NOT EXISTS { ${P} ${LG.inThread} ${THR} }`, `    FILTER NOT EXISTS { ${C} ${LG.inThread} ${THR} }`);
    pre.push(`    OPTIONAL { ?x_w ${LG.checkpoint} ${C} . ?x_w ${LG.inThread} ${THR} . ?x_w ?x_wp ?x_wo }`);
    T(del, D('w', '?x_w'), D('wp', '?x_wp'), D('wo', '?x_wo'));
    T(ins, D('c', C), LG.deletedInGen, D('ptg', '?x_ptg'));
  } else if (c.kind === 'lg.runTransition') {
    const C = ref(lgMint.cp(g.scope, g.thread, g.ns, g.cid));
    pre.push(`    ${C} ${LG.branch} ?x_b .`, `    ?x_b ${LG.headId} ${elit(g.cid)} .`, `    ?x_b ${LG.status} ?x_st .`,
      `    FILTER(?x_st = ${LG.running} || ?x_st = ${LG.resumed})`);
    const b = D('b', '?x_b');
    T(del, b, LG.status, D('ost', '?x_st'));
    T(ins, b, LG.status, D('to', LG[g.to]));
  } else if (c.kind === 'lg.put') {
    const C = ref(lgMint.cp(g.scope, g.thread, g.ns, g.cid));
    const CID = elit(g.cid);
    const NEWB = ref(lgMint.branch(g.scope, g.thread, g.ns, g.cid));
    // branch: extend the parent's branch only if the parent is that branch's head; otherwise this is a fork
    if (g.parentCid != null) {
      const P = ref(lgMint.cp(g.scope, g.thread, g.ns, g.parentCid));
      pre.push(tomb(P)); // an OLD run's config: its parent was removed by deleteThread
      xs.push(`  OPTIONAL { ${P} ${LG.branch} ?x_pb . ?x_pb ${LG.headId} ?x_pbh }`);
      xs.push(`  BIND(IF(COALESCE(?x_pbh = ${elit(g.parentCid)}, false), ?x_pb, ${NEWB}) AS ?x_b)`);
    } else xs.push(`  BIND(${NEWB} AS ?x_b)`);
    xs.push(`  BIND(?x_b = ${NEWB} AS ?x_isNew)`);
    for (const [p, v] of [['status', 'st'], ['head', 'oh'], ['headId', 'ohid'], ['asOfStep', 'oas'], ['incarnation', 'oinc'], ['waitingAt', 'owat'], ['waitingOn', 'owon']]) {
      xs.push(`  OPTIONAL { ?x_b ${LG[p]} ?x_${v} }`);
    }
    // interrupt writes that reached the store BEFORE this put (async durability)
    xs.push(`  OPTIONAL { SELECT (COUNT(?x_iw) AS ?x_ic) (MIN(?x_ia0) AS ?x_ia) WHERE { ?x_iw ${LG.checkpoint} ${C} . ?x_iw ${LG.idx} -3 . OPTIONAL { ?x_iw ${LG.assignee} ?x_ia0 } } }`);
    // transition table (v0.2 #1): a put NEVER clears WAITING; done/failed are terminal for an
    // incarnation, so a put that extends a finished branch opens the next incarnation
    xs.push(`  BIND(COALESCE(?x_st = ${LG.waiting}, false) AS ?x_ww)`);
    xs.push(`  BIND(COALESCE(?x_st = ${LG.done} || ?x_st = ${LG.failed}, false) AS ?x_wt)`);
    xs.push(`  BIND(COALESCE(?x_ic > 0, false) AS ?x_ci)`);
    xs.push(`  BIND(IF(?x_ww, ${LG.waiting}, IF(?x_ci, ${LG.waiting}, ${LG.running})) AS ?x_nst)`);
    xs.push(`  BIND(IF(?x_isNew || ?x_wt, COALESCE(?x_oinc + 1, 1), ?x_oinc) AS ?x_ninc)`);
    xs.push(`  BIND(IF(?x_ww, ?x_owat, IF(?x_ci, ${CID}, ?u)) AS ?x_nwat)`);
    xs.push(`  BIND(IF(?x_ww, ?x_owon, IF(?x_ci, ?x_ia, ?u)) AS ?x_nwon)`);
    for (let k = 0; k < g.blobs.length; k++) {
      const B = ref(lgMint.blob(g.scope, g.thread, g.ns, g.blobs[k].channel, g.blobs[k].version));
      xs.push(`  BIND(IF(EXISTS { ${B} ${LG.blobType} ?x_z${k} }, ?u, ${B}) AS ?x_bl${k})`);
    }

    const { thr, scope, tid } = common();
    const nsl = D('ns', elit(g.ns));
    const cp = D('c', C);
    const cid = D('cid', CID);
    const b = D('b', '?x_b');
    const step = g.step != null ? D('step', g.step) : null;
    // checkpoint node
    T(ins, cp, 'a', D('Checkpoint', LG.Checkpoint));
    T(ins, cp, LG.inScope, scope); T(ins, cp, LG.inThread, thr); T(ins, cp, LG.thread, tid); T(ins, cp, LG.ns, nsl);
    T(ins, cp, LG.checkpointId, cid);
    if (g.parentCid != null) {
      T(ins, cp, LG.parentId, D('pcid', elit(g.parentCid)));
      T(ins, cp, LG.parent, D('par', ref(lgMint.cp(g.scope, g.thread, g.ns, g.parentCid))));
    }
    if (step) T(ins, cp, LG.step, step);
    T(ins, cp, LG.payloadType, D('pt', elit(g.payloadType)));
    T(ins, cp, LG.payload, D('pv', blit(g.payload)));
    T(ins, cp, LG.metaType, D('mt', elit(g.metaType)));
    T(ins, cp, LG.metadata, D('mv', blit(g.metadata)));
    T(ins, cp, LG.branch, b);
    g.meta.forEach((m, k) => T(ins, cp, lgMetaPredicate(m.key), D(`m${k}`, blit(m.value))));
    g.channelVersions.forEach((v, k) => T(ins, cp, LG.usesBlob, D(`ub${k}`, ref(lgMint.blob(g.scope, g.thread, g.ns, v.channel, v.version)))));
    // blobs: insert-if-absent (a channel+version is immutable once written)
    g.blobs.forEach((bl, k) => {
      const n = D(`bl${k}`, `?x_bl${k}`);
      T(ins, n, 'a', D(`Blob${k}`, LG.Blob)); T(ins, n, LG.inScope, scope); T(ins, n, LG.inThread, thr);
      T(ins, n, LG.channel, D(`blch${k}`, elit(bl.channel))); T(ins, n, LG.version, D(`blv${k}`, elit(bl.version)));
      T(ins, n, LG.blobType, D(`blt${k}`, elit(bl.type))); T(ins, n, LG.blobValue, D(`blval${k}`, blit(bl.value)));
    });
    // branch (process) node
    const nst = D('nst', '?x_nst'); const ninc = D('ninc', '?x_ninc'); const nwat = D('nwat', '?x_nwat'); const nwon = D('nwon', '?x_nwon');
    T(del, b, LG.status, D('ost', '?x_st')); T(del, b, LG.head, D('oh', '?x_oh')); T(del, b, LG.headId, D('ohid', '?x_ohid'));
    T(del, b, LG.asOfStep, D('oas', '?x_oas')); T(del, b, LG.incarnation, D('oinc', '?x_oinc'));
    T(del, b, LG.waitingAt, D('owat', '?x_owat')); T(del, b, LG.waitingOn, D('owon', '?x_owon'));
    T(ins, b, 'a', D('Branch', LG.Branch)); T(ins, b, LG.inScope, scope); T(ins, b, LG.inThread, thr); T(ins, b, LG.thread, tid); T(ins, b, LG.ns, nsl);
    T(ins, b, LG.status, nst); T(ins, b, LG.head, cp); T(ins, b, LG.headId, cid); if (step) T(ins, b, LG.asOfStep, step);
    T(ins, b, LG.incarnation, ninc); T(ins, b, LG.waitingAt, nwat); T(ins, b, LG.waitingOn, nwon);
  } else if (c.kind === 'lg.putWrites') {
    const C = ref(lgMint.cp(g.scope, g.thread, g.ns, g.cid));
    const CID = elit(g.cid);
    const allSpecial = g.writes.every((w) => w.idx.startsWith('-'));
    const hasInt = g.writes.some((w) => w.channel === '__interrupt__');
    const hasRes = g.writes.some((w) => w.channel === '__resume__');
    const hasErr = g.writes.some((w) => w.channel === '__error__');
    pre.push(tomb(C)); // an OLD run's config: its checkpoint was removed by deleteThread
    const { thr, scope, tid } = common();
    const nsl = D('ns', elit(g.ns));
    const cp = D('c', C);
    const cid = D('cid', CID);
    const task = D('task', elit(g.taskId));
    g.writes.forEach((w, k) => {
      const W = ref(lgMint.write(g.scope, g.thread, g.ns, g.cid, g.taskId, w.idx));
      let n;
      if (allSpecial) {
        // replace: the (task, idx) node's mutable fields are deleted and re-inserted
        n = D(`w${k}`, W);
        for (const [p, v] of [['valueType', 'ovt'], ['value', 'ovv'], ['assignee', 'oas'], ['resumer', 'ors']]) {
          xs.push(`  OPTIONAL { ${W} ${LG[p]} ?x_${v}${k} }`);
          T(del, n, LG[p], D(`${v}${k}`, `?x_${v}${k}`));
        }
      } else {
        // insert-if-absent
        xs.push(`  BIND(IF(EXISTS { ${W} ${LG.idx} ?x_z${k} }, ?u, ${W}) AS ?x_w${k})`);
        n = D(`w${k}`, `?x_w${k}`);
      }
      T(ins, n, 'a', D(`Write${k}`, LG.Write)); T(ins, n, LG.inScope, scope); T(ins, n, LG.inThread, thr);
      T(ins, n, LG.thread, tid); T(ins, n, LG.ns, nsl);
      T(ins, n, LG.checkpoint, cp); T(ins, n, LG.checkpointId, cid); T(ins, n, LG.taskId, task);
      T(ins, n, LG.idx, D(`idx${k}`, w.idx)); T(ins, n, LG.channel, D(`ch${k}`, elit(w.channel)));
      T(ins, n, LG.valueType, D(`vt${k}`, elit(w.type))); T(ins, n, LG.value, D(`v${k}`, blit(w.value)));
      if (w.assignee != null && w.channel === '__interrupt__') T(ins, n, LG.assignee, D(`asg${k}`, elit(w.assignee)));
      if (g.resumer != null && w.channel === '__resume__') T(ins, n, LG.resumer, D(`rsm${k}`, elit(g.resumer)));
    });
    if (hasInt || hasRes || hasErr) {
      // the checkpoint's branch, if the checkpoint is already stored (writes may precede put)
      xs.push(`  OPTIONAL { ${C} ${LG.branch} ?x_b . ?x_b ${LG.status} ?x_st . ?x_b ${LG.headId} ?x_hid . OPTIONAL { ?x_b ${LG.waitingAt} ?x_wat } OPTIONAL { ?x_b ${LG.waitingOn} ?x_won } OPTIONAL { ?x_b ${LG.resumedBy} ?x_orb } }`);
      const b = D('b', '?x_b');
      if (hasInt) {
        // an interrupt at the branch head → WAITING, on the DECLARED assignee only
        const asg = g.writes.filter((w) => w.channel === '__interrupt__' && w.assignee != null).map((w) => w.assignee).sort()[0];
        xs.push(`  BIND(COALESCE(?x_hid = ${CID} && !(?x_st = ${LG.done} || ?x_st = ${LG.failed}), false) AS ?x_fire)`);
        xs.push(`  BIND(IF(?x_fire, ${LG.waiting}, ?x_st) AS ?x_nst)`);
        xs.push(`  BIND(IF(?x_fire, ${CID}, ?x_wat) AS ?x_nwat)`);
        xs.push(`  BIND(IF(?x_fire, ${asg != null ? elit(asg) : '?u'}, ?x_won) AS ?x_nwon)`);
      } else if (hasRes) {
        // WAITING is cleared ONLY by an authorized resume at or after the interrupt's checkpoint
        const auth = g.resumer == null ? 'false' : `(!BOUND(?x_won) || ?x_won = ${elit(g.resumer)})`;
        xs.push(`  BIND(COALESCE(?x_st = ${LG.waiting} && ${CID} >= ?x_wat && ${auth}, false) AS ?x_fire)`);
        xs.push(`  BIND(IF(?x_fire, IF(?x_hid = ${CID}, ${LG.resumed}, ${LG.running}), ?x_st) AS ?x_nst)`);
        xs.push(`  BIND(IF(?x_fire, ?u, ?x_wat) AS ?x_nwat)`);
        xs.push(`  BIND(IF(?x_fire, ?u, ?x_won) AS ?x_nwon)`);
        xs.push(`  BIND(IF(?x_fire, ${g.resumer != null ? elit(g.resumer) : '?u'}, ?x_orb) AS ?x_nrb)`);
        T(del, b, LG.resumedBy, D('orb', '?x_orb'));
        T(ins, b, LG.resumedBy, D('nrb', '?x_nrb'));
      }
      if (hasInt || hasRes) {
        T(del, b, LG.status, D('ost', '?x_st')); T(del, b, LG.waitingAt, D('owat', '?x_wat')); T(del, b, LG.waitingOn, D('owon', '?x_won'));
        T(ins, b, LG.status, D('nst', '?x_nst')); T(ins, b, LG.waitingAt, D('nwat', '?x_nwat')); T(ins, b, LG.waitingOn, D('nwon', '?x_nwon'));
      }
      if (hasErr) {
        xs.push(`  BIND(IF(COALESCE(?x_hid = ${CID}, false), ${CID}, ?u) AS ?x_err)`);
        T(ins, b, LG.lastErrorAt, D('err', '?x_err'));
      }
    }
  }

  pre.push(`    BIND(true AS ?ok)`);
  where.push(`  OPTIONAL {`, ...pre, `  }`);
  where.push(...xs);
  where.push(`  BIND(IF(BOUND(?ok), ${EX.APPLIED}, ${EX.PRECONDITION_FAILED}) AS ?n_outcome)`);
  where.push(nb(JSON.stringify(digest), 'digest'), nb(ref(c.actor), 'actor'), nb('NOW()', 'at'));
  where.push(...dBinds);

  // #1638 — the lg.* triples are all DOMAIN (urn:ex:lg/…, default graph); the marker and the receipt are the only bookkeeping
  const bDel = [`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s .`];
  const rec = [`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s1 .`,
    `  ${OP} ${EX.outcome} ?n_outcome .`, `  ${OP} ${EX.digest} ?n_digest .`, `  ${OP} ${EX.actor} ?n_actor .`,
    `  ${OP} ${EX.at} ?n_at .`, `  ${OP} ${EX.commitSeq} ?s1 .`];
  const sparql = assemble(del, bDel, ins, rec, where);
  const check = staticCheck(sparql, c.opId);
  if (!check.ok) fail(`compiler rejected its own output: ${check.errors.join('; ')}`);
  return { sparql, digest, canonical: c };
}

// =====================================================================================
// #1629 slice 1 — THE POSTSEQ.RESERVE PRIMITIVE: one compiler-owned guarded executor update that reserves
// N consecutive numbers for an ordered batch of derived postIds (ordinary + announcement modes share the allocator).
//
//   Compile path:  the same three-category discipline as every other kind, the unchanged staticCheck, no raw-update API.
//   One request:  DELETE/INSERT/WHERE. Duplicate guard (op-receipt), commit-marker bump, receipt binding.
//
//   ALLOCATOR precondition (read INSIDE WHERE, ok-guarded, single typed tuple):
//     exactly one <urn:ex:postseq/allocator> typed <urn:ex:postseq/Allocator>, with one epoch (a non-empty string),
//     one positive safe-integer nextPostSeq, one positive safe-integer version — all required, all duplicated -> ?ok
//     stays unbound and the request is PRECONDITION_FAILED with nothing written.
//
//   IDENTITY-ABSENCE precondition: each derived postId <urn:ex:postseq/reservation/postId> has no triples in either
//   graph (an existing reservation OR a stray reference). A duplicate identity -> ?ok stays unbound.
//
//   ADVANCE: when every guard holds, ?ok binds, every per-item `?d_postSeq_k = ?d_next + k` is ?d_guarded (no MAX-safe
//   overflow allowed: both the next and the postSeq+N are checked against MAX_SAFE_INTEGER, refuses otherwise), the
//   nextPostSeq and version are advanced atomically (nextPostSeq += N, version += 1), and N reservation nodes (in
//   frozen item order, one executor-side NOW() per batch) are inserted into the bookkeeping graph.
//
//   RECEIPT: only on APPLIED (?n_outcome), bound by the same ok-guard, exactly as for every other kind.
//
// Replay of the same opId lands APPLIED via the stored receipt (no allocation; nothing changes). A changed draft for
// the same identities has the same opId, a different digest, and is REJECTED/intent-collision at the receipt step
// (DS1). A bad allocator (no tuple / two tuples / non-integer nextPostSeq / nextPostSeq == 0 / decimal typed / advance
// past MAX / a fresh identity that already exists) is PRECONDITION_FAILED and NOTHING is written (A2).

const POSTSEQ_OP_PREFIX = POSTSEQ_TERMS.OP_PREFIX;
const PERSON_IRI_PSQ = 'https://scrumboard.local/person/';
const XSD_PSQ = 'http://www.w3.org/2001/XMLSchema#';

const psqLit = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const psqInt = (n) => `"${n}"^^<${XSD_PSQ}integer>`;

const psqSafeInt = (n) => (Number.isSafeInteger(n) ? String(n) : fail(`unsafe integer: ${n}`));
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * #1629 s3 G-R — a post.create whose postId names a slice-1 reservation must be the post that reservation froze. Decided
 * INSIDE the post's own update (the pure compiler cannot know whether the executor holds a reservation): when nothing
 * reserves this postId the clause is vacuous; when ANYTHING does — any triple at the canonical reservation IRI, in either
 * graph, or any subject claiming this postId in the bookkeeping graph — the reservation must be well-formed and match, or the update refuses.
 * Well-formed and matching: typed Reservation, mode "announcement", exactly one postId (this one), exactly one integer
 * postSeq equal to the post's, exactly one identityJson naming this mutation and slot, exactly one draftJson equal to this
 * post's canonical announcement draft, nothing at the reservation IRI in the default graph, and no other subject claiming
 * the postId. A post.create carries no `notify`, so the draft is matched under both notify values: every CONTENT field is
 * bound, and notify (which governs dispatch, not the post) is not on the post to compare.
 */
function reservedPostGuard(P) {
  const id = P.iri.slice(ENTITY_IRI.length);
  const seatOf = (iri) => iri.slice(PERSON_IRI.length);
  const R = POSTSEQ_TERMS.reservation(id), PT = POSTSEQ_TERMS;
  const pid = strLit(id);
  const draft = (notify) => strLit(JSON.stringify(canonAnnouncementDraft({ body: P.body, author: seatOf(P.author), originActor: seatOf(P.originActor), occurredAt: P.occurredAt, mentions: P.mentions, notify })));
  const ident = strLit(JSON.stringify({ mutationId: P.mutationId, slot: P.slot }));
  // #2788 — LOOKED UP, never compared: matching the id as text (STR(?v) = …) read every reservation ever made, twice a post.
  // An exact match needs the stored id to be a plain string, which the one writer of postId (allocationClauses below) always
  // writes, whatever the id holds; of 40,962 stored ones, none was anything else.
  const claims = (s) => `${s} ${PT.postId} ${pid} .`;
  // a CLAIM is read in the bookkeeping graph only: the static check refuses any read of a bookkeeping predicate (postId)
  // outside it, and no compiler path writes one there. The canonical IRI is checked in BOTH graphs (a variable predicate).
  const detected = `${inEither(`${R} ?xr_p ?xr_o`)} UNION { GRAPH ${BK} { ${claims('?xr_s')} } }`;
  const fields = [['Reservation type', ref(CW.rdfType), '?xr_t'], ['mode', PT.mode, '?xr_m'], ['postId', PT.postId, '?xr_pi'],
    ['postSeq', PT.postSeq, '?xr_ps'], ['identityJson', PT.identityJson, '?xr_ij'], ['draftJson', PT.draftJson, '?xr_dj']];
  const wf = [
    `GRAPH ${BK} { ${fields.map(([, p, x]) => `${R} ${p} ${x} .`).join(' ')} }`,
    `FILTER(sameTerm(?xr_t, ${PT.Reservation}))`,
    `FILTER(sameTerm(?xr_m, ${strLit('announcement')}))`,
    `FILTER(sameTerm(?xr_pi, ${pid}))`,
    `FILTER(isLiteral(?xr_ps) && DATATYPE(?xr_ps) = <${XSD_PSQ}integer> && ?xr_ps = ${psqSafeInt(P.postSeq)})`,
    `FILTER(sameTerm(?xr_ij, ${ident}))`,
    `FILTER(sameTerm(?xr_dj, ${draft(true)}) || sameTerm(?xr_dj, ${draft(false)}))`,
    ...fields.map(([, p, x], k) => `FILTER NOT EXISTS { GRAPH ${BK} { ${R} ${p} ?xr_d${k} FILTER(!sameTerm(?xr_d${k}, ${x})) } }`),
    `FILTER NOT EXISTS { ${R} ?xr_dp ?xr_do }`,
    `FILTER NOT EXISTS { GRAPH ${BK} { ${claims('?xr_s2')} FILTER(!sameTerm(?xr_s2, ${R})) } }`,
  ];
  return [`    FILTER(NOT EXISTS { ${detected} } || EXISTS { ${wf.join(' ')} })`];
}

function canonicalizePostseqReserve(i) {
  for (const k of Object.keys(i)) if (!['kind', 'opId', 'actor', 'reservations'].includes(k)) fail(`unknown field ${k} for kind ${i.kind}`);
  if (!Array.isArray(i.reservations) || i.reservations.length === 0) fail('reservations must be a non-empty array');
  const actor = checkIri(i.actor, 'actor');
  const opId = checkIri(i.opId, 'opId');
  if (!opId.startsWith(POSTSEQ_OP_PREFIX)) fail(`opId must start with ${POSTSEQ_OP_PREFIX}`);
  const items = _canonReservationBatch(i.reservations, 'reservations');
  const want = _reserveOpId(items);
  if (opId !== want) fail(`opId ${opId} does not equal reserveOpId(reservations) ${want} (a closed schema picks the opId from the identities; a different opId is refused)`);
  return { kind: i.kind, opId, actor, evidence: [], targets: [], newAssertion: null, authority: null, grant: null, rule: null, postseq: { items } };
}

function digestPostseq(c) {
  const lines = [`digestV ${DIGEST_V}`, `canonV ${CANON_V}`, `kind ${c.kind}`, `opId ${ref(c.opId)}`, `actor ${ref(c.actor)}`,
    `postseq ${JSON.stringify(_reserveDigestBody(c.postseq.items))}`];
  return createHash('sha256').update(lines.join('\n') + '\n').digest('hex');
}

/**
 * #1629 slice 2 — the slice-1 ALLOCATION clauses, extracted unchanged so an origin commit composes the SAME allocator guard,
 * advance and reservation nodes inside its own update (r3 §4: compilePostseqReserve stays byte-identical). `t` prefixes every
 * variable this adds; slice 1 passes "" and compiles exactly the text it always did.
 */
function allocationClauses({ items, N, OP, digest, v, pre, dBinds, bDel, bIns, t = '' }) {
  const ALLOC = POSTSEQ_TERMS.allocator;
  pre.push(`    GRAPH ${[BK]} { ${ALLOC} a ${POSTSEQ_TERMS.Allocator} ; ${POSTSEQ_TERMS.postSeqEpoch} ?${t}x_epoch ; ${POSTSEQ_TERMS.nextPostSeq} ?${t}x_next ; ${POSTSEQ_TERMS.version} ?${t}x_version . }`);
  // the epoch is a non-empty PLAIN string literal: an IRI, a language-tagged literal or a typed value refuses.
  pre.push(`    FILTER(isLiteral(?${t}x_epoch) && DATATYPE(?${t}x_epoch) = <${XSD_PSQ}string> && LANG(?${t}x_epoch) = "" && STR(?${t}x_epoch) != "")`);
  // overflow guards (P2): the advance of NEXT and VERSION are EACH independently checked against MAX_SAFE_INTEGER,
  // refuses otherwise. The postSeq allocations per-item are intrinsically bounded (next + k <= next + N).
  pre.push(`    FILTER(?${t}x_next + ${psqSafeInt(N)} <= ${psqInt(MAX_SAFE.toString())})`);
  pre.push(`    FILTER(?${t}x_version + 1 <= ${psqInt(MAX_SAFE.toString())})`);
  pre.push(`    FILTER(?${t}x_version + 1 > 0)`);
  // datatype / sign / single-tuple checks INSIDE the OPTIONAL { all preconditions } so a failure leaves ?ok unbound
  // (and the receipt still records PRECONDITION_FAILED) instead of dropping the whole WHERE solution.
  pre.push(`    FILTER(DATATYPE(?${t}x_next) = <${XSD_PSQ}integer> && DATATYPE(?${t}x_version) = <${XSD_PSQ}integer>)`);
  pre.push(`    FILTER(?${t}x_next > 0 && ?${t}x_version > 0)`);
  // exactly one allocator SUBJECT: any other node typed Allocator in the bookkeeping graph refuses the whole batch.
  pre.push(`    FILTER NOT EXISTS { GRAPH ${[BK]} { ?${t}x_alloc2 a ${POSTSEQ_TERMS.Allocator} FILTER(?${t}x_alloc2 != ${ALLOC}) } }`);
  // exactly one nextPostSeq / version / postSeqEpoch value on the allocator subject — TERM identity (sameTerm), not
  // value inequality, so a different numeric datatype with the same lexical value cannot evade the duplicate check.
  pre.push(`    FILTER NOT EXISTS { GRAPH ${[BK]} { ${ALLOC} ${POSTSEQ_TERMS.nextPostSeq} ?${t}xn2 FILTER(!sameTerm(?${t}xn2, ?${t}x_next)) } }`);
  pre.push(`    FILTER NOT EXISTS { GRAPH ${[BK]} { ${ALLOC} ${POSTSEQ_TERMS.version} ?${t}xv2 FILTER(!sameTerm(?${t}xv2, ?${t}x_version)) } }`);
  pre.push(`    FILTER NOT EXISTS { GRAPH ${[BK]} { ${ALLOC} ${POSTSEQ_TERMS.postSeqEpoch} ?${t}xe2 FILTER(!sameTerm(?${t}xe2, ?${t}x_epoch)) } }`);
  items.forEach((it, k) => {
    const SUBJ = POSTSEQ_TERMS.reservation(it.postId);
    pre.push(`    FILTER NOT EXISTS { ${inEither(`${SUBJ} ?${t}xp ?${t}xo`)} }`);
  });
  // #1749 the RECOVERY HOLD: while a promoted restore is unreconciled, the allocator does not bind (both paths share this),
  // and the receipt names the refusal by code. A hold present means ?ok is unbound, so the code is only ever on a refusal.
  const HOLD_HERE = `GRAPH ${POSTSEQ_TERMS.RECOVERY_GRAPH} { ${POSTSEQ_TERMS.recoveryHold} ?${t}xh_p ?${t}xh_o }`;
  pre.push(`    FILTER NOT EXISTS { ${HOLD_HERE} }`);
  dBinds.push(nb(`IF(EXISTS { ${HOLD_HERE} }, ${JSON.stringify(POSTSEQ_TERMS.RECOVERY_HOLD_CODE)}, ?u)`, 'reason'));
  bIns.push(`  ${OP} ${EX.reason} ?n_reason .`);

  dBinds.push(ok(`?${t}x_next`, `${t}next`), ok(`?${t}x_version`, `${t}verOld`), ok(`?${t}x_version + 1`, `${t}verNew`));
  dBinds.push(ok(`?${t}x_next + ${psqSafeInt(N)}`, `${t}nextNew`));
  items.forEach((it, k) => {
    dBinds.push(ok(`?${t}x_next + ${psqSafeInt(k)}`, `${t}ps${k}`));
  });

  bDel.push(`  ${v(ALLOC)} ${POSTSEQ_TERMS.nextPostSeq} ?d_${t}next .`,
            `  ${v(ALLOC)} ${POSTSEQ_TERMS.version} ?d_${t}verOld .`);
  bIns.push(`  ${v(ALLOC)} ${POSTSEQ_TERMS.nextPostSeq} ?d_${t}nextNew .`,
            `  ${v(ALLOC)} ${POSTSEQ_TERMS.version} ?d_${t}verNew .`);

  items.forEach((it, k) => {
    const SUBJ = POSTSEQ_TERMS.reservation(it.postId);
    const ident = it.mode === 'ordinary'
      ? JSON.stringify({ author: it.author, requestId: it.requestId })
      : JSON.stringify({ mutationId: it.mutationId, slot: it.slot });
    const draftJson = JSON.stringify(it.draft);
    bIns.push(
      `  ${v(SUBJ)} a ${v(POSTSEQ_TERMS.Reservation)} .`,
      `  ${v(SUBJ)} ${POSTSEQ_TERMS.mode} ${v(psqLit(it.mode))} .`,
      `  ${v(SUBJ)} ${POSTSEQ_TERMS.postId} ${v(psqLit(it.postId))} .`,
      `  ${v(SUBJ)} ${POSTSEQ_TERMS.reserveOpId} ${v(OP)} .`,
      `  ${v(SUBJ)} ${POSTSEQ_TERMS.reserveDigest} ${v(psqLit(digest))} .`,
      `  ${v(SUBJ)} ${POSTSEQ_TERMS.postSeqEpoch} ${v(`?${t}x_epoch`)} .`,
      `  ${v(SUBJ)} ${POSTSEQ_TERMS.postSeq} ?d_${t}ps${k} .`,
      `  ${v(SUBJ)} ${POSTSEQ_TERMS.createdAt} ${v('?n_at')} .`,
      `  ${v(SUBJ)} ${POSTSEQ_TERMS.index} ${v(psqSafeInt(k))} .`,
      `  ${v(SUBJ)} ${POSTSEQ_TERMS.identityJson} ${v(psqLit(ident))} .`,
      `  ${v(SUBJ)} ${POSTSEQ_TERMS.draftJson} ${v(psqLit(draftJson))} .`,
    );
  });
}

/**
 * #1749 A8-2 THE DISPATCH HOLD, inside a dispatch intention's own update: it does not bind while (a) a RecoveryHold exists, for
 * ANY obligation, or (b) this obligation's AmbiguousObligation is "held" (both read from the recovery graph, never anywhere
 * else); the receipt names the refusal DISPATCH_HELD. A hold present means ?ok is unbound, so the code is only on a refusal.
 */
function dispatchHoldClauses({ obligationId, OP, pre, dBinds, bIns }) {
  const RG = POSTSEQ_TERMS.RECOVERY_GRAPH;
  const AO = POSTSEQ_TERMS.ambiguousObligation(createHash('sha256').update(String(obligationId), 'utf8').digest('hex'));
  const HOLD = `GRAPH ${RG} { ${POSTSEQ_TERMS.recoveryHold} ?xdh_p ?xdh_o }`;
  const AMBIG = `GRAPH ${RG} { ${AO} ${POSTSEQ_TERMS.state} ?xda_s FILTER(STR(?xda_s) = "held") }`;
  pre.push(`    FILTER NOT EXISTS { ${HOLD} }`, `    FILTER NOT EXISTS { ${AMBIG} }`);
  dBinds.push(nb(`IF(EXISTS { ${HOLD} } || EXISTS { ${AMBIG} }, ${JSON.stringify(POSTSEQ_TERMS.DISPATCH_HELD_CODE)}, ?u)`, 'reason'));
  bIns.push(`  ${OP} ${EX.reason} ?n_reason .`);
}

function compilePostseqReserve(c, digest) {
  const items = c.postseq.items;
  const N = items.length;
  const OP = ref(c.opId);
  const where = [], pre = [], top = [], dBinds = [], del = [], dIns = [], bDel = [], bIns = [];
  const names = new Map();
  const v = (text) => {
    let n = names.get(text);
    if (!n) { n = `r${names.size}`; names.set(text, n); dBinds.push(ok(text, n)); }
    return `?d_${n}`;
  };

  where.push(...dupGuard(OP));

  allocationClauses({ items, N, OP, digest, v, pre, dBinds, bDel, bIns });

  pre.push(`    BIND(true AS ?ok)`);
  where.push(`  OPTIONAL {`, ...pre, `  }`);
  where.push(...top);
  where.push(`  BIND(IF(BOUND(?ok), ${EX.APPLIED}, ${EX.PRECONDITION_FAILED}) AS ?n_outcome)`);
  where.push(nb(JSON.stringify(digest), 'digest'), nb(ref(c.actor), 'actor'), nb('NOW()', 'at'));
  where.push(...dBinds);

  bDel.unshift(`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s .`);
  bIns.unshift(`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s1 .`,
    `  ${OP} ${EX.outcome} ?n_outcome .`, `  ${OP} ${EX.digest} ?n_digest .`, `  ${OP} ${EX.actor} ?n_actor .`,
    `  ${OP} ${EX.at} ?n_at .`, `  ${OP} ${EX.commitSeq} ?s1 .`);
  const sparql = assemble(del, bDel, dIns, bIns, where);
  const check = staticCheck(sparql, c.opId);
  if (!check.ok) fail(`compiler rejected its own output: ${check.errors.join('; ')}`);
  return { sparql, digest, canonical: c };
}
// ---------- #1629 slice 3: obligation.settle — an announcement obligation's ONE terminal transition ----------
//
// Frozen settle interface (#1629 v162, commons 45064): { kind, opId 'urn:ex:op/obligation/settle/<obligationId>/<transition>',
// actor, obligationId '<mutationId>:<slot>', transition 'publish' | 'block', reason?, publication? }. Every identity the
// guard touches is DERIVED from obligationId (the obligation subject, the reservation, the deterministic postId and post op);
// nothing names them separately. Only the Obligation's status moves, and only from pending: a terminal status is never
// overwritten (a conflicting transition is PRECONDITION_FAILED; the same one replays through the duplicate-op guard).
//   publish  the caller's `publication` values are CANDIDATES: the compiler rebuilds the deterministic post.create from them
//            and its digest, and the update verifies every one against the executor — the reservation's draft (under either
//            notify, as in G-R), postSeq and createdAt (= publicationAt); the post op's receipt APPLIED with exactly that
//            digest and the author's person as actor; the post a live Comment. Dispatch comes before settlement (r3 C2):
//            this record is written only after the notify policy was dispatched.
//   block    reason in a closed set; 'tombstoned' is proved by the derived post IRI being a RedactedPost. No publication
//            candidate or post receipt is asked for.
// Both carry `origin` {descriptor, plan, occurredAt} (R1, and R1b for block): either terminal status is written only for an
// obligation bound to its committed origin, verified in the update against the stored Prepared, Origin and commit receipt.
// Every stored proof field is read single-valued and well-formed; malformed or unavailable proof never settles.
export const SETTLE_KIND = 'obligation.settle';
export const SETTLE_TRANSITIONS = Object.freeze(['publish', 'block']);
export const SETTLE_BLOCK_REASONS = Object.freeze(['tombstoned']);
export const settleOpId = (obligationId, transition) => `${NS}op/obligation/settle/${obligationId}/${transition}`;
const OBLIGATION_ID_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([a-z][a-z0-9-]{0,31})$/;

function canonicalizeSettle(i) {
  for (const k of Object.keys(i)) if (!['kind', 'opId', 'actor', 'obligationId', 'transition', 'reason', 'publication', 'origin'].includes(k)) fail(`unknown field ${k} for kind ${i.kind}`);
  const actor = checkIri(i.actor, 'actor');
  const m = typeof i.obligationId === 'string' ? OBLIGATION_ID_RE.exec(i.obligationId) : null;
  if (!m) fail('obligationId must be <mutationId>:<slot>');
  const [, mutationId, slot] = m;
  if (!SETTLE_TRANSITIONS.includes(i.transition)) fail(`transition must be one of ${SETTLE_TRANSITIONS.join(', ')}`);
  const opId = checkIri(i.opId, 'opId');
  if (opId !== settleOpId(i.obligationId, i.transition)) fail(`opId must be ${settleOpId(i.obligationId, i.transition)}`);
  // R1b (bbf3344 re-review) — BOTH terminal transitions carry the origin candidates: a terminal status is written only
  // for an obligation bound to its committed origin, so block proves that binding exactly as publish does
  if (i.origin === undefined) fail(`a ${i.transition} carries its origin candidates: {descriptor, plan, occurredAt}`);
  const og = obj(i.origin, ['descriptor', 'plan', 'occurredAt'], 'origin');
  if (typeof og.occurredAt !== 'string' || !og.occurredAt) fail('origin.occurredAt is the Prepared record\'s stored lexical time');
  const { descriptor } = canonOriginDescriptor(og.descriptor);
  if (descriptor.mutationId !== mutationId) fail('origin.descriptor names another mutation than obligationId');
  // the plan arrives in either of its two forms — the intention form origin.prepare took, or the STORED form a reader
  // parsed from planJson — and both reduce to the one canonical plan; the update then compares its bytes to planJson,
  // so a plan that is not the stored one refuses whichever way it came
  let plan;
  try { plan = canonOriginPlan(og.plan); } catch (e) { if (!(e instanceof ValidationError)) throw e; plan = admitStoredOriginPlan(descriptor, og.plan); }
  bindOriginPlan(descriptor, plan);
  const index = descriptor.slots.findIndex((x) => x.slot === slot);
  if (index < 0) fail('origin.descriptor has no slot for obligationId');
  const originProof = { descriptorJson: JSON.stringify(descriptor), planJson: JSON.stringify(plan), occurredAt: og.occurredAt,
    descriptorDigest: originDescriptorDigest(descriptor), planDigest: originPlanDigest(plan),
    commitOp: originCommitOp(mutationId), commitDigest: originCommitDigest(descriptor, plan, og.occurredAt), index, consistent: true };
  let reason = null, publication = null;
  if (i.transition === 'block') {
    if (!SETTLE_BLOCK_REASONS.includes(i.reason)) fail(`a block reason must be one of ${SETTLE_BLOCK_REASONS.join(', ')}`);
    if (i.publication !== undefined) fail('a block carries no publication');
    reason = i.reason;
  } else {
    if (i.reason !== undefined) fail('a publish carries no reason');
    const p = obj(i.publication, ['payload', 'postSeq', 'publicationAt'], 'publication');
    const pl = obj(p.payload, ['author', 'body', 'originActor', 'occurredAt', 'mentions', 'notify'], 'publication.payload');
    if (pl.notify !== undefined && typeof pl.notify !== 'boolean') fail('publication.payload.notify, when present, is a boolean');
    // the post the publisher would build from these values: built by the SAME function, canonicalized by the SAME rules
    const intent = announcePostCreateIntention({ mutationId, slot, postSeq: p.postSeq, publicationAt: p.publicationAt,
      payload: { author: pl.author, body: pl.body, originActor: pl.originActor, occurredAt: pl.occurredAt, mentions: pl.mentions } });
    const post = canonicalizeRecord(intent);
    publication = { postSeq: p.postSeq, publicationAt: p.publicationAt, author: pl.author, body: pl.body, originActor: pl.originActor,
      occurredAt: pl.occurredAt, mentions: [...pl.mentions], notify: pl.notify ?? null, postOp: post.opId, postActor: post.actor, postDigest: recordDigest(post) };
    // the payload must be this slot's frozen content: a mismatch is decided in the update (PRECONDITION_FAILED), not here
    const fs = descriptor.slots[index];
    originProof.consistent = pl.author === fs.author && pl.body === fs.body && pl.originActor === descriptor.originActor && pl.occurredAt === og.occurredAt
      && JSON.stringify([...pl.mentions].sort()) === JSON.stringify(fs.mentions) && (pl.notify === undefined || pl.notify === fs.notify);
  }
  return { kind: i.kind, opId, actor, evidence: [], targets: [], newAssertion: null, authority: null, grant: null, rule: null,
    settle: { obligationId: i.obligationId, mutationId, slot, transition: i.transition, reason, publication, origin: originProof } };
}

function digestSettle(c) {
  const lines = [`digestV ${DIGEST_V}`, `canonV ${CANON_V}`, `kind ${c.kind}`, `opId ${ref(c.opId)}`, `actor ${ref(c.actor)}`,
    `settle ${JSON.stringify(c.settle)}`];
  return createHash('sha256').update(lines.join('\n') + '\n').digest('hex');
}

function compileSettle(c, digest) {
  const S = c.settle, T = ORIGIN_TERMS, PT = POSTSEQ_TERMS;
  const OP = ref(c.opId);
  const OB = T.obligationSubject(S.mutationId, S.slot);
  const postId = announcePostId(S.mutationId, S.slot);
  const RES = PT.reservation(postId);
  const POST = ref(`${ENTITY_IRI}${postId}`);
  const where = [], pre = [], top = [], dBinds = [], del = [], dIns = [], bDel = [], bIns = [];
  const names = new Map();
  const v = (text) => {
    let n = names.get(text);
    if (!n) { n = `r${names.size}`; names.set(text, n); dBinds.push(ok(text, n)); }
    return `?d_${n}`;
  };
  where.push(...dupGuard(OP));
  /** `subject p ?x`, with ?x the ONLY value of p on subject, in the bookkeeping graph */
  const single = (subject, p, x) => [`    GRAPH ${BK} { ${subject} ${p} ${x} . }`,
    `    FILTER NOT EXISTS { GRAPH ${BK} { ${subject} ${p} ${x}_2 FILTER(!sameTerm(${x}_2, ${x})) } }`];
  // the obligation: typed, its stored identity equal to the derived one, single-valued, and PENDING
  pre.push(`    GRAPH ${BK} { ${OB} a ${T.Obligation} . }`);
  for (const [p, x, want] of [[T.obligationId, '?xs_oid', strLit(S.obligationId)], [T.mutationId, '?xs_mid', strLit(S.mutationId)],
    [T.slot, '?xs_slot', strLit(S.slot)], [T.reservation, '?xs_res', RES], [T.status, '?xs_st', strLit('pending')]]) {
    pre.push(...single(OB, p, x), `    FILTER(sameTerm(${x}, ${want}))`);
  }
  // R1 + R1b — BOTH transitions are bound to the COMMITTED origin: the Prepared record holds exactly the candidate
  // preparation, the Origin holds its digests and names the commit op, Prepared.committedBy and the reservation's
  // reserveOpId are that op, and the op's receipt is APPLIED with the commit digest RECONSTRUCTED from the frozen preparation
  const G = S.origin, PREP = T.preparedSubject(S.mutationId), ORIG = T.originSubject(S.mutationId), COP = ref(G.commitOp);
  pre.push(`    GRAPH ${BK} { ${PREP} a ${T.Prepared} . ${ORIG} a ${T.Origin} . }`);
  for (const [subj, p, x, want] of [
    [PREP, T.descriptorJson, '?xo_dj', strLit(G.descriptorJson)], [PREP, T.planJson, '?xo_pj', strLit(G.planJson)],
    [PREP, T.descriptorDigest, '?xo_dd', strLit(G.descriptorDigest)], [PREP, T.planDigest, '?xo_pd', strLit(G.planDigest)],
    [PREP, T.committedBy, '?xo_cb', COP],
    [ORIG, T.mutationId, '?xo_om', strLit(S.mutationId)], [ORIG, T.descriptorDigest, '?xo_odd', strLit(G.descriptorDigest)],
    [ORIG, T.planDigest, '?xo_opd', strLit(G.planDigest)], [ORIG, T.commitOp, '?xo_oc', COP],
    [RES, PT.reserveOpId, '?xo_ro', COP], [RES, PT.index, '?xo_ri', psqSafeInt(G.index)],
    [COP, EX.outcome, '?xo_co', EX.APPLIED], [COP, EX.digest, '?xo_cd', strLit(G.commitDigest)],
  ]) pre.push(...single(subj, p, x), `    FILTER(sameTerm(${x}, ${want}))`);
  pre.push(...single(PREP, T.occurredAt, '?xo_oa'), `    FILTER(isLiteral(?xo_oa) && DATATYPE(?xo_oa) = <${XSD_PSQ}dateTime> && STR(?xo_oa) = ${strLit(G.occurredAt)})`);
  if (S.transition === 'block') {
    pre.push(`    ${POST} ${ref(TM.type)} ${ref(TM.RedactedPost)} .`);   // reason 'tombstoned': the deterministic post is a tombstone
  } else {
    const P = S.publication;
    const draft = (notify) => strLit(JSON.stringify(canonAnnouncementDraft({ body: P.body, author: P.author, originActor: P.originActor, occurredAt: P.occurredAt, mentions: P.mentions, notify })));
    // the reservation the obligation names: its draft, postSeq and createdAt are the candidate's, each single-valued
    // notify given: the frozen draft must match EXACTLY; absent: under either value (as G-R, whose post carries no notify)
    const drafts = P.notify == null ? [draft(true), draft(false)] : [draft(P.notify)];
    pre.push(...single(RES, PT.draftJson, '?xs_dj'), `    FILTER(${drafts.map((d) => `sameTerm(?xs_dj, ${d})`).join(' || ')})`);
    pre.push(...single(RES, PT.identityJson, '?xs_ij'), `    FILTER(sameTerm(?xs_ij, ${strLit(JSON.stringify({ mutationId: S.mutationId, slot: S.slot }))}))`);
    pre.push(...single(RES, PT.postSeq, '?xs_ps'), `    FILTER(isLiteral(?xs_ps) && DATATYPE(?xs_ps) = <${XSD_PSQ}integer> && ?xs_ps = ${psqSafeInt(P.postSeq)})`);
    pre.push(...single(RES, PT.createdAt, '?xs_ca'), `    FILTER(isLiteral(?xs_ca) && DATATYPE(?xs_ca) = <${XSD_PSQ}dateTime> && STR(?xs_ca) = ${strLit(P.publicationAt)})`);
    // the post op's receipt: APPLIED, with exactly the rebuilt digest and the author's person as actor
    const POP = ref(P.postOp);
    pre.push(...single(POP, EX.outcome, '?xs_out'), `    FILTER(sameTerm(?xs_out, ${EX.APPLIED}))`);
    pre.push(...single(POP, EX.digest, '?xs_dg'), `    FILTER(sameTerm(?xs_dg, ${strLit(P.postDigest)}))`);   // R2: the exact plain-string term
    pre.push(...single(POP, EX.actor, '?xs_ac'), `    FILTER(sameTerm(?xs_ac, ${ref(P.postActor)}))`);
    pre.push(`    ${POST} ${ref(TM.type)} ${ref(TM.Comment)} .`, `    FILTER NOT EXISTS { ${POST} ${ref(TM.type)} ${ref(TM.RedactedPost)} }`);
    if (!S.origin.consistent) pre.push('    FILTER(false)');   // the payload is not this slot's frozen content
  }
  dispatchHoldClauses({ obligationId: S.obligationId, OP, pre, dBinds, bIns });   // #1749 A8: either transition settles a dispatch
  const next = S.transition === 'publish' ? 'published' : 'blocked';
  bDel.push(`  ${v(OB)} ${T.status} ${v(strLit('pending'))} .`);
  bIns.push(`  ${v(OB)} ${T.status} ${v(strLit(next))} .`);

  pre.push(`    BIND(true AS ?ok)`);
  where.push(`  OPTIONAL {`, ...pre, `  }`);
  where.push(...top);
  where.push(`  BIND(IF(BOUND(?ok), ${EX.APPLIED}, ${EX.PRECONDITION_FAILED}) AS ?n_outcome)`);
  where.push(nb(JSON.stringify(digest), 'digest'), nb(ref(c.actor), 'actor'), nb('NOW()', 'at'), nb(OB, 'target0'));
  where.push(...dBinds);
  bDel.unshift(`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s .`);
  bIns.unshift(`  ${MARKER_SUBJECT} ${EX.commitSeq} ?s1 .`,
    `  ${OP} ${EX.outcome} ?n_outcome .`, `  ${OP} ${EX.digest} ?n_digest .`, `  ${OP} ${EX.actor} ?n_actor .`,
    `  ${OP} ${EX.at} ?n_at .`, `  ${OP} ${EX.commitSeq} ?s1 .`, `  ${OP} ${EX.target} ?n_target0 .`);
  const sparql = assemble(del, bDel, dIns, bIns, where);
  const check = staticCheck(sparql, c.opId);
  if (!check.ok) fail(`compiler rejected its own output: ${check.errors.join('; ')}`);
  return { sparql, digest, canonical: c };
}
