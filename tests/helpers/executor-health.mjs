/**
 * #2630 — read an executor's /health and refuse anything that is not THAT executor's answer, saying which it was.
 *
 * A port from `freePort()` is not held between choosing it and binding it (harness.mjs says why), so another test's
 * server can be the one that answers. An error or not-ready body has no epoch either. Parsing whatever answers and
 * reading `.epoch` turned both into "the feature is wrong" ('undefined' !== '2', incarnation-1577 on CI, 12-24).
 * This refuses, with the cause and the whole body, so the next such failure names itself.
 */
export async function readExecutorHealth(url, { datasetId } = {}) {
  const r = await fetch(`${url}/health`);
  const text = await r.text();
  const show = text.length > 2000 ? `${text.slice(0, 2000)}…` : text;
  const refuse = (why) => new Error(`#2630 ${url}/health ${why} — whole body: ${show}`);
  if (r.status !== 200) throw refuse(`answered HTTP ${r.status}, not 200`);
  let body;
  try { body = JSON.parse(text); } catch { throw refuse('answered with a body that is not JSON'); }
  if (!body || typeof body !== 'object') throw refuse('answered with JSON that is not an object');
  if (datasetId !== undefined && body.datasetId !== datasetId) {
    throw refuse(`is another dataset's executor (${JSON.stringify(body.datasetId)}, want ${JSON.stringify(datasetId)}): a stranger on a reused port?`);
  }
  if (body.epoch === undefined || body.epoch === null) throw refuse('answered with no epoch');
  return body;
}
