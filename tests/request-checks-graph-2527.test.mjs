/**
 * #2527 — /api/graph's pre-run checks (prepareGraphQuery) find SERVICE the way the engine does, and refuse a query too
 * deep for the parser, before it runs.
 *   G1  every SERVICE case in the shared corpus is refused SERVICE_REFUSED: the two rewordings that passed the old regex
 *       (`FILTER(1 < 2) SERVICE`, a quote inside a `#` comment) included
 *   G2  CONTROL: every corpus case that only MENTIONS service gets past the SERVICE check
 *   G3  a query nested past the limit is refused QUERY_TOO_DEEP before it runs; one well inside it is not
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareGraphQuery } from '../core/graph-replica.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CASES = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'sparql-scan-cases.json'), 'utf8'));
const codeOf = (q) => { try { prepareGraphQuery(q, { limit: 5 }); return null; } catch (e) { return e.code ?? e.message; } };

test('#2527 G1 — every SERVICE spelling in the corpus is refused', () => {
  const missed = CASES.service.filter(([, w]) => w).map(([q]) => q).filter((q) => codeOf(q) !== 'SERVICE_REFUSED');
  assert.deepEqual(missed, []);
});

test('#2527 G2 — CONTROL: a query that only mentions service is not refused as SERVICE', () => {
  const wrongly = CASES.service.filter(([, w]) => !w).map(([q]) => q).filter((q) => codeOf(q) === 'SERVICE_REFUSED');
  assert.deepEqual(wrongly, []);
});

test('#2527 G3 — too deep is refused before it runs; well inside the limit is not', () => {
  assert.equal(codeOf(`ASK { ${'{'.repeat(2000)}${'}'.repeat(2000)} }`), 'QUERY_TOO_DEEP');
  assert.notEqual(codeOf(`ASK { ${'{'.repeat(50)}${'}'.repeat(50)} }`), 'QUERY_TOO_DEEP');
});
