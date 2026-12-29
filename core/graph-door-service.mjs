/**
 * #2586 — the door, served. It keeps four things a question needs:
 *   - the claims, read from the graph once and kept until the claims version moves (or 15 minutes pass)
 *   - the recall index's vectors for the claims recall embeds (extraction claims)
 *   - a second index of its own for what recall never embeds: consolidated claims (most definitions), each idea's text,
 *     and each source's title. It is filled a batch at a time after an answer, never on a question's time.
 *   - the question's vector, embedded within the deadline. Without it the door answers from words and says so.
 * The built door is rebuilt when the claims move, or at most once a minute when the second index has grown.
 */
import crypto from 'node:crypto';
import { job } from './freeze-watch.mjs';   // #2780
import { createRecallEngine } from './knowledge-recall.mjs';
import { buildDoor, askDoor, ideaTexts, doorClaimsOfRows, doorTitlesOfRows, doorQuestionLoadsOfRows, MAX_QUESTION_CHARS, QUESTION_DIMS } from './graph-door.mjs';

const LATE = Symbol('late');
const within = (p, ms) => Promise.race([p, new Promise((r) => { const t = setTimeout(() => r(LATE), Math.max(0, ms)); t.unref?.(); })]);
const sha = (t) => crypto.createHash('sha256').update(String(t), 'utf8').digest('hex').slice(0, 32);
const ideaKey = (text) => `urn:door:idea:${sha(text)}`;
const titleKey = (title) => `urn:door:title:${sha(title)}`;
const lit = (v) => ({ type: 'literal', value: String(v) });
const iri = (v) => ({ type: 'uri', value: v });

/** The fill's pace, exported so a loader can say how long indexing what it wrote will take (scripts/question-load.mjs). */
export const DOOR_FILL_BATCH = 8;
export const DOOR_FILL_PAUSE_MS = 2000;
const AHEAD_REST_MS = 50;   // #2789 — between the pieces of the start-up build
export const DOOR_FILL_MAX_BATCHES = 1000;   // per fill; the next answer starts another

/**
 * @param readClaims    async () => rows of doorClaimsQuery
 * @param readTitles    async (sourceIris) => rows of doorTitlesQuery
 * @param claimsVersion async () => a string that moves when the claims do (optional: without it the 15-minute age decides)
 * @param refreshAfterMs, refreshRetryMs   for refresh(), the re-reading nobody asked for (#2591): how old the copy must be, and the wait after a try
 * @param main          the recall engine (vectorOf)
 * @param embed         (texts, { timeoutMs }) => vectors — the same embedder and model recall uses
 * @param questionVector optional (text, { timeoutMs }) => vector — the question's own vector from a shared store
 *                      (#2593); without it `embed([question])` is called as before
 * @param meaningWaitMs optional () => null | number | { ms, why } — read on each question; how long the question's
 *                      own vector may wait, and why (e.g. a card-index chunk is holding the embedder, #2572). The
 *                      claims read keeps its own deadlineMs; only the vector wait changes.
 */
export function createDoorService({ readClaims, readTitles, readQuestionLoads = null, claimsVersion = null, main = null, embed, model, indexFile, questionVector = null,
  questionIndexFile = indexFile ? `${indexFile}.questions` : null,
  deadlineMs = 5000, meaningWaitMs = null, maxClaimsAgeMs = 15 * 60_000, staleRefuseMs = 60 * 60_000, refreshAfterMs = 50 * 60_000, refreshRetryMs = 3 * 60_000, rebuildEveryMs = 60_000, extrasDeadlineMs = 60_000, maxEmbed = DOOR_FILL_BATCH, fillPauseMs = DOOR_FILL_PAUSE_MS,
  maxEmbedChars = 60000, now = () => Date.now(), log = (m) => console.error(m) }) {
  let extrasRows = [];
  const extras = createRecallEngine({
    readConfig: () => ({ ok: true, minScore: 1, maxItems: 1, quietPosts: 0, minChars: 0, deadlineMs }),
    queryClaims: async () => extrasRows, embed, model, indexFile, maxEmbed, maxEmbedChars, log,
  });
  // #2600 — a third index, for the everyday questions: each question's vector cut to its first QUESTION_DIMS numbers before
  // it is kept (about 4 KB, not 16). The cut is part of the model name the index records, so an index of another size or
  // model is discarded and embedded again, never compared. Filled after the second index, a batch at a time, the same way.
  let askRows = [];
  const cut = async (texts, o) => (await embed(texts, o)).map((v) => Array.from(v).slice(0, QUESTION_DIMS));
  const asks = createRecallEngine({
    readConfig: () => ({ ok: true, minScore: 1, maxItems: 1, quietPosts: 0, minChars: 0, deadlineMs }),
    queryClaims: async () => askRows, embed: cut, model: `${model}#first-${QUESTION_DIMS}`, indexFile: questionIndexFile, maxEmbed, maxEmbedChars, log,
  });
  let asksEmbedded = 0;
  let kept = null;        // { version, claims, titles, at }
  let reading = null;
  let generation = 0;
  let refreshing = false;
  let triedAt = -Infinity;   // when refresh() last started a try
  let door = null;        // { built, key, at }
  let extrasEmbedded = 0;
  let filling = null;

  const read = (version) => {
    if (!reading) {
      reading = (async () => {
        const claims = doorClaimsOfRows(await readClaims());
        const sources = [...new Set(claims.map((c) => c.src).filter(Boolean))];
        let titles = new Map();
        try { titles = doorTitlesOfRows(await readTitles(sources)); } catch (e) { log(`[#2586] source titles not read (names shown instead): ${e?.message ?? e}`); }
        // #2600 — the finished question loads; unreadable means none, so the question list stays off (never on by default)
        let questionLoads = [];
        if (readQuestionLoads && claims.some((c) => c.run)) {
          try { questionLoads = doorQuestionLoadsOfRows(await readQuestionLoads()); } catch (e) { log(`[#2600] question loads not read (the question list stays off): ${e?.message ?? e}`); }
        }
        const t = now(); kept = { version, claims, titles, questionLoads, at: t, gen: ++generation };   // gen, never the clock: two reads can share a millisecond
        return kept;
      })().finally(() => { reading = null; });
      reading.catch(() => {});
    }
    return reading;
  };
  /**
   * The claims to answer from, and whether they are known to be behind (#2586 review). A copy whose version still
   * matches is answered from unflagged — a count match, not proof of currency: an equal-count edit waits for the
   * maxClaimsAgeMs re-read, a limit every answer states in `means`. An answer from any other copy says so (`stale`), and a copy nobody could confirm for
   * staleRefuseMs is not used at all: a withdrawn claim must not keep being shown as live. The hour counts from the READ
   * (kept.at) on every path — a count match cannot vouch for content — and a fresh read IS current as of that read,
   * whatever the version check said; every answer from it still names its time (searched.claimsAsOf).
   */
  async function claims(left) {
    const asOf = () => new Date(kept.at).toISOString();
    const unconfirmed = () => `claims as of ${asOf()}; the claims version could not be confirmed, so a claim withdrawn since may still show`;
    if (!claimsVersion) {
      if (kept && now() - kept.at < maxClaimsAgeMs) return { k: kept };
      const got = await within(read(null), left());
      if (got !== LATE) return { k: got };
      return kept ? { k: kept, stale: `claims as of ${asOf()}: a newer reading is being loaded` } : { k: LATE };
    }
    let version;
    try { const v = await within(claimsVersion(), kept ? Math.floor(left() / 5) : left()); version = v === LATE ? undefined : v; }
    catch (e) { version = undefined; log(`[#2586] claims version not read: ${e?.message ?? e}`); }
    if (!kept) {
      const got = await within(read(version ?? null), left());
      return { k: got };
    }
    // #2591 — past staleRefuseMs the copy is not used, whatever the version said: the question waits, in its own time, for
    // a new reading and is answered from it. Only when that is late or fails is it refused, and the refusal says which.
    if (now() - kept.at >= staleRefuseMs) {
      const old = `the saved copy of the claims was over ${Math.round(staleRefuseMs / 60_000)} minutes old, and a new one`;
      let got;
      try { got = await within(read(version ?? kept.version), left()); }
      catch { return { k: null, refuse: `${old} could not be read. Ask again in a few minutes.` }; }
      if (got === LATE) return { k: null, refuse: `${old} is still loading. Ask again in a few seconds.` };
      if (version === undefined) return { k: got, stale: unconfirmed() };
      return got.version === version ? { k: got } : { k: got, stale: `claims as of ${asOf()}: the claims have changed since` };
    }
    if (version === undefined) {
      if (now() - kept.at >= maxClaimsAgeMs) read(kept.version);
      return { k: kept, stale: unconfirmed() };
    }
    if (version === kept.version) {
      if (now() - kept.at < maxClaimsAgeMs) return { k: kept };
      // past maxClaimsAgeMs but under staleRefuseMs: start the re-read off this question's time and flag the copy
      read(version);
      return { k: kept, stale: `claims as of ${asOf()}: the ${Math.round(maxClaimsAgeMs / 60_000)}-minute re-read is overdue, so an edit since may not show` };
    }
    // moved: give the re-read half of what is left; otherwise answer from the old copy and say so
    const got = await within(read(version), Math.floor(left() / 2)).catch(() => LATE);
    if (got !== LATE && got?.version === version) return { k: got };
    return { k: kept, stale: `claims as of ${asOf()}: the claims have changed since and the new reading is still loading` };
  }

  function current() {
    const key = `${kept.gen}|${extrasEmbedded}|${asksEmbedded}`;
    if (door && (door.key === key || (door.gen === kept.gen && now() - door.at < rebuildEveryMs))) return door.built;
    const vectorOf = (a) => main?.vectorOf(a) ?? extras.vectorOf(a);
    const built = job('graph-search-build', () => buildDoor({ claims: kept.claims, vectorOf, titles: kept.titles,
      ideaVectorOf: (t) => extras.vectorOf(ideaKey(t)), titleVectorOf: (t) => extras.vectorOf(titleKey(t)),
      questionVectorOf: (a) => asks.vectorOf(a), questionLoads: kept.questionLoads }));
    door = { built, key, at: now(), gen: kept.gen };
    // what the second index must hold: claims recall does not embed, idea texts, titles
    const rows = [];
    for (const f of built.facts) if (!main?.vectorOf(f.a)) rows.push({ a: iri(f.a), gist: lit(f.gist || f.x) });
    for (const t of ideaTexts(built)) rows.push({ a: iri(ideaKey(t.text)), gist: lit(t.text) });
    for (const t of new Set(kept.titles.values())) rows.push({ a: iri(titleKey(t)), gist: lit(t) });
    extrasRows = rows;
    // only the questions the door holds (a live, shown parent): a withdrawn load's questions are never embedded
    askRows = [...built.questions.values()].flat().map((x) => ({ a: iri(x.claim), gist: lit(x.q) }));
    return built;
  }

  /** Fill the second index a batch at a time, until a batch adds nothing; one fill at a time; never on a question's time. */
  function fill() {
    if (filling) return filling;
    filling = (async () => {
      for (const [engine, get, set] of [[extras, () => extrasEmbedded, (n) => { extrasEmbedded = n; }], [asks, () => asksEmbedded, (n) => { asksEmbedded = n; }]]) {
        for (let i = 0; i < DOOR_FILL_MAX_BATCHES; i++) {
          const p = await engine.prepare({ deadlineMs: extrasDeadlineMs });
          if (!p.ok || p.embedded <= get()) { if (p.ok) set(p.embedded); break; }
          set(p.embedded);
          if (p.embedded >= p.claims) break;
          // #2586 audit: a batch of 50 held the embedder 9.3 s, past a question's 5 s; small batches with a rest between let a
          // question's own embedding in within about one batch (8 ≈ 2 s on the live embedder)
          await new Promise((r) => setTimeout(r, fillPauseMs));
        }
      }
    })().catch((e) => log(`[#2586] door index fill stopped: ${e?.message ?? e}`)).finally(() => { filling = null; });
    return filling;
  }

  /** One question → the door's answer. Never throws. */
  async function ask(q, { short = false } = {}) {
    const t0 = now();
    // #2572 — a card-index chunk can hold the embedder for several seconds. The vector may wait longer when
    // meaningWaitMs() says so; the claims read keeps deadlineMs.
    const readWait = () => {
      const v = typeof meaningWaitMs === 'function' ? meaningWaitMs() : null;
      if (v == null) return null;
      return typeof v === 'number' ? { ms: v, why: null } : { ms: v.ms ?? deadlineMs, why: v.why ?? null };
    };
    let wait = null;
    let vectorWaitMs = Math.max(1, Math.floor(deadlineMs));
    const left = () => deadlineMs - (now() - t0);
    let got;
    try { got = await claims(left); } catch (e) { return { available: false, reason: `the graph could not be searched: the claims could not be read (${e?.message ?? e})` }; }
    if (got.refuse) return { available: false, reason: `the graph could not be searched: ${got.refuse}` };
    if (got.k === LATE || !got.k) return { available: false, reason: `the graph could not be searched: the claims were not read within ${deadlineMs} ms; ask again shortly` };
    const built = current();
    let qv = null; let meaningUnavailable = null;
    try {
      const text = String(q).slice(0, MAX_QUESTION_CHARS);
      // #2572 — read the wait at the vector request, after the claims read: a chunk may have started (or ended) since
      // the question arrived. Never less than deadlineMs; absent or null keeps the default.
      const askedWait = readWait();
      if (askedWait) {
        wait = askedWait;
        vectorWaitMs = Math.max(deadlineMs, Math.floor(askedWait.ms ?? deadlineMs));
      }
      const v0 = now();
      const vLeft = () => (wait ? vectorWaitMs : deadlineMs) - (now() - (wait ? v0 : t0));
      const pending = questionVector
        ? questionVector(text, { timeoutMs: Math.max(1, vLeft()) + 250 })
        : embed([text], { timeoutMs: Math.max(1, vLeft()) + 250 }).then((r) => r[0]);
      const got = await within(pending, vLeft());
      if (got === LATE) meaningUnavailable = `the embedder did not answer within ${vectorWaitMs} ms${wait?.why ? ` while ${wait.why}` : ''}`;
      else qv = Float32Array.from(got);
    } catch (e) { meaningUnavailable = `the embedder is unavailable: ${e?.message ?? e}`; }
    fill();
    const out = job('graph-search', () => askDoor(built, { q, qv, meaningUnavailable, short }));
    out.searched.claimsAsOf = new Date(kept.at).toISOString();
    if (wait) {
      out.searched.meaningWaitMs = vectorWaitMs;
      if (wait.why) out.searched.meaningWaitWhy = wait.why;
    }
    // #2586 review: the version is a pair of COUNTS, not a content hash, so a match is not proof the copy is current
    out.means += ` The claims were read at searched.claimsAsOf. When a new reading or a withdrawal is noticed, the answer comes `
      + `from the new claims or carries stale; a copy older than ${Math.round(maxClaimsAgeMs / 60_000)} minutes is re-read, and carries `
      + `stale until that lands; one older than ${Math.round(staleRefuseMs / 60_000)} minutes is not used. An edit that leaves the number `
      + `of claims the same is noticed only by that re-read.`;
    const { read_first: rf, ...rest } = out;   // read_first stays the FIRST key the reader meets
    return { ...(rf ? { read_first: rf } : {}), available: true, ...(got.stale ? { stale: got.stale } : {}), ...rest };
  }

  /**
   * #2789 — build the search index before anyone asks. Left to the first question, it froze the board for 3.4 s at whatever
   * moment that question came: most of it reading the saved vectors, the rest building. Here it is done in pieces, one index
   * file at a time and then the build, with a rest between them in which other requests are served. A question that arrives in
   * a rest builds it itself, and nothing is built twice. Never throws: after a failure the first question builds, as before.
   */
  async function buildAhead() {
    const rest = () => new Promise((r) => setTimeout(r, AHEAD_REST_MS));
    try {
      const took = []; const timed = (f) => { const t = performance.now(); f(); took.push(Math.round(performance.now() - t)); };
      for (const engine of [main, extras, asks]) { timed(() => engine?.load?.()); await rest(); }
      const byQuestion = !!door;   // looked at in the same turn as the build below, so no question can come between the two
      timed(() => current());
      // each piece is under the freeze log's 3 s, so that log never names it: this line is how a start is checked, so it says who built
      const files = `after reading its files in ${took.slice(0, -1).join(', ')} ms`;
      log(byQuestion ? `[#2789] the search index was already built by a question when the start reached it, ${files}`
        : `[#2789] the search index was built by the start: ${took.at(-1)} ms, ${files}`);
    } catch (e) { log(`[#2789] the search index was not built at start (the first question will build it): ${e?.message ?? e}`); }
  }

  /**
   * #2591 — start the first claims reading now, so the first question after a start is not the one that pays for it. A question
   * that arrives meanwhile shares that reading. Nothing to do when there is a copy, or a reading already. Never throws: after
   * a failure the first question reads, as it did before this existed.
   */
  async function warm() {
    if (kept || reading) return;
    try {
      const version = claimsVersion ? await claimsVersion() : null;
      if (!kept) await read(version ?? null);
      await buildAhead();
    } catch (e) { log(`[#2591] the claims were not read at start (the first question will read them): ${e?.message ?? e}`); }
  }

  /**
   * #2591 — called on a timer: read the claims again once the copy is refreshAfterMs old, before staleRefuseMs makes it useless,
   * so the first question after a quiet hour does not pay for a reading (or get refused because it was slow). It also covers a
   * start-up reading that failed. Any question past maxClaimsAgeMs starts a reading of its own, so this only matters when nobody
   * asks. One try at a time, sharing a reading already under way; after a try that failed, the next is refreshRetryMs later.
   * Never throws.
   */
  async function refresh() {
    const due = () => !reading && (!kept || now() - kept.at >= refreshAfterMs);
    if (refreshing || !due() || now() - triedAt < refreshRetryMs) return;
    refreshing = true; triedAt = now();
    try {
      const version = claimsVersion ? await claimsVersion() : null;
      if (due()) await read(version ?? null);
      if (!door) await buildAhead();   // #2789 — a start whose claims reading failed: this reading makes up for it, so it builds too
    } catch (e) { log(`[#2591] the claims were not re-read in the background (tried again in ${Math.round(refreshRetryMs / 60_000)} minutes): ${e?.message ?? e}`); }
    finally { refreshing = false; }
  }

  return { ask, warm, refresh, idle: async () => { while (filling || reading) await (filling ?? reading).catch(() => {}); } };
}
