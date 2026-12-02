#!/usr/bin/env node
/**
 * #1324 — after an MCP restart, NAME the seats that did not come back.
 *
 * deploy.sh verified the SERVER (mcp 200 · rest 200 · serving <sha>) and
 * called the deploy done. That proves the process returned; it proves nothing
 * about who RECONNECTED to it. A Claude Code seat bound to :3001 does not
 * reconnect on its own (#697) — a human runs /mcp reconnect — so every MCP
 * restart is a chance for a seat to go deaf while sending fine. Measured:
 * 57 min (09-09), 12 h (09-10), 51 h (09-10→09-13) — two seats, three deploys.
 *
 * The data was in a payload the deployer had already fetched. /channel/status
 * on :3001 carries, per seat, `streams` (RECEIVING) and `lastClientRequestAt`
 * (the newest request the seat's client made). Snapshot it BEFORE the restart
 * and again AFTER a settle window, and two shapes fall out:
 *
 *   dropped  the seat had a stream before and has none after (or is absent —
 *            sessionMeta is in-memory, a restart empties it, absence is the
 *            common case for a seat nothing rebound)
 *   held     the seat has a stream after, and its client has made no request
 *            since the restart. ⭐ THIS is the quiet shape: streams=1 read
 *            healthy for twelve hours with a dead client behind it. Read
 *            from source (mcp-server.mjs, the #717 stamp): every request
 *            that carries a session id moves lastClientRequestAt, and a
 *            restart empties sessionMeta, so a seat with a stream after a
 *            REAL restart has necessarily spoken after it. `held` after a
 *            deploy therefore means the restart did not actually empty the
 *            table (kickstart did not kill, or the clock is wrong) — a
 *            finding, not a false positive. The 12-hour shape between
 *            restarts belongs to the fanout watch (#717), not to a 30 s
 *            settle window.
 *
 * Only seats that were RECEIVING before the restart (streams > 0) are judged:
 * the healthcheck sits at streams=0 permanently and is fine, and a seat that
 * was already deaf is not this restart's doing (it is still deaf; a different
 * instrument — the fanout watch, #717 — owns that).
 *
 * ⛔ It REPORTS, it does not block: no seat can repair another's stream (#664),
 * so a deploy that refused to finish would strand the room. And a snapshot
 * that cannot be read is UNMEASURED, not clean — an all-clear from a missing
 * input is the exact false pass this room keeps paying for.
 *
 * CLI:   node scripts/deploy-seat-check.mjs <before.json> <after.json> <restart-iso> [settle-seconds]
 * Print: the report lines (empty when every receiving seat came back)
 * Exit:  0 report produced (even if seats are named) · 2 unmeasured
 */
import fs from 'node:fs';

const asSnapshot = (x, label) => {
  const obj = typeof x === 'string' ? (() => { try { return JSON.parse(x); } catch { return null; } })() : x;
  if (!obj || typeof obj !== 'object' || !obj.seats || typeof obj.seats !== 'object') {
    throw new Error(`unmeasured: ${label} snapshot is not a /channel/status payload with a seats table`);
  }
  return obj;
};

/**
 * @returns {{seat:string, shape:'dropped'|'held', lastClientRequestAt:string|null}[]}
 * sorted by seat name so the output is stable across runs.
 */
export function seatsNotBack(before, after, restartAtIso) {
  const b = asSnapshot(before, 'before');
  const a = asSnapshot(after, 'after');
  const restartAt = Date.parse(restartAtIso);
  if (!Number.isFinite(restartAt)) throw new Error('unmeasured: restart time is not a date');
  const out = [];
  for (const [seat, was] of Object.entries(b.seats)) {
    if ((was?.streams ?? 0) <= 0) continue;              // was not receiving — not this restart's loss
    const now = a.seats[seat];
    if (!now || (now.streams ?? 0) <= 0) {
      out.push({ seat, shape: 'dropped', lastClientRequestAt: now?.lastClientRequestAt ?? was.lastClientRequestAt ?? null });
      continue;
    }
    const last = now.lastClientRequestAt ? Date.parse(now.lastClientRequestAt) : NaN;
    // Absent stays unknown, and unknown is not "spoke since the restart".
    if (!Number.isFinite(last) || last < restartAt) {
      out.push({ seat, shape: 'held', lastClientRequestAt: now.lastClientRequestAt ?? null });
    }
  }
  return out.sort((x, y) => x.seat.localeCompare(y.seat));
}

/**
 * #1353 — how many NAMELESS clients hold a stream in the after-snapshot.
 * Binding happens on the session-register request, after the stream opens
 * (#703), so during the settle window a seat can be back on the wire and
 * absent from the seats table. On the first live run two such sessions sat
 * beside two "dropped" names. Counted, never used to suppress a name: a seat
 * genuinely gone and an unbound stream belonging to someone else must both
 * stay visible. Tool-only unbound sessions (streams=0) are #707's problem.
 */
export function unboundWithStream(after) {
  const a = asSnapshot(after, 'after');
  const list = Array.isArray(a.unboundSessions) ? a.unboundSessions : [];
  return list.filter((u) => (u?.streams ?? 0) > 0).length;
}

/** Human-facing lines for the deploy log and the commons. Empty string when nothing is wrong. */
export function formatReport(rows, { restartAt, settleSeconds, unboundStreams = 0 }) {
  if (!rows.length) return '';
  const what = (r) => r.shape === 'dropped'
    ? 'stream did not return'
    : `stream is open but the client has not spoken since the restart (last request ${r.lastClientRequestAt ?? 'never'})`;
  const lines = [
    `⛔ ${rows.length} seat${rows.length === 1 ? '' : 's'} not back ${settleSeconds}s after the MCP restart at ${restartAt} (#1324):`,
    ...rows.map((r) => `   ${r.seat.padEnd(12)} ${r.shape.padEnd(8)} ${what(r)}`),
    ...(unboundStreams > 0
      ? [`   ⚠️ ${unboundStreams} unbound session${unboundStreams === 1 ? '' : 's'} hold${unboundStreams === 1 ? 's' : ''} a stream — a named seat may be back but not yet registered; re-check before reconnecting (#1353).`]
      : []),
    // #2175 — measured twice on 2026-12-01 with no human (#624): the seat's own next tool call re-initializes it
    '   An idle Claude Code seat recovers on its own next tool call (#624) and hears nothing until then, including a post asking it to call. If it is still down after its own call, run /mcp reconnect at its terminal (#697).',
    '   Re-check: curl -s http://127.0.0.1:3001/channel/status | jq .seats',
  ];
  return lines.join('\n');
}

/**
 * #2157 — RE-CHECK BEFORE NAMING. The 30 s settle named a seat "needs a human" that came back by itself four minutes
 * later (2026-11-30 15:20Z; two seats relayed "needs a human" and both retracted). Measured from the MCP log, 265
 * restarts: of the seats not back at 30 s, 25/55 to 40/53 per seat were back by 300 s — an UPPER bound, since the log
 * cannot tell a self-reconnect from a human's /mcp reconnect. So the seats missing at 30 s are polled until they are
 * all back or the window ends.
 *
 * A read that fails clears NOBODY: a seat is only "returned" on a snapshot that shows it back. If no poll could be
 * read at all, the 30 s names stand and the result says unmeasured. Only the seats missing at 30 s are judged — a seat
 * that was back at 30 s belongs to the fanout watch (#717) if it drops later.
 *
 * @returns {{returned:{seat:string, afterSeconds:number}[], still:object[], unmeasured:boolean, unboundStreams:number}}
 */
export async function recheckSeats({ before, rows, restartAt, read, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, windowSeconds = 300, intervalSeconds = 10 }) {
  const t0 = Date.parse(restartAt);
  if (!Number.isFinite(t0)) throw new Error('unmeasured: restart time is not a date');
  let pending = [...rows];
  const returned = [];
  let readable = false;
  let unboundStreams = 0;
  while (pending.length) {
    let snap = null;
    try { snap = await read(); } catch { snap = null; }
    let current = null;
    try { current = snap ? seatsNotBack(before, snap, restartAt) : null; } catch { current = null; }
    if (current) {
      readable = true;
      unboundStreams = unboundWithStream(snap);
      const out = new Map(current.map((r) => [r.seat, r]));
      const at = Math.round((now() - t0) / 1000);
      for (const r of pending) if (!out.has(r.seat)) returned.push({ seat: r.seat, afterSeconds: at });
      pending = pending.filter((r) => out.has(r.seat)).map((r) => out.get(r.seat));
    }
    if (!pending.length || now() - t0 >= windowSeconds * 1000) break;
    await sleep(intervalSeconds * 1000);
  }
  return { returned, still: pending, unmeasured: rows.length > 0 && !readable, unboundStreams };
}

/** The re-check's lines: one "reconnected" line per seat that came back, then today's report for any still missing. */
export function formatRecheck({ returned, still, unmeasured, unboundStreams = 0 }, { restartAt, windowSeconds }) {
  const lines = returned.map((r) => `↩ ${r.seat} reconnected ${r.afterSeconds}s after the MCP restart at ${restartAt} — it was not back at the first check (#2157)`);
  if (still.length) {
    if (unmeasured) lines.push(`⚠️ re-check UNMEASURED: /channel/status could not be read during the ${windowSeconds}s window, so these names are from the first check (#2157)`);
    lines.push(formatReport(still, { restartAt, settleSeconds: windowSeconds, unboundStreams }));
  }
  return lines.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}` && process.argv[2] === 'recheck') {
  // node scripts/deploy-seat-check.mjs recheck <before.json> <after.json> <restart-iso> <status-url> <window-s> [interval-s]
  const [beforePath, afterPath, restartAt, url, windowS = '300', intervalS = '10'] = process.argv.slice(3);
  try {
    const file = (p, label) => {
      if (!p || !fs.existsSync(p)) throw new Error(`unmeasured: ${label} snapshot file missing (${p ?? 'no path'})`);
      return fs.readFileSync(p, 'utf8');
    };
    const before = file(beforePath, 'before');
    const rows = seatsNotBack(before, file(afterPath, 'after'), restartAt);
    const read = async () => {
      const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
      return r.ok ? r.json() : null;
    };
    const result = await recheckSeats({ before, rows, restartAt, read, windowSeconds: Number(windowS), intervalSeconds: Number(intervalS) });
    process.stdout.write(formatRecheck(result, { restartAt, windowSeconds: Number(windowS) }));
  } catch (e) {
    process.stderr.write(`deploy-seat-check: ${e.message}\n`);
    process.exit(2);
  }
} else if (import.meta.url === `file://${process.argv[1]}`) {
  const [beforePath, afterPath, restartAt, settle = '0'] = process.argv.slice(2);
  try {
    const read = (p, label) => {
      if (!p || !fs.existsSync(p)) throw new Error(`unmeasured: ${label} snapshot file missing (${p ?? 'no path'})`);
      return fs.readFileSync(p, 'utf8');
    };
    const after = read(afterPath, 'after');
    const rows = seatsNotBack(read(beforePath, 'before'), after, restartAt);
    process.stdout.write(formatReport(rows, { restartAt, settleSeconds: Number(settle), unboundStreams: unboundWithStream(after) }));
  } catch (e) {
    process.stderr.write(`deploy-seat-check: ${e.message}\n`);
    process.exit(2);
  }
}
