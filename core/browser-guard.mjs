/**
 * #2527 — which requests a web page sent, decided from the headers a browser always adds and our own programs never do.
 *
 * The servers bind 127.0.0.1, but a page open in a browser on this Mac can still send them requests: no-preflight ones
 * (a text/plain POST, an <img> GET) reach the handler even though the page can never read the answer. #1338's Host guard
 * stops a page that rebinds its own name to 127.0.0.1; this stops the plain cross-site request, which carries a correct
 * Host. A browser sends Sec-Fetch-Site on every request (cross-site, same-site, same-origin or none) and Origin on every
 * cross-origin non-GET; Node's fetch sends neither (it sends only sec-fetch-mode: cors, measured 2026-12-22), and nor do
 * Node's http module or Python. "same-site" is refused too: a page on another localhost port is same-site with us.
 *
 * Two rules, because the servers have different callers:
 *   fromOtherSite  REST, whose own pages are browser pages: refuse a request from another site (by Sec-Fetch-Site, or by
 *                  an Origin that does not name this server), but let a top-level navigation through, so a link to the
 *                  board from another site still opens it.
 *   fromAWebPage   the MCP server's internal paths and the graph executor, which no page of ours talks to: refuse any
 *                  request that carries Origin or Sec-Fetch-Site at all.
 */
function originAuthority(origin) {
  try { const u = new URL(origin); return u.protocol === 'http:' || u.protocol === 'https:' ? u.host.toLowerCase() : null; } catch { return null; }
}

export function fromOtherSite(req) {
  const h = req.headers || {};
  const site = typeof h['sec-fetch-site'] === 'string' ? h['sec-fetch-site'].toLowerCase() : null;
  const navigation = (req.method === 'GET' || req.method === 'HEAD') && String(h['sec-fetch-mode'] || '').toLowerCase() === 'navigate';
  if (navigation) return false;
  if (site === 'cross-site' || site === 'same-site') return true;
  if (site === 'same-origin' || site === 'none') return false;
  if (typeof h.origin !== 'string') return false;   // no browser header at all: one of our programs
  const host = typeof h.host === 'string' ? h.host.toLowerCase() : null;
  return h.origin === 'null' || !host || originAuthority(h.origin) !== host;
}

/**
 * The MCP endpoint's rule (/mcp): refuse a request whose Origin is a web page (http, https, or the opaque 'null') that
 * does not name this server. Narrower than fromOtherSite on purpose: an MCP client that runs inside an app's own
 * renderer would carry Sec-Fetch-Site and a non-web Origin, and nothing here has measured that no client does.
 */
export function foreignWebOrigin(req) {
  const h = req.headers || {};
  if (typeof h.origin !== 'string') return false;
  if (h.origin === 'null') return true;
  const a = originAuthority(h.origin);
  if (a === null) return false;
  return a !== (typeof h.host === 'string' ? h.host.toLowerCase() : null);
}

export function fromAWebPage(req) {
  const h = req.headers || {};
  return h.origin !== undefined || h['sec-fetch-site'] !== undefined;
}

/** The refusal, the same words from every server. It names the rule, and carries nothing from the board. */
export function refuseBrowser(res, { code = 'BROWSER_REFUSED', reason } = {}) {
  res.writeHead(403, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', Connection: 'close' });
  res.end(JSON.stringify({ error: code, code, reason: reason || 'this server does not answer requests a web page on another site sent (#2527)' }));
}
