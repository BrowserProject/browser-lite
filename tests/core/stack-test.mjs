// Deep recursion through C++ (patch 0075, engine/jit/MachineStack.cpp): chains of proxies, getters,
// toString and nested objects for JSON.stringify fill the browser's machine stack long before
// JSC's own limit; the page gets a RangeError it can catch like in Chromium, the engine keeps
// running. A one-character replace on a deep rope string and JSON.parse of deep arrays (8 and 16
// bit text) give the same result as in Chromium (#368, #795). Shallow chains still work. Long conditional chains (webpack's
// map of chunk names on walmart.com) parse and run without recursion, a deep literal fails with a
// RangeError in time instead of retrying its alternatives at every level, and recursions that
// take no shadow stack or follow a deeper one get a RangeError instead of crashing the engine.
// The same in a worker of the page. Every engine thread that probed its machine stack trusts the
// probe by a frame after a test of a few milliseconds, also under V8's sampling profiler (its
// first version took 60 to 1000 ms there).
//
//   node tests/core/stack-test.mjs [engine-dir]
import {
  BROWSER,
  check,
  chromiumOnly,
  collect,
  evalPage,
  finish,
  launch,
  openHost,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();

// Runs in the engine page: one line "name:result" per case
function stackCases() {
  const proxy = (n) => {
    let p = {};
    for (let i = 0; i < n; i++) p = new Proxy(p, {});
    return p.x;
  };
  const getter = (n) => {
    const objects = [];
    for (let i = 0; i < n; i++) {
      const o = {};
      Object.defineProperty(o, 'v', { get: () => (i + 1 < n ? objects[i + 1].v : 0) });
      objects.push(o);
    }
    return objects[0].v;
  };
  const toString = (n) => {
    let o = {};
    for (let i = 0; i < n; i++) {
      const previous = o;
      o = { toString: () => String(previous) };
    }
    return String(o).length;
  };
  const stringify = (n) => {
    const root = {};
    let o = root;
    for (let i = 0; i < n; i++) o = o.a = {};
    return JSON.stringify(root).length;
  };
  // A rope string of n appended characters; a one-character replace walks it recursively
  const ropeReplace = (n, search) => {
    let s = 'b';
    for (let i = 0; i < n; i++) s = s + String.fromCharCode(97 + (i % 20));
    const r = s.replace(search, 'Y');
    return `${r.length}${r.slice(0, 2)}${r.slice(-2)}`;
  };
  const parse = (n, text = '[]') => {
    let a = JSON.parse(`${'['.repeat(n)}${JSON.stringify(text)}${']'.repeat(n)}`);
    let depth = 0;
    while (a !== text) {
      a = a[0];
      depth++;
    }
    return depth;
  };
  // x === 0 ? "c0" : x === 1 ? "c1" : ... "none", as a value and as a condition
  const chain = (n) => {
    let links = '';
    for (let i = 0; i < n; i++) links += `x === ${i} ? "c${i}" : `;
    const value = new Function('x', `return ${links}"none"`);
    const condition = new Function(
      'x',
      `if (${links.replaceAll(/"c\d+"/g, 'true')}false) return 1; return 0`,
    );
    return [value(0), value(n - 1), value(n), condition(n - 1), condition(n)].join();
  };
  // What may follow the colon of a chain: assignments, arrows, yield, patterns, async calls
  const chainForms = () => {
    const results = [];
    const sources = [
      ['x, y', 'let z = 0; const r = x ? 1 : y ? 2 : z = 3; return r + "/" + z', [0, 0]],
      ['x', 'return (x ? (a) => 1 : x === 0 ? (a) => a + 2 : (a) => 3)(5)', [0]],
      [
        'x',
        'function* g() { return x ? 1 : x === 0 ? yield 7 : 3; } const it = g(); return it.next().value + "/" + it.next(9).value',
        [0],
      ],
      ['x', 'let a, b; x ? 0 : x === 0 ? [a, b] = [1, 2] : 0; return a + b', [0]],
      [
        'x',
        'const async = (v) => v; return x ? 1 : async(0) ? 3 : x === 0 ? async (y) => y : 5',
        [0],
      ],
      ['x', 'const o = { b: 1 }; return "a" in o ? 1 : "b" in o ? x ? 2 : 3 : 4', [0]],
      ['x', 'for (var i = x ? 1 : x === 0 ? 2 : 3; false; ); return i', [0]],
      ['x, y', 'return x ? 1 : y ? 2 : 3 = 4', [0, 0]],
      ['x, y', 'return (x ? 1 : y ? 2 : 3) = 4', [0, 0]],
      ['x', 'return x ? 1 : x === 0 ? 2 :', [0]],
    ];
    for (const [params, body, args] of sources) {
      try {
        const r = new Function(...params.split(', '), body)(...args);
        results.push(typeof r === 'function' ? `fn${r.length}` : r);
      } catch (e) {
        results.push(e.name);
      }
    }
    return results.join();
  };
  // A literal nested n deep: arrays, objects or parentheses
  const nested = (open, close, n) => {
    new Function(`return ${open.repeat(n)}0${close.repeat(n)}`);
    return 'parsed';
  };
  const out = [];
  const run = (name, fn) => {
    try {
      out.push(`${name}:${JSON.stringify(fn())}`);
    } catch (e) {
      out.push(`${name}:${e.name}`);
    }
  };
  run('proxy100', () => proxy(100));
  run('getter100', () => getter(100));
  // Deep but legal: the check must not stop it early (in Chromium about 285 levels fit)
  run('getter250', () => getter(250));
  run('toString100', () => toString(100));
  run('stringify1000', () => stringify(1000));
  run('ropeReplace100', () => ropeReplace(100, 'c'));
  run('parse1000', () => parse(1000));
  run('chain3000', () => chain(3000));
  run('chainForms', chainForms);
  run('arrays300', () => nested('[', ']', 300));
  run('objects300', () => nested('{a:', '}', 300));
  run('proxyDeep', () => proxy(200000));
  run('getterDeep', () => getter(100000));
  run('toStringDeep', () => toString(100000));
  run('stringifyDeep', () => stringify(300000));
  run('ropeReplaceDeep', () => ropeReplace(100000, 'z'));
  run('ropeReplaceDeepFound', () => ropeReplace(100000, 'b'));
  run('parseDeep', () => parse(100000));
  // 16 bit text has a parser of its own
  run('parseDeepWide', () => parse(100000, '\u4e2d'));
  run('arraysDeep', () => nested('[', ']', 100000));
  run('objectsDeep', () => nested('({a:', '})', 100000));
  run('parensDeep', () => nested('(', ')', 100000));
  // Code generation that recursed without any shadow stack
  run('equalityDeep', () => new Function('x', `return ${'x==='.repeat(100000)}1`)(0));
  // Deep code generation after a deeper one in the same task, once V8 optimized it
  const or = (n) => new Function('x', `return ${'x||'.repeat(n)}1`)(0);
  run('orDeep', () => or(5000));
  run('orAfterDeep', () => [2500, 3750, 4375, 4687].map(or).join());
  // The same again: the checks still hold after a RangeError
  run('getterAgain', () => getter(100000));
  run('after', () => getter(100));
  return out.join(' ');
}

const PAGE = `<!doctype html><title>Stack</title><script>
${stackCases.toString()}
console.log('RESULT cases=' + encodeURIComponent(stackCases()));
setTimeout(() => console.log('RESULT alive=' + [1, 2, 3].map((x) => x * 2).join()), 100);
function startWorker() {
  const source = stackCases.toString() + '; postMessage(stackCases());';
  const worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'text/javascript' })));
  worker.onmessage = (e) => console.log('RESULT workerCases=' + encodeURIComponent(e.data));
  worker.onerror = (e) => console.log('RESULT workerCases=' + encodeURIComponent('error:' + e.message));
}
</script>`;
const { url: siteURL } = await serve((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE);
});

const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
await openHost(page, stack.app({ url: siteURL }));
const raw = await results.wait('cases');
const parse = (raw) =>
  Object.fromEntries(
    (raw ? decodeURIComponent(raw).split(' ') : []).map((line) => line.split(':')),
  );
const cases = parse(raw);
// Shallow cases as in node; deep ones throw (V8's JSON.stringify and its code for long || chains do
// not recurse, JSC's do)
const expected = Object.fromEntries(
  stackCases()
    .split(' ')
    .map((line) => line.split(':')),
);
// skip: cases not checked (profiled below)
const checkCases = (cases, prefix, skip = []) => {
  for (const [name, value] of Object.entries(expected)) {
    if (skip.includes(name)) continue;
    const ok = ['stringifyDeep', 'orDeep', 'orAfterDeep'].includes(name)
      ? [value, 'RangeError'].includes(cases[name])
      : cases[name] === value;
    check(`${prefix}${name}: ${value}`, ok, cases[name]);
  }
};
check('all cases ran', raw !== null, raw ?? 'no result');
checkCases(cases, '');
check('the page keeps running', (await results.wait('alive')) === '2,4,6');

// In a worker, whose thread tests its probe while V8's profiler samples it (Chromium)
const cdp = chromiumOnly('profiled stack test') ? await page.context().newCDPSession(page) : null;
await cdp?.send('Tracing.start', {
  traceConfig: { includedCategories: ['disabled-by-default-v8.cpu_profiler'] },
  transferMode: 'ReportEvents',
});
await evalPage(page, 'startWorker()');
const workerRaw = await results.wait('workerCases');
check('all cases ran in a worker', workerRaw !== null, workerRaw ?? 'no result');
// V8's sampling profiler takes machine stack of the sampled thread, so a deep but legal chain
// may not fit there on a slow machine (CI): only the cases that must throw or are shallow count
checkCases(parse(workerRaw), 'worker ', cdp ? ['getter250'] : []);
if (cdp) {
  const done = new Promise((resolve) => cdp.once('Tracing.tracingComplete', resolve));
  await cdp.send('Tracing.end');
  await done;
}
await evalPage(page, "console.log('RESULT stillAlive=' + [4, 5].join())");
check('the page keeps running after the worker', (await results.wait('stillAlive')) === '4,5');

// The probes of the engine threads (engine/jit/MachineStack.cpp): the engine thread and the
// worker's at least. A thread that waits (the compositor between frames) does not answer.
const probeOf = (worker) =>
  Promise.race([
    worker
      .evaluate(() => {
        const probe = globalThis.blMachineStack;
        return probe && { calibrationMs: probe.calibrationMs, frame: !!probe.frame };
      })
      .catch(() => null),
    new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
  ]);
const probes = (await Promise.all(page.workers().map(probeOf))).filter(
  (probe) => probe?.calibrationMs != null,
);
// Safari's probe has no such test (engine/jit/MachineStack.cpp)
if (BROWSER !== 'webkit') {
  check('two engine threads tested their probe', probes.length >= 2, probes.length);
  check(
    'every thread trusts the probe by a frame',
    probes.every((probe) => probe.frame),
    probes.length,
  );
  const slowest = Math.max(...probes.map((probe) => probe.calibrationMs));
  check('the test of the probe took at most 20 ms', slowest <= 20, `${slowest.toFixed(1)} ms`);
}
await browser.close();
finish();
