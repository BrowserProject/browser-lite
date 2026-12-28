// Hand written WebAssembly modules for the tests: tests/engine-js and tests/core/wasm-test.mjs
// (inserted there as source text into the test page, so no dependencies except each other)
export const leb = (n) => {
  const out = [];
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return out;
};
export const str = (t) => {
  const b = [...new TextEncoder().encode(t)];
  return [...leb(b.length), ...b];
};
export const sec = (id, ...items) => {
  const body = [...leb(items.length), ...items.flat()];
  return [id, ...leb(body.length), ...body];
};
export const code = (...instr) => {
  const body = [0, ...instr, 11];
  return [...leb(body.length), ...body];
};
export const wasm = (...sections) =>
  new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, ...sections.flat()]);

// Three memories: m0 (i32, 1 page), m1 (i32, 1 to 3 pages, "Zwei" at 16, passive segment
// "Init"), m2 (i64, 1 page, "Dre" at 0). Accesses, grow, copy, fill, init and atomics with a
// memory index
export const multiMemoryModule = () =>
  wasm(
    sec(
      1,
      [0x60, 2, 0x7f, 0x7f, 0],
      [0x60, 1, 0x7f, 1, 0x7f],
      [0x60, 0, 1, 0x7f],
      [0x60, 3, 0x7f, 0x7f, 0x7f, 0],
      [0x60, 3, 0x7e, 0x7f, 0x7f, 0],
      [0x60, 1, 0x7e, 1, 0x7f],
      [0x60, 2, 0x7f, 0x7f, 1, 0x7f],
    ),
    sec(3, [0], [1], [1], [2], [1], [3], [3], [4], [5], [3], [6]),
    sec(5, [0x00, 1], [0x01, 1, 3], [0x04, 1]),
    sec(
      7,
      [...str('m0'), 2, 0],
      [...str('m1'), 2, 1],
      [...str('m2'), 2, 2],
      ...[
        'store1',
        'load1',
        'load0',
        'size1',
        'grow1',
        'copy10',
        'fill1',
        'copy21',
        'load2',
        'init1',
        'add1',
      ].map((name, i) => [...str(name), 0, i]),
    ),
    [12, 1, 3],
    sec(
      10,
      code(0x20, 0, 0x20, 1, 0x36, 0x42, 1, 0),
      code(0x20, 0, 0x28, 0x42, 1, 0),
      code(0x20, 0, 0x28, 2, 0),
      code(0x3f, 1),
      code(0x20, 0, 0x40, 1),
      code(0x20, 0, 0x20, 1, 0x20, 2, 0xfc, 10, 0, 1),
      code(0x20, 0, 0x20, 1, 0x20, 2, 0xfc, 11, 1),
      code(0x20, 0, 0x20, 1, 0x20, 2, 0xfc, 10, 2, 1),
      code(0x20, 0, 0x2d, 0x40, 2, 0),
      code(0x20, 0, 0x20, 1, 0x20, 2, 0xfc, 8, 1, 1),
      code(0x20, 0, 0x20, 1, 0xfe, 0x1e, 0x42, 1, 0),
    ),
    sec(
      11,
      [0x02, 1, 0x41, 16, 0x0b, ...str('Zwei')],
      [0x01, ...str('Init')],
      [0x02, 2, 0x42, 0, 0x0b, ...str('Dre')],
    ),
  );

// memory64: one i64 memory "memory" (1 to 4 pages, "Hallo" at 8, passive segment "Init").
// far reads with offset 2^32, which always traps
export const memory64Module = () =>
  wasm(
    sec(
      1,
      [0x60, 2, 0x7e, 0x7e, 0],
      [0x60, 1, 0x7e, 1, 0x7e],
      [0x60, 0, 1, 0x7e],
      [0x60, 3, 0x7e, 0x7f, 0x7e, 0],
      [0x60, 3, 0x7e, 0x7e, 0x7e, 0],
      [0x60, 1, 0x7e, 1, 0x7f],
      [0x60, 2, 0x7e, 0x7e, 1, 0x7e],
      [0x60, 3, 0x7e, 0x7f, 0x7f, 0],
    ),
    sec(3, [0], [1], [2], [1], [3], [4], [5], [1], [6], [7]),
    sec(5, [0x05, 1, 4]),
    sec(
      7,
      [...str('memory'), 2, 0],
      ...['store', 'load', 'size', 'grow', 'fill', 'copy', 'load8', 'far', 'add', 'init'].map(
        (name, i) => [...str(name), 0, i],
      ),
    ),
    [12, 1, 2],
    sec(
      10,
      code(0x20, 0, 0x20, 1, 0x37, 3, 0),
      code(0x20, 0, 0x29, 3, 0),
      code(0x3f, 0),
      code(0x20, 0, 0x40, 0),
      code(0x20, 0, 0x20, 1, 0x20, 2, 0xfc, 11, 0),
      code(0x20, 0, 0x20, 1, 0x20, 2, 0xfc, 10, 0, 0),
      code(0x20, 0, 0x2d, 0, 0),
      code(0x20, 0, 0x29, 3, 0x80, 0x80, 0x80, 0x80, 0x10),
      code(0x20, 0, 0x20, 1, 0xfe, 0x1f, 3, 0),
      code(0x20, 0, 0x20, 1, 0x20, 2, 0xfc, 8, 1, 0),
    ),
    sec(11, [0x00, 0x42, 8, 0x0b, ...str('Hallo')], [0x01, ...str('Init')]),
  );

// Sequence of calls, results or the error name as text. Expected is the result of the original
// (measured in node and Chromium)
export const MULTI_MEMORY_RESULT =
  '1768257370,0,99:0,1768257370,1,1,2,1768257370,-1,328965,90,68,1953066569,99,100,' +
  'RuntimeError,RuntimeError,RuntimeError,RuntimeError,RuntimeError,RuntimeError,RuntimeError';
export const MEMORY64_RESULT =
  '72,1234605616436508552,1,1,3,1234605616436508552,-1,-1,-1,5,RuntimeError,RuntimeError,RuntimeError,' +
  'RuntimeError,7,RuntimeError,RuntimeError,97,RuntimeError,1234605616436508552,1234605616436508553,RuntimeError,73,RuntimeError';
const outcome = (fn) => {
  try {
    return String(fn());
  } catch (e) {
    return e.name;
  }
};
export const multiMemoryRun = (e) =>
  [
    () => e.load1(16),
    () => e.load0(16),
    () => (e.store1(32, 99), e.load1(32) + ':' + e.load0(32)),
    () => (e.copy10(0, 16, 4), e.load0(0)),
    () => e.size1(),
    () => e.grow1(1),
    () => e.size1(),
    () => e.load1(16),
    () => e.grow1(2),
    () => (e.fill1(100, 5, 3), e.load1(100)),
    () => (e.copy21(10n, 16, 4), e.load2(10n)),
    () => e.load2(0n),
    () => (e.init1(200, 0, 4), e.load1(200)),
    () => e.add1(32, 1),
    () => e.load1(32),
    () => e.load1(2 * 65536 - 3),
    () => e.load0(65536 - 3),
    () => e.copy10(65536 - 2, 0, 4),
    () => e.copy10(0, 2 * 65536 - 2, 4),
    () => e.copy21(65534n, 0, 4),
    () => e.fill1(2 * 65536 - 1, 0, 2),
    () => e.init1(0, 2, 4),
  ]
    .map(outcome)
    .join(',');
export const memory64Run = (e) =>
  [
    () => e.load8(8n),
    () => (e.store(16n, 0x1122334455667788n), e.load(16n)),
    () => e.size(),
    () => e.grow(2n),
    () => e.size(),
    () => e.load(16n),
    () => e.grow(2n),
    () => e.grow(-1n),
    () => e.grow(2n ** 40n),
    () => (e.store(3n * 65536n - 8n, 5n), e.load(3n * 65536n - 8n)),
    () => e.load(3n * 65536n - 7n),
    () => e.load(2n ** 32n),
    () => e.load(-8n),
    () => e.far(0n),
    () => (e.fill(100n, 7, 10n), e.load8(105n)),
    () => e.fill(0n, 1, -1n),
    () => e.fill(-2n, 1, 4n),
    () => (e.copy(200n, 8n, 4n), e.load8(201n)),
    () => e.copy(0n, -2n, 4n),
    () => e.add(16n, 1n),
    () => e.load(16n),
    () => e.add(-8n, 1n),
    () => (e.init(300n, 0, 4), e.load8(300n)),
    () => e.init(-1n, 0, 1),
  ]
    .map(outcome)
    .join(',');

// 3000 imported functions, all exported again: calls the first and the last
export const MANY_RESULT = '3000,0,2999';
export const manyRun = (WebAssembly) => {
  const numbers = Array.from({ length: 3000 }, (_, i) => i);
  const bytes = wasm(
    sec(1, [0x60, 0, 1, 0x7f]),
    sec(2, ...numbers.map((i) => [...str('e'), ...str('i' + i), 0, 0])),
    sec(7, ...numbers.map((i) => [...str('x' + i), 0, ...leb(i)])),
  );
  const e = Object.fromEntries(numbers.map((i) => ['i' + i, () => i]));
  const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes), { e });
  return [Object.keys(exports).length, exports.x0(), exports.x2999()].join();
};

// Compile the same bytes with and without JS string imports, as in Dart and Kotlin.
export async function stringRun(W) {
  const assert = (condition, what) => {
    if (!condition) throw new Error(what);
  };
  const opts = { builtins: ['js-string'], importedStringConstants: '' };
  const prefix = 'A\0\u4e00';
  const suffix = '\ud83d\ude00\ud800';
  const source = (ns, text) =>
    wasm(
      sec(1, [96, 2, 111, 111, 1, 100, 111], [96, 1, 111, 1, 111], [96, 1, 111, 1, 127]),
      sec(
        2,
        [...str(ns), ...str(text), 3, 100, 111, 0],
        [...str('env'), ...str('convert'), 0, 1],
        [...str('wasm:js-string'), ...str('concat'), 0, 0],
        [...str('wasm:js-string'), ...str('length'), 0, 2],
      ),
      sec(3, [1]),
      sec(5, [0, 1]),
      sec(7, [...str('join'), 0, 3], [...str('prefix'), 3, 0], [...str('size'), 0, 2]),
      sec(10, code(35, 0, 32, 0, 16, 1, 16, 0)),
    );
  const bytes = source('', prefix);
  const imports = { env: { convert: (s) => s + '!' } };
  const response = () => new Response(bytes, { headers: { 'Content-Type': 'application/wasm' } });
  const a = new W.Module(bytes, opts);
  const plain = new W.Module(bytes);
  assert(W.Module.imports(plain).length === 4, 'ordinary imports');
  assert(
    W.Module.imports(a)
      .map((i) => i.name)
      .join() === 'convert',
    'resolved imports',
  );
  const pending = W.compileStreaming(Promise.resolve(response()), opts);
  opts.builtins.length = 0;
  opts.importedStringConstants = 'other';
  const b = await pending;
  const options = { builtins: ['js-string'], importedStringConstants: '' };
  const custom = await W.compile(source('__bl', 'B'), {
    ...options,
    importedStringConstants: '__bl',
  });
  const other = new W.Instance(custom, imports);
  for (const instance of [
    new W.Instance(a, imports),
    await W.instantiate(b, imports),
    (await W.instantiate(bytes, imports, options)).instance,
    (await W.instantiateStreaming(response(), imports, options)).instance,
  ]) {
    assert(instance.exports.prefix.value === prefix, 'constant global');
    assert(instance.exports.join(suffix) === prefix + suffix + '!', 'concat and callback');
    assert(instance.exports.size(suffix) === suffix.length, 'string length');
    assert(other.exports.join('') === 'B!', 'independent modules');
  }
  const literal = wasm(
    sec(2, [...str(''), ...str('foo'), 3, 111, 0]),
    sec(7, [...str('value'), 3, 0]),
  );
  assert(
    new W.Instance(new W.Module(literal, options), {}).exports.value.value === 'foo',
    'no imports',
  );
  const explicit = new W.Instance(new W.Module(literal), { '': { foo: suffix } });
  assert(explicit.exports.value.value === suffix, 'ordinary externref global');
  const identity = new W.Instance(a, { env: { convert: (s) => s } }).exports;
  const values = ['', '\ud800', '\udfff', 'x'.repeat(64), 'x'.repeat(65)];
  for (let i = 0; i < 8; i++) values.push('z'.repeat(4096) + i + suffix);
  for (const text of [...values, ...values.reverse()]) {
    assert(identity.join(text) === prefix + text, 'string round trip');
    const global = new W.Global({ value: 'externref' }, text);
    assert(global.value === text && global.value === text, 'string global');
  }
  // Dart uses an empty namespace and a Proxy that returns the import name.
  const named = new W.Module(
    wasm(
      sec(2, [...str(''), ...str('\ufeff'), 3, 111, 0], [...str(''), ...str('end'), 3, 111, 0]),
      sec(7, [...str('a'), 3, 0], [...str('b'), 3, 1]),
    ),
    { builtins: ['js-string'] },
  );
  const names = new W.Instance(named, { '': new Proxy({}, { get: (_, key) => key }) });
  assert(names.exports.a.value === '\ufeff' && names.exports.b.value === 'end', 'import names');
  const mixed = new W.Module(
    wasm(
      sec(2, [...str(''), ...str('foo'), 3, 111, 0], [...str('env'), ...str('mem'), 2, 0, 1]),
      sec(7, [...str('mem'), 2, 0]),
    ),
    options,
  );
  const mem = new W.Memory({ initial: 1 });
  assert(W.Module.imports(mixed)[0].name === 'mem', 'memory import');
  assert(new W.Instance(mixed, { env: { mem } }).exports.mem === mem, 'memory identity');
  const badName = (type) => wasm(sec(2, [...str(''), ...str('bad'), ...type]));
  const badBuiltin = wasm(
    sec(1, [96, 1, 127, 1, 127]),
    sec(2, [...str('wasm:js-string'), ...str('length'), 0, 0]),
  );
  for (const invalid of [
    badName([3, 127, 0]),
    badName([3, 111, 1]),
    badName([2, 0, 1]),
    badBuiltin,
  ]) {
    assert(W.validate(invalid) && !W.validate(invalid, options), 'validation');
    let rejected = false;
    try {
      await W.compile(invalid, options);
    } catch (e) {
      rejected = e instanceof W.CompileError;
    }
    assert(rejected, 'invalid string import');
  }
  return 'ok';
}

// Dart imports the JS exception tag and catches exceptions from page imports.
export function jsTagRun(W) {
  if (!W.JSTag) return 'absent';
  const bytes = wasm(
    sec(1, [96, 0, 1, 111], [96, 1, 111, 0]),
    sec(
      2,
      [...str('env'), ...str('raise'), 0, 0],
      [...str('WebAssembly'), ...str('JSTag'), 4, 0, 1],
    ),
    sec(3, [0]),
    sec(7, [...str('run'), 0, 1], [...str('tag'), 4, 0]),
    sec(10, code(6, 111, 16, 0, 7, 0, 11)),
  );
  const marker = {};
  const { exports } = new W.Instance(new W.Module(bytes), {
    env: {
      raise: () => {
        throw marker;
      },
    },
    WebAssembly: { JSTag: W.JSTag },
  });
  return exports.tag === W.JSTag && exports.run() === marker ? 'ok' : 'wrong tag or value';
}

// Sum charCodeAt values of a substring, from start (parameter 2) up to end (1).
export function stringWalk() {
  const imp = (name, type) => [...str('wasm:js-string'), ...str(name), 0, type];
  const body = [
    [1, 1, 127], // i32 sum
    [32, 0, 65, 0, 32, 0, 16, 0, 16, 2, 33, 0], // substring(s, 0, length(s))
    [3, 64], // loop
    [32, 3, 32, 0, 32, 2, 16, 1, 106, 33, 3], // sum += charCodeAt(s, i)
    [32, 2, 65, 1, 106, 34, 2, 32, 1, 73, 13, 0], // ++i < end
    [11, 32, 3, 11],
  ].flat();
  return wasm(
    sec(
      1,
      [96, 1, 111, 1, 127],
      [96, 2, 111, 127, 1, 127],
      [96, 3, 111, 127, 127, 1, 100, 111],
      [96, 3, 111, 127, 127, 1, 127],
    ),
    sec(2, imp('length', 0), imp('charCodeAt', 1), imp('substring', 2)),
    sec(3, [3]),
    sec(7, [...str('walk'), 0, 3]),
    sec(10, [...leb(body.length), ...body]),
  );
}

// A JS import copies bytes through two exports while the outer call stays on the stack.
export function indexedRun(W, count) {
  const array = [32, 0, 251, 26, 251, 22, 0, 32, 1]; // externref as array, then index
  const bytes = wasm(
    sec(
      1,
      [94, 120, 1], // mutable array of i8
      [96, 1, 111, 0],
      [96, 3, 111, 127, 127, 0],
      [96, 2, 111, 127, 1, 127],
      [96, 0, 0],
    ),
    sec(2, [...str('env'), ...str('copy'), 0, 1]),
    sec(3, [2], [3], [4]),
    sec(7, [...str('set'), 0, 1], [...str('get'), 0, 2], [...str('run'), 0, 3]),
    sec(
      10,
      code(...array, 32, 2, 251, 14, 0),
      code(...array, 251, 13, 0),
      code(65, 128, 32, 251, 7, 0, 251, 27, 16, 0), // copy(new byte[4096])
    ),
  );
  let result = false;
  const { exports } = new W.Instance(new W.Module(bytes), {
    env: {
      copy(a) {
        const { set, get } = exports;
        for (let i = 0; i < count; i++) {
          set(a, i & 4095, i);
          if (get(a, i & 4095) !== (i & 255)) return;
        }
        set(a, '1', { valueOf: () => 300 });
        if (get(a, 1) !== 44) return;
        try {
          get(a, 4096);
        } catch (error) {
          result = error instanceof W.RuntimeError && get(a, 1) === 44;
        }
      },
    },
  });
  exports.run();
  return result;
}

// Source text of all helpers for a test page
export const source = Object.entries({
  leb,
  str,
  sec,
  code,
  wasm,
  multiMemoryModule,
  memory64Module,
  outcome,
  multiMemoryRun,
  memory64Run,
  manyRun,
  stringRun,
  jsTagRun,
  stringWalk,
  indexedRun,
})
  .map(([name, fn]) => `const ${name} = ${fn};`)
  .join('\n');
