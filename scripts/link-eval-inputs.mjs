#!/usr/bin/env node
/**
 * #2418 — write the scorer's inputs for one stored reading (read-only: GETs only, nothing written to the board).
 *
 *   node scripts/link-eval-inputs.mjs --reading <run-…> --out <dir> [--api http://127.0.0.1:3141] [--bm25-min-score N]
 *
 * Writes into <dir>:
 *   key-template.json   every claim with [] plus its gist and quote, no proposal and no candidate, and the sha256 of
 *                       candidates.json: hand this to each keyer (D2)
 *   candidates.json     D3's frozen candidate set, BM25 top-N per claim: for the scorer's --candidates ONLY. A keyer
 *                       who opens it is no longer blind.
 *   run-proposer.json   what the proposer showed, for --run
 *   claims.json         claim texts, the BM25 baseline's input
 *   run-bm25.json       only with --bm25-min-score: BM25 over every card's title and description, for --baseline (D7).
 *                       The threshold is config: tune it on the tuning source and commit it before scoring (D1).
 * Then: node scripts/score-link-proposer.mjs --keys <a> <b> --candidates candidates.json --adjudication <adj> --run run-proposer.json --baseline run-bm25.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { readingToEvalInputs } from '../core/link-eval-export.mjs';
import { bm25Run, bm25Candidates } from '../core/link-baseline.mjs';
import { CANDIDATES_N } from '../core/link-scoring.mjs';
import { freezeCandidates } from '../core/link-eval-export.mjs';

function args(argv) {
  const o = { api: process.env.SCRUM_BOARD_API || 'http://127.0.0.1:3141' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--reading') o.reading = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--api') o.api = argv[++i];
    else if (a === '--bm25-min-score') o.minScore = Number(argv[++i]);
    else throw new Error(`unknown argument ${a}`);
  }
  if (!/^run-[0-9a-f-]{36}$/.test(o.reading ?? '')) throw new Error('--reading needs a run id (run-<uuid>)');
  if (!o.out) throw new Error('--out needs a directory');
  if (o.minScore !== undefined && !Number.isFinite(o.minScore)) throw new Error('--bm25-min-score needs a number');
  return o;
}
async function getJSON(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`GET ${url} → ${r.status} ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
const write = (dir, name, obj) => { const p = path.join(dir, name); fs.writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`); return p; };

try {
  const o = args(process.argv.slice(2));
  fs.mkdirSync(o.out, { recursive: true });
  const reading = await getJSON(`${o.api}/api/readings/${o.reading}`);
  const { run, keyTemplate, claims } = readingToEvalInputs(reading);
  const board = await getJSON(`${o.api}/api/cards?limit=all&fields=title,description`);
  const cards = (board.cards ?? board).filter((c) => Number.isInteger(c.shortId)).map((c) => ({ shortId: c.shortId, text: `${c.title ?? ''}\n${c.description ?? ''}` }));
  const frozen = freezeCandidates(keyTemplate, bm25Candidates({ source: claims.source, claims: claims.claims, cards, n: CANDIDATES_N }));
  const cPath = path.join(o.out, 'candidates.json'); fs.writeFileSync(cPath, frozen.bytes);
  const wrote = [write(o.out, 'key-template.json', frozen.template), cPath, write(o.out, 'run-proposer.json', run), write(o.out, 'claims.json', claims)];
  if (o.minScore !== undefined) {
    wrote.push(write(o.out, 'run-bm25.json', bm25Run({ source: claims.source, claims: claims.claims, cards, minScore: o.minScore })));
  }
  process.stdout.write(`${claims.claims.length} claims, ${run.shown.length} proposer links; candidates N = ${CANDIDATES_N}, sha256 ${frozen.sha256}\n${wrote.join('\n')}\n`);
} catch (e) { process.stderr.write(`⛔ ${e.message}\n`); process.exit(2); }
