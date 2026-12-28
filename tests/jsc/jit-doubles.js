// Numbers beyond int32 in compiled code (docs/jit.md, Fast paths and Register cache; run.sh runs it
// with and without the JIT, without the register cache and with the GC collecting continuously, and
// compares the digest): add, sub, mul and div whose site's profile saw doubles take numbers inline,
// an int32 result that does not fit is stored as a double inline at every site, bit operations whose
// profile saw doubles convert them inline (ToInt32 by i64.trunc_sat below 2^63), and known doubles
// (stored by the one path of an instruction of known numbers) stay in f64 locals for later
// arithmetic and comparisons of the block. Every result is checked by its representation in the
// frame (describe: int32 or the bits of the double), which must be the interpreter's: int32 results
// of div, -0, NaN, overflow at the edges, values that change their type after the compile (strings,
// objects whose valueOf throws or runs the GC, BigInts), exceptions and results that a catch reads.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const dump = typeof arguments !== "undefined" && Array.prototype.includes.call(arguments, "dump");
const lines = [];
let hash = 2166136261;
function record(name, value) {
    let text;
    if (typeof value === "bigint")
        text = "BigInt " + value;
    else if (typeof value === "object" || typeof value === "function")
        text = typeof value;
    else
        text = describe(value);
    const line = name + " = " + text;
    for (let i = 0; i < line.length; i++)
        hash = Math.imul(hash ^ line.charCodeAt(i), 16777619);
    if (dump)
        print(line);
    lines.push(line);
}
function attempt(name, f, a, b) {
    try {
        record(name, f(a, b));
    } catch (e) {
        record(name, "threw " + e.constructor.name);
    }
}
const warmCalls = 30000;

// Sites warmed with doubles (their profiles saw them) and sites warmed with int32 only
function addD(a, b) { return a + b; }
function subD(a, b) { return a - b; }
function mulD(a, b) { return a * b; }
function divD(a, b) { return a / b; }
function addI(a, b) { return a + b; }
function subI(a, b) { return a - b; }
function mulI(a, b) { return a * b; }
function divI(a, b) { return a / b; }
function andD(a, b) { return a & b; }
function orD(a, b) { return a | b; }
function xorD(a, b) { return a ^ b; }
function shlD(a, b) { return a << b; }
function sarD(a, b) { return a >> b; }
function shrD(a, b) { return a >>> b; }
function andI(a, b) { return a & b; }
function orI(a, b) { return a | b; }
function lessD(a, b) { return a < b; }
function lessEqD(a, b) { return a <= b; }
function greaterD(a, b) { return a > b; }
function greaterEqD(a, b) { return a >= b; }
// Conditional jumps (jless and jnless forms) with NaN on both sides
function branchD(a, b) {
    let r = 0;
    if (a < b) r += 1;
    if (!(a < b)) r += 2;
    if (a <= b) r += 4;
    if (!(a > b)) r += 8;
    if (a >= b) r += 16;
    while (a > b) { r += 32; break; }
    return r;
}
const doubleOps = { addD, subD, mulD, divD, andD, orD, xorD, shlD, sarD, shrD, lessD, lessEqD, greaterD, greaterEqD, branchD };
// The two operands were always doubles before compilation. Repeat the same
// edges with these functions to check misses of the two double guards.
function sum(a, b) { return a + b; }
function difference(a, b) { return a - b; }
function product(a, b) { return a * b; }
const pureOps = { sum, difference, product };
const intOps = { addI, subI, mulI, divI, andI, orI };
for (let i = 0; i < warmCalls; i++) {
    const x = (i & 15) + 0.5, y = (i & 7) + 1;
    for (const name in doubleOps) {
        doubleOps[name](x, y);
        doubleOps[name](y, x);
        doubleOps[name](y, y);
    }
    for (const name in pureOps)
        pureOps[name](x, y + 0.25);
    for (const name in intOps)
        intOps[name](i & 255, (i & 7) + 1);
}

const INT32_MAX = 2147483647, INT32_MIN = -2147483648;
class Odd { valueOf() { throw new RangeError("valueOf"); } }
let collected = 0;
const values = [
    0, -0, 1, -1, 3, 7, 46341, -46341, 65536, INT32_MAX, INT32_MIN, 0.5, -2.5, 1.9, -1.9, 2 ** 31, -(2 ** 31) - 1,
    2 ** 32 + 5, 2 ** 53, 2 ** 63, -(2 ** 63), 2 ** 64, 1e308, -1e-310, NaN, Infinity, -Infinity, 2.5 + 1.5,
    "3", "x", true, null, undefined, { valueOf() { return 2.25; } }, new Odd(), 5n,
    // valueOf that runs the GC (allocates until a collection)
    { valueOf() { const junk = []; for (let i = 0; i < 2000; i++) junk.push({ i }); collected += junk.length; return 1.75; } },
];
for (const name in Object.assign({}, doubleOps, intOps, pureOps)) {
    const f = doubleOps[name] || intOps[name] || pureOps[name];
    for (let i = 0; i < values.length; i++) {
        for (let j = 0; j < values.length; j++)
            attempt(name + "(" + i + "," + j + ")", f, values[i], values[j]);
    }
}
check("collected", collected > 0, true);

// The edges the code takes inline, by value
check("INT32_MIN - 1", subI(INT32_MIN, 1), -2147483649);
check("INT32_MAX + 1", addI(INT32_MAX, 1), 2147483648);
check("46341 * 46341", mulI(46341, 46341), 2147488281);
check("-1 * 0", mulI(-1, 0), -0);
check("0 * -5", mulI(0, -5), -0);
check("INT32_MIN * -1", mulI(INT32_MIN, -1), 2147483648);
check("INT32_MIN * INT32_MIN", mulI(INT32_MIN, INT32_MIN), 4611686018427387904);
check("INT32_MAX * INT32_MAX", mulI(INT32_MAX, INT32_MAX), 4611686014132420609);
check("INT32_MIN / -1", divI(INT32_MIN, -1), 2147483648);
check("0 / -5", divI(0, -5), -0);
check("0 / 5", describe(divI(0, 5)), "Int32: 0");
check("6 / 3", describe(divI(6, 3)), "Int32: 2");
check("4.0 / 2", describe(divD(2.5 + 1.5, 2)).startsWith("Double"), true);
check("7 / 2", divI(7, 2), 3.5);
check("1 / 0", divI(1, 0), Infinity);
check("0.5 + 0.25", addD(0.5, 0.25), 0.75);
check("2^31 | 0", orD(2 ** 31, 0), INT32_MIN);
check("2^32 + 5 & 7", andD(2 ** 32 + 5, 7), 5);
check("-1.9 ^ 0", xorD(-1.9, 0), -1);
check("2^63 | 0", orD(2 ** 63, 0), 0);
check("(2^53 + 2) | 0", orD(2 ** 53 + 2, 0), 2);
check("NaN | 0", orD(NaN, 0), 0);
check("Infinity | 0", orD(Infinity, 0), 0);
check("1.5 << 33.7", shlD(1.5, 33.7), 2);
check("-2.5 >> 1", sarD(-2.5, 1), -1);
check("NaN < NaN", lessD(NaN, NaN), false);
check("branch NaN", branchD(NaN, 1), 2 + 8);
check("branch NaN rhs", branchD(1, NaN), 2 + 8);
check("BigInt", addD(5n, 2n), 7n);

// Known doubles: the one path of an instruction of known numbers, then later instructions of the
// block read the f64 local (also compares against constants and bit operations)
function known(a) {
    const k = 3;
    const x = k * 0.5;
    const y = x + 1.25;
    const z = y * x;
    const big = z * 1e308;
    const nan = big - big;
    const w = z | 0;
    const d = z / 2;
    const e = d - x;
    let flags = 0;
    if (z < 4.5) flags |= 1;
    if (!(nan < 1)) flags |= 2;
    if (nan >= nan) flags |= 4;
    if (x <= 1.5) flags |= 8;
    if (d > k) flags |= 16;
    const mixed = x * a + y;
    const sum = e + a;
    return [x, y, z, big, nan, w, d, e, flags, mixed, sum];
}
for (let i = 0; i < warmCalls; i++)
    known(i & 3);
for (const a of [0, 1, -0, 2.5, NaN, "2", INT32_MAX, { valueOf() { return 3; } }]) {
    const results = known(a);
    for (let i = 0; i < results.length; i++)
        record("known(" + String(a) + ")[" + i + "]", results[i]);
}
check("known z", known(0)[2], 4.125);
// More known doubles in one block than the pool holds, each from earlier ones
function manyKnown(a) {
    const c = 2;
    const d1 = c * 0.5, d2 = d1 + 0.25, d3 = d2 * d1, d4 = d3 - c, d5 = d4 / 3, d6 = d5 * d5, d7 = d6 + d1;
    const d8 = d7 * d2, d9 = d8 - d3, d10 = d9 / d4, d11 = d10 + d1, d12 = d11 * d11, d13 = d1 - d12;
    const total = d1 + d2 + d3 + d4 + d5 + d6 + d7 + d8 + d9 + d10 + d11 + d12 + d13;
    return [d1, d5, d9, d13, total, total < a, total * a, (d12 | 0) + (d13 >> 1)];
}
for (let i = 0; i < warmCalls; i++)
    manyKnown(i & 7);
for (const a of [0, 3, -1.5, NaN]) {
    const results = manyKnown(a);
    for (let i = 0; i < results.length; i++)
        record("manyKnown(" + a + ")[" + i + "]", results[i]);
}
check("known flags", known(0)[8], 1 | 2 | 8);

// Results that an exception handler reads: stored to the frame before the throw
function thrower(v) { if (v > 10) throw new Error("big"); return v; }
function handler(a, b) {
    let x = 0, y = 0, z = 0;
    try {
        x = a * b;
        y = x + 0.5;
        z = a + INT32_MAX;
        thrower(y);
    } catch (e) {
        return [x, y, z, "caught"];
    }
    return [x, y, z, "none"];
}
for (let i = 0; i < warmCalls; i++)
    handler((i & 7) + 0.5, 2);
for (const [a, b] of [[2.5, 3], [3, 4], [INT32_MAX, 2], [1.5, 1.5], [NaN, 1]]) {
    const results = handler(a, b);
    for (let i = 0; i < results.length; i++)
        record("handler(" + a + "," + b + ")[" + i + "]", results[i]);
}
check("handler caught", handler(INT32_MAX, 2)[3], "caught");
check("handler z", handler(1, 1)[2], 2147483648);

// A loop of doubles (NavierStokes' shape): accumulators that become doubles, int32 overflow of a hash
function loop(n) {
    let s = 0, p = 1, h = 0;
    for (let i = 0; i < n; i++) {
        s = s + i * 0.25;
        p = p * 1.0001;
        h = (h * 31 + i) | 0;
        h = h + INT32_MAX;
        h = h - INT32_MAX;
    }
    return [s, p, h];
}
for (let r = 0; r < 200; r++)
    loop(100);
const looped = loop(5000);
for (let i = 0; i < looped.length; i++)
    record("loop[" + i + "]", looped[i]);

print("OK jit-doubles " + lines.length + " " + (hash >>> 0).toString(16));
