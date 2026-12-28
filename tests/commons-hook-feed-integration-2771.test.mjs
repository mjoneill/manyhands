/**
 * #2771 — scripts/commons-hook.mjs against a real board with the graph conversations unit enabled.
 *
 * The hook's first run asks the tip, prints the since window and saves a commit cursor. Later runs read the commit feed:
 * a new post is printed once, a post removed (redacted) before the next run is not printed, and a quiet run prints
 * nothing and leaves its state untouched. Without a python with pyoxigraph the test is SKIPPED, and a skip is not a pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startRestServer, makeBoardFixture, PROJECT_DIR } from './helpers/harness.mjs';
import { HAVE_PY, tmpStore, startExecutor, killExecutor } from './helpers/graph-executor-proc.mjs';
import { createGraphClient } from '../core/graph-client.mjs';

const SKIP = HAVE_PY ? false : 'UNAVAILABLE: no python with pyoxigraph (a skip is not a pass)';
const DSID = 'ch2771-test';
const PERSON = 'https://scrumboard.local/person/';
const SCRIPT = path.join(PROJECT_DIR, 'scripts', 'commons-hook.mjs');

async function stack(body) {
  let store, exec, rest, stateDir;
  try {
    store = tmpStore('ch2771-store-');
    exec = await startExecutor({ store, datasetId: DSID, create: true });
    rest = await startRestServer({
      board: makeBoardFixture({ conversations: [] }),
      env: { SCRUM_GRAPH_DATASET_ID: DSID, SCRUM_GRAPH_EXECUTOR_URL: exec.baseUrl, SCRUM_GRAPH_UNIT_CONVERSATIONS: '1' },
    });
    stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2771-state-'));
    const stateFile = path.join(stateDir, 'state.json');
    const graph = createGraphClient({ baseUrl: exec.baseUrl, expectedDatasetId: DSID });
    const api = async (method, route, payload) => {
      const res = await fetch(`${rest.baseUrl}${route}`, {
        method, headers: { 'Content-Type': 'application/json' },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        signal: AbortSignal.timeout(30000),
      });
      const raw = await res.text();
      return { status: res.status, text: raw, body: raw ? JSON.parse(raw) : null };
    };
    const state = {
      api, graph, stateFile,
      post: async (author, text) => {
        const r = await api('POST', '/api/conversations', { author, body: text });
        assert.equal(r.status, 201, `post refused: ${r.status} ${r.text}`);
        return r.body;
      },
      redact: async (id) => {
        const r = await graph.update({ kind: 'post.redact', opId: `urn:ex:op/redact/${id}`, actor: `${PERSON}alpha`,
          post: { id }, authorityRef: 'test-authority-ref', occurredAt: new Date().toISOString() });
        assert.equal(r.outcome, 'APPLIED', JSON.stringify(r));
      },
      hook: () => spawnSync(process.execPath, [SCRIPT], {
        encoding: 'utf8',
        env: { ...process.env, SCRUM_SEAT_TOKEN_FILE: '', SCRUM_COMMONS_HOOK_SEAT: '', SCRUM_BOARD_URL: rest.baseUrl,
          SCRUM_COMMONS_HOOK_STATE: stateFile },
      }),
      state: () => JSON.parse(fs.readFileSync(stateFile, 'utf8')),
    };
    return await body(state);
  } finally {
    if (rest) await rest.stop();
    if (exec) await killExecutor(exec);
    if (store) fs.rmSync(store, { recursive: true, force: true });
    if (stateDir) fs.rmSync(stateDir, { recursive: true, force: true });
  }
}

test('#2771 REAL BOARD FEED: first run, a new post, a removed post, then a quiet run', { skip: SKIP, timeout: 120000 }, async () => {
  await stack(async (s) => {
    await s.post('alpha', 'first run post');
    const first = s.hook();
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /alpha: first run post/);
    const afterFirst = s.state();
    assert.match(String(afterFirst.nextAfterCommit), /^gc1\./, 'the first run saves a commit-feed position');

    await s.post('beta', 'new post after first run');
    const second = s.hook();
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /beta: new post after first run/);
    assert.doesNotMatch(second.stdout, /first run post/);
    const afterSecond = s.state();
    assert.match(String(afterSecond.nextAfterCommit), /^gc1\./);
    assert.notEqual(afterSecond.nextAfterCommit, afterFirst.nextAfterCommit, 'the feed position advances past the new post');

    const removed = await s.post('alpha', 'this post will be removed');
    await s.redact(removed.id);
    const third = s.hook();
    assert.equal(third.status, 0, third.stderr);
    assert.equal(third.stdout, '', 'a removed post is not printed');
    const afterRemoved = s.state();
    assert.notEqual(afterRemoved.nextAfterCommit, afterSecond.nextAfterCommit, 'the feed position advances past the removal');

    const beforeQuiet = fs.readFileSync(s.stateFile, 'utf8');
    const quiet = s.hook();
    assert.equal(quiet.status, 0, quiet.stderr);
    assert.equal(quiet.stdout, '', 'a quiet run prints nothing');
    assert.equal(fs.readFileSync(s.stateFile, 'utf8'), beforeQuiet, 'a quiet run leaves the state unchanged');
  });
});
