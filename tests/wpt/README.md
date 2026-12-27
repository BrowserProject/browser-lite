# tests/wpt/

The [web platform tests](https://github.com/web-platform-tests/wpt) in the engine and in native
WebKit (Playwright's build, nearly the same version). What counts is a subtest that passes there and
not here: a test that fails in both is no defect of this project. Run by hand, not in CI.

| File | |
|---|---|
| `checkout.sh` | the tests at `WPT_COMMIT` (`versions.env`) with WPT's manifest, 1.1 GB in `build/wpt/checkout` (needs git, python3, PyYAML) |
| `container.sh` | runs a command with WPT's names in `/etc/hosts` and a Python environment, in a container as root |
| `run.mjs` | runs tests in one of the two, a line of JSON per test |
| `compare.mjs` | the subtests that pass only in native WebKit |
| `engine.mjs`, `native.mjs` | one page at a time: the host page of `tests/core` in Chromium, or Playwright's WebKit |
| `page/`, `driver.mjs` | results out of the page, clicks and keys of `testdriver.js` into it |

## Run

With an engine build and `npm run build`, in Playwright's image, which has everything else:

```bash
tests/wpt/checkout.sh
wpt() { docker run --rm --init --ipc=host -v "$PWD:$PWD" -w "$PWD" \
  mcr.microsoft.com/playwright:v1.66.1-noble tests/wpt/container.sh build/wpt/checkout "$@"; }
wpt node tests/wpt/run.mjs --in=webkit dom css/selectors
wpt node tests/wpt/run.mjs --in=engine dom css/selectors
node tests/wpt/compare.mjs --depth=2
```

Paths are directories or files of WPT, also one variant (`dom/nodes/x.any.worker.html`). Options of
`run.mjs`: `--pages=3` tests at a time (about 0.8 GB each in the engine), `--engine=<dir>`,
`--wpt=<checkout>`, `--out=<dir>`, `--part=1/4`, `--minutes=25` with exit code 3 when tests are left,
`--resume` to go on without those that have a result, `--patience=1.5` times the time limits of WPT
(10 s, long tests 60 s), `--list=<file>` with one test per line.

Results are in `build/wpt/results`: `engine.jsonl` and `webkit.jsonl` with the subtests of every
test, after `compare.mjs` also `differences.json` with what is missing in the engine and
`differences.txt` with the names of those tests. A second run sorts out what failed only under load:

```bash
wpt node tests/wpt/run.mjs --in=webkit --list=build/wpt/results/differences.txt
wpt node tests/wpt/run.mjs --in=engine --list=build/wpt/results/differences.txt
node tests/wpt/compare.mjs
```

With several results of a test a subtest counts when it passed in every run of native WebKit and in
none of the engine; what passed in some of the engine's runs is in the column `unsteady`.

## How it works

- `page/testharnessreport.js` sends the results through the console, `page/testdriver-vendor.js`
  asks for input the same way. `run.mjs` copies both into the checkout and starts `wptserve`.
- A test that ran into its limit, hung or crashed gets a new engine (or browser) for the next one,
  the others every 100 tests. A test that does not answer after its limit is a `HANG`.
- Popups open without a click, as under WebDriver, and stay behind the test.
- `testdriver.js`: click, keys and action sequences of mouse, wheel and keyboard, also in frames of
  the same origin. Touch, pens and the other functions (permissions, cookies, virtual
  authenticators) reject; `compare.mjs` counts the tests that need them.
- Only tests of `testharness.js`. No reftests, crashtests and tests by hand; WebTransport has no server.
