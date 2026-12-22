#!/usr/bin/env node
// #2387 — the ONE way out of a supervised build: an allowlisting HTTPS relay that runs OUTSIDE the sandbox.
//
// On 2026-12-17 the #2385 build runs showed that bc-build's sandbox (#1630) stopped writes and the live ports, but let
// the builder reach any host: each run sent a Telegram note because its prompt said to. A macOS sandbox profile can
// filter outbound traffic by port and by "localhost", never by host NAME, so a profile alone cannot say "the model
// endpoint and nothing else". This relay can. The sandbox lets the builder connect to localhost only; the builder's
// HTTPS_PROXY points here; this process tunnels a CONNECT only when the host is on the allowlist and the port is 443,
// and writes one JSON line per decision to --log, so a refusal is evidence of what a build tried to reach.
//
//   node scripts/builder-egress-proxy.mjs --allow opencode.ai[,host...] --log <file> [--port 0]
// prints `PORT <n>` on stdout once listening, then runs until SIGTERM/SIGINT.
//
// Only CONNECT is served. A plain-HTTP request (an absolute URI) is refused: nothing a builder needs travels in clear
// text, and serving it would mean parsing and forwarding arbitrary requests. A host matches only when it EQUALS an
// allowlist entry, after lowercasing and dropping one trailing dot: no subdomains (review, 12-17), no patterns, no IP
// literals. THREAT MODEL, stated so nobody reads more into it: the relay trusts this machine's resolver for the
// allowlisted name (it does not pin addresses), and it sees only the CONNECT target, never the TLS contents, so what a
// build sends TO the allowlisted host is not inspected.
//
// #2540 — a build that retried a blocked host 4.65 million times wrote 540 MB here. The first FULL_ROWS decisions of each
// kind (decision, reason, target) are still written one per line; after that they are COUNTED, and the count goes to the
// log as `{ …, repeats: n, since }` every FLUSH_MS and at stop. A reader totals `repeats ?? 1`. Kinds are tracked up to
// MAX_KINDS; past that, new targets are counted together under OTHER_TARGETS, so a build inventing hosts cannot grow the
// log or this process without limit. A host refused more than SLOW_AFTER times gets its refusals SLOW_MS late, for at
// most MAX_HELD connections at once (more than that are answered straight away, so held sockets stay bounded too).

import { isMain } from '../core/is-main.mjs';
import net from 'node:net';
import fs from 'node:fs';

export function parseArgs(argv) {
  const out = { allow: [], log: null, port: 0, ports: [443] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]; const v = argv[i + 1];
    if (k === '--allow') { out.allow.push(...String(v ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)); i++; }
    else if (k === '--log') { out.log = v; i++; }
    else if (k === '--port') { out.port = Number(v); i++; }
    else throw new Error(`builder-egress-proxy: unknown argument ${JSON.stringify(k)}`);
  }
  if (!out.allow.length) throw new Error('builder-egress-proxy: --allow needs at least one host (an empty allowlist is a sandbox with no model)');
  for (const h of out.allow) if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(h)) throw new Error(`builder-egress-proxy: ${JSON.stringify(h)} is not a hostname`);
  if (!Number.isInteger(out.port) || out.port < 0 || out.port > 65535) throw new Error('builder-egress-proxy: bad --port');
  return out;
}

const isIpLiteral = (h) => net.isIP(h.replace(/^\[|\]$/g, '')) !== 0;

/** Does host:port pass? Pure, so the rows can test the rule without a socket. */
export function allowed(host, port, { allow, ports = [443] }) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  if (!h || isIpLiteral(h)) return false;
  if (!ports.includes(Number(port))) return false;
  return allow.includes(h);
}

/** Parse "host:port" from a CONNECT target, IPv6 brackets included. */
export function splitTarget(target) {
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(target) || /^([^:]+):(\d+)$/.exec(target);
  return m ? { host: m[1], port: Number(m[2]) } : null;
}

export const FULL_ROWS = 20;
export const FLUSH_MS = 5000;
export const MAX_KINDS = 1000;
export const OTHER_TARGETS = '(other targets)';
export const SLOW_AFTER = 100;
export const SLOW_MS = 250;
export const MAX_HELD = 200;

/** The decision log, bounded: see the #2540 note at the top. `record` returns how many of that kind it has seen. */
export function createDecisionLog(log, { fullRows = FULL_ROWS, maxKinds = MAX_KINDS, now = () => new Date().toISOString() } = {}) {
  const kinds = new Map();
  const append = (text) => { if (log && text) { try { fs.appendFileSync(log, text); } catch { /* the log is evidence, never a gate */ } } };
  const line = (row) => `${JSON.stringify({ at: now(), ...row })}\n`;
  function record(row) {
    let kept = row; let key = JSON.stringify([row.decision, row.reason ?? row.error ?? null, row.target]);
    if (!kinds.has(key) && kinds.size >= maxKinds) {
      kept = { decision: row.decision, ...(row.reason ? { reason: row.reason } : {}), target: OTHER_TARGETS };
      key = JSON.stringify([row.decision, row.reason ?? null, OTHER_TARGETS]);
    }
    let k = kinds.get(key);
    if (!k) { k = { row: kept, seen: 0, repeats: 0, since: null }; kinds.set(key, k); }
    k.seen += 1;
    if (k.seen <= fullRows) append(line(kept));
    else { if (!k.repeats) k.since = now(); k.repeats += 1; }
    return k.seen;
  }
  function flush() {
    let text = '';
    for (const k of kinds.values()) if (k.repeats) { text += line({ ...k.row, repeats: k.repeats, since: k.since }); k.repeats = 0; k.since = null; }
    append(text);
  }
  return { record, flush };
}

export function startProxy({ allow, ports = [443], log = null, port = 0, slowAfter = SLOW_AFTER, slowMs = SLOW_MS, flushMs = FLUSH_MS }) {
  const decisions = createDecisionLog(log);
  const write = (row) => decisions.record(row);
  const flushing = setInterval(decisions.flush, flushMs); flushing.unref();
  let held = 0;
  const refuse = (client, seen, reply) => {
    if (seen <= slowAfter || held >= MAX_HELD || !(slowMs > 0)) { client.end(reply); return; }
    held += 1;
    let settled = false; const release = () => { if (!settled) { settled = true; held -= 1; } };
    const timer = setTimeout(() => { release(); client.end(reply); }, slowMs);
    client.once('close', () => { clearTimeout(timer); release(); });
  };
  const server = net.createServer((client) => {
    let head = Buffer.alloc(0);
    client.on('error', () => {});
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) { if (head.length > 16384) client.destroy(); return; }
      client.removeListener('data', onData);
      const [line] = head.subarray(0, end).toString('latin1').split('\r\n');
      const [method, target] = line.split(' ');
      if (method !== 'CONNECT') {
        const seen = write({ decision: 'refused', reason: 'not-connect', method: String(method).slice(0, 20), target: String(target).slice(0, 200) });
        refuse(client, seen, 'HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n');
        return;
      }
      const t = splitTarget(target || '');
      if (!t || !allowed(t.host, t.port, { allow, ports })) {
        const seen = write({ decision: 'refused', reason: 'not-allowlisted', target: String(target).slice(0, 200) });
        refuse(client, seen, 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      const upstream = net.connect(t.port, t.host, () => {
        write({ decision: 'tunneled', target });
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const rest = head.subarray(end + 4);
        if (rest.length) upstream.write(rest);
        client.pipe(upstream); upstream.pipe(client);
      });
      upstream.on('error', (e) => { write({ decision: 'upstream-error', target, error: e.code || e.message }); client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n'); });
      client.on('close', () => upstream.destroy());
    };
    client.on('data', onData);
  });
  server.flushLog = decisions.flush;
  server.once('close', () => { clearInterval(flushing); decisions.flush(); });
  return new Promise((res, rej) => { server.once('error', rej); server.listen(port, '127.0.0.1', () => res(server)); });
}

if (isMain(import.meta.url)) {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) {
    process.stderr.write(`${e.message}\nusage: builder-egress-proxy.mjs --allow host[,host...] --log <file> [--port 0]\n`); process.exit(64);
  }
  const server = await startProxy(opts);
  process.stdout.write(`PORT ${server.address().port}\n`);
  // The counts are written BEFORE close: close waits for open connections, and a second signal must not lose them.
  const stop = () => { server.flushLog(); server.close(() => process.exit(0)); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
