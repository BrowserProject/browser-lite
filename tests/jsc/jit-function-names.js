// Names of functions from computed keys in compiled code (op_set_function_name, docs/jit.md, Fast
// paths; run.sh runs it with and without the JIT, also with the GC every few allocations): a
// function that the site's new_func_exp just made is named in WASM like the interpreter's last
// naming at the site did, the rest (symbols, getters, setters, classes, a name that is already
// there) through the interpreter's slow path. Every function's own properties (name, length,
// prototype and their attributes) and its behaviour against the same source run in a fresh copy
// (the interpreter's): string, number and symbol keys, empty keys and ropes, object literals,
// class fields, methods, accessors and static members, keys whose ToPropertyKey runs code,
// `name` defined before by defineProperty or a static member, and changes after the naming.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + actual + " instead of " + expected);
}
let fresh = 0;
function copy(f) {
    return new Function("return (" + f.toString() + ") // " + fresh++)();
}
function describeFunction(f) {
    if (typeof f !== "function")
        return typeof f + ":" + String(f);
    let out = "function " + Object.getPrototypeOf(f)?.name + ":";
    for (const key of Reflect.ownKeys(f)) {
        const d = Object.getOwnPropertyDescriptor(f, key);
        const v = d.value;
        out += String(key) + "=" + (typeof v === "object" && v !== null ? "object" : typeof v + " " + String(v)) + (d.writable ? "w" : "") + (d.enumerable ? "e" : "") + (d.configurable ? "c" : "") + (d.get ? "g" : "") + (d.set ? "s" : "") + ";";
    }
    return out + " toString " + Function.prototype.toString.call(f).length;
}
// Every function of the result object, its own keys in order
function describe(o) {
    if (o === null || typeof o !== "object" && typeof o !== "function")
        return typeof o + ":" + String(o);
    let out = typeof o === "function" ? describeFunction(o) + "|" : "";
    for (const key of Reflect.ownKeys(o)) {
        const d = Object.getOwnPropertyDescriptor(o, key);
        out += String(key) + "=" + [d.value, d.get, d.set].map((v) => (typeof v === "function" ? describeFunction(v) : typeof v)).join(",") + ";";
    }
    return out;
}
function outcome(f, arg) {
    try {
        return describe(f(arg));
    } catch (e) {
        return e.name + " " + e.message;
    }
}
const rounds = 600;
let checked = 0;
function compare(name, f, make, times = rounds) {
    const expected = outcome(copy(f), make(0));
    for (let round = 0; round < times; round++) {
        check(name + " round " + round, outcome(f, make(round)), expected);
        checked++;
    }
}
const key = () => "dynamic";
const sym = Symbol("described");
// Object literals
compare("string key", (k) => ({ [k]: function () { return 1; } }), key);
compare("arrow", (k) => ({ [k]: () => 1 }), key);
compare("two keys", (k) => ({ [k]: function () {}, [k + "2"]: function (a, b) {} }), key);
compare("number key", (k) => ({ [k]: function () {} }), () => 42);
compare("double key", (k) => ({ [k]: function () {} }), () => 1.5);
compare("empty key", (k) => ({ [k]: function () {} }), () => "");
compare("rope key", (k) => ({ [k + k]: function () {} }), key);
compare("wide key", (k) => ({ [k]: function () {} }), () => "€😀");
compare("symbol key", (k) => ({ [k]: function () {} }), () => sym);
compare("symbol without description", (k) => ({ [k]: function () {} }), () => Symbol());
compare("object key", (k) => ({ [k]: function () {} }), () => ({ toString() { return "converted"; } }));
compare("method", (k) => ({ [k]() {} }), key);
compare("generator", (k) => ({ *[k]() {} }), key);
compare("async", (k) => ({ async [k]() {} }), key);
compare("getter", (k) => ({ get [k]() { return 1; } }), key);
compare("setter", (k) => ({ set [k](v) {} }), key);
compare("named function expression", (k) => ({ [k]: function own() {} }), key);
compare("class expression", (k) => ({ [k]: class {} }), key);
compare("class with static name", (k) => ({ [k]: class { static name() {} } }), key);
compare("class with static name field", (k) => ({ [k]: class { static name = 5; } }), key);
// Class members
compare("class method", (k) => class { [k]() {} }, key);
compare("class static method", (k) => class { static [k]() {} }, key);
compare("class field", (k) => new (class { [k] = function () {}; })(), key);
compare("class field arrow", (k) => new (class { [k] = () => {}; })(), key);
compare("class static field", (k) => class { static [k] = function () {}; }, key);
compare("class symbol field", (k) => new (class { [k] = function () {}; })(), () => sym);
compare("class accessor", (k) => class { get [k]() {} set [k](v) {} }, key);
// The named function works and can change afterwards
compare("call after naming", (k) => {
    const o = { [k]: function (a) { return a * 2; } };
    return { result: o[k](21), name: o[k].name };
}, key);
compare("delete name", (k) => {
    const f = { [k]: function () {} }[k];
    delete f.name;
    return { has: Object.hasOwn(f, "name"), name: f.name };
}, key);
compare("redefine name", (k) => {
    const f = { [k]: function () {} }[k];
    Object.defineProperty(f, "name", { value: "other" });
    return { name: f.name, length: f.length };
}, key);
compare("prototype after naming", (k) => {
    const f = { [k]: function () {} }[k];
    f.prototype.x = 1;
    f.extra = 2;
    return { proto: typeof f.prototype, extra: f.extra, keys: Object.keys(f).join() };
}, key);
compare("construct after naming", (k) => {
    const F = { [k]: function () { this.v = 3; } }[k];
    return new F();
}, key);
// A key whose conversion runs code, the order of the conversions
compare("conversion order", (k) => {
    let order = "";
    const a = { toString() { order += "a"; return "first"; } };
    const b = { toString() { order += "b"; return "second"; } };
    const o = { [a]: function () {}, [b]: () => {} };
    return { order, first: o.first.name, second: o.second.name };
}, key);
compare("throwing key", (k) => ({ [{ toString() { throw new RangeError("key"); } }]: function () {} }), key);
// Many names at one site, the GC between them (the cached naming is per epoch)
compare("many", (k) => {
    const out = {};
    for (let i = 0; i < 40; i++)
        Object.assign(out, { [k + i]: function () {} });
    return out;
}, key, 100);
if (checked < 1000)
    throw new Error("too few checks: " + checked);
print("OK jit-function-names");
