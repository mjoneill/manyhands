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
 *   node scripts/deploy-yes-gate.mjs claim  --api URL --card N --sha <40 hex> --by WHO   → prints the run id
 *   node scripts/deploy-yes-gate.mjs settle --api URL --run ID --state S --by WHO [--note TEXT]
 *   exit 0 done · 1 refused (a ⛔ line says why) · 2 bad input, nothing written
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const FULL_SHA = /^[0-9a-f]{40}$/;
export const deployDigest = (sha) => `deploy:prod@${sha}`;
export const claimKeyFor = (card, digest) => `${card}:${digest}`;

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

/** What the card holds that looks like a permission: for a refusal to name beside what it needed. */
function describePermissions(blockers) {
  const p = (blockers || []).filter((b) => b && b.kind === 'permission');
  if (!p.length) return 'no permission asks at all';
  return p.map((b) => `${b.status} ${b.person ? `ask of ${b.person}` : b.anyHuman ? 'ask of any human' : 'ask'} for `
    + `${b.object === undefined ? '(no digest)' : JSON.stringify(String(b.object))}`).join('; ');
}

/**
 * Check the yes and claim it. Resolves { runId, claimKey, digest }; rejects with GateRefused (code NO_CARD, NO_YES,
 * YES_USED or CLAIM_FAILED) and writes nothing unless the yes is there.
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
  const yes = blockers.find((b) => b && b.kind === 'permission' && b.status === 'cleared' && String(b.object) === digest && b.recordedBy);
  if (!yes) {
    throw new GateRefused('NO_YES', `card #${card} holds no yes for ${digest}. It has: ${describePermissions(blockers)}. `
      + 'A yes covers the act it was asked about: ask for this exact digest on the card (a permission blocker with '
      + `object ${JSON.stringify(digest)}), and record the answer by clearing it with that same object.`);
  }
  // PO ruling (01:17Z): whoever answers a deploy ask, it is never the seat deploying (declared on both sides, #2221)
  if (String(yes.recordedBy) === by) {
    throw new GateRefused('SELF_APPROVED', `the yes for ${digest} on card #${card} was recorded by ${by}, the seat deploying: `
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

/** Move the claim to its outcome. Resolves the run as the board returns it. */
export async function settleRun({ api, runId, state, by, note, fetchImpl = fetch }) {
  const r = await call(api, 'PATCH', `/api/runs/${encodeURIComponent(runId)}`, { by, state, ...(note ? { note } : {}) }, fetchImpl);
  if (r.status !== 200) throw new GateRefused('SETTLE_FAILED', `could not move run ${runId} to ${state} (HTTP ${r.status}: ${r.text.slice(0, 200)})`);
  return r.json;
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
    if (verb === 'settle') {
      const r = await settleRun({ api: need('api'), runId: need('run'), state: need('state'), by: need('by'), note: a.note });
      process.stdout.write(`${r.id} ${r.state}\n`);
      return 0;
    }
    process.stderr.write('⛔ usage: deploy-yes-gate.mjs claim|settle …\n');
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
