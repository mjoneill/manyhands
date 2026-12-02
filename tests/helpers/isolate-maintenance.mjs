/**
 * #2176 — ISOLATE THE MAINTENANCE DECLARATION FOR THIS TEST FILE. Import it once at the top of any test that spawns
 * fanout-watch.mjs (a READER) or restart-mcp.sh (a WRITER):
 *
 *     import './helpers/isolate-maintenance.mjs';
 *
 * Without it a writer puts a real declaration in $HOME/.scrumboard/maintenance.json, and every reader — the other tests in
 * the run, and the LIVE fanout watch — treats the next ten minutes as announced maintenance and stays quiet (#2176 review,
 * 00:48Z; tests/maintenance-isolation-2176.test.mjs proves it). Children inherit this through `{ ...process.env }`.
 * It always OVERRIDES: an inherited value may itself be the live path.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maint-iso-'));
process.env.SCRUM_MAINTENANCE_FILE = path.join(dir, 'maintenance.json');
process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });   // #1672
export const ISOLATED_MAINTENANCE_FILE = process.env.SCRUM_MAINTENANCE_FILE;
