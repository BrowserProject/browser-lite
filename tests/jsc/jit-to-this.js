// `this` of sloppy functions in compiled code (op_to_this, docs/jit.md, Fast paths; run.sh runs it
// with and without the JIT): plain objects, arrays, functions and iterators stay as they are in
// WASM, everything else goes through the interpreter's slow path: primitives become their wrapper
// objects, undefined and null the global object's `this`, the global object itself its `this`, the
// object of a `with` scope stays, and so do objects of every other kind. Every result against the
// value strict code sees, converted by the language's rules (Object(v), globalThis), each object's
// identity kept, and sites that change from one kind to the other while their loop runs.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
function sloppyThis() { return this; }
function sloppyKind() { return typeof this + ":" + Object.prototype.toString.call(this); }
function strictThis() { "use strict"; return this; }
// The value sloppy code must see for `this`
function converted(v) {
    if (v === undefined || v === null)
        return globalThis;
    return Object(v);
}
const rounds = 2000;
let checked = 0;
class Base {}
class Derived extends Array {}
function* generator() {}
const objects = [
    {}, [], [1, 2], [1.5], ["a"], new Derived(), new Base(), function () {}, () => {}, Base, Math.max,
    Object.create(null), new Date(0), /r/, new Map(), new Set(), new Uint8Array(2), new Proxy({}, {}),
    new Proxy(function () {}, {}), (function () { return arguments; })(), generator(), Promise.resolve(),
    [][Symbol.iterator](), new Map()[Symbol.iterator](), new Set().values(), ""[Symbol.iterator](),
    "ab".matchAll(/a/g), Math, JSON, globalThis, Object(1), Object("s"), Object(Symbol()), Object(1n),
];
const primitives = [undefined, null, true, false, 0, -0, 1.5, NaN, "", "s", Symbol("t"), 1n];
for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < objects.length; i++) {
        check("object " + i, sloppyThis.call(objects[i]), objects[i]);
        check("object strict " + i, strictThis.call(objects[i]), objects[i]);
        checked += 2;
    }
    for (let i = 0; i < primitives.length; i++) {
        const v = primitives[i];
        const result = sloppyThis.call(v);
        check("primitive type " + i, typeof result, "object");
        if (v === undefined || v === null)
            check("primitive global " + i, result, globalThis);
        else {
            check("primitive wrapper " + i, Object.getPrototypeOf(result), Object.getPrototypeOf(converted(v)));
            check("primitive value " + i, Object.is(result.valueOf(), v), true);
            // A new wrapper per call
            check("primitive new wrapper " + i, result !== sloppyThis.call(v), true);
        }
        check("primitive kind " + i, sloppyKind.call(v), typeof converted(v) + ":" + Object.prototype.toString.call(converted(v)));
        check("primitive strict " + i, Object.is(strictThis.call(v), v), true);
        checked += 4;
    }
    // A plain call: the global object's this
    check("plain call", sloppyThis(), globalThis);
    checked++;
}
// A method of an object in a `with` scope gets the object; a function found in the global scope gets
// the global object's this
const scopeObject = { method: sloppyThis };
for (let round = 0; round < rounds; round++) {
    with (scopeObject) {
        check("with method", method(), scopeObject);
        check("with global function", sloppyThis(), globalThis);
    }
    checked += 2;
}
// A site that saw only arrays first, then everything at once
function arraysThenAll(values) {
    let n = 0;
    for (const v of values)
        n += sloppyThis.call(v) === converted(v) ? 1 : 0;
    return n;
}
const arrays = [[1], [2], [3]];
for (let round = 0; round < rounds; round++)
    check("arrays", arraysThenAll(arrays), arrays.length);
const all = objects.concat([undefined, null]);
for (let round = 0; round < rounds; round++)
    check("all", arraysThenAll(all), all.length);
checked += 2 * rounds;
// The global object of another realm through its function: its own global's this
if (typeof createGlobalObject === "function") {
    const other = createGlobalObject();
    const otherThis = other.eval("(function () { return this; })");
    for (let round = 0; round < rounds; round++) {
        check("other realm plain", otherThis(), other);
        check("other realm undefined", otherThis.call(undefined), other);
        check("other realm ours", otherThis.call(globalThis), globalThis);
        check("other realm object", otherThis.call(scopeObject), scopeObject);
        check("other realm number", Object.getPrototypeOf(otherThis.call(1)), other.Number.prototype);
        checked += 5;
    }
}
print("OK " + checked + " to_this");
