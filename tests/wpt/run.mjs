// Runs web platform tests in the engine or in native WebKit and adds a line of JSON per test to
// <out>/engine.jsonl or <out>/webkit.jsonl, which compare.mjs reads. README.md has the options.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { drive } from './driver.mjs';
import { EngineLane } from './engine.mjs';
import { within } from './lane.mjs';
import { listTests } from './manifest.mjs';
import { NativeLane } from './native.mjs';
import { readResults } from './results.mjs';
import { certificateAuthority, startServer } from './server.mjs';

const { values: options, positionals: paths } = parseArgs({
  allowPositionals: true,
  options: {
    in: { type: 'string', default: 'engine' },
    wpt: { type: 'string', default: 'build/wpt/checkout' },
    engine: { type: 'string', default: 'build/webcore/bin' },
    out: { type: 'string', default: 'build/wpt/results' },
    // Tests at a time, and the part of all tests ('2/8') of one of several machines
    pages: { type: 'string', default: '3' },
    part: { type: 'string', default: '1/1' },
    // The tests of a file, one per line, instead of paths
    list: { type: 'string' },
    // Without the tests that <out> has a result of, to go on after a stop
    resume: { type: 'boolean', default: false },
    // Times the time limits of WPT, 10 s and for long tests 60 s
    patience: { type: 'string', default: '1.5' },
    // Ends after so many minutes with exit code 3 when tests are left
    minutes: { type: 'string', default: 'Infinity' },
  },
});
const wpt = path.resolve(options.wpt);
const out = path.resolve(options.out, `${options.in}.jsonl`);
const Lane = { engine: EngineLane, webkit: NativeLane }[options.in];
if (!Lane) throw new Error('--in=engine or --in=webkit');

// The state the tests of one lane leave behind stays small
const TESTS_PER_START = 100;
// After this a page that does not answer hangs
const ANSWER_MS = 10000;
const HARNESS_STATUS = ['OK', 'ERROR', 'TIMEOUT', 'PRECONDITION_FAILED'];

function chosenTests() {
  const names = options.list
    ? readFileSync(options.list, 'utf8').split('\n').filter(Boolean)
    : null;
  const wanted = new Set(names);
  let tests = listTests(wpt, names ? names.map((name) => name.split('/')[1]) : paths);
  if (names) tests = tests.filter(({ test }) => wanted.has(test));
  const [part, parts] = options.part.split('/').map(Number);
  tests = tests.filter((_, index) => index % parts === part - 1);
  if (!options.resume || !existsSync(out)) return tests;
  const done = readResults([out]);
  return tests.filter(({ test }) => !done.has(test));
}

/** One test in a started lane: its line of the results. */
class Attempt {
  constructor(lane, { test, url, long }) {
    this.lane = lane;
    this.test = test;
    this.url = url;
    this.limit = (long ? 60000 : 10000) * Number(options.patience);
    this.ended = new Promise((resolve) => {
      this.end = resolve;
    });
  }

  message(text) {
    if (text === 'WPT-ALIVE') return this.alive?.();
    const [, type, json] = /^WPT-(REPORT|DRIVER) (.*)$/s.exec(text) ?? [];
    if (!type) return;
    const data = JSON.parse(json);
    if (type === 'DRIVER') {
      drive(this.lane.page, data).then((error) =>
        this.lane.run(`window.wptDriverAnswer?.('${data.id}', ${JSON.stringify(error)})`),
      );
      return;
    }
    // Not a popup of the test, which is a test page itself
    if (new URL(data.url).pathname !== new URL(this.url).pathname) return;
    this.end({
      status: HARNESS_STATUS[data.status],
      message: data.message ?? undefined,
      tests: data.tests,
    });
  }

  async result() {
    await this.lane.open(this.url);
    const late = (ms, value) => new Promise((resolve) => setTimeout(resolve, ms, value).unref());
    const inTime = await Promise.race([this.ended, late(this.limit)]);
    if (inTime) return inTime;
    // timeout() of testharness.js ends the test, with the results so far
    const alive = new Promise((resolve) => {
      this.alive = () => resolve(true);
    });
    this.lane.run(`typeof timeout === 'function' && timeout(); console.log('WPT-ALIVE')`);
    const answered = await Promise.race([this.ended, alive, late(ANSWER_MS, false)]);
    if (!answered) return { status: 'HANG' };
    return Promise.race([this.ended, late(1000, { status: 'TIMEOUT', message: 'no results' })]);
  }
}

/** Subtests by result, only what failed with its status and message. */
function record(test, started, { status, message, tests = [] }) {
  const line = { test, status, message, ms: Date.now() - started, pass: [], fail: [] };
  const seen = new Map();
  for (const [title, result, text] of tests) {
    // Names that come twice are numbered
    const count = (seen.get(title) ?? 0) + 1;
    seen.set(title, count);
    const name = count > 1 ? `${title} (${count})` : title;
    if (result === 0) line.pass.push(name);
    else line.fail.push([name, result, text?.slice(0, 300) ?? '']);
  }
  appendFileSync(out, `${JSON.stringify(line)}\n`);
  return line;
}

const tests = chosenTests();
const total = tests.length;
console.log(`${total} tests in ${options.in}`);
mkdirSync(path.dirname(out), { recursive: true });
await startServer(wpt);
const authority = certificateAuthority(wpt);
const deadline = Date.now() + Number(options.minutes) * 60000;
const counts = {};
let finished = 0;

async function runLane() {
  let attempt = null;
  const lane = new Lane({
    engine: path.resolve(options.engine),
    authority,
    onMessage: (text) => attempt?.message(text),
    onCrash: (reason) => attempt?.end({ status: 'CRASH', message: reason }),
  });
  while (tests.length && Date.now() < deadline) {
    await lane.start();
    for (let run = 0; run < TESTS_PER_START && tests.length && Date.now() < deadline; run++) {
      const next = tests.shift();
      const started = Date.now();
      attempt = new Attempt(lane, next);
      const result = await attempt
        .result()
        .catch((error) => ({ status: 'HANG', message: error.message }));
      attempt = null;
      const line = record(next.test, started, result);
      counts[line.status] = (counts[line.status] ?? 0) + 1;
      finished++;
      console.log(
        `${finished}/${total} ${line.status} ${next.test} ${line.pass.length}+${line.fail.length} ${line.ms} ms`,
      );
      // A page that ran into its limit may still work in the next test's time
      if (line.status !== 'OK' && line.status !== 'ERROR') break;
    }
    await lane.stop();
  }
}

await Promise.all(Array.from({ length: Number(options.pages) }, runLane));
console.log(JSON.stringify(counts));
process.exit(tests.length ? 3 : 0);
