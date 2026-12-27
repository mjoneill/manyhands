/**
 * #2720 — the backup place rule asks "is it on a private address?", not "is it on this machine?". An agent whose own
 * model is on a private address (this machine, or another computer on the same home or office network) keeps its
 * conversations there, so it is never given a backup outside it. "Can't tell" means no on both sides: an own-model
 * address that can't be read counts as private, a backup address that can't be read counts as outside.
 *
 * Not covered, and the page says so: a public-looking name that points back at a private machine counts as outside.
 *
 * P0 every kind in the rule, one example each, classified.
 * P1 a private own model is refused an outside backup at create, for every private kind (red on #2716's rule for all
 *    but loopback); an outside own model keeps its outside backup.
 * P2 moved: the own model moved onto a private address (by key and by spec) under an outside backup is refused; a
 *    backup whose registered address moves outside is given no spec on the wire, and the loop's own check agrees.
 * P3 unreadable addresses: own side private, backup side outside.
 * Made-up seats and models throughout; the only real address is this machine's own (read at run time, never printed).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { startRestServer, makeBoardFixture } from './helpers/harness.mjs';
import { placeOf, backupPlaceError, usableBackup } from '../core/backup-model.mjs';

async function api(base, method, p, body) {
  const r = await fetch(`${base}${p}`, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, body: json, text };
}
const spec = (baseUrl) => ({ model: 'm', protocol: 'openai-completions', ...(baseUrl === undefined ? {} : { baseUrl }) });
const ownIp = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
const ownIp6 = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv6' && !i.internal && !/^fe80/i.test(i.address))?.address;
const host = os.hostname().toLowerCase();

const PRIVATE = [
  ['loopback name', 'http://localhost:11434'], ['a .localhost name', 'http://app.localhost:8080'],
  ['IPv4 loopback', 'http://127.0.0.5:8080'], ['IPv6 loopback', 'http://[::1]:8080'],
  ['IPv4-mapped loopback', 'http://[::ffff:127.0.0.1]:8080'], ['the any address', 'http://0.0.0.0:8080'],
  ['10/8', 'http://10.1.2.3:11434'], ['172.16/12', 'http://172.20.0.4:11434'], ['192.168/16', 'http://192.168.1.20:11434'],
  ['link-local 169.254/16', 'http://169.254.10.10:11434'], ['the shared range 100.64/10', 'http://100.100.1.1:11434'],
  ['IPv6 unique-local fc00::/7', 'http://[fd12:3456::1]:11434'], ['IPv6 link-local fe80::/10', 'http://[fe80::1]:11434'],
  ['IPv4-mapped private', 'http://[::ffff:192.168.1.20]:11434'],
  ['a name with no dot', 'http://nas:11434'], ['.local', 'http://scrumboard.local:11434'], ['.lan', 'http://box.lan:11434'],
  ['.internal', 'http://gpu.internal:11434'], ['.home.arpa', 'http://gpu.home.arpa:11434'], ['.ts.net', 'http://gpu.tail1234.ts.net:11434'],
  ['this machine\'s name', `http://${host}:11434`], ['a name ending in a dot', 'http://localhost.:11434'], ['a .lan name ending in a dot', 'http://box.lan.:11434'],
  ['a no-dot name ending in a dot', 'http://nas.:11434'], ['this machine\'s name ending in a dot', `http://${host}.:11434`], ['this machine\'s .local name', `http://${host.replace(/\.local$/, '')}.local:11434`],
  ...(ownIp ? [['this machine\'s own IPv4 address', `http://${ownIp}:11434`]] : []),
  ...(ownIp6 ? [['this machine\'s own IPv6 address', `http://[${ownIp6}]:11434`]] : []),
];
const OUTSIDE = [
  ['a provider name', 'https://api.provider-a.example/v1'], ['a public IPv4 literal', 'http://8.8.4.4:11434'],
  ['a public IPv6 literal', 'http://[2001:4860::8844]:11434'], ['a name that only starts like localhost', 'https://localhost.far.example/v1'],
  ['a name that only ends like a private suffix', 'https://notlocal.example/v1'], ['172.32 is past 172.16/12', 'http://172.32.0.1:11434'],
  ['100.128 is past 100.64/10', 'http://100.128.0.1:11434'],
];

test('P0 every kind in the rule is classified: private, outside, or unknown', (t) => {
  for (const [kind, url] of PRIVATE) assert.equal(placeOf(spec(url)), 'private', `${kind} is private`);
  for (const [kind, url] of OUTSIDE) assert.equal(placeOf(spec(url)), 'outside', `${kind} is outside`);
  assert.equal(placeOf(spec(undefined)), 'private', 'no address is the adapter\'s local default');
  assert.equal(placeOf(spec('http://[not an address')), 'unknown', 'an address that cannot be read is unknown');
  assert.equal(placeOf(spec('not a url')), 'unknown');
  // review: on a computer with no network there is no own address to test; that one row is skipped (and said), not failed
  if (!ownIp) t.diagnostic('no non-loopback IPv4 address on this machine: the own-address row did not run');
});

test('P1 a private own model is refused an outside backup at create, for every private kind; outside keeps outside', async () => {
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    const base = srv.baseUrl;
    assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key: 'far', model: 'far-1', protocol: 'openai-completions', baseUrl: 'https://api.provider-a.example/v1' })).status, 201);
    let i = 0;
    for (const [kind, url] of PRIVATE) {
      i += 1;
      assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key: `own-${i}`, model: `own-${i}`, protocol: 'openai-completions', baseUrl: url })).status, 201, kind);
      const r = await api(base, 'POST', '/api/agents', { seatKey: `s${i}`, prompt: 'You are s.', modelKey: `own-${i}`, backupModelKey: 'far', by: 'ada' });
      assert.equal(r.status, 400, `${kind}: ${r.text}`);
      assert.match(r.text, /private address/, kind);
    }
    assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key: 'far2', model: 'far-2', protocol: 'openai-completions', baseUrl: 'https://api.provider-b.example/v1' })).status, 201);
    assert.equal((await api(base, 'POST', '/api/agents', { seatKey: 'cloud', prompt: 'You are cloud.', modelKey: 'far2', backupModelKey: 'far', by: 'ada' })).status, 201, 'an outside agent keeps an outside backup');
    assert.equal((await api(base, 'POST', '/api/agents', { seatKey: 'home', prompt: 'You are home.', modelKey: 'own-7', backupModelKey: 'own-9', by: 'ada' })).status, 201, 'private with a private backup is fine');
  } finally { await srv.stop(); }
});

test('P2 moved: the own model moved onto a private address is refused; a backup moved outside is dropped on the wire and by the loop', async () => {
  // An agent's own model is a copy taken when it is set, so it moves only through the agent (PATCH /api/agents, modelKey or
  // model); a registered backup is read live, so it moves when its registered model's address does (PATCH /api/models).
  const srv = await startRestServer({ board: makeBoardFixture({ cards: [], nextShortId: 1 }) });
  try {
    const base = srv.baseUrl;
    for (const [key, url] of [['cloud', 'https://api.provider-b.example/v1'], ['far', 'https://api.provider-a.example/v1'], ['lan', 'http://192.168.1.20:11434'], ['lan2', 'http://10.0.0.7:11434']]) {
      assert.equal((await api(base, 'POST', '/api/models', { by: 'ada', key, model: `${key}-1`, protocol: 'openai-completions', baseUrl: url })).status, 201);
    }
    assert.equal((await api(base, 'POST', '/api/agents', { seatKey: 'pip', prompt: 'You are pip.', modelKey: 'cloud', backupModelKey: 'far', by: 'ada' })).status, 201);
    let r = await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', modelKey: 'lan' });
    assert.equal(r.status, 400, `own model moved by key onto a LAN address: ${r.text}`); assert.match(r.text, /private address/);
    r = await api(base, 'PATCH', '/api/agents/pip', { by: 'ada', model: { model: 'raw-1', protocol: 'openai-completions', baseUrl: 'http://scrumboard.local:8080/v1' } });
    assert.equal(r.status, 400, `own model moved by spec onto a .local name: ${r.text}`); assert.match(r.text, /private address/);
    // the backup's side: a LAN agent with a LAN backup, then the backup's registered address moves outside
    assert.equal((await api(base, 'POST', '/api/agents', { seatKey: 'home', prompt: 'You are home.', modelKey: 'lan', backupModelKey: 'lan2', by: 'ada' })).status, 201);
    assert.equal((await api(base, 'PATCH', '/api/models/lan2', { by: 'ada', baseUrl: 'https://api.provider-c.example/v1' })).status, 200);
    const a = (await api(base, 'GET', '/api/agents')).body.find((x) => x.seatKey === 'home');
    assert.equal(a.backupModel?.spec, undefined, 'no spec, so nothing can call it');
    assert.match(a.backupModel?.refused || '', /private address/);
    assert.equal(usableBackup({ model: spec('http://192.168.1.20:11434'), backupModel: { key: 'lan2', spec: spec('https://api.provider-c.example/v1') } }), null, 'the loop\'s own check refuses it too');
  } finally { await srv.stop(); }
});

test('P3 an address that cannot be read: private on the own side, outside on the backup side', () => {
  assert.match(backupPlaceError(spec('http://[bad'), spec('https://api.provider-a.example/v1'), 'far') || '', /private address/, 'unreadable own + outside backup: refused');
  assert.match(backupPlaceError(spec('http://localhost:11434'), spec('http://[bad'), 'odd') || '', /private address/, 'private own + unreadable backup: refused');
  assert.equal(backupPlaceError(spec('https://api.provider-b.example/v1'), spec('http://[bad'), 'odd'), null, 'outside own: any backup');
  assert.equal(backupPlaceError(spec('http://localhost:11434'), spec('http://10.0.0.2:8080'), 'lan'), null, 'private own + private backup: fine');
});
