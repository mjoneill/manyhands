// #2334 fixture for run-tests-node-pin-2334.test.mjs: reports which `node` a child process resolves to. Not a *.test.mjs, so the full suite does not collect it.
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
test('fixture', () => { console.log(`fixture ran under node ${execFileSync('node', ['--version'], { encoding: 'utf8' }).trim()}`); });
