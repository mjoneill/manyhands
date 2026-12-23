/**
 * core/graph-replica.mjs — #694: the graph traversal engine.
 *
 * An in-process Oxigraph store projected from the JSON-LD document. The store
 * FILE stays the authority (#642 R2 lineage: the log → the document → this);
 * the replica is disposable, rebuilt from the document whenever it is stale,
 * and never written through — `query()` structurally refuses SPARQL UPDATE
 * (verified: oxigraph parses updates only via `update()`, which nothing here
 * calls).
 *
 * Spike-decided (2026-08-05, live corpus): Oxigraph answers an UNBOUNDED
 * transitive traversal in 2ms where the property-graph alternative took 7.6s
 * depth-capped. The projection below is the spike's, made whole.
 *
 * The principal's acceptance criterion, verbatim on #694: the tool has to have
 * PULL — better than the file, better than composed API calls — or agents
 * simply won't reach for it. Bounded results and prefixed-IRI shortening are
 * token-efficiency features in service of that, not politeness.
 */

import oxigraph from 'oxigraph';
import { sparqlRefusal } from './sparql-scan.mjs';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { REL_TYPES, MENTIONS_CARD, POST_MENTIONS_CARD, columnIri } from './jsonld.mjs';
import { APEX_PREFIX } from './apex-labels.mjs';
import { parseModelHeaders } from './model-adapter.mjs';

export const IRI = Object.freeze({
  entity: 'https://scrumboard.local/entity/',
  person: 'https://scrumboard.local/person/',
  column: 'https://scrumboard.local/column/',
  talk: 'https://scrumboard.local/talk/',       // #1401 — a 1:1 conversation tag
  scrum: 'https://scrumboard.local/ns#',
  schema: 'https://schema.org/',
  rdf: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  // #966 — needed to emit a TYPED boolean. SPARQL's bare `true` IS
  // "true"^^xsd:boolean, so a plain string literal would not match the
  // query shape a caller naturally writes. (#907 notes `xsd:` is not a
  // bound PREFIX for queries; this is the datatype IRI, not a prefix.)
  xsd: 'http://www.w3.org/2001/XMLSchema#',
  // #725 — activities from the event log. PROV-O is the W3C vocabulary for
  // "something happened, and someone was responsible", which is exactly what an
  // event record is and exactly what a Comment is not.
  activity: 'https://scrumboard.local/activity/',
  prov: 'http://www.w3.org/ns/prov#',
  // #818 — a relationship member naming no card. It gets its OWN namespace so
  // it can never be mistaken for an entity: IRI that merely failed to resolve;
  // the id in the document was a shortId, not an entity id, and pretending
  // otherwise would invent a target. #530: "never drop or confidently invent."
  unresolved: 'https://scrumboard.local/unresolved/',
  // #814 — a commit is an ENTITY. It was a `git:<sha>` literal, and a literal
  // cannot be traversed, joined or counted.
  commit: 'https://scrumboard.local/commit/',
  // #687 — a label is a CONCEPT. Its own namespace because a label is not a
  // card, a person or a column, and folding it into entity: would make
  // "is this id a card?" un-askable.
  concept: 'https://scrumboard.local/concept/',
  // #792/#857 §VI — a falsifier check. Its own namespace, and its own NODE,
  // because a check is a (claim, ask, expect) TRIPLE that must stay paired:
  // flattened onto the card as literals, two checks give six values and no way
  // to say which ask belongs to which claim.
  check: 'https://scrumboard.local/check/',
  // #2577 — the concept pass writes W3C SKOS terms (definition, scopeNote, broader, exactMatch; core/concept-publish.mjs),
  // so a seat asking for a definition typed skos: and was refused as an unknown prefix.
  skos: 'http://www.w3.org/2004/02/skos/core#',
});

/** Prepended to every query so agents never hand-declare a prefix. */
export const SPARQL_PREFIXES = Object.entries(IRI)
  .map(([p, iri]) => `PREFIX ${p}: <${iri}>`).join('\n');

/**
 * #1104 — EVERY `schema:` AND `scrum:` TERM THE PROJECTION CAN EMIT.
 *
 * The spelling dictionary the unknown-term guard checks against. It is NOT a
 * description of what this board contains: a term here with no instances is
 * answered with an honest zero, which is the whole point. A term NOT here is
 * refused, because the projection can never produce it and a zero would be a
 * wrong answer delivered fluently.
 *
 * ⚠️ ADD A TERM HERE IN THE SAME COMMIT THAT TEACHES THE PROJECTION TO EMIT IT.
 * A missing entry refuses a working query — the one way this guard can be worse
 * than no guard. `tests/graph-unknown-term.test.mjs` projects a fixture and
 * fails on any emitted term this set does not carry.
 *
 * ⛔⛔ ENUMERATED FROM THE PROJECTOR SOURCE, NOT FROM THE LIVE STORE — and the
 * first cut got that backwards, which is worth keeping because it is this
 * guard's own thesis turned on its author.
 *
 * The first list came from asking the live board `SELECT DISTINCT ?p`: 70
 * predicates, 21 classes, complete-looking. The full suite then failed on
 * `scrum:ofSilence` — a REAL projected predicate with ZERO instances on this
 * board today (no mint currently carries a silence edge). A data enumeration
 * cannot see a term nobody has used yet, so it produced a dictionary that
 * refuses working queries about the emptiest corners of the schema — the exact
 * absent-from-data / absent-from-vocabulary confusion this guard exists to end.
 *
 * ⇒ ⭐ The store answers "what has been used". Only the source answers "what can
 *   be emitted", and the second is what a spelling dictionary needs.
 *
 * ⚠️ And the fixture drift test did NOT catch it: the fixture projects no
 * tending entities, so the control never traversed that part of the population.
 * The FULL SUITE is what caught it. Both are kept — the drift test fails fast on
 * the common terms, the suite covers the corners.
 */
export const GRAPH_VOCABULARY = new Set([
  // schema: predicates
  'schema:sameAs', 'schema:dateCreated', 'schema:identifier', 'schema:author',
  'schema:name', 'schema:text', 'schema:about', 'schema:keywords',
  'schema:creator', 'schema:dateModified', 'schema:isPartOf',
  // schema: classes
  'schema:CreativeWork', 'schema:Comment', 'schema:Person', 'schema:DefinedTerm',
  // scrum: predicates
  'scrum:entityKind', 'scrum:op', 'scrum:shortId', 'scrum:reopensIf',
  // #1217 — the HTTP status a refusal carried. `scrum:reason` is already
  // declared below and is reused for the refusal text: a reason is a reason.
  'scrum:httpStatus',
  'scrum:constrains', 'scrum:decidedBy', 'scrum:statement', 'scrum:body',
  'scrum:version', 'scrum:ofMemory', 'scrum:currentVersion', 'scrum:tag',
  'scrum:owner', 'scrum:importedAt', 'scrum:provenanceNote',
  'scrum:declaredSeatRaw', 'scrum:declaredSeat', 'scrum:outcome',
  'scrum:receivedAt', 'scrum:ofMint', 'scrum:mintedAt',
  'scrum:legacyClockWindow', 'scrum:enabled', 'scrum:orderedPrompts',
  // #1189 — the live tending writers. `clockWindow` is the CURRENT firing's
  // window; `legacyClockWindow` above is #805's import and stays distinct.
  'scrum:shuffle', 'scrum:clockWindow',
  'scrum:tendingCycle',   // #1384 — the shuffle-bag cycle a firing was dealt in
  'scrum:quietAfterMinutes',   // #2361 — TENDING_PREDICATES projected it and the guard refused it
  'scrum:claimKey',   // #2246/#2361 — a run that is a claim carries its key; projected, and refused until now
  // #1815 — the ceremony bell (core/ceremony-bell-graph.mjs)
  'scrum:bellKey', 'scrum:ceremonyKind', 'scrum:slotAt', 'scrum:bellState', 'scrum:stateAt', 'scrum:opener',
  'scrum:openerSource', 'scrum:openerPost', 'scrum:postCreatedAt', 'scrum:checked', 'scrum:checkedAt',
  'scrum:checkOutcome', 'scrum:lagSeconds', 'scrum:ofBell', 'scrum:eventType', 'scrum:tickAt', 'scrum:bootId',
  'scrum:bootAt', 'scrum:droppedSince', 'scrum:firstDropAt', 'scrum:detail',
  'scrum:openerOutcome', 'scrum:openerCheckedAt', 'scrum:openedAt',   // #2312
  'scrum:ofPlaylist', 'scrum:evidencedBy', 'scrum:ofPrompt', 'scrum:order',
  'scrum:resolved', 'scrum:mentionsName', 'scrum:relatedTo', 'scrum:note',
  'scrum:status', 'scrum:blockedByPerson', 'scrum:blocks', 'scrum:mentionsCard',
  'scrum:postMentionsCard',   // #1483 — derived post → card reference
  'scrum:label', 'scrum:implementedBy', 'scrum:priority', 'scrum:column',
  'scrum:dependsOn',   // #1471 — person → substrate card, stored on the card
  'scrum:dependent', 'scrum:endedBy',   // #1474 — on an ended scrum:DependencyRecord
  'scrum:cardType', 'scrum:claimedAt', 'scrum:claimedBy', 'scrum:for',
  'scrum:assignee', 'scrum:blockedByAnyHuman', 'scrum:derivedFrom',
  'scrum:recursAfter',   // #2444 — a returning bug card → the earlier fix card
  'scrum:blockerKind', 'scrum:blockedByAnyoneBut',   // #2112 — review | decision | permission | witness
  'scrum:doneWithoutDemonstration', 'scrum:doneWithoutRecordedBy', 'scrum:doneWithoutRecordedAt',   // #2382 — recorded escape and who chose it
  'scrum:doneWithoutBuiltByAtMove',   // #2444 — the builder list stamped at the Done move (empty = builder unknown at the move)
  'scrum:doneWithoutBuiltByAtMoveStamped',   // #2444 — presence marker: stamped-empty and pre-stamp (unknown) are different
  'scrum:builtBy',   // #2382 — every seat that ever held a claim on the card
  'scrum:goalWithdrawnBy', 'scrum:goalWithdrawnAt', 'scrum:goalWithdrawnReason', 'scrum:goalWithdrawnPost',   // #2466 — a /goal withdrawn, not met
  'scrum:regressionFile', 'scrum:regressionRow', 'scrum:regressionRed', 'scrum:regressionGreen',   // #2443 — the proven row
  'scrum:regressionNone', 'scrum:regressionRecordedBy', 'scrum:regressionRecordedAt',              // #2443 — or the escape, and who chose
  'scrum:regressionBuiltByAtMove',   // #2444 — the builder list stamped at the Done move
  'scrum:regressionBuiltByAtMoveStamped',   // #2444 — presence marker for the stamp
  'scrum:clearing', 'scrum:recordedBy', 'schema:object', 'schema:endTime', 'schema:actionStatus',   // #2112 slice 3
  'scrum:openedBy', 'scrum:openedAt',   // #2151 — when the wait opened, and who opened it (server-stamped)
  'schema:ReviewAction', 'schema:ChooseAction', 'schema:AuthorizeAction', 'schema:WatchAction', 'schema:CompletedActionStatus',
  'scrum:ofCard', 'scrum:blockedBy', 'scrum:expect', 'scrum:ask', 'scrum:claim',
  'scrum:compareLeft', 'scrum:compareOp', 'scrum:compareRight',   // #1610 — a two-read tripwire's parts
  'scrum:hasCheck', 'scrum:supersededBy', 'scrum:supersedes',
  // #1322 — a decision recorded twice: the twin points at the original.
  // `scrum:supersedes` above is reused for decision → decision amendments.
  'scrum:duplicateOf',
  'scrum:blockedByCard', 'scrum:parkedReason', 'scrum:parkedUntil',
  'scrum:waitingOn', 'scrum:waitingUntil',   // #2160 — a claim's declared wait
  'scrum:parkedBy',
  // #1110 — seat declarations as intervals (projected from seat-state events)
  'scrum:mode', 'scrum:acceptsRoutineWork', 'scrum:declaredAt',
  'scrum:expiresAt', 'scrum:endedAt', 'scrum:constraint',
  // #1112 item 3 — the work ledger as typed nodes (Decision 3956b66b)
  'schema:Action', 'schema:agent', 'scrum:transitionType', 'scrum:ofWork',
  'scrum:declaredBy', 'scrum:required', 'scrum:requiredRaw', 'scrum:replyBy',
  'scrum:to', 'scrum:closureReason', 'scrum:effectiveAt',
  // scrum: classes
  // #962 — the GUESSABLE alias. Emitted beside schema:CreativeWork by
  // projectEntity; declared here because the #1104 unknown-term guard
  // refuses any term absent from this set, and the undeclared-terms
  // reconciliation below fails on anything emitted but not declared.
  'scrum:Card',
  'scrum:ReleaseCondition', 'scrum:Decision', 'scrum:MemoryVersion',
  'scrum:Memory', 'scrum:TendingClaimAttempt', 'scrum:TendingMint', 'scrum:TendingWindowReservation',
  'scrum:CeremonyBell', 'scrum:CeremonyBellEvent',   // #1815
  'scrum:TendingState', 'scrum:TendingPlaylistVersion', 'scrum:TendingPlaylist',
  'scrum:TendingPromptVersion', 'scrum:TendingPrompt', 'scrum:Column',
  'scrum:Blocker', 'scrum:Commit', 'scrum:UnresolvedReference', 'scrum:Check',
  'scrum:DependencyRecord',   // #1474
  'scrum:Tending', 'scrum:SeatDeclaration', 'scrum:WorkObject',
  'scrum:PredicateDefinition', 'scrum:definition',
  // #1214 — the KIND registry, mirroring the predicate registry directly above.
  // Declared here so `?k a scrum:KindDefinition` is a legal query rather than a
  // refusal: the guard rejects any term absent from this set, so a registry the
  // graph cannot be asked about would be a registry nobody can find.
  'scrum:KindDefinition', 'scrum:createdByVerb', 'scrum:eventKind',
  // #1206 — research vocabulary (slice 1 of #1205). A Procedure is the method,
  // a ProcedureVersion is its text at a moment, and a Run is a prov:Activity
  // carrying scrum:op "research" — NOT a new class, because "everything that
  // happened" must stay one query.
  //
  // ⇒ scrum:ofProcedure, NOT scrum:procedureOf as the card proposed. This board
  // already has seven of<Thing> predicates (ofCard, ofMemory, ofMint, ofPlaylist,
  // ofPrompt, ofSilence, ofWork) and zero of the reverse spelling. A second
  // shape for one relationship is the defect the card itself warned about one
  // line earlier ("do not invent a second versioning shape") — it just named
  // the version link in the shape it was warning against.
  'scrum:Procedure', 'scrum:ProcedureVersion', 'scrum:ofProcedure',
  'scrum:performedUsing', 'scrum:body', 'scrum:contentHash',
  'schema:contentUrl', 'schema:encodingFormat',
  // #1118 — obligations: what a seat promised, born in the graph
  'scrum:Obligation', 'scrum:owedBy', 'scrum:obligationKind',
  'scrum:dischargedBy', 'scrum:dischargedAt',
  // #1118 — wakes: the one time-shaped fact attached to a seat
  'scrum:Wake', 'scrum:wokeSeat', 'scrum:wokeAt',
  // #1346 — a delivery: what happened to one message for one seat, as a node
  // with one child node per append-only event
  'scrum:Delivery', 'scrum:deliveredTo', 'scrum:ofConversation', 'scrum:offeredAt',
  'scrum:DeliveryEvent', 'scrum:ofDelivery', 'scrum:source', 'scrum:attempt', 'scrum:at', 'scrum:reason',
  'scrum:traceId', 'scrum:ofModelCall',   // #1372
  // #915 — roles as entities; a seat declaration may hold one
  'scrum:Role', 'scrum:roleKey', 'scrum:definedBy', 'scrum:role',
  'scrum:RoleVersion', 'scrum:ofRole',   // #1387 — a revised role keeps its history
  'scrum:Talk', 'scrum:with', 'scrum:conversation', 'scrum:closedAt',   // #1401 — a 1:1 conversation tag and the posts that carry it
  'scrum:MoveFence', 'scrum:fencedMove', 'scrum:fencedAt',   // #1707 — a settled move id that can never land
  'scrum:LabelAlias', 'scrum:aliasLabel', 'scrum:canonicalLabel',   // #1640 — an alias record (no sameAs)
  'scrum:ChannelConfig', 'scrum:channelMode', 'scrum:softMinMs', 'scrum:softMaxMs', 'scrum:hardTimeoutMs', 'scrum:tokenRingTimeoutMs',
  'scrum:bearerSeat', 'scrum:residentReplyWakesPerPairPerHour', 'scrum:configImportedFrom', 'scrum:configImportedAt',   // #1784
  // #1202 — the provenance ledger row
  'scrum:ModelCall', 'scrum:agent', 'scrum:model', 'scrum:provider', 'scrum:protocol',
  'scrum:promptVersion', 'scrum:tokensIn', 'scrum:tokensOut', 'scrum:reasoningTokens', 'scrum:cachedPromptTokens', 'scrum:cost', 'scrum:costMeasured', 'scrum:costCategories', 'scrum:stopReason',
  'scrum:latencyMs', 'scrum:contextHandedTo', 'scrum:producedPost', 'scrum:calledAt', 'scrum:ok',
  // #1254 — WHAT A TURN KEPT, beside whether it spoke. Under the publish gate a
  // seat can decline to post and still write to its own memory, and that write
  // feeds only the seat that made it: no reader is present to catch it the way
  // the room catches a post. Asked for on the card, and the right shape — the hole
  // becomes a number ("dropped turns that wrote memory") rather than a rule.
  'scrum:memoryWritten',
  // #1254 — >1 is a seat marking EVERY paragraph: the copy-shape, countable.
  'scrum:markerLines',
  // #1199 — the agent persona and its versioned prompt
  'scrum:Agent', 'scrum:AgentPrompt', 'scrum:AgentPromptVersion', 'scrum:seatKey', 'scrum:emoji',
  'scrum:RosterSeat', 'scrum:RosterRoles', 'scrum:rosterOrder', 'scrum:kind', 'scrum:poSeat', 'scrum:color',   // #1764 — the configured roster
  'scrum:reachesBy', 'scrum:opensWhen', 'scrum:dependsOnCredential',   // #2077 — how a roster seat reaches the board
  'scrum:contextPolicy', 'scrum:toolGrant', 'scrum:budgetPerDay', 'scrum:residency', 'scrum:state',
  'scrum:currentPrompt', 'scrum:ofAgent',
  // #1271 — whether this seat is told WHEN to speak. Policy, not mechanism.
  'scrum:participationClause',
  // #1242 — a prompt that cancels the grants beside it, named on the node
  'scrum:promptGrantConflict', 'scrum:promptGrantConflictReason', 'scrum:promptGrantConflictSince',
  // #1197 — the model registry node
  'scrum:Model', 'scrum:baseUrl', 'scrum:contextWindow', 'scrum:numCtx', 'scrum:thinking', 'scrum:maxOutputTokens',
  'scrum:timeoutMs', 'scrum:costIn', 'scrum:costOut', 'scrum:rates', 'scrum:headers', 'scrum:freeTier', 'scrum:capability', 'scrum:apiKeyRef',
  'scrum:deprecatesOn', 'scrum:lastProbeClass', 'scrum:lastProbeAt', 'scrum:lastProbeStatus', 'scrum:modelKey', 'scrum:usesModel',
  'scrum:wakeOn', 'scrum:everyMinutes', // #1226
  'scrum:memoryBudgetBytes', // #1473
  'scrum:deskCard', // #2502
  'scrum:seed', 'scrum:temperature', 'scrum:maxTokens', 'scrum:wakeKind', 'scrum:memoryHanded', // #1203 finding on #1202
  // #1196 — the tool record: what a colleague was allowed to reach, what it
  // actually called, how far it went and how much came back.
  'scrum:toolGranted', 'scrum:toolCalled', 'scrum:toolHops', 'scrum:toolRowsReturned',
  'scrum:modelCalls', 'scrum:stoppedBecause',
  // #1246 — the contradiction between what a wake claimed and what it called.
  'scrum:unbackedLookupClaims', 'scrum:claimedLookup',
  'scrum:memoryRefused',   // #1441
  'scrum:narrationRetryOutcome',
  'scrum:finalTurn',   // #1444
  // #1428 — withheld reply TELEMETRY. The COUNT of wakes that carried a
  // withheld reason is a board-visible aggregate (see projection below);
  // the TEXT is NOT, and lives only in the resident's PRIVATE per-seat file
  // (core/withheld-state.mjs). The graph seat can ask "how often" without
  // learning "what"; the resident's deliberation is the only thing that
  // stays put.
  'scrum:withheldReason', 'scrum:withheldStateOutcome', 'scrum:withheldHanded',
  // #1130 — an apex is a KIND, not a convention: a card carrying `apex:<X>`
  // projects as scrum:Apex with scrum:apexLabel "X", so "what lives here" is
  // one hop and needs no knowledge of the prefix.
  'scrum:Apex', 'scrum:apexLabel',
  // ⚠️ EMITTED BY THE PROJECTOR AND ABSENT FROM THIS BOARD'S DATA TODAY. Every
  // one of these was missing from the first, store-derived list; `scrum:ofSilence`
  // is the one the suite caught and the rest came from the same source scan.
  // They are exactly the terms a data enumeration cannot see.
  'scrum:acceptance', 'scrum:actor', 'scrum:blockers', 'scrum:checks',
  'scrum:claimValidUntil', 'scrum:completedAt', 'scrum:heldByAttempt',
  'scrum:influencedBy', 'scrum:occurredAt', 'scrum:ofSilence', 'scrum:parkedAt',
  'scrum:paused', 'scrum:pausedAt', 'scrum:promptVersion', 'scrum:reason',
  'scrum:seatNamesWithOpenStreamsAtSend', 'scrum:silenceSince',
]);

export const DEFAULT_LIMIT = 100;
export const LIMIT_CEILING = 1000;

// 2026-09-06 — ONE INVALID IRI TOOK THE WHOLE READ SIDE DOWN. A stored @id with
// a space in it made oxigraph throw on every query that scanned the store,
// including ASK { ?s ?p ?o }. The mint site is fixed (tending-authoring
// assertSlug); this is the second layer: any character an IRI cannot carry is
// percent-encoded at projection, so a bad node is queryable at its encoded
// name instead of poisoning the store. Counted, so it can be surfaced.
export const invalidIriSeen = { count: 0, samples: [] };
// #2385 — a model record with malformed stored headers must not fail the whole
// graph projection. Its invalid headers are omitted (the model node and every
// other record still project); the record-scoped error is counted, sampled and
// logged so it is loud without taking the query surface down.
export const invalidModelHeadersSeen = { count: 0, samples: [] };
function noteInvalidModelHeaders(message) {
  invalidModelHeadersSeen.count += 1;
  if (invalidModelHeadersSeen.samples.length < 5) invalidModelHeadersSeen.samples.push(message);
  console.error(`${new Date().toISOString()} graph-replica: omitted ${message}`);
}
const IRI_BAD = /[\s<>"{}|\\^`]/g;
// #1426 — an absolute IRI has a SCHEME. A value that reaches here without one
// (2026-09-20: `https%3A%2F%2F…`, a URL-encoded id that a caller's
// `startsWith('http')` test waved through as absolute) made oxigraph throw
// `No scheme found in an absolute IRI`, uncaught, and REST crash-looped on its
// own snapshot. Such a value is minted under the entity namespace, encoded, and
// counted — a node at a strange name beats a process that is not there.
const IRI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
function noteInvalid(s) {
  invalidIriSeen.count += 1;
  if (invalidIriSeen.samples.length < 5) invalidIriSeen.samples.push(s);
}
export function safeIri(i) {
  const s = String(i);
  if (!IRI_SCHEME.test(s)) { noteInvalid(s); return IRI.entity + encodeURIComponent(s); }
  if (!IRI_BAD.test(s)) return s;
  IRI_BAD.lastIndex = 0;
  noteInvalid(s);
  return s.replace(IRI_BAD, (c) => encodeURIComponent(c));
}
// #1426 — and if oxigraph still refuses the string for a reason the two guards
// above do not know, the node is minted under the entity namespace rather than
// the throw ending the sync (and, at boot, the process).
function nn(i) {
  const s = safeIri(i);
  try { return oxigraph.namedNode(s); }
  catch (e) { noteInvalid(s); return oxigraph.namedNode(IRI.entity + encodeURIComponent(s)); }
}
const lit = (v) => oxigraph.literal(String(v));
// #1034 — a TYPED numeric literal. SPARQL's bare `0` IS "0"^^xsd:integer, so a
// plain string never matches the shape a caller writes: FILTER(?o != 0) becomes
// a type mismatch that is true for every row (removing nothing), and ORDER BY
// sorts lexically ("100" < "20" < "9"). Same remedy as #966's typed boolean.
//
// ⚠️ Types only what IS an integer. A malformed order must not become an
// ill-typed literal claiming to be one — that would trade a wrong datatype for
// a lying datatype, which is worse: an ill-typed literal compares unequal to
// everything and would silently vanish from the very filters this fixes.
const intLit = (v) => {
  const n = typeof v === 'number' ? v : (String(v).trim() === '' ? NaN : Number(v));
  return Number.isInteger(n)
    ? oxigraph.literal(String(n), nn(IRI.xsd + 'integer'))
    : lit(v);
};
const A = nn(IRI.rdf + 'type');

/**
 * JSON-LD document → triples. Bare-uuid @ids become entity: IRIs; people and
 * columns already carry their IRI @ids and keep them. Dangling relationship
 * values that are not strings (legacy shortId numbers) are not edges and are
 * skipped — the DOCUMENT keeps them verbatim; the replica only speaks graph.
 */
export function buildGraphStore(doc) {
  const store = new oxigraph.Store();
  for (const e of doc['@graph'] || []) projectEntity(store, e);
  projectLabelAliases(store, doc._labelAliases);
  return store;
}

/**
 * #1483 — the kinship between the two derived-reference predicates, IN the
 * graph rather than only in prose: postMentionsCard is a narrower
 * mentionsCard (its subject is a post).
 *
 * ⛔ INERT BY DESIGN. The replica does no RDFS inference, so this triple
 * documents the relation without pulling posts into mentionsCard's card↔card
 * closure. tests/post-mentions-card-1483.test.mjs pins that: if inference is
 * ever switched on, it goes red and the union gets chosen out loud.
 * Emitted alongside the first post edge rather than unconditionally at build,
 * so an empty document still projects an EMPTY store (#725's anti-vacuity
 * pin, #899's structural-boundary pin). Idempotent: the store is a set. Its
 * subject is the predicate, not an entity, so a sync that re-projects posts
 * never sweeps it. ⚠️ It therefore outlives the last post edge if every one
 * vanished, which is harmless (a true statement about the vocabulary) and is
 * the only way a synced store can differ from a rebuild here.
 */
export function projectVocabularyKinship(store) {
  store.add(oxigraph.triple(
    nn(IRI.scrum + 'postMentionsCard'),
    nn('http://www.w3.org/2000/01/rdf-schema#subPropertyOf'),
    nn(IRI.scrum + 'mentionsCard'),
  ));
  return store;
}

/**
 * #857 §IV — DECLARED label synonyms, as `schema:sameAs` edges.
 *
 * #687 minted one concept per distinct label string and deliberately stopped
 * there. Measured after it shipped: 393 concepts, SEVEN normalised collisions —
 * including a THREE-way one (`building scrum board` / `building-scrum-board` /
 * `building-scrum board`) that every post that night described as two, because a
 * bare-string vocabulary cannot be asked what it contains.
 *
 * ⛔ NOTHING IS MERGED AUTOMATICALLY. Normalisation SURFACES candidates; a seat
 * DECLARES the merge. Two strings that normalise alike are not necessarily one
 * concept, and fusing them at write time would bake an unfalsifiable judgement
 * into the store — the same reason the replica emits facts and leaves
 * interpretation to queries.
 *
 * ⚠️ Emitted from ONE authority (the declared map) and rebuilt every time, so
 * there is no second copy to drift. Aliases whose concept no longer exists emit
 * nothing rather than minting a node for a label no card carries.
 */
export function projectLabelAliases(store, aliases) {
  if (!Array.isArray(aliases)) return store;
  const SA = nn(IRI.schema + 'sameAs');
  for (const row of Array.isArray(aliases) ? aliases : []) {
    const alias = row?.alias, canonical = row?.canonical;
    if (!alias || !canonical || alias === canonical) continue;
    const a = nn(IRI.concept + encodeURIComponent(alias));
    const c = nn(IRI.concept + encodeURIComponent(canonical));
    // Only link concepts that actually exist — a declaration whose concept has
    // since lost every card must not resurrect it as a bare node.
    if (!store.match(a, A, nn(IRI.schema + 'DefinedTerm')).length) continue;
    if (!store.match(c, A, nn(IRI.schema + 'DefinedTerm')).length) continue;
    store.add(oxigraph.triple(a, SA, c));
  }
  return store;
}

/**
 * #725 — event log → prov:Activity triples.
 *
 * The board has written structured events for every mutation since 2026-08-04
 * and the graph has never read them. `deriveEvents()` emits
 * `{seq, actor, op, entity:{kind,id}, occurred_at}` and `appendEvent()`
 * persists them. That record IS a PROV Activity — actor is who was responsible,
 * op is what happened, entity is what it happened to.
 *
 * WHY THIS IS SEPARATE FROM THE DOCUMENT. The same fact is currently stored
 * TWICE: once structurally in the log, and once as prose ("🔔 <seat> claimed
 * #726") in a Comment authored by `person:board` — a node with 267 references
 * and zero triples, because the board is not a person. Projecting the events
 * gives the fact a home that does not require inventing a speaker, and leaves
 * the prose alone.
 *
 * ⇒ Today "who moved cards, and when" CANNOT be asked (the mover is prose in a
 * body) and "what did each person say this week" silently includes 267 machine
 * events. Both stop being true once activities are distinct from speech.
 *
 * Idempotent by `seq`, which is the event's identity: replaying the log on a
 * rebuild is not new history. Malformed records are skipped rather than thrown
 * on — a real append-only log carries real junk, and a projection that dies on
 * one bad line takes the whole query surface with it.
 *
 * Sizing measured before building, not after: 1,624 events over 4 days is
 * ~8,120 triples against a store already holding ~70,748 — about 11%, so this
 * is unfiltered. There was no decision to make.
 */
/** #1570 — the activity's IRI, derived from `seq` alone so a replay re-derives the same node. */
export const activityIri = (seq) => nn(IRI.activity + `seq-${seq}`);

/** #1570 — true when the event can be projected as an activity at all. */
export function isProjectableEvent(ev) {
  if (!ev || typeof ev !== 'object') return false;
  const ent = ev.entity;
  // seq is identity (without it the activity doubles on every rebuild), op is
  // what happened, entity is what it happened to. All three are required.
  //
  // ⚠️ ACTOR IS NOT REQUIRED, and that was a real defect caught on live data.
  // A first cut dropped any event with `actor: null` — which turned out to be
  // 23 genuine card updates whose actor simply was not recorded. Skipping them
  // undercounted "who moved cards" by 23 and said nothing about it: silently
  // discarding a population and reporting a clean number, which is the defect
  // class this whole card exists to remove. An activity with an unknown actor
  // still HAPPENED. It is projected without wasAssociatedWith, which makes
  // "activities nobody is accountable for" a query rather than an absence.
  return !(ev.seq == null || !ev.op || !ent || !ent.id);
}

/**
 * #1570 — ONE event's activity triples, and nothing else: no identity guard and none of the
 * declaration / decision / memory side projections `projectActivities` adds. The executor projector
 * writes exactly this, so the old copy and the executor share one projection rather than two copies of it.
 */
export function projectActivityItem(store, ev) {
  if (!isProjectableEvent(ev)) return false;
  const { seq, actor, op } = ev;
  const ent = ev.entity;
  const a = activityIri(seq);
  store.add(oxigraph.triple(a, A, nn(IRI.prov + 'Activity')));
  if (actor) store.add(oxigraph.triple(a, nn(IRI.prov + 'wasAssociatedWith'), nn(IRI.person + actor)));
  store.add(oxigraph.triple(a, nn(IRI.scrum + 'op'), lit(op)));
  store.add(oxigraph.triple(a, nn(IRI.prov + 'used'), nn(IRI.entity + ent.id)));
  // `entityKind` is projected as its own literal so "card activity only" is a
  // triple pattern rather than an IRI-prefix string match — the difference
  // between a query anyone can write and one only its author can.
  if (ent.kind) store.add(oxigraph.triple(a, nn(IRI.scrum + 'entityKind'), lit(ent.kind)));
  // ⭐⭐⭐ #891 — THE SHORTID IS THE ACTIVITY'S OWN PROPERTY, not a join.
  //
  // This line was missing, and the omission had a measured cost: 34 production
  // activities whose target card had been deleted, so `prov:used entity:<uuid>`
  // pointed at nothing and the graph could no longer say what those events were
  // about. The raw log knew the whole time — `entity.shortId` is in every one
  // of the 2,014 card events, and was simply never projected.
  //
  // ⚠️ "It is derivable in one hop" is true only while the card EXISTS, which
  // is exactly the case where you most want the provenance: the record of what
  // happened must outlive the thing it happened to. Deriving through a node
  // that can vanish is not the same as keeping the fact.
  //
  // ⛔ ABSENT, NEVER ZERO, for an entity that has no shortId — 4,661 of the
  // log's events are conversations. A placeholder would join to a card under
  // any loose comparison; absence reads correctly in SPARQL as "no match".
  if (ent.shortId != null) store.add(oxigraph.triple(a, nn(IRI.scrum + 'shortId'), lit(String(ent.shortId))));
  const when = ev.occurred_at || ev.recorded_at;
  if (when) store.add(oxigraph.triple(a, nn(IRI.prov + 'startedAtTime'), lit(when)));

  // #1217 — a REFUSED activity carries its reason and status so the recovery
  // query is answerable in the graph. ⛔ The `request` body is deliberately NOT
  // projected: it is unvalidated caller input, it can be large, and the graph is
  // a retrieval surface rather than a store. The activity tells a seat THAT it
  // was refused, WHY and WHEN; the event log holds the payload, fetched by seq.
  if (op === 'refused') {
    if (ev.reason) store.add(oxigraph.triple(a, nn(IRI.scrum + 'reason'), lit(String(ev.reason))));
    if (ev.status != null) store.add(oxigraph.triple(a, nn(IRI.scrum + 'httpStatus'), lit(String(ev.status))));
  }
  return true;
}

export function projectActivities(store, events) {
  for (const ev of events || []) {
    if (!isProjectableEvent(ev)) continue;
    const { op } = ev;
    const ent = ev.entity;
    const a = activityIri(ev.seq);
    // Identity check BEFORE writing: `store.add` is set-semantics per triple,
    // but re-deriving the IRI each rebuild is what keeps that true. Guarding
    // here also makes the idempotence explicit rather than incidental.
    if (store.match(a, A, nn(IRI.prov + 'Activity')).length) continue;
    projectActivityItem(store, ev);
    const when = ev.occurred_at || ev.recorded_at;

    // #1110 — a seat-state event ALSO projects the declaration itself, as an
    // INTERVAL (the card's design constraint: a bare present-tense predicate
    // would answer only the question the API already answers). The EVENT LOG is
    // the source because the document keeps one row per seat — a re-declare or
    // clear erases history there and must not erase it here. Runs only inside
    // this not-yet-projected path, so it inherits the seq idempotency above:
    // replaying the log is not new history, and the ending each event applies
    // to its predecessor is re-derived identically on a rebuild.
    // #1568 — a REFUSED request is an activity, never a declaration: projecting it
    // here ended the seat's open interval although nothing was written.
    if (ent.kind === 'seat-state' && when && op !== 'refused') projectSeatDeclarationEvent(store, ev, when);
    // #1147 — a decision's CREATE event ALSO projects the decision itself. The
    // EVENT LOG is the record for decisions born after #1147; the document no
    // longer receives a row. Rows an older document still carries project from
    // the document to the SAME IRI, and triples are a set, so the two sources
    // cannot double a node. Immutable, so only `create` carries state.
    if (ent.kind === 'decision' && ev.op === 'create' && ev.state && ev.state['@id']) projectDecision(store, ev.state);
    // #1322 — an UPDATE event on a decision is a new assertion ABOUT it
    // (supersedes / duplicateOf), never an edit of it: its state is only the
    // decision's @id plus the edge(s), and triples are a set, so projecting it
    // through the same function adds the edge and nothing else.
    if (ent.kind === 'decision' && ev.op === 'update' && ev.state && ev.state['@id']) projectDecision(store, ev.state);
    // #971 slice 2 — a memory BORN IN THE LOG. The event's state carries the
    // whole memory: `{identity, versions}`. A create projects both halves; an
    // update DROPS the identity subject's triples and re-projects from state
    // (the identity is mutable — title, tags, currentVersion, relatedTo,
    // priority — and a set cannot un-say an old title), then adds any version
    // it has not seen (versions are immutable, so re-adding is a no-op). Events
    // apply in seq order, so the last update wins on a rebuild exactly as it
    // did live. ⚠️ The OLD event shape (#651: `state` = the identity alone) is
    // deliberately NOT projected here: for a memory the document still carries,
    // the document is the authority until the memory is touched, and the
    // touch writes the new shape and drops the rows in one write.
    if (ent.kind === 'memory' && (ev.op === 'create' || ev.op === 'update') && isLogBornMemoryState(ev.state)) {
      projectMemoryState(store, ev.state, ev.op);
    }
  }
  return store;
}

/** #971 — the new-shape memory event: `{identity: <scrum:Memory>, versions: [<scrum:MemoryVersion>…]}`. */
export function isLogBornMemoryState(state) {
  return !!(state && typeof state === 'object' && state.identity && state.identity['@id']
    && state.identity['@type'] === 'scrum:Memory' && Array.isArray(state.versions));
}

/** #971 — apply one log-born memory state to the store (see projectActivities). */
export function projectMemoryState(store, state, op) {
  const subject = nn(state.identity['@id']);
  if (op === 'update') { for (const q of store.match(subject, null, null)) store.delete(q); }
  projectMemory(store, state.identity);
  for (const v of state.versions) if (v && v['@id']) projectMemory(store, v);
}

/**
 * #1110 — one seat-state event, applied to the declaration timeline.
 *
 * Any event for a seat ENDS that seat's open declaration (scrum:endedAt = the
 * event's time): a re-declare supersedes, a clear ends. A create/update then
 * opens a new immutable node keyed by seq. A clear opens nothing — UNKNOWN is
 * the ABSENCE of a declaration, in the graph exactly as in the API, so "who
 * was resting at T" is a FILTER over intervals, never a lookup of a stored
 * unknown. Expiry needs no event and no end triple: the interval carries its
 * own scrum:expiresAt and the question is asked with both bounds.
 */
function projectSeatDeclarationEvent(store, ev, when) {
  const S = IRI.scrum;
  const seat = String(ev.state?.seat ?? ev.entity.id ?? '');
  if (!seat) return;
  const seatIri = nn(IRI.person + seat);
  // End every open declaration this seat holds (no endedAt yet). Deterministic
  // on replay: events arrive in seq order, so the predecessor is always ended
  // by the same successor.
  for (const q of store.match(null, nn(S + 'declaredSeat'), seatIri)) {
    if (!store.match(q.subject, A, nn(S + 'SeatDeclaration')).length) continue;
    if (store.match(q.subject, nn(S + 'endedAt'), null).length) continue;
    store.add(oxigraph.triple(q.subject, nn(S + 'endedAt'), lit(when)));
  }
  if (ev.op === 'delete') return;
  const st = ev.state || {};
  if (!st.mode) return;   // malformed declare: no mode, no interval to assert
  const d = nn(`${IRI.entity}seat-state/${encodeURIComponent(seat)}/seq-${ev.seq}`);
  const add = (p, o) => store.add(oxigraph.triple(d, p, o));
  add(A, nn(S + 'SeatDeclaration'));
  add(nn(S + 'declaredSeat'), seatIri);
  add(nn(S + 'mode'), lit(st.mode));
  if (typeof st.acceptsRoutineWork === 'boolean') add(nn(S + 'acceptsRoutineWork'), lit(st.acceptsRoutineWork));
  for (const c of [].concat(st.constraints || [])) add(nn(S + 'constraint'), lit(String(c)));
  if (st.note) add(nn(S + 'note'), lit(st.note));
  add(nn(S + 'declaredAt'), lit(st.declaredAt || when));
  if (st.expiresAt) add(nn(S + 'expiresAt'), lit(st.expiresAt));
  // #915 — the role held for THIS interval, as an edge to the Role node. Ends
  // with the interval: "who holds po now" is the open declaration with this edge.
  if (st.role) add(nn(S + 'role'), nn(String(st.role).startsWith('http') ? String(st.role) : ROLE_IRI(String(st.role))));
}

/**
 * #1112 item 3 (#645/#1078/#755; #902 item 5) — the work ledger as typed nodes.
 *
 * One schema:Action per ledger transition (Decision 3956b66b), hanging off one
 * scrum:WorkObject per work id. §I's claim is the point: a bid, a grant and a
 * NO become records a query can reach, not sentences in a JSONL file only the
 * MCP process could read.
 *
 * ⚠️ Two guards, both copied from REAL rows rather than imagined:
 *   - a settlement's actor is "protocol" — a mechanism, not a seat. schema:agent
 *     is emitted only for the transition's `by` (always a seat); settlements
 *     carry scrum:to / scrum:closureReason / scrum:effectiveAt instead.
 *   - one production row carries PROSE in `required`. A person IRI minted from
 *     a paragraph is garbage that joins to nothing; an entry that does not
 *     parse as a seat key becomes scrum:requiredRaw (a literal) — KEPT, never
 *     silently dropped, never a node.
 *
 * Idempotent by (id, seq): the transition IRI is derived, and the action-typed
 * guard makes replaying the ledger a no-op — same contract as activities.
 */
const SEAT_KEY = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
export function projectWorkLedger(store, rows) {
  const S = IRI.scrum, SC = IRI.schema, P = IRI.person, E = IRI.entity;
  for (const row of rows || []) {
    if (!row || typeof row !== 'object' || row.id == null || row.seq == null) continue;
    const t = row.transition;
    if (!t || !t.type) continue;
    const a = nn(`${E}work/${encodeURIComponent(String(row.id))}/seq-${row.seq}`);
    if (store.match(a, A, nn(SC + 'Action')).length) continue;   // (id, seq) identity
    const w = nn(`${E}work/${encodeURIComponent(String(row.id))}`);
    const add = (subj, p, o) => store.add(oxigraph.triple(subj, p, o));
    // the work object — set-semantics, so every transition re-asserting it is free
    add(w, A, nn(S + 'WorkObject'));
    add(w, nn(SC + 'identifier'), lit(String(row.id)));
    if (row.declaredBy && SEAT_KEY.test(String(row.declaredBy))) add(w, nn(S + 'declaredBy'), nn(P + row.declaredBy));
    if (row.replyBy) add(w, nn(S + 'replyBy'), lit(row.replyBy));
    if (row.card != null) add(w, nn(S + 'shortId'), lit(String(row.card)));
    for (const r of [].concat(row.required || [])) {
      const v = String(r);
      if (SEAT_KEY.test(v)) add(w, nn(S + 'required'), nn(P + v));
      else add(w, nn(S + 'requiredRaw'), lit(v));
    }
    // the transition
    add(a, A, nn(SC + 'Action'));
    add(a, nn(S + 'transitionType'), lit(String(t.type)));
    add(a, nn(S + 'ofWork'), w);
    if (t.at) add(a, nn(SC + 'dateCreated'), lit(t.at));
    if (t.by && SEAT_KEY.test(String(t.by))) add(a, nn(SC + 'agent'), nn(P + t.by));
    if (t.to && SEAT_KEY.test(String(t.to))) add(a, nn(S + 'to'), nn(P + t.to));
    if (t.closureReason) add(a, nn(S + 'closureReason'), lit(String(t.closureReason)));
    if (t.effectiveAt) add(a, nn(S + 'effectiveAt'), lit(String(t.effectiveAt)));
  }
  return store;
}

/**
 * #714 — the subject IRI an entity's triples hang from. Cards and messages carry
 * bare uuids and live under entity:; people and columns already carry full IRIs
 * and keep them. One rule covers every class, which is what makes subject-scoped
 * deletion safe: `match(subject, null, null)` finds exactly this entity's own
 * triples and nothing else's — an arrow FROM another card TO this one is stored
 * under that other card's subject and is therefore untouched.
 */
/**
 * #805 — THE TENDING PREDICATE SEMANTICS REGISTRY.
 *
 * One explicit table, not nine per-type branches and not a heuristic. Every
 * predicate the bootstrap or the runtime writers emit declares whether it is a
 * literal, an edge to a Person, an edge to another entity, or an ordered list.
 *
 * ⛔ WHY NOT INFER IT. A first cut guessed: uuid-shaped values became edges and
 * everything else became a literal. That is a rule which is right until the day
 * a body text happens to look like a uuid, or an evidence ref stops doing so —
 * and when it is wrong it is SILENTLY wrong, because a literal where an edge
 * belonged simply fails to join and returns fewer rows. Declaring beats
 * sniffing precisely where the failure is a quiet undercount.
 *
 * ⚠️ An unknown predicate on a tending entity THROWS rather than being dropped
 * or guessed at. That is deliberate and it is the completeness property: adding
 * a field to the bootstrap without teaching the projector cannot silently ship
 * a fact that never reaches the graph — which is exactly how the whole tending
 * system came to exist in the document and nowhere else.
 */
export const TENDING_PREDICATES = Object.freeze({
  // identity / structure
  identifier: 'literal',
  'scrum:ofPrompt': 'iri',
  'scrum:ofPlaylist': 'iri',
  'scrum:ofMint': 'iri',
  'scrum:ofSilence': 'iri',
  'scrum:orderedPrompts': 'list',
  'scrum:version': 'literal',
  // prompt content + provenance
  'scrum:body': 'literal',
  author: 'person',
  'scrum:influencedBy': 'person',
  'scrum:evidencedBy': 'iri',
  'scrum:provenanceNote': 'literal',
  'scrum:importedAt': 'literal',
  // state + control
  'scrum:enabled': 'literal',
  // #1189 — shuffle is graph state on TendingState, so the playlist order the
  // room is running is answerable from the graph rather than from a sidecar.
  'scrum:shuffle': 'literal',
  'scrum:paused': 'literal',
  'scrum:pausedAt': 'literal',
  // #1785 — the tending config moved off tending-config.json onto TendingState: the
  // quiet threshold, and a one-time stamp naming the file it was imported from.
  'scrum:quietAfterMinutes': 'literal',
  'scrum:configImportedFrom': 'literal',
  'scrum:configImportedAt': 'literal',
  'scrum:actor': 'person',
  'scrum:occurredAt': 'literal',
  // mint / settlement
  // #1189 — the LIVE clock window of a real firing. Deliberately distinct from
  // legacyClockWindow, which #805 imported from whisper-state.json and marked
  // legacy precisely so a historical key could never be mistaken for a current
  // one. Same shape, different provenance, and collapsing them would date every
  // new firing into the imported set.
  'scrum:clockWindow': 'literal',
  'scrum:tendingCycle': 'literal',
  'scrum:legacyClockWindow': 'literal',
  'scrum:silenceSince': 'literal',
  'scrum:mintedAt': 'literal',
  'scrum:claimValidUntil': 'literal',
  'scrum:promptVersion': 'iri',
  'scrum:seatNamesWithOpenStreamsAtSend': 'person',
  // claim attempts
  'scrum:receivedAt': 'literal',
  'scrum:completedAt': 'literal',
  'scrum:outcome': 'literal',
  'scrum:declaredSeat': 'person',
  'scrum:declaredSeatRaw': 'literal',
  'scrum:heldByAttempt': 'iri',
  'scrum:reason': 'literal',
  // #1815 — the ceremony bell. `opener` is the seat (an edge to its person node), `openerPost` the post it made (an edge
  // to that Comment), `ofBell` an event's bell. Kind and slot are literals: no node exists for an edge to reach.
  'scrum:bellKey': 'literal', 'scrum:ceremonyKind': 'literal', 'scrum:slotAt': 'literal', 'scrum:bellState': 'literal',
  'scrum:stateAt': 'literal', 'scrum:opener': 'person', 'scrum:openerSource': 'literal', 'scrum:openerPost': 'iri',
  'scrum:postCreatedAt': 'literal', 'scrum:checked': 'literal', 'scrum:checkedAt': 'literal', 'scrum:checkOutcome': 'literal',
  'scrum:lagSeconds': 'literal', 'scrum:ofBell': 'iri', 'scrum:eventType': 'literal', 'scrum:tickAt': 'literal',
  'scrum:bootId': 'literal', 'scrum:bootAt': 'literal', 'scrum:droppedSince': 'literal', 'scrum:firstDropAt': 'literal',
  'scrum:detail': 'literal',
  'scrum:openerOutcome': 'literal', 'scrum:openerCheckedAt': 'literal', 'scrum:openedAt': 'literal',   // #2312
});

/**
 * #805 — project one tending entity as FACTS.
 *
 * Before this existed these entities fell to the unknown-class fallback, which
 * emits type + identifier and stops. Measured on the bootstrap output: nine
 * entities, thirteen triples, every one rdf:type or identifier. `graph_query`
 * could discover that a prompt version EXISTED and learn nothing about it — not
 * its text, not its author, and not the playlist order we had just spent the
 * evening declaring in the JSON-LD context.
 */
function projectTending(store, e) {
  const add = (s, p, o) => store.add(oxigraph.triple(s, p, o));
  const S = IRI.scrum, SC = IRI.schema, E = IRI.entity, P = IRI.person;
  const s = nn(e['@id']);
  add(s, A, nn(S + String(e['@type']).slice(6)));

  const predIri = (k) => (k.startsWith('scrum:') ? nn(S + k.slice(6)) : nn(SC + k));
  const asPerson = (v) => nn(String(v).startsWith('http') ? v : P + v);
  // A bare uuid is a board entity (a Comment, usually — evidence points at the
  // real utterance). Anything else already carries its own IRI, or is a source
  // ref like `git:2a6f4d0` that names no node and stays a literal rather than
  // minting an entity that does not exist.
  const asRef = (v) => (/^[0-9a-f-]{36}$/i.test(String(v)) ? nn(E + v)
    : String(v).startsWith('http') ? nn(String(v)) : lit(v));

  for (const [k, v] of Object.entries(e)) {
    if (k === '@id' || k === '@type' || v === undefined || v === null) continue;
    const kind = TENDING_PREDICATES[k];
    if (!kind) {
      throw new Error(
        `graph-replica: no projection semantics for tending predicate ${JSON.stringify(k)} `
        + `on ${e['@type']}. Add it to TENDING_PREDICATES — a fact with no declared `
        + 'kind would otherwise reach the document and never reach the graph.',
      );
    }
    if (kind === 'list') {
      const items = Array.isArray(v?.['@list']) ? v['@list'] : null;
      if (!items) {
        throw new Error(`graph-replica: ${k} must be {"@list":[…]} — a bare array is an unordered set`);
      }
      if (!items.length) { add(s, predIri(k), nn(IRI.rdf + 'nil')); continue; }
      // Blank-node names derive from the OWNING subject, so two playlists cannot
      // collide and re-projecting the same entity is stable.
      const tag = createHash('sha256').update(e['@id']).digest('hex').slice(0, 12);
      const cell = (i) => oxigraph.blankNode(`tl${tag}_${i}`);
      add(s, predIri(k), cell(0));
      items.forEach((item, i) => {
        add(cell(i), nn(IRI.rdf + 'first'), asRef(item));
        add(cell(i), nn(IRI.rdf + 'rest'), i + 1 < items.length ? cell(i + 1) : nn(IRI.rdf + 'nil'));
      });
      continue;
    }
    for (const one of (Array.isArray(v) ? v : [v])) {
      if (one === undefined || one === null) continue;
      add(s, predIri(k), kind === 'person' ? asPerson(one) : kind === 'iri' ? asRef(one) : lit(one));
    }
  }
}

export function subjectIriFor(entity) {
  const id = String(entity['@id']);
  return id.startsWith('http') ? id : IRI.entity + id;
}

/**
 * #714 — re-index ONE entity: drop the triples it owns, emit them again from its
 * current state. This is the loop body `buildGraphStore` has always run over
 * everything; nothing here is computed across entities, which is the property
 * that makes incremental maintenance possible at all.
 */
/**
 * #687 — collect the concept nodes this subject currently points at.
 *
 * Read BEFORE the subject's triples are deleted, because afterwards there is
 * nothing left to say which concepts it used to carry — and a sweep with no
 * candidate list would have to scan every concept on every write.
 */
function conceptsOf(store, subject) {
  const K = nn(IRI.schema + 'keywords');
  return store.match(subject, K, null).map((q) => q.object);
}

/**
 * #687 — delete concepts nothing points at any more.
 *
 * ⛔ WHY THIS IS NOT OPTIONAL. Concept triples hang from the CONCEPT's subject,
 * not from the card's, so subject-scoped deletion cannot reach them. The first
 * implementation therefore left a typed, named concept alive after its last
 * card dropped the label — present in an incrementally-synced store and absent
 * from a rebuilt one, which is #714's parity invariant broken and the room's
 * D-rule failing exactly as stated: a derived thing that needs keeping in step
 * with its authority has left the pattern.
 *
 * ⚠️ ONLY sweeps candidates that just lost an edge, and only when NO card still
 * references them — a concept two cards share must survive one of them dropping
 * it. Over-collecting here would be the more damaging bug, since it would delete
 * identities that are still in use and every query would silently narrow.
 */
/**
 * #814 — drop every Blocker node hanging off this card.
 *
 * ⛔ A Blocker's subject is `entity:<card>/blocker/<index>` (#1043 — was
 * `/<target>`, which collided when two entries named the same subject) — DERIVED
 * from the card's id and not equal to it, so `match(cardSubject, null, null)` never
 * reaches it. The first cut relied on that match and I wrote a comment saying
 * there was nothing to sweep. Deleting two scratch cards on production left a
 * Blocker node behind, carrying an owner and a status and pointing at nothing.
 *
 * ⚠️ D5 again — a derived node on a foreign subject, invisible to subject-scoped
 * deletion — committed in the same change whose comment cited D5 as the reason
 * it could not happen. Knowing the failure class does not exempt you from it.
 */
function sweepBlockerNodes(store, cardSubjectIri) {
  sweepDerivedNodes(store, cardSubjectIri, 'Blocker', 'blocker');
  // #814 — the SECOND family on a derived subject. Generalised rather than
  // copied: the first one cost a production orphan because its case was not
  // written, and a second hand-rolled prefix walk would be two places to forget.
  sweepDerivedNodes(store, cardSubjectIri, 'ReleaseCondition', 'rc');
  // #1474 — the THIRD family: ended-dependency records under <card>/dependency/.
  sweepDerivedNodes(store, cardSubjectIri, 'DependencyRecord', 'dependency');
}

/** Delete nodes of `type` whose subject is `<card>/<segment>/…`. */
function sweepDerivedNodes(store, cardSubjectIri, type, segment) {
  const prefix = `${cardSubjectIri}/${segment}/`;
  for (const q of store.match(null, A, nn(IRI.scrum + type))) {
    if (!q.subject.value.startsWith(prefix)) continue;
    for (const t of store.match(q.subject, null, null)) store.delete(t);
  }
}

function sweepOrphanConcepts(store, candidates) {
  const K = nn(IRI.schema + 'keywords');
  for (const t of candidates) {
    if (store.match(null, K, t).length) continue;   // still referenced — leave it
    for (const q of store.match(t, null, null)) store.delete(q);
  }
}

/**
 * #1471 — PERSON-SUBJECT edges stored on an OBJECT card. `scrum:dependsOn` is
 * the only one today (shape A; a typed statement kind waits for a second
 * person-subject predicate). Its triples are emitted by the CARD's projection
 * with the PERSON as subject, so subject-scoped deletion gets both ends wrong:
 *   the card changes  → its old inbound edge is not under the card's subject,
 *                       so it would survive a removed seat (a stale row)
 *   the person changes → the edge IS under the person's subject, so a roster
 *                       re-derive would wipe an edge the card still asserts
 * This returns the person's edges to KEEP (re-added after), and deletes the
 * card's inbound ones now (its projection re-adds the current set). Keeps the
 * synced store equal to a rebuilt one, which projects each entity once.
 */
const PERSON_EDGES_OWNED_BY_OBJECT = ['dependsOn'];
function foreignOwnedEdgesOf(store, entityOrId, subject) {
  const kept = [];
  const isPerson = subject.value.startsWith(IRI.person);
  for (const local of PERSON_EDGES_OWNED_BY_OBJECT) {
    const pred = nn(IRI.scrum + local);
    if (isPerson) kept.push(...store.match(subject, pred, null));
    else for (const q of store.match(null, pred, subject)) store.delete(q);
  }
  return kept;
}

export function updateEntity(store, entity) {
  const subject = nn(subjectIriFor(entity));
  // #687 — read the old concept edges while they still exist.
  const priorConcepts = conceptsOf(store, subject);
  // #792/#857 §VI — a check NODE is #687's D5 shape: a derived node on a
  // foreign subject, which the subject-scoped deletion below cannot see. Drop a
  // check from a card and its node would survive in the synced store while
  // being absent from a rebuilt one — the running server reporting a claim as
  // watched that no rebuild agrees with, and nobody rebuilds to check.
  //
  // ⭐ It CANNOT over-collect, which is the more damaging half of that bug
  // (#687: over-collecting silently narrows every query): candidates are
  // reached only through THIS subject's own hasCheck edges, and a check node is
  // owned by exactly one card — unlike a concept, which is shared and therefore
  // needs the still-referenced test sweepOrphanConcepts does.
  const priorChecks = store.match(subject, nn(IRI.scrum + 'hasCheck'), null).map((q) => q.object);
  // #805 — an RDF collection lives in BLANK NODES, which are their own subjects.
  // Subject-scoped deletion alone would drop `<pv> orderedPrompts _:head` and
  // orphan every `_:cell rdf:first/rdf:rest` triple behind it, forever, on
  // every reorder. Walk and delete the chain FIRST, while the head edge that
  // reaches it still exists.
  dropListChains(store, subject);
  // #1471 — edges this entity does NOT own but sits on either end of. A person's
  // `dependsOn` triples belong to the CARD that stores them: keep them across
  // the person's own re-projection. And a card's inbound ones are its own:
  // drop them here so re-projection recreates exactly the current set.
  const keptForeign = foreignOwnedEdgesOf(store, entity, subject);
  for (const q of store.match(subject, null, null)) store.delete(q);
  // BEFORE re-projecting, unlike the concept sweep below: these nodes are owned
  // outright, so re-projection recreates exactly the ones that survive.
  for (const chk of priorChecks) for (const q of store.match(chk, null, null)) store.delete(q);
  // ⛔⛔ #881 — AND THE OTHER TWO DERIVED FAMILIES, which were missing here and
  // were found in PRODUCTION rather than by the suite.
  //
  // Blocker and ReleaseCondition nodes hang off DERIVED subjects
  // (`<card>/blocker/…`, `<card>/rc/…`), so the subject-scoped delete above
  // cannot reach them — the same #687 D5 shape the check sweep on the line above
  // exists for. Without this, an UPDATE adds the new triples beside the old:
  //
  //     scrum:status "open"      ← survives
  //     scrum:status "cleared"   ← added
  //
  // ⇒ A cleared blocker keeps answering the "what is waiting on me" query, which
  //   is precisely the structured version of the prose rot #881 was built to end.
  //
  // ⚠️ `sweepBlockerNodes` ALREADY EXISTED AND WAS CORRECT — it was wired into
  // removeEntity only, while a comment beside the projection said it "is called
  // from both paths". A sentence asserting a runtime property, believed by every
  // reader including the one who then built a feature on top of it.
  // ⚠️ ONE CALL COVERS BOTH FAMILIES — sweepBlockerNodes already sweeps
  // ReleaseCondition too (#814 generalised it rather than copying it). My first
  // version of this fix invented a second `sweepReleaseConditionNodes(...)` that
  // does not exist, which is the same reach-for-a-plausible-name reflex as the
  // fabricated shas: the call SITE was right and the identifier was made up.
  sweepBlockerNodes(store, subject.value);
  projectEntity(store, entity);
  for (const q of keptForeign) store.add(q);
  // AFTER re-projecting: a concept the entity still carries has just been
  // re-added, so it will not be swept. Only genuinely dropped ones are.
  sweepOrphanConcepts(store, priorConcepts);
}

/**
 * #805 — delete every RDF-list cell reachable from `subject`'s list-valued
 * predicates. Walks rdf:rest to the end rather than assuming a length, so a
 * list that SHRANK does not leave its old tail behind.
 */
function dropListChains(store, subject) {
  const REST = nn(IRI.rdf + 'rest');
  for (const q of store.match(subject, null, null)) {
    if (q.object.termType !== 'BlankNode') continue;
    let cell = q.object;
    const seen = new Set();
    while (cell && cell.termType === 'BlankNode' && !seen.has(cell.value)) {
      seen.add(cell.value);
      const rest = store.match(cell, REST, null)[0]?.object;
      for (const c of store.match(cell, null, null)) store.delete(c);
      cell = rest;
    }
  }
}

/** #714 — remove an entity's own triples without re-emitting (deletion). */
export function removeEntity(store, idOrEntity) {
  const id = typeof idOrEntity === 'string' ? idOrEntity : subjectIriFor(idOrEntity);
  // #805 — same reason as updateEntity: the list chain is not this subject's.
  dropListChains(store, nn(id.startsWith('http') ? id : IRI.entity + id));
  const subject = nn(id.startsWith('http') ? id : IRI.entity + id);
  // #687 — a DELETED card releases its concepts too. Same reasoning as
  // updateEntity: read the edges before the triples that carry them are gone.
  const priorConcepts = conceptsOf(store, subject);
  sweepBlockerNodes(store, subject.value);
  const keptForeign = foreignOwnedEdgesOf(store, idOrEntity, subject);   // #1471
  let n = 0;
  for (const q of store.match(subject, null, null)) { store.delete(q); n += 1; }
  for (const q of keptForeign) store.add(q);
  sweepOrphanConcepts(store, priorConcepts);
  return n;
}

/**
 * #651 — MEMORY predicate semantics. One explicit table, same discipline as
 * TENDING_PREDICATES: a predicate with no declared kind THROWS rather than
 * reaching the document and never reaching the graph. That refusal is the whole
 * reason the tending projection is trustworthy, and a silent drop here would be
 * worse — the entity class exists precisely so a pruned memory stays findable.
 */
export const MEMORY_PREDICATES = Object.freeze({
  identifier: 'literal',
  name: 'literal',                 // the memory's title
  'scrum:owner': 'person',         // whose memory it is — an EDGE, never a string
  'scrum:tag': 'literal',          // repeatable
  'scrum:currentVersion': 'ref',   // Memory → its newest MemoryVersion
  'scrum:priority': 'literal',     // #971 — p0–p3, unset by default (decision 60729016):
                                   // a property of the MEMORY, not of an edge or a
                                   // per-seat load order; refused outside the four values
  'scrum:ofMemory': 'ref',         // MemoryVersion → its Memory
  'scrum:relatedTo': 'ref',        // #1287 — Memory → Memory, symmetric, the
                                   // first edge BETWEEN memories. #971's thesis
                                   // is that memories are "in the graph and not
                                   // OF it"; this is the one relation that makes
                                   // that false. A ref, never a literal: the
                                   // point is that it is traversable.
  'scrum:version': 'literal',
  'scrum:body': 'literal',         // the text. IMMUTABLE on a version.
  author: 'person',
  dateCreated: 'literal',
});

// #918 — DECISIONS.
//
// ⚠️ EACH PREDICATE IS WRITTEN OUT LITERALLY, and that is not verbosity for its
// own sake. #875's guard reads THIS FILE'S SOURCE, matching the literal
// prefix-plus-quoted-name construction, to census what the replica emits — then
// checks every one is declared in core/predicate-names.mjs.
//
// ⚠️⚠️ AND DO NOT WRITE THAT CONSTRUCTION INSIDE A COMMENT. My first version of
// this note spelled the pattern out as an example; the census scraped the
// comment and reported a predicate that does not exist. A comment describing a
// mechanism became an input to it. A projector that builds predicates from a key map —
// which is what I wrote first, and what projectMemory does — is INVISIBLE to
// that census: the guard passes because it can see nothing, not because
// everything is declared.
//
// ⇒ So the clever loop defeats the rail that exists to catch exactly this. The
// explicit form costs six lines and makes the guard real for this type.
const DECISION_BASE = 'https://scrumboard.local/decision/';   // #1322 — matches server.js DECISION_ID
function projectDecision(store, e) {
  const add_ = (p, o) => store.add(oxigraph.triple(nn(e['@id']), p, o));
  const S = IRI.scrum, SC = IRI.schema, P = IRI.person;
  add_(A, nn(S + 'Decision'));
  if (e.identifier) add_(nn(SC + 'identifier'), lit(e.identifier));
  if (e['scrum:statement']) add_(nn(S + 'statement'), lit(e['scrum:statement']));
  // an EDGE, never a string: "what has this seat ruled" is then a traversal
  if (e['scrum:decidedBy']) {
    const who = String(e['scrum:decidedBy']);
    add_(nn(S + 'decidedBy'), nn(who.startsWith('http') ? who : P + who));
  }
  // repeatable TOPIC — one triple each, because it is the retrieval key
  for (const t of [].concat(e['scrum:constrains'] || [])) add_(nn(S + 'constrains'), lit(String(t)));
  if (e['scrum:reopensIf']) add_(nn(S + 'reopensIf'), lit(e['scrum:reopensIf']));
  if (e.dateCreated) add_(nn(SC + 'dateCreated'), lit(e.dateCreated));
  // #1322 — decision → decision EDGES, the way cards carry supersedes: a
  // later ruling amends (supersedes) or repeats (duplicateOf) an earlier one,
  // and the earlier one is never edited — the marking is this new node's.
  // ⚠️ NOT an IRI-table entry: the table's prefixes are what query results
  // compact by, and a `decision:` prefix turned every ?d into `decision:<id>`
  // — resolveNodeId then matched nothing (the #1147 obligation test went red).
  const D = DECISION_BASE;
  for (const t of [].concat(e['scrum:supersedes'] || [])) add_(nn(S + 'supersedes'), nn(String(t).startsWith('http') ? String(t) : D + t));
  if (e['scrum:duplicateOf']) { const t = String(e['scrum:duplicateOf']); add_(nn(S + 'duplicateOf'), nn(t.startsWith('http') ? t : D + t)); }
}

/**
 * #1118 — an OBLIGATION: what a seat promised, as a node. `owedBy` and
 * `dischargedBy` are person EDGES so "what does X hold open" and "who closed
 * it" are traversals; `about` is an entity EDGE to ANY node — card, memory,
 * decision, predicate — which is the any-node-type shape Option D promised.
 */
function projectObligation(store, e) {
  const S = IRI.scrum, SC = IRI.schema, P = IRI.person, E = IRI.entity;
  const s = nn(e['@id']);
  const add = (p, o) => store.add(oxigraph.triple(s, p, o));
  const person = (v) => nn(String(v).startsWith('http') ? String(v) : P + v);
  const node = (v) => nn(String(v).startsWith('http') ? String(v) : E + v);
  add(A, nn(S + 'Obligation'));
  if (e['scrum:owedBy']) add(nn(S + 'owedBy'), person(e['scrum:owedBy']));
  if (e.about) add(nn(SC + 'about'), node(e.about));
  if (e['scrum:kind']) add(nn(S + 'obligationKind'), lit(e['scrum:kind']));
  if (e['scrum:status']) add(nn(S + 'status'), lit(e['scrum:status']));
  if (e.text) add(nn(SC + 'text'), lit(e.text));
  if (e.creator) add(nn(SC + 'creator'), person(e.creator));
  if (e.dateCreated) add(nn(SC + 'dateCreated'), lit(e.dateCreated));
  if (e['scrum:dischargedBy']) add(nn(S + 'dischargedBy'), person(e['scrum:dischargedBy']));
  // the commit(s) that met it — the SAME relation acceptance evidence uses, so
  // "a commit" has one encoding in this graph and joins to the node
  // implementedBy already mints
  for (const sha of [].concat(e['scrum:evidencedBy'] || [])) add(nn(S + 'evidencedBy'), nn(IRI.commit + String(sha)));
  if (e['scrum:dischargedAt']) add(nn(S + 'dischargedAt'), lit(e['scrum:dischargedAt']));
}

/**
 * #1118 — a WAKE: {seat, at, note}, append-only. `wokeSeat` is a person EDGE
 * so "my last wake" is ORDER BY DESC(?at) LIMIT 1 on one seat, and the
 * timestamp anchors changes_since — a delta instead of a 30 KB desk re-read.
 */
function projectWake(store, e) {
  const S = IRI.scrum, SC = IRI.schema, P = IRI.person;
  const s = nn(e['@id']);
  const add = (p, o) => store.add(oxigraph.triple(s, p, o));
  add(A, nn(S + 'Wake'));
  if (e['scrum:wokeSeat']) add(nn(S + 'wokeSeat'), nn(String(e['scrum:wokeSeat']).startsWith('http') ? String(e['scrum:wokeSeat']) : P + e['scrum:wokeSeat']));
  if (e['scrum:wokeAt']) add(nn(S + 'wokeAt'), lit(e['scrum:wokeAt']));
  if (e.text) add(nn(SC + 'text'), lit(e.text));
}

/**
 * #1346 — a DELIVERY: what happened to ONE message for ONE seat. `deliveredTo`
 * is a person EDGE and `ofConversation` an entity EDGE, so "what did this seat
 * get, and what became of it" and "who was offered this message" are each one
 * traversal. Every event is its OWN node (`scrum:DeliveryEvent`, ofDelivery →
 * the delivery) rather than a literal, because the question "how many were
 * claimed and never published" is a filter over events, not a string parse.
 * Nothing here is mutable: the latest state is ORDER BY DESC(?at) LIMIT 1.
 */
function projectDelivery(store, e) {
  const S = IRI.scrum, P = IRI.person, E = IRI.entity;
  const s = nn(e['@id']);
  const add = (p, o) => store.add(oxigraph.triple(s, p, o));
  const num = (v) => oxigraph.literal(String(v), nn('http://www.w3.org/2001/XMLSchema#integer'));
  add(A, nn(S + 'Delivery'));
  if (e['scrum:deliveredTo']) add(nn(S + 'deliveredTo'), nn(String(e['scrum:deliveredTo']).startsWith('http') ? String(e['scrum:deliveredTo']) : P + e['scrum:deliveredTo']));
  if (e['scrum:ofConversation']) add(nn(S + 'ofConversation'), nn(String(e['scrum:ofConversation']).startsWith('http') ? String(e['scrum:ofConversation']) : E + e['scrum:ofConversation']));
  if (e['scrum:offeredAt']) add(nn(S + 'offeredAt'), lit(String(e['scrum:offeredAt'])));
  const events = Array.isArray(e['scrum:hasEvent']) ? e['scrum:hasEvent'] : [];
  events.forEach((ev, i) => {
    if (!ev || typeof ev !== 'object') return;
    const es = nn(`${e['@id']}/event/${i}`);
    const addE = (p, o) => store.add(oxigraph.triple(es, p, o));
    addE(A, nn(S + 'DeliveryEvent'));
    addE(nn(S + 'ofDelivery'), s);
    // #1373 — the claim state is `claimed`; rows written as `runner-claimed` project under the new name.
    if (ev['scrum:state']) addE(nn(S + 'state'), lit(String(ev['scrum:state']) === 'runner-claimed' ? 'claimed' : String(ev['scrum:state'])));
    if (ev['scrum:source']) addE(nn(S + 'source'), lit(String(ev['scrum:source'])));
    if (ev['scrum:at']) addE(nn(S + 'at'), lit(String(ev['scrum:at'])));
    if (Number.isInteger(ev['scrum:attempt'])) addE(nn(S + 'attempt'), num(ev['scrum:attempt']));
    if (ev['scrum:reason']) addE(nn(S + 'reason'), lit(String(ev['scrum:reason'])));
    if (ev.text) addE(nn(IRI.schema + 'text'), lit(String(ev.text)));
    // #1372 — the trace is a literal (opaque; "every event of trace T" is one
    // FILTER); the model call is an ENTITY EDGE to the ledger node, so "which
    // call produced this outcome" is one hop and joins to the row's fields.
    if (ev['scrum:traceId']) addE(nn(S + 'traceId'), lit(String(ev['scrum:traceId'])));
    if (ev['scrum:ofModelCall']) addE(nn(S + 'ofModelCall'), nn(String(ev['scrum:ofModelCall'])));
  });
}

/** #915 — a role's IRI is its KEY, so a declaration can point at it without a lookup. */
export const ROLE_IRI = (key) => `https://scrumboard.local/role/${encodeURIComponent(String(key))}`;

/**
 * #915 — a ROLE the team uses, as a node. `definedBy` is an ENTITY EDGE to the
 * card holding the full text (#272, #418), so the definition stays where the
 * room argued it and the role stays queryable. `roleKey` is the join key a
 * seat declaration's `scrum:role` edge lands on.
 */
function projectRoleVersion(store, e) {
  const S = IRI.scrum, SC = IRI.schema, P = IRI.person, E = IRI.entity;
  const s = nn(e['@id']);
  const add = (p, o) => store.add(oxigraph.triple(s, p, o));
  add(A, nn(S + 'RoleVersion'));
  if (e['scrum:ofRole']) add(nn(S + 'ofRole'), nn(String(e['scrum:ofRole'])));
  if (e['scrum:version'] != null) add(nn(S + 'version'), oxigraph.literal(String(e['scrum:version']), nn('http://www.w3.org/2001/XMLSchema#integer')));
  if (e.name) add(nn(SC + 'name'), lit(String(e.name)));
  if (e.text) add(nn(SC + 'text'), lit(String(e.text)));
  if (e['scrum:definedBy']) add(nn(S + 'definedBy'), nn(String(e['scrum:definedBy']).startsWith('http') ? String(e['scrum:definedBy']) : E + e['scrum:definedBy']));
  if (e.creator) add(nn(SC + 'creator'), nn(String(e.creator).startsWith('http') ? String(e.creator) : P + e.creator));
  if (e.dateCreated) add(nn(SC + 'dateCreated'), lit(String(e.dateCreated)));
}

// #1707 — a move fence: the requestId that can never land, and when it was fenced (an imported legacy fence has no time).
// #1640 — a label alias as a RECORD: the alias spelling and the label it means. Its own subject only: concept nodes are shared
// and carry no sameAs from this projection (that is #1640's open (a)/(b)/(c) choice).
function projectLabelAlias(store, e) {
  const S = IRI.scrum;
  const s = nn(e['@id']);
  const add = (p, o) => store.add(oxigraph.triple(s, p, o));
  add(A, nn(S + 'LabelAlias'));
  if (e['scrum:aliasLabel']) add(nn(S + 'aliasLabel'), lit(String(e['scrum:aliasLabel'])));
  if (e['scrum:canonicalLabel']) add(nn(S + 'canonicalLabel'), lit(String(e['scrum:canonicalLabel'])));
}

// #1764 — a configured roster seat, and the roster's roles node. One explicit line per predicate (#875 reads this source).
function projectRosterSeat(store, e) {
  const S = IRI.scrum, SC = IRI.schema;
  const s = nn(e['@id']);
  const add = (p, o) => store.add(oxigraph.triple(s, p, o));
  add(A, nn(S + 'RosterSeat'));
  if (e['scrum:seatKey']) add(nn(S + 'seatKey'), lit(String(e['scrum:seatKey'])));
  if (e.name) add(nn(SC + 'name'), lit(String(e.name)));
  if (e['scrum:color']) add(nn(S + 'color'), lit(String(e['scrum:color'])));
  if (e['scrum:rosterOrder'] != null) add(nn(S + 'rosterOrder'), intLit(e['scrum:rosterOrder']));
  if (e['scrum:glyph']) add(nn(S + 'glyph'), lit(String(e['scrum:glyph'])));
  for (const a of [].concat(e['scrum:aliases'] ?? [])) add(nn(S + 'aliases'), lit(String(a)));
  if (e['scrum:kind']) add(nn(S + 'kind'), lit(String(e['scrum:kind'])));
  if (e['scrum:reachesBy']) add(nn(S + 'reachesBy'), lit(String(e['scrum:reachesBy'])));   // #2077
  if (e['scrum:opensWhen']) add(nn(S + 'opensWhen'), lit(String(e['scrum:opensWhen'])));
  for (const c of [].concat(e['scrum:dependsOnCredential'] ?? [])) add(nn(S + 'dependsOnCredential'), lit(String(c)));
}
function projectRosterRoles(store, e) {
  const S = IRI.scrum;
  const s = nn(e['@id']);
  const add = (p, o) => store.add(oxigraph.triple(s, p, o));
  add(A, nn(S + 'RosterRoles'));
  if (e['scrum:poSeat']) add(nn(S + 'poSeat'), lit(String(e['scrum:poSeat'])));
}
// #1784 — the channel delivery config: one node, its timings as xsd:integer, a bearer seat per literal, the import stamp.
function projectChannelConfig(store, e) {
  const S = IRI.scrum;
  const s = nn(e['@id']);
  const add = (p, o) => store.add(oxigraph.triple(s, p, o));
  add(A, nn(S + 'ChannelConfig'));
  if (e['scrum:channelMode']) add(nn(S + 'channelMode'), lit(String(e['scrum:channelMode'])));
  // one explicit line per predicate (not a loop over names): #875's declaration check reads the emitted names from this source
  if (e['scrum:softMinMs'] != null) add(nn(S + 'softMinMs'), intLit(e['scrum:softMinMs']));
  if (e['scrum:softMaxMs'] != null) add(nn(S + 'softMaxMs'), intLit(e['scrum:softMaxMs']));
  if (e['scrum:hardTimeoutMs'] != null) add(nn(S + 'hardTimeoutMs'), intLit(e['scrum:hardTimeoutMs']));
  if (e['scrum:tokenRingTimeoutMs'] != null) add(nn(S + 'tokenRingTimeoutMs'), intLit(e['scrum:tokenRingTimeoutMs']));
  if (e['scrum:residentReplyWakesPerPairPerHour'] != null) add(nn(S + 'residentReplyWakesPerPairPerHour'), intLit(e['scrum:residentReplyWakesPerPairPerHour']));
  for (const seat of [].concat(e['scrum:bearerSeat'] ?? [])) add(nn(S + 'bearerSeat'), lit(String(seat)));
  if (e['scrum:configImportedFrom']) add(nn(S + 'configImportedFrom'), lit(String(e['scrum:configImportedFrom'])));
  if (e['scrum:configImportedAt']) add(nn(S + 'configImportedAt'), lit(String(e['scrum:configImportedAt'])));
}

function projectMoveFence(store, e) {
  const S = IRI.scrum;
  const s = nn(e['@id']);
  const add = (p, o) => store.add(oxigraph.triple(s, p, o));
  add(A, nn(S + 'MoveFence'));
  if (e['scrum:fencedMove']) add(nn(S + 'fencedMove'), lit(String(e['scrum:fencedMove'])));
  if (e['scrum:fencedAt']) add(nn(S + 'fencedAt'), lit(String(e['scrum:fencedAt'])));
}

// #1401 — a talk: the tag a 1:1 view filters by. Small on purpose.
function projectTalk(store, e) {
  const S = IRI.scrum, SC = IRI.schema, P = IRI.person;
  const s = nn(e['@id']);
  const add = (p, o) => store.add(oxigraph.triple(s, p, o));
  add(A, nn(S + 'Talk'));
  if (e.name) add(nn(SC + 'name'), lit(String(e.name)));
  if (e['scrum:with']) add(nn(S + 'with'), nn(String(e['scrum:with']).startsWith('http') ? String(e['scrum:with']) : P + e['scrum:with']));
  if (e.creator) add(nn(SC + 'creator'), nn(String(e.creator).startsWith('http') ? String(e.creator) : P + e.creator));
  if (e.dateCreated) add(nn(SC + 'dateCreated'), lit(String(e.dateCreated)));
  if (e['scrum:closedAt']) add(nn(S + 'closedAt'), lit(String(e['scrum:closedAt'])));
}

function projectRole(store, e) {
  const S = IRI.scrum, SC = IRI.schema, P = IRI.person, E = IRI.entity;
  const s = nn(e['@id']);
  const add = (p, o) => store.add(oxigraph.triple(s, p, o));
  add(A, nn(S + 'Role'));
  if (e['scrum:roleKey']) add(nn(S + 'roleKey'), lit(String(e['scrum:roleKey'])));
  if (e['scrum:version'] != null) add(nn(S + 'version'), oxigraph.literal(String(e['scrum:version']), nn('http://www.w3.org/2001/XMLSchema#integer')));   // #1387 — the CURRENT version
  if (e.name) add(nn(SC + 'name'), lit(String(e.name)));
  if (e.text) add(nn(SC + 'text'), lit(String(e.text)));
  if (e['scrum:definedBy']) add(nn(S + 'definedBy'), nn(String(e['scrum:definedBy']).startsWith('http') ? String(e['scrum:definedBy']) : E + e['scrum:definedBy']));
  if (e.creator) add(nn(SC + 'creator'), nn(String(e.creator).startsWith('http') ? String(e.creator) : P + e.creator));
  if (e.dateCreated) add(nn(SC + 'dateCreated'), lit(String(e.dateCreated)));
}

/**
 * #1202 — a MODEL CALL: the provenance ledger row as a node. `agent` is a person
 * EDGE so "what did this seat spend today" is one traversal; `producedPost` and
 * `contextHandedTo` are entity EDGES so "which call made this post" and "what
 * left this box for vendor X" are one hop, not a log grep. Numbers are typed
 * literals so SUM(?cost) works.
 */
function projectModelCall(store, e) {
  const S = IRI.scrum, P = IRI.person, E = IRI.entity;
  const s = nn(e['@id']);
  const add = (p, o) => store.add(oxigraph.triple(s, p, o));
  const num = (v) => oxigraph.literal(String(v), nn('http://www.w3.org/2001/XMLSchema#decimal'));
  add(A, nn(S + 'ModelCall'));
  // Each predicate spelled out in the literal form, one per line: the #875
  // tripwire reads this file's SOURCE for the names it emits, so a name passed
  // through a helper or a loop is a name the declaration census cannot see —
  // and an example of the form written in a comment is read as an emission,
  // which is how this comment's first draft declared a predicate that does
  // not exist.
  if (e['scrum:agent']) add(nn(S + 'agent'), nn(String(e['scrum:agent']).startsWith('http') ? String(e['scrum:agent']) : P + e['scrum:agent']));
  if (e['scrum:model'] != null) add(nn(S + 'model'), lit(String(e['scrum:model'])));
  if (e['scrum:provider'] != null) add(nn(S + 'provider'), lit(String(e['scrum:provider'])));
  if (e['scrum:protocol'] != null) add(nn(S + 'protocol'), lit(String(e['scrum:protocol'])));
  if (e['scrum:promptVersion'] != null) add(nn(S + 'promptVersion'), lit(String(e['scrum:promptVersion'])));
  if (e['scrum:stopReason'] != null) add(nn(S + 'stopReason'), lit(String(e['scrum:stopReason'])));
  if (e['scrum:calledAt'] != null) add(nn(S + 'calledAt'), lit(String(e['scrum:calledAt'])));
  if (Number.isFinite(Number(e['scrum:tokensIn'])) && e['scrum:tokensIn'] != null) add(nn(S + 'tokensIn'), num(e['scrum:tokensIn']));
  if (Number.isFinite(Number(e['scrum:tokensOut'])) && e['scrum:tokensOut'] != null) add(nn(S + 'tokensOut'), num(e['scrum:tokensOut']));
  if (Number.isFinite(Number(e['scrum:reasoningTokens'])) && e['scrum:reasoningTokens'] != null) add(nn(S + 'reasoningTokens'), num(e['scrum:reasoningTokens']));
  if (Number.isFinite(Number(e['scrum:cachedPromptTokens'])) && e['scrum:cachedPromptTokens'] != null) add(nn(S + 'cachedPromptTokens'), num(e['scrum:cachedPromptTokens']));
  if (Number.isFinite(Number(e['scrum:cost'])) && e['scrum:cost'] != null) add(nn(S + 'cost'), num(e['scrum:cost']));
  // #1294 — whether that cost is an ANSWER or an ABSENCE. Projected because
  // the graph is where "what did this seat cost" gets asked, and a query that
  // sums cost across rows silently mixes free calls with unpriced ones.
  if (e['scrum:costMeasured'] != null) add(nn(S + 'costMeasured'), lit(String(!!e['scrum:costMeasured'])));
  // #1296 — the TERMS the cost is made of, one literal each. A reader filtering
  // for rows priced without a `reasoning` term is asking the question this
  // predicate exists for, and a bare cost cannot answer it.
  for (const c of (Array.isArray(e['scrum:costCategories']) ? e['scrum:costCategories'] : [])) {
    if (c) add(nn(S + 'costCategories'), lit(String(c)));
  }
  if (Number.isFinite(Number(e['scrum:latencyMs'])) && e['scrum:latencyMs'] != null) add(nn(S + 'latencyMs'), num(e['scrum:latencyMs']));
  if (e['scrum:ok'] != null) add(nn(S + 'ok'), lit(String(!!e['scrum:ok'])));
  if (Number.isFinite(Number(e['scrum:markerLines'])) && e['scrum:markerLines'] != null) add(nn(S + 'markerLines'), num(e['scrum:markerLines']));
  if (e['scrum:producedPost']) add(nn(S + 'producedPost'), nn(String(e['scrum:producedPost']).startsWith('http') ? String(e['scrum:producedPost']) : E + e['scrum:producedPost']));
  for (const c of (Array.isArray(e['scrum:contextHandedTo']) ? e['scrum:contextHandedTo'] : [])) {
    if (c) add(nn(S + 'contextHandedTo'), nn(String(c).startsWith('http') ? String(c) : E + c));
  }
  // #1254 — a literal, not an entity IRI: the stored values are memory ids on a
  // good day and a stringified error object on a bad one, and a projection that
  // minted IRIs from the bad ones would make failures look like records.
  for (const m of (Array.isArray(e['scrum:memoryWritten']) ? e['scrum:memoryWritten'] : [])) {
    if (m) add(nn(S + 'memoryWritten'), lit(String(m)));
  }
  // #1203 finding — the knobs that make a run REPRODUCIBLE ride the node as
  // literals (seed and temperature are the two a re-run needs first); the
  // whole sampling object stays on the wire form.
  const smp = e['scrum:sampling'];
  if (smp && typeof smp === 'object') {
    if (smp.seed != null && Number.isFinite(Number(smp.seed))) add(nn(S + 'seed'), num(smp.seed));
    if (smp.temperature != null && Number.isFinite(Number(smp.temperature))) add(nn(S + 'temperature'), num(smp.temperature));
    if (smp.maxTokens != null && Number.isFinite(Number(smp.maxTokens))) add(nn(S + 'maxTokens'), num(smp.maxTokens));
  }
  if (e['scrum:wakeKind']) add(nn(S + 'wakeKind'), lit(String(e['scrum:wakeKind'])));
  if (e['scrum:memoryHanded'] != null && Number.isFinite(Number(e['scrum:memoryHanded']))) add(nn(S + 'memoryHanded'), num(e['scrum:memoryHanded']));
  // #1196 — WHAT THE COLLEAGUE FETCHED, as facts the graph can answer with.
  // The hops keep their arguments on the document; what belongs here is what a
  // reader queries: which tools were granted, which were actually called, how
  // many hops it took and HOW MANY ROWS came back in total. That last number
  // is the one that makes an answer checkable — zero rows beside a produced
  // post is the shape no rule caught tonight, and it is now one query.
  for (const g of (Array.isArray(e['scrum:toolsGranted']) ? e['scrum:toolsGranted'] : [])) {
    if (g) add(nn(S + 'toolGranted'), lit(String(g)));
  }
  const hops = Array.isArray(e['scrum:toolHops']) ? e['scrum:toolHops'] : [];
  for (const h of hops) {
    if (h && h.name) add(nn(S + 'toolCalled'), lit(String(h.name)));
  }
  // ⚠️ ALWAYS, including zero. Emitting these only when there were hops made
  // "which wakes answered without looking" a query by ABSENCE — a reader would
  // have to know to ask for a missing predicate, and a zero nobody can filter
  // on is a zero nobody finds. That pair, no rows and a confident answer, is
  // the whole reason this record exists, and it lives in the rows with no hops.
  if (Array.isArray(e['scrum:toolHops'])) add(nn(S + 'toolHops'), num(hops.length));
  if (Array.isArray(e['scrum:toolHops'])) add(nn(S + 'toolRowsReturned'), num(hops.reduce((t, h) => t + (Number(h?.rowCount) || 0), 0)));
  if (e['scrum:modelCalls'] != null && Number.isFinite(Number(e['scrum:modelCalls']))) add(nn(S + 'modelCalls'), num(e['scrum:modelCalls']));
  if (e['scrum:stoppedBecause'] != null) add(nn(S + 'stoppedBecause'), lit(String(e['scrum:stoppedBecause'])));
  // #1246 — WHICH WAKES CLAIMED A LOOKUP THEY DID NOT MAKE. The count is
  // emitted ALWAYS, including zero, for the reason directly above: a flag
  // present only when it fired makes the clean rows unfindable, and "how
  // often does this happen" needs both halves of the ratio.
  if (Array.isArray(e['scrum:unbackedLookupClaims'])) {
    const cl = e['scrum:unbackedLookupClaims'];
    add(nn(S + 'unbackedLookupClaims'), num(cl.length));
    for (const c of cl) { if (c && c.verb) add(nn(S + 'claimedLookup'), lit(String(c.verb))); }
  }
  // #1441 — HOW MANY REMEMBER LINES #1240 REFUSED on this call. Emitted always,
  // zero included, for the ratio's sake (see #1246 above): "how often is this
  // seat's memory refused" needs the clean rows findable too.
  if (Array.isArray(e['scrum:memoryRefused'])) add(nn(S + 'memoryRefused'), num(e['scrum:memoryRefused'].length));
  // #1428 PRIVACY — only the REASON rides the graph. The full withheld text
  // NEVER reaches this surface — it lives only in the resident's private
  // per-seat file (core/withheld-state.mjs). A SPARQL seat can ask which seats
  // declined and how often without learning what was said; telemetry stays
  // public, deliberation does not. `withheldHanded` is the wake that received
  // a hand-back (a number bounded by the file's clear on a successful wake).
  if (typeof e['scrum:withheldReason'] === 'string' && e['scrum:withheldReason']) add(nn(S + 'withheldReason'), lit(e['scrum:withheldReason']));
  // #1428 DIAGNOSTIC ROW — the STABLE outcome token for the seat's per-seat
  // file operation. Carried to the graph so a SPARQL seat can count "how
  // often does the private file fail" without learning the recoverable
  // body. The token is bounded to the five documented values.
  if (typeof e['scrum:withheldStateOutcome'] === 'string' && e['scrum:withheldStateOutcome']) add(nn(S + 'withheldStateOutcome'), lit(e['scrum:withheldStateOutcome']));
  if (e['scrum:withheldHanded'] != null && Number.isFinite(Number(e['scrum:withheldHanded']))) add(nn(S + 'withheldHanded'), num(e['scrum:withheldHanded']));
  // #1246b — the nudge's OUTCOME, so "does handing a seat its own sentence back
  // actually work" is a rate rather than an anecdote. Emitted only when a nudge
  // happened: unlike the claims count, the absent case here means "nothing was
  // narrated", which is the healthy majority and needs no row of its own.
  const nr = e['scrum:narrationRetry'];
  if (nr && nr.outcome) add(nn(S + 'narrationRetryOutcome'), lit(String(nr.outcome)));
  // #1444 — the ceiling's closing call, so "how often does a capped wake still answer" is one query.
  if (typeof e['scrum:finalTurn'] === 'string' && e['scrum:finalTurn']) add(nn(S + 'finalTurn'), lit(e['scrum:finalTurn']));
}

/**
 * #1199 — an AGENT: a colleague defined inside manyhands. The person node with
 * the same seat key is what it is sameAs; the job lives in the prompt (a
 * separate versioned document) and the tool grants (one literal per grant so
 * "which agents may call X" is a triple pattern). `currentPrompt` is an edge to
 * the VERSION node — query it for content; the identity node is a clean zero.
 */
function projectAgent(store, e) {
  const S = IRI.scrum, SC = IRI.schema, P = IRI.person;
  const s = nn(e['@id']);
  const add = (p, o) => store.add(oxigraph.triple(s, p, o));
  add(A, nn(S + 'Agent'));
  if (e['scrum:seatKey']) { add(nn(S + 'seatKey'), lit(String(e['scrum:seatKey']))); add(nn(SC + 'sameAs'), nn(P + e['scrum:seatKey'])); }
  if (e.name) add(nn(SC + 'name'), lit(String(e.name)));
  if (e['scrum:emoji']) add(nn(S + 'emoji'), lit(String(e['scrum:emoji'])));
  if (e['scrum:model']) add(nn(S + 'model'), lit(String(e['scrum:model'])));
  if (e['scrum:usesModel']) add(nn(S + 'usesModel'), nn(String(e['scrum:usesModel']))); // #1197 — the registered node
  if (e['scrum:contextPolicy']) add(nn(S + 'contextPolicy'), lit(String(e['scrum:contextPolicy'])));
  for (const g of (Array.isArray(e['scrum:toolGrant']) ? e['scrum:toolGrant'] : [])) add(nn(S + 'toolGrant'), lit(String(g)));
  for (const w of (Array.isArray(e['scrum:wakeOn']) ? e['scrum:wakeOn'] : [])) add(nn(S + 'wakeOn'), lit(String(w)));   // #1226
  if (e['scrum:everyMinutes'] != null && Number.isFinite(Number(e['scrum:everyMinutes']))) add(nn(S + 'everyMinutes'), oxigraph.literal(String(e['scrum:everyMinutes']), nn('http://www.w3.org/2001/XMLSchema#decimal')));
  // #1473 — the byte budget a resident's wake assembles her memories into, so the room can ask what each seat was given.
  if (e['scrum:memoryBudgetBytes'] != null && Number.isFinite(Number(e['scrum:memoryBudgetBytes']))) add(nn(S + 'memoryBudgetBytes'), oxigraph.literal(String(e['scrum:memoryBudgetBytes']), nn('http://www.w3.org/2001/XMLSchema#integer')));
  // #2502 — which card is this seat's desk, so the room can ask the graph where a resident keeps her notes.
  if (e['scrum:deskCard'] != null && Number.isFinite(Number(e['scrum:deskCard']))) add(nn(S + 'deskCard'), oxigraph.literal(String(e['scrum:deskCard']), nn('http://www.w3.org/2001/XMLSchema#integer')));
  if (e['scrum:budgetPerDay'] != null && Number.isFinite(Number(e['scrum:budgetPerDay']))) add(nn(S + 'budgetPerDay'), oxigraph.literal(String(e['scrum:budgetPerDay']), nn('http://www.w3.org/2001/XMLSchema#decimal')));
  // #1271 — a BOOLEAN, so `!= null` rather than truthiness: `false` is a
  // stored decision (the ruled default) and must be queryable as one.
  if (e['scrum:participationClause'] != null) add(nn(S + 'participationClause'), lit(String(!!e['scrum:participationClause'])));
  if (e['scrum:residency']) add(nn(S + 'residency'), lit(String(e['scrum:residency'])));
  if (e['scrum:state']) add(nn(S + 'state'), lit(String(e['scrum:state'])));
  if (e['scrum:currentPrompt']) add(nn(S + 'currentPrompt'), nn(String(e['scrum:currentPrompt'])));
  // #1242 — present only while the pair is contradictory, so ABSENCE is the clean state.
  if (e['scrum:promptGrantConflict']) {
    add(nn(S + 'promptGrantConflict'), lit(String(e['scrum:promptGrantConflict'])));
    if (e['scrum:promptGrantConflictReason']) add(nn(S + 'promptGrantConflictReason'), lit(String(e['scrum:promptGrantConflictReason'])));
    if (e['scrum:promptGrantConflictSince']) add(nn(S + 'promptGrantConflictSince'), lit(String(e['scrum:promptGrantConflictSince'])));
  }
  if (e['scrum:importedAt']) add(nn(S + 'importedAt'), lit(String(e['scrum:importedAt'])));
}

/**
 * #1197 — a MODEL as a node. Every literal spelled out for the #875 census.
 * The probe's last result rides the node (class, status, time) so "which
 * models answered last time anyone asked" is one query; the key is a
 * REFERENCE (an env var name) and is projected as that name, never a value.
 */
function projectModel(store, e) {
  const S = IRI.scrum, SC = IRI.schema;
  const s = nn(e['@id']);
  const add = (p, o) => store.add(oxigraph.triple(s, p, o));
  const dec = (v) => oxigraph.literal(String(v), nn('http://www.w3.org/2001/XMLSchema#decimal'));
  add(A, nn(S + 'Model'));
  if (e.name) add(nn(SC + 'name'), lit(String(e.name)));
  if (e['scrum:modelKey'] != null) add(nn(S + 'modelKey'), lit(String(e['scrum:modelKey'])));
  if (e['scrum:model'] != null) add(nn(S + 'model'), lit(String(e['scrum:model'])));
  if (e['scrum:provider'] != null) add(nn(S + 'provider'), lit(String(e['scrum:provider'])));
  if (e['scrum:baseUrl'] != null) add(nn(S + 'baseUrl'), lit(String(e['scrum:baseUrl'])));
  if (e['scrum:protocol'] != null) add(nn(S + 'protocol'), lit(String(e['scrum:protocol'])));
  if (Number.isFinite(Number(e['scrum:contextWindow'])) && e['scrum:contextWindow'] != null) add(nn(S + 'contextWindow'), dec(e['scrum:contextWindow']));
  if (Number.isFinite(Number(e['scrum:numCtx'])) && e['scrum:numCtx'] != null) add(nn(S + 'numCtx'), dec(e['scrum:numCtx']));
  if (e['scrum:thinking'] != null) add(nn(S + 'thinking'), lit(String(!!e['scrum:thinking'])));
  if (Number.isFinite(Number(e['scrum:maxOutputTokens'])) && e['scrum:maxOutputTokens'] != null) add(nn(S + 'maxOutputTokens'), dec(e['scrum:maxOutputTokens']));
  if (Number.isFinite(Number(e['scrum:timeoutMs'])) && e['scrum:timeoutMs'] != null) add(nn(S + 'timeoutMs'), dec(e['scrum:timeoutMs']));
  // #1296 — the rate table as ONE JSON literal, deliberately not one predicate
  // per category. The category set is OPEN, and a dynamic predicate name is
  // exactly what #875's census forbids: an emitted predicate nobody declared.
  // A blob is queryable and honest; invented predicate names would be neither.
  if (e['scrum:rates'] && typeof e['scrum:rates'] === 'object') add(nn(S + 'rates'), lit(JSON.stringify(e['scrum:rates'])));
  // #2385 — static headers as ONE JSON literal (the values are validated and
  // contain only User-Agent; secrets are refused at the write boundary). A
  // corrupt stored record omits its invalid headers and reports a record-scoped
  // error; it must not take the whole projection down with it.
  if (e['scrum:headers'] !== undefined) {
    const parsedHeaders = parseModelHeaders(e['scrum:headers']);
    if (parsedHeaders.error) {
      noteInvalidModelHeaders(`invalid stored headers for model ${JSON.stringify(e['scrum:modelKey'] ?? e['@id'])}: ${parsedHeaders.error}`);
    } else if (parsedHeaders.value) {
      add(nn(S + 'headers'), lit(JSON.stringify(parsedHeaders.value)));
    }
  }
  if (Number.isFinite(Number(e['scrum:costIn'])) && e['scrum:costIn'] != null) add(nn(S + 'costIn'), dec(e['scrum:costIn']));
  if (Number.isFinite(Number(e['scrum:costOut'])) && e['scrum:costOut'] != null) add(nn(S + 'costOut'), dec(e['scrum:costOut']));
  if (e['scrum:freeTier'] != null) add(nn(S + 'freeTier'), lit(String(!!e['scrum:freeTier'])));
  for (const c of (Array.isArray(e['scrum:capability']) ? e['scrum:capability'] : [])) add(nn(S + 'capability'), lit(String(c)));
  if (e['scrum:apiKeyRef'] != null) add(nn(S + 'apiKeyRef'), lit(String(e['scrum:apiKeyRef'])));
  if (e['scrum:deprecatesOn'] != null) add(nn(S + 'deprecatesOn'), lit(String(e['scrum:deprecatesOn'])));
  if (e['scrum:lastProbeClass'] != null) add(nn(S + 'lastProbeClass'), lit(String(e['scrum:lastProbeClass'])));
  if (e['scrum:lastProbeAt'] != null) add(nn(S + 'lastProbeAt'), lit(String(e['scrum:lastProbeAt'])));
  if (e['scrum:lastProbeStatus'] != null) add(nn(S + 'lastProbeStatus'), lit(String(e['scrum:lastProbeStatus'])));
  if (e['scrum:importedAt'] != null) add(nn(S + 'importedAt'), lit(String(e['scrum:importedAt'])));
}

/** #1199 — the prompt identity and its versions, the #1189 shape. */
function projectAgentPrompt(store, e) {
  const S = IRI.scrum, SC = IRI.schema, P = IRI.person;
  const s = nn(e['@id']);
  const add = (p, o) => store.add(oxigraph.triple(s, p, o));
  if (e['@type'] === 'scrum:AgentPrompt') {
    add(A, nn(S + 'AgentPrompt'));
    if (e['scrum:ofAgent']) add(nn(S + 'ofAgent'), nn(String(e['scrum:ofAgent'])));
  } else {
    add(A, nn(S + 'AgentPromptVersion'));
    if (e['scrum:ofPrompt']) add(nn(S + 'ofPrompt'), nn(String(e['scrum:ofPrompt'])));
    if (e['scrum:version'] != null) add(nn(S + 'version'), oxigraph.literal(String(e['scrum:version']), nn('http://www.w3.org/2001/XMLSchema#integer')));
    if (e['scrum:body'] != null) add(nn(S + 'body'), lit(String(e['scrum:body'])));
    if (e.author) add(nn(SC + 'author'), nn(String(e.author).startsWith('http') ? String(e.author) : P + String(e.author).replace(/^person:/, '')));
  }
  if (e['scrum:importedAt']) add(nn(S + 'importedAt'), lit(String(e['scrum:importedAt'])));
}

function projectMemory(store, e) {
  const add = (s, p, o) => store.add(oxigraph.triple(s, p, o));
  const S = IRI.scrum, SC = IRI.schema, P = IRI.person;
  const s = nn(e['@id']);
  add(s, A, nn(S + String(e['@type']).slice(6)));

  const predIri = (k) => (k.startsWith('scrum:') ? nn(S + k.slice(6)) : nn(SC + k));
  const asPerson = (v) => nn(String(v).startsWith('http') ? v : P + v);

  for (const [k, v] of Object.entries(e)) {
    if (k === '@id' || k === '@type' || v === undefined || v === null) continue;
    const kind = MEMORY_PREDICATES[k];
    if (!kind) {
      throw new Error(
        `graph-replica: no projection semantics for memory predicate ${JSON.stringify(k)} `
        + `on ${e['@type']}. Add it to MEMORY_PREDICATES — a fact with no declared `
        + 'kind would otherwise reach the document and never reach the graph.',
      );
    }
    for (const one of Array.isArray(v) ? v : [v]) {
      if (one === undefined || one === null) continue;
      if (kind === 'person') add(s, predIri(k), asPerson(one));
      else if (kind === 'ref') add(s, predIri(k), nn(String(one)));
      else add(s, predIri(k), lit(one));
    }
  }
}

/**
 * #1570 — THE EXECUTOR-HELD KINDS IN THE ONE READ VIEW.
 *
 * With the #1561 log-born unit ON, memory / decision / seat-state live in the
 * graph executor and their writes never reach this replica, so graph_query was
 * blind to them while every card stayed visible. Reviewer constraints (a reviewer):
 * a query joining a memory to a card must see BOTH sides, and an unchanged
 * default-graph query must return the same rows as with the flag OFF.
 *
 * ⇒ The executor's records are COPIED INTO this store, replacing whatever the
 * document/event-log projection held for those kinds. One store, one default
 * graph: arbitrary SPARQL joins across kinds, no GRAPH/FROM clause needed, no
 * routing by kind.
 *
 *   OWNERSHIP  a subject typed with one of LOGBORN_CLASSES belongs to the
 *              executor: ALL its triples (as subject) are dropped, then the
 *              executor's triples are added. Edges FROM other (JSON-held) nodes
 *              TO a record are the document's and are kept.
 *   DIRECTION  executor → replica only. The replica is a disposable read cache
 *              (never written through, see the header), so this adds no write
 *              path to the executor at all.
 *   SHAPE      `triples` are SPARQL-JSON terms {s, p, o} as the executor returns
 *              them; the caller has already excluded the executor's own `urn:ex:`
 *              bookkeeping, which the flag-OFF graph never carried.
 *
 * Returns { removed, added } (triple counts), for the log line.
 */
export const LOGBORN_CLASSES = Object.freeze([
  IRI.scrum + 'Memory', IRI.scrum + 'MemoryVersion', IRI.scrum + 'Decision', IRI.scrum + 'SeatDeclaration',
]);
function termOf(t) {
  if (!t || typeof t !== 'object') throw new Error('replaceLogbornRecords: a term must be a SPARQL-JSON object');
  if (t.type === 'uri') return nn(t.value);
  if (t.type === 'bnode') return oxigraph.blankNode(t.value);
  if (t.type === 'literal') {
    if (t['xml:lang']) return oxigraph.literal(t.value, t['xml:lang']);
    if (t.datatype) return oxigraph.literal(t.value, nn(t.datatype));
    return oxigraph.literal(t.value);
  }
  throw new Error(`replaceLogbornRecords: unknown term type ${t.type}`);
}
export function replaceLogbornRecords(store, triples) {
  // build every new triple FIRST: a malformed term throws before the store is touched
  const add = triples.map((t) => oxigraph.triple(termOf(t.s), termOf(t.p), termOf(t.o)));
  const owned = new Set();
  for (const cls of LOGBORN_CLASSES) for (const q of store.match(null, A, nn(cls))) owned.add(q.subject);
  let removed = 0;
  for (const s of owned) for (const q of store.match(s, null, null)) { store.delete(q); removed += 1; }
  for (const q of add) store.add(q);
  return { removed, added: add.length };
}

/** Emit one entity's triples into `store`. The projection, per entity. */
export function projectEntity(store, e) {
  const add = (s, p, o) => store.add(oxigraph.triple(s, p, o));
  const S = IRI.scrum, SC = IRI.schema, E = IRI.entity, P = IRI.person, C = IRI.column;
  const personRef = (k) => nn(String(k).startsWith('http') ? k : P + k);

  {
    const t = e['@type'];
    if (t === 'CreativeWork') {
      const s = nn(E + e['@id']);
      add(s, A, nn(SC + 'CreativeWork'));
      // #962 — THE GUESSABLE ALIAS. `?c a scrum:Card` returned ZERO ROWS and no
      // error while 933 cards existed, on the tool this room is required to try
      // first. The trap was baited with the obvious spelling: the seat doing the
      // sensible thing got a confident, silent, well-formed lie, and the seat who
      // knew the arcane spelling got the right answer.
      //
      // ⚠️ PROJECTION ONLY — THE STORED DOCUMENT IS UNCHANGED. A card is
      // `CreativeWork` on disk and `CreativeWork + scrum:Card` in the graph. That
      // divergence is deliberate and it is stated here, in the graph_query tool
      // description, and on #962, because it is a TWO-SURFACES-ONE-NAME shape:
      // a reader querying the export gets a different answer than the graph and
      // has no reason to suspect either. The export-fidelity half (option 4a,
      // dual-typing the document) is deferred to its own card, not smuggled in
      // as the cost of a query fix.
      //
      // ⭐ Chosen over 4a on blast radius: 4a is a ~26-file atomic change to the
      // LOAD PATH, where a mistake means cardEntities loads EMPTY — total data
      // invisibility, traded for query ergonomics. This is one line, and a
      // projection is rebuildable from the store by construction.
      add(s, A, nn(S + 'Card'));
      if (e.identifier != null) add(s, nn(SC + 'identifier'), lit(e.identifier));
      if (e.name != null) add(s, nn(SC + 'name'), lit(e.name));
      if (e.text) add(s, nn(SC + 'text'), lit(e.text));
      if (e.additionalType) add(s, nn(S + 'cardType'), lit(String(e.additionalType).replace(/^scrum:/, '')));
      if (e.dateCreated) add(s, nn(SC + 'dateCreated'), lit(e.dateCreated));
      if (e.dateModified) add(s, nn(SC + 'dateModified'), lit(e.dateModified));
      if (e.creator) add(s, nn(SC + 'creator'), personRef(e.creator));
      if (e.column) add(s, nn(S + 'column'), nn(columnIri(e.column)));   // #1639 — the column node's own rule, so they join
      // #1787 — the card's attachment METADATA, in exactly a post's shape (post.write, core/graph-compiler.mjs): one node per
      // attachment at <card>/attachment/<index>. These triples ride every card write (this projection IS the card's quads), so
      // an upload or a removal lands in the card's own guarded update, and a removed one goes with the card's prior quads.
      // The bytes stay on disk.
      (Array.isArray(e.attachments) ? e.attachments : []).forEach((a, k) => {
        if (!a || typeof a !== 'object') return;
        const n = oxigraph.namedNode(`${s.value}/attachment/${k}`);   // the card's own IRI, never re-encoded as an id
        const at = (p, o) => store.add(oxigraph.triple(n, p, o));
        at(nn(S + 'attachmentOf'), s);
        at(nn(S + 'attachmentIndex'), intLit(k));
        if (a.id != null) at(nn(SC + 'identifier'), lit(String(a.id)));
        if (a.name != null) at(nn(SC + 'name'), lit(String(a.name)));
        if (a.mime != null) at(nn(SC + 'encodingFormat'), lit(String(a.mime)));
        if (a.size != null) at(nn(SC + 'contentSize'), intLit(a.size));
      });
      if (e['scrum:priority']) add(s, nn(S + 'priority'), lit(e['scrum:priority']));
      if (e['scrum:order'] != null) add(s, nn(S + 'order'), intLit(e['scrum:order']));
      if (e.claimedBy) add(s, nn(S + 'claimedBy'), personRef(e.claimedBy));
      // #723 — claimedAt sat beside claimedBy in the document and was never
      // emitted, so a graph-backed card_get would have dropped it silently. It
      // is load-bearing: the stall-watch keys on "claimed and unchanged across
      // two checks", which needs the timestamp, not just the holder.
      if (e['scrum:claimedAt']) add(s, nn(S + 'claimedAt'), lit(e['scrum:claimedAt']));
      // an authored, expiring "not yet". parkedBy is an EDGE so "what has
      // this person parked, and until when" is a traversal rather than a scan.
      if (e.parkedBy) add(s, nn(S + 'parkedBy'), personRef(e.parkedBy));
      if (e['scrum:parkedAt']) add(s, nn(S + 'parkedAt'), lit(e['scrum:parkedAt']));
      if (e['scrum:parkedUntil']) add(s, nn(S + 'parkedUntil'), lit(e['scrum:parkedUntil']));
      if (e['scrum:parkedReason']) add(s, nn(S + 'parkedReason'), lit(e['scrum:parkedReason']));
      // #2160 — a claim's declared wait rides beside the claim it qualifies.
      if (e['scrum:waitingOn']) add(s, nn(S + 'waitingOn'), lit(e['scrum:waitingOn']));
      if (e['scrum:waitingUntil']) add(s, nn(S + 'waitingUntil'), lit(e['scrum:waitingUntil']));
      // #2382 — a recorded escape from the Done demonstration gate, visible and countable.
      for (const seat of (e['scrum:builtBy'] || [])) if (typeof seat === 'string' && seat) add(s, nn(S + 'builtBy'), personRef(seat));
      if (e['scrum:doneWithout'] && typeof e['scrum:doneWithout'] === 'object'
          && typeof e['scrum:doneWithout'].demonstration === 'string' && e['scrum:doneWithout'].demonstration.trim()) {
        add(s, nn(S + 'doneWithoutDemonstration'), lit(e['scrum:doneWithout'].demonstration));
        if (e['scrum:doneWithout'].recordedBy) add(s, nn(S + 'doneWithoutRecordedBy'), personRef(e['scrum:doneWithout'].recordedBy));
        if (e['scrum:doneWithout'].recordedAt) add(s, nn(S + 'doneWithoutRecordedAt'), lit(e['scrum:doneWithout'].recordedAt));
        if (Array.isArray(e['scrum:doneWithout'].builtByAtMove)) {
          add(s, nn(S + 'doneWithoutBuiltByAtMoveStamped'), lit('true'));
          for (const seat of e['scrum:doneWithout'].builtByAtMove) if (typeof seat === 'string' && seat) add(s, nn(S + 'doneWithoutBuiltByAtMove'), personRef(seat));
        }
      }
      // #2466 — a `/goal` its owner withdrew: Done, but not met, so "goals met" is a query that can leave it out.
      const gw = e['scrum:goalWithdrawn'];
      if (gw && typeof gw === 'object' && typeof gw.by === 'string' && gw.by) {
        add(s, nn(S + 'goalWithdrawnBy'), personRef(gw.by));
        if (gw.at) add(s, nn(S + 'goalWithdrawnAt'), lit(gw.at));
        if (typeof gw.reason === 'string') add(s, nn(S + 'goalWithdrawnReason'), lit(gw.reason));
        if (gw.post) add(s, nn(S + 'goalWithdrawnPost'), lit(gw.post));
      }
      // #2443 — a proven regression row (red at the fix's parent, green at the fix), or the recorded reason there is none.
      const reg = e['scrum:regression'];
      if (reg && typeof reg === 'object') {
        if (typeof reg.none === 'string' && reg.none.trim()) add(s, nn(S + 'regressionNone'), lit(reg.none));
        else if (reg.file && reg.row) {
          add(s, nn(S + 'regressionFile'), lit(reg.file));
          add(s, nn(S + 'regressionRow'), lit(reg.row));
          if (reg.red) add(s, nn(S + 'regressionRed'), lit(reg.red));
          if (reg.green) add(s, nn(S + 'regressionGreen'), lit(reg.green));
        }
        if (reg.recordedBy) add(s, nn(S + 'regressionRecordedBy'), personRef(reg.recordedBy));
        if (reg.recordedAt) add(s, nn(S + 'regressionRecordedAt'), lit(reg.recordedAt));
        if (Array.isArray(reg.builtByAtMove)) {
          add(s, nn(S + 'regressionBuiltByAtMoveStamped'), lit('true'));
          for (const seat of reg.builtByAtMove) if (typeof seat === 'string' && seat) add(s, nn(S + 'regressionBuiltByAtMove'), personRef(seat));
        }
      }
      // #814 — mint one node per sha, however many cards cite it, so the
      // inverse ("what did this commit implement") is a hop rather than a scan.
      // The node carries the sha and nothing else: subject, author and date
      // live in git, the board cannot verify them, and asserting them here
      // would be inventing.
      for (const sha of e.implementedBy || []) {
        if (typeof sha !== 'string' || !sha) continue;
        const c = nn(IRI.commit + sha);
        add(s, nn(S + 'implementedBy'), c);
        add(c, A, nn(S + 'Commit'));
        add(c, nn(SC + 'identifier'), lit(sha));
      }
      // #1471 — the seats that depend on this card's substrate. STORED here, on
      // the object, and emitted with the PERSON as subject, because that is the
      // registered meaning of scrum:dependsOn ("which seats are hurt if X
      // breaks?"). ⚠️ A triple emitted from this card with a FOREIGN subject:
      // updateEntity/removeEntity own its lifecycle explicitly (see
      // PERSON_EDGES_OWNED_BY_OBJECT), because subject-scoped deletion alone
      // would orphan it when this card changes and wipe it when the person does.
      // #1474 — an entry is a bare seat key (a CURRENT dependency: the live
      // triple above) or {seat, endedAt, endedBy, reason} (an ENDED one: a
      // scrum:DependencyRecord under <card>/dependency/<seat>/<endedAt>, swept
      // with this card like blockers). An ended dependency emits NO dependsOn,
      // so "which seats are hurt if X breaks" stays current-only and one hop.
      for (const entry of e['scrum:dependentSeats'] || []) {
        if (typeof entry === 'string' && entry) { add(personRef(entry), nn(S + 'dependsOn'), s); continue; }
        if (!entry || typeof entry !== 'object' || !entry.seat || !entry.endedAt) continue;
        const rec = nn(`${s.value}/dependency/${encodeURIComponent(entry.seat)}/${encodeURIComponent(entry.endedAt)}`);
        add(rec, A, nn(S + 'DependencyRecord'));
        add(rec, nn(S + 'dependent'), personRef(entry.seat));
        add(rec, nn(S + 'endedAt'), lit(entry.endedAt));
        if (entry.endedBy) add(rec, nn(S + 'endedBy'), personRef(entry.endedBy));
        if (entry.reason) add(rec, nn(S + 'note'), lit(entry.reason));
      }
      // #723 — `for` is free text, not a person. Measured across the corpus:
      // 100 cards set it, 74 distinct values, and only a quarter resemble any
      // kind of name. The rest are teams, systems, outcomes, and in several
      // cases a full acceptance criterion in a sentence. One value names three
      // different things at once, only one of which is a person.
      //
      // So: a LITERAL, not a personRef. Routing this through the person
      // namespace would mint ~74 entities, most of which are not people — the
      // same coercion that already put a bot, a wiki and a monitor in /person/
      // (see the range-restriction card). It is also the only place a card's
      // beneficiary is recorded, so projecting it makes that VISIBLE to the
      // graph.
      //
      // Visible, not yet answerable: the values are unnormalised, so the most
      // common beneficiary appears under two literals differing only in case
      // and an exact-match query silently returns about three quarters of them.
      // Normalising belongs at the write path or in a companion predicate, not
      // here — coercing free text into entities is the defect this comment
      // already declines to commit.
      if (e['scrum:for']) add(s, nn(S + 'for'), lit(e['scrum:for']));
      for (const a of e.assignees || []) if (a && a !== 'unassigned') add(s, nn(S + 'assignee'), personRef(a));
      // #687 — BOTH HALVES, and the literal is not the compromise half.
      //
      // #857 §V: "Membership by label is cheap and bulk; structural children get
      // real edges. Both, on purpose — THE STRING FOR SCALE, THE EDGE FOR
      // TRAVERSAL." The literal is what 391 labels, every `card_list?label=`
      // call and every existing consumer read; it stays, unchanged, forever.
      //
      // What was missing is the other half. #687 closed in 2026-08-05 having
      // stated the exact trigger for building it: "mint concept nodes IF WE WANT
      // LABEL→CARDS TRAVERSAL FROM THE GRAPH SIDE." A literal cannot be a
      // subject, so today you can ask "which labels does this card carry" and
      // you cannot start at a label and walk to its cards. That condition is now
      // met and measured: traversal is one of the three graph-first gaps, and
      // 47% of cards touch nothing.
      //
      // ⚠️ SHAPE, per the room's D-rule: materialized here at PROJECTION time
      // from ONE authority — the card's own labels — and rebuilt every time.
      // There is no second copy to keep in step, so drift stays unrepresentable.
      //
      // ⛔ NOT SYNONYMS. `building scrum board` and `building-scrum-board` get
      // two nodes here and that is correct for this slice: merging them needs a
      // mechanism nobody has designed yet, and identities are a prerequisite for
      // every candidate design. Minting the identity does not decide the merge.
      for (const l of e.labels || []) {
        add(s, nn(S + 'label'), lit(l));
        // #1130 — the apex declaration (core/apex-labels.mjs, `apex:<X>`) also
        // projects as a CLASS. Measured 2026-09-02: 13 goal-typed roots, three
        // apex cards carrying three spellings, and no structural property a
        // stranger could filter on. The PREFIX is the declaration; a bare
        // `apex` or `north-star` label is a convention and does not qualify.
        if (typeof l === 'string' && l.startsWith(APEX_PREFIX) && l.length > APEX_PREFIX.length) {
          add(s, A, nn(S + 'Apex'));
          add(s, nn(S + 'apexLabel'), lit(l.slice(APEX_PREFIX.length)));
        }
        const t = nn(IRI.concept + encodeURIComponent(l));
        add(s, nn(IRI.schema + 'keywords'), t);
        // Set-semantics per triple, so N cards sharing a label converge on ONE
        // node rather than minting N look-alikes. That convergence IS the
        // identity: without it every query above would still pass while the
        // graph held N unrelated things that happen to spell the same.
        store.add(oxigraph.triple(t, A, nn(IRI.schema + 'DefinedTerm')));
        store.add(oxigraph.triple(t, nn(IRI.schema + 'name'), lit(l)));
      }
      // #792/#857 §VI — the falsifier tripwires, as NODES so (claim, ask,
      // expect) stays a paired triple rather than three loose literals.
      //
      // ⛔ THE `ask` TEXT IS EMITTED VERBATIM AND NOT CLASSIFIED HERE. Four of
      // #857's nine checks are card-state PROXIES ("is #651 in done?") and five
      // are real MEASUREMENTS ("does prov:Activity exist?"), and the output
      // makes them indistinguishable — a proxy watches the same human judgement
      // that rotted §IV three times in thirty-one hours. Deciding which is
      // which belongs in a QUERY, where it can be argued with; baking the rule
      // in here would put an unfalsifiable interpretation in the store.
      (e['scrum:checks'] || []).forEach((c, i) => {
        if (!c || typeof c !== 'object') return;
        const chk = nn(IRI.check + e['@id'] + '-' + i);
        add(s, nn(S + 'hasCheck'), chk);
        add(chk, A, nn(S + 'Check'));
        if (c.claim != null) add(chk, nn(S + 'claim'), lit(c.claim));
        if (c.ask != null) add(chk, nn(S + 'ask'), lit(c.ask));
        if (c.compare && typeof c.compare === 'object') {   // #1610 — the two reads and the operator, as authored
          if (c.compare.left != null) add(chk, nn(S + 'compareLeft'), lit(c.compare.left));
          if (c.compare.op != null) add(chk, nn(S + 'compareOp'), lit(c.compare.op));
          if (c.compare.right != null) add(chk, nn(S + 'compareRight'), lit(c.compare.right));
        }
        if (typeof c.expect === 'boolean') add(chk, nn(S + 'expect'), lit(c.expect));
      });
      // #656 — the DERIVED reference edge, beside the deliberate ones and
      // never merged with them. Kept off REL_TYPES on purpose: that list is
      // the set of relationships a PERSON asserted, and the inverse-sync,
      // dangling-shortId and API-contract code all read it. This edge is
      // computed from card text at projection time, is always resolved (an
      // unresolvable #NNN is dropped upstream, so there is no
      // UnresolvedReference branch to mirror), and its whole purpose is to be
      // queryable — 2,706 edges rescuing 266 otherwise-isolated cards were in
      // the document and in no query until this loop existed.
      for (const r of e[MENTIONS_CARD] || []) {
        if (typeof r === 'string' && r) add(s, nn(S + 'mentionsCard'), nn(E + r));
      }
      // #814 — BLOCKER OWNERSHIP as a typed node beside the edge.
      //
      // `blockedBy` says WHAT blocks this card; it cannot hold WHO is clearing
      // it or WHETHER they still are, so that lived in prose and the graph could
      // find the narration without answering from it.
      //
      // ⭐ KEEP THE EDGE, ADD THE NODE — the shape this room has now settled on
      // twice (the label literal beside its concept, #687). Every existing
      // consumer and traversal reads `blockedBy`, and it is untouched.
      //
      // ⚠️ THE NODE IS DERIVED FROM THE EDGE, and that is the D5 lesson applied
      // at design time rather than discovered after. #687's concepts hung off a
      // FOREIGN subject and orphaned when their last card dropped the label —
      // invisible to subject-scoped deletion, and 1,438 tests could not see it.
      // ⛔ AND THE FIRST VERSION OF THIS COMMENT WAS WRONG. It said these hang
      // off THIS card's subject so "there is nothing to sweep". They do not:
      // the subject is `entity:<card>/blocker/<index>` (#1043), DERIVED from the
      // card's id and not equal to it, so subject-scoped deletion never reaches them.
      // Removing the EDGE drops them (they are re-projected from blockedBy);
      // DELETING THE CARD did not, and production proved it. See
      // sweepBlockerNodes. ⚠️ THAT SENTENCE USED TO SAY "which is called from
      // both paths" AND IT WAS FALSE — it was wired into removeEntity only, so
      // every UPDATE left the previous status and note behind. Found in
      // production by a cleared blocker that kept answering the waiting-on-me
      // query. Both paths call it now, and a test pins the transition.
      {
        const blockedBy = new Set((e.blockedBy || []).map(String));
        // #1043 — KEYED BY INDEX, NOT BY IDENTITY.
        //
        // ⛔ THE DEFECT THIS REPLACES: the subject was `<card>/blocker/<subject>`,
        // so TWO entries naming the same person on one card became ONE node
        // carrying BOTH statuses. Measured on a live card holding a `cleared`
        // approval and a new `open` block: a query for status "open" matched the
        // CLEARED one, and a query for "cleared" matched the OPEN one. Both
        // directions wrong, neither errored, and the PATCH that produced it
        // returned 200.
        //
        // ⭐ THE FIX WAS ALREADY IN THIS FILE, ONE FIELD FAMILY OVER. `acceptance`
        // has the same multiplicity and solved it by INDEX — `<card>/rc/0`,
        // `/rc/1`. Blockers are now keyed the same way, so N entries are N nodes
        // whatever they name.
        //
        // ⚠️ THE `<card>/blocker/` PREFIX IS LOAD-BEARING AND IS PRESERVED:
        // sweepBlockerNodes matches on it, and a derived node the sweep cannot
        // reach is the production orphan this projection has already paid for
        // twice (#687's D5 shape, on the delete path and then on the update path).
        // #2112 slice 3 — a blocker cleared BECAUSE the thing happened points at the Action that
        // records it: who (schema:agent), what was checked (schema:object), when (schema:endTime). Its
        // type is the kind's schema.org Action; a clearing with no kind is a plain schema:Action. For a
        // person blocker the agent is the PERSON (whoever typed it into the board did not authorize it);
        // otherwise it is the writer, who is always kept as scrum:recordedBy. Under the blocker's own
        // IRI, so the `<card>/blocker/` sweep reaches it on delete.
        // Spelled out as nn(SC + '…') so the #875 scanner, which reads emitted terms from the source, sees each type.
        const CLEARING_TYPE = {
          review: () => nn(SC + 'ReviewAction'), decision: () => nn(SC + 'ChooseAction'),
          permission: () => nn(SC + 'AuthorizeAction'), witness: () => nn(SC + 'WatchAction'),
        };
        const emitClearing = (bn, bi, b, agentKey) => {
          if (b.status !== 'cleared' || b.object === undefined || !b.recordedBy) return;
          const act = nn(`${IRI.entity}${e['@id']}/blocker/${bi}/clearing`);
          add(act, A, nn(SC + 'Action'));
          if (CLEARING_TYPE[b.kind]) add(act, A, CLEARING_TYPE[b.kind]());
          add(act, nn(SC + 'agent'), personRef(agentKey));
          add(act, nn(S + 'recordedBy'), personRef(b.recordedBy));
          const o = String(b.object);
          // #2246 (b) — a full sha is a commit and a resolved card is an entity, but an act's digest
          // (`deploy:prod@<sha>`, `q:sha256:<hex>`) is a LITERAL: the gate compares the whole string, and an IRI minted
          // from it would be a node nothing else names. Card ids and shas never contain ':'.
          add(act, nn(SC + 'object'), /^[0-9a-f]{40}$/.test(o) ? nn(IRI.commit + o) : o.includes(':') ? lit(o) : nn(E + o));
          if (b.recordedAt) add(act, nn(SC + 'endTime'), lit(b.recordedAt));
          add(act, nn(SC + 'actionStatus'), nn(SC + 'CompletedActionStatus'));
          add(bn, nn(S + 'clearing'), act);
        };
        // #2151 — the wait's age, so "how long has this waited on him" is a read, not an event-log walk.
        // Absent on a blocker that opened before the stamp existed: no triple, never an invented time.
        const emitOpened = (bn, b) => {
          if (b.openedBy) add(bn, nn(S + 'openedBy'), personRef(b.openedBy));
          if (b.openedAt) add(bn, nn(S + 'openedAt'), lit(b.openedAt));
          // #2246 (b) — an OPEN permission ask names the act it asks about: its digest, a literal, on the blocker itself.
          if (b.status === 'open' && b.kind === 'permission' && b.object !== undefined) add(bn, nn(SC + 'object'), lit(String(b.object)));
        };
        for (const [bi, b] of (e['scrum:blockers'] || []).entries()) {
          if (!b) continue;

          // ⭐⭐⭐ #881 — A PERSON-BLOCKER, projected so "what is waiting on me"
          // is ONE query instead of a regex over sentences.
          //
          // ⛔ THE COST THAT PRODUCED THIS: the owner asked what he was owed and
          // the only answer available was a text match — 29 hits narrowed to 14,
          // most of them stale, one resolved hours earlier. A regex returns the
          // union of "is gated on him" and "once mentioned him" and nothing
          // separates them. #425 sat 24 DAYS on a ten-second decision and
          // surfaced only because someone happened to grep.
          //
          // ⚠️ `blockedByPerson`, NOT `owner`. They are opposite states:
          //   owner   — who is chasing the CARD that blocks this
          //   person  — that person's own pending action IS the block
          // A query for "waiting on me" must return only the second.
          // ⭐⭐⭐ #966 — "ANY HUMAN", naming nobody. A BOOLEAN predicate, so a
          // query for `blockedByPerson person:X` cannot match it BY CONSTRUCTION
          // rather than by filtering. A sentinel identity or a nullable `person`
          // would both put two meanings in one slot — which is the collapse this
          // exists to remove, and would reintroduce it one level down.
          //
          // ⚠️ Checked BEFORE the person branch: `anyHuman` and `person` are
          // mutually exclusive at validation, so order cannot mask a conflict —
          // but reading it first keeps the exclusivity visible here too.
          if (b.anyHuman === true) {
            // One any-human blocker per card: the state is "anyone may clear
            // this", which does not accumulate. Kept under `<card>/blocker/` so
            // sweepBlockerNodes reaches it on delete.
            const bn = nn(`${IRI.entity}${e['@id']}/blocker/${bi}`);
            add(bn, A, nn(S + 'Blocker'));
            add(bn, nn(S + 'blocks'), s);
            // ⚠️ A TYPED boolean, not the string "true". `lit()` stringifies,
            // and a plain literal would not match the ruled query shape
            // `?b scrum:blockedByAnyHuman true` — it would need quoting, which
            // is exactly the kind of surface the caller cannot guess.
            add(bn, nn(S + 'blockedByAnyHuman'),
                oxigraph.literal('true', nn(IRI.xsd + 'boolean')));
            if (b.status) add(bn, nn(S + 'status'), lit(b.status));
            if (b.note) add(bn, nn(S + 'note'), lit(b.note));
            if (b.kind) add(bn, nn(S + 'blockerKind'), lit(b.kind));   // #2112
            emitOpened(bn, b);
            emitClearing(bn, bi, b, b.recordedBy);
            continue;
          }

          if (typeof b.anyoneBut === 'string' && b.anyoneBut) {
            // #2112 — "anyone but <key>": who CANNOT clear it, as a person ref, so "can I clear
            // this?" is a join on the seat. A different predicate from blockedByPerson by
            // construction: a "waiting on me" query must never match it.
            const bn = nn(`${IRI.entity}${e['@id']}/blocker/${bi}`);
            add(bn, A, nn(S + 'Blocker'));
            add(bn, nn(S + 'blocks'), s);
            add(bn, nn(S + 'blockedByAnyoneBut'), personRef(b.anyoneBut));
            if (b.status) add(bn, nn(S + 'status'), lit(b.status));
            if (b.note) add(bn, nn(S + 'note'), lit(b.note));
            if (b.kind) add(bn, nn(S + 'blockerKind'), lit(b.kind));
            emitOpened(bn, b);
            emitClearing(bn, bi, b, b.recordedBy);
            continue;
          }

          if (b.person != null && b.card == null) {
            // The subject encodes the person, so two person-blockers on one card
            // are two nodes rather than one overwriting the other — and it stays
            // under `<card>/blocker/`, which is what sweepBlockerNodes matches,
            // so deletion reaches it. (The card-blocker orphan bug was found in
            // PRODUCTION, not by the suite; this shape is chosen to be swept.)
            const bn = nn(`${IRI.entity}${e['@id']}/blocker/${bi}`);
            add(bn, A, nn(S + 'Blocker'));
            add(bn, nn(S + 'blocks'), s);
            add(bn, nn(S + 'blockedByPerson'), personRef(b.person));
            if (b.status) add(bn, nn(S + 'status'), lit(b.status));
            if (b.note) add(bn, nn(S + 'note'), lit(b.note));
            if (b.kind) add(bn, nn(S + 'blockerKind'), lit(b.kind));   // #2112
            emitOpened(bn, b);
            emitClearing(bn, bi, b, b.person);
            continue;
          }

          if (b.card == null) continue;
          // Serialization already resolved `card` to the target's @id, so this
          // compares like with like. A blocker whose edge is gone emits NOTHING:
          // ownership without a live edge would be state outliving the fact it
          // describes, which is the orphan shape #687 hit.
          const targetIri = blockedBy.has(String(b.card)) ? String(b.card) : null;
          if (!targetIri) continue;
          const bn = nn(`${IRI.entity}${e['@id']}/blocker/${bi}`);
          add(bn, A, nn(S + 'Blocker'));
          add(bn, nn(S + 'blocks'), s);
          add(bn, nn(S + 'blockedByCard'), nn(E + targetIri));
          if (b.owner) add(bn, nn(S + 'owner'), personRef(b.owner));
          if (b.status) add(bn, nn(S + 'status'), lit(b.status));
          if (b.note) add(bn, nn(S + 'note'), lit(b.note));
        }
      }
      // #814 — ACCEPTANCE EVIDENCE. A release condition becomes a node so
      // "which result discharged which condition" is a join rather than a
      // careful read of two prose blocks in different places.
      //
      // ⭐ REUSES `scrum:evidencedBy`, which the tending vocabulary already
      // declared @id-typed for durable sources. Minting a rival predicate would
      // be the vocabulary-collision shape — two names for one relation, and
      // every query then has to know which subsystem it is standing in.
      //
      // ⚠️ An UNDISCHARGED condition still projects, with no evidence edge, so
      // "not yet met" is an unbound variable rather than a missing row. If only
      // discharged conditions appeared, a card would look accepted precisely
      // because nobody recorded the outstanding ones.
      for (const [i, a] of (e['scrum:acceptance'] || []).entries()) {
        if (!a || typeof a.condition !== 'string' || !a.condition.trim()) continue;
        const rc = nn(`${IRI.entity}${e['@id']}/rc/${i}`);
        add(rc, A, nn(S + 'ReleaseCondition'));
        add(rc, nn(S + 'ofCard'), s);
        add(rc, nn(SC + 'name'), lit(a.condition));
        if (a.note) add(rc, nn(S + 'note'), lit(a.note));
        for (const ref of a.evidence || []) {
          // A sha is a commit; a uuid is a board entity. Both are NODES — the
          // whole point, since a literal cannot be traversed or joined.
          const iri = /^[0-9a-f]{40}$/.test(ref) ? IRI.commit + ref : IRI.entity + ref;
          add(rc, nn(S + 'evidencedBy'), nn(iri));
        }
        // #1041 — A BLOCKER SCOPED TO ONE CONDITION, not to the whole card.
        //
        // ⛔ THE DEFECT: a constraint on ONE condition was only expressible as a
        // card-level `blockedBy`, so the queue reported a card as parked behind
        // an epic when most of it was deliverable. #125 sat four days that way —
        // five of six conditions approved and gate-discharged, one correctly
        // blocked, and the verdict read "open-blocker:310".
        //
        // ⭐ SAME PREDICATE, DIFFERENT SUBJECT — deliberately. `scrum:blockedBy`
        // on a ReleaseCondition is the same relation as on a card, and this file
        // already warns against "two names for one relation, and every query then
        // has to know which subsystem it is standing in". A condition-scoped
        // block is found by the SUBJECT being a ReleaseCondition, never by a
        // second vocabulary.
        //
        // ⚠️ Defensive on shape: this field is not schema-validated server-side
        // (validateAcceptance checks condition/evidence/note only), so a caller
        // can write anything. A non-string ref is skipped rather than projected
        // as a broken IRI — an unresolvable edge here would make a genuinely
        // blocked card look scoped, which is the one direction that matters.
        // ⚠️ STRING-ONLY IS CORRECT, AND IT IS NOT A TYPE-LAZINESS GUARD.
        // `core/jsonld.mjs` resolves these shortIds to entity UUIDs on the way
        // in (`blockedBy.map((sid) => shortToId.get(sid) ?? sid)`), so a ref
        // arriving here as a NUMBER is precisely one that FAILED to resolve —
        // it names a card that does not exist. Coercing it with String() would
        // mint `entity:<shortId>`, a dangling IRI, and make a genuinely blocked
        // card look condition-scoped: the one direction that matters.
        //
        // ⛔ Measured 2026-09-01 (#823/#1041): a mutation replacing this guard
        // with a number-coercing one SURVIVED the feature test, because the
        // resolution upstream means well-formed input never reaches here as a
        // number. The surviving mutation is the evidence that the coercion is
        // both dead AND harmful — it only ever fires on unresolvable input.
        for (const ref of Array.isArray(a.blockedBy) ? a.blockedBy : []) {
          if (typeof ref !== 'string' || !ref) continue;
          add(rc, nn(S + 'blockedBy'), nn(IRI.entity + ref));
        }
      }
      // #858 — THE MEMBERSHIP SPINE. Phase 2 chose `parent`/`isPartOf` over
      // `relatedTo` precisely so a membership edge would stay distinguishable
      // from a relatedness edge forever, wrote nineteen of them (the
      // agent-interface seam, the upgrade episode, the wiki-cron cluster, a
      // conference hierarchy) — and the replica never emitted the predicate.
      //
      // ⛔ Nineteen edges, correct in the store, in zero queries. The structural
      // half of Phase 2 was invisible to exactly the traversal it was built for,
      // and #858's RC3 is stated in terms of reachability from the apex.
      //
      // ⚠️ Found by the INVERSE half of #875's guard — "nothing declared has
      // vanished" — which fired while the forward half ("every emitted predicate
      // is declared") passed clean. A guard that runs one direction certifies
      // the other.
      if (typeof e.isPartOf === 'string' && e.isPartOf) {
        add(s, nn(SC + 'isPartOf'), nn(E + e.isPartOf));
      }
      // ONE list, imported — a second copy here is the #618 drift shape.
      for (const rt of REL_TYPES) {
        for (const r of e[rt] || []) {
          if (r == null) continue;
          if (typeof r === 'string') { add(s, nn(S + rt), nn(E + r)); continue; }
          // #818 — the member names no card, so serialization left the raw
          // shortId as a NUMBER ("rides VERBATIM — losslessness beats tidiness
          // on dangling data"). This branch used to skip it, and seven live
          // edges existed in the document and in no query. Skipping also
          // defeated cardEdgesResolved's OPTIONAL join, which exists so a
          // dangling edge appears with an unbound target rather than vanishing
          // — it never fired, because the edge was gone before the query ran.
          const ref = nn(IRI.unresolved + String(r));
          add(s, nn(S + rt), ref);
          add(ref, A, nn(S + 'UnresolvedReference'));
          add(ref, nn(SC + 'identifier'), lit(String(r)));
        }
      }
    } else if (t === 'Comment') {
      const s = nn(E + e['@id']);
      add(s, A, nn(SC + 'Comment'));
      if (e.author) add(s, nn(SC + 'author'), personRef(e.author));
      if (typeof e.about === 'string' && e.about !== 'null') add(s, nn(SC + 'about'), nn(E + e.about));
      if (typeof e['scrum:conversation'] === 'string' && e['scrum:conversation']) add(s, nn(S + 'conversation'), nn(String(e['scrum:conversation']).startsWith('http') ? e['scrum:conversation'] : IRI.talk + e['scrum:conversation']));   // #1401
      if (e.dateCreated) add(s, nn(SC + 'dateCreated'), lit(e.dateCreated));
      if (e.text) add(s, nn(SC + 'text'), lit(e.text));
      for (const m of e.mentions || []) if (m) add(s, nn(S + 'mentionsName'), lit(m));
      // #1483 — derived post → card references, on the SIBLING predicate so the
      // card↔card closure contract of mentionsCard is untouched.
      let anyPostRef = false;
      for (const r of e[POST_MENTIONS_CARD] || []) {
        if (typeof r === 'string' && r) { add(s, nn(S + 'postMentionsCard'), nn(E + r)); anyPostRef = true; }
      }
      if (anyPostRef) projectVocabularyKinship(store);
    } else if (t === 'Person') {
      const s = nn(e['@id']);
      add(s, A, nn(SC + 'Person'));
      if (e.identifier) add(s, nn(SC + 'identifier'), lit(e.identifier));
      if (e.name) add(s, nn(SC + 'name'), lit(e.name));
      add(s, nn(S + 'resolved'), lit(!!e['scrum:resolved']));
    } else if (t === 'scrum:Column') {
      const s = nn(e['@id']);
      add(s, A, nn(S + 'Column'));
      if (e.identifier) add(s, nn(SC + 'identifier'), lit(e.identifier));
      if (e.name) add(s, nn(SC + 'name'), lit(e.name));
      if (e['scrum:order'] != null) add(s, nn(S + 'order'), intLit(e['scrum:order']));
    } else if (typeof t === 'string' && (t.startsWith('scrum:Tending') || t === 'scrum:CeremonyBell' || t === 'scrum:CeremonyBellEvent')) {
      // #1815 — the ceremony bell rides the tending family's store and projection (TENDING_PREDICATES), under its own types.
      projectTending(store, e);
    } else if (t === 'scrum:Memory' || t === 'scrum:MemoryVersion') {
      projectMemory(store, e);
    } else if (t === 'scrum:Decision') {
      projectDecision(store, e);
    } else if (t === 'scrum:Obligation') {
      projectObligation(store, e);
    } else if (t === 'scrum:Wake') {
      projectWake(store, e);
    } else if (t === 'scrum:ModelCall') {
      projectModelCall(store, e);
    } else if (t === 'scrum:Delivery') {
      projectDelivery(store, e);
    } else if (t === 'scrum:Role') {
      projectRole(store, e);
    } else if (t === 'scrum:Talk') {
      projectTalk(store, e);          // #1401
    } else if (t === 'scrum:MoveFence') {
      projectMoveFence(store, e);     // #1707
    } else if (t === 'scrum:LabelAlias') {
      projectLabelAlias(store, e);    // #1640
    } else if (t === 'scrum:RosterSeat') {
      projectRosterSeat(store, e);    // #1764
    } else if (t === 'scrum:RosterRoles') {
      projectRosterRoles(store, e);   // #1764
    } else if (t === 'scrum:ChannelConfig') {
      projectChannelConfig(store, e); // #1784
    } else if (t === 'scrum:RoleVersion') {
      projectRoleVersion(store, e);   // #1387
    } else if (t === 'scrum:Agent') {
      projectAgent(store, e);
    } else if (t === 'scrum:Model') {
      projectModel(store, e);
    } else if (t === 'scrum:AgentPrompt' || t === 'scrum:AgentPromptVersion') {
      projectAgentPrompt(store, e);
    } else if (t === 'schema:CreativeWork' && e['schema:contentUrl']) {
      // #1206 — AN ARTIFACT a run produced or consumed: a transcript, a notes
      // file, a report. ⛔ POINTER + HASH, NEVER PAYLOAD. The graph says where
      // the bytes are and what they hashed to; the bytes stay on disk. Putting
      // a 30 KB transcript in the store would make every query that touches an
      // artifact pay for it, and the store is not a filesystem.
      //
      // Guarded on contentUrl so this does NOT capture the CreativeWork face
      // that every card already projects — same class, different role, and
      // swallowing cards here would be silent.
      const s_ = nn(e['@id']);
      add(s_, A, nn(SC + 'CreativeWork'));
      add(s_, nn(SC + 'contentUrl'), lit(e['schema:contentUrl']));
      if (e['schema:encodingFormat']) add(s_, nn(SC + 'encodingFormat'), lit(e['schema:encodingFormat']));
      if (e['scrum:contentHash']) add(s_, nn(S + 'contentHash'), lit(e['scrum:contentHash']));
      if (e.name) add(s_, nn(SC + 'name'), lit(e.name));
      if (e.dateCreated) add(s_, nn(SC + 'dateCreated'), lit(e.dateCreated));
    } else if (t === 'prov:Activity') {
      // #1206 — A RUN. Deliberately the same class the event log already
      // projects for every mutation (projectActivities), distinguished by
      // scrum:op. Minting scrum:Run beside it would make "everything that
      // happened here" two queries and guarantee one of them gets forgotten.
      //
      // ⚠️ The op values differ in KIND, and that is the point of the negative
      // control in the tests: projectActivities writes the EVENT ops
      // (create/update/delete/post/redact), a closed vocabulary validated on
      // the write path. "research" is a DOMAIN op and can never come from the
      // event log, so  selects runs
      // and cannot accidentally select the ~19,900 write activities.
      const s_ = nn(e['@id']);
      const PR = IRI.prov;
      add(s_, A, nn(PR + 'Activity'));
      if (e['scrum:op']) add(s_, nn(S + 'op'), lit(e['scrum:op']));
      if (e['prov:startedAtTime']) add(s_, nn(PR + 'startedAtTime'), lit(e['prov:startedAtTime']));
      if (e['prov:endedAtTime']) add(s_, nn(PR + 'endedAtTime'), lit(e['prov:endedAtTime']));
      // #2246 (a) — a CLAIM: its key (the digest string, a literal, never an IRI) and its state
      if (e['scrum:claimKey']) add(s_, nn(S + 'claimKey'), lit(e['scrum:claimKey']));
      if (e['scrum:state']) add(s_, nn(S + 'state'), lit(e['scrum:state']));
      for (const who of [].concat(e['prov:wasAssociatedWith'] ?? [])) {
        add(s_, nn(PR + 'wasAssociatedWith'), nn(String(who).startsWith('http') ? who : P + who));
      }
      // SOURCES consumed and ARTIFACTS produced. Both are pointers — a URL and
      // a hash — never payload: the graph says WHERE the bytes are and what
      // they hashed to, and the bytes stay on disk.
      for (const src of [].concat(e['prov:used'] ?? [])) {
        add(s_, nn(PR + 'used'), nn(String(src).startsWith('http') ? src : E + src));
      }
      for (const out of [].concat(e['prov:generated'] ?? [])) {
        add(s_, nn(PR + 'generated'), nn(String(out).startsWith('http') ? out : E + out));
      }
      // The VERSION followed, never the Procedure — so the run stays readable
      // after the method is improved.
      const used = e['scrum:performedUsing'];
      if (used) add(s_, nn(S + 'performedUsing'), nn(String(used).startsWith('http') ? used : E + used));
    } else if (t === 'scrum:Procedure' || t === 'scrum:ProcedureVersion') {
      // #1206 — the method, and its text at a moment. Mirrors
      // TendingPrompt/TendingPromptVersion rather than inventing a second
      // versioning shape: identity is stable, wording is versioned beside it,
      // and a Run names the VERSION it followed so the run stays readable after
      // the method is improved.
      const s_ = nn(e['@id']);
      // Emitted by NAME rather than derived from the type string: the
      // declaration test scans this source for what the replica emits, and a
      // computed type is invisible to it. A term nothing can see emitted reads
      // as a stale declaration, which is the drift that test exists to catch.
      if (t === 'scrum:Procedure') add(s_, A, nn(S + 'Procedure'));
      else add(s_, A, nn(S + 'ProcedureVersion'));
      if (e.name) add(s_, nn(SC + 'name'), lit(e.name));
      if (e['scrum:body']) add(s_, nn(S + 'body'), lit(e['scrum:body']));
      // The version → identity link. An @id that is already an IRI is used as
      // one; a bare uuid names a board entity.
      const of = e['scrum:ofProcedure'];
      if (of) add(s_, nn(S + 'ofProcedure'), nn(String(of).startsWith('http') ? of : E + of));
      if (e['schema:creator'] || e['scrum:registeredBy']) {
        add(s_, nn(SC + 'creator'), nn(P + (e['schema:creator'] ?? e['scrum:registeredBy'])));
      }
      if (e.dateCreated) add(s_, nn(SC + 'dateCreated'), lit(e.dateCreated));
      if (e.dateModified) add(s_, nn(SC + 'dateModified'), lit(e.dateModified));
    } else if (t === 'scrum:KindDefinition') {
      // #1214 — "what kinds of thing live in this graph, and how do I make one"
      // answered IN the graph. Deliberately the same shape as the predicate
      // registry below it, plus the creating verb: a reader who finds a kind
      // and cannot find its verb still has to go read source, which is the
      // read this registry exists to remove.
      const s_ = nn(e['@id']);
      add(s_, A, nn(S + 'KindDefinition'));
      if (e.name) add(s_, nn(SC + 'name'), lit(e.name));
      if (e['scrum:definition']) add(s_, nn(S + 'definition'), lit(e['scrum:definition']));
      if (e['scrum:createdByVerb']) add(s_, nn(S + 'createdByVerb'), lit(e['scrum:createdByVerb']));
      if (e['scrum:eventKind']) add(s_, nn(S + 'eventKind'), lit(e['scrum:eventKind']));
      if (e['scrum:registeredBy']) add(s_, nn(SC + 'creator'), nn(P + e['scrum:registeredBy']));
      if (e.dateCreated) add(s_, nn(SC + 'dateCreated'), lit(e.dateCreated));
      if (e.dateModified) add(s_, nn(SC + 'dateModified'), lit(e.dateModified));
    } else if (t === 'scrum:PredicateDefinition') {
      // #945 slice 1 — the registry is graph-queryable: "what does asserting X
      // mean, and who stands behind that?" is one query, which is the whole
      // point of a vocabulary being IN the graph it governs.
      const s_ = nn(e['@id']);
      add(s_, A, nn(S + 'PredicateDefinition'));
      if (e.name) add(s_, nn(SC + 'name'), lit(e.name));
      if (e['scrum:definition']) add(s_, nn(S + 'definition'), lit(e['scrum:definition']));
      if (e['scrum:registeredBy']) add(s_, nn(SC + 'creator'), nn(P + e['scrum:registeredBy']));
      if (e.dateCreated) add(s_, nn(SC + 'dateCreated'), lit(e.dateCreated));
      if (e.dateModified) add(s_, nn(SC + 'dateModified'), lit(e.dateModified));
    } else if (e && e['@id']) {
      // An entity class this projection doesn't know yet (wiki pages are
      // already in the event vocabulary; more will come). It must NOT vanish:
      // a query that can't see an entity class serves silently partial answers,
      // and nothing looks identical to "nothing exists". Surface it minimally —
      // typed, named, findable — so its absence from richer queries is
      // DISCOVERABLE rather than invisible. Pinned by the completeness test.
      const s = nn(String(e['@id']).startsWith('http') ? e['@id'] : E + e['@id']);
      add(s, A, nn(typeof t === 'string' && t.startsWith('scrum:') ? S + t.slice(6) : SC + (t || 'Thing')));
      if (e.identifier != null) add(s, nn(SC + 'identifier'), lit(e.identifier));
      if (e.name != null) add(s, nn(SC + 'name'), lit(e.name));
    }
  }
}

/**
 * #714 — bring `store` up to date with `doc` by touching only what changed.
 *
 * The full rebuild is paid by whoever queries next after ANY write, which is why
 * nothing could be built on top of the graph. Measured on the live board — 13,256
 * entities, 67,413 triples:
 *
 *   sync after one card edit   ~104ms   (1 entity re-projected)
 *   sync with nothing changed   ~85ms   (0 re-projected — the hash pass alone)
 *   cold sync                  ~6.2s    vs ~5.1s for a cold full rebuild
 *
 * ⚠️ So this is NOT a free win: the hash pass makes a COLD start ~20% slower.
 * That is the right trade only because cold happens once per process and the
 * post-write path happens on every query — but it is a real cost and should not
 * be reported as a pure improvement. Cold-path timings are also noisy (the same
 * full rebuild measured 2.1s and 5.1s in different processes), so treat the
 * seconds-scale figures as order-of-magnitude and the ~100ms warm figure — which
 * is stable and is the one that matters — as the actual result.
 *
 * Returns the new hash map plus counts, so a caller can log what it actually did
 * rather than assert it. Pass `prev = null` for a cold start (projects
 * everything and is exactly a full rebuild).
 */
/**
 * #884 — ONE entity's share of a sync. Extracted so the synchronous and chunked
 * paths cannot drift: a second copy of this loop is the #618 shape, and the
 * thing that would drift is #714's triple-for-triple parity invariant.
 */
// #1157 — THE HASH PASS WAS THE FLOOR. Measured on the live board (23,776
// entities, 48.9 MB stringified): JSON.stringify 134 ms + sha1 60 ms on EVERY
// sync, whether one entity changed or none. 22,520 of those entities are
// Comments, which have no update route — a Comment is written once and only
// ever deleted. So a Comment's hash from the previous sync can be reused when
// a CHEAP signal says the object is the same one: its dateCreated, its text
// length, its key count, its attachment count. No stringify, no hash.
//
// ⚠️ THE HONEST LIMIT, stated here so nobody discovers it: a Comment mutated
// OUT OF BAND (writeBoard refuses in-band edits) with the SAME text length and
// key count would pass the signal and keep its old hash — stale until
// `verifyHashCache` runs. That pass does the full hash for every cached entity,
// REPAIRS any mismatch and reports it, and the server runs it on a cadence, so
// staleness is bounded and LOUD, never silent. Cards and every other kind are
// hashed on every sync as before: they have update routes and no proven
// per-entity signal, and they are ~5% of the entities.
export function cheapSignal(e) {
  if (!e || e['@type'] !== 'Comment') return null;
  const text = typeof e.text === 'string' ? e.text : '';
  const att = Array.isArray(e.attachments) ? e.attachments.length : 0;
  return `${e.dateCreated ?? ''}|${text.length}|${Object.keys(e).length}|${att}`;
}

const fullHash = (e) => createHash('sha1').update(JSON.stringify(e)).digest('hex');

function syncOneEntity(store, e, prev, next, cache) {
  if (!e || e['@id'] == null) return 0;
  const key = subjectIriFor(e);
  const sig = cheapSignal(e);
  let hash;
  if (sig !== null && prev && cache.prevSignals && cache.prevSignals.get(key) === sig && prev.has(key)) {
    hash = prev.get(key); cache.reused += 1;
  } else {
    hash = fullHash(e); cache.hashed += 1;
  }
  next.set(key, hash);
  if (sig !== null) cache.nextSignals.set(key, sig);
  if (!prev) {
    // Cold start: nothing to replace, so the match-and-delete is pointless work.
    projectEntity(store, e); return 1;
  }
  if (prev.get(key) !== hash) {
    // #1369 — GATE 3 IS A NUMBER, and this is where it is measured: the wall
    // time to re-project ONE changed entity, per entity, on the real board.
    // Decision 839eb614 asks for the p95 over a predeclared sample; nothing
    // recorded it, so the 13.8 s figure on the card was never re-taken.
    const t0 = performance.now();
    updateEntity(store, e);
    cache.timings.push({ key, type: entityTypeName(e), ms: performance.now() - t0 });
    return 1;
  }
  return 0;
}

const entityTypeName = (e) => { const t = e?.['@type']; return Array.isArray(t) ? String(t[0]) : (t == null ? 'unknown' : String(t)); };
const newCache = (signals) => ({ prevSignals: signals instanceof Map ? signals : null, nextSignals: new Map(), reused: 0, hashed: 0, timings: [] });

/**
 * #1369 — summarise per-entity projection timings: count, p50, p95, max (ms),
 * plus the slowest entity so a bad number has a name. Empty ⇒ n: 0 and nulls,
 * never zeros — an unmeasured pass must not read as a fast one.
 */
export function projectionStats(timings) {
  const ms = (Array.isArray(timings) ? timings : []).map((t) => t.ms).filter(Number.isFinite).sort((a, b) => a - b);
  if (!ms.length) return { n: 0, p50: null, p95: null, max: null, slowest: null };
  const q = (p) => ms[Math.min(ms.length - 1, Math.max(0, Math.ceil(p * ms.length) - 1))];
  const slow = timings.reduce((a, b) => (b.ms > (a?.ms ?? -1) ? b : a), null);
  return { n: ms.length, p50: +q(0.5).toFixed(2), p95: +q(0.95).toFixed(2), max: +ms[ms.length - 1].toFixed(2), slowest: slow ? { key: slow.key, type: slow.type, ms: +slow.ms.toFixed(2) } : null };
}

/**
 * #1157 — the bound on the cache's honesty. Full-hashes every entity whose
 * hash was reused from a signal and compares; a mismatch is REPAIRED in the
 * store and in `hashes`, and returned so the caller can log it as the defect
 * it is (a Comment changed without its signal moving). Costs a full hash pass
 * over the cached population — run it on a cadence, not on every sync.
 */
export function verifyHashCache(store, doc, hashes, signals) {
  const mismatched = [];
  let checked = 0;
  if (!hashes || !signals) return { checked, mismatched };
  for (const e of doc['@graph'] || []) {
    if (!e || e['@id'] == null || cheapSignal(e) === null) continue;
    const key = subjectIriFor(e);
    if (!signals.has(key)) continue;
    checked += 1;
    const h = fullHash(e);
    if (hashes.get(key) !== h) { mismatched.push(key); updateEntity(store, e); hashes.set(key, h); }
  }
  return { checked, mismatched };
}

/** #884 — entities that vanished from the document lose their triples. */
function sweepVanished(store, prev, next) {
  let removed = 0;
  if (prev) {
    for (const key of prev.keys()) {
      if (!next.has(key)) { removeEntity(store, key); removed += 1; }
    }
  }
  return removed;
}

/**
 * #884 — the same sync, in batches, YIELDING to the event loop between them.
 *
 * ⛔ THE PROBLEM THIS EXISTS FOR, measured in production: every boot re-projects
 * the whole store, and `oxigraph.store.add` is SYNCHRONOUS. 137,000 triples on
 * the main thread blocked the server for 13–29 SECONDS per boot — and the room
 * booted 85 times in one day. The board answered nothing during those windows:
 * not /api/graph, not /api/cards, not the browser. "The board is down" turned
 * out to mean "someone restarted it."
 *
 * ⭐ THE PROPERTY IS RESPONSIVENESS, NOT SPEED. This does the same total work and
 * is very slightly slower. A faster projection that still blocks would be the
 * same outage, shorter. What changes is that other requests get a turn.
 *
 * ⚠️ Parity is pinned by test, not argued: the chunked result must be
 * triple-for-triple identical to the synchronous one, or this trades an outage
 * for a correctness bug — a worse trade.
 */
export async function syncGraphStoreChunked(store, doc, prev, { batchSize = 250, signals = null } = {}) {
  const next = new Map();
  const cache = newCache(signals);
  const entities = doc['@graph'] || [];
  let updated = 0;
  for (let i = 0; i < entities.length; i += batchSize) {
    for (const e of entities.slice(i, i + batchSize)) {
      updated += syncOneEntity(store, e, prev, next, cache);
    }
    // Hand the loop back. `setImmediate` runs after I/O callbacks, so a pending
    // request is served before the next batch rather than after the whole sync.
    if (i + batchSize < entities.length) await new Promise(setImmediate);
  }
  const removed = sweepVanished(store, prev, next);
  return { hashes: next, signals: cache.nextSignals, reused: cache.reused, hashed: cache.hashed, updated, removed, total: entities.length, projection: projectionStats(cache.timings) };
}

export function syncGraphStore(store, doc, prev, { signals = null } = {}) {
  const next = new Map();
  const cache = newCache(signals);
  const entities = doc['@graph'] || [];
  let updated = 0, removed = 0;
  for (const e of entities) {
    updated += syncOneEntity(store, e, prev, next, cache);
  }
  // Arrows POINTING at a vanished entity survive under their own subjects — the
  // same dangling-reference behaviour a full rebuild produces.
  removed = sweepVanished(store, prev, next);
  return { hashes: next, signals: cache.nextSignals, reused: cache.reused, hashed: cache.hashed, updated, removed, total: entities.length, projection: projectionStats(cache.timings) };
}

/** IRI → prefixed short form for token-efficient results. */
function shorten(value) {
  for (const [p, iri] of Object.entries(IRI)) {
    if (value.startsWith(iri)) return `${p}:${value.slice(iri.length)}`;
  }
  return value;
}

/**
 * #1846 — one SPARQL-JSON binding from the executor as the text a row carries: an IRI shortened, a literal or blank node
 * its value, and an RDF 1.2 TRIPLE TERM (`{type:'triple', value:{subject,predicate,object}}`, an Assertion's rdf:reifies
 * object) as `<<( s p o )>>`, its parts rendered the same way and a literal part quoted so `"x y"` stays one token.
 * Before this a triple term reached here only as the executor's 400; read raw it would have been an object in a row.
 */
// STRICT on purpose: a null or malformed binding THROWS, exactly as the `v.type`/`v.value` reads this replaced did,
// so a damaged executor answer stays a loud failure and never a quiet 200 (ready-executor-1644 R8e pins that).
function bindingText(v, { inTriple = false } = {}) {
  if (v.type === 'triple') {
    const { subject, predicate, object } = v.value;
    return `<<( ${[subject, predicate, object].map((t) => bindingText(t, { inTriple: true })).join(' ')} )>>`;
  }
  if (v.type === 'uri') return shorten(v.value);
  if (v.type === 'bnode') return inTriple ? `_:${v.value}` : v.value;
  return inTriple ? JSON.stringify(v.value) : v.value;
}

/**
 * #1104's open slice — THE GUARD'S OWN STALENESS, measured on the live store.
 *
 * The unknown-term guard refuses any schema:/scrum: term not in
 * GRAPH_VOCABULARY. That set is hand-maintained, so a predicate the
 * projection starts emitting and nobody adds to the set makes the guard
 * REFUSE A WORKING QUERY — the one way it is worse than no guard. The suite's
 * drift test walks a FIXTURE's projection; it passed clean while
 * scrum:ofSilence was missing, because the fixture never projected a tending
 * entity. This walks whatever store it is handed — in production, the replica
 * — and reports the two directions of drift by name:
 *   undeclared   emitted by the projection, missing from the set ⇒ the guard
 *                is refusing working queries RIGHT NOW
 *   unused       in the set, emitted by nothing ⇒ harmless, but a term whose
 *                only home is the dictionary is the shape a stale entry takes
 * Only schema:/scrum: terms are judged (rdf:, prov:, xsd: are not the guard's
 * business). Pure over the store; O(quads), so call it on demand, not per query.
 * `vocabulary` is the set the drift is judged against: the old copy's gate by
 * default; the executor route passes the executor gate's own set (#1645).
 */
export function vocabularyDrift(store, { vocabulary = GRAPH_VOCABULARY } = {}) {
  const predicates = new Set();
  const classes = new Set();
  for (const q of store.match(null, null, null)) {
    predicates.add(shorten(q.predicate.value));
    if (q.predicate.equals(A) && q.object.termType === 'NamedNode') classes.add(shorten(q.object.value));
  }
  return vocabularyDriftOfTerms({ predicates, classes }, { vocabulary });
}

/**
 * #1645 — the same judgement over TERM LISTS rather than a store: the predicates in use and the IRI
 * classes in use, already in prefixed form, from any source (the executor's census answers it here).
 * The same terms give the same body as vocabularyDrift, field for field and in the same order.
 */
export function vocabularyDriftOfTerms({ predicates = [], classes = [] } = {}, { vocabulary = GRAPH_VOCABULARY } = {}) {
  const judged = (t) => t.startsWith('schema:') || t.startsWith('scrum:');
  const emitted = new Set([...predicates, ...classes].filter(judged));
  const undeclared = [...emitted].filter((t) => !vocabulary.has(t)).sort();
  const unused = [...vocabulary].filter((t) => !emitted.has(t)).sort();
  return {
    ok: undeclared.length === 0,
    emitted: emitted.size, declared: vocabulary.size,
    undeclared, unused,
    means: {
      undeclared: 'terms the projection EMITS that the guard does not know — a working query naming one is refused today',
      unused: 'dictionary terms nothing emits on this board — not an error; the shape a stale entry takes',
    },
  };
}

/**
 * Run a read query. SELECT and ASK only — a shape the engine enforces
 * structurally (query(), never update()) and this wrapper enforces socially
 * with a clear refusal instead of a parser error.
 *
 * Bounded by default: a query with no LIMIT gets DEFAULT_LIMIT; any LIMIT is
 * capped at LIMIT_CEILING; the cut is confessed via `truncated` (fetched at
 * limit+1, same trick as every bounded surface here).
 */
/**
 * #1397 — the kind CENSUS: instances per rdf:type, as one aggregate query.
 *
 * The previous census walked `store.match(null, null, null)` — every quad of
 * the replica materialised as a JS object per call. On 2026-09-15 that was
 * 434k objects per GET /api/board/status (every seat's orientation call):
 * 39 % of REST's samples in the walk, 38 % in the garbage collector, 3.3 GB
 * RSS, the board wedged with memory to spare. The engine counts natively.
 * Keys are FULL type IRIs; callers shorten. Throws propagate: a census that
 * fails must be reported as failed, never as empty (see kindsSummary).
 */
export function censusByType(store) {
  const out = store.query('SELECT ?t (COUNT(?s) AS ?n) WHERE { ?s a ?t . FILTER(isIRI(?t)) } GROUP BY ?t');
  const counts = {};
  for (const row of out) {
    const t = row.get('t'); const n = row.get('n');
    if (!t || t.termType !== 'NamedNode') continue;
    counts[t.value] = Number(n?.value ?? 0);
  }
  return counts;
}

// `terms: true` (internal; #1610) keeps each literal's datatype: a row value becomes {value, termType, datatype}. The
// public surface leaves it off and answers exactly as before.
/**
 * #1570 — every check graph_query makes BEFORE it runs (read-only, unbounded path, prefixes, vocabulary)
 * and the LIMIT probe, independent of WHICH store answers. Returns the text to run and the row cap.
 */
export function prepareGraphQuery(sparql, { limit, vocabulary = GRAPH_VOCABULARY } = {}) {
  if (typeof sparql !== 'string' || !sparql.trim()) throw Object.assign(new Error('empty query'), { code: 'EMPTY_QUERY' });
  // ⛔ #899 — STRIP STRING LITERALS BEFORE LOOKING FOR VERBS, or the board's own
  // event vocabulary becomes unqueryable in its own provenance log:
  //
  //     scrum:op "creat"    → ran
  //     scrum:op "create"   → 400 READ-ONLY
  //
  // The `op` values are create · update · delete · move · post · claim · release.
  // THREE of the seven are SPARQL UPDATE keywords, so "what was created today",
  // "what was deleted" and "what moved" were all refused — the three most obvious
  // questions to ask an event log. A false positive in the rail that exists to
  // protect the graph, whose only effect is to push the caller back to REST.
  //
  // ⭐ SAFE BECAUSE THE REFUSAL IS A COURTESY, NOT THE BOUNDARY. `store.query()`
  // cannot execute an update whatever string reaches it — this regex exists to
  // return a sentence instead of a parser error. A test drives a real INSERT
  // through the engine to prove that rather than trusting this comment, because
  // two comments asserting runtime properties turned out false the same day.
  //
  // ⇒ So a false NEGATIVE costs a worse error message; a false POSITIVE costs a
  //   legitimate question. Strip the literals and let the engine be the boundary
  //   it already is.
  //
  // ⚠️ Long literals FIRST — `"""a "quoted" thing"""` must not be closed by its
  // inner quote — and escapes are honoured so a literal cannot end early and
  // leave the rest of the query scanned as if it were inside one.
  const withoutLiterals = sparql
    .replace(/"""[\s\S]*?"""/g, '""')
    .replace(/'''[\s\S]*?'''/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/<[^>]*>/g, '');
  if (/\b(INSERT|DELETE|LOAD|CLEAR|DROP|CREATE|MOVE|COPY|ADD)\b/i.test(withoutLiterals)) {
    throw Object.assign(new Error('graph_query is READ-ONLY: SELECT or ASK. Writes go through the board API, which is what gives them events, actors and rails.'), { code: 'READ_ONLY' });
  }

  // #1638 — REFUSE `SERVICE`. A federated sub-query would send this one's text to another endpoint (and can name the
  // executor's own /query, which is NOT confined to the public dataset), so it can reach the bookkeeping graph the public
  // read path keeps out of reach. Checked on the literal- and IRI-stripped text like the keyword check above; the lookbehind
  // / lookahead keep a prefixed name (`ex:service`, `service:x`) or a variable (`?service`) from being read as the keyword.
  // #2527 — read by a TOKENIZER, not on the regex-stripped text: `<[^>]*>` read `FILTER(1 < 2) SERVICE <x>` as one IRI and
  // hid the keyword, and so did a quote inside a `#` comment. The same scan refuses a query too deep, too long or too large
  // for the parser before it reaches it (the executor applies the same rule from its Python twin).
  const refused = sparqlRefusal(sparql);
  if (refused?.code === 'SERVICE_REFUSED') {
    throw Object.assign(new Error('graph_query refuses SERVICE: a query is answered from this store alone, never forwarded to another endpoint. Rewrite it without a SERVICE clause.'), { code: 'SERVICE_REFUSED' });
  }
  if (refused) throw Object.assign(new Error(`graph_query refuses this query before parsing it: ${refused.reason}.`), { code: refused.code });

  // #885 — REFUSE AN UNBOUNDED PROPERTY PATH, BEFORE IT RUNS.
  //
  // ⚰️ Measured by doing it: `?a !<urn:none>* ?c` — "reachable by ANY predicate"
  // — took /api/graph off the air. REST stayed up; the graph endpoint timed out
  // at 20s and did not recover until the server was restarted, costing another
  // 14s of cold sync. One seat's curiosity, a shared surface down.
  //
  // ⛔ AND IT CANNOT BE A TIMEOUT. `store.query()` below is SYNCHRONOUS: a
  // runaway query blocks Node's event loop, so no timer fires and nothing can
  // cancel it. The only place to stand is before the call.
  //
  // The shape is unbounded BY CONSTRUCTION: a transitive quantifier over a
  // negated property set means "walk every edge in the graph, from everywhere".
  // ⚠️ Precision is load-bearing — a false positive refuses a legal query for a
  // hazard it does not have:
  //     !<x>                depth-1, any predicate       ALLOWED (fast, useful)
  //     (a|b)* / p*         enumerated                   ALLOWED (692 rows, 25ms)
  //     !<x>* / !(a|b)+     unbounded, any predicate     REFUSED
  //
  // ⭐ The message names the alternative, because the enumerated form is the
  // right answer and is not obvious. A guard that refuses without teaching is a
  // guard people learn to route around.
  const UNBOUNDED_ANY_PATH = /![\s]*(?:<[^>]*>|\([^)]*\))[\s]*[*+]/;
  if (UNBOUNDED_ANY_PATH.test(sparql)) {
    throw Object.assign(
      new Error(
        'unbounded property path: a transitive quantifier (* or +) over a negated property set '
        + '(!<...>) walks every edge in the graph from every node. This query cannot be bounded or '
        + 'cancelled once started — the engine is synchronous, so it would block every other caller '
        + 'until the process is restarted. It has taken this endpoint down once.',
      ),
      {
        code: 'UNBOUNDED_PATH',
        // ⚠️ THIS HINT HAS BEEN WRONG TWICE, EACH TIME BY TEACHING A REAL BUT
        // INSUFFICIENT HALF OF THE FIX (#887).
        //
        //   v1  "enumerate the predicates"   → left a 9.97s query
        //   v2  "ANCHOR ONE END"             → left a 28.6s query
        //
        // ⛔ v2's rule was refuted by the query log itself. Of seven anchored,
        // enumerated, transitive queries actually run against this board:
        //
        //     anchored + far end TYPE-CONSTRAINED   6 queries   14.8 – 148 ms
        //     anchored + far end UNCONSTRAINED      1 query        28,610 ms
        //
        // The slow one uses TWO predicates; the 14.8ms one uses twelve. So neither
        // anchoring nor predicate count is the variable that matters:
        //
        //   ⭐ WHAT PREDICTS COST IS WHETHER THE *FAR* END IS CONSTRAINED.
        //
        // An anchored path whose other end is a free variable ranges over every
        // node in the graph — ~16.5k Comment nodes, wiki pages, people, columns —
        // because a card can reach any of them. `?c a schema:CreativeWork` cuts
        // the walk to cards and is the whole difference.
        //
        // ⚠️ AND THE v2 HINT QUOTED A NUMBER FROM A QUERY IT DID NOT SHOW: the
        // "~25ms" is real (25.5ms, logged), but it was produced by a query
        // carrying `?c a schema:CreativeWork`, which the example omitted. A caller
        // copying that example got the unconstrained shape and the number of the
        // constrained one. The example below is now the query that was measured.
        //
        // ⛔ v3's BASIS WAS REFUTED TOO (#898, 2026-08-30). The "28,610 ms" row
        // above was re-run against the same corpus in an isolated store: 53ms.
        // Twelve live runs of the other slow row: 2–5ms. rebuiltMs was null on
        // both, so no projection hid inside them. The rows are TRANSIENT and
        // unexplained — one uncharacterised instrument, three hints quoting it.
        // The advice below is kept as REASONING (a free far end ranges over every
        // node type, so constraining it shrinks the walk) and the ~25ms figure is
        // kept because it was logged for exactly the query shown. No number from
        // the unexplained rows is taught here any more; #898 now records the
        // process state beside any call over its published threshold, so the
        // next such row can be explained rather than quoted.
        hint: 'Two things, and the second is the one people miss. (1) ANCHOR one end of the '
          + 'path to a specific node. (2) CONSTRAIN THE OTHER END — an anchored path whose far '
          + 'end is a free variable ranges over every node type in the graph (comments, pages, '
          + 'people, columns), while `?c a schema:CreativeWork` cuts the walk to cards. '
          + 'Predicate count is not the variable; the unconstrained end is. This is the measured form: '
          + '{ ?a schema:identifier "857" . ?c a schema:CreativeWork ; '
          + '(scrum:relatedTo|^scrum:relatedTo|scrum:mentionsCard|^scrum:mentionsCard'
          + '|scrum:blockedBy|scrum:supersedes|scrum:derivedFrom|schema:isPartOf)* ?a } '
          + '— a full-corpus closure in ~25ms. A depth-1 !<urn:none> is also fine; only the '
          + 'transitive form over a negated set is refused outright.',
      },
    );
  }

  // #1104 — AN UNKNOWN VOCABULARY TERM MUST REFUSE, NOT RETURN ZERO.
  //
  // Every catalogued trap on this tool returns a WELL-FORMED EMPTY RESULT:
  // the capitalised class name in the scrum namespace that everyone guesses for
  // a card (there is none — a card is schema:CreativeWork), `schema:description`
  // (the body is schema:text), `schema:additionalType` (the kind is
  // scrum:cardType). ⚠️ The first of those is named by DESCRIPTION rather than
  // spelled, following the convention #927 already set for the same reason: the
  // literal is one of the private push gate's board-data signatures, and this
  // file is not among its exclusions. Zero
  // rows and a true negative are byte-identical, so a caller cannot tell "there
  // are none" from "you named the wrong predicate" — and the substring search
  // that CANNOT fail wins by default, which is how the graph re-foundation gets
  // routed around by the people it was built for.
  //
  // ⚠️ THE SCOPE IS THE WHOLE DESIGN: VOCABULARY MUST EXIST, DATA NEED NOT.
  //   schema: scrum:            VOCABULARY. A term here either exists in this
  //                            store or the caller typed it wrong.
  //   entity: person: column:   INSTANCE. "Does card X exist" is a legitimate
  //                            question whose honest answer is an empty result.
  //                            Refusing it would answer with an ERROR what the
  //                            caller asked as a QUERY.
  // A guard that refused unknown instances would break the one thing an empty
  // result is genuinely for.
  //
  // ⛔ AND IT DELIBERATELY DOES NOT FIRE ON A TERM THAT EXISTS BUT IS WRONG FOR
  // THE JOB. `scrum:shortId` is real (5,439 activity nodes carry it) and is
  // still the commonest mistake on cards — that is a HINT problem, not an
  // existence problem, and folding it in here would make the refusal fire on
  // correct queries. Named so the next reader knows it was considered.
  const knownPrefixes = new Set(Object.keys(IRI));
  for (const m of sparql.matchAll(/\bPREFIX\s+([A-Za-z][\w-]*)\s*:/gi)) knownPrefixes.add(m[1]);

  const PREFIXED_NAME = /\b([A-Za-z][\w-]*):([A-Za-z0-9_-]+)/g;
  const unknownPrefixes = new Set();
  const vocabTerms = new Set();
  for (const [, prefix, local] of withoutLiterals.matchAll(PREFIXED_NAME)) {
    if (!knownPrefixes.has(prefix)) unknownPrefixes.add(prefix);
    else if (prefix === 'schema' || prefix === 'scrum') vocabTerms.add(`${prefix}:${local}`);
  }
  if (unknownPrefixes.size) {
    throw Object.assign(
      new Error(
        `unknown prefix: ${[...unknownPrefixes].map((p) => `${p}:`).join(', ')}. `
        + 'Every prefix is PRE-DECLARED — do not declare your own. '
        + `Available: ${[...knownPrefixes].join(': ')}:`,
      ),
      { code: 'UNKNOWN_PREFIX' },
    );
  }

  // The confusions worth naming, because the caller's next move after a refusal
  // is to guess again.
  //
  // ⭐ BY SHAPE, NOT BY LITERAL — and the push gate is why, which turned out to
  // be an improvement rather than a workaround. The first cut keyed a map on the
  // exact class name everyone guesses; that string is one of the private gate's
  // board-data signatures, so the commit was correctly REFUSED. Keying on the
  // SHAPE instead — an unknown Capitalised name in the scrum: namespace is
  // someone reaching for a class — covers every guess a seat might make rather
  // than the one entry I happened to think of, and the offending literal stops
  // being needed at all. A rule I could only satisfy by spelling the hazard
  // would have been worth arguing with; this one made the code better.
  const classGuess = (t) => /^scrum:[A-Z]/.test(t);
  const hintFor = (t) => {
    if (classGuess(t)) {
      return `${t} is not a class this projection emits — a card is \`?c a schema:CreativeWork\`, `
        + 'and its KIND is a literal on scrum:cardType. Classes that DO exist are listed in '
        + 'GRAPH_VOCABULARY.';
    }
    const BY_NAME = {
      'schema:description': 'a card body is schema:text',
      'schema:additionalType': 'the card kind is scrum:cardType',
      'schema:title': 'a card title is schema:name',
      'schema:label': 'a label is scrum:label',
    };
    return BY_NAME[t] || null;
  };

  // ⛔⛔ THIS CHECKS THE VOCABULARY, NOT THE STORE — and the difference is the
  // whole correctness of the guard.
  //
  // The first cut asked the store `ASK { ?s <term> ?o }` and refused anything
  // absent. It was wrong in a way that only shows up on somebody else's board:
  // manyhands is open source, and on a FRESH install with three cards almost
  // every predicate is legitimately absent — `scrum:blockedBy`, `scrum:label`,
  // `scrum:supersedes`. A presence check refuses them all and the tool looks
  // broken on day one, which is a worse version of the defect #1104 is about.
  //
  // ⇒ ⭐ A SPELLING DICTIONARY, NOT A DATA QUERY. The guessed class name is
  //   refused because the projection never emits it. `scrum:supersedes` is answered —
  //   with an honest zero — because it is real and this board simply has none.
  //   Absent-from-data and absent-from-vocabulary are opposite facts, and only
  //   the second is the caller's mistake.
  //
  // ⚠️ ITS FAILURE MODE IS BEING STALE: a predicate added to the projection and
  // not added here would be refused while working. That is what the drift test
  // in tests/graph-unknown-term.test.mjs exists to catch, and the refusal says
  // so out loud so a caller who hits it knows where to look.
  const missing = [...vocabTerms].filter((t) => !vocabulary.has(t));
  if (missing.length) {
    const hints = missing.map(hintFor).filter(Boolean);
    throw Object.assign(
      new Error(
        `this query names ${missing.length === 1 ? 'a term' : 'terms'} that appear${missing.length === 1 ? 's' : ''} `
        + `NOWHERE in the graph: ${missing.join(', ')}. `
        + 'Refused rather than answered, because a zero here would be indistinguishable from '
        + '"no match" — which is the opposite fact. This checks the VOCABULARY, not this '
        + "board's data: a real predicate with no instances still answers 0. Instances "
        + '(entity:, person:, column:) are never checked — "does card X exist" is a fair '
        + 'question with an empty answer. If the term IS real and newly projected, it is '
        + 'missing from GRAPH_VOCABULARY in core/graph-replica.mjs.',
      ),
      {
        code: 'UNKNOWN_TERM',
        terms: missing,
        hint: hints.length
          ? hints.join(' · ')
          : 'Count the population to find the real predicate: '
            + 'SELECT ?p (COUNT(*) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?p — '
            + 'the vocabulary this board actually uses is short enough to read.',
      },
    );
  }

  const declared = sparql.match(/\bLIMIT\s+(\d+)/i);
  const wanted = Math.min(Number(limit ?? (declared ? declared[1] : DEFAULT_LIMIT)) || DEFAULT_LIMIT, LIMIT_CEILING);
  const probe = wanted + 1;
  const body = declared ? sparql.replace(/\bLIMIT\s+\d+/i, `LIMIT ${probe}`) : `${sparql}\nLIMIT ${probe}`;

  return { text: `${SPARQL_PREFIXES}\n${body}`, wanted };
}

export function queryGraph(store, sparql, { limit, terms = false } = {}) {
  const { text, wanted } = prepareGraphQuery(sparql, { limit });
  const t = performance.now();
  const out = store.query(text);
  const ms = performance.now() - t;

  if (typeof out === 'boolean') return { ask: out, rows: [], returned: 0, truncated: false, ms };
  const rows = [];
  for (const binding of out) {
    const row = {};
    for (const [k, v] of binding.entries()) {
      row[k] = terms
        ? { value: v.value, termType: v.termType, datatype: v.termType === 'Literal' ? v.datatype?.value ?? null : null }
        : (v.termType === 'NamedNode' ? shorten(v.value) : v.value);
    }
    rows.push(row);
    if (rows.length > wanted) break;
  }
  const truncated = rows.length > wanted;
  if (truncated) rows.length = wanted;
  return { rows, returned: rows.length, truncated, limit: wanted, ms: Math.round(ms * 10) / 10 };
}

/**
 * #1570 — the same answer shape as `queryGraph`, from the EXECUTOR instead of the in-process copy.
 * The same checks run first (prepareGraphQuery). The read goes to the executor's PUBLIC dataset
 * (`/query?dataset=public`: the default graph and no named graphs, enforced by the executor itself),
 * so bookkeeping kept in a named graph cannot be reached however the query is phrased.
 */
/**
 * #1570 — domain terms the EXECUTOR holds that the old copy never projected, so its vocabulary gate would
 * refuse a fair question about them. Source: the predicate and type census of the 2026-10-08T03:17:06Z
 * executor checkpoint (diagnostics/unit12-projector-1570-20261008/census-predicates-20261008T0319Z.json),
 * every scrum:/schema: term absent from GRAPH_VOCABULARY. ⛔ scrum:entityJson is deliberately NOT here: it
 * is bookkeeping on its way out of the public dataset, and admitting it would make it a query surface.
 * Used ONLY when graph_query reads the executor; the old copy's gate is unchanged.
 */
export const EXECUTOR_ONLY_VOCABULARY = new Set([
  'scrum:openFor',   // #2380 — the delivery open marker: written by the executor's delivery kinds only, never projected
  'scrum:creator', 'scrum:stepIndex', 'scrum:stepOf', 'scrum:postSeq', 'scrum:requestId', 'scrum:postedText',
  'scrum:sourceDigest', 'scrum:priorTag', 'scrum:inCollection', 'scrum:originMutation', 'scrum:originSlot',
  'scrum:originOccurredAt', 'scrum:originActor', 'scrum:priorName', 'scrum:priorCurrentVersion', 'scrum:revision',
  'scrum:priorPriority', 'schema:contentSize', 'scrum:attachmentOf', 'scrum:attachmentIndex', 'scrum:recovered',
  'scrum:onBehalfOf', 'scrum:glyph', 'scrum:aliases', 'scrum:originalAuthorToken', 'scrum:authorCorrectedBy',
  'scrum:authorCorrectedAt',
  'scrum:DeliveryStep', 'scrum:CardImport', 'scrum:MemoryRevision', 'scrum:PendingAnnouncement',
  // #1810 — the knowledge-extraction service: a published item is an RDF 1.2 reifier (scrum:Assertion), its source a
  // SourceVersion (pointer + hash), what it could not publish a RejectedProposal on the run, and the run's numbers an
  // ExtractionReport. Executor-only: the old in-process copy never projects them.
  'scrum:Assertion', 'scrum:SourceVersion', 'scrum:RejectedProposal', 'scrum:ExtractionReport',
  // #2396 — a large run's claims and rejections before its finalising publish: labelled partial data, which a seat must be
  // able to NAME in graph_query (the orphan-run count on #2396 does), and which the vocabulary census must not call drift
  'scrum:PendingAssertion', 'scrum:PendingRejectedProposal',
  'scrum:contentHash', 'schema:contentUrl', 'schema:encodingFormat', 'scrum:retrievedAt', 'scrum:retrievedFrom', 'schema:url', 'schema:abstract',
  'scrum:assertionType', 'scrum:assertedBy', 'scrum:expressedIn', 'scrum:lastPassage', 'scrum:anchorText', 'scrum:ofRun', 'scrum:rejectedOf',
  'scrum:proposedPredicate', 'scrum:gist', 'scrum:proposals', 'scrum:spanInventions', 'scrum:providerFailures', 'scrum:publishedCount',
  // #1851 — a machine-proposed link from an extracted claim to a card it bears on (core/knowledge-linking.mjs, kind link.propose)
  'scrum:BearsOn', 'scrum:fromAssertion', 'scrum:bearsOnCard', 'scrum:score', 'scrum:minScore', 'scrum:searchQuery', 'scrum:spanKey',
  // #1905 — a link attached by hand: who attached it and the one line why (kind link.attach); a machine link has neither
  'scrum:attachedBy', 'scrum:attachReason',
  'scrum:LinkDecision', 'scrum:ofLink', 'scrum:linkVerdict', 'scrum:workingOn',
  // #1852 — the first time a link was delivered to a seat (core/knowledge-delivery.mjs, kind link.show)
  'scrum:LinkShowing', 'scrum:shownTo', 'scrum:shownOn', 'scrum:shownVia',
  // #1689 — ambient recall's records (core/knowledge-recall.mjs, kinds recall.offer, recall.open, recall.read)
  'scrum:RecallOffer', 'scrum:offerOn', 'scrum:offeredSource', 'scrum:RecallOpening', 'scrum:ofOffer', 'scrum:openedBy', 'scrum:openedVia',
  'scrum:RecallRead', 'scrum:readOf', 'scrum:readBy',
  // #1902 — a delivery row's receipt from its own seat (kind delivery.received)
  'scrum:receivedAt', 'scrum:receivedBy',
  // #2361 — terms the executor's writer (LOGBORN_TERMS) emits that this set had missed, so graph_query refused them.
  // tests/graph-vocabulary-writers-2361.test.mjs now reads the writer's own table, so the next one fails the suite.
  'scrum:Reaction', 'scrum:reactionTo', 'scrum:reactor', 'scrum:reactionEmoji', 'scrum:reactionState', 'scrum:reactedAt',  // #449
  'scrum:retrievedBy',   // #1902 delivery.retrieved
  'scrum:latestFetchedBy', 'scrum:latestFetchedPost', 'scrum:latestFetchedSeq', 'scrum:latestFetchedPostAt', 'scrum:latestFetchedAt',  // #1902 seat.latestFetched
  'scrum:ConsolidationReport', 'scrum:withdrawnReifies', 'scrum:withdrawnAt', 'scrum:withdrawnBy',  // #2278 consolidation.publish/withdraw
  'scrum:answersQuestion', 'scrum:questionTotal', 'scrum:questionSource',  // #2600 an everyday question a sentence answers; a finished question load
  'scrum:RefusalRecord', 'scrum:route', 'scrum:refusedAction', 'scrum:code', 'scrum:rule', 'scrum:entityId',  // #1217 refusal.record
  'scrum:RedactedPost', 'scrum:redactedBy',   // post.redact
  'scrum:opId', 'scrum:priorRelatedTo',   // a created or imported post's op id; memory.revise's prior relatedTo, beside priorName
]);
// the executor gate's own set: graph_query on the executor is judged against it, and so is the vocabulary drift the
// executor route reports (#1645), so the two can never disagree about which terms are known
export const EXECUTOR_VOCABULARY = new Set([...GRAPH_VOCABULARY, ...EXECUTOR_ONLY_VOCABULARY]);
const XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string';
const RDF_LANG_STRING = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString';
/**
 * #1644 — an INTERNAL read of the executor's PUBLIC dataset with no row ceiling: for the server's own complete
 * computations (board_ready), never for a caller's query. LIMIT_CEILING protects callers from an unbounded answer; a
 * computation that needs the whole answer must not be silently cut to 1,000 rows, so instead of a ceiling it has a
 * runaway guard that REFUSES (code ROW_CAP) rather than returning part. Rows are shaped exactly as queryGraph's are
 * (NamedNode → shortened IRI, literal → its value), so the same computation runs on either source.
 */
export async function selectExecutorAll(executorUrl, sparql, { maxRows = 500_000, timeoutMs = 30_000, fetchImpl = fetch } = {}) {
  let res; let raw;
  try {
    res = await fetchImpl(`${executorUrl}/query?dataset=public`, { method: 'POST', body: `${SPARQL_PREFIXES}\n${sparql}`, signal: AbortSignal.timeout(timeoutMs) });
    raw = await res.text();
  } catch (e) {
    throw Object.assign(new Error(`the executor could not be reached: ${e?.cause?.code || e?.name || e?.message}`), { code: 'GRAPH_UNAVAILABLE' });
  }
  let j = null; try { j = JSON.parse(raw); } catch { /* reported below */ }
  if (res.status !== 200 || !Array.isArray(j?.results?.bindings)) {
    throw Object.assign(new Error(`the executor did not answer with a result set: HTTP ${res.status} ${String(j?.error ?? raw).slice(0, 200)}`), { code: 'GRAPH_UNAVAILABLE' });
  }
  if (j.results.bindings.length > maxRows) {
    throw Object.assign(new Error(`the answer has more than ${maxRows} rows; refusing a partial read`), { code: 'ROW_CAP' });
  }
  return j.results.bindings.map((b) => {
    const row = {};
    for (const [k, v] of Object.entries(b)) row[k] = bindingText(v);   // #1846 — a triple term prints, it is not an object
    return row;
  });
}

/**
 * #1645 — THE VOCABULARY CENSUS, on the executor's PUBLIC dataset: every predicate in use and every IRI class in use,
 * in one query (so one moment), judged against the executor gate's own set. Read whole through selectExecutorAll, so a
 * census too large to read refuses (ROW_CAP) rather than reporting drift over part of the vocabulary.
 */
export const VOCABULARY_CENSUS_QUERY = 'SELECT DISTINCT ?p ?t WHERE { { ?s ?p ?o } UNION { ?s a ?t FILTER(isIRI(?t)) } }';
export async function vocabularyDriftFromExecutor(executorUrl, opts = {}) {
  const rows = await selectExecutorAll(executorUrl, VOCABULARY_CENSUS_QUERY, opts);
  const predicates = rows.map((r) => r.p).filter((x) => typeof x === 'string');
  const classes = rows.map((r) => r.t).filter((x) => typeof x === 'string');
  return vocabularyDriftOfTerms({ predicates, classes }, { vocabulary: EXECUTOR_VOCABULARY });
}

export async function queryGraphExecutor(executorUrl, sparql, { limit, terms = false, timeoutMs = 30_000, fetchImpl = fetch } = {}) {
  const { text, wanted } = prepareGraphQuery(sparql, { limit, vocabulary: EXECUTOR_VOCABULARY });
  const t = performance.now();
  let res; let raw;
  try {
    res = await fetchImpl(`${executorUrl}/query?dataset=public`, { method: 'POST', body: text, signal: AbortSignal.timeout(timeoutMs) });
    raw = await res.text();   // a body that fails mid-read is the same outage as no answer at all
  } catch (e) {
    // An executor that cannot be reached is an OUTAGE (503), not a bad query (400): without a code this
    // fell through to the generic handler and told the caller their SPARQL was wrong.
    throw Object.assign(new Error(`the executor could not be reached: ${e?.cause?.code || e?.name || e?.message}`), { code: 'GRAPH_UNAVAILABLE' });
  }
  const ms = performance.now() - t;
  let j = null; try { j = JSON.parse(raw); } catch { /* reported below */ }
  if (res.status !== 200 || !j) {
    throw Object.assign(new Error(`the executor refused the query: HTTP ${res.status} ${(j?.error ?? raw).slice(0, 300)}`), { code: res.status === 400 ? 'QUERY_ERROR' : 'GRAPH_UNAVAILABLE' });
  }
  if (typeof j.boolean === 'boolean') return { ask: j.boolean, rows: [], returned: 0, truncated: false, ms };
  if (!Array.isArray(j?.results?.bindings)) {
    throw Object.assign(new Error('the executor answered 200 without a result set (no results.bindings)'), { code: 'GRAPH_UNAVAILABLE' });
  }
  const rows = [];
  for (const b of j.results.bindings) {
    const row = {};
    for (const [k, v] of Object.entries(b)) {
      const termType = v.type === 'uri' ? 'NamedNode' : v.type === 'bnode' ? 'BlankNode' : v.type === 'triple' ? 'Triple' : 'Literal';
      row[k] = terms
        ? { value: termType === 'Triple' ? bindingText(v) : v.value, termType, datatype: termType === 'Literal' ? (v.datatype ?? (v['xml:lang'] ? RDF_LANG_STRING : XSD_STRING)) : null }
        : bindingText(v);   // #1846 — a triple term prints as <<( s p o )>>; every other kind is unchanged
    }
    rows.push(row);
    if (rows.length > wanted) break;
  }
  const truncated = rows.length > wanted;
  if (truncated) rows.length = wanted;
  return { rows, returned: rows.length, truncated, limit: wanted, ms: Math.round(ms * 10) / 10 };
}

/**
 * #971 — a SERVER-SIDE FOLD READ: every row, or a refusal. Never short.
 *
 * `queryGraph` is the public surface and is bounded on purpose (#885: LIMIT
 * capped at LIMIT_CEILING = 1000, the cut confessed in `truncated`). A reader
 * that folds nodes out of rows — memories, decisions, declarations — cannot
 * live inside that bound: on 2026-09-17 the memory list asked for 400,000
 * rows, received 1,000, compared its own cap against 400,000, and answered
 * 128 memories for a board that held 395 — no error, no warning, a clean
 * short list. The adjacent field said `truncated: true`; nothing read it.
 *
 * This read has no LIMIT injection and ONE hard cap it REFUSES past (throws
 * ROW_CAP), because a fold that is cut mid-node is wrong in a way a count
 * cannot see. Internal only: never wire it to an HTTP surface.
 */
export function queryGraphAll(store, sparql, { cap = 250_000 } = {}) {
  if (typeof sparql !== 'string' || !sparql.trim()) throw Object.assign(new Error('empty query'), { code: 'EMPTY_QUERY' });
  if (!/^\s*(SELECT)\b/i.test(sparql.replace(/^\s*PREFIX[^\n]*\n/gim, ''))) throw Object.assign(new Error('queryGraphAll takes a SELECT'), { code: 'NOT_SELECT' });
  const t = performance.now();
  const out = store.query(`${SPARQL_PREFIXES}\n${sparql}`);
  const rows = [];
  for (const binding of out) {
    const row = {};
    for (const [k, v] of binding.entries()) row[k] = v.termType === 'NamedNode' ? shorten(v.value) : v.value;
    rows.push(row);
    if (rows.length > cap) {
      throw Object.assign(new Error(`fold read exceeded its cap of ${cap} rows — refused rather than answered short`), { code: 'ROW_CAP', cap });
    }
  }
  return { rows, returned: rows.length, ms: Math.round((performance.now() - t) * 10) / 10 };
}
