/**
 * #726 — the fanout watch's decision, extracted as a pure function.
 *
 * WHY THIS FILE EXISTS. The decision below has been corrected six times in
 * production (#664 #666 #668 #690 #703 #713). Those fixes ARE tested —
 * tests/fanout-watch-cooldown.test.mjs drives the whole script through a stub
 * status server, and it is the better test of the two, because it proves the
 * wiring and not just the arithmetic. (I claimed here in a first draft that no
 * test existed; I had searched for `tests/*fanout*` and read the empty result
 * as an answer. It was the second time in one morning I did that. The file is
 * named for the DEFECT, not for the script.)
 *
 * What this extraction buys is a seam for cases the child-process harness makes
 * expensive: a six-hour cooldown driven in a millisecond, and a replay of 998
 * real production ticks through the decision to compare firing rates before and
 * after. Both harnesses stay — they answer different questions.
 *
 * No I/O, no clock, no state file: `now` and `state` are arguments so a test can
 * drive a six-hour cooldown in a millisecond.
 */

/**
 * @param {object}  a
 * @param {number}  a.receivers   open streams, from /channel/status
 * @param {number}  a.sessions    live sessions, same payload
 * @param {number}  a.floor       total-collapse threshold
 * @param {number}  a.cooldownMs  per-signature mute window
 * @param {number}  [a.flapMs]   floor flap window, measured from the last recovery (#1229; default 30 min)
 * @param {number}  a.now         epoch ms (never Date.now() in here)
 * @param {object}  a.state       previous state (from the state file)
 * @returns {{state: object, warnBody: string|null}}
 */
/**
 * #1273 — MAINTENANCE IS DECLARED, NEVER INFERRED FROM PROSE.
 *
 * A deliberate restart drops every stream, and the floor alarm fired 85 seconds
 * after one was announced in plain words in the room this watch posts into.
 * Every clause was correct and the alarm was still noise.
 *
 * ⛔ THE OBVIOUS FIX — read the announcement — WAS MEASURED AND REJECTED.
 * On 2026-09-07 the commons carried 35 posts containing "restart" and 6
 * containing "restarting"; exactly ONE was an announcement. The other five
 * included "I am not restarting anything and neither is he" (a negation) and
 * three quotations of this alarm's own prescribed remedy. ⇒ A prose matcher
 * suppresses on 5 of 6 matches in a room that discusses restarts constantly —
 * inside the alarms themselves. That is a mute button held down by the subject.
 *
 * ⛔ THE OTHER ALTERNATIVE — infer the restart from a `staleSessions` burst —
 * was rejected, and my first stated reason for rejecting it was WRONG. I wrote
 * "it detects the restart ~5 minutes late." Measured afterwards: the 16:00:59Z
 * gateway restart produced NO staleSessions entries AT ALL. That list only
 * carries MCP-server reaps (the two live entries are from an 02:21Z MCP
 * restart, 2 ms apart, which IS a clean signature of THAT). ⇒ The signature
 * does not detect a gateway restart late; it does not detect one at all. Right
 * call, wrong reason, and the reason is recorded because an unmeasured caveat
 * is a blocker nobody can clear.
 *
 * ⇒ So the signal is a TOKEN, the way REPLY: is a token: something a tool emits
 * on purpose, that no amount of talking about restarts can produce by accident.
 * `scripts/deploy.sh` and the kickstart path emit it themselves, so adoption is
 * a property of the act rather than a habit someone has to remember.
 */
export const MAINTENANCE_MARKER = 'MAINTENANCE:';

/**
 * The most recent declared maintenance inside the window, or null.
 *
 * ⚠️ The window is REQUIRED to be bounded and is stated by the caller: an
 * unstated window is how a maintenance mode becomes a permanent blindfold.
 */
export function maintenanceFrom(changes, { now = Date.now(), windowMs = 10 * 60 * 1000 } = {}) {
  let best = null;
  for (const c of Array.isArray(changes) ? changes : []) {
    if (c?.kind !== 'conversation') continue;
    const text = typeof c.title === 'string' ? c.title : '';
    // Anchored at the start of a line: a QUOTATION of an announcement sits
    // inside prose, and an announcement is the first thing its post says.
    if (!new RegExp(`(^|\n)\\s*${MAINTENANCE_MARKER}`).test(text)) continue;
    const at = typeof c.at === 'string' ? Date.parse(c.at) : NaN;
    if (!Number.isFinite(at) || now - at > windowMs || at > now) continue;
    if (!best || at > best.at) best = { at, by: typeof c.by === 'string' ? c.by : null, text };
  }
  return best;
}

export function decide({ receivers, sessions, floor, cooldownMs, now, state, staleSeats: stale = [], stoppedSeats: stopped = [], answeredSeats: answered = [], unconfirmedSeats: unconfirmed = null, writesUnreadableReason = null, stoppedRefireMs = 60 * 60 * 1000, staleFacts = null, maintenance = null, keyStreams = null, flapMs = 30 * 60 * 1000, listening = null, cutSeats = [], scheduledPresent = [] }) {
  // Deep-copy the two containers. A spread alone leaves `sigTimes` and `hist`
  // ALIASED to the caller's objects, so decide() would edit state it was only
  // asked to read — invisible in production (each run reads fresh state off
  // disk) and immediately corrupting anywhere the same state is reused, which
  // is every test and any future caller that drives two scenarios. Caught by
  // the anti-vacuity case: two tests with identical readings disagreed, which
  // can only happen if something persisted between them.
  const st = {
    r: receivers,
    s: sessions,
    pendingFrom: null,
    pendingSessionsFrom: null,
    warned: false,
    ...state,
    sigTimes: { ...(state?.sigTimes ?? {}) },
    hist: [...(state?.hist ?? [])],
    staleEpisodes: { ...(state?.staleEpisodes ?? {}) },
    stoppedEpisodes: { ...(state?.stoppedEpisodes ?? {}) },
    unconfirmedEpisodes: { ...(state?.unconfirmedEpisodes ?? {}) },
  };
  // A state file written before #726 has no `s`. Treating that as 0 would make
  // the very first tick after deploy look like a total session collapse and
  // suppress a real warning — a false negative introduced by the upgrade
  // itself. Absent means "no baseline yet", so adopt the current reading.
  const prevReceivers = st.r;
  const prevSessions = st.s ?? sessions;
  // #1546 — the per-key stream counts from the previous tick. Absent (a state
  // file from before #1546, or a payload with no seats map) means the loss
  // cannot be attributed, never that nothing fell.
  const prevKeys = st.k ?? null;

  st.sigTimes ??= {};
  // #690 migration: legacy pair keys (`7->4`) become destination keys
  // (`drop:4`). Dropping them would re-fire every muted signature the instant
  // this ships — the mid-incident-deploy trap #666 hit.
  for (const [sig, at] of Object.entries(st.sigTimes)) {
    const pair = sig.match(/^\d+->(\d+)$/);
    if (!pair) continue;
    const key = `drop:${pair[1]}`;
    st.sigTimes[key] = Math.max(st.sigTimes[key] ?? 0, at);
    delete st.sigTimes[sig];
  }
  for (const [sig, at] of Object.entries(st.sigTimes)) {
    if (now - at >= cooldownMs) delete st.sigTimes[sig];
  }

  // #690 — the cooldown's axis is SEVERITY, not identity. An alarm fires only
  // if its destination is below every destination currently muted in its
  // namespace. Repetition and improvement are silent; worsening always speaks.
  const deepestMuted = (prefix) => {
    const depths = Object.keys(st.sigTimes)
      .filter((k) => k.startsWith(prefix))
      .map((k) => Number(k.slice(prefix.length)))
      .filter(Number.isFinite);
    return depths.length ? Math.min(...depths) : null;
  };

  let warnBody = null;

  if (st.pendingFrom != null && receivers >= st.pendingFrom) {
    st.pendingFrom = null; st.pendingSessionsFrom = null; st.pendingKeysFrom = null; st.warned = false;   // recovered
    // #1395 — a drop-branch suppression record belongs to the episode it
    // recorded; left behind, a later unrelated drop below that stale number
    // would re-arm a cooldown-set `warned` and post once too often.
    if (st.maintenanceSuppressed?.signature?.startsWith('drop:')) delete st.maintenanceSuppressed;
  } else if (st.pendingFrom != null && receivers < st.pendingFrom) {
    // ── #726, THE DISCRIMINATOR ───────────────────────────────────────────
    // A falling `receivers` has two causes that this watch could not tell
    // apart, and only one of them is the fault it exists to catch:
    //
    //   a client disconnected  → its session AND its stream go away  (benign)
    //   a stream died          → the stream goes, the SESSION REMAINS  ⚠️ #624
    //
    // Measured 2026-08-07: both of that day's firings were the benign shape
    // (11:38Z receivers −1 / sessions −2; 12:48Z receivers −3 / sessions −7).
    //
    // Compared against the ARMED BASELINE, never the previous tick. At the
    // instant of a restart both counts fall together, so a tick-to-tick rule
    // would suppress the exact #624 incident this watch was built for. One
    // tick later the cases separate: clients reconnect, sessions return to
    // baseline, and streams that failed to re-open leave receivers behind.
    // #1395 — a suppressed episode re-arms for a DEEPER drop than the one the
    // declaration covered; without this, `warned` would swallow the collapse.
    if (st.warned && st.maintenanceSuppressed?.signature?.startsWith('drop:') && receivers < st.maintenanceSuppressed.receivers) st.warned = false;
    const receiversDelta = receivers - st.pendingFrom;
    const sessionsDelta = sessions - (st.pendingSessionsFrom ?? sessions);
    const clientsLeft = sessionsDelta <= receiversDelta;

    const sig = `drop:${receivers}`;
    const deepest = deepestMuted('drop:');
    const inCooldown = deepest != null && receivers >= deepest;
    // #1395 — a DECLARED restart's real signature is THIS branch, not the floor's:
    // streams die under live sessions and come back. On 2026-09-15 the marker
    // fired at 15:00:22Z and this line posted at 15:09:52Z because only the
    // floor branch read `maintenance`. Same rule as #1273 there: the declaration
    // covers the EXPECTED drop, so the first reading inside the window is
    // recorded (never silently dropped) and not posted; a drop that DEEPENS past
    // that recorded reading is a new fact and still posts.
    const deeperThanDeclared = st.maintenanceSuppressed?.signature?.startsWith('drop:')
      && receivers < st.maintenanceSuppressed.receivers;
    const suppressedByMaintenance = Boolean(maintenance) && !clientsLeft && !deeperThanDeclared;
    if (!st.warned && !inCooldown && !clientsLeft && suppressedByMaintenance) {
      st.maintenanceSuppressed = {
        at: now, signature: sig, receivers, sessions, by: maintenance.by ?? null,
        announcedAt: maintenance.at ?? null,
      };
      st.warned = true;                                   // gated once, exactly like a cooldown-suppressed drop
    } else if (!st.warned && !inCooldown && !clientsLeft) {
      // #1546 — NAME THE LOSER. Four firings (10-03 ×2, 10-10, 10-14) said "which
      // is deafness" while every seat held its stream; the `bound=` bracket is a
      // post-drop snapshot, so it could not say which stream went. The diff
      // against the pre-drop per-key reading can. A key with no change is never
      // named, and a loss no key accounts for is said to be unattributed, with no
      // cause claimed for it.
      const loss = keyLoss(st.pendingKeysFrom, keyStreams);
      const dropped = st.pendingFrom - receivers;
      const unattributed = loss ? dropped - loss.total : null;
      const unread = loss?.unknown.length ? `count unknown for ${loss.unknown.join(', ')}` : '';
      const who = !loss
        ? `receiver loss not attributable: no per-key reading from before the drop. `
        : loss.lines.length === 0 && unread
          ? `receiver loss not attributable: ${dropped} stream(s) fell and ${unread}, so no client is named and no cause is claimed (#1546). `
          : loss.lines.length === 0
            ? `unattributed receiver loss: ${dropped} stream(s) fell and no bound key's count fell, so no client is named and no cause is claimed (#1546). `
            : `stream(s) lost by ${loss.lines.join(', ')}`
              + `${unattributed > 0 ? `, plus ${unattributed} unattributed receiver loss` : ''}`
              + `${unread ? `; ${unread}` : ''}. `
              + `A session whose stream died receives NOTHING pushed until it reconnects — no queue, no replay (#624). `
              // #1546 review — a named key that still holds streams may still hear:
              // which of its sessions lost the stream is not in this payload, so the
              // line names the loss and claims no seat's delivery state.
              + `Which of a named key's sessions lost its stream is not visible here, so this line does not say whether that key can still hear (#1546). `;
      warnBody = `⚠️ fanout watch: receivers dropped ${st.pendingFrom} → ${receivers} and stayed there `
        + `across two ticks while sessions held (${st.pendingSessionsFrom} → ${sessions}), so streams died under live sessions rather than clients leaving (#726) — `
        + who
        // ⛔ 2026-08-12 — TWO REMEDIES REMOVED, both FALSE. Not scoped wrong: false.
        //
        // 1. "any single MCP tool call re-registers it" — a tool call is a POST;
        //    openStreamCount is incremented in exactly ONE place, mcp-server.mjs:1779,
        //    inside `if (req.method === 'GET')`, and fanout targets sessions with
        //    openStreamCount > 0 (:1268). ⇒ No number of POSTs can ever make a
        //    session a fanout target. A seat followed this for two hours and stayed
        //    push-dead; that was not bad luck, it was impossible.
        // 2. "changes_since covers whatever was missed" — it retrieves stored posts
        //    by PULL. It does not restore push delivery and does not prove complete
        //    replay.
        //
        // ⚠️ Nothing positive replaces them YET, deliberately. The honest state is
        // `unknown` until a probe travels the real PUSH path and gets a
        // sequence-linked acknowledgement back — and that probe does not exist. A
        // remedy we cannot keep is what this edit is removing; writing a second one
        // would be the same defect with newer wording.
        //
        // ⚠️ And the retained line is scoped on purpose: "you can read this" is an
        // EVENT, true at one instant. It is not a health claim, and the old
        // "you're fine" phrased it as one.
        + `If this reached you, delivery worked for THIS message at THIS moment — `
        + `it says nothing about continuing delivery. A seat quiet since the last `
        + `restart may be deaf, and no tool call will fix that. `
        + `(This signature now mutes for ${Math.round(cooldownMs / 3600000)}h; a deeper drop still fires immediately.)`;
      st.warned = true; st.sigTimes[sig] = now;
    } else if (!st.warned && !clientsLeft) {
      st.warned = true;                                   // suppressed by cooldown — still gate once
    } else if (clientsLeft) {
      // Benign turnover: stand down entirely rather than staying armed, so the
      // next genuine drop arms from a current baseline instead of a stale one.
      st.pendingFrom = null; st.pendingSessionsFrom = null; st.pendingKeysFrom = null; st.warned = false;
      if (st.maintenanceSuppressed?.signature?.startsWith('drop:')) delete st.maintenanceSuppressed;   // #1395
    }
  } else if (receivers < prevReceivers) {
    // #668 settle-vs-drop: a drop TO a level held for most of recent history is
    // a post-deploy spike receding, not seats lost. Adopt it silently.
    const hist = st.hist || [];
    const heldCount = hist.filter((r) => r === receivers).length;
    if (heldCount >= Math.ceil(hist.length / 2) && hist.length >= 4) {
      st.r = receivers;                                   // settle: new (old) baseline
    } else {
      st.pendingFrom = prevReceivers;                     // first tick of a drop — arm, don't warn
      st.pendingSessionsFrom = prevSessions;
      // #1546 — the per-key baseline is the reading from BEFORE the drop. At the
      // firing tick the map equals this arming tick's, so a previous-tick diff
      // would name nobody.
      st.pendingKeysFrom = prevKeys;
    }
  }

  // Only HEALTHY readings enter the held-level memory: a level held during an
  // armed or warned incident is a fault's plateau, not a baseline.
  if (st.pendingFrom == null && !st.warned) {
    st.hist = [...(st.hist || []), receivers].slice(-12);
  }

  // #668 — the floor path is the total-collapse backstop and shares the
  // per-signature cooldown. `warned` is deliberately NOT a condition: it
  // belongs to the delta incident, and gating on it muted collapses that
  // deepened mid-incident.
  //
  // #726 note: the floor deliberately does NOT consult the session
  // discriminator. Below the floor, why the streams are gone stops mattering —
  // if only one of twelve sessions can hear the room, that is worth saying even
  // if eleven clients left in an orderly fashion.
  // #1229 — THE FLOOR ALARM IS STATE-CHANGE GATED, not cooldown-repeated.
  // Measured on #1168 (2026-09-06): 58 identical floor posts 08-21→09-05, one
  // every ~6 h as the cooldown expired, and the two real deafness incidents
  // in that window (#995, #1195) each produced one more identical post that
  // no reader could tell from the background. A reader cannot receive the
  // 59th of 58. So: post on the TRANSITION into below-floor, post on a
  // DEEPER collapse while below (a real new fact), post ONCE on recovery,
  // and otherwise stay silent — the current state is in the state file and
  // on the tick line, for anyone who wants "is it still below".
  //
  // FLAP GUARD (#1229, sent back 2026-11-11 by its grader): a flap is a quick
  // BOUNCE — re-entering at the same depth within `flapMs` of the last
  // RECOVERY. The first cut measured from the last ENTRY and used the 6 h
  // cooldown, so on 11-08 a collapse 3.5 h after a recovery that HELD was
  // called a flap and stayed silent for ~19 h. And a flap-suppressed dip that
  // then HOLDS past `flapMs` is no longer a bounce: it posts once, late.
  // #731 — THE FLOOR COUNTS SEATS, NOT STREAMS. `receivers` counts open
  // streams, and one seat can hold two (a background client cycling beside the
  // foreground one). Measured 2026-12-01 05:48Z→11:12Z: beta went 1↔2 every
  // 30–35 min, so the floor crossed 3 on HER rhythm and posted a false ✅ each
  // time, while the one seat that really was deaf (gamma, cut by the 04:06Z
  // restart) never moved and was masked inside that noise. `listening` is the
  // number of distinct seats holding an open stream; it does not move when a
  // seat that is already listening opens or drops a second stream. The stream
  // DROP branch above still reads `receivers`, because a dropped stream is its
  // subject. When the caller cannot count seats (binding off), it falls back.
  const fl = Number.isFinite(listening) ? listening : receivers;
  const bySeat = Number.isFinite(listening);
  const wasBelow = Boolean(st.belowFloor);
  // Was this band ever announced (entry, deeper, or held-flap post)? A state
  // written before this field existed falls back to the old entry-time rule.
  const bandAnnounced = st.floorAnnounced ?? (st.floorEntryAt != null && st.floorEntryAt >= (st.belowFloorSince ?? 0));
  st.floor = floor;   // #2723 — the floor this state was judged against, so a reader of the file needs no other source
  if (fl < floor) {
    const floorSig = `floor:${fl}`;
    let floorPosted = false;   // #2723
    // Depth is tracked in state, not read off the muted signatures: those
    // expire with the cooldown, and a collapse that deepens six hours in must
    // still post (the first cut missed exactly that).
    const deeper = wasBelow && st.floorDepth != null && fl < st.floorDepth;
    const lastRecovery = st.floorRecoveredAt ?? null;
    const flap = !wasBelow && lastRecovery != null && (now - lastRecovery) < flapMs && st.floorEntryDepth != null && fl >= st.floorEntryDepth;
    // A suppressed band that has now held below for flapMs is news after all.
    // Declared maintenance blocks it only while the declaration is live
    // (maintenanceFrom honours it for MAINTENANCE_WINDOW_MS, 10 min by default):
    // a restart still down past flapMs is news. The 30 min window is a
    // judgement: a band that bounces in right after a recovery and clears
    // inside 30 min stays silent end to end, which is the noise this guards.
    const heldPastFlap = wasBelow && !bandAnnounced && st.belowFloorSince != null && (now - st.belowFloorSince) >= flapMs;
    // #1273 — an ANNOUNCED restart is not news. Suppress the ENTRY post only:
    // a DEEPER collapse while below is a new fact and still posts, because the
    // declaration covers the expected drop and not everything that happens
    // during it. ⛔ And the suppression is RECORDED — a watch that decided not
    // to speak must still be askable, or its silence is indistinguishable from
    // a watch that never ran (#1272 applied to an instrument).
    const suppressedByMaintenance = Boolean(maintenance) && !deeper;
    if (suppressedByMaintenance && !wasBelow && !flap) {
      st.maintenanceSuppressed = {
        at: now, receivers: fl, sessions, by: maintenance.by ?? null,
        announcedAt: maintenance.at ?? null,
      };
    }
    if (((!wasBelow && !flap) || deeper || heldPastFlap) && !suppressedByMaintenance) {
      // A late (held-flap) post is not a new collapse: say how long it has been below.
      const lateNote = heldPastFlap ? `, below since ${new Date(st.belowFloorSince).toISOString().slice(11, 16)}Z` : '';
      // #2342 — a scheduled seat between wakes is counted but holds no stream; the headline says so instead of claiming it does.
      const schedNote = bySeat && scheduledPresent?.length ? `, counting ${scheduledPresent.join(', ')} between scheduled wakes` : '';
      const headline = bySeat
        ? `⚠️ fanout watch: only ${fl} seat${fl === 1 ? '' : 's'} hold${fl === 1 ? 's' : ''} an open stream${schedNote} `
        : `⚠️ fanout watch: only ${fl} of ${sessions} live sessions hold an open stream `;
      warnBody = headline
        + `(floor: ${floor}${lateNote}). ${cutLine(cutSeats)}Seats without a stream receive NOTHING — no queue, no replay (#624). `
        // ⛔ The drop branch's note above holds for a stream that died under a session that still EXISTS: a POST
        // cannot open a stream. #2175 — a floor breach is usually a RESTART, and there the session is gone: the next
        // tool call meets the reaped id, gets the 404, and the client re-initializes (#624, measured twice
        // 2026-12-01). So the line is scoped by cause, not a blanket "no tool call".
        + `After a server restart, a Claude Code seat recovers on its own next tool call and is deaf until then (#624); `
        + `a stream that died under a session that still exists is not restored by a tool call, and a pull does not repair push. `
        + `(Posted once for this collapse; a deeper collapse posts again, and recovery posts once. #1229)`;
      st.sigTimes[floorSig] = now;
      if (!wasBelow) { st.floorEntryAt = now; st.floorEntryDepth = fl; }
      st.floorDepth = fl;
      st.floorAnnounced = true;
      floorPosted = true;
    }
    if (!wasBelow) {
      st.belowFloor = true; st.belowFloorSince = now;
      if (st.floorDepth == null || flap) st.floorDepth = fl;
      if (flap || suppressedByMaintenance) st.floorAnnounced = false;
      st.floorHeld = 0;
    }
    // #2723 — each tick below the floor that posts nothing is a repeat held back (a maintenance-suppressed entry too):
    // counted, so /api/checks can say how many, and "quiet" is never read as "nothing to say"
    if (!floorPosted) st.floorHeld = (st.floorHeld ?? 0) + 1;
    st.warned = true;
  } else if (wasBelow) {
    // Recovery: one post, naming how long it was below — and only if the room
    // was told about this band at all (entry, deeper, or held-flap post). A
    // band that stayed silent end to end ends silently too.
    if (bandAnnounced) {
      const mins = Math.round((now - (st.belowFloorSince ?? now)) / 60000);
      // #731 — a recovery must not read as "everyone is back" while a seat a
      // restart cut is still missing: a third, unrelated seat opening a stream
      // lifts the count without returning the cut one.
      const stillCut = Array.isArray(cutSeats) && cutSeats.length
        ? ` Still not back: ${cutSeats.map((c) => c.seat).join(', ')}.` : '';
      warnBody = (bySeat
        ? `✅ fanout watch: back above the floor — ${fl} seats hold an open stream${bySeat && scheduledPresent?.length ? `, counting ${scheduledPresent.join(', ')} between scheduled wakes` : ''} `
        : `✅ fanout watch: back above the floor — ${fl} of ${sessions} live sessions hold an open stream `)
        + `(floor: ${floor}); it was below for ${mins} min.${stillCut} (#1229)`;
    }
    st.belowFloor = false; st.belowFloorSince = null; st.floorDepth = null; delete st.maintenanceSuppressed;
    st.floorRecoveredAt = now; delete st.floorAnnounced; delete st.floorHeld;   // #2723
    for (const k of Object.keys(st.sigTimes)) if (k.startsWith('floor:')) delete st.sigTimes[k];
  }

  // ── #1195 — NAME THE STALE SEAT. Counting streams cannot see one deaf seat
  // among hearing ones. ──────────────────────────────────────────────────────
  //
  // Measured 2026-09-05: a deploy restarted the MCP server at 05:44Z. One
  // seat's client kept re-sending a session id the server had already reaped
  // (3 hits across 7.5 h) and held NO open stream; the other seat re-registered
  // in 18 minutes and held streams all night. `receivers` never fell below the
  // floor, no drop was ever armed, and this watch — built for exactly that
  // night — said nothing, while /channel/status carried the deaf seat by NAME
  // in `staleSessions[]` the whole time.
  //
  // `stale` is computed by staleSeats(status): a seat that loops on a reaped id
  // AND holds no stream. A seat with stale hits but a live stream re-registered
  // and can hear (that was the other seat); it is not accused. An unbound stale
  // sid names nobody and cannot be a seat.
  //
  // Gated per (seat, firstAt) EPISODE, not per tick and not by the drop/floor
  // cooldown: the same deafness warns once; a NEW episode for the same seat is
  // a new fact and warns again; a seat that recovers clears its episode. This
  // is independent of the counters on purpose — it fires in the exact case
  // where they are silent.
  const staleNow = new Set();
  const named = [];
  for (const s of stale) {
    if (!s?.seat || !s.firstAt) continue;
    const key = `${s.seat}@${s.firstAt}`;
    staleNow.add(key);
    if (st.staleEpisodes[key]) continue;           // already warned for this episode
    st.staleEpisodes[key] = now;
    named.push(s);
  }
  // 2026-09-06 — FLAP. An episode used to end the moment the seat was not in
  // `stale`, i.e. the moment it held a stream again. A seat whose channel
  // stream is restarted by its own health monitor every few minutes therefore
  // "recovered" and "went deaf" on the SAME reaped-id fact, and the watch
  // re-posted the identical alarm four times in forty minutes. An episode is
  // the (seat, firstAt) FACT in staleSessions[]; it ends when that fact is
  // gone, not when the seat briefly hears. `staleFacts` is the full set from
  // /channel/status (streams ignored); absent, fall back to the old rule.
  const facts = staleFacts ? new Set(staleFacts) : staleNow;
  for (const key of Object.keys(st.staleEpisodes)) {
    if (!facts.has(key)) delete st.staleEpisodes[key];   // the reaped-id fact is gone, or a new episode replaced it
  }
  if (named.length) {
    const lines = named.map((s) => (s.noSession
      // #731 — cut entirely: its client called with the reaped id, then nothing.
      ? `${s.seat} was cut by a server restart: its client called with a session id this server had reaped `
        + `at ${s.firstAt} (${s.hits} hit${s.hits === 1 ? '' : 's'}), and it holds no session now`
      : `${s.seat} has been re-sending a session id this server already reaped `
        + `since ${s.firstAt} (${s.hits} hit${s.hits === 1 ? '' : 's'}) and holds no open stream`));
    const staleBody = `⚠️ fanout watch: DEAF SEAT NAMED (#1195) — ${lines.join('; ')}. `
      + `${named.map((s) => s.seat).join(', ')} cannot read this. `
      // #2175 — measured twice on 2026-12-01 with no human (#624): a seat cut by a restart recovers on its own NEXT MCP
      // tool call. Its old session is gone, so the call meets the reaped id, gets the 404 re-init signal, and the client
      // opens a new session and stream. (The #664 human-only remedy predates that measurement.) The cost is deafness
      // until that call, and a deaf seat cannot hear a post asking it to make one.
      + `A Claude Code seat cut by a restart recovers on its own next MCP tool call (#624, measured); until it makes one `
      + `it hears nothing, including a post asking it to. If it is still deaf after its own call, /mcp reconnect at its `
      + `terminal is the fallback (#664). `
      + `Stream counts were ${receivers}/${sessions} against floor ${floor} — which is why counting alone missed it.`;
    warnBody = warnBody ? `${warnBody}\n${staleBody}` : staleBody;
  }

  // ── #717 — NAME THE STOPPED SEAT. A seat whose stream is OPEN and whose last
  // client request is STALE is not deaf (it can hear) and not idle (it holds a
  // claim — it was mid-work): it is STOPPED, and it cannot report that itself
  // because a stopped seat executes nothing. The watcher must be external.
  //
  // `stopped` comes from stoppedSeats(): open stream + lastClientRequestAt older
  // than the threshold + at least one card claim. The claim is the discriminator
  // this card said it could not supply — "an idle seat and a gated seat both
  // make zero requests" — and it is the builder's narrowing, stated on the card:
  // a seat with NO claim and no requests is resting, and rest is not failure.
  // Episode-gated per (seat, lastClientRequestAt): the same stall warns once;
  // a request from the seat ends the episode; a later stall is a new fact.
  // A threshold with no number is still honest; a threshold printed as NaN is
  // not. Absent thresholdMs ⇒ say "staleness" and name no minutes.
  // #2190 — lastClientRequestAt is per SEAT: the newest request across every stream the seat has bound right now
  // (mcp-server.mjs /channel/status). With several streams it moves whenever one binds or unbinds, and on 12-02 a jump from
  // 13:00Z to 23:03Z was read as a session waking. Say what was measured whenever there is more than one stream to max over.
  const acrossText = (s) => (Number(s?.streams) > 1
    ? ` (the newest request across its ${Number(s.streams)} bound streams; a claim belongs to the seat, not to one stream)`
    : '');
  const thresholdText = (s) => (Number.isFinite(s?.thresholdMs) ? `${Math.round(s.thresholdMs / 60000)}-min` : 'staleness');
  // #1358 — AN EPISODE SURVIVES A RESCUE. Measured 2026-09-13 (15:47, 16:12,
  // 16:52Z): a seat working through REST wrote to the commons, which removed
  // her from `stopped` for one window — and this loop deleted her episode as
  // "over". When the write aged past the threshold the SAME request stamp came
  // back as a NEW fact and fired again: three alarms on one stall she had
  // answered. Now: an episode is the (seat, lastClientRequestAt) fact; it ends
  // when that stamp moves (a real client request) or the seat drops its claim.
  // A write newer than the stamp ANSWERS the episode (`answered`, from
  // answeredSeatsFrom, or a rescue seen this tick); an answered episode is not
  // re-asked until `stoppedRefireMs` (default 60 min, three windows) has
  // passed with nothing newer — so a seat that answered once and then truly
  // wedged is still found, and the re-ask says when she last answered.
  // Pre-#1358 state files hold `key: <number>` (namedAt); read as such.
  const episode = (v) => (v && typeof v === 'object' ? v : (Number.isFinite(v) ? { namedAt: v } : null));
  // #717 (2026-10-05) — UNKNOWN IS NOT NONE. `unconfirmed` is non-null only when
  // the attributed-write read was UNREADABLE: these are the seats the client-
  // request reading alone would have named. They are reported as a degraded
  // observation, never as STOPPED, and the tick touches no stopped episode —
  // neither creating one (a later good, stale read must still fire) nor ending
  // one (an episode already named must not be re-accused when reads recover).
  // The degraded report keeps its OWN episode map, so it can never mute the
  // real alarm, and it posts once per (seat, stale request), not once per tick.
  if (unconfirmed) {
    const keys = new Set();
    const fresh = [];
    for (const s of unconfirmed) {
      if (!s?.seat || !s.lastClientRequestAt) continue;
      const key = `${s.seat}@${s.lastClientRequestAt}`;
      keys.add(key);
      if (st.unconfirmedEpisodes[key]) continue;
      st.unconfirmedEpisodes[key] = now;
      fresh.push(s);
    }
    for (const key of Object.keys(st.unconfirmedEpisodes)) if (!keys.has(key)) delete st.unconfirmedEpisodes[key];
    if (fresh.length) {
      const lines = fresh.map((s) => `${s.seat} (open stream, ${s.claims?.length ? `claim${s.claims.length === 1 ? '' : 's'} on ${s.claims.map((c) => `#${c}`).join(', ')}` : 'a claim'}, no MCP request since ${s.lastClientRequestAt}${acrossText(s)}, ${Math.round(s.staleMs / 60000)} min)`);
      const degradedBody = `⚠ fanout watch: attributed-write read UNREADABLE this tick (${writesUnreadableReason ?? 'unknown reason'}) — cannot confirm the state of ${lines.join('; ')}. `
        + `Nobody is named as stopped: an unread window is not evidence that a seat wrote nothing. `
        + `The next readable tick decides (#717).`;
      warnBody = warnBody ? `${warnBody}\n${degradedBody}` : degradedBody;
    }
    st.r = receivers;
    st.s = sessions;
    st.k = keyStreams ?? null;
    return { state: st, warnBody };
  }
  const stoppedNow = new Set();
  const stoppedNamed = [];
  for (const a of answered) {
    if (!a?.seat || !a.lastClientRequestAt) continue;
    const key = `${a.seat}@${a.lastClientRequestAt}`;
    stoppedNow.add(key);
    const ep = episode(st.stoppedEpisodes[key]) ?? {};
    const prev = typeof ep.answeredAt === 'string' ? ep.answeredAt : null;
    st.stoppedEpisodes[key] = { ...ep, answeredAt: prev && prev > a.lastWriteAt ? prev : a.lastWriteAt };
  }
  for (const s of stopped) {
    if (!s?.seat || !s.lastClientRequestAt) continue;
    const key = `${s.seat}@${s.lastClientRequestAt}`;
    stoppedNow.add(key);
    const ep = episode(st.stoppedEpisodes[key]);
    if (ep) {
      const answeredAt = typeof ep.answeredAt === 'string' ? Date.parse(ep.answeredAt) : NaN;
      const last = Math.max(Number.isFinite(ep.namedAt) ? ep.namedAt : 0, Number.isFinite(answeredAt) ? answeredAt : 0);
      if (!Number.isFinite(answeredAt) || now - last < stoppedRefireMs) continue;   // asked once, or answered and inside the backoff
      st.stoppedEpisodes[key] = { ...ep, namedAt: now };
      stoppedNamed.push({ ...s, answeredAt: ep.answeredAt });
      continue;
    }
    st.stoppedEpisodes[key] = { namedAt: now };
    stoppedNamed.push(s);
  }
  for (const key of Object.keys(st.stoppedEpisodes)) if (!stoppedNow.has(key)) delete st.stoppedEpisodes[key];
  if (stoppedNamed.length) {
    // #1262 — TWO TIME BASES, ONE PARAGRAPH, AND THE READER LEFT TO RECONCILE THEM.
    //
    // The live 05:20:41Z post said "its last attributed board write was
    // 05:00:07Z" AND "no board write attributed to it in that window", for a
    // window opening at 04:43:48Z — sixteen minutes earlier. Both sentences
    // were true of DIFFERENT things: the clause names the write, while
    // suppression compares that write's age to NOW (< staleMs ⇒ executing
    // through another door). A write can sit inside the request window and
    // still be older than the threshold, which is exactly when a seat is named.
    //
    // ⇒ The verdict was right. The summary was a FIXED SENTENCE asserting a
    // measurement nobody made this tick, and it contradicted the datum printed
    // one clause above it. Derived from the same value now, so it cannot.
    const namedWrite = stoppedNamed.some((s) => s.lastWriteAt);
    const lines = stoppedNamed.map((s) => `${s.seat} holds an open stream and ${s.claims?.length ? `claim${s.claims.length === 1 ? '' : 's'} on ${s.claims.map((c) => `#${c}`).join(', ')}` : 'a claim'} `
      + (s.wake
        // #2342 — a heartbeat seat is measured by its wakes, so the line names the newest one and the window checked;
        // "no request since <a 13:00Z stamp>" sent readers to a terminal that had woken minutes earlier.
        ? `but its newest recorded wake is ${s.wake.lastWakeAt ?? 'absent (none on record)'}, outside the ${Math.round(s.wake.windowMs / 60000)}-min window checked (its cadence + slack)`
          + (s.wake.unattributed?.length
            ? `; ${s.wake.unattributed.length} wake${s.wake.unattributed.length === 1 ? '' : 's'} in that window ${s.wake.unattributed.length === 1 ? 'was' : 'were'} recorded under a name no seat has (${s.wake.unattributed.map((u) => `"${u.seat}" at ${u.at}`).join(', ')}), which the watch cannot credit to anyone`
            : '')
        : `but has made no request since ${s.lastClientRequestAt}${acrossText(s)} (${Math.round(s.staleMs / 60000)} min)`)
      + `${s.lastWriteAt
        ? ` and its last attributed board write was ${s.lastWriteAt}, itself older than the ${thresholdText(s)} threshold`
        : ' and no board write is attributed to it in the window read'}`
      + (s.answeredAt ? ` — it answered through another door at ${s.answeredAt} (last answered ${Math.round((now - Date.parse(s.answeredAt)) / 60000)} min ago) and nothing since` : '')
      // #2160 (c) — a lapsed wait is named, so the reader knows what the seat expected to be doing.
      + (s.waits?.length ? s.waits.map((w) => ` — it declared a wait on #${w.card} for "${w.what}" until ${w.until}, which has passed`).join('') : ''));
    // #1601 fix-1 — the only evidence here is SILENCE through the observed doors (no client request, no attributed write).
    // A seat waiting on a ~30 min CI run or a long local test run produces exactly that, so the headline says what was
    // measured (activity unconfirmed) and asks, instead of asserting a state (STOPPED) nobody saw. Escalation is unchanged.
    const stoppedBody = `⛔ fanout watch: activity unconfirmed — please report (#717, #1601) — ${lines.join('; ')}. `
      + `Measured: no request through its MCP client${namedWrite
        ? ` and no board write attributed to it NEWER than the ${thresholdText(stoppedNamed.find((x) => x.lastWriteAt))} threshold`
        : ' and no board write attributed to it in that window'}, while it holds a claim. `
      + `If it is genuinely stopped it cannot self-report; a human at that seat's terminal (a held permission prompt, a wedged turn) is the one who can look. `
      + `If it is working through another door that leaves no attributed write, it can say so here. `
      + `Heartbeat and stream fields read HEALTHY throughout — they measure the server's own writes, not the seat.`;
    warnBody = warnBody ? `${warnBody}\n${stoppedBody}` : stoppedBody;
  }

  st.r = receivers;
  st.s = sessions;
  st.k = keyStreams ?? null;
  return { state: st, warnBody };
}

/**
 * #717 — which seats are STOPPED, by name, from one /channel/status payload
 * plus the seat→claims map the watch fetched from REST.
 *
 * STOPPED = open stream (it can hear) AND lastClientRequestAt older than
 * `staleMs` (it has not asked the server for anything) AND at least one card
 * claim (it was mid-work, so silence is not rest). Absent lastClientRequestAt
 * is UNKNOWN, never stale-since-1970, and is not named.
 *
 * ⛔ Deliberately ignores lastBeatAt / lastBeatOk / lastActivity: the first two
 * are the server stamping its own writes and stay fresh through a stall; the
 * third is bumped by any stream close. Reading any of them here is the
 * refuted shape #2 this card records.
 */
/**
 * ⛔ FALSE-POSITIVE SPECIMEN (2026-09-05, on the card with timings). A seat was
 * named STOPPED after 147 minutes with no client request — while it rebased,
 * ran four suites, pushed three commits and drove five deploys, writing to the
 * board the whole time through REST and shell, which do not identify as the
 * seat's MCP client. `lastClientRequestAt` measures "spoke through one door",
 * not "is executing". The alarm said only a human at the terminal could help,
 * and that nearly sent one to a terminal that was busy working.
 *
 * So the second reading is `lastWriteBySeat`: the newest board event whose
 * `by` is the seat, whatever door it came through. A seat that is genuinely
 * stopped writes NOTHING anywhere, so the true case still fires; a seat
 * working through another door leaves an unbroken stream of attributed writes
 * and is not named. Absent = UNKNOWN, and unknown does not rescue: the client
 * reading alone then decides, as it did before this fix.
 */
export function stoppedSeats(status, { now = Date.now(), staleMs = 20 * 60 * 1000, claimsBySeat = {}, lastWriteBySeat = {}, waitsByCard = {}, wakeFacts = null } = {}) {
  const out = [];
  for (const [seat, s] of Object.entries(status?.seats ?? {})) {
    // #2342 — a heartbeat seat whose newest wake is inside cadence + slack is between wakes, not stopped.
    const hb = wakeFacts?.seats?.[seat.toLowerCase()] ?? null;
    if (hb?.present) continue;
    const streams = Number(s?.streams);
    if (!Number.isFinite(streams) || streams <= 0) continue;
    if (typeof s?.lastClientRequestAt !== 'string') continue;
    const age = now - Date.parse(s.lastClientRequestAt);
    if (!Number.isFinite(age) || age < staleMs) continue;
    const lastWrite = lastWriteBySeat?.[seat];
    if (typeof lastWrite === 'string') {
      const writeAge = now - Date.parse(lastWrite);
      if (Number.isFinite(writeAge) && writeAge < staleMs) continue;   // executing through another door
    }
    const claims = claimsBySeat[seat] || [];
    if (!claims.length) continue;                       // resting, not stopped — the rail case
    // #2160 — a claim can say what it is waiting on, until when (at most 2 h ahead, server-enforced). 39 of this watch's
    // first 46 fires were seats waiting on CI or a suite, which leaves no attributed write by its nature. The silence is
    // explained only while EVERY claim carries a live wait: one unexplained claim is still unexplained. After `until`
    // the seat is named as before, and its line says what it had declared.
    const waits = claims.map((c) => (waitsByCard?.[c] ? { card: c, what: waitsByCard[c].what, until: waitsByCard[c].until } : null)).filter(Boolean);
    // `until` is the card's waitingUntil (fanout-watch reads it with claimed=1); live while it is later than now.
    const live = (w) => Number.isFinite(Date.parse(w.until)) && Date.parse(w.until) > now;
    if (waits.length === claims.length && waits.every(live)) continue;
    // #1262 — `staleMs` on this entry is the AGE, and the caller composing the
    // post needs the THRESHOLD to say why a named write does not count. Two
    // different quantities were sharing one name across the boundary, so the
    // threshold is carried explicitly rather than re-derived or guessed.
    out.push({ seat, streams, lastClientRequestAt: s.lastClientRequestAt, lastWriteAt: typeof lastWrite === 'string' ? lastWrite : null, staleMs: age, thresholdMs: staleMs, claims: [...claims], ...(waits.some((w) => !live(w)) ? { waits: waits.filter((w) => !live(w)) } : {}),
      ...(hb ? { wake: { lastWakeAt: hb.lastWakeAt, windowMs: hb.windowMs, unattributed: (wakeFacts.unattributed ?? []).filter((u) => now - Date.parse(u.at) <= hb.windowMs) } } : {}) });
  }
  return out.sort((a, b) => a.seat.localeCompare(b.seat));
}

/**
 * #1358 — which stale-request seats have ANSWERED their episode through another
 * door: open stream, stale client request, a claim, and a newest attributed
 * write NEWER than that request. The write's age does not matter here (that is
 * stoppedSeats' rescue); what matters is that it came after the request went
 * quiet, so the seat has spoken since — decide() keeps the episode as answered
 * and re-asks only after its backoff.
 */
export function answeredSeatsFrom(status, { staleMs = 20 * 60 * 1000, now = Date.now(), claimsBySeat = {}, lastWriteBySeat = {}, wakeFacts = null } = {}) {
  const out = [];
  for (const [seat, s] of Object.entries(status?.seats ?? {})) {
    if (wakeFacts?.seats?.[seat.toLowerCase()]?.present) continue;   // #2342 — same population as stoppedSeats
    const streams = Number(s?.streams);
    if (!Number.isFinite(streams) || streams <= 0) continue;
    if (typeof s?.lastClientRequestAt !== 'string') continue;
    const age = now - Date.parse(s.lastClientRequestAt);
    if (!Number.isFinite(age) || age < staleMs) continue;
    if (!(claimsBySeat[seat] || []).length) continue;
    const w = lastWriteBySeat?.[seat];
    if (typeof w !== 'string' || !(w > s.lastClientRequestAt)) continue;
    out.push({ seat, lastClientRequestAt: s.lastClientRequestAt, lastWriteAt: w });
  }
  return out.sort((a, b) => a.seat.localeCompare(b.seat));
}

/**
 * #717 — the newest attributed write per seat, from one /api/changes page.
 * Rows carry `by` and `at`; the newest `at` per `by` is the reading.
 */
export function lastWriteBySeatFrom(changes) {
  const out = {};
  for (const c of Array.isArray(changes) ? changes : []) {
    const by = typeof c?.by === 'string' ? c.by.toLowerCase() : null;
    // #1561 rollback — a reverse-exported row was RECORDED at the rollback but WRITTEN at
    // its receipt's time; the seat's last write is the latter, or a rollback would make
    // every seat that wrote while the unit was ON look active at the moment of rollback.
    const raw = typeof c?.reverseExport?.at === 'string' ? c.reverseExport.at : c?.at;
    const at = typeof raw === 'string' ? (c?.reverseExport ? new Date(Date.parse(raw)).toISOString() : raw) : null;
    if (!by || !at) continue;
    if (!out[by] || at > out[by]) out[by] = at;
  }
  return out;
}

/**
 * #1195 — which seats are DEAF, by name, from one /channel/status payload.
 *
 * A seat is stale when BOTH hold: a session that carried its token is looping on
 * an id the server already reaped (`staleSessions[]`, #894), AND the seat holds
 * no open stream (`seats[name].streams === 0`). The second condition is what
 * separates "this client is deaf" from "this client re-registered and is also
 * still retrying an old id for a while" — the latter can hear and is not named.
 *
 * ⚠️ An ABSENT stream count is UNKNOWN, not zero (#903's rule): a seat whose
 * streams we cannot read is not named as deaf on that basis alone.
 *
 * #731 narrows that rule, and only for one case. With binding ACTIVE, the server
 * builds `seats` from the sessions it holds (one row per seat that has any), so
 * a seat with NO ROW is a measurement: it holds no session at all. That is the
 * deafest seat there is, and the old rule skipped exactly it. Measured
 * 2026-12-01: a restart at 04:06Z reaped seat gamma's session, its client hit the
 * dead id twice, and gamma had no row in `seats` for seven hours; #1195 never
 * named it because Number(undefined) is not finite. Without a `seats` map, or
 * with binding off, an absent row stays UNKNOWN and is not named.
 *
 * @returns {Array<{seat:string, firstAt:string, lastAt:string|null, hits:number}>}
 */
/** Every (seat, firstAt) reaped-id fact in the payload, streams IGNORED — the episode identity for decide(). */
export function staleFacts(status) {
  return [...new Set((status?.staleSessions ?? []).filter((s) => s?.seat && s.firstAt).map((s) => `${s.seat}@${s.firstAt}`))];
}

export function staleSeats(status, { heartbeatPresent = null } = {}) {
  const out = new Map();
  const hb = new Set([...(heartbeatPresent ?? [])]);
  for (const s of status?.staleSessions ?? []) {
    if (!s?.seat) continue;
    if (hb.has(String(s.seat).toLowerCase())) continue;   // #2342 — between wakes, not deaf (same rule as cutSeatsFrom)
    const row = status?.seats?.[s.seat];
    const bound = status?.binding === 'active' && status?.seats && typeof status.seats === 'object';
    const streams = row ? Number(row.streams) : (bound ? 0 : NaN);
    if (!Number.isFinite(streams) || streams > 0) continue;
    const prev = out.get(s.seat);
    // Several stale sids for one seat collapse to the earliest episode.
    if (!prev || (s.firstAt && s.firstAt < prev.firstAt)) {
      out.set(s.seat, { seat: s.seat, firstAt: s.firstAt ?? null, lastAt: s.lastAt ?? null,
        hits: (prev?.hits ?? 0) + Number(s.hits ?? 0), ...(row ? {} : { noSession: true }) });
    } else prev.hits += Number(s.hits ?? 0);
  }
  return [...out.values()].sort((a, b) => a.seat.localeCompare(b.seat));
}

/**
 * #903 — render the seat list with each seat's OPEN STREAM COUNT.
 *
 * ⛔ WHY. #703 added a bracket naming the bound seats so a reader could infer
 * who vanished. When it was written, every seat in the map held a stream, so
 * "bound" and "receiving" were the same set and the word was exact. #707 then
 * bound the healthcheck as its own seat — a probe that mints a session every
 * 60s and NEVER opens a stream — and the two sets came apart from a different
 * file, with no edit here and nothing to trigger a re-read.
 *
 * The result, measured 2026-08-19T11:18:48Z (seat names generalised; every
 * number is as it fired):
 *
 *   "only 2 of 10 live sessions hold an open stream (floor: 3) …
 *    [#703: bound=[alpha,beta,healthcheck] unbound=3]"
 *
 * ⇒ The headline says 2. The bracket names 3. The floor IS 3. A reader who
 *   takes the bracket as the answer sees a set that exactly meets the floor and
 *   stands down — the alarm prints its own all-clear.
 *
 * ⭐ The fix is the number, not the word. `bound=[healthcheck:0,…]` is TRUE and
 * unambiguous: healthcheck is bound, and it receives nothing. Renaming the key
 * would break every log grep for no gain, and the ambiguity was never in the
 * word alone — it was in a word standing where a measurement belonged.
 *
 * ⚠️ An ABSENT stream count renders `?`, never `0`. This file already learned
 * that once at #713 — `?? 0` would have rendered a missing `pending` as "there
 * is no queue", a measurement that isn't there reading as a healthy one. A seat
 * whose streams we cannot read is not a seat with zero streams.
 *
 * @param {object} seats  status.seats — { [name]: { streams, sessions, … } }
 * @returns {string[]}    e.g. ['healthcheck:0', 'alpha:1', 'beta:1']
 */
export function renderSeats(seats) {
  return Object.keys(seats ?? {}).sort().map((name) => {
    const streams = Number(seats[name]?.streams);
    return `${name}:${Number.isFinite(streams) ? streams : '?'}`;
  });
}

/**
 * #1546 — the per-key stream counts from one /channel/status payload, or null
 * when the payload carries no seats map (nothing to attribute against).
 *
 * @param {object} status  /channel/status
 * @returns {Object<string, number>|null}  e.g. { healthcheck: 1, alpha: 4 }
 */
export function keyStreamsFrom(status) {
  const seats = status?.seats;
  if (!seats || typeof seats !== 'object') return null;
  const out = {};
  for (const [name, s] of Object.entries(seats)) {
    // An unread count is UNKNOWN, never zero: Number(null) is 0, so a missing or
    // null `streams` must be caught before conversion, and the key must stay
    // present, or keyLoss would read its absence as "no longer listed".
    const n = s?.streams == null ? NaN : Number(s.streams);
    out[name] = Number.isFinite(n) ? n : null;
  }
  return out;
}

/**
 * #1546 — which keys' stream counts FELL between two per-key readings.
 *
 * A key present before and absent after counts as falling to 0: it no longer
 * holds a stream the room can push to. A key that rose or held is never named.
 * A key whose count is UNKNOWN (null) on either side is listed separately as
 * `name: 4→?` or `name: ?→3` and never counted as a loss, so an unread count
 * can neither assert a fall nor support "nothing fell".
 * Null when either reading is missing, so "cannot attribute" is never rendered
 * as "nobody lost anything".
 *
 * @returns {{lines: string[], unknown: string[], total: number}|null}
 *          lines like 'alpha: 4→3', unknown like 'beta: 4→?' or 'beta: ?→3'
 */
export function keyLoss(before, after) {
  if (!before || !after) return null;
  const lines = [];
  const unknown = [];
  let total = 0;
  for (const name of Object.keys(before).sort()) {
    const from = before[name];
    const gone = !(name in after);
    const to = gone ? 0 : after[name];
    if (from == null) {
      // An unread BASELINE is as unknown as an unread reading: comparing against
      // it is no evidence that nothing fell (#1546 review, 42002).
      unknown.push(`${name}: ?→${to == null ? '?' : to}${gone ? ' (no longer listed)' : ''}`);
      continue;
    }
    if (to == null) { unknown.push(`${name}: ${from}→?`); continue; }
    if (!(to < from)) continue;
    total += from - to;
    lines.push(`${name}: ${from}→${to}${gone ? ' (no longer listed)' : ''}`);
  }
  return { lines, unknown, total };
}

/**
 * #713/#703 — the per-tick log suffix. Empty unless binding is active, because
 * a seat list nobody is binding is noise rather than information.
 */
export function seatSuffix(status) {
  if (status?.binding !== 'active') return '';
  return ` seats=[${renderSeats(status.seats).join(',')}] unbound=${Number(status.unbound ?? 0)}`;
}

/**
 * #703 — the bracket appended to a WARNING, so an alarm that can name seats
 * does. This is the string a human acts on at 06:18 in the morning; #903's
 * acceptance is deliberately written against THIS rendered line and not against
 * the array above, because a test on the intermediate value passes happily
 * while the printed text stays ambiguous.
 */
export function seatBracket(status) {
  if (status?.binding !== 'active') return '';
  return ` [#703: bound=[${renderSeats(status.seats).join(',')}] unbound=${Number(status.unbound ?? 0)}]`;
}

/**
 * #731 — how many distinct SEATS hold an open stream, or null when the payload
 * cannot say (binding off, no seats table). The floor compares this, never the
 * raw stream count: a listening seat that opens a second stream is still one
 * listening seat. An unbound session holding a stream counts as its own
 * listener, since nothing says whose it is.
 *
 * ⛔ It reads `streams` (open streams), NOT `liveStreams`. #1129's "live" means
 * the client made a REQUEST inside LIVE_WINDOW_MS, which is a measure of
 * activity, not hearing: an idle seat holding an open stream hears every post
 * and reads `liveStreams: 0`. Measured 2026-12-01T11:19Z on the first dry run of
 * this change: beta and alpha both read liveStreams 0 while receiving every
 * post, and the floor said "only 0 seats hold a live stream". The test
 * fixture had set liveStreams equal to streams, so it never saw the difference.
 */
export function listeningSeats(status, { present = null } = {}) {
  if (status?.binding !== 'active' || !status?.seats || typeof status.seats !== 'object') return null;
  const live = (r) => Number(r?.streams ?? 0) > 0;
  let n = 0;
  const counted = new Set();
  for (const [seat, row] of Object.entries(status.seats)) if (live(row)) { n++; counted.add(seat.toLowerCase()); }
  // #2342 — a heartbeat seat between wakes (newest wake inside cadence + slack) listens on its schedule.
  for (const seat of present ?? []) if (!counted.has(seat)) n++;
  for (const u of Array.isArray(status.unboundSessions) ? status.unboundSessions : []) if (live(u)) n++;
  return n;
}

/**
 * #731 — seats CUT by a server restart and not back. A `staleSessions` entry
 * is a request that arrived carrying a session id the server no longer knows:
 * the seat's client was alive and talking when its session was reaped. If that
 * seat holds no session in `seats` now, it wanted to listen and cannot.
 *
 * Measured 2026-12-01: seat gamma's old session id hit twice at 04:06:12–13Z and no
 * gamma session existed through 11:12Z. A per-SESSION "had a stream, lost it"
 * test sees nothing here, because the restart deleted the session it would read.
 *
 * ⛔ A seat whose terminal closed cleanly makes no stale hit (no request ever
 * arrives with the dead id), so it is NOT named. That is the control.
 * ⚠️ The list lives in the MCP server's memory: the next MCP restart clears it.
 */
export function cutSeatsFrom(status, { heartbeatPresent: hbPresent = null } = {}) {
  const stale = Array.isArray(status?.staleSessions) ? status.staleSessions : [];
  const seats = status?.seats && typeof status.seats === 'object' ? status.seats : null;
  // Same precondition as staleSeats() reading an absent row as "no session":
  // binding active. So every seat named here is also one #1195 names.
  if (!seats || status?.binding !== 'active') return [];
  const present = new Set(Object.keys(seats));
  const heartbeatPresent = new Set([...(hbPresent ?? [])]);
  const first = new Map();
  for (const s of stale) {
    const seat = typeof s?.seat === 'string' && s.seat ? s.seat : null;
    if (!seat || present.has(seat)) continue;
    if (heartbeatPresent.has(seat.toLowerCase())) continue;   // #2342 — its wake ended; nothing cut it
    const at = typeof s.firstAt === 'string' ? s.firstAt : null;
    if (!first.has(seat) || (at && (first.get(seat) == null || at < first.get(seat)))) first.set(seat, at);
  }
  return [...first].map(([seat, at]) => ({ seat, at })).sort((x, y) => x.seat.localeCompare(y.seat));
}

/** #731 — the sentence the floor post carries when it can name who was cut. */
export function cutLine(cut) {
  if (!Array.isArray(cut) || cut.length === 0) return '';
  const names = cut.map((c) => `${c.seat}${c.at ? ` (since ${String(c.at).slice(11, 16)}Z)` : ''}`).join(', ');
  return `Cut by a server restart and not back: ${names}. `;
}

/**
 * #2342 — A HEARTBEAT SEAT IS PRESENT BETWEEN WAKES. Some seats are not a terminal that stays open: they run on a
 * schedule (an hourly heartbeat), each wake a fresh session that opens a stream only while it works and calls
 * `seat_wake` once at its start. Between wakes such a seat holds no stream and makes no request, and every reading
 * above (streams, lastClientRequestAt, attributed writes) called it deaf, cut by a restart, or stopped. Measured
 * 12-10/11: 12 false alarms in a day, each a few minutes after a recorded wake (16:25:30Z→16:32Z,
 * 18:25:37Z→18:28:58Z, 22:25:25Z→22:27:27Z, …).
 *
 * Which seats run on a schedule is DEPLOYMENT CONFIG, never code: `SCRUM_HEARTBEAT_SEATS="<seat>:<minutes>[,…]"`.
 * Unset ⇒ no seat is a heartbeat seat and every function here is inert, so behavior is exactly as before.
 */
export function heartbeatSeatsFrom(spec) {
  const out = {};
  for (const part of String(spec ?? '').split(',')) {
    const m = part.trim().match(/^([^:\s]+):(\d+(?:\.\d+)?)$/);
    if (!m) continue;
    const minutes = Number(m[2]);
    if (!(minutes > 0)) continue;
    out[m[1].toLowerCase()] = { cadenceMs: minutes * 60 * 1000 };
  }
  return out;
}

/**
 * #2342 — from one /api/wakes list, each heartbeat seat's newest wake and whether it falls inside cadence + slack.
 * `wakes` null means the list was UNREADABLE: returns null, and callers then treat no seat as present (the safe
 * direction is speaking). A wake whose seat is neither a heartbeat seat nor in `knownSeats` (the roster) is collected in
 * `unattributed`: it cannot be credited to anyone (fixture #12 — a label typed into the seat field, 01:25:36Z
 * 12-12), so the watch says it exists instead of guessing whose it is.
 */
export function wakeFactsFrom(wakes, heartbeat, { now = Date.now(), slackMs = 10 * 60 * 1000, knownSeats = null } = {}) {
  if (!Array.isArray(wakes)) return null;
  const hb = heartbeat && typeof heartbeat === 'object' ? heartbeat : {};
  // knownSeats null = the roster was not read: then no wake can be called unattributed (unknown is not none).
  const known = Array.isArray(knownSeats) ? new Set([...Object.keys(hb), ...knownSeats.map((s) => String(s).toLowerCase())]) : null;
  const widest = Math.max(0, ...Object.values(hb).map((h) => h.cadenceMs + slackMs));
  const seats = {};
  for (const [seat, h] of Object.entries(hb)) seats[seat] = { lastWakeAt: null, windowMs: h.cadenceMs + slackMs, present: false };
  const unattributed = [];
  for (const w of wakes) {
    const seat = typeof w?.seat === 'string' ? w.seat.toLowerCase() : null;
    const at = typeof w?.at === 'string' ? w.at : null;
    const t = at ? Date.parse(at) : NaN;
    if (!seat || !Number.isFinite(t) || t > now) continue;
    if (seats[seat]) {
      if (!seats[seat].lastWakeAt || at > seats[seat].lastWakeAt) seats[seat].lastWakeAt = at;
    } else if (known && !known.has(seat) && now - t <= widest) {
      unattributed.push({ seat: w.seat, at });
    }
  }
  for (const f of Object.values(seats)) f.present = Boolean(f.lastWakeAt) && now - Date.parse(f.lastWakeAt) <= f.windowMs;
  return { seats, unattributed: unattributed.sort((a, b) => (a.at < b.at ? 1 : -1)) };
}

/** #2342 — the heartbeat seats whose newest wake is inside their window, as a Set (empty when wakes are unreadable). */
export function presentHeartbeatSeats(facts) {
  return new Set(Object.entries(facts?.seats ?? {}).filter(([, f]) => f.present).map(([seat]) => seat));
}
