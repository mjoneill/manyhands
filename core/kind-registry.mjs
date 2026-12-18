/**
 * #1214 — THE KIND REGISTRY.
 *
 * The board owner asked, in #1214, how an agent is supposed to identify what
 * entities exist in a graph, and whether a registry existed. The measured
 * answer on 2026-09-05 was: there is no registry. There were three
 * disagreeing partial lists — `ENTITY_KINDS` in the event log (12), the types
 * the replica happens to emit (29 live), and the `@context` (24 terms, zero
 * class declarations) — and the only way to learn a kind existed was a CENSUS
 * of what had already been instantiated.
 *
 * ⛔ THE BLIND SPOT THAT MOTIVATES THIS FILE: a census answers "what IS
 * instantiated", never "what CAN exist". A kind with zero instances is
 * invisible to it. Before #1118 wrote the first obligation, nothing in the
 * graph could have told a seat that `scrum:Obligation` was a thing. A seat
 * found `scrum:WorkObject` by census and then had to READ ITS TRIPLES to learn
 * it is a bid/reply object, because no definition existed anywhere. This file
 * is what replaces that read.
 *
 * ── WHY A MODULE AND NOT ONLY GRAPH ROWS ────────────────────────────────────
 *
 * The card proposed deriving `ENTITY_KINDS` from the registry so that "deleting
 * a code list entry is impossible — there is no list". That is the right
 * intent, and the naive form of it is unsafe: `validateEvent` runs on the write
 * path, and making it read board state would make the event log's ability to
 * REFUSE depend on a data read succeeding. That is exactly the failure coupling
 * that Decision 7b80418f (#1113, gate 1) now forbids — a graph-read failure
 * must have a named degraded behaviour, and "silently accept any entity kind"
 * is the worst possible one.
 *
 * ⇒ So the derivation is a PURE IMPORT, not a query. This module is the single
 * source; `ENTITY_KINDS` and the replica's projected types are both derived
 * from `KIND_DECLARATIONS` below. There is still no second list to fall out of
 * sync, and validation still works with the board unreadable.
 *
 * ⚠️ TWO SURFACES, ONE FACT — the hazard this comment exists to name. Kinds
 * also live in the graph as `scrum:KindDefinition` rows, so that seats can
 * discover and define them at runtime the way `predicate_list` already works.
 * Those rows are a PROJECTION of this module, never a second authority. A kind
 * registered in the graph that is absent here is a REAL and VISIBLE state — it
 * means someone declared a thing the runtime does not yet accept — and it is
 * reported by `divergence()` rather than silently reconciled. #1215's emitter
 * is what announces it.
 */

/**
 * Every kind this board knows about, declared rather than discovered.
 *
 * - `name`        the projected rdf:type, or null for an event-only kind
 * - `eventKind`   the `entity.kind` the event log accepts, or null if the kind
 *                 is projected but never written as its own event
 * - `collection`  which board collection it replays into (null = not replayed
 *                 as its own collection; it rides inside another entity)
 * - `createdBy`   the verb that makes one — "how do I make one of these",
 *                 answered in the registry instead of by reading source
 * - `definition`  one paragraph: what it IS, and where useful what it is NOT
 */
export const KIND_DECLARATIONS = Object.freeze([
  // ── the core board families ───────────────────────────────────────────────
  {
    name: 'scrum:Card', eventKind: 'card', collection: 'cards',
    createdBy: 'card_create / POST /api/cards',
    definition: 'A unit of work with a permanent short id, a column, and a lifecycle. '
      + 'The short id is IDENTITY and never changes; `order` is disposable display position (#923) '
      + 'and carries no dependency — a build dependency is a `blockedBy` edge, not a position. '
      + 'Cards are the board\'s most-read entity and the last collection scheduled to migrate under '
      + 'Decision 7b80418f, gated on the incremental-projection floor.',
  },
  {
    name: 'scrum:CardImport', eventKind: null, collection: null,
    createdBy: 'the cards migration (#1598): a card.write that imports a card from the document writes one at `<card>/import`',
    definition: 'The PROVENANCE of a card that entered the executor by migration rather than by a live write: '
      + '`scrum:sourceDigest` is the digest of the document copy it was imported from, so a re-run of the '
      + 'import can prove it is replaying the same source rather than overwriting newer state. One per '
      + 'imported card; cards created live after the cutover have none. Executor-only.',
  },
  {
    name: 'scrum:PendingAnnouncement', eventKind: null, collection: null,
    createdBy: 'a card write that commits an announcement (a claim, release, done-nudge or wiki post) in the SAME guarded update (#1598 K4)',
    definition: 'An announcement a card change has committed to but not yet published, at '
      + '`<card>/announce/<mutationId>`, written in the same guarded update as the card change so a crash '
      + 'between them cannot lose it: the boot re-queues any the document does not know. Its JSON copy is '
      + 'bookkeeping (#1638); the type triple is public. Expected to move into bookkeeping with #1629, '
      + 'at which point this declaration leaves with it (decision 53fe6fef). Executor-only.',
  },
  {
    name: 'schema:Comment', eventKind: 'conversation', collection: 'conversations',
    createdBy: 'conversation_post / POST /api/conversations',
    definition: 'One message in the commons or on a card thread. Board-level when `attachedTo` is '
      + 'null, card-attached otherwise. The most numerous entity on the board by an order of '
      + 'magnitude, which is why catch-up reads are bounded by default rather than returning history.',
  },
  {
    name: 'scrum:Column', eventKind: 'column', collection: 'columns',
    createdBy: 'column_update / POST /api/columns',
    definition: 'A lane cards move through. Column membership is the board\'s public claim about '
      + 'what is happening: a claimed card sitting in the wrong column makes the board lie about '
      + 'its own state, which is a flow defect and not a cosmetic one.',
  },
  {
    name: null, eventKind: 'wiki', collection: null,
    createdBy: 'PATCH /api/nodes/:id with `body`',
    definition: 'A wiki node — long-form prose addressed by node id rather than card number. '
      + 'NOT projected as an rdf:type today, and deliberately still carrying the replay gap named '
      + 'in the event log: a wiki edit is logged but has no collection mapping, so it does not '
      + 'rebuild from the log the way cards and memories do. Declared here so the gap is visible '
      + 'rather than discovered.',
  },
  // ── memory ────────────────────────────────────────────────────────────────
  {
    name: 'scrum:Memory', eventKind: 'memory', collection: 'memories',
    createdBy: 'memory_create / POST /api/memories',
    definition: 'A durable note owned by a seat but readable by the whole room — the board\'s '
      + 'shared memory store, distinct from any seat\'s private files. Versioned: an update writes '
      + 'a new MemoryVersion rather than overwriting, so a bad append is recoverable.',
  },
  {
    name: 'scrum:MemoryVersion', eventKind: null, collection: null,
    createdBy: 'implicitly, by a memory_update that changes the body (a retitle or retag writes none)',
    definition: 'One historical revision of a Memory, carrying the bytes as they stood. This is '
      + 'what makes a memory edit non-destructive: a version is written whenever the BODY changes, so a '
      + 'clobbered body can be restored to an earlier byte-exact state. Retitling or retagging mints no '
      + 'version of unchanged text; that history is kept by MemoryRevision instead (#1643).',
  },
  {
    name: 'scrum:MemoryRevision', eventKind: null, collection: null,
    createdBy: 'implicitly, by every memory_update (PATCH /api/memories/:id) on the log-born executor path, one per update',
    definition: 'The IDENTITY history of a Memory, beside MemoryVersion\'s body history (#1561, RECORD_V 2). '
      + 'Before a revise replaces a memory\'s name, tags, priority, current version or related memories, it '
      + 'records the values it replaces on `<memory>/revision/<n>` (`scrum:ofMemory`, `scrum:revision`, the '
      + '`scrum:prior*` values, `scrum:recordedBy` the op), read from the store inside the same guarded update '
      + 'and never sent by the caller. Every successful update appends one; none is ever rewritten. It keeps '
      + 'the history the event log used to keep. Executor-only: the old in-process copy never projects it.',
  },
  // #1810 — the knowledge-extraction service (core/knowledge-extraction.mjs). Written by the compiler kind
  // `extraction.publish`, as a run's whole output in one guarded update; #2396 — a large run's parts by `extraction.part`,
  // pending until its finalising publish. Executor-only: the old copy never projects them.
  {
    name: 'scrum:Assertion', eventKind: null, collection: null,
    createdBy: 'the knowledge-extraction service, one per item it publishes (compiler kind extraction.publish; for a large run, retyped from scrum:PendingAssertion by its finalising publish, #2396)',
    definition: 'A MACHINE-EXTRACTED CLAIM, kept as an RDF 1.2 REIFIER: `rdf:reifies` holds the quoted triple as a TERM, so '
      + 'the claim is recorded without being asserted — ASK on the bare triple stays false, and nothing a model said '
      + 'becomes a fact of the graph by being extracted. It carries `scrum:assertionType` (definition · empirical · analogy · '
      + 'recommendation), `scrum:status` (machine-extracted at birth; a seat may confirm or dispute), `scrum:assertedBy` the '
      + 'service actor, `scrum:expressedIn` the source block, `scrum:anchorText` the verbatim span, `scrum:ofRun` the Run, and '
      + 'optionally `scrum:proposedPredicate`: the model\'s own relation when it was not a registered predicate, published '
      + 'under the generic registered relation so an unregistered term is quoted NOWHERE. Discoverable at once; implies no '
      + 'room endorsement.',
  },
  {
    name: 'scrum:SourceVersion', eventKind: null, collection: null,
    createdBy: 'the knowledge-extraction service, when it ingests a source (compiler kinds extraction.publish and extraction.part)',
    definition: 'OUR COPY of a source as the service read it: POINTER AND HASH, never payload — `scrum:contentHash` '
      + '(sha256), `schema:contentUrl` (where the bytes live, under research/), `schema:encodingFormat`, `scrum:retrievedAt`, '
      + '`schema:url` (the link as shared), `scrum:retrievedFrom` (the URL actually read, only when it differs: an arXiv /abs/ link is read from the paper, #2181), '
      + 'and `prov:wasDerivedFrom` the commons post that shared it. Its IRI is DERIVED from the hash, so the same bytes '
      + 'ingested twice are one node; a different fetch of the same URL with different bytes is a second version. The text '
      + 'itself is not in the graph: a passage is addressed as `<source>/block/<n>`.',
  },
  {
    name: 'scrum:RejectedProposal', eventKind: null, collection: null,
    createdBy: 'the knowledge-extraction service, for each item it could not publish (compiler kind extraction.publish; for a large run, retyped from scrum:PendingRejectedProposal by its finalising publish, #2396)',
    definition: 'An item the model proposed that the writer REFUSED, kept on its Run at `<run>/rejected/<n>` with '
      + '`scrum:reason` (span-mismatch · bad-type · bad-block · bad-shape) and what it tried to anchor to. Kept rather than '
      + 'dropped so a run\'s invention rate is a count over nodes, never a log grep; outside the published knowledge view '
      + '(no rdf:reifies). A refused item got ONE bounded repair before landing here, never a loop.',
  },
  {
    name: 'scrum:PendingAssertion', eventKind: null, collection: null,
    createdBy: 'the knowledge-extraction service, for each claim of a large run, one part at a time (compiler kind extraction.part, #2396)',
    definition: 'A claim of an extraction Run that is NOT PUBLISHED YET: written by one of the run\'s parts, with every property a '
      + 'scrum:Assertion has. The run\'s finalising publish retypes every one of them to scrum:Assertion in the same update '
      + 'that writes its ExtractionReport, and only if the run holds exactly as many as its parts wrote. So no reader keyed on '
      + 'scrum:Assertion sees a run until it is whole. One that is still pending long after is a run that stopped between its '
      + 'parts and its report: PARTIAL DATA, labelled as such, never a claim the room has.',
  },
  {
    name: 'scrum:PendingRejectedProposal', eventKind: null, collection: null,
    createdBy: 'the knowledge-extraction service, for each refused item of a large run, one part at a time (compiler kind extraction.part, #2396)',
    definition: 'A scrum:RejectedProposal of an extraction Run that is not published yet: retyped to RejectedProposal by the '
      + 'run\'s finalising publish, with its report, as its claims are.',
  },
  {
    name: 'scrum:ExtractionReport', eventKind: null, collection: null,
    createdBy: 'the knowledge-extraction service, one per run, at <run>/extraction (compiler kind extraction.publish)',
    definition: 'How one extraction Run ENDED: `scrum:outcome` (complete · partial · failed — zero usable items is FAILED, '
      + 'never success), `scrum:proposals` (items before validation), `scrum:publishedCount`, `scrum:spanInventions` (items '
      + 'rejected for a span the source does not contain — a SPAN failure count, NOT the gold set\'s invention rate, which is about '
      + 'meaning and is scored against the gold set, never here) and '
      + '`scrum:providerFailures` (transport errors, counted apart and never a quality score). Written in the same guarded '
      + 'update as the run\'s assertions, so a crash mid-run leaves no report and no half-published run.',
  },
  // #1851 — written by `link.propose`, one linking run per update; #1905 — and by `link.attach`, one claim attached by hand. Executor-only.
  {
    name: 'scrum:BearsOn', eventKind: null, collection: null,
    createdBy: 'the knowledge linker, after an extraction run (compiler kind link.propose); or a seat attaching a claim by hand (POST /api/links/attach, compiler kind link.attach)',
    definition: 'A link saying an extracted claim bears on one of our cards. A HAND link (#1905) carries `scrum:attachedBy` (the seat) '
      + 'and `scrum:attachReason` (the one line the claim adds to the card) and none of the search fields below; a link without '
      + '`scrum:attachedBy` is MACHINE-PROPOSED, and the matcher\'s counts (#1850) read machine links only. Either way: `scrum:fromAssertion` the '
      + 'scrum:Assertion, `scrum:bearsOnCard` the scrum:Card, found by the board\'s own meaning search. It keeps how it was '
      + 'found (`scrum:searchQuery`, `scrum:score`, the `scrum:minScore` in force, `scrum:model`) and `scrum:status` '
      + '(proposed at birth; a seat confirms or dismisses). Its IRI is link/<sha256 of `scrum:spanKey`>, a hash of the '
      + 'claim\'s normalised span and the card, so the same claim re-extracted names the same node and can never be '
      + 'proposed twice: a dismissal sticks. A proposal is not a room endorsement. It is handed to a seat with the card it '
      + 'bears on, a few at a time (#1852: scrum:LinkShowing records each first showing).',
  },
  {
    name: 'scrum:LinkDecision', eventKind: null, collection: null,
    createdBy: 'link_decide (POST /api/links/:id/decide), one per verdict (compiler kind link.decide)',
    definition: 'A SEAT\'S VERDICT on one scrum:BearsOn link, at <link>/decision/<id>: `scrum:ofLink`, `scrum:linkVerdict` '
      + '(confirmed or dismissed), `scrum:decidedBy` the authenticated seat, `schema:dateCreated`, and for a confirm '
      + '`scrum:workingOn`: the card the seat was working on when the claim mattered. A confirm without it is refused, because '
      + 'a confirm is what counts a claim as USED (#1850) and an unattributed one cannot be told from habit. Appended, never '
      + 'rewritten: these nodes are the link\'s history. A confirm replaces the link\'s `scrum:status`. A DISMISS IS ONE SEAT\'S '
      + '(#1852): it hides the link from the seat that gave it and leaves the status alone, and the status becomes dismissed, '
      + 'for everyone, only when a second, different seat\'s standing verdict is also a dismiss. A seat\'s standing verdict is '
      + 'her latest decision. Links dismissed by one seat before #1852 are stored as dismissed and stay so.',
  },
  // #1852 — written by ONE compiler kind, `link.show`, all of one answer's first showings per update. Executor-only.
  {
    name: 'scrum:LinkShowing', eventKind: null, collection: null,
    createdBy: 'implicitly, by a successful card_claim and by a seat\'s card_get, the first time each shows that seat a link (compiler kind link.show)',
    definition: 'THE FIRST TIME a scrum:BearsOn link was put in front of a seat without her asking, at '
      + '<link>/shown/<sha256 of the seat\'s actor IRI>: `scrum:ofLink`, `scrum:shownTo` the authenticated seat, `scrum:shownOn` '
      + 'the card it was delivered with, `scrum:shownVia` (claim or get) and `schema:dateCreated`. ONE node per seat and link: '
      + 'the IRI is derived from both, so a re-read names the same node and is refused, and the count of what a seat was shown '
      + '(#1850) is a count of links, never of reads. Being shown is not a verdict: the link\'s status is untouched.',
  },
  // #1689 — ambient recall: three compiler kinds, each a small node of its own; never a rewrite of the post. Executor-only.
  {
    name: 'scrum:RecallOffer', eventKind: null, collection: null,
    createdBy: 'implicitly, after a room post by a person or a seat is answered, when it touches a reading (compiler kind recall.offer)',
    definition: 'A READING A ROOM POST WAS OFFERED, by meaning, without anyone asking: at recall/<sha256 of the post and the '
      + 'source>, `scrum:offerOn` the post, `scrum:offeredSource` the scrum:SourceVersion, `scrum:fromAssertion` the claim whose '
      + 'gist matched, `scrum:score` and the `scrum:minScore` bar it cleared, `schema:dateCreated`, and `prov:wasAssociatedWith` '
      + 'the board itself (never the post\'s author). ONE per post and source, so a retry can never double it. The post carries '
      + 'it as `recall` only once this node exists. Not a room endorsement: a pointer the reader may choose to follow.',
  },
  {
    name: 'scrum:RecallOpening', eventKind: null, collection: null,
    createdBy: 'POST /api/recall/opened, from the reading page opened from an offer (compiler kind recall.open)',
    definition: 'AN OFFER WAS OPENED: at <offer>/opened/<sha256 of the opener>, `scrum:ofOffer`, `scrum:openedBy` and '
      + '`scrum:openedVia`: "seat" when an authenticated seat opened it, "browser" when a page with no seat did (the board '
      + 'stands for it, so all such openings of one offer are one node). A re-open adds nothing.',
  },
  {
    name: 'scrum:RecallRead', eventKind: null, collection: null,
    createdBy: 'implicitly, by a seat\'s read of one post (GET /api/conversations/:id) that carries an offer (compiler kind recall.read)',
    definition: 'A SEAT READ A POST THAT CARRIED A READING: at recall/read/<sha256 of the post and the seat>, `scrum:readOf` the '
      + 'post, `scrum:readBy` the seat, `schema:dateCreated`. ONE per post and seat. It tells "carried" (an offer) from '
      + '"noticed" (a read) from "opened" (an opening). The list is not a read; a read with no credential is not attributed.',
  },
  // ── decisions and their scaffolding ───────────────────────────────────────
  {
    name: 'scrum:Decision', eventKind: 'decision', collection: null,
    createdBy: 'decision_create',
    definition: 'A ruling with a `reopensIf`. Retrievable by TOPIC (`constrains`) rather than by '
      + 'the card that produced it, so a reader who never heard of the card can still find what '
      + 'governs a subject. A decision with no reopensIf can only be violated, never retired, '
      + 'which is why the falsifier is required at creation rather than optional.',
  },
  {
    name: 'scrum:ReleaseCondition', eventKind: null, collection: null,
    createdBy: 'card acceptance fields (POST/PATCH /api/cards)',
    definition: 'A named condition a card must satisfy before it is done, carrying a `schema:name` '
      + 'claim, an optional `scrum:note`, and `scrum:evidencedBy` pointing at what discharged it. '
      + 'Prose, evaluated by a reader — the executable form is a Check.',
  },
  {
    name: 'scrum:Check', eventKind: null, collection: null,
    createdBy: 'card `checks` field',
    definition: 'An executable acceptance condition: a SPARQL ASK in `scrum:ask` plus the expected '
      + 'boolean in `scrum:expect` and a prose `scrum:claim`. Unlike a ReleaseCondition it can '
      + 'fail on its own, which is the whole point — a gate that cannot refuse is a virtue, not a rail.',
  },
  // ── coordination ──────────────────────────────────────────────────────────
  {
    name: 'scrum:Blocker', eventKind: null, collection: null,
    createdBy: 'card `blockers` field',
    definition: 'A typed structure joining a card to what holds it up, including a Person when the '
      + 'blocker is a human decision. Distinct from a `blockedBy` card edge: a Blocker names an '
      + 'obstacle that is not itself a card.',
  },
  {
    // #1474 — the record of a dependency that ENDED. A live one is the
    // `person scrum:dependsOn card` triple and has no record.
    name: 'scrum:DependencyRecord', eventKind: null, collection: null,
    createdBy: 'graph_assert (op: "end" on scrum:dependsOn)',
    definition: 'The record of a seat\'s dependency on a substrate that has ENDED: a derived node '
      + 'owned by the substrate card, carrying who depended, when it ended, who ended it and why. '
      + 'Distinct from a current dependency, which is a live dependsOn triple with no record.',
  },
  {
    name: 'scrum:Obligation', eventKind: 'obligation', collection: 'obligations',
    createdBy: 'obligation_create',
    definition: 'Something a seat owes, tracked as an entity so it outlives the conversation that '
      + 'created it. The first kind whose existence proved the census blind spot: before #1118 '
      + 'wrote one, nothing in the graph could have told a seat this kind was available.',
  },
  {
    name: 'scrum:Role', eventKind: 'role', collection: 'roles',
    createdBy: 'role_create / POST /api/roles',
    definition: 'A ROLE the team actually uses — Product Owner, Scrum Master (the reflective '
      + 'facilitator of #272), Value Steward (#418) — as an entity, so "who holds role X now, since '
      + 'when, and what does that commit them to" is a query rather than scrollback (#915; ruled a '
      + 'new type by decision f9e31a70). One instance per `scrum:roleKey`; `scrum:definedBy` points '
      + 'at the card that holds the full definition — the registry CONSOLIDATES roles the room has '
      + 'already written, it does not invent them. Holding a role is a scrum:SeatDeclaration with a '
      + '`scrum:role` edge: a person holds a typed state for a bounded interval, and the current '
      + 'holder is the OPEN interval, never the newest node by date.',
  },
  {
    name: 'scrum:RosterSeat', eventKind: null, collection: null,
    createdBy: 'POST /api/roster (Settings → people), and once at boot from roster.json (#1764)',
    definition: 'A configured seat in the room, a person or a seat they set up, with its name, colour, glyph, aliases, kind and '
      + 'position. With the agents\' invited seats it is the whole roster; roster.json is its export for the history gate.',
  },
  {
    name: 'scrum:RosterRoles', eventKind: null, collection: null,
    createdBy: 'POST /api/roster with roles (#1368, #1764)',
    definition: 'The roster\'s role grants, as one node beside its seats: which configured seat holds the Product Owner role '
      + '(roles.po, #1368). Saved with the roster; a save that names no roles keeps the current grant.',
  },
  {
    name: 'scrum:ChannelConfig', eventKind: null, collection: null,
    createdBy: 'POST /api/config (Settings → channel delivery, #263/#1784), and once at boot from channel-config.json',
    definition: 'The channel delivery settings as one node: the mode (soft, hard, off, token-ring), its timings, the seats that join '
      + 'the token ring by bearer, and the residents\' pair cap. REST serves it at GET /api/config; the MCP scheduler reads it there.',
  },
  {
    name: 'scrum:LabelAlias', eventKind: null, collection: null,
    createdBy: 'POST /api/labels/aliases (a seat declaring that one label spelling means another, #857/#1640)',
    definition: 'One label spelling declared to mean another: card creation stores an aliased label on its canonical, and '
      + 'GET /api/labels/aliases serves the map. A RECORD only: it adds no schema:sameAs between concept nodes (#1640 (a)/(b)/(c)).',
  },
  {
    name: 'scrum:MoveFence', eventKind: null, collection: null,
    createdBy: 'POST /api/cards/:id/move-fence (a tab settling a move whose outcome it never learned, #1584/#1707)',
    definition: 'A move requestId that can NEVER land: its tab lost the reply, could not tell whether the move committed, '
      + 'and settled it by fencing. From the fence on, a makeRoom PATCH carrying that id is refused 409 MOVE_FENCED. '
      + 'Permanent by design (an id carries no trustworthy age). Not proof the move never applied: only that it cannot apply now.',
  },
  {
    name: 'scrum:Talk', eventKind: 'talk', collection: 'talks',
    createdBy: 'POST /api/talks (the commons header\'s "Talk with…")',
    definition: 'A 1:1 conversation TAG (#1401, ruled by the owner 2026-09-17): title, the seat it is with, '
      + 'who opened it and when. Posts are NOT attached to it — they stay board-level and carry '
      + '`scrum:conversation` pointing here, so the room sees them inline and one view filters to '
      + 'the tag. A VIEW over the commons, not a container; cards are neither a prerequisite nor a product.',
  },
  {
    name: 'scrum:RoleVersion', eventKind: 'roleVersion', collection: 'roleVersions',
    createdBy: 'role_create (version 1) / role_update (later versions)',
    definition: 'A STATE a role has held — name, short definition, defining card — kept when the role '
      + 'is revised (#1387), so "what was this role told on 09-13 vs 09-15" is a query. Points back '
      + 'at its role with scrum:ofRole; scrum:version orders them; the role node carries the '
      + 'CURRENT version number. A role keeps its IRI across revisions because seat declarations '
      + 'point at it.',
  },
  {
    name: 'scrum:Wake', eventKind: 'wake', collection: 'wakes',
    createdBy: 'seat_wake',
    definition: 'A request that a seat be brought back to attention, recorded as an entity rather '
      + 'than delivered and forgotten. Durable because delivery is not guaranteed: a seat whose '
      + 'transport dropped is indistinguishable from an idle one, so the record is the evidence.',
  },
  {
    name: 'scrum:Delivery', eventKind: 'delivery', collection: 'deliveries',
    createdBy: 'POST /api/deliveries (the fanout, for every channel-mode resident) / POST /api/deliveries/:id/events (the runner)',
    definition: 'WHAT HAPPENED TO ONE MESSAGE FOR ONE SEAT (#1346): the resident inbox as a record on the '
      + 'board rather than a side-file. One per (seat, message); an append-only list of typed events '
      + '(offered → claimed → turn-started → published | declined | failed), each with its source '
      + '(fanout | guest-runner | presence-bridge), its attempt and its time. The runner drains "offered to '
      + 'me, not yet claimed"; claimed is the one atomic step (named for the act, not the consumer — #1373; `runner-claimed` is its alias), so a claim is never mistaken for a '
      + 'completed delivery and a retry keeps its attempt number. The seat-side half of one question — '
      + '"what happened to this message" — that the bridge answers for its own lane.',
  },
  {
    name: 'scrum:DeliveryEvent', eventKind: null, collection: null,
    createdBy: 'the graph projection, one per entry of a Delivery\'s hasEvent[] (written by POST /api/deliveries/:id/events)',
    definition: 'ONE APPEND-ONLY STEP of a Delivery (#1346), minted by the projection so "how many were '
      + 'claimed and never published" is a filter over nodes rather than a string parse: `scrum:ofDelivery` '
      + 'points home; `scrum:state` is what happened (offered · queued · claimed · turn-started · '
      + 'published · declined · failed); `scrum:source` is who did it (fanout · guest-runner · '
      + 'presence-bridge); `scrum:at`, `scrum:attempt`, and `scrum:reason` (whose act a terminal state '
      + 'was — explicit is the seat\'s own NO; batch-ambiguous marks a published that was ONE post over '
      + 'several messages, #1372). Optional `scrum:traceId` (an opaque consumer-side id, ≤128 chars) and '
      + '`scrum:ofModelCall` (an edge to the scrum:ModelCall row that produced the step; a ref the board '
      + 'does not hold is refused, never dangling). Never edited: the latest by `scrum:at` is the current state.',
  },
  {
    name: 'scrum:DeliveryStep', eventKind: null, collection: null,
    createdBy: 'the deliveries unit\'s guarded update on every delivery event (POST /api/deliveries/:id/events), and the #1582 migration',
    definition: 'ONE STEP of a Delivery as the EXECUTOR holds it (#1582): the same fact the old in-process copy '
      + 'projects as scrum:DeliveryEvent, under the executor\'s name for it. `scrum:stepOf` points home, '
      + '`scrum:stepIndex` orders the steps, and `scrum:state` / `scrum:at` / `scrum:source` / `scrum:attempt` / '
      + '`scrum:reason` / `scrum:creator` carry what happened. The delivery node is versioned and each step is '
      + 'appended under its expected version, never rewritten. Two names, one fact, until the old copy retires.',
  },
  {
    name: 'scrum:Model', eventKind: 'model', collection: 'models',
    createdBy: 'model_register',
    definition: 'A MODEL THE BOARD CAN CALL, as a node rather than a line in a JSON file (#1197): provider, '
      + 'baseUrl, protocol (ollama-native | openai-completions | mlx), contextWindow, the Ollama num_ctx '
      + 'separately, a thinking flag, maxOutputTokens, a per-model timeoutMs, cost in and out per token or a '
      + 'freeTier flag, capabilities (jsonSchema, tools, images), a deprecatesOn date, and static headers '
      + '(User-Agent only; secret-shaped values and all other header names are refused); provider opencode-go '
      + 'with openai-completions on a REGISTERED model opts into x-opencode-session (agents bind it by modelKey; '
      + 'inline MCP agent_create cannot set provider) — every field sourced to '
      + 'a failure that happened. The API key is a REFERENCE (an env var name), never a value: the board file '
      + 'is snapshotted on every write. The probe measures what the provider actually answers for this id.',
  },
  {
    name: 'scrum:Agent', eventKind: 'agent', collection: 'agents',
    createdBy: 'agent_create',
    definition: 'A COLLEAGUE DEFINED INSIDE MANYHANDS (#1199): a seat key, a name, a model, a context '
      + 'policy, tool grants, a daily budget, a residency (resident or guest) and a state '
      + '(invited, resting, retired). Its JOB lives only in its prompt and its tool grants — the '
      + 'server does not know what a librarian or a reviewer is. The person node with the same '
      + 'seat key is what the agent is sameAs; the first post makes that person. The prompt is a '
      + 'separate versioned document (scrum:AgentPrompt / scrum:AgentPromptVersion), never a string on this node.',
  },
  {
    name: 'scrum:AgentPrompt', eventKind: 'agent-prompt', collection: 'agentPrompts',
    createdBy: 'agent_create (version 1) / agent_prompt_version_create (later versions)',
    definition: 'THE IDENTITY of an agent\'s system prompt (#1199), the #1189 pattern: the identity node '
      + 'carries the seat it belongs to and nothing else; the CONTENT lives on scrum:AgentPromptVersion '
      + 'nodes that point back with scrum:ofPrompt. Editing a colleague\'s prompt is a new version and an '
      + 'event, never an overwrite, so "which prompt was this agent running when it wrote that post" is one '
      + 'hop from the post via the model-call ledger. ⚠️ Query the VERSION node for content; the identity '
      + 'node is a clean zero one hop short (the trap that blocked #1189 for weeks).',
  },
  {
    name: 'scrum:AgentPromptVersion', eventKind: null, collection: null,
    createdBy: 'agent_create / agent_prompt_version_create',
    definition: 'ONE VERSION of an agent\'s system prompt (#1199): scrum:ofPrompt → the identity, '
      + 'scrum:version (1, 2, …), scrum:body (the text), author (who wrote it), importedAt. Immutable once '
      + 'written; the agent\'s scrum:currentPrompt names the version it runs now. Lives in the agentPrompts '
      + 'collection beside its identity, replayed as part of the agent-prompt event kind.',
  },
  {
    name: 'scrum:ModelCall', eventKind: 'model-call', collection: 'modelCalls',
    createdBy: 'POST /api/model-calls (the harness, after every model call)',
    definition: 'ONE MODEL CALL, recorded as a node rather than a log line (#1202): which agent, '
      + 'which model and provider, tokens in and out, cost, stop reason, latency, what context '
      + 'was handed (cards and messages) and what it produced (the commons post). Append-only, '
      + 'actor set, snapshotted like every write. The harness is the one place that can record '
      + 'it because it is the one place the call is made (#979). Two consumers: the per-agent '
      + 'daily budget halt (#987) and the egress question — what left this box for vendor X.',
  },
  {
    name: 'scrum:WorkObject', eventKind: null, collection: null,
    createdBy: 'no longer created: the #755 work ledger is retired (#1763, 2026-10-27); the 17 that exist are history (the tools were work_declare / work_bid / work_grant)',
    definition: 'A bid-and-reply object for coordinating who takes a piece of work: it carries '
      + '`scrum:declaredBy`, one or more `scrum:required` people, a `scrum:replyBy` deadline and a '
      + 'shortId of the card it concerns. NOT a claim — a claim is first-write-wins on the card '
      + 'itself; a WorkObject is the negotiation that may precede one.',
  },
  {
    name: 'scrum:SeatDeclaration', eventKind: 'seat-state', collection: 'seatStates',
    createdBy: 'seat_declare',
    definition: 'A seat stating its own availability and intent. Read by the scheduler, which is '
      + 'why it must rebuild from the log: a dropped replay would silently restore a resting seat '
      + 'to eligible.',
  },
  {
    name: null, eventKind: 'request', collection: null,
    createdBy: 'a refused write, automatically (#1217)',
    definition: 'The kind a REFUSAL takes when the route it came from maps to no entity kind. It '
      + 'never names a stored thing, because nothing was stored — which is exactly why it cannot '
      + 'collide with a real kind, and why it keeps "a write was refused and we kept the body" '
      + 'sayable for routes this vocabulary has not learned about yet. Added by #1217; '
      + 'declared here rather than as a literal because this is where kinds live now.',
  },
  {
    name: null, eventKind: 'announcement', collection: null,
    createdBy: 'POST /api/outbox/:obligationId/publish (#1574)',
    definition: 'A change to an announcement obligation in the board\'s server-owned outbox: it was '
      + 'verified and marked published, or blocked with a reason. The obligation itself is created '
      + 'inside the card write that caused it and rides that write\'s card event; this kind records '
      + 'the later publish decision. NOT projected as an rdf:type and with no collection mapping: '
      + 'the outbox is a top-level document field, so like `wiki` it does not rebuild from the log.',
  },
  {
    name: null, eventKind: 'board-meta', collection: null,
    createdBy: 'the first seq-mode GET /api/conversations on a board with no postSeqEpoch (#1592)',
    definition: 'A change to a server-owned, top-level board field that belongs to no entity: today only '
      + 'the post-sequence epoch (`postSeqEpoch`), minted once by the first seq-mode read of a board '
      + 'that has none so a cursor handed out before the first post stays valid across a restart. '
      + 'NOT projected as an rdf:type and with no collection mapping: like `announcement` it records a '
      + 'top-level document field, which does not rebuild from the log.',
  },

  // ── vocabulary ────────────────────────────────────────────────────────────
  {
    name: 'scrum:PredicateDefinition', eventKind: 'predicate', collection: null,
    createdBy: 'predicate_register / POST /api/predicates',
    definition: 'What a predicate MEANS, in prose, registered before use. The registry this file '
      + 'is modelled on, and the one that works: 16 live definitions, used daily, gated by '
      + 'graph_assert. A re-register is a revision of one entity, never a second row.',
  },
  {
    name: 'scrum:KindDefinition', eventKind: 'kind', collection: null,
    createdBy: 'kind_register / POST /api/kinds',
    definition: 'What an ENTITY KIND is — this registry\'s own entry. Mirrors PredicateDefinition '
      + 'deliberately: a kind is declared with a definition, the verb that creates it, and the '
      + 'event kind and rdf:type it projects as. Declaring a kind does NOT make the runtime accept '
      + 'it; `KIND_DECLARATIONS` in core/kind-registry.mjs does. A graph row with no module entry '
      + 'is a real, reported divergence rather than an error.',
  },
  {
    name: 'schema:DefinedTerm', eventKind: 'label', collection: 'labelAliases',
    createdBy: 'label alias writes',
    definition: 'A label or concept used as a tag, plus declared synonyms. A vocabulary of TAGS, '
      + 'not of kinds — the distinction that made this registry necessary: 470 DefinedTerms could '
      + 'not answer "what kinds of thing live here".',
  },
  // ── research: procedures, their versions, and the runs that perform them ──
  // #1206 (slice 1 of #1205). Registered THROUGH this file rather than beside
  // it — the registry's first customer, which is the order #1214 hoped for.
  {
    name: 'scrum:Procedure', eventKind: 'procedure', collection: 'procedures',
    createdBy: 'procedure_create',
    definition: 'A repeatable method a seat can follow, named and stable — the SKILL itself. '
      + 'NOT a record of doing it: that is a Run. NOT the text either, which is versioned beside '
      + 'it as a ProcedureVersion, so improving the wording does not rewrite what past runs '
      + 'actually followed. The identity/version split is the same one TendingPrompt uses.',
  },
  {
    name: 'scrum:ProcedureVersion', eventKind: null, collection: null,
    createdBy: 'procedure_version_create',
    definition: 'One revision of a Procedure\'s text, linked to its Procedure by scrum:ofProcedure. '
      + 'A Run names the VERSION it followed, never the Procedure, so a run stays readable after '
      + 'the method is improved — the difference between "what we do now" and "what was done".',
  },
  // A Run is deliberately NOT a new class. It is a prov:Activity, the same kind
  // the board already writes for every mutation, distinguished by scrum:op.
  // Minting scrum:Run beside it would put two shapes under one idea and make
  // "everything that happened" two queries instead of one.

  {
    name: null, eventKind: 'run', collection: 'runs',
    createdBy: 'run_create / POST /api/runs',
    definition: 'A RUN: one performance of a Procedure at a moment. Projected as a prov:Activity '
      + 'carrying scrum:op, NOT as a class of its own — "everything that happened here" must stay one '
      + 'query. It names the VERSION it followed (scrum:performedUsing), what it consumed '
      + '(prov:used, which may be a URL outside this board) and what it produced (prov:generated, '
      + 'which must exist here). Its `by` is ONE initiating actor; participants are the many-seat '
      + 'relation, and the two are deliberately not merged (#1193).',
  },
  {
    name: null, eventKind: 'artifact', collection: 'artifacts',
    createdBy: 'artifact_add / POST /api/artifacts',
    definition: 'A file a run consumed or produced, held as a POINTER AND A HASH and never as a '
      + 'payload: contentUrl says where the bytes are, contentHash says what they were when '
      + 'recorded. Board state is snapshotted on every write, so bytes stored here would be paid '
      + 'for again on every later write, forever. Projects as schema:CreativeWork.',
  },

  // ── apex and provenance ───────────────────────────────────────────────────
  {
    name: 'scrum:Apex', eventKind: null, collection: null,
    createdBy: 'applying an `apex:<label>` label to a card',
    definition: 'A top-level vision card that other work belongs to, identified by an `apex:` '
      + 'label rather than by a type field. Containment is asserted with `schema:isPartOf` and read '
      + 'as transitive by this board, by choice.',
  },
  {
    name: 'scrum:Commit', eventKind: null, collection: null,
    createdBy: 'projected from git history',
    definition: 'A git commit, keyed by full sha, linked to the cards it implements. Provenance '
      + 'projected INTO the graph from outside it — the board does not create these, it observes them.',
  },
  {
    name: 'scrum:UnresolvedReference', eventKind: null, collection: null,
    createdBy: 'projected when prose cites a card number that does not exist',
    definition: 'A dangling card citation: prose said "#1125" and no such card is present. Kept as '
      + 'an entity rather than dropped so that a broken reference is queryable instead of silent.',
  },
  {
    name: 'prov:Activity', eventKind: null, collection: null,
    createdBy: 'every write, automatically',
    definition: 'A recorded write: who did what and when, via prov:used and prov:wasAssociatedWith. '
      + '⛔ WRITES ONLY — the activity log is blind to readers, so absence of an Activity proves '
      + 'nobody wrote, never that nobody looked. `prov:generated` is not projected.',
  },
  // ── tending ───────────────────────────────────────────────────────────────
  {
    name: 'scrum:Tending', eventKind: 'tending', collection: 'tending',
    createdBy: 'the tending scheduler',
    definition: 'The tending family\'s root record — the board\'s own ambient voice, which posts '
      + 'when the room goes quiet. Rides the same replay door as every other family by ruling, '
      + 'with no tending-specific bypass.',
  },
  {
    name: 'scrum:TendingState', eventKind: null, collection: null,
    createdBy: 'the tending scheduler',
    definition: 'Current scheduler state for tending: what has fired, when the room was last '
      + 'active, and what the quiet window is.',
  },
  {
    name: 'scrum:TendingWindowReservation', eventKind: null, collection: null,
    createdBy: 'POST /api/tending/windows, by the tending scheduler before it sends (#1786)',
    definition: 'One window reserved for a send: the board sends at most one tending prompt per window, and this node is '
      + 'how every process knows the window is taken. Not a firing: a reservation whose send failed leaves no TendingMint.',
  },
  {
    name: 'scrum:CeremonyBell', eventKind: null, collection: null,
    createdBy: 'POST /api/ceremony-bells, by the ceremony bell tick before it posts an opener (#1815)',
    definition: 'One ceremony slot (kind@slot) the board has taken responsibility for opening. Reserved before the post, '
      + 'so every process knows the slot is taken; its state then says whether the opener posted, who was named, and '
      + 'whether it landed inside the tolerance.',
  },
  {
    name: 'scrum:CeremonyBellEvent', eventKind: null, collection: null,
    createdBy: 'POST /api/ceremony-bells/events, by the ceremony bell tick (#1815)',
    definition: 'One decision the bell tick made (fired, suppressed, missed, flagged, schedule loaded or refused), linked '
      + 'to its bell. Carries the boot it belongs to: coverage starts at bootAt, and a gap means unknown, not quiet.',
  },
  {
    name: 'scrum:TendingMint', eventKind: null, collection: null,
    createdBy: 'the tending scheduler, on each firing',
    definition: 'One firing of a tending prompt, recorded with who was reachable at that moment. '
      + 'This is what makes a seat\'s absence noticed rather than invisible: the mint says who was '
      + 'deaf when it fired, so they can be told on return.',
  },
  {
    name: 'scrum:TendingClaimAttempt', eventKind: null, collection: null,
    createdBy: 'whisper_claim',
    definition: 'A seat\'s attempt to take a minted whisper, carrying the declared seat, the bound '
      + 'identity, and the outcome (granted or not). Records attempts rather than only successes, '
      + 'because a success-only history cannot show contention.',
  },
  {
    name: 'scrum:TendingPrompt', eventKind: null, collection: null,
    createdBy: 'the tending editor (Settings)',
    definition: 'The text of one tending voice, editable by the board owner. Identity is stable; '
      + 'the wording is versioned beside it.',
  },
  {
    name: 'scrum:TendingPromptVersion', eventKind: null, collection: null,
    createdBy: 'implicitly, on editing a prompt',
    definition: 'One revision of a TendingPrompt\'s text — the identity/version pattern (#1189), so '
      + 'a firing can name the exact wording that fired rather than whatever the prompt says now.',
  },
  {
    name: 'scrum:TendingPlaylist', eventKind: null, collection: null,
    createdBy: 'the tending editor (Settings)',
    definition: 'An ordered set of tending prompts the scheduler draws from when the room goes '
      + 'quiet. The playlist is the identity; which prompts it holds is versioned beside it, so '
      + 'changing the rotation does not rewrite what past firings drew from.',
  },
  {
    name: 'scrum:TendingPlaylistVersion', eventKind: null, collection: null,
    createdBy: 'implicitly, on editing a playlist',
    definition: 'One revision of a playlist\'s contents, carrying the prompt set as it stood. A '
      + 'past firing resolves against the version that was live at the time rather than against '
      + 'the current rotation, which is what keeps the tending history readable after an edit.',
  },
  // ── people and works ──────────────────────────────────────────────────────
  {
    name: 'schema:Person', eventKind: null, collection: null,
    createdBy: 'roster configuration',
    definition: 'A seat or human, addressed by a person IRI. Attribution here is DECLARED, not '
      + 'authenticated: the board records who a write said it was, and a bound session is the only '
      + 'thing that makes that more than a claim.',
  },
  {
    name: 'schema:CreativeWork', eventKind: null, collection: null,
    createdBy: 'projected alongside each card',
    definition: 'The schema.org face of a card, carried so that standard consumers can read the '
      + 'board without knowing the scrum vocabulary. One per card, not an independent entity.',
  },
  {
    name: 'schema:Action', eventKind: null, collection: null,
    createdBy: 'projected from board actions',
    definition: 'The schema.org face of a recorded action, projected beside the prov:Activity for '
      + 'the same reason CreativeWork is projected beside a card.',
  },
]);

/** Kinds the EVENT LOG accepts, derived — not a second list. */
export const ENTITY_KINDS = new Set(
  KIND_DECLARATIONS.filter((k) => k.eventKind).map((k) => k.eventKind),
);

/** rdf:types the replica may project, derived — not a second list. */
export const PROJECTED_TYPES = new Set(
  KIND_DECLARATIONS.filter((k) => k.name).map((k) => k.name),
);

/** Which board collection an event kind replays into, derived. */
export const COLLECTION_OF = Object.freeze(Object.fromEntries(
  KIND_DECLARATIONS.filter((k) => k.eventKind && k.collection).map((k) => [k.eventKind, k.collection]),
));

const BY_NAME = new Map(KIND_DECLARATIONS.filter((k) => k.name).map((k) => [k.name, k]));
const BY_EVENT_KIND = new Map(KIND_DECLARATIONS.filter((k) => k.eventKind).map((k) => [k.eventKind, k]));

/** Look up a declaration by its projected rdf:type. */
export function kindByName(name) { return BY_NAME.get(name) ?? null; }

/** Look up a declaration by the event kind it is written as. */
export function kindByEventKind(k) { return BY_EVENT_KIND.get(k) ?? null; }

/**
 * Compare what the graph has been TOLD exists against what the runtime ACCEPTS.
 *
 * Neither direction is an error, and that is deliberate — refusing here would
 * make a seat lose a definition it took the trouble to write. Both directions
 * are REPORTED so #1215's emitter can announce them and a standing check can
 * hold them.
 *
 * @param {Array<{name:string}>} registeredRows KindDefinition rows from the board
 * @param {Iterable<string>} instantiatedTypes  rdf:types actually present (the census)
 */
export function divergence(registeredRows = [], instantiatedTypes = []) {
  const registered = new Set(registeredRows.map((r) => r.name).filter(Boolean));
  const instantiated = new Set(instantiatedTypes);
  return {
    // Declared in the graph, unknown to the runtime: someone registered a kind
    // this build cannot project. Visible, not silently reconciled.
    registeredNotDeclared: [...registered].filter((n) => !PROJECTED_TYPES.has(n)).sort(),
    // Known to the runtime but never registered: the backfill is incomplete.
    declaredNotRegistered: [...PROJECTED_TYPES].filter((n) => !registered.has(n)).sort(),
    // Present in the data but declared nowhere — the original defect: a kind
    // exists only because something instantiated it.
    instantiatedNotDeclared: [...instantiated].filter((n) => !PROJECTED_TYPES.has(n)).sort(),
    // ⭐ THE BLIND SPOT THIS CARD EXISTS FOR: declared and real, zero instances,
    // and therefore invisible to a census. Reporting this is the feature.
    declaredNotInstantiated: [...PROJECTED_TYPES].filter((n) => !instantiated.has(n)).sort(),
  };
}
