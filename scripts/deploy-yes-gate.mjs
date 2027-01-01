#!/usr/bin/env node
/**
 * #2246 (c) — THE YES, BOUND TO THE ACT AND USED ONCE.
 *
 * deploy.sh runs `claim` after it has pulled and asked CI, and BEFORE it exports anything. The card named by `--yes`
 * must hold a CLEARED permission whose object is exactly `deploy:prod@<the sha being deployed>`: the digest the ask
 * named (#2246 b), compared whole, so a yes to deploy another sha, or to PUSH this one, covers nothing here. The claim is
 * a run keyed `<card>:deploy:prod@<sha>` (#2246 a): only one can exist, so the same yes cannot deploy twice. After the
 * act, `settle` moves the run to succeeded, failed or unknown; an unknown is settled later by a person, with a note.
 *
 * Every refusal names what it expected beside what it found.
 *
 * ⚠️ Not authentication (#2221): any local process can write a cleared blocker. This makes a wrong or reused yes
 * VISIBLE and REFUSED by honest tools; it does not stop a dishonest one.
 *
 *   node scripts/deploy-yes-gate.mjs ask    --api URL --card N --sha <40 hex> --deployer SEAT --by WHO   (#2337: opens the ask)
 *   node scripts/deploy-yes-gate.mjs give   --api URL --card N --sha <40 hex> --by WHO --serve DIR   (#2337: answers it; never the deployer)
 *        and records on the cleared blocker what that deploy will restart, live → sha (#2477; [--repo DIR], default this clone)
 *        and what restart-stale will restart after the swap (#2517; [--serve DIR], default $DEPLOY_SERVE; without
 *        either the note says that prediction is unknown, never nothing)
 *   node scripts/deploy-yes-gate.mjs claim  --api URL --card N --sha <40 hex> --by WHO   → prints the run id
 *        refuses a SEAT yes with no plan line, i.e. one cleared by hand, not by `give` (#2478); `give` re-clears it
 *        with the plan added
 *   node scripts/deploy-yes-gate.mjs settle --api URL --run ID --state S --by WHO [--note TEXT]
 *   node scripts/deploy-yes-gate.mjs bootstrap-claim  --api URL --card N --sha <40 hex> --by WHO --clone DIR --serve DIR --claims-dir DIR
 *                                                                                → prints the local claim file
 *   node scripts/deploy-yes-gate.mjs exit-settle --api URL --run ID --rc N --plan PLAN --sha SHA --by WHO   (#2745)
 *   node scripts/deploy-yes-gate.mjs bootstrap-settle --api URL --claim-file F --state S --by WHO [--note TEXT]
 *
 * BOOTSTRAP (PO ruling, 2026-12-07; the gap in the first shape was found in review): the first deploy carrying the gate
 * runs against a board that predates it, which can neither store a digest ask nor hold a claim. `--bootstrap` is allowed
 * only while that is DETECTED: the serve tree's DEPLOYED-SHA is not a descendant of DIGEST_ASK_COMMIT in the deploy
 * clone. Its yes is a cleared permission whose object is the bare full sha being deployed, recorded by another seat.
 * Before any production write it takes a LOCAL claim, a file created exclusively (O_EXCL) beside the operation lock, so a
 * crash after the swap cannot reopen it; after the restart the board claim is created from that file.
 *   node scripts/deploy-yes-gate.mjs settle-checked --api URL --run ID --by WHO --serve DIR --rest-cwd DIR --mcp-cwd DIR
 *                                    (#2271: restart-mcp.sh's --settle — unknown → succeeded only after checking)
 *   exit 0 done · 1 refused (a ⛔ line says why) · 2 bad input, nothing written
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonicalKey } from '../core/identity.mjs';   // #2267: the board's own rule for which seat a name belongs to

const FULL_SHA = /^[0-9a-f]{40}$/;
export const deployDigest = (sha) => `deploy:prod@${sha}`;
export const claimKeyFor = (card, digest) => `${card}:${digest}`;
/** The commit that taught the board digest asks (#2246 b), as it landed on main. A served tree descending from it has the gate. */
export const DIGEST_ASK_COMMIT = 'c7b4c8fa642b919c2c1b237cd836f58eff4fd6c9';

export class GateRefused extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

async function call(apiBase, method, route, body, fetchImpl) {
  const res = await fetchImpl(`${apiBase.replace(/\/$/, '')}${route}`, {
    method, headers: { 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, json, text };
}

/**
 * #2267 — "a seat does not approve its own deploy" compares SEATS, not spellings: a seat's key and its aliases (an old key
 * kept after a rename, #2258) are one seat. Read from the board's roster; a roster that cannot be read refuses, because
 * comparing unresolved names is the hole this closes.
 */
/** #2478: does a cleared yes's note carry `give`'s plan line (#2477)? `plan: unknown (…)` counts: the giver saw it. */
const hasPlanLine = (note) => /(^|· )plan: /.test(String(note ?? ''));

async function sameSeat(api, a, b, fetchImpl) {
  const r = await call(api, 'GET', '/api/roster', undefined, fetchImpl).catch((e) => ({ status: 0, json: null, text: String(e?.message ?? e) }));
  const seats = r.json && typeof r.json.seats === 'object' && r.json.seats ? r.json.seats : null;
  if (r.status !== 200 || !seats) {
    throw new GateRefused('CANNOT_TELL', `the board's roster could not be read (HTTP ${r.status}), so whether ${JSON.stringify(String(a))} and ${JSON.stringify(String(b))} `
      + 'are one seat cannot be told; nothing was claimed');
  }
  return canonicalKey(a, seats) === canonicalKey(b, seats);
}

/** What the card holds that looks like a permission: for a refusal to name beside what it needed. */
function describePermissions(blockers) {
  const p = (blockers || []).filter((b) => b && b.kind === 'permission');
  if (!p.length) return 'no permission asks at all';
  return p.map((b) => `${b.status} ${b.person ? `ask of ${b.person}` : b.anyHuman ? 'ask of any human' : 'ask'} for `
    + `${b.object === undefined ? '(no digest)' : JSON.stringify(String(b.object))}`).join('; ');
}

/**
 * #2832 — a finished yes stays on its card as history, so it must also stop counting when a newer deploy is asked about
 * there (before, the newer ask wrote over it). Newer: opened at or after the moment the yes was recorded, for the same
 * destination, whoever it waits on and however it ended. An ask that was turned down keeps no `object`, so a newer one
 * that names no act counts too: asking again is cheap, and a no that goes unheard is not. Named other acts never count.
 */
function newerDeployAsk(blockers, yes, digest) {
  const destination = digest.slice(0, digest.indexOf('@') + 1);
  return blockers.find((b) => b && b !== yes && b.kind === 'permission' && b.openedAt && yes.recordedAt && Date.parse(b.openedAt) >= Date.parse(yes.recordedAt)
    && (b.object === undefined || String(b.object).startsWith(destination)));
}

/**
 * Check the yes and claim it. Resolves { runId, claimKey, digest }; rejects with GateRefused (code NO_CARD, NO_YES,
 * YES_REPLACED, YES_USED or CLAIM_FAILED) and writes nothing unless the yes is there.
 */
export async function claimDeploy({ api, card, sha, by, fetchImpl = fetch }) {
  if (!FULL_SHA.test(String(sha))) throw new GateRefused('BAD_INPUT', `the sha must be the full 40 lowercase hex characters (got ${JSON.stringify(sha)})`);
  if (!/^[1-9][0-9]*$/.test(String(card))) throw new GateRefused('BAD_INPUT', `--yes takes a card number (got ${JSON.stringify(card)})`);
  if (typeof by !== 'string' || !by.trim()) throw new GateRefused('BAD_INPUT', 'by is required: who is deploying');
  const digest = deployDigest(sha);
  const claimKey = claimKeyFor(card, digest);
  const got = await call(api, 'GET', `/api/cards/${card}`, undefined, fetchImpl);
  if (got.status !== 200) throw new GateRefused('NO_CARD', `card #${card} could not be read (HTTP ${got.status}), so no yes was found for ${digest}`);
  const blockers = Array.isArray(got.json?.blockers) ? got.json.blockers : [];
  // the newest, when two people each said yes to this commit
  const yes = blockers.filter((b) => b && b.kind === 'permission' && b.status === 'cleared' && String(b.object) === digest && b.recordedBy)
    .sort((a, b) => String(b.recordedAt ?? '').localeCompare(String(a.recordedAt ?? '')))[0];
  if (!yes) {
    throw new GateRefused('NO_YES', `card #${card} holds no yes for ${digest}. It has: ${describePermissions(blockers)}. `
      + 'A yes covers the act it was asked about. Write it with the verbs (#2337): '
      + `\`deploy-yes-gate.mjs ask --card ${card} --sha ${sha} --deployer ${by} --by <seat>\`, then a seat that isn't ${by} runs `
      + `\`deploy-yes-gate.mjs give --card ${card} --sha ${sha} --by <seat> --serve <serve dir>\`.`);
  }
  const newer = newerDeployAsk(blockers, yes, digest);
  if (newer) {
    throw new GateRefused('YES_REPLACED', `the yes on card #${card} for ${digest} (recorded ${yes.recordedAt}) was replaced by a newer ask: ${describeBlocker(newer)}. `
      + `A newer ask usually means something was wrong with the older commit. Nothing was claimed; to deploy ${sha} after all, ask again for it.`);
  }
  // #2478 — a SEAT yes carries `give`'s plan line (#2477). One without it was cleared by hand, so what this deploy
  // restarts was never recorded; refuse before the run is claimed, so the yes is not spent. A person's or any-human yes
  // is never written by `give` and has no plan line by design. Catches forgetting, not bypass: `plan:` can be typed.
  if (typeof yes.anyoneBut === 'string' && yes.anyoneBut && !hasPlanLine(yes.note)) {
    throw new GateRefused('PLAN_MISSING', `the yes for ${digest} on card #${card} was cleared by ${yes.recordedBy} without \`give\`, so it records no `
      + 'restart plan (#2477): nothing says whether this deploy restarts REST. Nothing was claimed, so the yes is not spent. '
      + `${yes.recordedBy} (or any seat that isn't ${by}) re-clears it with \`deploy-yes-gate.mjs give --card ${card} --sha ${sha} --by <seat> --serve <serve dir>\`, `
      + 'run from a tree at #2477 or later.');
  }
  // PO ruling (01:17Z): whoever answers a deploy ask, it is never the seat deploying (declared on both sides, #2221)
  if (await sameSeat(api, yes.recordedBy, by, fetchImpl)) {
    throw new GateRefused('SELF_APPROVED', `the yes for ${digest} on card #${card} was recorded by ${yes.recordedBy}${String(yes.recordedBy) === by ? '' : ` (one seat with ${by})`}, the seat deploying as ${by}: `
      + 'a seat does not approve its own deploy. Another seat (the reviewer of this sha) answers the ask, or the deploy is run by another seat.');
  }
  const made = await call(api, 'POST', '/api/runs', { op: 'deploy', by, claimKey }, fetchImpl);
  if (made.status === 201) return { runId: made.json.id, claimKey, digest, yes: { recordedBy: yes.recordedBy, recordedAt: yes.recordedAt ?? null } };
  if (made.status === 409 && made.json?.run) {
    const r = made.json.run;
    throw new GateRefused('YES_USED', `the yes on card #${card} for ${digest} was already used: run ${r.id} claimed it `
      + `(state ${r.state}, at ${r.startedAt}). A yes is used once; deploying again needs a new ask.`);
  }
  throw new GateRefused('CLAIM_FAILED', `could not claim ${claimKey} (HTTP ${made.status}: ${made.text.slice(0, 200)}), so nothing was deployed`);
}

/**
 * #2337 — THE YES IS WRITTEN BY CODE, NOT BY HAND. `claimDeploy` above CHECKS a yes; these two WRITE one. Measured
 * 2026-12-10: on #2325 the digest went into the note and the bare sha into `object`, so the gate refused, and every deploy
 * that day was three hand writes. `ask` opens the permission with `deployDigest(sha)` as its object; `give` clears that
 * same ask with the same digest. Both READ THE CARD BACK and return what is stored: a write the read-back does not show
 * is NOT_STORED, never done. The server's own rules stay underneath (a yes only on an ask that named it, #2246 b).
 * Not authentication (#2221): who may give a yes is unchanged, and declared.
 */
const describeBlocker = (b) => `${b.status} permission ${b.anyHuman ? 'of any human' : b.anyoneBut ? `of anyoneBut:${b.anyoneBut}` : `of ${b.person}`} `
  + `for ${b.object === undefined ? '(no digest)' : String(b.object)}${b.openedBy ? `, opened by ${b.openedBy} at ${b.openedAt}` : ''}`
  + `${b.recordedBy ? `, recorded by ${b.recordedBy} at ${b.recordedAt}` : ''}`;
export { describeBlocker };

function checkInput({ card, sha, by }) {
  if (!FULL_SHA.test(String(sha))) throw new GateRefused('BAD_INPUT', `the sha must be the full 40 lowercase hex characters (got ${JSON.stringify(sha)})`);
  if (!/^[1-9][0-9]*$/.test(String(card))) throw new GateRefused('BAD_INPUT', `--card takes a card number (got ${JSON.stringify(card)})`);
  if (typeof by !== 'string' || !by.trim()) throw new GateRefused('BAD_INPUT', 'by is required: who is writing');
}
async function readPermissions(api, card, fetchImpl, what) {
  const got = await call(api, 'GET', `/api/cards/${card}`, undefined, fetchImpl);
  if (got.status !== 200) throw new GateRefused('NO_CARD', `card #${card} could not be read (HTTP ${got.status}), so ${what}`);
  return (Array.isArray(got.json?.blockers) ? got.json.blockers : []).filter((b) => b && b.kind === 'permission');
}
async function writeBlocker(api, card, by, entry, fetchImpl) {
  const w = await call(api, 'PATCH', `/api/cards/${card}`, { by, blockersUpsert: [entry] }, fetchImpl);
  if (w.status !== 200) throw new GateRefused('WRITE_FAILED', `the board refused the write on card #${card} (HTTP ${w.status}): ${w.text.slice(0, 300)}`);
}

/** Open the ask. Resolves { stored, already }; rejects BAD_INPUT, NO_CARD, ASK_PENDING, WRITE_FAILED or NOT_STORED. */
export async function askDeploy({ api, card, sha, deployer, by, note, fetchImpl = fetch }) {
  checkInput({ card, sha, by });
  if (typeof deployer !== 'string' || !deployer.trim()) throw new GateRefused('BAD_INPUT', '--deployer is required: the seat that will run the deploy (the yes must come from anyone but it)');
  const digest = deployDigest(sha);
  const mine = (await readPermissions(api, card, fetchImpl, `no ask was opened for ${digest}`)).filter((b) => b.anyoneBut === deployer);
  const same = mine.find((b) => b.status === 'open' && String(b.object) === digest);
  if (same) return { stored: same, already: true };
  const other = mine.find((b) => b.status === 'open');
  if (other) {
    throw new GateRefused('ASK_PENDING', `card #${card} already has an open ask of anyoneBut:${deployer} for ${other.object === undefined ? '(no digest)' : String(other.object)}, `
      + `and a card holds one such ask at a time, so ${digest} was not asked. Answer or clear that one first, or ask on a dedicated deploy card.`);
  }
  await writeBlocker(api, card, by, { anyoneBut: deployer, kind: 'permission', status: 'open', object: digest, note: note || `deploy yes asked for ${digest}` }, fetchImpl);
  const stored = (await readPermissions(api, card, fetchImpl, `whether the ask for ${digest} was stored is unknown`))
    .find((b) => b.anyoneBut === deployer && b.status === 'open' && String(b.object) === digest);
  if (!stored) throw new GateRefused('NOT_STORED', `the board accepted the ask for ${digest} on card #${card}, but reading the card back does not show it. Treat it as NOT asked.`);
  return { stored, already: false };
}

const GATE_REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * #2477 — what this deploy will restart, for live → `sha`, as the cleared yes records it. Always returns a line: a plan
 * it can't compute says `unknown (why)`. That is never a refusal (the yes is the giver's call, not this line's), and
 * never a guess: an ask sha this repo doesn't hold would read as "everything changed", so it's named instead.
 */
export async function restartPlanNote({ api, sha, repo = GATE_REPO, readLive, fetchImpl = fetch }) {
  let live;
  try {
    live = readLive ? await readLive() : (await call(api, 'GET', '/api/version', undefined, fetchImpl)).json?.sha;
    if (typeof live !== 'string' || !/^[0-9a-f]{40}$/.test(live)) throw new Error(`/api/version gave no full sha (${JSON.stringify(live)})`);
  } catch (e) { return `plan: unknown (live sha unreadable: ${e?.message ?? e})`; }
  const r = spawnSync('git', ['-C', repo, 'cat-file', '-e', `${sha}^{commit}`], { stdio: 'ignore' });
  if (r.status !== 0) return `plan: unknown (${sha.slice(0, 8)} is not in ${repo}; git fetch there, then compute it)`;
  // Loaded here, not at the top: `claim` (every deploy's gate) must not depend on the planner's file.
  try { const { planLine } = await import('./deploy-restart-plan.mjs'); return `plan: ${planLine(repo, live, sha)}`; }
  catch (e) { return `plan: unknown (${e?.message ?? e})`; }
}

/**
 * #2517 — what restart-stale will restart once the swap makes the running jobs stale, predicted from a reading taken
 * NOW, before the swap. The changed-files plan above is not the whole story: on #649 it said `rest=0 mcp=0` and the
 * deploy still bounced REST, the executor and the projector. Same computation as deploy.sh's post-swap line
 * (serve-cwd-check's staleRestartPlan). Always returns a line; without a serve folder it says unknown and why.
 */
export async function restartStaleNote({ serve = process.env.DEPLOY_SERVE, readStaleRows } = {}) {
  if (!serve) return 'restart-stale: unknown (no serve folder given: pass --serve or set DEPLOY_SERVE)';
  try {
    const m = await import('./serve-cwd-check.mjs');
    const rows = readStaleRows ? await readStaleRows(serve) : m.readStaleRows(serve).rows;
    return m.stalePlanText(m.staleRestartPlan(rows, { beforeSwap: true }));
  } catch (e) { return `restart-stale: unknown (${e?.message ?? e})`; }
}

/** Give the yes. Resolves { stored, already }; rejects BAD_INPUT, NO_CARD, NO_ASK, NOT_A_SEAT_ASK, SELF_APPROVED, CANNOT_TELL, WRITE_FAILED or NOT_STORED. */
export async function giveDeploy({ api, card, sha, by, note, repo, readLive, serve, readStaleRows, fetchImpl = fetch }) {
  checkInput({ card, sha, by });
  const digest = deployDigest(sha);
  const all = await readPermissions(api, card, fetchImpl, `no yes was given for ${digest}`);
  // review of ae33e0de: answer ONLY the shape `ask` writes, a seat ask (anyoneBut). A person's or any-human permission with
  // this digest is THEIRS to give, in their own session; recording it for them is not this verb's job. Filter first, so
  // a person ask listed earlier cannot shadow the seat ask.
  const ask = all.find((b) => typeof b.anyoneBut === 'string' && b.anyoneBut && String(b.object) === digest);
  const theirs = all.find((b) => !(typeof b.anyoneBut === 'string' && b.anyoneBut) && String(b.object) === digest);
  if (!ask && theirs) {
    throw new GateRefused('NOT_A_SEAT_ASK', `the yes for ${digest} on card #${card} is ${theirs.anyHuman ? 'any human\'s' : `${theirs.person}'s`} to give, in their own session; `
      + 'this verb records only a seat\'s yes (an ask of anyone but the deployer). Nothing was written.');
  }
  if (!ask) {
    throw new GateRefused('NO_ASK', `card #${card} holds no ask for ${digest}. It has: ${describePermissions(all)}. `
      + `A yes answers an ask that named its act: run \`ask --card ${card} --sha ${sha} --deployer <seat>\` first.`);
  }
  // #2478: a yes already cleared WITH a plan line is done; one cleared by hand (no plan line) is re-cleared below with the
  // plan added, so the remedy `claim`'s PLAN_MISSING names actually works. The self-approval check still runs first.
  if (ask.status === 'cleared' && hasPlanLine(ask.note)) return { stored: ask, already: true };
  // PO ruling (01:17Z): the yes never comes from the seat deploying; the same check `claim` makes, made before any write
  if (ask.anyoneBut && await sameSeat(api, by, ask.anyoneBut, fetchImpl)) {
    throw new GateRefused('SELF_APPROVED', `the ask for ${digest} on card #${card} is of anyone but ${ask.anyoneBut}, and ${by}${by === ask.anyoneBut ? ' is' : ' is one seat with'} ${ask.anyoneBut}: `
      + 'a seat does not approve its own deploy. Another seat (the reviewer of this sha) gives it.');
  }
  // #2477 — the yes carries what the deploy will restart, so "is this the rest=1 run?" is read off the blocker
  // #2517 — and what restart-stale will restart after the swap, which the changed-files plan cannot see
  const plan = `${await restartPlanNote({ api, sha, repo, readLive, fetchImpl })} · ${await restartStaleNote({ serve, readStaleRows })}`;
  // A giver's note replaces the ask's (as before #2477); with none, the asker's note stays: it often says what the
  // deploy restarts or why, and writing only the plan would erase it. Either way the plan line is appended.
  const kept = note || (typeof ask.note === 'string' ? ask.note : '');
  // (a hand-cleared yes keeps its own note; only the plan line is added)
  const fullNote = kept ? `${kept} · ${plan}` : plan;
  await writeBlocker(api, card, by, { anyoneBut: ask.anyoneBut, kind: 'permission', status: 'cleared', object: digest, note: fullNote }, fetchImpl);
  // read back THE entry written (same key), so an earlier yes for this digest under another key cannot stand in for it
  const stored = (await readPermissions(api, card, fetchImpl, `whether the yes for ${digest} was stored is unknown`))
    .find((b) => b.anyoneBut === ask.anyoneBut && b.status === 'cleared' && String(b.object) === digest && b.recordedBy);
  if (!stored) throw new GateRefused('NOT_STORED', `the board accepted the yes for ${digest} on card #${card}, but reading the card back does not show it cleared. Treat it as NOT given.`);
  return { stored, already: false };
}

/** Move the claim to its outcome. Resolves the run as the board returns it. */
export async function settleRun({ api, runId, state, by, note, fetchImpl = fetch }) {
  const r = await call(api, 'PATCH', `/api/runs/${encodeURIComponent(runId)}`, { by, state, ...(note ? { note } : {}) }, fetchImpl);
  if (r.status !== 200) throw new GateRefused('SETTLE_FAILED', `could not move run ${runId} to ${state} (HTTP ${r.status}: ${r.text.slice(0, 200)})`);
  return r.json;
}

/**
 * #2745 — how a deploy's yes settles at exit. Exit 0 is succeeded. Exit 4 means "everything restarted except MCP"; when
 * the deploy's OWN plan said `mcp=0` (MCP's inputs did not change, so it was meant to stay on the older tree) and the
 * board is running the deployed sha, that is the plan carried out, so it is succeeded too, with a note saying so. Every
 * other exit, and exit 4 with mcp=1, another running sha, or a plan that cannot be read, is unknown: a person settles it.
 * Pure: the caller reads /api/version. Returns { state, note }.
 */
export function exitSettlement({ rc, plan, running, sha }) {
  const code = String(rc ?? '');
  if (code === '0') return { state: 'succeeded', note: null };
  if (code !== '4') return { state: 'unknown', note: `deploy exited ${code || '(no code)'}` };
  const mcp = String(plan ?? '').split(/\s+/).filter((t) => t.startsWith('mcp='));
  if (mcp.length !== 1 || !/^mcp=[01]$/.test(mcp[0])) return { state: 'unknown', note: `exit 4, and the restart plan could not be read (${JSON.stringify(String(plan ?? '').slice(0, 80))})` };
  if (mcp[0] === 'mcp=1') return { state: 'unknown', note: 'exit 4: the plan said mcp=1, and MCP is still on the older tree' };
  if (!FULL_SHA.test(String(sha ?? '')) || running !== sha) {
    return { state: 'unknown', note: `exit 4, plan mcp=0, but /api/version is running ${running || 'nothing readable'}, not the deployed ${sha || '(unknown sha)'}` };
  }
  return { state: 'succeeded', note: `exit 4: MCP was left on the older tree, as the plan said (mcp=0); /api/version running ${sha}` };
}

/** Reads /api/version `running`, then settles the run with exitSettlement's answer. Resolves { id, state, note }. */
export async function settleAtExit({ api, runId, rc, plan, sha, by, fetchImpl = fetch }) {
  let running = null;
  if (String(rc) === '4') {
    const v = await call(api, 'GET', '/api/version', undefined, fetchImpl).catch(() => null);
    running = typeof v?.json?.running === 'string' ? v.json.running : null;
  }
  const { state, note } = exitSettlement({ rc, plan, running, sha });
  const r = await settleRun({ api, runId, state, by, ...(note ? { note } : {}), fetchImpl });
  return { id: r.id, state: r.state, note };
}

/** "bare sha <full> on card #N, recorded by <who> at <when>": what a bootstrap yes was, so its record stands on its own. */
const describeBareYes = (sha, card, yes) => `bare sha ${sha} on card #${card}, recorded by ${yes.recordedBy} at ${yes.recordedAt ?? '(no time)'}`;

/**
 * The bootstrap claim. Resolves { claimFile, claimKey, digest, describe, served }; rejects with GateRefused
 * (BAD_INPUT, CANNOT_TELL, BOOTSTRAP_CLOSED, NO_CARD, NO_YES, SELF_APPROVED, LOCAL_CLAIM_HELD) and writes nothing then.
 */
export async function claimBootstrap({ api, card, sha, by, clone, serve, claimsDir, fetchImpl = fetch }) {
  if (!FULL_SHA.test(String(sha))) throw new GateRefused('BAD_INPUT', `the sha must be the full 40 lowercase hex characters (got ${JSON.stringify(sha)})`);
  if (!/^[1-9][0-9]*$/.test(String(card))) throw new GateRefused('BAD_INPUT', `--yes takes a card number (got ${JSON.stringify(card)})`);
  for (const [k, v] of Object.entries({ by, clone, serve, claimsDir })) if (typeof v !== 'string' || !v.trim()) throw new GateRefused('BAD_INPUT', `${k} is required for a bootstrap`);
  let served = null;
  try { served = fs.readFileSync(path.join(serve, 'DEPLOYED-SHA'), 'utf8').trim(); } catch { /* absent */ }
  if (!FULL_SHA.test(String(served))) {
    throw new GateRefused('CANNOT_TELL', `the serve tree ${serve} has no readable DEPLOYED-SHA, so whether the served board has digest asks cannot be told; a bootstrap needs that answer`);
  }
  const anc = spawnSync('git', ['-C', clone, 'merge-base', '--is-ancestor', DIGEST_ASK_COMMIT, served], { encoding: 'utf8' });
  if (anc.status === 0) {
    throw new GateRefused('BOOTSTRAP_CLOSED', `the served tree ${served} has digest asks (it descends from ${DIGEST_ASK_COMMIT}), so a bootstrap is closed: `
      + 'deploy without --bootstrap, on a digest yes');
  }
  if (anc.status !== 1) {
    throw new GateRefused('CANNOT_TELL', `git could not say whether ${served} descends from ${DIGEST_ASK_COMMIT} in ${clone} (${(anc.stderr || '').trim().slice(0, 160)})`);
  }
  const got = await call(api, 'GET', `/api/cards/${card}`, undefined, fetchImpl);
  if (got.status !== 200) throw new GateRefused('NO_CARD', `card #${card} could not be read (HTTP ${got.status}), so no bootstrap yes was found for ${sha}`);
  const blockers = Array.isArray(got.json?.blockers) ? got.json.blockers : [];
  const yes = blockers.find((b) => b && b.kind === 'permission' && b.status === 'cleared' && String(b.object) === sha && b.recordedBy);
  if (!yes) {
    throw new GateRefused('NO_YES', `card #${card} holds no bootstrap yes for ${sha}. It has: ${describePermissions(blockers)}. The pre-gate board `
      + 'stores a yes as a cleared permission whose object is exactly that bare full sha, recorded by a seat other than the one deploying.');
  }
  if (await sameSeat(api, yes.recordedBy, by, fetchImpl)) {
    throw new GateRefused('SELF_APPROVED', `the bootstrap yes for ${sha} on card #${card} was recorded by ${yes.recordedBy}${String(yes.recordedBy) === by ? '' : ` (one seat with ${by})`}, the seat deploying as ${by}: a seat does not approve its own deploy`);
  }
  const digest = deployDigest(sha);
  const claimKey = claimKeyFor(card, digest);
  const describe = describeBareYes(sha, card, yes);
  fs.mkdirSync(claimsDir, { recursive: true });
  const claimFile = path.join(claimsDir, `${crypto.createHash('sha256').update(claimKey).digest('hex').slice(0, 40)}.json`);
  const rec = { claimKey, digest, card: Number(card), sha, by, state: 'claimed', claimedAt: new Date().toISOString(), yes: describe, served };
  try { fs.writeFileSync(claimFile, `${JSON.stringify(rec, null, 2)}\n`, { flag: 'wx' }); } catch (e) {
    if (e?.code !== 'EEXIST') throw e;
    let held = {}; try { held = JSON.parse(fs.readFileSync(claimFile, 'utf8')); } catch { /* unreadable is still held */ }
    throw new GateRefused('LOCAL_CLAIM_HELD', `the bootstrap for ${digest} is held by a local claim (${claimFile}, state ${held.state ?? '?'}, by ${held.by ?? '?'} at ${held.claimedAt ?? '?'}). `
      + 'A bootstrap is used once. An unknown is settled by hand: deploy-yes-gate.mjs bootstrap-settle --claim-file <that file> --state succeeded|failed --note <what you checked>');
  }
  return { claimFile, claimKey, digest, describe, served };
}

const LOCAL_MOVES = { claimed: new Set(['succeeded', 'failed', 'unknown']), unknown: new Set(['succeeded', 'failed']) };

/**
 * Settle a bootstrap: the local file first, then the board claim created from it (the board that can hold one is the
 * one just deployed). The same state again only retries the board. Resolves { runId, state }.
 */
export async function settleBootstrap({ api, claimFile, state, by, note, fetchImpl = fetch }) {
  let rec;
  try { rec = JSON.parse(fs.readFileSync(claimFile, 'utf8')); } catch (e) { throw new GateRefused('BAD_INPUT', `the claim file ${claimFile} could not be read: ${e?.message ?? e}`); }
  const from = rec.state;
  if (from !== state) {
    if (!LOCAL_MOVES[from]?.has(state)) throw new GateRefused('RUN_STATE', `the bootstrap claim is ${from}; it cannot move to ${state}`);
    if (from === 'unknown' && !(typeof note === 'string' && note.trim())) {
      throw new GateRefused('NOTE_REQUIRED', 'an unknown bootstrap is settled only with a note saying what you checked (for a deploy, what /api/version reported)');
    }
    rec = { ...rec, state, settledAt: new Date().toISOString(), settledBy: by, ...(note ? { note } : {}) };
    const tmp = `${claimFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`); fs.renameSync(tmp, claimFile);
  }
  const boardNote = `bootstrap: the yes was the ${rec.yes}; local claim ${path.basename(claimFile)}${note ? `; ${note}` : ''}`;
  const made = await call(api, 'POST', '/api/runs', { op: 'deploy', by: rec.by, claimKey: rec.claimKey }, fetchImpl);
  let run;
  if (made.status === 201) run = made.json;
  else if (made.status === 409 && made.json?.run) run = made.json.run;
  else throw new GateRefused('CLAIM_FAILED', `the local claim is ${state}, but the board claim for ${rec.claimKey} could not be made (HTTP ${made.status}: ${made.text.slice(0, 200)})`);
  const runId = run.id;
  if ((run.state ?? 'claimed') !== state) await settleRun({ api, runId, state, by, note: boardNote, fetchImpl });
  rec = { ...rec, migrated: { runId, at: new Date().toISOString(), state } };
  const tmp = `${claimFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`); fs.renameSync(tmp, claimFile);
  return { runId, state };
}

/**
 * #2271 — settle a deploy's run that ended `unknown` at exit 4 (MCP left on the old tree), once MCP has been restarted:
 * only after CHECKING that the board serves the claimed sha (/api/version) and that REST and MCP both run from the serve
 * tree. `cwds` = { rest, mcp }: each process's working directory, as the caller read it ('' or missing = unread). Resolves
 * the settled run; rejects with GateRefused LEFT_UNKNOWN, naming every check that failed, and then writes nothing.
 */
export async function settleCheckedRun({ api, runId, by, serve, cwds = {}, fetchImpl = fetch }) {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const listed = await call(api, 'GET', '/api/runs', undefined, fetchImpl);
  const run = Array.isArray(listed.json) ? listed.json.find((r) => r && r.id === runId) : null;
  if (!run) throw new GateRefused('LEFT_UNKNOWN', `run ${runId} was not found on the board (HTTP ${listed.status}), so nothing was settled`);
  if (run.state !== 'unknown') {
    throw new GateRefused('LEFT_UNKNOWN', `run ${runId} is ${run.state ?? '(no state)'}, not unknown: only a deploy that ended unknown is settled here, and this one was left as it is`);
  }
  const sha = String(run.claimKey ?? '').match(/:deploy:prod@([0-9a-f]{40})$/)?.[1];
  if (!sha) throw new GateRefused('LEFT_UNKNOWN', `run ${runId} is not a deploy claim (claimKey ${JSON.stringify(run.claimKey ?? null)}), so nothing was settled`);
  const failed = [];
  const version = await call(api, 'GET', '/api/version', undefined, fetchImpl).catch((e) => ({ status: 0, json: null, text: String(e?.message ?? e) }));
  const served = version.json?.sha ?? null;
  if (served !== sha) failed.push(`/api/version serves ${served ?? `nothing readable (HTTP ${version.status})`}, not the claimed ${sha}`);
  const home = real(serve);
  if (!home) failed.push(`the serve tree ${serve} could not be read`);
  for (const [name, key] of [['REST', 'rest'], ['MCP', 'mcp']]) {
    const at = typeof cwds[key] === 'string' && cwds[key].trim() ? cwds[key].trim() : null;
    if (!at) { failed.push(`${name}'s working directory could not be read`); continue; }
    if (home && real(at) !== home) failed.push(`${name} runs from ${at}, not the serve tree ${serve}`);
  }
  if (failed.length) throw new GateRefused('LEFT_UNKNOWN', `run ${runId} left unknown: ${failed.join('; ')}`);
  const note = `checked after restart-mcp at ${new Date().toISOString()}: /api/version serves ${sha}; REST and MCP both run from ${serve}`;
  return settleRun({ api, runId, state: 'succeeded', by, note, fetchImpl });
}

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { out[a.slice(2)] = argv[i + 1]; i++; } else out._.push(a);
  }
  return out;
}

async function main(argv) {
  const a = args(argv);
  const verb = a._[0];
  const need = (k) => { if (typeof a[k] !== 'string' || !a[k]) { process.stderr.write(`⛔ --${k} is required\n`); process.exit(2); } return a[k]; };
  try {
    if (verb === 'claim') {
      const r = await claimDeploy({ api: need('api'), card: need('card'), sha: need('sha'), by: need('by') });
      // stdout is the run id ALONE (deploy.sh captures it); whose yes it was goes to the log on stderr
      process.stderr.write(`✋ yes recorded by ${r.yes.recordedBy} at ${r.yes.recordedAt ?? '(no time)'} for ${r.digest}\n`);
      process.stdout.write(`${r.runId}\n`);
      return 0;
    }
    if (verb === 'ask' || verb === 'give') {
      const r = verb === 'ask'
        ? await askDeploy({ api: need('api'), card: need('card'), sha: need('sha'), deployer: need('deployer'), by: need('by'), note: a.note })
        : await giveDeploy({ api: need('api'), card: need('card'), sha: need('sha'), by: need('by'), note: a.note, ...(a.repo ? { repo: a.repo } : {}), ...(a.serve ? { serve: a.serve } : {}) });
      if (r.already) process.stderr.write(`· already ${verb === 'ask' ? 'asked' : 'given'}: nothing written\n`);
      process.stdout.write(`${describeBlocker(r.stored)}\n`);
      return 0;
    }
    if (verb === 'settle') {
      const r = await settleRun({ api: need('api'), runId: need('run'), state: need('state'), by: need('by'), note: a.note });
      process.stdout.write(`${r.id} ${r.state}\n`);
      return 0;
    }
    if (verb === 'exit-settle') {   // #2745: deploy.sh's on_exit
      const r = await settleAtExit({ api: need('api'), runId: need('run'), rc: need('rc'), plan: a.plan ?? '', sha: a.sha ?? '', by: need('by') });
      process.stdout.write(`${r.id} ${r.state}${r.note ? ` — ${r.note}` : ''}\n`);
      return 0;
    }
    if (verb === 'bootstrap-claim') {
      const r = await claimBootstrap({ api: need('api'), card: need('card'), sha: need('sha'), by: need('by'), clone: need('clone'), serve: need('serve'), claimsDir: need('claims-dir') });
      process.stderr.write(`✋ bootstrap: the yes is the ${r.describe}; the served tree ${r.served} predates digest asks; claimed locally\n`);
      process.stdout.write(`${r.claimFile}\n`);
      return 0;
    }
    if (verb === 'bootstrap-settle') {
      const r = await settleBootstrap({ api: need('api'), claimFile: need('claim-file'), state: need('state'), by: need('by'), note: a.note });
      process.stdout.write(`${r.runId} ${r.state}\n`);
      return 0;
    }
    if (verb === 'settle-checked') {
      const r = await settleCheckedRun({ api: need('api'), runId: need('run'), by: need('by'), serve: need('serve'), cwds: { rest: a['rest-cwd'] ?? '', mcp: a['mcp-cwd'] ?? '' } });
      process.stdout.write(`${r.id} ${r.state}\n`);
      return 0;
    }
    process.stderr.write('⛔ usage: deploy-yes-gate.mjs ask|give|claim|settle|exit-settle|bootstrap-claim|bootstrap-settle|settle-checked …\n');
    return 2;
  } catch (e) {
    process.stderr.write(`⛔ ${e.message}\n`);
    return e.code === 'BAD_INPUT' ? 2 : 1;
  }
}

// ⛔ Compared as REAL paths: on macOS a temp dir is /var/… to the shell and /private/var/… to the loader, and a plain
// string compare there skipped main() and exited 0 with no output, which deploy.sh read as a claim (seam row S2).
const isMain = (() => { try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) process.exit(await main(process.argv.slice(2)));
