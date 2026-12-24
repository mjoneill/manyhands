/**
 * core/persistent-stores.mjs — #1152: the graph-native invariant, as DATA.
 *
 * Decision `aaf1774b`, ratified by three seats on 2026-08-30 and prose ever
 * since: **new entity kinds are born in the graph; a new side-file needs
 * the owner's explicit sign-off.** All three said it should be wired as a check
 * rather than written down, "because a vision constraint that isn't a gate gets
 * eroded by good engineers being locally right."
 *
 * This file is the registry the check reads. Adding a persistent store without
 * adding it here makes the suite fail in the invariant's words.
 *
 * ── WHY THE CHECK MEASURES THE RUNTIME AND NOT A GREP ───────────────────────
 *
 * ⛔ The obvious implementation — scan the source for open sites, compare to a
 * list — is one I built far enough to disprove. THREE greps over the same tree
 * returned THREE DIFFERENT SETS (2026-09-03):
 *
 *   `SCRUM_*(FILE|DIR|STORE|PATH)` env names   → 13, and MISSED SCRUM_SEAT_TOKENS
 *   `^const [A-Z_]+ =` path constants          → found SEAT_TOKENS, missed SCRUM_EVENTS_DIR
 *   every `SCRUM_*` in core+server+mcp         → missed the whisper/channel/tending config files
 *
 * ⇒ A registry validated against a scan is only as complete as the scan, and a
 * check that claims completeness it does not have is worse than no check: it
 * tells the next reader the invariant is guarded. So the population comes from
 * the PROCESS — every path the running server actually opens, recorded by an
 * fs hook — and the scan is kept only as a cross-check that can add candidates,
 * never as the authority.
 *
 * ⚠️ WHAT THIS STILL CANNOT SEE, stated rather than papered over: a store the
 * runtime opens only on a code path no test exercises. The recording is as
 * complete as the requests the check makes, and no more. So this registry
 * deliberately lists stores the SCAN found but the recording has NOT yet
 * observed — seat-tokens, the channel and tending configs, search-index —
 * because a registry that held only what one test run happened to touch would
 * shrink to whatever the newest test exercised. ⇒ Entries here are ALLOWANCES,
 * not observations: presence means "if the runtime opens this, that is
 * expected", never "the runtime opened this".
 */

/**
 * RECORD      — the store IS the authority for its content. A new one is the
 *               thing the invariant gates: it needs the owner's sign-off.
 * PROJECTION  — derived from a RECORD and rebuildable by discarding it. Adding
 *               one is ordinary engineering; losing one costs time, not truth.
 * CONFIG      — operator-supplied input, not board content. Not a side-file in
 *               the invariant's sense: it holds no entities.
 * LOG         — append-only telemetry read by humans, never by the board.
 * SECRET      — credentials. ⛔ Never printed, never pasted, never diffed.
 */
export const STORE_KINDS = ['RECORD', 'PROJECTION', 'CONFIG', 'LOG', 'SECRET'];

/**
 * Every persistent store the runtime is ALLOWED to open.
 *
 * `match` is tested against the basename of an opened path, so a store keeps
 * its identity when an operator relocates it with an env var — the invariant is
 * about what KIND of thing exists, not where it lives.
 */
/*
 * #1339: `example` is the store's default path relative to the repository, and `match` must accept its basename.
 * tests/gitignore-stores-1339.test.mjs checks every example with `git check-ignore --no-index`, so a store registered
 * here without an ignore rule fails the suite. `shipped` marks a default the repository tracks on purpose (the runtime
 * only reads it), with the reason; such a store must be tracked and must NOT be ignored.
 */
export const PERSISTENT_STORES = [
  { match: 'board-data.json', example: 'board-data.json', kind: 'RECORD', env: 'SCRUM_BOARD_FILE',
    why: 'THE board. schema.org JSON-LD @graph since #227; the authority for cards, columns, people, decisions written before #1147, memories, tending, obligations, wakes.' },
  { match: /^events-\d{4}-\d{2}-\d{2}\.jsonl$/, example: 'board-data-events/events-2026-09-10.jsonl', kind: 'RECORD', env: 'SCRUM_EVENT_LOG_DIR',
    why: 'The event log, day-segmented (#679). RECORD and not a projection since #1143/#1147: seat state and decisions are born here and the document carries no row, so discarding it loses facts.' },
  { match: /^work-objects\.jsonl$/, example: 'work-objects.jsonl', kind: 'RECORD', env: 'SCRUM_WORK_STORE',
    why: 'RETIRED (#1763, 2026-10-27): the #755 work-declaration ledger. Nothing reads or writes it; its 53 transitions are executor nodes. Kept read-only (its .retired marker is written at the switch-over restart) and in the record-files backup, as the record of a retired protocol.' },
  { match: /^(cursors)\.json$/, example: 'board-data-events/cursors.json', kind: 'RECORD', env: 'SCRUM_EVENT_LOG_DIR',
    why: 'Per-seat DELIVERY cursors (#683, core/cursors.mjs, /api/cursors/*): served-then-acked read positions, kept in the event-log folder. RECORD because a lost cursor re-delivers or skips posts. (Until #1763 this entry named SCRUM_WORK_STORE and the work ledger, which was wrong on both counts.)' },
  { match: /^attachments?$/, example: 'attachments/', kind: 'RECORD', env: 'SCRUM_ATTACHMENTS_DIR',
    why: 'Uploaded bytes (#238). Blobs cannot live in JSON-LD; the graph holds the reference and this holds the content.' },
  { match: 'graph-snapshot.json', example: 'graph-snapshot.json', kind: 'PROJECTION', env: null,
    why: '#884\'s snapshot sidecar (seq, hash cache, triple count) beside graph-snapshot.nq — a dump of the in-process replica keyed by event-log seq, rebuilt by discarding it (the next boot is cold and replays the log). Read by #1386\'s store meter on every /api/checks, which is how the #1152 gate first saw it: the fixture servers never dump one.' },
  { match: 'graph-snapshot.nq', example: 'graph-snapshot.nq', kind: 'PROJECTION', env: null,
    why: 'The replica itself as N-Quads, #884. Same rebuild rule as its sidecar: delete both and the boot is cold.' },
  { match: 'sha-integrity.json', example: 'sha-integrity.json', kind: 'PROJECTION', env: 'SCRUM_SHA_INTEGRITY_FILE',
    why: 'The deploy-time sha stamp (#1008, ancestry added #1020). Rebuilt by every deploy from the board plus the git roots; the live server serves an export with no .git, which is why it is a file at all.' },
  { match: 'predicate-profiles.json', example: 'predicate-profiles.json', kind: 'PROJECTION', env: 'SCRUM_PREDICATE_PROFILES_FILE',
    why: '#2362\'s precomputed predicate profile: how each scrum: predicate is used per subject class (counts, object kinds, samples, query counts), with measuredAt + commitSeq. Computed from the graph by the scheduled producer (scripts/predicate-profiles-once.mjs) and regenerable by re-running it; never the authority for anything.' },
  { match: 'search-index.jsonl', example: 'search-index.jsonl', kind: 'PROJECTION', env: null,
    why: 'Semantic search embeddings. Rebuildable from card text at the cost of an embedding pass.' },
  { match: 'recall-index.jsonl', example: 'recall-index.jsonl', kind: 'PROJECTION', env: null,
    why: 'Ambient recall\'s claim embeddings (#1689): one row per claim the extractor published, its gist (or its quote) embedded under the search embedder\'s model, beside search-index.jsonl. Rebuildable from the graph\'s claims at the cost of an embedding pass; a model change re-embeds it.' },
  { match: 'recall-queue.json', example: 'recall-queue.json', kind: 'PROJECTION', env: null,
    why: 'Ambient recall\'s WORK QUEUE (#1689): which posts the recall job has decided (so none is computed twice), which could not be decided and wait for a bounded retry, and which gave up. Operational state about the job, not a record: the offers, openings and reads are graph nodes (kinds recall.offer, recall.open, recall.read). Losing it costs a recomputation and the pending retries, never a fact. Capped to the newest 2,000 posts.' },
  { match: 'recall-offers.json', example: 'recall-offers.json', kind: 'PROJECTION', env: null,
    why: 'Ambient recall\'s read cache of the graph\'s scrum:RecallOffer nodes, keyed by post (#1689), so a post read adds no executor query. Rebuilt from the graph with one query when it is missing; added to when an offer write is APPLIED.' },
  { match: 'served-files.json', example: 'served-files.json', shipped: 'a default the repository ships and the runtime only reads (server.js static allow-list); scripts/build-served-files.mjs writes it from the pages\' imports, and the server never writes it', kind: 'CONFIG', env: null,
    why: 'The static-file allow-list for the web server (#2531 slice A): the exact URL paths the 7 pages, their 30 imported core modules/stylesheets, tests.js and robots.txt need. A tracked repository file, not board content; the runtime only reads it, and tests rebuild it from the pages to catch drift.' },
  { match: 'knowledge-recall.json', example: 'knowledge-recall.json', shipped: 'a default the repository ships and the runtime only reads (core/knowledge-recall.mjs RECALL_CONFIG_FILE); edits an operator makes are theirs to commit or not', kind: 'CONFIG', env: null,
    why: 'Ambient recall\'s settings (#1689): the bar, how many items, the quiet window, the shortest post and the deadline. A tracked file at the repo root, strict like knowledge-linking.json: a missing or invalid file turns recall off and says why.' },
  { match: 'seat-inbox-cursor.json', example: 'seat-inbox-cursor.json', kind: 'PROJECTION', env: null,
    why: 'The seat inbox reconciler\'s place in the commit-ordered post feed (#1902), and the time it began observing. The rows it writes are graph nodes (scrum:Delivery, derived per seat and post), so a re-read of the feed makes the same rows, never a second one. Losing it restarts the reconciler at the feed\'s TIP: posts committed while it was missing are not offered by this path (the MCP hint still offers a channel resident\'s), and the report\'s observingSince moves to the restart.' },
  { match: 'tending-provenance.json', example: 'tending-provenance.json', kind: 'PROJECTION', env: 'SCRUM_TENDING_PROVENANCE_FILE',
    why: 'What the tending loop has already said, so it does not repeat itself. Derived from tending state.' },
  { match: 'roster.json', example: 'roster.json', kind: 'CONFIG', env: 'SCRUM_ROSTER_FILE',
    why: 'Who the seats are. Operator-supplied, gitignored on purpose (#1149); holds no board entities.' },
  { match: /^tending-config\.json$/, example: 'core/tending-config.json', kind: 'CONFIG', env: null,
    why: 'Operator configuration for the tending loop. Inputs, not content.' },
  { match: 'ceremony-schedule.json', example: 'ceremony-schedule.json', kind: 'CONFIG', env: 'SCRUM_CEREMONY_SCHEDULE_FILE',
    why: 'The ceremony bell\'s schedule (#1815): which ceremonies open themselves, at what weekday and UTC time, with the bell\'s own enabled flag. Read by the MCP on every tick, so an edit applies with no restart; an invalid entry refuses the whole schedule. The bell\'s state and events live in the graph, not here.' },
  { match: /^channel-config\.json$/, example: 'channel-config.json', kind: 'CONFIG', env: 'SCRUM_CHANNEL_CONFIG_FILE',
    why: 'The channel delivery settings. With the collections unit on (production) a ONE-TIME IMPORT: boot copies it onto the graph node <https://scrumboard.local/config/channel> when none exists, and nothing reads or writes it after (#1784). With the unit off, REST reads and writes it live. The MCP scheduler never opens it; it reads REST.' },
  { match: /^whisper-(state|pool)\.json$/, example: 'whisper-state.json', kind: 'CONFIG', env: null,
    why: 'RETIRED as a live store (#1786): the once-per-window send and claim guards are graph state decided by REST (/api/tending/windows, /api/tending/claims), and the pool is the graph\'s tending prompts. The MCP neither reads nor writes these files; the #805 boot migration imports them once, under the write lock, where they still exist.' },
  { match: /^(graph-query-log|search-log)\.jsonl$/, example: 'graph-query-log.jsonl', kind: 'LOG', env: null,
    why: 'Append-only query telemetry — the only unbiased evidence of what seats actually ask (#1037). Read by humans; nothing reads it back.' },
  { match: /-misses\.jsonl$/, example: 'board-data-misses.jsonl', kind: 'LOG', env: null,
    why: 'The miss log: searches that found nothing. Evidence for what the board cannot answer.' },
  { match: /^seat-tokens\.json$/, example: 'seat-tokens.json', kind: 'SECRET', env: 'SCRUM_SEAT_TOKENS',
    why: 'Seat authentication tokens. ⛔ Contents are never printed, diffed or pasted; this entry exists so the check does not flag it, and for no other purpose.' },
];

/** Does an opened path correspond to a registered store? */
export function storeFor(basename) {
  return PERSISTENT_STORES.find((s) => (typeof s.match === 'string'
    ? s.match === basename
    : s.match.test(basename))) || null;
}

/**
 * The refusal, in the invariant's own words — so a seat who trips it reads the
 * decision rather than a test name.
 */
export function unregisteredStoreMessage(basenames) {
  return 'GRAPH-NATIVE INVARIANT (Decision aaf1774b): new entity kinds are born in the graph; '
    + 'a new side-file needs the owner\'s explicit sign-off.\n'
    + `The runtime opened ${basenames.length} persistent store(s) that the registry does not allow: `
    + `${basenames.join(', ')}.\n`
    + 'If this is a PROJECTION, a CONFIG, a LOG or a SECRET, add it to PERSISTENT_STORES in '
    + 'core/persistent-stores.mjs with the reason it is allowed. If it is a RECORD — if it is the '
    + 'authority for some kind of entity — it is the thing the invariant gates, and it needs the '
    + 'owner\'s sign-off recorded on a card BEFORE it ships, not this line edited.';
}
