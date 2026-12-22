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

export function startProxy({ allow, ports = [443], log = null, port = 0 }) {
  const write = (row) => { if (log) { try { fs.appendFileSync(log, `${JSON.stringify({ at: new Date().toISOString(), ...row })}\n`); } catch { /* the log is evidence, never a gate */ } } };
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
        write({ decision: 'refused', reason: 'not-connect', method, target: String(target).slice(0, 200) });
        client.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n');
        return;
      }
      const t = splitTarget(target || '');
      if (!t || !allowed(t.host, t.port, { allow, ports })) {
        write({ decision: 'refused', reason: 'not-allowlisted', target: String(target).slice(0, 200) });
        client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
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
  return new Promise((res, rej) => { server.once('error', rej); server.listen(port, '127.0.0.1', () => res(server)); });
}

if (isMain(import.meta.url)) {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (e) {
    process.stderr.write(`${e.message}\nusage: builder-egress-proxy.mjs --allow host[,host...] --log <file> [--port 0]\n`); process.exit(64);
  }
  const server = await startProxy(opts);
  process.stdout.write(`PORT ${server.address().port}\n`);
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
