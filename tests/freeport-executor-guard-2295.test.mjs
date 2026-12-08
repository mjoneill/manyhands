/**
 * #2295 — the standing guard: no test file reserves a port with freePort(), releases it, and then hands that number to a
 * spawned process's `--port`. Between the release and the child's bind anything can take the port, and under suite
 * concurrency something did: CI run 48026318329 on 171f4a43 failed with `OSError: [Errno 98] Address already in use` in
 * the graph executor's server_bind. The fix is `--port 0` and the port read back from the ready line, as the shared
 * executor helper in tests/helpers/ already does. (Its file name is not spelled out here: suite-watch's T14 reads that name
 * as "this file starts an executor", and this one starts none.)
 *
 *   F1  the scan over tests/ finds no such site, except the files ALLOWED below, and each allowed file still carries the
 *       EADDRINUSE retry that is its reason (an allowance whose reason was deleted is a finding)
 *   F2  CONTROL (so F1 can fail): the scan flags a freePort() result passed as `'--port', String(x)`, as a template
 *       `--port ${x}`, and spares a port that came from a ready line
 *
 * THE LIMITS: this is a lexical guard, not a proof. It follows a name assigned from `await freePort()` within one file;
 * it does not see a port passed through another variable, a helper in another file, or an env URL built from freePort()
 * (the server-owned trial executor binds the port in SCRUM_GRAPH_EXECUTOR_URL, a production path this card left alone).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS = path.join(ROOT, 'tests');

// A file may hand a freePort() number to --port only when the port is CHOSEN on purpose and the file retries on EADDRINUSE.
const ALLOWED = {
  'tests/record-files-restore-1648.test.mjs': 'the restore contract is a `next` line runnable verbatim with the --port it was given (1024-65535, port 0 refused); the row retries on EADDRINUSE',
};
const RETRY = /EADDRINUSE/;

const FREE = 'free' + 'Port';   // spelled in two parts so this file's own text is not a site
/** The sites in one file's text: [{ line, name }] where a name assigned from `await freePort()` reaches a `--port`. */
function freePortSites(text) {
  const names = new Set([...text.matchAll(new RegExp(`(?:const|let|var)\\s+(\\w+)\\s*=\\s*await\\s+${FREE}\\(\\)`, 'g'))].map((m) => m[1]));
  const out = [];
  const lines = text.split('\n');
  for (const name of names) {
    const asArg = new RegExp(`['"]--port['"]\\s*,\\s*String\\(\\s*${name}\\s*\\)`);
    const inTemplate = new RegExp(`--port[ =]\\$\\{\\s*${name}\\s*\\}`);
    lines.forEach((l, i) => { if (asArg.test(l) || inTemplate.test(l)) out.push({ line: i + 1, name }); });
  }
  return out;
}

test('#2295 F1 no test file hands a released freePort() port to a spawned --port, except the allowed, whose retry is still there', () => {
  const files = fs.readdirSync(TESTS).filter((f) => f.endsWith('.mjs')).map((f) => `tests/${f}`);
  assert.ok(files.length > 100, `the scan reads the real tests/ (got ${files.length} files)`);
  const found = [];
  for (const rel of files) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const sites = freePortSites(text);
    if (!sites.length) continue;
    if (ALLOWED[rel]) { assert.match(text, RETRY, `${rel} is allowed because it retries on EADDRINUSE (${ALLOWED[rel]}), and that retry is gone`); continue; }
    for (const s of sites) found.push(`${rel}:${s.line} (${s.name})`);
  }
  assert.deepEqual(found, [], `a freePort() port handed to --port can be taken before the child binds it; bind --port 0 and read the ready line (the shared executor helper in tests/helpers/), or retry on EADDRINUSE and add the file to ALLOWED with why`);
  for (const rel of Object.keys(ALLOWED)) assert.ok(files.includes(rel), `an allowance names a file that is gone: ${rel}`);
});

test('#2295 F2 CONTROL: the scan flags a released port passed as an argument or in a template, and spares a ready-line port', () => {
  const fp = `${FREE}()`;
  const bad1 = `const port = await ${fp};\nspawn(PY, [EXEC, '--port', String(port)]);`;
  const bad2 = `let p = await ${fp};\nexec(\`python executor.py --port \${p} --store s\`);`;
  const good = `const { proc, port } = await spawnExecutor(['--port', '0']);\nfetch(\`http://127.0.0.1:\${port}\`);`;
  const unrelated = `const port = await ${fp};\nconst url = \`http://127.0.0.1:\${port}\`;`;
  assert.deepEqual(freePortSites(bad1), [{ line: 2, name: 'port' }]);
  assert.deepEqual(freePortSites(bad2), [{ line: 2, name: 'p' }]);
  assert.deepEqual(freePortSites(good), []);
  assert.deepEqual(freePortSites(unrelated), [], 'a freePort() number used only as an address nothing binds is out of this guard');
});
