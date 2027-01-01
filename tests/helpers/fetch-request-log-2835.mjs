/**
 * #2835 — record every outbound fetch the server makes to itself.
 *
 * Loaded with `node --import` in the server child; each line is `METHOD /path?query`.
 * The test only needs to see which routes the export-space count reads.
 */
import fs from 'node:fs';

const logFile = process.env.SCRUM_FETCH_LOG_2835;
if (logFile) {
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input, init = {}) => {
    try {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
      const url = new URL(raw);
      const method = String(init.method || input?.method || 'GET').toUpperCase();
      fs.appendFileSync(logFile, `${method} ${url.pathname}${url.search}\n`);
    } catch { /* request logging must never break a request */ }
    return realFetch(input, init);
  };
}
