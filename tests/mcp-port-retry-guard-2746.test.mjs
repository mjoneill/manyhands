/**
 * #2746 — the standing guard: no test file chooses the MCP port up front with `await freePort()` and hands it to
 * `startMcpServer({ port })` outside a `retryOnPortContention(...)` attempt. REST needs MCP's notify URL before MCP exists,
 * so the port is chosen first; between the choice and MCP's bind another test's server can take it, and the harness never
 * retries a port the caller chose (#1140). CI run 52150551681 on 9796e9e4 went red that way (`#2530 item 2 K3`), and nine
 * files did it, two of them written six weeks after the helper existed (#1796). The fix is to make the whole start the
 * retry unit: `retryOnPortContention` (or `startPair` for a plain pair), both in tests/helpers/harness.mjs.
 *
 *   G1  the scan over tests/ finds no such site
 *   G2  CONTROL (so G1 can fail): the scan flags a bare start, flags the unwrapped one of two starts in one file, spares a
 *       start whose port is chosen inside the retry's attempt, and spares a port that did not come from freePort()
 *
 * THE LIMITS: a lexical guard, not a proof. It follows a name assigned from `await freePort()` in one file to a
 * `startMcpServer({ ... port: name ... })` (or the shorthand `port` for a name `port`), and counts the site as covered only
 * when the assignment sits inside the parentheses of a `retryOnPortContention(` call. It does not see a port passed through
 * another variable or a helper in another file.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS = path.join(ROOT, 'tests');
const FREE = 'free' + 'Port';                  // spelled in parts, so this file's own text is not a site
const RETRY = 'retryOn' + 'PortContention';
const START = 'start' + 'McpServer';

/** [start, end) of each `retryOnPortContention( ... )` call, by matching its parentheses (strings and templates skipped). */
function retrySpans(text) {
  const spans = [];
  for (const m of text.matchAll(new RegExp(`\\b${RETRY}\\(`, 'g'))) {
    let depth = 0; let i = m.index + m[0].length - 1; let quote = null;
    for (; i < text.length; i++) {
      const c = text[i];
      if (quote) { if (c === '\\') i++; else if (c === quote) quote = null; continue; }
      if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
      if (c === '(') depth++;
      else if (c === ')' && --depth === 0) break;
    }
    spans.push([m.index, i]);
  }
  return spans;
}

/** The unwrapped sites in one file's text: [{ line, name }]. */
export function unwrappedSites(text) {
  const spans = retrySpans(text);
  const inside = (at) => spans.some(([a, b]) => at > a && at < b);
  const out = [];
  for (const m of text.matchAll(new RegExp(`(?:const|let|var)\\s+(\\w+)\\s*=\\s*await\\s+${FREE}\\(\\)`, 'g'))) {
    const name = m[1];
    const use = new RegExp(`${START}\\(\\{[^}]*?\\bport\\s*:\\s*${name}\\b` + (name === 'port' ? `|${START}\\(\\{[^}]*?(?:[{,]\\s*)port\\s*[,}]` : ''));
    if (!use.test(text)) continue;
    if (!inside(m.index)) out.push({ line: text.slice(0, m.index).split('\n').length, name });
  }
  return out;
}

test('#2746 G1 no test file starts MCP on a port chosen up front outside a retryOnPortContention attempt', () => {
  const found = [];
  for (const f of fs.readdirSync(TESTS).filter((n) => n.endsWith('.mjs')).sort()) {
    for (const s of unwrappedSites(fs.readFileSync(path.join(TESTS, f), 'utf8'))) found.push(`tests/${f}:${s.line} (${s.name})`);
  }
  assert.deepEqual(found, [], `these choose the MCP port with ${FREE}() and start MCP on it with no retry: another test can take the port `
    + `between the choice and the bind, and the harness never retries a port the caller chose. Make the whole start one attempt of `
    + `${RETRY}() (tests/helpers/harness.mjs, #1796), stopping what the attempt started when it throws, or use startPair() for a plain `
    + `REST+MCP pair:\n  ${found.join('\n  ')}`);
});

test('#2746 G2 CONTROL: the scan flags a bare start and the unwrapped one of two, and spares a wrapped one', () => {
  const bare = `const mcpPort = await ${FREE}();\nconst rest = await startRestServer({});\nconst mcp = await ${START}({ port: mcpPort, restApiBase: rest.baseUrl });\n`;
  assert.deepEqual(unwrappedSites(bare), [{ line: 1, name: 'mcpPort' }]);
  const short = `const port = await ${FREE}();\nconst mcp = await ${START}({ restApiBase: 'x', port });\n`;
  assert.deepEqual(unwrappedSites(short), [{ line: 1, name: 'port' }], 'the shorthand `port` is a site');
  const wrapped = `const { rest, mcp } = await ${RETRY}(async () => {\n  log(')'); const mcpPort = await ${FREE}();\n  const r = await startRestServer({ note: 'x' });\n`
    + `  try { return { rest: r, mcp: await ${START}({ port: mcpPort, restApiBase: r.baseUrl }) }; } catch (e) { await r.stop(); throw e; }\n});\n`;
  assert.deepEqual(unwrappedSites(wrapped), [], 'a port chosen inside the attempt is covered (a ")" in a string does not end it)');
  const two = wrapped + bare.replace(/mcpPort/g, 'otherPort');
  assert.deepEqual(unwrappedSites(two), [{ line: 6, name: 'otherPort' }], 'one wrapped start does not cover another');
  const after = `const p = await ${FREE}();\nawait ${RETRY}(async () => 1);\nawait ${START}({ port: p });\n`;
  assert.deepEqual(unwrappedSites(after), [{ line: 1, name: 'p' }], 'a retry elsewhere in the file does not cover a port chosen outside it');
  assert.deepEqual(unwrappedSites(`const mcp = await ${START}({ restApiBase: \`http://127.0.0.1:\${rest.address().port}\` });\n`), [], 'a .port read is not a chosen port');
  const notMcp = `const restPort = await ${FREE}();\nconst rest = await startRestServer({ port: restPort });\n`;
  assert.deepEqual(unwrappedSites(notMcp), [], 'a REST port alone is not this guard\'s site');
});
