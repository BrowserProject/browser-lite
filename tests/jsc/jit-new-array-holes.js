// Array literals of undefined values and holes in compiled code (op_new_array, docs/jit.md, Fast
// paths; run.sh runs it with and without the JIT, also with the GC every few allocations): the
// array comes from WASM where the site's allocation profile fits its elements, else from the slow
// path, which updates the profile. Every array against the same function's source run once in a
// fresh copy (the interpreter's): undefined, null, holes before and after values, sites whose
// elements change between int32, double and other values, arrays the program changes after the
// literal made them (pushes of other kinds, a length that makes them sparse, freezing), many
// elements, and new Array(n) of small and large n.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + actual + " instead of " + expected);
}
let fresh = 0;
function copy(f) {
    return new Function("return (" + f.toString() + ") // " + fresh++)();
}
function describe(a) {
    if (!Array.isArray(a))
        return typeof a + ":" + String(a);
    let out = "array " + a.length + ":";
    for (const key of Reflect.ownKeys(a)) {
        const d = Object.getOwnPropertyDescriptor(a, key);
        const v = d.value;
        out += String(key) + "=" + (typeof v === "object" && v !== null ? "object" : typeof v + " " + String(v)) + (d.writable ? "w" : "") + (d.enumerable ? "e" : "") + (d.configurable ? "c" : "") + ";";
    }
    return out + (Object.isFrozen(a) ? " frozen" : "");
}
function outcome(f, arg) {
    try {
        return describe(f(arg));
    } catch (e) {
        return e.name;
    }
}
const rounds = 600;
let checked = 0;
// The same site with arguments that change kind every few rounds
function compare(name, f, makes, times = rounds) {
    const expected = makes.map((make) => outcome(copy(f), make()));
    for (let round = 0; round < times; round++) {
        const which = (round >> 4) % makes.length;
        check(name + " round " + round, outcome(f, makes[which]()), expected[which]);
        checked++;
    }
}
const ints = () => [1, 2, 3];
const doubles = () => [1.5, -0, NaN];
const undefs = () => [undefined, undefined, undefined];
const mixed = () => [null, "s", {}];
const all = [ints, doubles, undefs, mixed];
compare("undefined elements", (x) => [x[0], x[1], x[2]], all);
compare("undefined first", (x) => [undefined, x[0], x[1]], all);
compare("undefined only", (x) => [undefined, undefined], all);
compare("one undefined", (x) => [x[3]], all);
compare("null and undefined", (x) => [null, x[0], undefined], all);
compare("holes", (x) => [x[0], , x[1], , x[2]], all);
compare("leading holes", (x) => [, , x[0]], all);
compare("trailing hole", (x) => [x[0], x[1], ], all);
compare("only holes", (x) => [, , , ], all);
compare("constants then values", (x) => [1, 2, x[0], 3.5, x[1]], all);
compare("many", (x) => [x[0], x[1], x[2], x[0], x[1], x[2], x[0], x[1], x[2], x[0], x[1], x[2], x[0], x[1], x[2], x[0], x[1], x[2], x[0], x[1], x[2], x[0], x[1], x[2], x[0], x[1], x[2], x[0], x[1], x[2], x[0], x[1], x[2], x[0]], all);
// Arrays changed after the literal: the profile follows them
compare("push other kinds", (x) => { const a = [x[0], x[1]]; a.push(undefined, "s"); return a; }, all);
compare("push doubles", (x) => { const a = [x[0]]; a.push(0.5); return a; }, [ints, ints, doubles]);
compare("sparse", (x) => { const a = [x[0], x[1]]; a[1000] = 1; return a; }, all);
compare("long length", (x) => { const a = [x[0]]; a.length = 100000; return a; }, all);
compare("frozen", (x) => Object.freeze([x[0], x[1]]), all);
compare("sealed then written", (x) => { const a = Object.seal([x[0], undefined]); a[1] = x[2]; return a; }, all);
compare("accessor element", (x) => Object.defineProperty([x[0], x[1]], 0, { get() { return 1; } }), all);
// new Array(n)
compare("new Array small", (x) => { const a = new Array(x.length); a[0] = x[0]; return a; }, all);
compare("new Array filled", (x) => new Array(4).fill(x[1]), all);
compare("new Array large", (x) => { const a = new Array(x.length * 10000); a[5] = x[0]; return a.length + ":" + Object.keys(a).join(); }, all, 60);
compare("Array of", (x) => Array.of(x[0], undefined, x[2]), all);
// A realm that has a bad time (an indexed accessor on Array.prototype): array storage
compare("before a bad time", (x) => [x[0], undefined, x[1]], all);
Object.defineProperty(Array.prototype, 7, { get() { return "inherited"; }, set(v) {}, configurable: true });
compare("bad time", (x) => [x[0], undefined, x[1]], all);
compare("bad time holes", (x) => { const a = [x[0], , x[1]]; return a[1] + "," + a[7] + "," + a.length; }, all);
if (checked < 10000)
    throw new Error("too few checks: " + checked);
print("OK jit-new-array-holes");
