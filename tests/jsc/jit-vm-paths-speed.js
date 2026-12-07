// Speed of three paths of obfuscated VMs in compiled code against twins without them (docs/jit.md,
// run.sh with the JIT): a switch of 40 sparse cases (a binary search in WASM) against a dense one
// (a br_table), 10 keys added by `o[key]` to fresh objects (one transition with a new butterfly,
// putReallocatingFromCompiledCode) against 10 writes of keys the objects have, and `===` of two
// equal 100-character strings made at run time, 8-bit and 16-bit (in WASM) against two different
// atoms (the same cell is equal inline, without the out-of-line function).
// Before, the sparse switch, the reallocating transition and the long strings took C++ at every
// run. The limits are the arguments after `--`, one per pair. The shell's clock counts whole
// milliseconds, so the twins run about 25 ms. Long strings through C++ took 8 and 17 times their
// twin then (11 and 25 times today's twin, whose atoms #688 compares at the site); in WASM they
// take 3.5 to 5.3 times since #688, which made the twin faster and gave strings of more than 32
// characters the call of stringEquals before the out-of-line function.
const now = typeof preciseTime === "function" ? () => preciseTime() * 1000 : () => Date.now();
const n = 3000000;
const sparseValues = [];
for (let i = 0; i < 40; i++)
    sparseValues.push(i * 7919 - 100000);
const sparse = new Function("x", "switch (x) {\n" + sparseValues.map((v, i) => "case " + v + ": return " + i + ";").join("\n") + "\ndefault: return -1;\n}");
const dense = new Function("x", "switch (x) {\n" + sparseValues.map((v, i) => "case " + i + ": return " + i + ";").join("\n") + "\ndefault: return -1;\n}");
function switchLoop(f, values) {
    let s = 0;
    for (let i = 0; i < n; i++)
        s += f(values[i % 40]);
    return s;
}
const denseValues = sparseValues.map((v, i) => i);

const keys = ["ka", "kb", "kc", "kd", "ke", "kf", "kg", "kh", "ki", "kj"];
const full = {};
for (const key of keys)
    full[key] = 0;
function addKeys(count) {
    let last;
    for (let i = 0; i < count; i++) {
        const o = {};
        for (let j = 0; j < 10; j++)
            o[keys[j]] = j;
        last = o;
    }
    return last;
}
function writeKeys(count) {
    let last;
    for (let i = 0; i < count; i++) {
        const o = full;
        for (let j = 0; j < 10; j++)
            o[keys[j]] = j;
        last = o;
    }
    return last;
}

function made(first) {
    let s = "";
    for (let i = 0; i < 100; i++)
        s += String.fromCharCode(first + i % 26);
    s.charCodeAt(0);
    return s;
}
const pairs = [[made(97), made(97)], [made(0x430), made(0x430)]];
function equalLoop(a, b) {
    let c = 0;
    for (let i = 0; i < n; i++) {
        if (a === b)
            c++;
    }
    return c;
}

function fastest(f) {
    let best = Infinity;
    for (let round = 0; round < 7; round++) {
        const start = now();
        f();
        best = Math.min(best, now() - start);
    }
    return Math.max(best, 0.1);
}
const limits = typeof arguments !== "undefined" ? Array.from(arguments, Number) : [];
let failed = "";
function compare(name, slow, twin, limit) {
    const ratio = fastest(slow) / fastest(twin);
    print(name + ": " + ratio.toFixed(2) + " times");
    if (limit !== undefined && !(ratio <= limit))
        failed += name + " " + ratio.toFixed(2) + " times its twin (limit " + limit + "); ";
    return ratio;
}
if (switchLoop(sparse, sparseValues) !== n / 40 * 780 || switchLoop(dense, denseValues) !== n / 40 * 780)
    throw new Error("wrong switch results");
if (addKeys(10).kj !== 9 || writeKeys(10).kj !== 9 || equalLoop(...pairs[0]) !== n || equalLoop(...pairs[1]) !== n)
    throw new Error("wrong results");
const results = [
    compare("sparse switch", () => switchLoop(sparse, sparseValues), () => switchLoop(dense, denseValues), limits[0]),
    compare("keys added", () => addKeys(n / 10), () => writeKeys(n / 10), limits[1]),
    compare("long 8-bit strings", () => equalLoop(...pairs[0]), () => equalLoop("div", "dix"), limits[2]),
    compare("long 16-bit strings", () => equalLoop(...pairs[1]), () => equalLoop("div", "dix"), limits[2]),
];
if (failed)
    throw new Error(failed);
print("OK " + results.map((r) => r.toFixed(2)).join(" "));
