// `typeof` as a value in compiled code, which gives the VM's type strings of primitives, strings,
// symbols, BigInts, functions and objects that cannot be callable in WASM and leaves proxies and
// objects that masquerade as undefined to C++ (docs/jit.md; run.sh runs it with and without the
// JIT), and its compares with "object" and "function" (typeof_is_object, typeof_is_function) and
// the builtins' isCallable (is_callable, here through Array.from's check of its map function),
// which decide primitives, functions and other objects in WASM and the rest in C++. Every result
// must be the language's, also for callable proxies, class constructors, objects that masquerade
// as undefined (the shell's makeMasquerader, document.all's kind) and those of other realms, which
// masquerade only there.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + actual + " instead of " + expected);
}
// The result as a value (op_typeof), and stored in a register of its own
function typeOf(v) { return typeof v; }
function typeOfStored(v) {
    const t = typeof v;
    return t;
}
function isObject(v) { return typeof v === "object"; }
function isFunction(v) { return typeof v === "function"; }
function isObjectJump(v) {
    if (typeof v == "object")
        return true;
    return false;
}
function isFunctionJump(v) {
    if (typeof v != "function")
        return false;
    return true;
}
// Array.from calls its map function only if it is callable, else throws a TypeError
function isCallable(v) {
    try {
        Array.from([], v);
        return v !== undefined;
    } catch (e) {
        if (!(e instanceof TypeError))
            throw e;
        return false;
    }
}
const rounds = 4000;
let checked = 0;
class Base {}
class Derived extends Array {}
function* generator() {}
async function asyncFunction() {}
const cases = [
    [undefined, "undefined"], [null, "object"], [true, "boolean"], [false, "boolean"], [0, "number"],
    [-1, "number"], [1.5, "number"], [-0, "number"], [NaN, "number"], [Infinity, "number"],
    ["", "string"], ["s", "string"], [["a", "b"].join(""), "string"], [Symbol("t"), "symbol"],
    [Symbol.iterator, "symbol"], [0n, "bigint"], [2n ** 80n, "bigint"],
    [function () {}, "function"], [() => {}, "function"], [Base, "function"], [Derived, "function"],
    [generator, "function"], [asyncFunction, "function"], [Math.max, "function"], [Object, "function"],
    [Function.prototype, "function"], [Base.bind(null), "function"], [new Proxy(function () {}, {}), "function"],
    [new Proxy(class {}, {}), "function"], [new Proxy({}, {}), "object"], [new Proxy([], {}), "object"],
    [{}, "object"], [[], "object"], [[1, 2], "object"], [new Derived(), "object"], [new Base(), "object"],
    [Object.create(null), "object"], [new Date(0), "object"], [/r/, "object"], [new Map(), "object"],
    [new Uint8Array(2), "object"], [Object(1), "object"], [Object("s"), "object"], [Object(Symbol()), "object"],
    [(function () { return arguments; })(), "object"], [generator(), "object"], [Promise.resolve(), "object"],
    [Math, "object"], [JSON, "object"], [globalThis, "object"],
    [new Error("e"), "object"], [new DataView(new ArrayBuffer(1)), "object"], [new ArrayBuffer(1), "object"],
    [new Set().values(), "object"], [new WeakMap(), "object"], [Object(true), "object"], [Object(1n), "object"],
    [Promise, "function"], [Error, "function"], [Map, "function"], [Symbol, "function"],
    [Object.getOwnPropertyDescriptor(Map.prototype, "size").get, "function"],
];
// Callable, though its typeof is "undefined"
const masquerader = typeof makeMasquerader === "function" ? makeMasquerader() : undefined;
if (masquerader)
    cases.push([masquerader, "undefined"]);
if (typeof createGlobalObject === "function") {
    const other = createGlobalObject();
    cases.push([other.Function, "function"], [new other.Function(""), "function"], [new other.Object(), "object"],
        [new other.Array(), "object"], [other.eval("() => 1"), "function"]);
    // An object that masquerades as undefined in its own realm is none in ours (the shell's is
    // callable)
    if (typeof other.makeMasquerader === "function")
        cases.push([other.makeMasquerader(), "function"]);
}
for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < cases.length; i++) {
        const [value, expected] = cases[i];
        check("typeof case " + i, typeOf(value), expected);
        check("stored typeof case " + i, typeOfStored(value), expected);
        check("is object case " + i, isObject(value), expected === "object");
        check("is object jump case " + i, isObjectJump(value), expected === "object");
        check("is function case " + i, isFunction(value), expected === "function");
        check("is function jump case " + i, isFunctionJump(value), expected === "function");
        check("is callable case " + i, isCallable(value), expected === "function" || (value === masquerader && value !== undefined));
        checked += 7;
    }
}
// The masquerader's own realm reads it as undefined there
if (typeof createGlobalObject === "function") {
    const other = createGlobalObject();
    if (typeof other.makeMasquerader === "function") {
        const inOther = other.eval("(function (v) { return typeof v; })");
        const isObjectInOther = other.eval("(function (v) { return typeof v === 'object'; })");
        const isFunctionInOther = other.eval("(function (v) { return typeof v === 'function'; })");
        const masquerader = other.makeMasquerader();
        for (let round = 0; round < rounds; round++) {
            check("typeof in the masquerader's realm", inOther(masquerader), "undefined");
            check("typeof of ours in another realm", inOther(makeMasquerader()), "function");
            check("is object in the masquerader's realm", isObjectInOther(masquerader), false);
            check("is function in the masquerader's realm", isFunctionInOther(masquerader), false);
            check("is function of ours in another realm", isFunctionInOther(makeMasquerader()), true);
            checked += 5;
        }
    }
}
print("OK " + checked + " typeof");
