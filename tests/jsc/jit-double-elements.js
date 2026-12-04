// Elements of double arrays in compiled code (docs/jit.md, Fast paths; run.sh runs it with and
// without the JIT): a site whose profile saw only double butterflies within bounds (or double and
// int32 or contiguous ones) reads and writes the element inline, a read as the double the array
// holds, a write of an int32 as a double; a hole (NaN), NaN written (the array becomes contiguous),
// values of other types also as constants, copy-on-write and frozen arrays, prototypes with getters
// for holes and every index out of bounds go to the helper. Indices that are doubles take the
// helper and C++: an int32's value (also -0) is the element, other doubles are property names.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 400;
// An array that is no copy-on-write literal (whose first write copies it in the helper)
function list(...values) {
    const a = [];
    for (const value of values)
        a.push(value);
    return a;
}
let checked = 0;

function read(a, i) { return a[i]; }
function write(a, i, v) { a[i] = v; }
function strictWrite(a, i, v) { "use strict"; a[i] = v; }
// Sites that saw only double arrays: warmed up with them before the edge cases
function readDouble(a, i) { return a[i]; }
function writeDouble(a, i, v) { a[i] = v; }
const warm = list(0.5, 1.5, 2.5, 3.5);
for (let i = 0; i < 1000; i++) {
    writeDouble(warm, i & 3, readDouble(warm, (i + 1) & 3) + 1);
    write(warm, i & 3, read(warm, i & 3));
}

for (let round = 0; round < rounds; round++) {
    const a = list(0.5, 1.5, 2.5, 3.5);
    check("read", readDouble(a, 1), 1.5);
    // Values of every kind of double, also an int32's value and -0
    writeDouble(a, 0, 2);
    check("int32 written", readDouble(a, 0), 2);
    writeDouble(a, 0, -0);
    check("-0", readDouble(a, 0), -0);
    writeDouble(a, 0, 2 ** 31);
    check("2^31", readDouble(a, 0), 2 ** 31);
    writeDouble(a, 0, -(2 ** 31));
    check("-2^31", readDouble(a, 0), -(2 ** 31));
    writeDouble(a, 0, Infinity);
    check("Infinity", readDouble(a, 0), Infinity);
    writeDouble(a, 0, 1e-310);
    check("denormal", readDouble(a, 0), 1e-310);
    // Out of bounds: undefined, a write past the end appends
    check("past the end", readDouble(a, 4), undefined);
    check("negative", readDouble(a, -1), undefined);
    writeDouble(a, 4, 4.5);
    check("appended", readDouble(a, 4), 4.5);
    check("length", a.length, 5);
    writeDouble(a, 10, 10.5);
    check("hole after a write far past the end", readDouble(a, 7), undefined);
    check("written far past the end", readDouble(a, 10), 10.5);
    // A hole
    const holes = [0.5, , 2.5];
    check("hole", readDouble(holes, 1), undefined);
    check("in a hole", 1 in holes, false);
    // NaN makes the array contiguous, so do other values
    const n = list(0.5, 1.5);
    writeDouble(n, 0, NaN);
    check("NaN", readDouble(n, 0), NaN);
    check("after NaN", readDouble(n, 1), 1.5);
    const s = list(0.5, 1.5);
    writeDouble(s, 1, "x");
    check("string", readDouble(s, 1), "x");
    const o = list(0.5, 1.5);
    const object = {};
    writeDouble(o, 0, object);
    check("object", readDouble(o, 0), object);
    writeDouble(o, 1, undefined);
    check("undefined", readDouble(o, 1), undefined);
    check("still", readDouble(o, 0), object);
    // A literal of constants: a copy-on-write butterfly that a write copies
    const literal = () => [0.25, 0.75];
    const c = literal();
    writeDouble(c, 0, 9.5);
    check("copy on write", readDouble(c, 0), 9.5);
    check("literal unchanged", literal()[0], 0.25);
    // Frozen: nothing changes, strict code throws
    for (const frozen of [Object.freeze([0.5, 1.5]), Object.freeze(list(0.5, 1.5)), Object.seal(list(0.5, 1.5))]) {
        const sealed = !Object.isFrozen(frozen);
        writeDouble(frozen, 0, 7.5);
        check("frozen or sealed", readDouble(frozen, 0), sealed ? 7.5 : 0.5);
        writeDouble(frozen, 2, 7.5);
        check("no element added", frozen.length, 2);
        let threw = false;
        try {
            strictWrite(frozen, 1, 8.5);
        } catch (e) {
            threw = e instanceof TypeError;
        }
        check("frozen in strict code", threw, !sealed);
    }
    // An object with double elements that is no array
    const nonArray = {};
    nonArray[0] = 0.5;
    nonArray[1] = 1.5;
    writeDouble(nonArray, 1, 3);
    check("no array", readDouble(nonArray, 1), 3);
    checked += 33;
}

// Constants written at a site that saw only double arrays: numbers inline, other values convert
// the array in the helper
function writeHalf(a, i) { a[i] = 0.5; }
function writeSeven(a, i) { a[i] = 7; }
function writeUndefined(a, i) { a[i] = undefined; }
function writeText(a, i) { a[i] = "x"; }
function writeTrue(a, i) { a[i] = true; }
function writeNull(a, i) { a[i] = null; }
for (let round = 0; round < rounds; round++) {
    const fresh = () => list(1.25, 2.25);
    let a = fresh();
    writeHalf(a, 0);
    check("constant double", readDouble(a, 0), 0.5);
    writeSeven(a, 1);
    check("constant int32", readDouble(a, 1), 7);
    for (const [f, expected] of [[writeUndefined, undefined], [writeText, "x"], [writeTrue, true], [writeNull, null]]) {
        a = fresh();
        f(a, 1);
        check(f.name, a[1], expected);
        check(f.name + " keeps the other element", a[0], 1.25);
    }
    checked += 10;
}

// A site that saw int32 arrays and then double ones (an array of numbers starts as int32)
function readMixed(a, i) { return a[i]; }
function writeMixed(a, i, v) { a[i] = v; }
for (let i = 0; i < 200; i++) {
    const ints = list(1, 2, 3);
    writeMixed(ints, i % 3, readMixed(ints, (i + 1) % 3));
    const doubles = list(1.5, 2.5, 3.5);
    writeMixed(doubles, i % 3, readMixed(doubles, (i + 1) % 3) + 0.25);
}
for (let round = 0; round < rounds; round++) {
    const ints = list(1, 2, 3);
    writeMixed(ints, 0, 4);
    check("mixed int32 write", readMixed(ints, 0), 4);
    writeMixed(ints, 1, 4.5);
    check("mixed int32 array gets a double", readMixed(ints, 1), 4.5);
    check("mixed int32 array keeps its other element", readMixed(ints, 2), 3);
    const doubles = list(1.5, 2.5, 3.5);
    writeMixed(doubles, 2, 8);
    check("mixed double array gets an int32", readMixed(doubles, 2), 8);
    writeMixed(doubles, 0, "s");
    check("mixed double array gets a string", readMixed(doubles, 0), "s");
    check("mixed double array keeps its other element", readMixed(doubles, 1), 2.5);
    checked += 6;
}

// A getter on the prototype answers for a hole
for (let round = 0; round < rounds; round++) {
    const proto = [];
    Object.defineProperty(proto, 1, { get() { return "from the prototype"; }, configurable: true });
    const a = [0.5, , 2.5];
    Object.setPrototypeOf(a, proto);
    check("getter for a hole", readDouble(a, 1), "from the prototype");
    check("element", readDouble(a, 2), 2.5);
    const o = { 0: 0.5 };
    o[2] = 2.5;
    Object.setPrototypeOf(o, { get 1() { return 11; } });
    check("getter for a hole of no array", readDouble(o, 1), 11);
    checked += 3;
}

// Indices that are doubles: an int32's value (also -0) is the element, others are property names,
// at sites of every kind of butterfly and typed arrays
const half = (x) => x * 0.5;
const int32s = list(10, 20, 30);
const contiguous = [{}, "b", 30];
const doubles = list(0.5, 1.5, 2.5);
const typed = new Float64Array([0.5, 1.5, 2.5]);
const bytes = new Uint8Array([10, 20, 30]);
const kinds = [int32s, contiguous, doubles, typed, bytes];
for (let round = 0; round < rounds; round++) {
    for (const a of kinds) {
        check("index 2.0", read(a, half(4)), a[2]);
        check("index -0", read(a, -0), a[0]);
        check("index 1.5", read(a, 1.5), undefined);
        check("index -1.0", read(a, half(-2)), undefined);
        check("index 2^31", read(a, 2 ** 31), undefined);
        check("index NaN", read(a, NaN), undefined);
        check("index Infinity", read(a, Infinity), undefined);
        const before = a[1];
        write(a, half(2), a[0]);
        check("write at 1.0", a[1], a[0]);
        write(a, half(2), before);
        checked += 8;
    }
    const plain = list(1, 2, 3);
    write(plain, 1.5, "x");
    check("written name", plain["1.5"], "x");
    check("not an element", plain.length, 3);
    write(plain, -0, 7);
    check("written at -0", plain[0], 7);
    check("no property -0", Object.keys(plain).join(), "0,1,2,1.5");
    const ta = new Float64Array(2);
    write(ta, half(2), 2.5);
    check("typed array at 1.0", ta[1], 2.5);
    write(ta, 1.5, 3.5);
    check("typed array ignores 1.5", ta["1.5"], undefined);
    checked += 6;
}

// A loop over doubles with an index computed in doubles
function scale(a, factor) {
    for (let i = 0; i < a.length; i++)
        a[i * factor / factor] = a[i] * 0.5;
}
for (let round = 0; round < rounds; round++) {
    const a = list(8, 4.5, 2, 1.25);
    a[0] = 8.5;
    scale(a, 3);
    check("scaled 0", a[0], 4.25);
    check("scaled 1", a[1], 2.25);
    check("scaled 2", a[2], 1);
    check("scaled 3", a[3], 0.625);
    checked += 4;
}
print("OK " + checked + " checks");
