/**
 * No-network fetch stand-in for tests/commons-hook-2771.test.mjs.
 *
 * The test runner loads this with `node --import` before the hook. It records every request to a JSONL file and answers
 * from a small scenario file, so the hook can be exercised end to end in a fence that blocks loopback sockets too.
 */
import fs from 'node:fs';

const scenarioFile = process.env.SCRUM_COMMONS_HOOK_FAKE;
if (scenarioFile) {
  const logFile = process.env.SCRUM_COMMONS_HOOK_FAKE_LOG;
  const scenario = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
  const log = (entry) => { if (logFile) fs.appendFileSync(logFile, JSON.stringify(entry) + '\n'); };

  const matches = (m = {}, url) => {
    if (m.path && m.path !== url.pathname) return false;
    if (m.noAfterCommit && url.searchParams.has('afterCommit')) return false;
    for (const key of ['afterCommit', 'since', 'attachedTo', 'limit', 'type', 'q']) {
      if (m[key] !== undefined && url.searchParams.get(key) !== String(m[key])) return false;
    }
    return true;
  };

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : String(input));
    const headers = {};
    for (const [k, v] of Object.entries(init.headers || {})) headers[k.toLowerCase()] = String(v);
    log({ url: url.pathname + url.search, path: url.pathname, params: Object.fromEntries(url.searchParams), method: init.method || 'GET', headers });
    if (scenario.delayMs) await new Promise((r) => setTimeout(r, scenario.delayMs));
    if (scenario.requireAuth && headers.authorization !== `Bearer ${scenario.requireAuth}`) {
      return new Response(JSON.stringify({ code: 'AUTH_REQUIRED', error: 'Authentication required' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
    }
    const rule = (scenario.rules || []).find((r) => matches(r.match, url));
    if (!rule) {
      if (url.pathname === '/api/cards') return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      return new Response(JSON.stringify({ code: 'UNMATCHED_FAKE_REQUEST', error: `no fake route for ${url.pathname}${url.search}` }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }
    if (rule.networkError) throw new TypeError('fake fetch failed', { cause: { code: rule.networkError } });
    const status = rule.status ?? 200;
    const headersOut = { 'Content-Type': 'application/json', ...(rule.headers || {}) };
    return new Response(rule.body === undefined ? null : JSON.stringify(rule.body), { status, headers: headersOut });
  };
}
