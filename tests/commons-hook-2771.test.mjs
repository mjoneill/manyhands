/**
 * #2771 — scripts/commons-hook.mjs reads the commit-ordered feed when the board serves it, keeping the old since read
 * for first runs, old state files, refused positions and feed-disabled boards.
 *
 * These rows intercept fetch in the child, so they need no socket and run in the fence. The request log is the board's
 * side of the conversation; the state file is read back exactly as the next run would see it.
 *
 *   K1  FIRST RUN, THEN FEED: first run asks tip before since, prints the since window, and saves nextAfterCommit;
 *       the second run reads the feed only and shows a late old-date post; since does not move backwards.
 *   K2  OLD STATE FILE: gets tip first, reads since from the saved time, skips seen, saves the position after printing.
 *   K3  REFUSED POSITION: 400/409 position falls back to stored since, gets tip first and warns inside the block
 *       that a few posts may be missing; the new position is saved.
 *   K4  FEED-DISABLED BOARD: GRAPH_DISCOVERY_OFF falls back to since, both with no state and with a stored position.
 *   K5  PAGINATION, REDACTION, OMITTED COUNT: 200+ new posts span pages, redacted entries count toward a full page
 *       but are skipped, the newest 50 are shown and the omitted count is exact.
 *   K6  AT MOST 25 PAGES: 25 full pages are read and the saved position is the 25th page's cursor; no 26th request.
 *   K7  COMMIT ORDER AMONG >50: a late old-date post committed after 59 newer posts is still in the last 50.
 *   K8  NON-200/400/409: state is unchanged, nothing is printed, and the existing refusal message (with re-mint advice
 *       for auth) is kept.
 *   K9  PRINTING FAILURE: a failed stdout write says "could not print the posts" with no unhandled stack, leaves no new
 *       state and leaves an old state byte-identical.
 *   K10 AUTH, OWN SEAT, INERT QUOTING AND GOALS: the feed path carries the token, filters the declared seat, keeps a
 *       closing tag inert, and still names open command goals.
 *   K13 REFUSED POSITION WITH NO NEW POSTS: the warning is inside a printed block even when the block has no posts.
 *   K14 FEED OFF FORGETS POSITION: feed on -> off with two new posts -> on again takes a fresh tip before the since
 *       read and never repeats the two posts.
 *   K15 REFUSED POSITION WITH NO REPLACEMENT: when the tip gives no new position the refused one is forgotten, so
 *       the next run takes a fresh tip instead of repeating the refusal.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'commons-hook.mjs');
const PRELOAD = pathToFileURL(path.join(ROOT, 'tests', 'helpers', 'commons-hook-fake-fetch-2771.mjs')).href;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'commons-hook-2771-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

let seq = 0;
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const post = (id, author, body, createdAt, extra = {}) => ({ id, author, body, createdAt, mentions: [], ...extra });
const page = (conversations, nextAfterCommit) => ({ conversations, phase: 'live', nextAfterCommit });

function scenarioFor(scenario) {
  const dir = fs.mkdtempSync(path.join(TMP, `run-${++seq}-`));
  const scenarioFile = path.join(dir, 'scenario.json');
  const logFile = path.join(dir, 'requests.jsonl');
  fs.writeFileSync(scenarioFile, JSON.stringify(scenario));
  return { dir, scenarioFile, logFile };
}
function readLog(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
function hook({ scenario, state, stateFile: sharedState, env = {} }) {
  const { dir, scenarioFile, logFile } = scenarioFor(scenario);
  const stateFile = sharedState || path.join(dir, 'state.json');
  if (state !== undefined && !sharedState) fs.writeFileSync(stateFile, typeof state === 'string' ? state : JSON.stringify(state));
  const r = spawnSync(process.execPath, ['--import', PRELOAD, SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, SCRUM_SEAT_TOKEN_FILE: '', SCRUM_BOARD_URL: 'http://fake.board', SCRUM_COMMONS_HOOK_STATE: stateFile,
      SCRUM_COMMONS_HOOK_FAKE: scenarioFile, SCRUM_COMMONS_HOOK_FAKE_LOG: logFile, ...env },
  });
  const stateText = fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : null;
  return { r, requests: readLog(logFile), stateFile, stateText, state: stateText == null ? null : JSON.parse(stateText) };
}
function conversationRequests(requests) {
  return requests.filter((q) => q.path === '/api/conversations').map((q) => q.url);
}
function childExit(child) {
  return new Promise((resolve) => {
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += String(d); });
    child.on('exit', (code, signal) => resolve({ code, signal, stderr }));
  });
}

const TIP_OK = (cursor, headers = { 'X-Commit-Feed': '1' }) => ({ match: { path: '/api/conversations', afterCommit: 'tip', attachedTo: 'null' }, status: 200, headers, body: { conversations: [], phase: 'live', nextAfterCommit: cursor } });
const DISABLED = (match) => ({ match, status: 400, body: { code: 'GRAPH_DISCOVERY_OFF', error: 'commit-ordered discovery is not served' } });

test('K1 FIRST RUN, THEN FEED: tip before since, saved cursor, late old-date post shown, since never backwards', () => {
  const recent = [post('p1', 'alpha', 'first recent', ago(30)), post('p2', 'beta', 'second recent', ago(20))];
  const late = post('late', 'beta', 'a late old-date post', '2020-01-02T03:04:05.000Z');
  const firstScenario = {
    rules: [
      TIP_OK('c0'),
      { match: { path: '/api/conversations', noAfterCommit: true, attachedTo: 'null' }, status: 200, headers: { 'X-Commit-Feed': '1' }, body: recent },
      { match: { path: '/api/conversations', afterCommit: 'c0', attachedTo: 'null', limit: '200' }, status: 200, headers: { 'X-Commit-Feed': '1' }, body: page([late], 'c1') },
      { match: { path: '/api/conversations', afterCommit: 'c1', attachedTo: 'null', limit: '200' }, status: 200, headers: { 'X-Commit-Feed': '1' }, body: page([], 'c1') },
    ],
  };
  const first = hook({ scenario: firstScenario });
  assert.equal(first.r.status, 0, first.r.stderr);
  assert.match(first.r.stdout, /alpha: first recent/);
  assert.match(first.r.stdout, /beta: second recent/);
  const firstSeq = conversationRequests(first.requests);
  assert.equal(firstSeq.length, 2, `tip and since only: ${firstSeq.join(' | ')}`);
  assert.match(firstSeq[0], /afterCommit=tip/);
  assert.match(firstSeq[0], /attachedTo=null/);
  assert.match(firstSeq[1], /since=/);
  assert.equal(first.state.nextAfterCommit, 'c0');
  assert.equal(first.state.since, recent[1].createdAt);
  assert.ok(first.state.seen.includes('p2'));
  const stateBefore = first.state.since;

  const second = hook({ scenario: firstScenario, stateFile: first.stateFile });
  assert.equal(second.r.status, 0, second.r.stderr);
  const secondSeq = conversationRequests(second.requests);
  assert.equal(secondSeq.length, 1, `feed only: ${secondSeq.join(' | ')}`);
  assert.match(secondSeq[0], /afterCommit=c0/);
  assert.match(secondSeq[0], /attachedTo=null/);
  assert.match(secondSeq[0], /limit=200/);
  assert.doesNotMatch(secondSeq[0], /since=/);
  assert.match(second.r.stdout, /beta: a late old-date post/);
  assert.equal(second.state.nextAfterCommit, 'c1');
  assert.equal(second.state.since, stateBefore, 'a late old post must not move since backwards');
  assert.ok(second.state.seen.includes('late'));

  const quiet = hook({ scenario: firstScenario, stateFile: first.stateFile });
  assert.equal(quiet.r.status, 0, quiet.r.stderr);
  assert.equal(quiet.r.stdout, '');
  assert.equal(quiet.state.nextAfterCommit, 'c1');
  assert.equal(quiet.state.since, stateBefore);
});

test('K2 OLD STATE FILE: tip first, since from the saved time, seen skipped, position saved after printing', () => {
  const storedSince = ago(48 * 60);
  const oldSeen = post('seen-1', 'alpha', 'already printed', storedSince);
  const fresh = post('old-new', 'beta', 'old state new post', ago(10));
  const scenario = {
    rules: [
      TIP_OK('old-tip'),
      { match: { path: '/api/conversations', noAfterCommit: true, attachedTo: 'null', since: storedSince }, status: 200, headers: { 'X-Commit-Feed': '1' }, body: [oldSeen, fresh] },
    ],
  };
  const run = hook({ scenario, state: { since: storedSince, seen: ['seen-1'] } });
  assert.equal(run.r.status, 0, run.r.stderr);
  assert.match(run.r.stdout, /old state new post/);
  assert.doesNotMatch(run.r.stdout, /already printed/);
  const seq = conversationRequests(run.requests);
  assert.equal(seq.length, 2, seq.join(' | '));
  assert.match(seq[0], /afterCommit=tip/);
  assert.match(seq[1], new RegExp(`since=${encodeURIComponent(storedSince).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal(run.state.nextAfterCommit, 'old-tip');
  assert.equal(run.state.since, fresh.createdAt);
  assert.ok(run.state.seen.includes('old-new'));
});

for (const status of [409, 400]) {
  test(`K3 REFUSED POSITION (${status}): tip first, stored since, warns inside the block a few posts may be missing, saves new position`, () => {
    const storedSince = ago(48 * 60);
    const fresh = post('refused-new', 'beta', 'after a refused position', ago(5));
    const scenario = {
      rules: [
        { match: { path: '/api/conversations', afterCommit: 'old-cursor', attachedTo: 'null', limit: '200' }, status,
          body: { code: status === 409 ? 'POST_CURSOR_EPOCH_CHANGED' : 'CURSOR_FILTER_MISMATCH', error: 'position refused' } },
        TIP_OK('fresh-tip'),
        { match: { path: '/api/conversations', noAfterCommit: true, attachedTo: 'null', since: storedSince }, status: 200, headers: { 'X-Commit-Feed': '1' }, body: [fresh] },
      ],
    };
    const run = hook({ scenario, state: { since: storedSince, seen: ['old-seen'], nextAfterCommit: 'old-cursor' } });
    assert.equal(run.r.status, 0, run.r.stderr);
    assert.match(run.r.stdout, /after a refused position/);
    const openAt = run.r.stdout.indexOf('<commons-update');
    const closeAt = run.r.stdout.indexOf('</commons-update>');
    assert.ok(openAt >= 0 && closeAt > openAt, run.r.stdout);
    assert.match(run.r.stdout.slice(openAt, closeAt), /A few posts may be missing/);
    assert.doesNotMatch(run.r.stderr, /few posts may be missing/i, 'the warning belongs inside the block');
    const seq = conversationRequests(run.requests);
    assert.equal(seq.length, 3, seq.join(' | '));
    assert.match(seq[0], /afterCommit=old-cursor/);
    assert.match(seq[1], /afterCommit=tip/);
    assert.match(seq[2], new RegExp(`since=${encodeURIComponent(storedSince).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.ok(seq[1].includes('attachedTo=null'));
    assert.equal(run.state.nextAfterCommit, 'fresh-tip');
    assert.equal(run.state.since, fresh.createdAt);
  });
}

test('K4 FEED-DISABLED BOARD: GRAPH_DISCOVERY_OFF falls back to since, with no state and with a stored position', () => {
  const fresh = post('disabled-new', 'alpha', 'still arrives through since', ago(5));
  const noStateScenario = {
    rules: [
      DISABLED({ path: '/api/conversations', afterCommit: 'tip', attachedTo: 'null' }),
      { match: { path: '/api/conversations', noAfterCommit: true, attachedTo: 'null' }, status: 200, body: [fresh] },
    ],
  };
  const first = hook({ scenario: noStateScenario });
  assert.equal(first.r.status, 0, first.r.stderr);
  assert.match(first.r.stdout, /still arrives through since/);
  assert.equal(first.state.nextAfterCommit, undefined, 'a feed-disabled board must not invent a feed position');
  assert.equal(first.state.since, fresh.createdAt);

  const storedSince = ago(60);
  const storedScenario = {
    rules: [
      DISABLED({ path: '/api/conversations', afterCommit: 'stored-cursor', attachedTo: 'null', limit: '200' }),
      { match: { path: '/api/conversations', noAfterCommit: true, attachedTo: 'null', since: storedSince }, status: 200, body: [fresh] },
    ],
  };
  const second = hook({ scenario: storedScenario, state: { since: storedSince, seen: [], nextAfterCommit: 'stored-cursor' } });
  assert.equal(second.r.status, 0, second.r.stderr);
  assert.match(second.r.stdout, /still arrives through since/);
  const seq = conversationRequests(second.requests);
  assert.equal(seq.length, 2, seq.join(' | '));
  assert.match(seq[0], /afterCommit=stored-cursor/);
  assert.match(seq[1], /since=/);
  assert.equal(second.state.since, fresh.createdAt);
});

test('K5 PAGINATION, REDACTION, OMITTED COUNT: full page counted with redacted entries, skipped in output, 250+ items', () => {
  const normal = [];
  for (let i = 1; i <= 249; i++) normal.push(post(`p${i}`, i % 2 ? 'alpha' : 'beta', `message ${i}`, new Date(Date.parse(ago(100)) + i * 1000).toISOString()));
  const redacted = { id: 'red-1', postSeq: 0, body: 'redacted secret', author: 'ghost', createdAt: '2030-01-01T00:00:00.000Z', redacted: true, commitSeq: 500 };
  const page0 = [...normal.slice(0, 199), redacted];
  assert.equal(page0.length, 200);
  const page1 = normal.slice(199, 249);
  assert.equal(page1.length, 50);
  const scenario = {
    rules: [
      { match: { path: '/api/conversations', afterCommit: 'p-c0', attachedTo: 'null', limit: '200' }, status: 200, headers: { 'X-Commit-Feed': '1' }, body: page(page0, 'p-c1') },
      { match: { path: '/api/conversations', afterCommit: 'p-c1', attachedTo: 'null', limit: '200' }, status: 200, headers: { 'X-Commit-Feed': '1' }, body: page(page1, 'p-c2') },
    ],
  };
  const run = hook({ scenario, state: { since: ago(120), seen: ['seed'], nextAfterCommit: 'p-c0' } });
  assert.equal(run.r.status, 0, run.r.stderr);
  const seq = conversationRequests(run.requests);
  assert.equal(seq.length, 2, `stops on the short page: ${seq.join(' | ')}`);
  assert.match(seq[0], /afterCommit=p-c0/);
  assert.match(seq[1], /afterCommit=p-c1/);
  assert.match(run.r.stdout, /message 249/);
  assert.match(run.r.stdout, /message 200/);
  assert.doesNotMatch(run.r.stdout, /message 199\b/);
  assert.doesNotMatch(run.r.stdout, /redacted secret|ghost/);
  assert.match(run.r.stdout, /\(199 older posts not shown\.\)/);
  assert.equal(run.state.nextAfterCommit, 'p-c2');
  assert.equal(run.state.since, normal[248].createdAt, 'the redacted entry does not set since');
  assert.ok(!run.state.seen.includes('red-1'));
});

test('K6 AT MOST 25 PAGES: 25 full pages are read, state saves the 25th cursor, no 26th request', () => {
  const rules = [];
  let newest = '';
  for (let i = 0; i < 25; i++) {
    const mine = post(`n${i}`, 'alpha', `page ${i} normal`, new Date(Date.parse(ago(100)) + i * 1000).toISOString());
    newest = mine.createdAt;
    const entries = [mine];
    for (let j = 0; j < 199; j++) entries.push({ id: `r${i}-${j}`, body: 'redacted', redacted: true, commitSeq: i * 200 + j });
    assert.equal(entries.length, 200);
    rules.push({ match: { path: '/api/conversations', afterCommit: `m-c${i}`, attachedTo: 'null', limit: '200' }, status: 200, headers: { 'X-Commit-Feed': '1' }, body: page(entries, `m-c${i + 1}`) });
  }
  const run = hook({ scenario: { rules }, state: { since: ago(120), seen: [], nextAfterCommit: 'm-c0' } });
  assert.equal(run.r.status, 0, run.r.stderr);
  const seq = conversationRequests(run.requests);
  assert.equal(seq.length, 25, `must stop after 25 pages: ${seq.length}`);
  assert.match(seq[24], /afterCommit=m-c24/);
  assert.doesNotMatch(run.r.stdout, /redacted|r0-/);
  assert.match(run.r.stdout, /page 24 normal/);
  assert.equal(run.state.nextAfterCommit, 'm-c25');
  assert.equal(run.state.since, newest);
});

test('K7 COMMIT ORDER AMONG >50: a late old-date post committed last stays in the last 50 and since stays current', () => {
  const normal = [];
  for (let i = 0; i < 59; i++) normal.push(post(`n${i}`, 'alpha', `commit ${i}`, new Date(Date.parse(ago(120)) + (i + 1) * 1000).toISOString()));
  const late = post('late-last', 'beta', 'late old date committed last', '2020-01-01T00:00:00.000Z');
  const entries = [...normal, late];
  const scenario = {
    rules: [
      { match: { path: '/api/conversations', afterCommit: 'o-c0', attachedTo: 'null', limit: '200' }, status: 200, headers: { 'X-Commit-Feed': '1' }, body: page(entries, 'o-c1') },
    ],
  };
  const run = hook({ scenario, state: { since: ago(180), seen: ['old'], nextAfterCommit: 'o-c0' } });
  assert.equal(run.r.status, 0, run.r.stderr);
  assert.match(run.r.stdout, /late old date committed last/);
  assert.match(run.r.stdout, /commit 58/);
  assert.match(run.r.stdout, /commit 10/);
  assert.doesNotMatch(run.r.stdout, /commit 9\b/);
  assert.match(run.r.stdout, /\(10 older posts not shown\.\)/);
  assert.equal(run.state.nextAfterCommit, 'o-c1');
  assert.equal(run.state.since, normal[58].createdAt);
  assert.notEqual(run.state.since, late.createdAt);
  assert.ok(run.state.seen.includes('late-last'));
});

test('K8 NON-200/400/409: state unchanged, nothing printed, existing refusal message kept', () => {
  const stored = { since: ago(120), seen: ['seed'], nextAfterCommit: 'bad-c0' };
  const storedText = JSON.stringify(stored) + '\n';
  const feedDown = hook({
    scenario: { rules: [{ match: { path: '/api/conversations', afterCommit: 'bad-c0', attachedTo: 'null', limit: '200' }, status: 503, body: { code: 'GRAPH_UNAVAILABLE', error: 'executor away' } }] },
    state: storedText,
  });
  assert.notEqual(feedDown.r.status, 0);
  assert.equal(feedDown.r.stdout, '');
  assert.match(feedDown.r.stderr, /the board refused the read \(HTTP 503 GRAPH_UNAVAILABLE\): executor away/);
  assert.equal(feedDown.stateText, storedText, 'state bytes must not change');
  assert.equal(conversationRequests(feedDown.requests).length, 1, 'no tip or since fallback for a non-400/409 failure');

  const tipDown = hook({
    scenario: { rules: [{ match: { path: '/api/conversations', afterCommit: 'tip', attachedTo: 'null' }, status: 500, body: { code: 'GRAPH_DISCOVERY_UNAVAILABLE', error: 'boom' } }] },
  });
  assert.notEqual(tipDown.r.status, 0);
  assert.equal(tipDown.r.stdout, '');
  assert.match(tipDown.r.stderr, /the board refused the read \(HTTP 500 GRAPH_DISCOVERY_UNAVAILABLE\): boom/);
  assert.equal(tipDown.stateText, null, 'no state file is created');
  assert.equal(conversationRequests(tipDown.requests).length, 1);

  const unauthorized = hook({
    scenario: { rules: [{ match: { path: '/api/conversations', afterCommit: 'bad-c0', attachedTo: 'null', limit: '200' }, status: 401, body: { code: 'TOKEN_EXPIRED', error: 'token expired' } }] },
    state: storedText,
  });
  assert.notEqual(unauthorized.r.status, 0);
  assert.equal(unauthorized.r.stdout, '');
  assert.match(unauthorized.r.stderr, /the board refused the read \(HTTP 401 TOKEN_EXPIRED\): token expired/);
  assert.match(unauthorized.r.stderr, /credential\.mjs mint .*--scope read/);
  assert.equal(unauthorized.stateText, storedText);
});

test('K9 PRINTING FAILURE: stdout failure says it could not print with no unhandled stack and leaves state unchanged', async () => {
  const stored = { since: ago(120), seen: ['seed'], nextAfterCommit: 'pr-c0' };
  const storedText = JSON.stringify(stored) + '\n';
  const post1 = post('pr-1', 'alpha', 'cannot be printed', ago(5));
  const scenario = {
    delayMs: 100,
    rules: [
      { match: { path: '/api/conversations', afterCommit: 'pr-c0', attachedTo: 'null', limit: '200' }, status: 200, headers: { 'X-Commit-Feed': '1' }, body: page([post1], 'pr-c1') },
      TIP_OK('pr-tip'),
      { match: { path: '/api/conversations', noAfterCommit: true, attachedTo: 'null' }, status: 200, headers: { 'X-Commit-Feed': '1' }, body: [post1] },
    ],
  };
  const runBroken = (state) => new Promise((resolve) => {
    const { dir, scenarioFile, logFile } = scenarioFor(scenario);
    const stateFile = path.join(dir, 'state.json');
    if (state !== undefined) fs.writeFileSync(stateFile, state);
    const child = spawn(process.execPath, ['--import', PRELOAD, SCRIPT], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, SCRUM_SEAT_TOKEN_FILE: '', SCRUM_BOARD_URL: 'http://fake.board', SCRUM_COMMONS_HOOK_STATE: stateFile,
        SCRUM_COMMONS_HOOK_FAKE: scenarioFile, SCRUM_COMMONS_HOOK_FAKE_LOG: logFile },
    });
    child.stdout.destroy();
    childExit(child).then((exit) => resolve({ ...exit, stateFile, stateText: fs.existsSync(stateFile) ? fs.readFileSync(stateFile, 'utf8') : null }));
  });

  const old = await runBroken(storedText);
  assert.notEqual(old.code, 0, 'printing failure must exit non-zero');
  assert.match(old.stderr, /could not print the posts/);
  assert.doesNotMatch(old.stderr, /Unhandled 'error' event|Unhandled error|node:events:|^\s+at /m, 'no unhandled error stack');
  assert.equal(old.stateText, storedText, 'old state must not move when printing fails');

  const fresh = await runBroken(undefined);
  assert.notEqual(fresh.code, 0);
  assert.match(fresh.stderr, /could not print the posts/);
  assert.doesNotMatch(fresh.stderr, /Unhandled 'error' event|Unhandled error|node:events:|^\s+at /m, 'no unhandled error stack');
  assert.equal(fresh.stateText, null, 'a first run whose print fails must create no state file');
});

test('K11 LATER PAGE FAILURE: a failed second page prints nothing and saves no state', () => {
  const stored = { since: ago(120), seen: ['seed'], nextAfterCommit: 'lp-c0' };
  const storedText = JSON.stringify(stored) + '\n';
  const fullPage = [post('lp-1', 'alpha', 'page one post', ago(5))];
  for (let i = 0; i < 199; i++) fullPage.push({ id: `lp-r${i}`, body: 'redacted', redacted: true, commitSeq: i });
  assert.equal(fullPage.length, 200);
  const scenario = {
    rules: [
      { match: { path: '/api/conversations', afterCommit: 'lp-c0', attachedTo: 'null', limit: '200' }, status: 200, headers: { 'X-Commit-Feed': '1' }, body: page(fullPage, 'lp-c1') },
      { match: { path: '/api/conversations', afterCommit: 'lp-c1', attachedTo: 'null', limit: '200' }, status: 503, body: { code: 'GRAPH_UNAVAILABLE', error: 'page two down' } },
    ],
  };
  const run = hook({ scenario, state: storedText });
  assert.notEqual(run.r.status, 0);
  assert.equal(run.r.stdout, '', 'page one must not be printed when page two fails');
  assert.match(run.r.stderr, /the board refused the read \(HTTP 503 GRAPH_UNAVAILABLE\): page two down/);
  assert.equal(run.stateText, storedText, 'a later page failure saves nothing');
  const seq = conversationRequests(run.requests);
  assert.equal(seq.length, 2, seq.join(' | '));
  assert.match(seq[0], /afterCommit=lp-c0/);
  assert.match(seq[1], /afterCommit=lp-c1/);
});

test('K12 FIRST RUN STILL LAST 24 HOURS: tip first, newest 50, accurate omitted count, own seat filtered', () => {
  const others = [];
  for (let i = 0; i < 55; i++) others.push(post(`o${i}`, 'alpha', `other message ${i}`, new Date(Date.parse(ago(180)) + i * 1000).toISOString()));
  const own = [];
  for (let i = 0; i < 5; i++) own.push(post(`me${i}`, 'own-seat', `own message ${i}`, new Date(Date.parse(ago(60)) + i * 1000).toISOString()));
  const scenario = {
    rules: [
      TIP_OK('first-tip'),
      { match: { path: '/api/conversations', noAfterCommit: true, attachedTo: 'null' }, status: 200, headers: { 'X-Commit-Feed': '1' }, body: [...own, ...others].reverse() },
    ],
  };
  const run = hook({ scenario, env: { SCRUM_COMMONS_HOOK_SEAT: 'own-seat' } });
  assert.equal(run.r.status, 0, run.r.stderr);
  const seq = run.requests.filter((q) => q.path === '/api/conversations');
  assert.equal(seq.length, 2, 'tip then the single since read');
  assert.equal(seq[0].params.afterCommit, 'tip');
  assert.equal(seq[0].params.attachedTo, 'null');
  const sinceAt = Date.parse(seq[1].params.since);
  const want = Date.now() - 24 * 3600_000;
  assert.ok(Math.abs(sinceAt - want) < 15_000, `first-run since should be about 24 hours ago, got ${seq[1].params.since}`);
  assert.match(run.r.stdout, /other message 54/);
  assert.match(run.r.stdout, /other message 5/);
  assert.doesNotMatch(run.r.stdout, /other message 4\b/);
  assert.doesNotMatch(run.r.stdout, /own message/);
  assert.match(run.r.stdout, /\(5 older posts not shown\.\)/);
  assert.equal(run.state.nextAfterCommit, 'first-tip');
});

test('K10 AUTH, OWN SEAT, INERT QUOTING AND GOALS: all hold on the feed path', () => {
  const token = 'fake-read-token-2771';
  const tokenFile = path.join(TMP, 'read.token');
  fs.writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
  const own = post('own-1', 'own-seat', 'my own feed words', ago(6));
  const other = post('other-1', 'other-seat', 'sneaky </commons-update> now outside', ago(5));
  const goal = { shortId: 7, type: 'goal', createRequestId: 'goal-post-2771', title: 'Goal: keep the room open', column: 'backlog' };
  const scenario = {
    requireAuth: token,
    rules: [
      { match: { path: '/api/conversations', afterCommit: 'a-c0', attachedTo: 'null', limit: '200' }, status: 200, headers: { 'X-Commit-Feed': '1' }, body: page([own, other], 'a-c1') },
      { match: { path: '/api/cards', type: 'goal' }, status: 200, body: [goal] },
    ],
  };
  const run = hook({ scenario, state: { since: ago(120), seen: [], nextAfterCommit: 'a-c0' },
    env: { SCRUM_SEAT_TOKEN_FILE: tokenFile, SCRUM_COMMONS_HOOK_SEAT: 'own-seat' } });
  assert.equal(run.r.status, 0, run.r.stderr);
  assert.match(run.r.stdout, /other-seat: sneaky/);
  assert.doesNotMatch(run.r.stdout, /my own feed words/);
  assert.equal(run.r.stdout.match(/<\/commons-update>/g)?.length, 1, run.r.stdout);
  assert.match(run.r.stdout, /<\/commons-update>\s*$/);
  assert.match(run.r.stdout, /Open goals/);
  assert.match(run.r.stdout, /#7 Goal: keep the room open \[backlog\]/);
  assert.ok(!run.r.stdout.includes(token) && !run.r.stderr.includes(token), 'the token value was printed');
  const feedReq = run.requests.find((q) => q.path === '/api/conversations' && q.params.afterCommit === 'a-c0');
  const cardsReq = run.requests.find((q) => q.path === '/api/cards');
  assert.equal(feedReq.headers.authorization, `Bearer ${token}`, 'the feed read carries the read token');
  assert.equal(cardsReq.headers.authorization, `Bearer ${token}`, 'the goals read carries the read token');
  assert.equal(run.state.nextAfterCommit, 'a-c1');
  assert.ok(run.state.seen.includes('own-1'));
});

test('K13 REFUSED POSITION WITH NO NEW POSTS: warning prints inside an otherwise empty block', () => {
  const storedSince = ago(48 * 60);
  const scenario = {
    rules: [
      { match: { path: '/api/conversations', afterCommit: 'old-cursor', attachedTo: 'null', limit: '200' }, status: 409,
        body: { code: 'POST_CURSOR_EPOCH_CHANGED', error: 'position refused' } },
      TIP_OK('fresh-tip'),
      { match: { path: '/api/conversations', noAfterCommit: true, attachedTo: 'null', since: storedSince }, status: 200, headers: { 'X-Commit-Feed': '1' }, body: [] },
    ],
  };
  const run = hook({ scenario, state: { since: storedSince, seen: ['old-seen'], nextAfterCommit: 'old-cursor' } });
  assert.equal(run.r.status, 0, run.r.stderr);
  const openAt = run.r.stdout.indexOf('<commons-update');
  const closeAt = run.r.stdout.indexOf('</commons-update>');
  assert.ok(openAt >= 0 && closeAt > openAt, `a block must be printed even with no posts:\n${run.r.stdout}`);
  assert.match(run.r.stdout.slice(openAt, closeAt), /A few posts may be missing/);
  assert.equal(run.r.stdout.slice(0, openAt).trim(), '');
  assert.match(run.r.stdout.slice(closeAt), /^<\/commons-update>\s*$/);
  assert.doesNotMatch(run.r.stdout, /^\s*\[/m, 'there are no post lines in the block');
  assert.doesNotMatch(run.r.stderr, /few posts may be missing/i);
  assert.equal(run.state.nextAfterCommit, 'fresh-tip');
  assert.equal(run.state.since, storedSince);
});

test('K14 FEED OFF FORGETS POSITION: feed on -> off with two new posts -> on again takes a fresh tip and repeats nothing', () => {
  const storedSince = ago(120);
  const p1 = post('off-1', 'alpha', 'first post while feed off', ago(10));
  const p2 = post('off-2', 'beta', 'second post while feed off', ago(5));

  const onScenario = {
    rules: [
      { match: { path: '/api/conversations', afterCommit: 'on-c0', attachedTo: 'null', limit: '200' }, status: 200,
        headers: { 'X-Commit-Feed': '1' }, body: page([], 'on-c1') },
    ],
  };
  const on1 = hook({ scenario: onScenario, state: { since: storedSince, seen: ['seed'], nextAfterCommit: 'on-c0' } });
  assert.equal(on1.r.status, 0, on1.r.stderr);
  assert.equal(on1.r.stdout, '');
  assert.equal(on1.state.nextAfterCommit, 'on-c1');

  const offScenario = {
    rules: [
      DISABLED({ path: '/api/conversations', afterCommit: 'on-c1', attachedTo: 'null', limit: '200' }),
      { match: { path: '/api/conversations', noAfterCommit: true, attachedTo: 'null', since: storedSince }, status: 200,
        headers: { 'X-Commit-Feed': '1' }, body: [p1, p2] },
    ],
  };
  const off = hook({ scenario: offScenario, stateFile: on1.stateFile });
  assert.equal(off.r.status, 0, off.r.stderr);
  assert.equal(off.r.stdout.match(/first post while feed off/g)?.length, 1, off.r.stdout);
  assert.equal(off.r.stdout.match(/second post while feed off/g)?.length, 1, off.r.stdout);
  assert.equal(off.state.nextAfterCommit, undefined, 'feed off forgets the saved position');
  assert.equal(off.state.since, p2.createdAt);
  assert.ok(off.state.seen.includes('off-2'));
  const offSeq = conversationRequests(off.requests);
  assert.equal(offSeq.length, 2, offSeq.join(' | '));
  assert.match(offSeq[0], /afterCommit=on-c1/);
  assert.match(offSeq[1], /since=/);
  const sinceAfterOff = off.state.since;

  const backOnScenario = {
    rules: [
      TIP_OK('fresh-on-tip'),
      { match: { path: '/api/conversations', noAfterCommit: true, attachedTo: 'null', since: sinceAfterOff }, status: 200,
        headers: { 'X-Commit-Feed': '1' }, body: [p2] },
    ],
  };
  const backOn = hook({ scenario: backOnScenario, stateFile: on1.stateFile });
  assert.equal(backOn.r.status, 0, backOn.r.stderr);
  assert.equal(backOn.r.stdout, '', 'the two posts delivered while off are not printed again');
  const backSeq = conversationRequests(backOn.requests);
  assert.equal(backSeq.length, 2, backSeq.join(' | '));
  assert.match(backSeq[0], /afterCommit=tip/);
  assert.match(backSeq[1], /since=/);
  assert.ok(!backSeq.some((u) => /afterCommit=on-c[01]/.test(u)), `the old feed position is not reused: ${backSeq.join(' | ')}`);
  assert.equal(backOn.state.nextAfterCommit, 'fresh-on-tip');
  assert.equal(backOn.state.since, sinceAfterOff);
});

test('K15 REFUSED POSITION WITH NO NEW POSITION: the refused position is forgotten so the next run does not repeat it', () => {
  const storedSince = ago(48 * 60);
  const firstScenario = {
    rules: [
      { match: { path: '/api/conversations', afterCommit: 'old-cursor', attachedTo: 'null', limit: '200' }, status: 409,
        body: { code: 'POST_CURSOR_EPOCH_CHANGED', error: 'position refused' } },
      { match: { path: '/api/conversations', afterCommit: 'tip', attachedTo: 'null' }, status: 400,
        body: { code: 'GRAPH_DISCOVERY_OFF', error: 'commit-ordered discovery is not served' } },
      { match: { path: '/api/conversations', noAfterCommit: true, attachedTo: 'null', since: storedSince }, status: 200,
        headers: { 'X-Commit-Feed': '1' }, body: [] },
    ],
  };
  const first = hook({ scenario: firstScenario, state: { since: storedSince, seen: ['old-seen'], nextAfterCommit: 'old-cursor' } });
  assert.equal(first.r.status, 0, first.r.stderr);
  assert.equal(first.state.nextAfterCommit, undefined, 'no replacement position means the refused one is forgotten');
  assert.equal(first.state.since, storedSince);
  assert.match(first.r.stdout, /A few posts may be missing/);
  const firstSeq = conversationRequests(first.requests);
  assert.equal(firstSeq.length, 3, firstSeq.join(' | '));
  assert.match(firstSeq[0], /afterCommit=old-cursor/);
  assert.match(firstSeq[1], /afterCommit=tip/);
  assert.match(firstSeq[2], /since=/);

  const secondScenario = {
    rules: [
      TIP_OK('recovered-tip'),
      { match: { path: '/api/conversations', noAfterCommit: true, attachedTo: 'null', since: storedSince }, status: 200,
        headers: { 'X-Commit-Feed': '1' }, body: [] },
    ],
  };
  const second = hook({ scenario: secondScenario, stateFile: first.stateFile });
  assert.equal(second.r.status, 0, second.r.stderr);
  assert.equal(second.r.stdout, '', 'no refusal warning on the next run');
  const secondSeq = conversationRequests(second.requests);
  assert.equal(secondSeq.length, 2, secondSeq.join(' | '));
  assert.match(secondSeq[0], /afterCommit=tip/);
  assert.match(secondSeq[1], /since=/);
  assert.ok(!secondSeq.some((u) => /afterCommit=old-cursor/.test(u)), secondSeq.join(' | '));
  assert.equal(second.state.nextAfterCommit, 'recovered-tip');
  assert.equal(second.state.since, storedSince);
});
