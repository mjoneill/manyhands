/**
 * Test-only preload for the #2671 retry wait in scripts/guest-once.mjs. Loaded with `--import` into the runner child:
 * each requested wait is appended to SCRUM_TEST_SLEEP_LOG (one millisecond count per line) and resolves at once, so a
 * real-runner test is deterministic and never waits on a timer. Nothing in the product reads this file.
 */
import fs from 'node:fs';

const logFile = process.env.SCRUM_TEST_SLEEP_LOG;
globalThis.__SCRUM_PATIENT_GET_SLEEP__ = async (ms) => {
  if (logFile) fs.appendFileSync(logFile, `${ms}\n`);
};
