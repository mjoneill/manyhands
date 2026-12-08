/**
 * #2301 — revoke ONE seat key, not every key the seat holds.
 *
 * `scripts/credential.mjs revoke --seat <seat>` sets revokedAt on every live credential of that seat. A seat holding two
 * keys (a runner's and an extractor's, say) could not lose one without losing both; the room's own runbook carried the
 * warning "never revoke --seat after a mint: it kills the new key as well". The by-key forms select exactly one live key
 * of the seat: `--note <text>` (the mint note, matched whole) or `--hash <prefix>` (at least 8 hex characters of the
 * stored tokenHash). `--seat` alone keeps its meaning: every live key.
 *
 *   K1  two live keys; one revoked by its note; the other still authenticates, the revoked one does not
 *   K2  revoke by tokenHash prefix; a prefix under 8 hex characters is refused and nothing is written
 *   K3  a selector matching TWO live keys is refused, naming both, and the file is byte-identical (never "the first match")
 *   K4  a selector matching no live key is refused, the file byte-identical; an already-revoked key is not a match
 *   K5  `revoke --help` names both forms and says what `--seat` alone does, with no --file needed
 *   K6  `--note` and `--hash` together are refused
 * Synthetic seats and fabricated hashes only.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hashToken, loadCredentials, resolveBearer } from '../core/credentials.mjs';

const PROJECT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'revoke-by-key-'));
after(() => fs.rmSync(DIR, { recursive: true, force: true }));
let n = 0;
const newFile = (doc) => { const f = path.join(DIR, `seat-tokens-${n++}.json`); if (doc) fs.writeFileSync(f, JSON.stringify(doc, null, 2), { mode: 0o600 }); return f; };
const script = (args, env = {}) => spawnSync('node', [path.join(PROJECT_DIR, 'scripts', 'credential.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, SCRUM_SEAT_TOKENS: '', ...env } });
const mint = (file, note) => {
  const m = script(['mint', '--seat', 'ada', '--scope', 'act', '--file', file, '--by', 'test', '--note', note]);
  assert.equal(m.status, 0, m.stderr);
  return m.stdout.trim();
};
const whoIs = (file, plain) => resolveBearer(`Bearer ${plain}`, loadCredentials(file, { warn: () => {} }), { now: new Date().toISOString() });
const later = (h) => new Date(Date.now() + h * 3600_000).toISOString();
const cred = (tokenHash, note, extra = {}) => ({ tokenHash, scope: 'act', issuedAt: later(-1), expiresAt: later(24 * 30), issuedBy: 'test', revokedAt: null, note, ...extra });

test('K1 two live keys: revoking one by its note leaves the other authenticating', () => {
  const file = newFile();
  const runner = mint(file, 'runner');
  const extractor = mint(file, 'extractor');
  const r = script(['revoke', '--seat', 'ada', '--note', 'extractor', '--file', file, '--by', 'test']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(whoIs(file, extractor).reason, 'revoked', 'the selected key is revoked');
  assert.equal(whoIs(file, runner).seat, 'ada', 'the other key of the same seat still binds');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(doc.seats.ada.credentials.length, 2, 'revocation is an event, not a deletion');
  assert.equal(doc.seats.ada.credentials.filter((c) => c.revokedAt).length, 1);
  assert.equal(doc.seats.ada.credentials.find((c) => c.revokedAt).revokedBy, 'test');
  assert.match(r.stderr, /revoked 1 credential/);
});

test('K2 a tokenHash prefix selects one key; a prefix under 8 hex characters is refused and nothing is written', () => {
  const file = newFile();
  const a = mint(file, 'same');
  const b = mint(file, 'other');
  const before = fs.readFileSync(file, 'utf8');
  const short = script(['revoke', '--seat', 'ada', '--hash', hashToken(a).slice(0, 7), '--file', file, '--by', 'test']);
  assert.notEqual(short.status, 0);
  assert.match(short.stderr, /8/);
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'a refused revoke writes nothing');
  const r = script(['revoke', '--seat', 'ada', '--hash', hashToken(a).slice(0, 12), '--file', file, '--by', 'test']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(whoIs(file, a).reason, 'revoked');
  assert.equal(whoIs(file, b).seat, 'ada');
});

test('K3 a selector matching two live keys is refused, naming both, and the file is untouched', () => {
  const h1 = 'aaaaaaaa' + '1'.repeat(56), h2 = 'aaaaaaaa' + '2'.repeat(56);
  const file = newFile({ seats: { ada: { credentials: [cred(h1, 'terminal'), cred(h2, 'terminal')] } } });
  const before = fs.readFileSync(file, 'utf8');
  for (const sel of [['--note', 'terminal'], ['--hash', 'aaaaaaaa']]) {
    const r = script(['revoke', '--seat', 'ada', ...sel, '--file', file, '--by', 'test']);
    assert.notEqual(r.status, 0, `${sel.join(' ')} must be refused`);
    assert.match(r.stderr, /2 live/, 'the refusal says how many matched');
    assert.equal((r.stderr.match(/terminal/g) || []).length >= 2, true, `both keys named: ${r.stderr}`);
    assert.equal(fs.readFileSync(file, 'utf8'), before, 'never the first match: nothing is written');
  }
});

test('K4 no live match is refused and writes nothing; an already-revoked key is not a match', () => {
  const h1 = 'bbbbbbbb' + '1'.repeat(56);
  const file = newFile({ seats: { ada: { credentials: [cred(h1, 'old', { revokedAt: later(-2) })] } } });
  const before = fs.readFileSync(file, 'utf8');
  for (const sel of [['--note', 'nope'], ['--note', 'old'], ['--hash', 'bbbbbbbb']]) {
    const r = script(['revoke', '--seat', 'ada', ...sel, '--file', file, '--by', 'test']);
    assert.notEqual(r.status, 0, `${sel.join(' ')} must be refused`);
    assert.match(r.stderr, /no live key/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  }
});

test('K5 revoke --help names both forms and what --seat alone does, without a file', () => {
  const r = script(['revoke', '--help']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--note/);
  assert.match(r.stdout, /--hash/);
  assert.match(r.stdout, /--seat <seat> --by <who>\s.*EVERY live key/s);
});

test('K7 a selector flag with no value is refused, never read as "no selector" (which would revoke EVERY key)', () => {
  const file = newFile();
  const a = mint(file, 'key-a');
  const b = mint(file, 'key-b');
  const before = fs.readFileSync(file, 'utf8');
  const shapes = [
    ['--by', 'test', '--note'],              // bare, last argument
    ['--by', 'test', '--hash'],
    ['--note', '--by', 'test'],              // the next token is another flag, not a value
    ['--hash', '--by', 'test'],
    ['--by', 'test', '--note', ''],          // present and empty
  ];
  for (const tail of shapes) {
    const r = script(['revoke', '--seat', 'ada', '--file', file, ...tail]);
    assert.notEqual(r.status, 0, `${tail.join(' ')} must be refused`);
    assert.match(r.stderr, /needs a value/, `${tail.join(' ')}: ${r.stderr}`);
    assert.equal(fs.readFileSync(file, 'utf8'), before, `${tail.join(' ')} wrote nothing`);
  }
  assert.equal(whoIs(file, a).seat, 'ada');
  assert.equal(whoIs(file, b).seat, 'ada');
});

test('K6 --note and --hash together are refused', () => {
  const file = newFile();
  const a = mint(file, 'x');
  const r = script(['revoke', '--seat', 'ada', '--note', 'x', '--hash', hashToken(a).slice(0, 8), '--file', file, '--by', 'test']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /one of/);
  assert.equal(whoIs(file, a).seat, 'ada');
});
