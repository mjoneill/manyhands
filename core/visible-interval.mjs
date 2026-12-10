/**
 * #2321 — POLL ONLY WHILE SOMEONE IS LOOKING.
 *
 * A browser tab left open in the background kept every poller on the page running. On 12-09 one such tab was about a
 * quarter of all REST traffic, and the 503s other callers saw fell about fivefold when it closed (#2315). Four pollers
 * were then guarded one at a time, each found separately (#1874, #2317, #1650, #2321). This is the one shape for all
 * of them: the tick is skipped while the document is hidden, and becoming visible runs `onVisible` (by default the
 * tick itself) once, so nothing waits a whole interval to catch up.
 *
 * tests/visible-interval-2321.test.mjs lists every `setInterval(` the board serves to a browser; a new poller either
 * comes through here or goes on that list with a reason.
 *
 * @param {() => unknown} fn            the tick
 * @param {number} ms                   its interval
 * @param {{doc?: Document, win?: Window, onVisible?: () => unknown}} [opts]
 * @returns {{stop(): void}}
 */
export function visibleInterval(fn, ms, { doc = globalThis.document, win = doc?.defaultView ?? globalThis, onVisible = fn } = {}) {
  const tick = () => { if (doc?.visibilityState !== 'hidden') fn(); };
  const onChange = () => { if (doc.visibilityState === 'visible') onVisible(); };
  const id = win.setInterval(tick, ms);
  doc?.addEventListener?.('visibilitychange', onChange);
  return {
    stop() {
      win.clearInterval(id);
      doc?.removeEventListener?.('visibilitychange', onChange);
    },
  };
}
