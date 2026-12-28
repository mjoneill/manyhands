/**
 * #2671 — A READ THAT CAN WAIT OUT A BRIEF 503, BUT ONLY ONCE PER RUN.
 *
 * The runner's `get(path)` reads the board's JSON routes. A graph restart or a busy executor answers 503 for a few
 * seconds, and the old get failed the whole wake on the first one even though the next try would have worked. A
 * connection with no answer is the same kind of failure: retry it too, and attach status null.
 *
 *   - 503 or no answer: retry after the waits in `delaysMs` (default 2, 5 and 10 seconds: four tries in all).
 *   - a fetch that rejects with name `TimeoutError` or `AbortError` is not retried: it throws at once as "no answer",
 *     without marking the run as exhausted.
 *   - exhausted: throw `GET <path> → <status>` (`GET <path> → no answer` when there was no answer), with `.status`
 *     attached (null when there was no answer).
 *   - another HTTP error (404 and so on): fail at once, no wait, with `.status` attached.
 *   - once a read exhausts its tries, later reads in the same run fail on their FIRST 503/no answer without waiting;
 *     a successful read still works. The state lives in the constructed get, so it is one run's state.
 *   - a retry that succeeds logs which try it was and the total time waited, naming only the path: never the returned
 *     body. A first-try success logs nothing.
 *
 * fetch, sleep and log are handed in: unit tests use a scripted fetch, a recording sleep and a recording log, never a
 * real timer.
 */
export const PATIENT_GET_DELAYS_MS = Object.freeze([2_000, 5_000, 10_000]);

export function makePatientGet({ fetch, sleep, log = () => {}, delaysMs = PATIENT_GET_DELAYS_MS } = {}) {
  if (typeof fetch !== 'function') throw new Error('makePatientGet: fetch is required');
  if (typeof sleep !== 'function') throw new Error('makePatientGet: sleep is required');
  if (typeof log !== 'function') throw new Error('makePatientGet: log must be a function');
  if (!Array.isArray(delaysMs)) throw new Error('makePatientGet: delaysMs must be an array');
  let exhausted = false;
  const failure = (path, status, cause) => Object.assign(
    new Error(`GET ${path} → ${status === null ? 'no answer' : status}`),
    { status, ...(cause ? { cause } : {}) },
  );

  return async function get(path) {
    let waited = 0;
    for (let attempt = 0; ; attempt++) {
      let response = null;
      let noAnswer = null;
      try {
        response = await fetch(path);
      } catch (e) {
        noAnswer = e;
      }
      if (noAnswer && (noAnswer.name === 'TimeoutError' || noAnswer.name === 'AbortError')) {
        throw failure(path, null, noAnswer);
      }
      const status = noAnswer ? null : response.status;
      const retryable = status === null || status === 503;
      if (!retryable) {
        if (!(status >= 200 && status < 300)) throw failure(path, status);
        const body = await response.json();
        if (attempt > 0) log(`[#2671] GET ${path}: try ${attempt + 1} succeeded after waiting ${waited}ms`);
        return body;
      }
      if (exhausted || attempt >= delaysMs.length) {
        if (!exhausted) exhausted = true;
        throw failure(path, status, noAnswer);
      }
      const delay = delaysMs[attempt];
      waited += delay;
      await sleep(delay);
    }
  };
}
