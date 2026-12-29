/**
 * Test harness for server-side tests (#105).
 *
 * Spawns server.js and mcp-server.mjs as isolated child processes on free
 * ports, each pointed at a throwaway board-data file. Because each test run
 * gets its own ports + data file, these tests do NOT touch the live :3141 /
 * :3001 servers or the real board-data.json — no need to stop them first.
 * (#619 — the old note here said the BROWSER suite still needs the live server
 * stopped. That is stale and it cost real work: a seat declined to run 299
 * passing tests and shipped "verified by reasoning, not by test" instead.
 * run-tests.js loads index.html over `file://` with no server at all, and
 * Chromium refuses fetch in that sandbox, so the race it warned about cannot
 * occur. Read run-tests.js before believing otherwise.)
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// #2530 — every model call checks this machine's model address list. Tests (and the runners they spawn, which inherit
// this environment) use the test list unless a test sets its own; the real list is never read by a test.
export const TEST_MODEL_ADDRESSES = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'fixtures', 'model-addresses-test.json');
process.env.SCRUM_MODEL_ADDRESSES_FILE ??= TEST_MODEL_ADDRESSES;
import { fileURLToPath } from 'node:url';
import { lookAtChrome } from './chrome-launch-record.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_DIR = path.resolve(__dirname, '..', '..');

/**
 * #1140 — the child already knows the port was taken. Both servers detect
 * EADDRINUSE, print it, and exit 1 (server.js:6348, mcp-server.mjs:3007).
 */
const PORT_IN_USE = /already in use|EADDRINUSE/i;

/**
 * How many ports to try when WE picked the number. Four, because the window is
 * microseconds wide and losing it twice in a row is already improbable; the
 * bound exists so a genuinely wedged machine fails instead of looping.
 */
const START_ATTEMPTS = 4;

/** Ask the OS for a free TCP port on the loopback interface. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Poll an HTTP URL until it responds (any status) or the timeout elapses. */
export async function waitForHttp(url, timeoutMs = 8000, { expectHeader } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    // ⚠️ The signal is what makes `timeoutMs` mean anything. The loop condition
    // is only evaluated BETWEEN attempts, so an unbounded `await fetch(url)`
    // against a peer that accepts the connection and never answers sits inside
    // this try for undici's full header timeout — measured at 301.0s on
    // node v22.23.1, against a stated bound of 8s. Bounding each attempt by the
    // time actually left is the difference between a timeout and a comment.
    // (A REFUSED connection was always fast and loud; only connect-and-hang
    // defeated the old shape, which is why it never showed up as a failure.)
    const remaining = Math.max(1, deadline - Date.now());
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(remaining) });
      // #1259 — "a server answered" is not "MY server answered". freePort()
      // hands the number back unheld (#1140), so the process listening here may
      // be another worker's. Its 200 has the right shape and the wrong board,
      // and every read the test then makes is answered by a stranger. When the
      // caller says which instance it is waiting for, anything else is a
      // failure NOW — not a reason to keep polling, and not a success.
      if (expectHeader) {
        const [name, want] = expectHeader;
        const got = res.headers.get(name);
        if (got !== want) {
          const err = new Error(`${url} was answered by a server I did not start (#1259): ${name}=${got ?? '<absent>'}, expected ${want}`);
          err.stranger = true;
          throw err;
        }
      }
      return;
    } catch (e) {
      if (e.stranger) throw e;
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, Math.min(50, Math.max(0, deadline - Date.now()))));
  }
  throw new Error(`timed out waiting for ${url}: ${lastErr?.message ?? 'unknown'}`);
}

/** A minimal but valid board document. Override any field via `overrides`. */
export function makeBoardFixture(overrides = {}) {
  return {
    cards: [],
    columns: [
      { id: 'backlog', name: 'Backlog', order: 0 },
      { id: 'planned', name: 'Planned', order: 1 },
      { id: 'in-progress', name: 'In Progress', order: 2 },
      { id: 'done', name: 'Done', order: 3 },
    ],
    conversations: [],
    nextShortId: 1,
    lastUpdated: null,
    ...overrides,
  };
}

/**
 * Resolve when the URL answers, or reject AS SOON AS the child dies.
 *
 * #1140 — the old code only awaited the URL, so a child that exited instantly
 * with "Port N is already in use" still cost the full 8 s waitForHttp deadline
 * and was then reported as a TIMEOUT. Measured in CI (run 33667372290, attempt
 * 1): `duration_ms: 8006.9`, headline "timed out waiting for
 * http://127.0.0.1:32985/api/board", with the real cause two lines down in
 * stderr. The room read a starved runner off that headline for an evening.
 */
function waitForHttpOrExit(url, proc, timeoutMs = 8000, opts = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, v) => { if (!settled) { settled = true; fn(v); } };
    proc.once('exit', (code, signal) =>
      finish(reject, new Error(`process exited (code ${code}, signal ${signal}) before answering ${url}`)));
    waitForHttp(url, timeoutMs, opts).then(() => finish(resolve), (e) => finish(reject, e));
  });
}

/**
 * #1140 — start a child on a port, treating "the port was taken" as the
 * distinct, RECOVERABLE outcome it is.
 *
 * ⚠️ THE RETRY IS SCOPED TO PORTS WE CHOSE. When the harness allocated the
 * number, nobody asked for it — it is an implementation detail and losing the
 * race should cost a retry, not a run. When the CALLER passed a port, they
 * meant that port: stranger-second-instance asserts on WHICH board an adapter
 * attaches to, and silently moving it would make that question untestable. So
 * an explicit port gets exactly one attempt and a refusal that names the
 * conflict.
 */
async function startOnPort({ port: explicitPort, allocatePort = freePort, readyPath, label, spawnOnce, readyTimeoutMs = 8000 }) {
  const attempts = explicitPort == null ? START_ATTEMPTS : 1;
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    const port = explicitPort ?? (await allocatePort());
    // #1259 — one nonce per ATTEMPT, handed to the child as SCRUM_INSTANCE_ID
    // and echoed back as X-Scrum-Instance. Readiness means THAT answer, not any
    // answer: a stranger on the port used to satisfy the poll before our child
    // reached bind(), the #1140 retry (which lives in this catch) never armed,
    // and the test read the stranger's board as a clean 200.
    const nonce = randomUUID();
    const started = spawnOnce(port, nonce);
    const { proc, stderr } = started;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      await waitForHttpOrExit(`${baseUrl}${readyPath}`, proc, readyTimeoutMs, { expectHeader: ['x-scrum-instance', nonce] });
      return { ...started, port, baseUrl };
    } catch (e) {
      proc.kill('SIGKILL');
      const text = stderr.join('');
      const stranger = e.stranger === true;
      const contended = stranger || PORT_IN_USE.test(text);
      const why = stranger
        ? `port ${port} was answered by a server I did not start (#1259)`
        : `port ${port} is already in use`;
      lastErr = contended
        ? new Error(
            `${label} failed to start: ${why} — lost the allocation race (#1140)`
            + `${explicitPort == null ? `, attempt ${i + 1}/${attempts}` : ' (port was requested explicitly, so it is not retried)'}`
            + `\nstderr: ${text}`)
        : new Error(`${label} failed to start: ${e.message}\nstderr: ${text}`);
      if (contended && explicitPort == null) continue;
      throw lastErr;
    }
  }
  throw lastErr;
}

/**
 * #1833 — spawn `node server.js` (or another entry) with YOUR env, on a port the
 * harness allocates, through the same #1140/#1259 path startRestServer uses: one
 * instance nonce per attempt, readiness = OUR child answered, and a stranger on
 * the port costs a retry on a fresh port instead of failing the test.
 *
 * Twenty test files had hand-rolled this as freePort() + spawn + waitForHttp with
 * the instance check and NO retry, so #1259 detected the lost race correctly and
 * the test failed anyway (PR #161, 2026-11-07, post-seq-1592-handlers row H).
 *
 *   env:  an object, or (port) => object when a path in it depends on the port.
 *         SCRUM_PORT and SCRUM_INSTANCE_ID are set by the helper and override it.
 * Returns { proc, port, baseUrl, stderr(), stop() }.
 */
export async function spawnBoardServer({ env = {}, args = ['server.js'], cwd = PROJECT_DIR, readyPath = '/api/board', allocatePort, label = 'board server', readyTimeoutMs = 8000 } = {}) {
  const started = await startOnPort({
    allocatePort, readyPath, label, readyTimeoutMs,
    spawnOnce: (port, nonce) => {
      const base = typeof env === 'function' ? env(port) : env;
      const proc = spawn(process.execPath, args, {
        cwd, env: { ...base, SCRUM_PORT: String(port), SCRUM_INSTANCE_ID: nonce }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stderr = [];
      proc.stderr.on('data', (d) => stderr.push(String(d)));
      proc.stdout.on('data', () => {});
      return { proc, stderr };
    },
  });
  const { proc, stderr, port, baseUrl } = started;
  return { proc, port, baseUrl, stderr: () => stderr.join(''), stop: () => { try { proc.kill('SIGKILL'); } catch { /* gone */ } } };
}

/**
 * #1796 — retry a test's WHOLE start when a port it chose UP FRONT was taken before its server bound it.
 *
 * The harness retries an unspecified port (#1140) and a REST+MCP pair (#1377), and deliberately never retries an EXPLICIT port inside
 * one start: the caller chose it. A test that must choose a port first (REST needs the MCP's notify URL before the MCP exists) owns
 * the whole sequence, so the only honest retry is the sequence: stop what the attempt started, choose fresh ports, go again. That is
 * `startPair`'s rule, made available to a caller that is not a pair (`#1396 s2` died on CI with no retry, 2026-10-27).
 *
 * `attemptFn(attempt)` must clean up after ITSELF when it throws (try/finally, or a helper that does, like `withBrowserServer`): this
 * only decides whether to run it again. It retries ONLY the harness's own contention error (PORT_CONTENDED, the text `startOnPort`
 * emits); any other failure, an assertion above all, is rethrown at once and unchanged. Bounded by START_ATTEMPTS.
 */
export const PORT_CONTENDED = /lost the allocation race/;
export async function retryOnPortContention(attemptFn, { attempts = START_ATTEMPTS } = {}) {
  // a bound below one would run nothing and leave no failure to report: refuse it rather than throw on a null below
  if (!Number.isInteger(attempts) || attempts < 1) throw new RangeError(`retryOnPortContention: attempts must be an integer of at least 1, got ${attempts}`);
  let last = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try { return await attemptFn(attempt); } catch (e) {
      if (!PORT_CONTENDED.test(String(e && e.message))) throw e;
      last = e;
    }
  }
  throw new Error(`${last.message}\n— attempt ${attempts}/${attempts}: a port chosen up front was taken before its server bound it (#1796)`);
}

/**
 * Start an isolated REST server (server.js) on a free port with a temp board
 * file. Returns { baseUrl, boardFile, readBoardFile, stop }.
 */
// #1672 — a board directory is kept after stop() on purpose (tests read server artifacts from it afterwards, see
// stop() below), so it is removed when this test file's PROCESS exits, after every test in the file is done with it.
// Synchronous, because 'exit' handlers cannot wait. The suite runner's own folder is the backstop for a killed process.
const boardDirsToRemove = new Set();
function ownBoardDirAtExit(dir) {
  if (boardDirsToRemove.size === 0) {
    process.once('exit', () => { for (const d of boardDirsToRemove) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });
  }
  boardDirsToRemove.add(dir);
}

// #2529 — `projectDir` runs server.js from ANOTHER tree (a scratch copy with one line mutated), so a test can show what a
// defence does when the code in front of it is broken. Default: this checkout.
export async function startRestServer({ board, boardFile: sharedBoardFile, staticDir, port, mcpNotifyUrl = '', env: extraEnv, allocatePort, channelConfigFile, projectDir } = {}) {
  const explicitPort = port;
  // #988 — the board file gets its OWN directory, not a bare file in the shared
  // tmpdir. server.js derives sibling paths from `dirname(SCRUM_BOARD_FILE)`
  // (`graph-query-log.jsonl` today), so a board file sitting directly in
  // os.tmpdir() makes those siblings GLOBAL: one append-only log shared by every
  // test, every worker, and every run this machine has ever done. Measured
  // 2026-08-23: 400 entries, 318 of them from queries that declared no seat, and
  // the oldest one is what `entries[0]` resolves to — so a per-test assertion
  // about "the first query I made" silently read a stranger's query from an
  // earlier run. Isolating the DIRECTORY fixes the whole class, not just the log.
  // #1200 — `boardFile` lets a SECOND server share a first one's board file
  // (two boards up on one store: the roster-as-a-query acceptance). Only an
  // explicit path from a previous startRestServer() is honoured; the default
  // is still a fresh isolated directory.
  let boardFile = sharedBoardFile;
  if (!boardFile) {
    const boardDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrum-test-board-'));
    ownBoardDirAtExit(boardDir);
    boardFile = path.join(boardDir, 'board.json');
    fs.writeFileSync(boardFile, JSON.stringify(board ?? makeBoardFixture(), null, 2));
  }

  // Isolated attachments dir so #113 uploads in tests never touch the real attachments/.
  const attachmentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrum-test-attach-'));

  // Isolated channel-config file (#263) so config-API tests never touch the real one.
  // #1784 — a caller may name the file, to keep ONE channel-config file across restarts (the import-once rows); the caller
  // then owns it, so stop() and a refused start leave it alone. Default unchanged: a fresh throwaway path per server.
  const ownConfigFile = !channelConfigFile;
  const configFile = channelConfigFile || path.join(
    os.tmpdir(),
    `scrum-test-chan-cfg-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
  );

  // extraEnv first, then the isolation vars LAST so a test can never accidentally
  // override the throwaway board file / attachments dir and pollute real state.
  const env = {
    ...process.env,
    SCRUM_BACKUP_WATCH_DIR: 'off',   // #2539: a scratch server has no backups to watch; a test of the check sets its own folder
    // #2530: a scratch server never reads this machine's real model address list: it gets the test list (stand-ins on
    // this machine, keyless). A test of the list itself sets its own.
    SCRUM_MODEL_ADDRESSES_FILE: TEST_MODEL_ADDRESSES,
    ...(extraEnv || {}),
    SCRUM_BOARD_FILE: boardFile,
    SCRUM_ATTACHMENTS_DIR: attachmentsDir,
    SCRUM_CHANNEL_CONFIG_FILE: configFile,
  };
  if (staticDir) env.SCRUM_STATIC_DIR = staticDir;
  // #218 — notify is OFF by default (''  disables it in server.js), set LAST so it
  // overrides any inherited SCRUM_MCP_NOTIFY_URL. A test run can therefore never
  // leak nudges to the live MCP/channel (the #203 footgun). Opt in by passing
  // mcpNotifyUrl explicitly (channel.test.mjs does, to test the notify path).
  env.SCRUM_MCP_NOTIFY_URL = mcpNotifyUrl;

  // #1140 — SCRUM_PORT is set per ATTEMPT, after the isolation vars, so a retry
  // moves the port and nothing else. The isolation guarantee above is unchanged:
  // a caller's extraEnv still cannot reach the board file or the attachments dir.
  // #1672's leak ratchet: a REFUSED start (a boot gate, a hold, a missing allocator) throws before any stop() exists, so
  // the attachments dir and channel config made above are removed here, or every refused start leaks them
  const cleanupOnRefusal = () => {
    try { fs.rmSync(attachmentsDir, { recursive: true, force: true }); } catch { /* already gone */ }
    if (ownConfigFile) { try { fs.unlinkSync(configFile); } catch { /* never written */ } }
  };
  const { proc, stderr, stdout, baseUrl } = await startOnPort({
    port: explicitPort,
    allocatePort,
    readyPath: '/api/board',
    label: 'REST server',
    spawnOnce(p, nonce) {
      const child = spawn('node', ['server.js'], {
        cwd: projectDir || PROJECT_DIR,
        env: { ...env, SCRUM_PORT: String(p), SCRUM_INSTANCE_ID: nonce },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const err = [];
      child.stderr.on('data', (d) => err.push(d.toString()));
      // #1906 — stdout kept too (it was piped and never read): a row that says "no secret in a log line" must read both.
      const out = [];
      child.stdout.on('data', (d) => out.push(d.toString()));
      return { proc: child, stderr: err, stdout: out };
    },
  }).catch((e) => { cleanupOnRefusal(); throw e; });
  void port;

  return {
    baseUrl,
    boardFile,
    attachmentsDir,
    configFile,
    /** #1584 — the server's pid, and a kill that leaves the data on disk (for
     * crash-and-restart tests; stop() still does the cleanup afterwards). */
    pid: proc.pid,
    kill: (sig = 'SIGKILL') => { try { proc.kill(sig); } catch { /* already gone */ } },
    /** Read the temp board file straight off disk (bypasses the API). */
    readBoardFile: () => JSON.parse(fs.readFileSync(boardFile, 'utf8')),
    /** #657 — the card-query miss log is part of the wire contract; tests
     * assert on it here rather than parsing raw process pipes themselves. */
    stderr: () => stderr.join(''),
    /** #1906 — the server's stdout, as stderr() above. */
    stdout: () => (stdout || []).join(''),
    async waitForStderr(re, timeoutMs = 3000) {
      const t0 = Date.now();
      while (!re.test(stderr.join(''))) {
        if (Date.now() - t0 > timeoutMs) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      return re.test(stderr.join(''));
    },
    async stop() {
      proc.kill('SIGKILL');
      try {
        // ⛔ DO NOT rm the board DIRECTORY here. Tests legitimately read
        // server-derived artifacts AFTER stop() — retrieval-miss-log's #801
        // case kills the process and then asserts the miss log is still on
        // disk, which is the whole point of that test. Removing the directory
        // deletes the evidence before it is read, turning a real pass into a
        // false failure. (Tried 2026-08-23 as part of #988; it broke exactly
        // that test.) Reaping the directory needs stop() to separate KILL from
        // CLEANUP first, which is #612/#998's ground, not this fix's.
        fs.unlinkSync(boardFile);
      } catch {
        /* already gone */
      }
      try {
        fs.rmSync(attachmentsDir, { recursive: true, force: true });
      } catch {
        /* already gone */
      }
      if (ownConfigFile) {
        try {
          fs.unlinkSync(configFile);
        } catch {
          /* already gone */
        }
      }
    },
  };
}

/**
 * Start an isolated MCP server (mcp-server.mjs) on a free port.
 * Pass `restApiBase` to point it at a REST server started above.
 * Returns { mcpUrl, healthUrl, stop }.
 */
export async function startMcpServer({ restApiBase, port, env: extraEnv, allocatePort } = {}) {
  // #495 — an adapter must declare its board. With none given, point it at a
  // port we just proved CLOSED, so a test that never meant to reach a board
  // gets connection-refused instead of the live room on 3141 — which is where
  // every undeclared adapter in this suite had been pointing.
  // #1140 — resolved ONCE, outside the attempt loop: a retry is about the port
  // this adapter listens on, and must not quietly re-point it at a new board.
  const boardApi = restApiBase || `http://127.0.0.1:${await freePort()}`;
  const { proc, stderr, stdout, baseUrl } = await startOnPort({
    port,
    allocatePort,
    readyPath: '/health',
    label: 'MCP server',
    spawnOnce(p, nonce) {
      const child = spawn('node', ['mcp-server.mjs'], {
        cwd: PROJECT_DIR,
        env: {
          ...process.env,
          MCP_PORT: String(p),
          SCRUM_CHANNEL_STAGGER: 'off', // #256/#265 — keep channel tests instant; scheduling logic is unit-tested in channel-scheduler.test.mjs
          SCRUM_CEREMONY_BELL: 'off', // #1815 — no MCP test rings a ceremony bell into its fixture; the bell's own rows turn it on
          SCRUM_BOARD_API: boardApi,
          ...(extraEnv || {}),
          SCRUM_INSTANCE_ID: nonce, // #1259 — LAST: an isolation var a caller's env cannot override
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const err = [];
      child.stderr.on('data', (d) => err.push(d.toString()));
      // #359 — capture stdout too: response-leg observability is a logged
      // behavior, so tests need to assert on the server's own log lines.
      const out = [];
      child.stdout.on('data', (d) => out.push(d.toString()));
      return { proc: child, stderr: err, stdout: out };
    },
  });

  // #787 — exit bookkeeping. `stop()` below SIGKILLs, which is why no test ever
  // exercised the SIGTERM path and why a shutdown that could never complete
  // survived in production unnoticed: the suite skipped the signal that hangs.
  let exited = null;                       // { code, signal } once it ends
  proc.on('exit', (code, signal) => { exited = { code, signal }; });

  return {
    mcpUrl: `${baseUrl}/mcp`,
    healthUrl: `${baseUrl}/health`,
    baseUrl,
    pid: proc.pid,
    stdoutText: () => stdout.join(''),
    stderrText: () => stderr.join(''),
    /** #787 — send a real signal. SIGTERM is the one production actually uses. */
    signal(sig) { try { proc.kill(sig); } catch { /* already gone */ } },
    /**
     * #787 — resolve when the process exits, or null at the deadline.
     * Returning null rather than throwing keeps "it hung" a VALUE a test can
     * assert on, instead of an error that reads like a broken test.
     */
    waitExit(ms = 8000) {
      const started = Date.now();
      return new Promise((resolve) => {
        if (exited) return resolve({ ...exited, ms: 0 });
        const timer = setTimeout(() => resolve(null), ms);
        proc.once('exit', (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal, ms: Date.now() - started });
        });
      });
    },
    async stop() {
      proc.kill('SIGKILL');
    },
  };
}

/**
 * #2724 — a page that records a person refuses to save or post until one is
 * chosen. Tests that drive those pages pick an identity first, the way a person
 * would. `name` is typed into the settings box; on the commons it is chosen in
 * the "post as" select when that seat is offered, otherwise the first offered
 * seat stands in (a test that does not care who wrote still needs someone).
 */
export async function chooseIdentity(page, name = 'ada') {
  await page.evaluate((v) => {
    const box = document.querySelector('#settings-by');
    if (box) { box.value = v; box.dispatchEvent(new Event('input', { bubbles: true })); return; }
    const sel = document.querySelector('.cv-who');
    if (sel) {
      const offered = [...sel.options].map((o) => o.value);
      sel.value = offered.includes(v) ? v : (offered.find(Boolean) || '');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }, name);
}

/** Extract the first JSON-RPC message from a Streamable-HTTP response body. */
export function parseMcpResponse(text) {
  for (const line of text.split('\n')) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('data:')) {
      return JSON.parse(trimmed.slice(5).trim());
    }
  }
  return JSON.parse(text); // plain JSON fallback
}

const MCP_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};

/**
 * Run the MCP initialize handshake and return a session handle with
 * { sessionId, callTool(name, args), listTools(), raw(payload) }.
 */
export async function mcpSession(mcpUrl, { headers: extraHeaders = {} } = {}) {
  const initRes = await fetch(mcpUrl, {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...extraHeaders },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'scrum-test-harness', version: '1.0.0' },
      },
    }),
  });
  const sessionId = initRes.headers.get('mcp-session-id');
  if (!sessionId) {
    throw new Error(`initialize returned no mcp-session-id (status ${initRes.status})`);
  }

  // The `instructions` string is one of the surfaces an AGENT actually reads —
  // it carries the seat list and the shift protocol. It used to be discarded
  // here, which made it the one agent-visible surface no test could see.
  let instructions = '';
  try {
    instructions = parseMcpResponse(await initRes.text())?.result?.instructions || '';
  } catch { /* a server that sends none is a valid server */ }

  const withSession = { ...MCP_HEADERS, ...extraHeaders, 'mcp-session-id': sessionId };

  await fetch(mcpUrl, {
    method: 'POST',
    headers: withSession,
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });

  let nextId = 2;
  const rpc = async (method, params) => {
    const res = await fetch(mcpUrl, {
      method: 'POST',
      headers: withSession,
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
    });
    return parseMcpResponse(await res.text());
  };

  return {
    sessionId,
    instructions,
    callTool: (name, args = {}) => rpc('tools/call', { name, arguments: args }),
    listTools: () => rpc('tools/list', {}),
    rpc,
  };
}

/**
 * Start a cross-wired REST + MCP pair (#119 channel notifier). Ports are
 * pre-allocated so each side can be told the other's address at spawn:
 * the REST server gets the MCP server's /internal/notify URL (so a commons
 * post fires a channel notification); the MCP server is pointed at the REST
 * server. Returns { rest, mcp, stop }.
 */
/**
 * #730 — ACQUIRE BOTH, OR LEAVE NOTHING RUNNING.
 *
 * The old shape started REST, then awaited MCP with no deadline and no
 * try/finally. A `startMcpServer` that threw or hung abandoned the REST server
 * already running — and an abandoned child is not merely untidy: the parent
 * holds its stdout/stderr (`stdio: ['ignore','pipe','pipe']`, needed for
 * `stderr()` / `waitForStderr()`), and an open child-stdio stream is an ACTIVE
 * HANDLE that keeps the test process's event loop alive with nothing left to do.
 *
 * Measured on a live 31-hour specimen (pgid 1337, forensics on #730):
 *   3403 fd 15u unix …310 -> …643   the test file process
 *   3527 fd  1u unix …643 -> …310   its abandoned server's STDOUT
 *   ⇒ same socket pair. No IPv4 sockets on 3403 at all — not awaiting a read.
 *
 * ⚠️ That specimen is CONSISTENT WITH a failed second acquisition; it does not
 * prove that history (MCP may have started and exited later). The cleanup hole
 * below is provable on its own, and that is what the tests pin.
 *
 * ⛔ A plain try/finally is NOT enough, for the same reason #736 gives on the
 * browser path: `finally` waits for the promise to SETTLE, and a hang never
 * settles. So the acquisition is raced against a deadline, and the teardown
 * runs on the timeout path too — a bare `Promise.race` turns a hang into a
 * failure while KEEPING the orphan, which is the defect wearing the fix's
 * clothes.
 *
 * `_startRest` / `_startMcp` are injection seams so the failure and hang paths
 * are testable without waiting for a real wedge.
 */
export async function startPair({
  board,
  mcpEnv,
  acquireTimeoutMs = 60_000,
  // #730 / #837 2a — a test that wants a TIGHT deadline on the MCP acquisition
  // (to exercise the timeout path) must not also put REST under it: REST
  // startup is 85–111ms on a fast Mac and 170–360ms on the 2-core CI runner,
  // so a shared 200ms deadline fired on REST about as often as not, `_startMcp`
  // never ran, and the test failed with the PRODUCT's message. Defaults to the
  // shared value, so every existing caller is unchanged.
  restAcquireTimeoutMs = acquireTimeoutMs,
  _startRest = startRestServer,
  _startMcp = startMcpServer,
} = {}) {
  // #1377 — the pair's ports are chosen UP FRONT (the REST child needs the
  // MCP notify URL before MCP exists), so between REST coming up (seconds) and
  // MCP binding, another concurrently-starting test file can take the MCP
  // port. startOnPort treats a pre-chosen port as explicit and does not retry
  // — measured on CI 2026-09-14: two "unrelated" files (#1158, #624) failed in
  // 0.3 s on exactly that line, on two different runs. So the PAIR retries:
  // on a contended MCP start, stop the REST sibling, allocate fresh ports, go
  // again, bounded like a single server. Any other failure rejects at once.
  const CONTENDED = PORT_CONTENDED;   // #1796 — ONE definition of the harness's contention text, shared with retryOnPortContention
  for (let pairAttempt = 1; pairAttempt <= START_ATTEMPTS; pairAttempt++) {
  const restPort = await freePort();
  const mcpPort = await freePort();
  const mcpNotifyUrl = `http://127.0.0.1:${mcpPort}/internal/notify`;

  /**
   * ⛔⛔ A RACE DOES NOT CANCEL ITS LOSER, AND THE LOSER HERE SPAWNS PROCESSES.
   *
   * The first version of this fix used a bare `Promise.race`. A Value Steward
   * review caught the hole within minutes: if the acquisition resolves AFTER
   * the deadline, it has started a real server that nobody is holding — the
   * remedy for an orphaned server, orphaning a server.
   *
   * ⇒ So the timeout path ADOPTS the late arrival instead of discarding it: if
   * the promise eventually yields something with `stop()`, stop it. A rejection
   * after the deadline is swallowed deliberately — the caller already has the
   * timeout error, and an unhandled rejection here would crash a test process
   * over a failure it has already been told about.
   */
  const withDeadline = async (p, ms, label) => {
    let timer;
    let timedOut = false;
    // Attached BEFORE the race so a promise that settles between the deadline
    // and this line cannot slip through unadopted.
    p.then(
      (value) => { if (timedOut) Promise.resolve(value?.stop?.()).catch(() => {}); },
      () => { /* already reported via the deadline */ },
    );
    try {
      return await Promise.race([
        p,
        // NOT unref'd: an unref'd deadline does not hold the event loop, so
        // when the awaited operation is the only thing running the process can
        // settle before the timer fires and the bound silently does not apply.
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error(`${label} exceeded ${ms}ms`));
          }, ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  // #1873 — REST's port is chosen up front as well, so it can lose the same race (PR #212's CI, 11-10: #1118-A,
  // "REST server failed to start … lost the allocation race"). Nothing is running yet on this path, so a contended
  // REST start needs no teardown: fresh ports, try the pair again, bounded alike. Any other failure rejects at once.
  let rest;
  try {
    rest = await withDeadline(
      _startRest({ board, port: restPort, mcpNotifyUrl }), restAcquireTimeoutMs, 'REST acquisition',
    );
  } catch (e) {
    if (CONTENDED.test(String(e && e.message))) {
      if (pairAttempt < START_ATTEMPTS) continue;
      throw new Error(`${e.message}\n— pair attempt ${pairAttempt}/${START_ATTEMPTS}: the REST port chosen up front was taken before REST bound it (#1873)`);
    }
    throw e;
  }

  let mcp;
  try {
    // #726 — let a caller tune MCP env (e.g. MCP_DEAF_GRACE_MS) so a test can
    // exercise a time-based threshold without sleeping the real interval.
    mcp = await withDeadline(
      _startMcp({ port: mcpPort, restApiBase: rest.baseUrl, env: mcpEnv }),
      acquireTimeoutMs, 'MCP acquisition',
    );
  } catch (e) {
    // The sibling is already running. Stop it before surfacing the failure,
    // and never let a teardown error mask the acquisition error that caused it.
    try { await rest.stop(); } catch { /* the original failure is the one that matters */ }
    if (CONTENDED.test(String(e && e.message))) {
      if (pairAttempt < START_ATTEMPTS) continue;   // #1377 — fresh ports, both servers
      throw new Error(`${e.message}\n— pair attempt ${pairAttempt}/${START_ATTEMPTS}: the MCP port chosen up front was taken while REST started (#1377)`);
    }
    throw e;
  }

  return {
    rest,
    mcp,
    async stop() {
      await mcp.stop();
      await rest.stop();
    },
  };
  }   // #1377 pair attempts
  throw new Error('startPair: unreachable');
}

/**
 * Open the standalone SSE stream for an MCP session (a GET on /mcp) and
 * collect server-sent JSON-RPC messages. This is what a `claude --channels`
 * session does to receive `notifications/claude/channel` events.
 * Returns { messages, next(method, timeoutMs), close }.
 */
export async function openChannelStream(mcpUrl, sessionId) {
  const res = await fetch(mcpUrl, {
    method: 'GET',
    headers: { 'mcp-session-id': sessionId, Accept: 'text/event-stream' },
  });
  if (res.status !== 200) {
    throw new Error(`channel stream open failed: HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const messages = [];
  const waiters = []; // { method, resolve }
  let buf = '';

  function handle(msg) {
    messages.push(msg);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].method === msg.method) {
        waiters[i].resolve(msg);
        waiters.splice(i, 1);
      }
    }
  }

  (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let sep;
        while ((sep = buf.indexOf('\n\n')) >= 0) {
          const event = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          for (const line of event.split('\n')) {
            const t = line.trimStart();
            if (t.startsWith('data:')) {
              try { handle(JSON.parse(t.slice(5).trim())); } catch { /* keepalive */ }
            }
          }
        }
      }
    } catch { /* stream closed */ }
  })();

  return {
    messages,
    /** Resolve with the first message whose JSON-RPC method matches. */
    next(method, timeoutMs = 4000) {
      const existing = messages.find((m) => m.method === method);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const entry = { method, resolve: null };
        const timer = setTimeout(() => {
          const i = waiters.indexOf(entry);
          if (i >= 0) waiters.splice(i, 1);
          reject(new Error(`timed out after ${timeoutMs}ms waiting for ${method}`));
        }, timeoutMs);
        entry.resolve = (m) => { clearTimeout(timer); resolve(m); };
        waiters.push(entry);
      });
    },
    close() { reader.cancel().catch(() => {}); },
  };
}

/**
 * #736 — acquire a REST server + browser, run the body, and guarantee that BOTH
 * are torn down on every settled path.
 *
 * Replaces the shape every puppeteer file used to carry:
 *
 *   const server  = await startRestServer({...});
 *   const browser = await puppeteer.launch({...});   // outside the try
 *   try { ... } finally { await browser.close(); await server.stop(); }
 *
 * where a launch that hung or threw skipped `finally` entirely and abandoned
 * server.js — whose live handles then pinned the test file's process open, so the
 * file never exited and `node --test` withheld every later file's output behind
 * it. This helper exists rather than a convention because a convention did not
 * survive: two fresh instances of the defect were written an hour after it was
 * described, simply by matching the surrounding file.
 *
 * Three things it does that the obvious fix does not:
 *   1. BOUNDS the acquisition (deadline + AbortSignal). Moving launch() inside a
 *      try is not enough — `finally` waits for the promise to SETTLE, and a hang
 *      never settles.
 *   2. Kills the process GROUP on a close timeout (`-pid`), because puppeteer
 *      spawns Chrome detached so the tree can be group-killed; a bare pid leaves
 *      renderers and swaps one orphan class for another.
 *   3. Stops the server on the TIMEOUT path too. A bare Promise.race turns a hang
 *      into a failure while keeping the orphan the fix exists to prevent.
 */
export async function withBrowserServer(body, {
  server: serverOpts = {},
  launch: launchOpts = {},
  launchTimeoutMs = 60_000,
  closeTimeoutMs = 15_000,
  _startServer = startRestServer,
  _launch = null,
  _kill = null,
} = {}) {
  const kill = _kill || ((target, sig) => { try { process.kill(target, sig); } catch { /* already gone */ } });

  /** Race a promise against a deadline. Never leaves the timer holding the loop. */
  const withDeadline = async (p, ms, label) => {
    let timer;
    try {
      return await Promise.race([
        p,
        // ⚠️ NOT unref'd. An unref'd deadline does not hold the event loop, so
        // when the awaited operation is the only thing running node resolves
        // before the timer can fire and the bound silently does not apply —
        // which is the same class of defect as waitForHttp's. Caught by the
        // hanging-launch test, which is exactly the case it had to cover.
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms}ms`)), ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** SIGKILL the browser's whole process group; -pid, never pid. */
  const killBrowserGroup = (browser) => {
    const pid = browser?.process?.()?.pid;
    if (pid) kill(-pid, 'SIGKILL');
  };

  const server = await _startServer(serverOpts);

  let browser;
  try {
    const launcher = _launch || (await import('puppeteer')).default.launch;
    // AbortSignal so a bounded-out launch is told to stop, not merely abandoned.
    const ac = new AbortController();
    const launching = launcher({ ...launchOpts, signal: ac.signal });
    // #1487 — Puppeteer kills Chrome as its own limit runs out, so Chrome is looked at a little before that; a start that
    // passes OUR limit is looked at then, while Chrome is still there. Only a start that ran out of time carries a look.
    const began = Date.now(), look = () => lookAtChrome({ after: Date.now() - began }).catch((err) => `Chrome could not be looked at: ${err.message}`);
    const theirLimit = launchOpts.timeout ?? 30_000;
    let early = null;
    const earlyTimer = theirLimit > 0 && theirLimit <= launchTimeoutMs ? setTimeout(() => { early = look(); }, theirLimit * 5 / 6) : null;
    launching.then(() => {}, () => {}).finally(() => clearTimeout(earlyTimer));
    try {
      browser = await withDeadline(launching, launchTimeoutMs, 'puppeteer.launch()');
    } catch (e) {
      clearTimeout(earlyTimer);
      const ours = e.message === `puppeteer.launch() exceeded ${launchTimeoutMs}ms`;
      if (ours || e.name === 'TimeoutError') {
        const looks = [early && await early, ours && await look()].filter(Boolean);
        if (looks.length) e.message += `\nchrome-start limit=${ours ? launchTimeoutMs : theirLimit}ms by=${ours ? 'the-helper' : 'puppeteer'}\n${looks.join('\n')}`;
      }
      ac.abort();
      // A launch that lands AFTER the deadline still spawned Chrome. Adopt the
      // late result purely to kill its group, or it becomes the orphan class
      // this helper exists to remove.
      launching.then((late) => killBrowserGroup(late), () => {});
      throw e;
    }
  } catch (e) {
    // Acquisition failed. THIS is the path the old shape skipped.
    try { await server.stop(); } catch { /* teardown must not mask acquisition */ }
    throw e;
  }

  // #744 — a test that RESTARTS its server mid-body (roster-editor's #506 proves
  // a roster edit goes live only after a restart). If the body reassigned its own
  // `server` binding, teardown below would stop the ALREADY-STOPPED original and
  // leave the replacement running — this helper's own defect, reintroduced by it.
  // So the helper owns the generations: `ctx.server` is reassigned here, and the
  // teardown stops whatever is CURRENT.
  const ctx = {
    browser,
    server,
    async restart(overrides) {
      await ctx.server.stop();
      ctx.server = await _startServer({ ...serverOpts, ...(overrides || {}) });
      return ctx.server;
    },
  };

  let bodyErr;
  try {
    return await body(ctx);
  } catch (e) {
    bodyErr = e;
    throw e;
  } finally {
    try {
      await withDeadline(Promise.resolve(browser.close()), closeTimeoutMs, 'browser.close()');
    } catch {
      killBrowserGroup(browser);
    }
    // Unconditional, and last: reachable from the clean path, the body-throw
    // path, and the close-timeout path alike.
    // #744 — stop whatever generation is CURRENT, not the one we started with.
    try { await ctx.server.stop(); } catch (e) { if (!bodyErr) throw e; }
  }
}
