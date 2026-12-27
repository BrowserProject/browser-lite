// The results files of run.mjs and what they say about the engine against native WebKit.
import { readFileSync } from 'node:fs';

/** Subtest results of testharness.js; missing: the test ended without it. */
const RESULT = ['PASS', 'FAIL', 'TIMEOUT', 'NOTRUN', 'PRECONDITION_FAILED'];

/** The runs of every test: Map of test to its lines (run.mjs, record). */
export function readResults(files) {
  const results = new Map();
  for (const file of files)
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      let run;
      try {
        run = JSON.parse(line);
      } catch {
        continue; // The run ended in the middle of the line
      }
      results.set(run.test, [...(results.get(run.test) ?? []), run]);
    }
  return results;
}

/**
 * One test in both: passing (names of the subtests that passed in every native run), missing (of
 * those, [name, result, message] of what passed in no run of the engine), unsteady (names of what
 * passed in some of its runs) and kind, how the engine's runs ended: 'crash', 'hang' or 'fail'.
 */
export function compareTest(native, engine) {
  const passes = engine.map((run) => new Set(run.pass));
  const failures = new Map(
    engine.flatMap((run) => run.fail.map(([name, ...rest]) => [name, rest])),
  );
  const last = engine.at(-1);
  const passing = native[0].pass.filter((name) => native.every((run) => run.pass.includes(name)));
  const missing = [];
  const unsteady = [];
  for (const name of passing) {
    const count = passes.filter((pass) => pass.has(name)).length;
    if (count && count < engine.length) unsteady.push(name);
    if (count) continue;
    const [result, message] = failures.get(name) ?? [];
    missing.push([name, RESULT[result] ?? 'missing', message ?? last.message ?? '']);
  }
  const every = (status) => engine.every((run) => run.status === status);
  return {
    passing,
    missing,
    unsteady,
    kind: every('CRASH') ? 'crash' : every('HANG') ? 'hang' : 'fail',
    status: last.status,
  };
}
