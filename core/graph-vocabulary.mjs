/**
 * #2440 / #868 — the shared vocabulary constants, in a module with NO imports.
 *
 * `core/predicate-shapes.mjs` is in server.js's static import graph, and the server must boot without an npm install
 * (graph-replica's first line imports oxigraph and is loaded lazily). Keeping IRI and GRAPH_VOCABULARY here lets the
 * zero-explainer use the one vocabulary without pulling the engine into boot. graph-replica re-exports both.
 */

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
  'scrum:chatBudgetTokens', 'scrum:chatFreshFrom', // #2653
  'scrum:keepDays', // #2657
  'scrum:entriesSince', // #1438
  'scrum:seed', 'scrum:temperature', 'scrum:maxTokens', 'scrum:wakeKind', 'scrum:memoryHanded', // #1203 finding on #1202
  // #1196 — the tool record: what a colleague was allowed to reach, what it
  // actually called, how far it went and how much came back.
  'scrum:toolGranted', 'scrum:toolCalled', 'scrum:toolHops', 'scrum:toolRowsReturned',
  'scrum:modelCalls', 'scrum:stoppedBecause',
  // #2729 slice 2 — the numbers counted as a call row is saved: notes not kept, failed lookups, failed wake (0/1)
  'scrum:notesNotKept', 'scrum:failedLookups', 'scrum:failedWake',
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
