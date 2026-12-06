// Calls of small functions inlined into their compiled caller (docs/jit.md, Calls; run.sh runs it
// with the JIT off and on, with BL_JIT=6 (no inlining), with the GC every few allocations and
// collecting continuously, with old CodeBlocks thrown away at full GCs, and compares the printed
// digest of all results with the interpreter's). Each inlined callee writes its frame like a call:
// results, exceptions with and without a try in the caller, Error.stack and Function.caller,
// getters and host functions called from the inlined code, objects it allocates while the GC runs,
// the callee redefined at the site, another closure of the same function, its CodeBlock thrown
// away and compiled again while the caller runs, stack overflow near the limit, too few arguments
// (not inlined), `this` in sloppy and strict code, a callee of another realm (not inlined).
function check(name, actual, expected) {
    if (actual !== expected && !(actual !== actual && expected !== expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 12000;
let checked = 0;
// FNV-1a over the text of every result, printed at the end
let digest = 2166136261;
function hash(text) {
    for (let i = 0; i < text.length; i++)
        digest = Math.imul(digest ^ text.charCodeAt(i), 16777619) >>> 0;
}
function text(value) {
    if (Array.isArray(value))
        return "[" + value.map(text).join(",") + "]";
    if (typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype)
        return "{" + Object.keys(value).map((k) => k + ":" + text(value[k])).join(",") + "}";
    return typeof value + ":" + String(value);
}
// Results of the first call with a label (interpreted, before any compile) against the later ones
const references = new Map();
function stable(name, actual) {
    const t = text(actual);
    if (!references.has(name)) {
        references.set(name, t);
        hash(name + "=" + t);
        return;
    }
    check(name, t, references.get(name));
    checked++;
}
// Every round's result into the digest too (results that change between rounds)
function record(name, actual) {
    hash(name + "=" + text(actual));
    checked++;
}

// Leaves of arithmetic, property reads and writes, comparisons and jumps
function add(a, b) { return a + b; }
function getX(o) { return o.x; }
function setY(o, v) { o.y = v; }
function clamp(v, low, high) { if (v < low) return low; if (v > high) return high; return v; }
function element(a, i) { return a[i]; }
function isSmall(v) { return v < 10 && v > -10; }
function mutateParameter(a) { a = a * 2; return a + 1; }
function withDefault(a, b = 7) { return a + b; }
function leaves(i) {
    const o = { x: i, y: 0 };
    let s = add(i, 1);
    s = add(s, getX(o));
    setY(o, s);
    s = add(s, clamp(i % 50, 5, 40));
    s = add(s, element([1, 2, 3], i % 4) === undefined ? 100 : 1);
    s = add(s, isSmall(i % 20) ? 1 : 2);
    let x = i;
    const m = mutateParameter(x);
    s = add(s, add(m, x));
    s = add(s, withDefault(i) + withDefault(i, 1));
    s = add(s, add("a", i).length);
    s = add(s, add(0.5, i));
    return [s, o.y, x];
}
for (let i = 0; i < rounds; i++)
    stable("leaves " + (i % 64), leaves(i % 64));

// A site whose callee changes: another function, another closure of the same function (its own
// scope), back
let callee = function (a) { return a + 1; };
function callSite(a) { return callee(a); }
function makeAdder(k) { return function (a) { return a + k; }; }
const adderA = makeAdder(10);
const adderB = makeAdder(20);
for (let i = 0; i < rounds; i++)
    stable("first callee " + (i % 16), callSite(i % 16));
callee = function (a) { return a * 2; };
for (let i = 0; i < 100; i++)
    stable("second callee " + (i % 16), callSite(i % 16));
callee = adderA;
for (let i = 0; i < rounds; i++)
    stable("adder A " + (i % 16), callSite(i % 16));
callee = adderB;
for (let i = 0; i < 100; i++)
    stable("adder B " + (i % 16), callSite(i % 16));
callee = 5;
for (let i = 0; i < 3; i++) {
    try {
        callSite(1);
    } catch (e) {
        stable("not a function " + i, e.constructor.name);
    }
}

// Exceptions in an inlined callee: a TypeError of its read, a getter that throws, with a try in the
// caller and without; Error.stack and Function.caller from inside
function stackLines(e) { return String(e.stack).split("\n").slice(0, 4).join("|"); }
function readWithTry(o) {
    try {
        return getX(o);
    } catch (e) {
        return e.constructor.name + ":" + stackLines(e);
    }
}
function readWithoutTry(o) { return getX(o) + 1; }
function sloppyGetter() { return sloppyGetter.caller ? sloppyGetter.caller.name : "none"; }
function throwingGetter() { throw new Error("from the getter"); }
const withSloppyGetter = {};
Object.defineProperty(withSloppyGetter, "x", { get: sloppyGetter });
const withThrowingGetter = {};
Object.defineProperty(withThrowingGetter, "x", { get: throwingGetter });
const plain = { x: 3 };
for (let i = 0; i < rounds; i++) {
    const k = i % 8;
    stable("read " + k, readWithTry(k === 7 ? null : k === 6 ? withThrowingGetter : k === 5 ? withSloppyGetter : plain));
    let outcome;
    try {
        outcome = readWithoutTry(k === 7 ? undefined : k === 6 ? withThrowingGetter : plain);
    } catch (e) {
        outcome = e.constructor.name + ":" + stackLines(e);
    }
    stable("read without try " + k, outcome);
}

// Host functions from inlined code: charCodeAt at its site, else the call from the callee's frame
function codeAt(s, i) { return s.charCodeAt(i); }
function codes(i) {
    const target = i % 3 === 2 ? { charCodeAt(j) { return 1000 + j; } } : "abc";
    return codeAt(target, i % 3);
}
for (let i = 0; i < rounds; i++)
    stable("charCodeAt " + (i % 3), codes(i));

// Objects allocated by inlined code while the GC runs (gc-stress), read after the call
function pair(a, b) { return { a: a, b: b }; }
function list(a) { return [a, a + 1, a + 2]; }
function allocate(i) {
    const p = pair(i, [i]);
    const l = list(i);
    return p.a + p.b[0] + l[2];
}
for (let i = 0; i < rounds; i++)
    stable("allocate " + (i % 32), allocate(i % 32));

// `this` in sloppy and strict callees, as a function and as a method of an object and of a number
function sloppyThis() { return this === globalThis ? "global" : typeof this; }
function strictThis() { "use strict"; return this === undefined ? "undefined" : typeof this; }
const holder = { sloppyThis, strictThis };
Number.prototype.sloppyThis = sloppyThis;
Number.prototype.strictThis = strictThis;
function thisValues(i) {
    const n = i % 5;
    return [sloppyThis(), strictThis(), holder.sloppyThis(), holder.strictThis(), n.sloppyThis(), n.strictThis()];
}
for (let i = 0; i < rounds; i++)
    stable("this " + (i % 5), thisValues(i));

// Too few arguments: not inlined, the missing one undefined
function three(a, b, c) { return c === undefined ? a + b : a + b + c; }
function callWithTwo(i) { return three(i, 1); }
for (let i = 0; i < rounds; i++)
    stable("too few " + (i % 16), callWithTwo(i % 16));

// A callee of another realm: not inlined, its own global object as `this`
if (typeof createGlobalObject === "function") {
    const other = createGlobalObject();
    const foreignAdd = other.eval("(function (a) { return a + 1; })");
    const foreignThis = other.eval("(function () { return this; })");
    function callForeign(a) { return foreignAdd(a) + (foreignThis() === other ? 1 : 0); }
    for (let i = 0; i < rounds; i++)
        stable("foreign " + (i % 16), callForeign(i % 16));
}

// The callee's CodeBlock thrown away while its compiled caller runs (with --
// forceCodeBlockToJettisonDueToOldAge every full GC throws away CodeBlocks not on the stack): the
// site calls it again, its next CodeBlock compiles, and the site keeps calling it
function increment(v) { return v + 3; }
function collect() { fullGC(); }
function runAcrossGC(n, gcAt) {
    let s = 0;
    for (let i = 0; i < n; i++) {
        if (i === gcAt)
            collect();
        s = increment(s);
    }
    return s;
}
for (let i = 0; i < 40; i++)
    stable("before the GC", runAcrossGC(1000, -1));
stable("across the GC", runAcrossGC(200000, 100000));
for (let i = 0; i < 3; i++)
    stable("across GCs " + i, runAcrossGC(200000, 50000 * (i + 1)));
for (let i = 0; i < 40; i++)
    stable("after the GCs", runAcrossGC(1000, -1));

// Stack overflow near the limit: the inlined callee's frame needs room like a call's; the
// RangeError reaches the caller, and inlined calls work again after it
function leaf(d) { return (d & 1) + 1; }
function recurse(d) {
    if (d === 0)
        return 0;
    return recurse(d - 1) + leaf(d);
}
function overflow() {
    try {
        return recurse(1e7);
    } catch (e) {
        return e.constructor.name;
    }
}
for (let i = 0; i < 3; i++) {
    stable("overflow " + i, overflow());
    stable("after the overflow " + i, recurse(1000));
}
for (let i = 0; i < 2000; i++)
    stable("recurse", recurse(100));

print("OK jit-inline " + digest.toString(16) + " " + checked);
