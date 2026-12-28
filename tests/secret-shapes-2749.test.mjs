/**
 * #2749 — ONE SECRET-SHAPES LIST FOR BOTH REDACTORS.
 *
 * Every format is assembled from separate pieces at runtime: no test file
 * holds a whole made-up key. The cases below prove each shape in both the
 * server's refused-write log and the guest loop's provider error text, pin the
 * false-positive controls and review leaks, guard against a second local list
 * in server.js, core/ and scripts/, and check the 100000-character JWT
 * adversarial input stays fast.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { SECRET_SHAPES, redactSecrets, scrubErrorText as scrubSharedError } from '../core/secret-shapes.mjs';
import { scrubErrorText as scrubGuestError } from '../core/guest-loop.mjs';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const join = (...parts) => parts.join('');
const rep = (s, n) => s.repeat(n);

const pem = () => [
  join('-----BEGIN ', 'PRIVATE ', 'KEY-----'),
  rep('M', 20),
  join('-----END ', 'PRIVATE ', 'KEY-----'),
].join('\n');

/** Each shape: runtime-built secret value + the server marker it must become. */
const SHAPES = [
  { name: 'anthropic sk-ant-', secret: () => join(['sk', 'ant'].join('-'), '-', rep('A', 24)), marker: 'sk-ant-[REDACTED]', afterUnderscore: true },
  { name: 'openrouter sk-or-v1-', secret: () => join(['sk', 'or', 'v1'].join('-'), '-', rep('B', 32)), marker: 'sk-or-[REDACTED]', afterUnderscore: true },
  { name: 'openai sk-proj-', secret: () => join(['sk', 'proj'].join('-'), '-', rep('C', 40)), marker: 'sk-proj-[REDACTED]', afterUnderscore: true },
  { name: 'openai sk-svcacct-', secret: () => join(['sk', 'svcacct'].join('-'), '-', rep('D', 40)), marker: 'sk-svcacct-[REDACTED]', afterUnderscore: true },
  { name: 'openai sk-admin-', secret: () => join(['sk', 'admin'].join('-'), '-', rep('E', 40)), marker: 'sk-admin-[REDACTED]', afterUnderscore: true },
  { name: 'openai sk- generic', secret: () => join('sk', '-', rep('F', 32)), marker: 'sk-[REDACTED]', afterUnderscore: true },
  { name: 'github classic gh[pousr]_', secret: () => join('gh', 'p_', rep('G', 24)), marker: 'gh_[REDACTED]', afterUnderscore: true },
  { name: 'github fine-grained github_pat_', secret: () => join(['github', 'pat'].join('_'), '_', rep('H', 40)), marker: 'github_pat_[REDACTED]', afterUnderscore: true },
  { name: 'slack xox[baprs]-', secret: () => join('xox', 'b-', rep('I', 12)), marker: 'xox-[REDACTED]' },
  { name: 'aws AKIA', secret: () => join('AK', 'IA', rep('J', 16)), marker: 'AKIA[REDACTED]' },
  { name: 'google AIza + 35', secret: () => join('AI', 'za', rep('K', 35)), marker: 'AIza[REDACTED]', afterUnderscore: true },
  { name: 'google GOCSPX-', secret: () => join('GOC', 'SPX', '-', rep('L', 28)), marker: 'GOCSPX-[REDACTED]', afterUnderscore: true },
  { name: 'google ya29. with dots', secret: () => join('ya', '29', '.', rep('M', 12), '.', rep('n', 18)), marker: 'ya29.[REDACTED]', afterUnderscore: true },
  { name: 'hugging face hf_', secret: () => join('hf', '_', rep('N', 32)), marker: 'hf_[REDACTED]', afterUnderscore: true },
  { name: 'nvidia nvapi-', secret: () => join('nv', 'api', '-', rep('O', 40)), marker: 'nvapi-[REDACTED]', afterUnderscore: true },
  { name: 'xai xai-', secret: () => join('xa', 'i', '-', rep('P', 40)), marker: 'xai-[REDACTED]', afterUnderscore: true },
  { name: 'telegram bot token', secret: () => join('1234', '567890', ':', rep('Q', 35)), marker: '[REDACTED-TELEGRAM]', afterUnderscore: true },
  { name: 'board mh_ token', secret: () => join('mh', '_', rep('R', 43)), marker: 'mh_[REDACTED]' },
  { name: 'jwt eyJ...', secret: () => join('ey', 'J', rep('S', 12), '.', rep('T', 12), '.', rep('U', 12)), marker: '[REDACTED-JWT]', afterUnderscore: true },
  { name: 'bearer header', secret: () => join('Bearer', ' ', rep('V', 24)), marker: '[REDACTED]' },
  { name: 'private key block', secret: pem, marker: '[REDACTED-PRIVATE-KEY]' },
];

const CONTROLS = [
  'hf_transfer',
  'hf_hub_enable_hf_transfer',
  'sk-learn',
  'xai-grok-4-fast-reasoning',
  'Bearer tokens are sent',
  '12:30',
  'card-2749',
  '#2749',
  'card #2749',
  join('0123456789abcdef'.repeat(2), '01234567'),   // 40-character commit sha
  '123e4567-e89b-12d3-a456-426614174000',           // UUID
];
const GUEST_PLAIN_CONTROLS = CONTROLS.filter((c) => c !== 'Bearer tokens are sent');

const walkCode = (relDir) => {
  const abs = path.join(ROOT, relDir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap((e) => {
    const rel = path.posix.join(relDir, e.name);
    if (e.isDirectory() && !e.isSymbolicLink()) return walkCode(rel);
    return /\.(?:mjs|cjs|js)$/.test(e.name) ? [rel] : [];
  });
};

test('#2749 guest error scrubs every shape, including each new format, with [REDACTED]', () => {
  assert.ok(SHAPES.length >= SECRET_SHAPES.length, 'every shared shape has a guest-error row');
  for (const { name, secret } of SHAPES) {
    const value = secret();
    const line = scrubGuestError(`provider echoed ${value} in the error`);
    assert.equal(line.includes(value), false, `${name}: the secret must not survive in guest error text`);
    assert.match(line, /\[REDACTED\]/, `${name}: the replacement marker must be visible`);
  }
});

test('#2749 guest error scrubs a Bearer value glued directly after an alphanumeric (no leading word boundary)', () => {
  const token = rep('V', 24);
  const glued = join('abc', 'Bear', 'er', ' ', token);
  const line = scrubGuestError(`provider echoed ${glued} in the error`);
  assert.equal(line, 'provider echoed abc[REDACTED] in the error', 'the old boundary-free Bearer match still scrubs the value with [REDACTED]');
  assert.equal(line.includes(token), false, 'the token must not survive in guest error text');

  const standalone = scrubGuestError(join('provider echoed ', 'Bear', 'er', ' ', token, ' in the error'));
  assert.equal(standalone, 'provider echoed [REDACTED] in the error', 'a standalone Bearer value keeps the same replacement');
});

test('#2749 old guest Bearer\\s+\\S+ behavior survives as an extra step after shared scrubbing', () => {
  const short = rep('v', 12);
  const line = scrubGuestError(`${join('provider echoed ', 'Bear', 'er', ' ')}${short} in the error`);
  assert.equal(line, 'provider echoed [REDACTED] in the error', 'a short Bearer value is still scrubbed by the guest-only step');
  assert.equal(line.includes(short), false, 'the short Bearer value must not survive');

  const phrase = CONTROLS.find((c) => c.startsWith('Bearer'));
  assert.equal(redactSecrets(phrase), phrase, 'the shared Bearer shape leaves the ordinary phrase alone');
  assert.equal(scrubGuestError(phrase), '[REDACTED] are sent', 'the preserved guest step still scrubs Bearer tokens as before');
  assert.equal(scrubSharedError(phrase), '[REDACTED] are sent', 'the shared implementation carries the same guest extra step');

  const shortValue = join('Bearer', ' ', rep('w', 19));
  assert.equal(redactSecrets(shortValue), shortValue, 'the shared Bearer shape needs 20 value characters');
  const longValue = join('Bearer', ' ', rep('W', 20));
  assert.equal(redactSecrets(longValue), '[REDACTED]', 'the shared Bearer shape accepts 20 value characters');
});

test('#2749 Telegram token inside its own bot URL is scrubbed', () => {
  const { secret, marker } = SHAPES.find((s) => s.name === 'telegram bot token');
  const token = secret();
  const url = join('https://api.telegram.org/', 'bot', token, '/getMe');
  assert.equal(redactSecrets(url), `https://api.telegram.org/bot${marker}/getMe`);
  const line = scrubGuestError(url);
  assert.equal(line.includes(token), false, 'the token inside the bot URL must not survive in guest error text');
  assert.match(line, /\/bot\[REDACTED\]\/getMe/);
});

test('#2749 Google ya29 token with dots is scrubbed', () => {
  const { secret, marker } = SHAPES.find((s) => s.name === 'google ya29. with dots');
  const token = secret();
  assert.ok(token.includes('.'), 'the fixture includes dots inside the token');
  assert.equal(redactSecrets(`before ${token} after`), `before ${marker} after`);
  const line = scrubGuestError(`before ${token} after`);
  assert.equal(line.includes(token), false, 'the dotted token must not survive in guest error text');
});

test('#2749 keys following underscore are scrubbed for new formats and sk-, gh, ey', () => {
  const rows = SHAPES.filter((s) => s.afterUnderscore);
  assert.ok(rows.length >= 16, 'the underscore regression covers the new formats plus sk-, gh and ey');
  for (const { name, secret, marker } of rows) {
    const value = secret();
    const glued = `prefix_${value}`;
    assert.equal(redactSecrets(glued), `prefix_${marker}`, `${name}: shared shape matches after an underscore`);
    const line = scrubGuestError(glued);
    assert.equal(line.includes(value), false, `${name}: guest scrubs after an underscore`);
    assert.match(line, /\[REDACTED\]/);
  }
});

test('#2749 shared redaction preserves the existing server replacement text', () => {
  for (const { name, secret, marker } of SHAPES) {
    const value = secret();
    const out = redactSecrets(`before ${value} after`);
    assert.equal(out, `before ${marker} after`, `${name}: ${marker}`);
  }
});

test('#2749 false-positive controls pass through the redactors unchanged', () => {
  for (const control of CONTROLS) {
    assert.equal(redactSecrets(control), control, `server/shared redactor leaves ${control} alone`);
  }
  for (const control of GUEST_PLAIN_CONTROLS) {
    assert.equal(scrubGuestError(control), control, `guest error redactor leaves ${control} alone`);
    assert.equal(scrubSharedError(control), control, `shared scrubber leaves ${control} alone`);
  }
});

test('#2749 a refused write stores every shape redacted in the event log and keeps the controls', async () => {
  const srv = await startRestServer({
    board: makeBoardFixture({
      cards: [{
        id: 'u-1', shortId: 1, title: 'one', description: 'original body', type: 'task',
        labels: [], assignees: [], column: 'backlog', order: 1,
        createdAt: new Date(0).toISOString(), relationships: {}, version: 3,
      }],
      nextShortId: 2,
    }),
  });
  try {
    const secrets = SHAPES.map(({ secret }) => secret());
    const description = ['prefix', ...secrets, ...CONTROLS, 'suffix'].join(' | ');
    const res = await fetch(`${srv.baseUrl}/api/cards/1`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description, by: 'ada', ifVersion: 1 }),   // card is at v3 → 409, payload logged
    });
    assert.equal(res.status, 409, 'stale ifVersion must be refused so the body is logged');

    const dir = srv.boardFile.replace(/\.json$/, '') + '-events';
    assert.ok(fs.existsSync(dir), 'the refusal event folder exists');
    const events = fs.readdirSync(dir).sort()
      .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    const ev = events.filter((e) => e.op === 'refused').at(-1);
    assert.ok(ev, 'a refused event was written');
    const stored = ev.request.description;

    for (const { name, secret, marker } of SHAPES) {
      const value = secret();
      assert.equal(stored.includes(value), false, `${name}: the secret must not land in the server log`);
      assert.ok(stored.includes(marker), `${name}: the log carries ${marker}`);
    }
    for (const control of CONTROLS) {
      assert.ok(stored.includes(control), `control survives in the server log: ${control}`);
    }
  } finally { await srv.stop(); }
});

test('#2749 there is one secret-shapes list and implementation across server.js, core/ and scripts/', () => {
  const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const guest = fs.readFileSync(path.join(ROOT, 'core', 'guest-loop.mjs'), 'utf8');
  const credentials = fs.readFileSync(path.join(ROOT, 'core', 'credentials.mjs'), 'utf8');
  const shared = fs.readFileSync(path.join(ROOT, 'core', 'secret-shapes.mjs'), 'utf8');

  assert.match(server, /import\s*\{\s*redactSecrets\s*\}\s*from\s*['"]\.\/core\/secret-shapes\.mjs['"]/, 'server imports redactSecrets');
  assert.doesNotMatch(server, /\bfunction\s+redactSecrets\b/, 'server.js defines no local redactSecrets implementation');
  assert.doesNotMatch(server, /\b(?:const|let|var)\s+redactSecrets\s*=/, 'server.js assigns no local redactSecrets implementation');

  assert.match(guest, /import\s*\{\s*scrubErrorText\s*\}\s*from\s*['"]\.\/secret-shapes\.mjs['"]/, 'guest-loop imports scrubErrorText');
  assert.match(guest, /export\s*\{\s*scrubErrorText\s*\}/, 'guest-loop re-exports scrubErrorText');
  assert.doesNotMatch(guest, /ERROR_SECRET_SHAPES/, 'guest-loop has no ERROR_SECRET_SHAPES list');
  assert.doesNotMatch(guest, /\bfunction\s+scrubErrorText\b/, 'guest-loop defines no local scrubErrorText implementation');
  assert.match(guest, /core\/secret-shapes\.mjs/, 'guest-loop comments name the new file');
  assert.match(credentials, /core\/secret-shapes\.mjs/, 'core/credentials.mjs comments name the new file');
  assert.doesNotMatch(credentials, /mirrored by server\.js SECRET_SHAPES/, 'credentials comment no longer names server.js');

  assert.match(shared, /export\s+const\s+SECRET_SHAPES\s*=\s*\[/, 'core/secret-shapes.mjs holds the one exported list');
  assert.match(shared, /export\s+function\s+redactSecrets\b/, 'redactSecrets lives in core/secret-shapes.mjs');
  assert.match(shared, /export\s+function\s+scrubErrorText\b/, 'scrubErrorText lives in core/secret-shapes.mjs');

  const codeFiles = ['server.js', ...walkCode('core'), ...walkCode('scripts')];
  assert.ok(codeFiles.includes('server.js') && codeFiles.includes('core/guest-loop.mjs') && codeFiles.includes('core/credentials.mjs'), 'the scan inspects server.js, core/ and scripts/');
  const definitions = [];
  const implementations = [];
  const copiedShapes = [];
  for (const rel of codeFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const m of src.matchAll(/(?:const|let|var|function)\s+(?:SECRET_SHAPES|ERROR_SECRET_SHAPES)\b/g)) {
      if (rel !== 'core/secret-shapes.mjs') definitions.push(`${rel}: ${m[0]}`);
    }
    if (rel !== 'core/secret-shapes.mjs') {
      for (const m of src.matchAll(/\bfunction\s+(?:redactSecrets|scrubErrorText)\b/g)) {
        implementations.push(`${rel}: ${m[0]}`);
      }
      for (const m of src.matchAll(/\b(?:const|let|var)\s+(?:redactSecrets|scrubErrorText)\s*=\s*(?:function|\([^)]*\)\s*=>|[A-Za-z_$])/g)) {
        implementations.push(`${rel}: ${m[0]}`);
      }
      for (const [re] of SECRET_SHAPES) {
        if (rel === 'core/credentials.mjs' && re.source.includes('mh_')) continue;   // TOKEN_SHAPE's single-shape mirror, named in the comment
        if (src.includes(re.source)) copiedShapes.push(`${rel}: ${re.source}`);
      }
    }
  }
  assert.deepEqual(definitions, [], `no second SECRET_SHAPES list in server.js, core/ or scripts/ (${definitions.join('; ')})`);
  assert.deepEqual(implementations, [], `redactSecrets and scrubErrorText are implemented only in core/secret-shapes.mjs (${implementations.join('; ')})`);
  assert.deepEqual(copiedShapes, [], `no copied shape regex in server.js, core/ or scripts/ (${copiedShapes.join('; ')})`);

  const allDefinitions = codeFiles
    .map((rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8'))
    .join('\n')
    .match(/export\s+const\s+SECRET_SHAPES\s*=\s*\[/g) || [];
  assert.equal(allDefinitions.length, 1, `exactly one exported SECRET_SHAPES definition across server.js, core/ and scripts/ (got ${allDefinitions.length})`);
});

test('#2749 100000-character ey-ey adversarial input is redacted quickly by both paths', () => {
  const text = join(rep('ey-', 33333), 'e');
  assert.equal(text.length, 100000, 'the adversarial fixture is exactly 100000 characters');
  assert.equal(text.includes('ey' + 'J'), false, 'the fixture is ey-ey shaped, not a real JWT prefix');

  const t0 = performance.now();
  const serverOut = redactSecrets(text);
  const serverMs = performance.now() - t0;

  const t1 = performance.now();
  const guestOut = scrubGuestError(text);
  const guestMs = performance.now() - t1;

  assert.equal(serverOut, text, 'the ey-ey input is not a JWT and is left unchanged');
  assert.equal(guestOut, text.slice(0, 120), 'the ey-ey input is not a JWT and the guest cap still applies');
  assert.ok(serverMs < 1000, `redactSecrets took ${serverMs.toFixed(1)}ms for 100000 ey-ey chars`);
  assert.ok(guestMs < 1000, `scrubErrorText took ${guestMs.toFixed(1)}ms for 100000 ey-ey chars`);
});

test('#2749 100000-character input is redacted quickly by both paths', () => {
  const secret = SHAPES.find((s) => s.name === 'openai sk-proj-').secret();
  const text = join(secret, ' ', rep('a', 100000 - secret.length - 1));
  assert.equal(text.length, 100000, 'the performance fixture is exactly 100000 characters');

  const t0 = performance.now();
  const serverOut = redactSecrets(text);
  const serverMs = performance.now() - t0;

  const t1 = performance.now();
  const guestOut = scrubGuestError(text);
  const guestMs = performance.now() - t1;

  assert.equal(serverOut.includes(secret), false, 'the server redactor still catches the secret in 100k text');
  assert.equal(guestOut.includes(secret), false, 'the guest scrubber still catches the secret in 100k text');
  assert.match(serverOut, /sk-proj-\[REDACTED\]/);
  assert.match(guestOut, /^\[REDACTED\]/);
  assert.ok(serverMs < 1000, `redactSecrets took ${serverMs.toFixed(1)}ms for 100000 chars`);
  assert.ok(guestMs < 1000, `scrubErrorText took ${guestMs.toFixed(1)}ms for 100000 chars`);
});
