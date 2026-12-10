// Own element definitions in compiled code (op_put_by_val_direct, docs/jit.md, Fast paths; run.sh
// runs it with and without the JIT, also with the GC every few allocations): an int32 index of an
// int32, double or contiguous array that is no hole, or an append at its length within the vector,
// is written in WASM; holes, growth, values of another type, array storage (frozen, sealed,
// non-extensible arrays), other objects and keys go through the interpreter's slow path. They come
// from array literals with holes and spread, the builtins that define elements (Array.from, map,
// filter, slice and the like, also of a derived class and a species that makes another kind of
// object), computed keys of object literals and class fields. Every result against the same
// function's source run once in a fresh copy (the interpreter's), setters on the prototypes (which
// a definition never calls) and the TypeError of a frozen result.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + actual + " instead of " + expected);
}
let fresh = 0;
// The function's source in a new function, whose code never warms up (its own text)
function copy(f) {
    return new Function("return (" + f.toString() + ") // " + fresh++)();
}
// Own elements, holes and names in order, with their kinds
function describe(a) {
    if (a === null || typeof a !== "object")
        return typeof a + ":" + String(a);
    let out = (Array.isArray(a) ? "array " : "object ") + Object.getPrototypeOf(a)?.constructor?.name + " " + a.length + ":";
    for (const key of Reflect.ownKeys(a)) {
        const d = Object.getOwnPropertyDescriptor(a, key);
        const v = d.value;
        out += String(key) + "=" + (typeof v === "object" && v !== null ? "object" : typeof v + " " + String(v)) + (d.writable ? "w" : "") + (d.enumerable ? "e" : "") + (d.configurable ? "c" : "") + ";";
    }
    return out;
}
function outcome(f, arg) {
    try {
        return describe(f(arg));
    } catch (e) {
        return e.name;
    }
}
const rounds = 800;
let checked = 0;
function compare(name, f, make, times = rounds) {
    const expected = outcome(copy(f), make());
    for (let round = 0; round < times; round++) {
        check(name + " round " + round, outcome(f, make()), expected);
        checked++;
    }
}
const ints = () => [1, 2, 3];
const doubles = () => [1.5, 2.5];
const things = () => [{}, "s", null];
// Array literals: holes before the values make the rest definitions, spread too
compare("holes", (x) => [x[0], , x[1], x[2], 4], ints);
compare("leading hole", (x) => [, x[0], x[1]], ints);
compare("trailing holes", (x) => [x[0], , x[1], , ], ints);
compare("doubles after a hole", (x) => [1, , x[0], x[1], 2.5], doubles);
compare("objects after a hole", (x) => [x[0], , x[1], x[2]], things);
compare("int32 then double", (x) => [1, , 2, 0.5, x[0]], ints);
compare("int32 then object", (x) => [1, , 2, x, "s"], ints);
compare("NaN into doubles", (x) => [1.5, , 2.5, NaN, x[0]], ints);
compare("spread and holes", (x) => [, ...x, , ...x, 9], ints);
compare("spread of doubles", (x) => [...x, , ...x], doubles);
compare("spread of objects", (x) => [0, , ...x, ...x], things);
compare("spread of a string", (x) => [, ..."abc", x[0]], ints);
compare("spread of a long array", (x) => [, ...x], () => Array.from({ length: 300 }, (_, i) => i));
compare("spread of holes", (x) => [, ...x], () => [1, , 3]);
compare("spread of a generator", (x) => [, ...(function* () { yield* x; yield 4; })()], ints);
// Builtins that define elements
compare("Array.from", (x) => Array.from(x, (v) => v * 2), ints);
compare("Array.from doubles", (x) => Array.from(x, (v) => v / 3), ints);
compare("Array.from objects", (x) => Array.from(x, (v) => ({ v })), ints);
compare("Array.from a set", (x) => Array.from(new Set(x)), ints);
compare("Array.from an array-like", (x) => Array.from({ length: 4, 0: x[0], 2: "s" }), ints);
compare("map", (x) => x.map((v) => v + 1), ints);
compare("map holes", (x) => x.map((v) => v), () => [1, , 3]);
compare("map changes type", (x) => x.map((v, i) => (i ? String(v) : v)), ints);
compare("filter", (x) => x.filter((v) => v !== 2), ints);
compare("slice", (x) => x.slice(1), doubles);
compare("concat", (x) => x.concat([7], x), things);
compare("splice", (x) => x.splice(0, 2), ints);
compare("flat", (x) => [x, [x]].flat(2), ints);
compare("Object.entries", (x) => Object.entries({ a: x[0], b: x[1] }), ints);
// A derived class: the results are its instances, also its species
class Derived extends Array {}
compare("derived map", (x) => Derived.from(x).map((v) => v * 2), ints);
compare("derived filter", (x) => Derived.from(x).filter((v) => v > 1), doubles);
// A species that makes a frozen array, a plain object or an array with a setter on its prototype
class Frozen extends Array {
    static get [Symbol.species]() { return function () { return Object.freeze([]); }; }
}
compare("frozen species", (x) => Frozen.from(x).map((v) => v), ints);
class Plain extends Array {
    static get [Symbol.species]() { return function () { return {}; }; }
}
compare("plain species", (x) => Plain.from(x).map((v) => v), ints);
class Sealed extends Array {
    static get [Symbol.species]() { return function () { return Object.seal([0, 0, 0]); }; }
}
compare("sealed species", (x) => Sealed.from(x).map((v) => v + 1), ints);
class NonExtensible extends Array {
    static get [Symbol.species]() { return function () { return Object.preventExtensions([0]); }; }
}
compare("non-extensible species", (x) => NonExtensible.from(x).map((v) => v + 1), ints);
class ReadOnlyLength extends Array {
    static get [Symbol.species]() { return function () { const a = [0]; Object.defineProperty(a, "length", { writable: false }); return a; }; }
}
compare("read-only length species", (x) => ReadOnlyLength.from(x).map((v) => v + 1), ints);
class ReadOnlyElement extends Array {
    static get [Symbol.species]() { return function () { return Object.defineProperty([0, 0, 0], 1, { value: 9, writable: false, configurable: false }); }; }
}
compare("read-only element species", (x) => ReadOnlyElement.from(x).map((v) => v + 1), ints);
// Computed keys and class fields
compare("computed keys", (x) => ({ [0]: x[0], [1]: x[1], ["a" + 1]: 2, [Symbol.iterator]: 3 }), ints);
compare("class fields", (x) => new (class { [0] = x[0]; [x[1]] = 2; ["f"] = 3; })(), ints);
compare("fields of an array", (x) => new (class extends Array { [0] = x[0]; [1] = x[1]; [5] = 5; })(), ints);
compare("fields on a frozen base", (x) => new (class extends (function () { return Object.freeze([]); }) { [0] = x[0]; })(), ints);
// Literals at a warm site, then Array.prototype gets setters for those indices and Object.prototype
// a read-only index: a definition calls no setter and writes past a read-only inherited element
const literal = (x) => [, x[0], x[1], x[2], 5];
for (let round = 0; round < rounds; round++)
    check("literal before setters", describe(literal([1, 2, 3])), describe([, 1, 2, 3, 5]));
let setters = 0;
for (let i = 0; i < 6; i++)
    Object.defineProperty(Array.prototype, i, { set() { setters++; }, get() { return "inherited"; }, configurable: true });
Object.defineProperty(Object.prototype, 7, { value: 0, writable: false, configurable: true });
compare("literal with setters", literal, ints);
compare("map with setters", (x) => x.map((v) => v), ints);
compare("spread with setters", (x) => [, ...x, ...x], ints);
compare("past a read-only inherited element", (x) => [, 0, 0, 0, 0, 0, 0, x[0], x[1]], ints);
check("setters called", setters, 0);
for (let i = 0; i < 6; i++)
    delete Array.prototype[i];
delete Object.prototype[7];
compare("literal after setters", literal, ints);
// String and symbol keys of objects: a definition adds the property like the VM's megamorphic
// cache says for a store (the same transition), never calls a setter of the chain, writes past a
// read-only inherited property, and leaves existing own properties (their attributes) to the slow
// path, also accessors, non-extensible objects, proxies and keys that are indices
const names = () => ["alpha", "beta", "gamma"];
compare("computed names", (x) => ({ [x[0]]: 1, [x[1]]: 2.5, [x[2]]: {} }), names);
compare("computed names extend", (x) => { const o = { a: 1 }; return { ...o, [x[0]]: o, [x[1]]: x }; }, names);
compare("computed name twice", (x) => ({ [x[0]]: 1, [x[0]]: 2 }), names);
compare("computed name over a literal one", (x) => ({ alpha: 1, [x[0]]: 2 }), names);
compare("computed name over an accessor", (x) => ({ get alpha() { return 1; }, [x[0]]: 2 }), names);
compare("index-like names", (x) => ({ ["1"]: x[0], ["4294967295"]: x[1], ["-1"]: x[2], ["01"]: 3 }), names);
compare("symbol names", (x) => ({ [Symbol.toPrimitive]: x[0], [Symbol.for("registered")]: x[1] }), names);
compare("many computed names", (x) => { const o = {}; for (let i = 0; i < 40; i++) Object.assign(o, { [x[i % 3] + i]: i }); return o; }, names);
compare("class field names", (x) => new (class { [x[0]] = 1; [x[1]] = 2; })(), names);
compare("class field names extend", (x) => new (class extends (class { constructor() { this.base = 1; } }) { [x[0]] = 1; ["fixed"] = 2; })(), names);
class ReadOnlyBase {
    constructor() { Object.defineProperty(this, "alpha", { value: 0, writable: false, configurable: true }); }
}
compare("field over a read-only own property", (x) => new (class extends ReadOnlyBase { [x[0]] = 5; })(), names);
class FixedBase {
    constructor() { Object.defineProperty(this, "alpha", { value: 0, writable: false, configurable: false }); }
}
compare("field over a fixed own property", (x) => new (class extends FixedBase { [x[0]] = 5; })(), names);
class AccessorBase {
    constructor() { Object.defineProperty(this, "alpha", { get() { return 0; }, set(v) { throw new Error("set"); }, configurable: true }); }
}
compare("field over an own accessor", (x) => new (class extends AccessorBase { [x[0]] = 5; })(), names);
compare("field of a non-extensible base", (x) => new (class extends (function () { return Object.preventExtensions({}); }) { [x[0]] = 5; })(), names);
compare("field of a sealed base", (x) => new (class extends (function () { return Object.seal({ alpha: 1 }); }) { [x[0]] = 5; })(), names);
let traps = 0;
compare("field of a proxy", (x) => new (class extends (function () { return new Proxy({}, { defineProperty(t, k, d) { traps++; return Reflect.defineProperty(t, k, d); } }); }) { [x[0]] = 5; })(), names);
check("proxy traps", traps > rounds, true);
compare("field of a function", (x) => new (class extends (function () { return function () {}; }) { [x[0]] = 5; })(), names);
compare("field of an array", (x) => new (class extends Array { [x[0]] = 5; })(), names);
// Setters and read-only properties on the chain, added after the sites warmed up
const fields = (x) => new (class { [x[0]] = 1; [x[1]] = 2; })();
const literalNames = (x) => ({ [x[0]]: 1, [x[1]]: 2 });
compare("fields before setters", fields, names);
compare("literal names before setters", literalNames, names);
let nameSetters = 0;
Object.defineProperty(Object.prototype, "alpha", { set() { nameSetters++; }, get() { return "inherited"; }, configurable: true });
Object.defineProperty(Object.prototype, "beta", { value: 0, writable: false, configurable: true });
compare("fields with setters", fields, names);
compare("literal names with setters", literalNames, names);
check("name setters called", nameSetters, 0);
delete Object.prototype.alpha;
delete Object.prototype.beta;
compare("fields after setters", fields, names);
print("OK " + checked + " put_by_val_direct");
