/**
 * #2548 — a network error during a database update is not a disk fault, and must not latch the executor.
 *
 * The scan (#2527) refuses LOAD/SERVICE in an /update before parsing. This file drives `Executor.update` directly, as if
 * the scan were switched off, on scratch stores: a LOAD to a port nobody listens on raises a network error from pyoxigraph
 * (ConnectionRefusedError, an OSError) inside `update()`. Before #2548 the except OSError latch treated that as a storage
 * fault, set `degraded`, and refused every later write until a restart.
 *
 * Rows:
 *   N1  the refused LOAD fails with NetworkUpdateError, stores nothing, leaves `degraded` None, and the next write applies.
 *   N2  CONTROL: a real OSError we cannot name as a network error (a PermissionError from a read-only store directory) still
 *       latches `degraded`, as today.
 *   N3  `is_network_error` says yes only to the named network shapes: refused/reset/aborted connections, gaierror and a
 *       network errno. TimeoutError, BrokenPipeError, a generic OSError and PermissionError are false.
 *   N4  a flush that times out (ETIMEDOUT) latches even for an ordinary INSERT — flush has no network path.
 *   N5  an ordinary INSERT (no LOAD/SERVICE) whose update times out latches — only LOAD/SERVICE can be a network failure.
 *   N6  an ordinary INSERT whose update raises ConnectionRefusedError latches too: without LOAD/SERVICE it is a disk fault.
 *   N7  an INSERT before a failed LOAD is rolled back with it (all-or-nothing): own error, nothing stored, next write works.
 *
 * Without a python with pyoxigraph the rows are SKIPPED, and a skip is not a pass.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PY = process.env.GRAPH_EXECUTOR_PYTHON || path.join(ROOT, 'graph-executor', '.venv', 'bin', 'python');
const HAVE_PY = fs.existsSync(PY) && spawnSync(PY, ['-c', 'import pyoxigraph'], { stdio: 'ignore' }).status === 0;
const SKIP = !HAVE_PY ? `UNAVAILABLE: no python with pyoxigraph at ${PY}` : process.getuid?.() === 0 ? 'UNAVAILABLE: root' : false;
const TMP = [];
const mkStore = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'net2548-')); TMP.push(d); return d; };
test.after(() => { for (const d of TMP) { try { fs.chmodSync(d, 0o755); } catch { /* gone */ } try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* gone */ } } });

function run(script, store) {
  const r = spawnSync(PY, ['-c', script, store, path.join(ROOT, 'graph-executor')], { encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 0, `python exited ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
  return r;
}

test('N1 (#2548) a refused LOAD during an update fails that update only: own error, nothing stored, next write applies', { skip: SKIP, timeout: 120000 }, () => {
  const store = mkStore();
  run(String.raw`
import socket, sys
sys.path.insert(0, sys.argv[2])
import executor as exmod
store = sys.argv[1]

def closed_port():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); port = s.getsockname()[1]; s.close(); return port

e = exmod.Executor(store, 'net-2548', create=True)
before = len(e.store)
try:
    e.update(f'LOAD <http://127.0.0.1:{closed_port()}/x> INTO GRAPH <urn:ex:g>', 'urn:ex:op/net-1')
    raise AssertionError('LOAD to a closed port unexpectedly succeeded')
except exmod.NetworkUpdateError as err:
    assert 'network error' in str(err), str(err)
    assert 'not a storage fault' in str(err), str(err)
    assert isinstance(err.__cause__, ConnectionRefusedError), repr(err.__cause__)
assert e.degraded is None, e.degraded
assert len(e.store) == before, f'the failed update stored something ({len(e.store)} != {before})'
e.update('INSERT DATA { GRAPH <urn:ex:g> { <urn:ex:s> <urn:ex:p> "ok" } }', 'urn:ex:op/net-2')
assert len(e.store) == before + 1, f'the next write did not land ({len(e.store)} != {before + 1})'
assert e.degraded is None, e.degraded
`, store);
});

test('N2 (#2548 CONTROL) an OSError that is not a named network error still latches degraded, as today', { skip: SKIP, timeout: 120000 }, () => {
  const store = mkStore();
  run(String.raw`
import os, sys
sys.path.insert(0, sys.argv[2])
import executor as exmod
store = sys.argv[1]
e = exmod.Executor(store, 'net-2548', create=True)
os.chmod(store, 0o555)
try:
    try:
        e.update('INSERT DATA { GRAPH <urn:ex:g> { <urn:ex:s> <urn:ex:p> "no" } }', 'urn:ex:op/net-3')
        raise AssertionError('a write to a read-only store directory unexpectedly succeeded')
    except exmod.NetworkUpdateError as err:
        raise AssertionError(f'a PermissionError was classified as a network error: {err}')
    except OSError as err:
        assert not isinstance(err, ConnectionError), repr(err)
    assert e.degraded is not None, 'a storage OSError did not latch degraded'
    assert e.degraded.get('failedOpId') == 'urn:ex:op/net-3', e.degraded
finally:
    os.chmod(store, 0o755)
`, store);
});

test('N3 (#2548) is_network_error is yes only for the named network shapes', { skip: SKIP, timeout: 60000 }, () => {
  const store = mkStore();
  run(String.raw`
import errno, socket, sys
sys.path.insert(0, sys.argv[2])
import executor as exmod
assert exmod.is_network_error(ConnectionRefusedError('Connection refused'))
assert exmod.is_network_error(ConnectionResetError('Connection reset'))
assert exmod.is_network_error(ConnectionAbortedError('connection aborted'))
assert exmod.is_network_error(socket.gaierror('name not known'))
assert exmod.is_network_error(OSError(errno.EHOSTUNREACH, 'no route'))
assert not exmod.is_network_error(TimeoutError('timed out'))
assert not exmod.is_network_error(TimeoutError(errno.ETIMEDOUT, 'Operation timed out'))
assert not exmod.is_network_error(BrokenPipeError(errno.EPIPE, 'Broken pipe'))
assert not exmod.is_network_error(PermissionError('disk permission denied'))
assert not exmod.is_network_error(OSError('disk I/O error'))
assert not exmod.is_network_error(OSError(errno.EIO, 'I/O error'))
assert not exmod.is_network_error(ValueError('not an OS error'))
`, store);
});

const PROXY = String.raw`
class P:
    def __init__(self, real, where, err):
        self.real, self.where, self.err, self.on = real, where, err, True
    def __getattr__(self, k):
        f = getattr(self.real, k)
        if k == self.where and self.on:
            def g(*a, **kw):
                self.on = False
                raise self.err
            return g
        return f
    def __len__(self):
        return len(self.real)
INS = 'INSERT DATA { GRAPH <urn:ex:g> { <urn:ex:s> <urn:ex:p> "v" } }'
`;

test('N4 (#2548) a flush that times out still latches for an ordinary INSERT', { skip: SKIP, timeout: 60000 }, () => {
  const store = mkStore();
  run(String.raw`
import errno, sys
sys.path.insert(0, sys.argv[2])
import executor as exmod
` + PROXY + String.raw`
e = exmod.Executor(sys.argv[1], 'net-2548', create=True)
real = e.store
n = len(real)
e.store = P(real, 'flush', TimeoutError(errno.ETIMEDOUT, 'Operation timed out'))
try:
    e.update(INS, 'urn:ex:op/net-4')
    raise AssertionError('the INSERT unexpectedly succeeded')
except exmod.NetworkUpdateError as err:
    raise AssertionError(f'a flush timeout was classified as a network error: {err}')
except OSError:
    pass
assert e.degraded is not None, 'a flush timeout did not latch degraded'
assert e.degraded.get('failedOpId') == 'urn:ex:op/net-4', e.degraded
assert len(real) == n + 1, f'the row and failed flush are not both measured ({len(real)} != {n + 1})'
`, store);
});

test('N5 (#2548) an ordinary INSERT whose update times out latches: only LOAD/SERVICE can be a network error', { skip: SKIP, timeout: 60000 }, () => {
  const store = mkStore();
  run(String.raw`
import errno, sys
sys.path.insert(0, sys.argv[2])
import executor as exmod
` + PROXY + String.raw`
e = exmod.Executor(sys.argv[1], 'net-2548', create=True)
real = e.store
n = len(real)
e.store = P(real, 'update', TimeoutError(errno.ETIMEDOUT, 'Operation timed out'))
try:
    e.update(INS, 'urn:ex:op/net-5')
    raise AssertionError('the INSERT unexpectedly succeeded')
except exmod.NetworkUpdateError as err:
    raise AssertionError(f'an ordinary INSERT timeout was classified as a network error: {err}')
except OSError:
    pass
assert e.degraded is not None, 'an ordinary INSERT timeout did not latch degraded'
assert len(real) == n, 'the failed stand-in update stored something'
`, store);
});

test('N6 (#2548) an ordinary INSERT whose update raises ConnectionRefusedError still latches: no LOAD/SERVICE in the text', { skip: SKIP, timeout: 60000 }, () => {
  const store = mkStore();
  run(String.raw`
import sys
sys.path.insert(0, sys.argv[2])
import executor as exmod
` + PROXY + String.raw`
e = exmod.Executor(sys.argv[1], 'net-2548', create=True)
real = e.store
n = len(real)
e.store = P(real, 'update', ConnectionRefusedError('Connection refused'))
try:
    e.update(INS, 'urn:ex:op/net-6')
    raise AssertionError('the INSERT unexpectedly succeeded')
except exmod.NetworkUpdateError as err:
    raise AssertionError(f'an ordinary INSERT connection error was classified as network: {err}')
except OSError:
    pass
assert e.degraded is not None, 'an ordinary INSERT connection error did not latch degraded'
assert len(real) == n, 'the failed stand-in update stored something'
`, store);
});

test('N7 (#2548) an INSERT before a failed LOAD is rolled back with it: nothing stored, degraded stays None', { skip: SKIP, timeout: 60000 }, () => {
  const store = mkStore();
  run(String.raw`
import socket, sys
sys.path.insert(0, sys.argv[2])
import executor as exmod
e = exmod.Executor(sys.argv[1], 'net-2548', create=True)
before = len(e.store)
s = socket.socket(); s.bind(('127.0.0.1', 0)); port = s.getsockname()[1]; s.close()
body = ('INSERT DATA { GRAPH <urn:ex:g> { <urn:ex:x> <urn:ex:p> "before-load" } } ;\n'
        f'LOAD <http://127.0.0.1:{port}/x> INTO GRAPH <urn:ex:g>')
try:
    e.update(body, 'urn:ex:op/net-7')
    raise AssertionError('the insert+LOAD unexpectedly succeeded')
except exmod.NetworkUpdateError as err:
    assert 'network error' in str(err), str(err)
assert e.degraded is None, e.degraded
assert len(e.store) == before, f'the INSERT before the failed LOAD was not rolled back ({len(e.store)} != {before})'
e.update('INSERT DATA { GRAPH <urn:ex:g> { <urn:ex:s> <urn:ex:p> "ok" } }', 'urn:ex:op/net-8')
assert len(e.store) == before + 1, 'the next write did not land'
assert e.degraded is None
`, store);
});
