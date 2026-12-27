// Test-only preload (#2720): names listed in STAND_IN_HOSTS resolve to 127.0.0.1 in THIS process, so a test can give a
// model an address the place rule counts as outside (a dotted public-looking name) while the call still reaches a stand-in
// server on this machine. Loaded with `--import`; nothing in the product reads it.
import dns from 'node:dns';
const names = new Set(String(process.env.STAND_IN_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
const real = dns.lookup;
dns.lookup = function lookup(hostname, options, callback) {
  if (typeof options === 'function') { callback = options; options = {}; }
  if (!names.has(String(hostname).toLowerCase())) return real.call(dns, hostname, options, callback);
  const all = typeof options === 'object' && options?.all;
  return process.nextTick(() => (all ? callback(null, [{ address: '127.0.0.1', family: 4 }]) : callback(null, '127.0.0.1', 4)));
};
