// Object.keys, getOwnPropertySymbols, hasOwn, hasOwnProperty, propertyIsEnumerable,
// Object.prototype.toString, Array.isArray and concat at call sites of compiled code (docs/jit.md,
// Host functions at their call site; run.sh runs it with and without the JIT, also with the GC
// every few allocations): the runtime module computes them from what the structures cache, every
// result here against the language's other way to the same answer (Reflect), for every kind of
// object, after properties came, went, changed their attributes or the prototypes changed, with
// odd `this` values and arguments, for functions replaced by a page, of another realm or changed at
// the site while the loop runs.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
let checked = 0;
function outcome(f, a, b) {
    try {
        return f(a, b);
    } catch (e) {
        return e.name;
    }
}
// The sites, each a function of its own: the interpreter's call link sees one host function
const keysOf = (o) => Object.keys(o);
const symbolsOf = (o) => Object.getOwnPropertySymbols(o);
const hasOwn = (o, k) => Object.hasOwn(o, k);
const owns = (o, k) => Object.hasOwnProperty.call(o, k);
const ownsJump = (o, k) => { if (Object.prototype.hasOwnProperty.call(o, k)) return true; return false; };
const ownsDirect = (o, k) => o.hasOwnProperty(k);
const enumerable = (o, k) => Object.propertyIsEnumerable.call(o, k);
const text = (o) => Object.prototype.toString.call(o);
const textTail = (o) => { "use strict"; return Object.prototype.toString.call(o); };
const isArray = (o) => Array.isArray(o);
const concat = (a, b) => a.concat(b);
const all = (o) => Object.keys(o).concat(Object.getOwnPropertySymbols(o).filter((s) => Object.propertyIsEnumerable.call(o, s)));

const isObject = (o) => o !== null && (typeof o === "object" || typeof o === "function");
const expectKeys = (o) => Reflect.ownKeys(Object(o)).filter((k) => typeof k === "string" && Reflect.getOwnPropertyDescriptor(Object(o), k)?.enumerable).join();
const expectOwns = (o, k) => o === undefined || o === null ? "TypeError" : Reflect.getOwnPropertyDescriptor(Object(o), k) !== undefined;
const expectEnumerable = (o, k) => o === undefined || o === null ? "TypeError" : Reflect.getOwnPropertyDescriptor(Object(o), k)?.enumerable === true;
const list = (a) => typeof a === "string" ? a : a.map(String).join();

const symbol = Symbol("own"), hidden = Symbol("hidden");
const names = ["a", "b", "x", "length", "name", "prototype", "__proto__", "toString", "constructor", "0", "1", "-0", "1.5", "", "a" + "b", symbol, hidden, Symbol.toStringTag, Symbol.iterator, 0, 1, -1, 1.5, true, undefined, null, { toString: () => "a" }];
const rounds = 12;
function compare(name, o) {
    for (let round = 0; round < rounds; round++) {
        if (o !== undefined && o !== null) {
            const keys = outcome(keysOf, o);
            check(name + " keys", list(keys), expectKeys(o));
            check(name + " keys fresh", keys === keysOf(o), false);
            check(name + " keys array", Array.isArray(keys) && Object.getPrototypeOf(keys) === Array.prototype, true);
            check(name + " symbols", list(symbolsOf(o)), list(Reflect.ownKeys(Object(o)).filter((k) => typeof k === "symbol")));
            check(name + " all", list(all(o)), [expectKeys(o), ...Reflect.ownKeys(Object(o)).filter((k) => typeof k === "symbol" && Reflect.getOwnPropertyDescriptor(Object(o), k).enumerable).map(String)].filter((s) => s).join());
        } else {
            check(name + " keys", outcome(keysOf, o), "TypeError");
            check(name + " symbols", outcome(symbolsOf, o), "TypeError");
        }
        for (const k of names) {
            const expected = expectOwns(o, k);
            const label = name + " key " + String(k) + " round " + round;
            check(label + " owns", outcome(owns, o, k), expected);
            check(label + " owns jump", outcome(ownsJump, o, k), expected);
            check(label + " hasOwn", outcome(hasOwn, o, k), expected);
            if (isObject(o) && typeof o.hasOwnProperty === "function")
                check(label + " direct", outcome(ownsDirect, o, k), expected);
            check(label + " enumerable", outcome(enumerable, o, k), expectEnumerable(o, k));
            checked += 5;
        }
        check(name + " isArray", isArray(o), o instanceof Array && Object.prototype.toString !== null && JSON.stringify(Object(o))?.[0] === "[" || false);
        checked += 4;
    }
}
function compareText(name, o, expected) {
    for (let round = 0; round < rounds; round++) {
        check(name + " text", text(o), expected);
        check(name + " text tail", textTail(o), expected);
        checked += 2;
    }
}

// Every kind of object
class Plain { constructor() { this.a = 1; } get b() { return 2; } x() {} }
class Derived extends Plain { #p = 1; constructor() { super(); this.x = 3; } }
const withHidden = Object.defineProperty({ a: 1, [symbol]: 1 }, "b", { value: 2, enumerable: false });
Object.defineProperty(withHidden, hidden, { value: 2, enumerable: false });
const dictionary = {};
for (let i = 0; i < 1500; i++)
    dictionary["p" + i] = i;
dictionary.a = 1;
delete dictionary.p7;
const kinds = {
    "empty": {}, "plain": { a: 1, b: 2, x: undefined }, "symbols": { a: 1, [symbol]: 2 }, "hidden": withHidden,
    "indexed": { 0: 1, 1: 2, a: 3 }, "class": new Plain(), "derived class": new Derived(),
    "null prototype": Object.assign(Object.create(null), { a: 1 }), "inherits": Object.create({ a: 1, b: 2 }),
    "getter": { get a() { throw new Error("getter called"); }, set b(v) {} },
    "frozen": Object.freeze({ a: 1, b: 2 }), "sealed": Object.seal({ a: 1 }),
    "dictionary": dictionary, "deleted": (() => { const o = { a: 1, b: 2, x: 3 }; delete o.b; return o; })(),
    "array": [1, , 3], "empty array": [], "array names": Object.assign([1], { a: 1, [symbol]: 2 }), "subclass": new (class extends Array {})(2),
    "function": function name(a, b) {}, "arrow": () => 1, "class function": class A { static a = 1; }, "bound": function () {}.bind(),
    "host function": Math.max, "constructor": Map, "string object": new String("ab"), "number object": new Number(1),
    "typed array": new Uint8Array(2), "data view": new DataView(new ArrayBuffer(1)), "map": new Map([["a", 1]]), "date": new Date(0), "regexp": /a/g,
    "error": new Error("e"), "promise": Promise.resolve(), "proxy": new Proxy({ a: 1, b: 2 }, {}), "proxy array": new Proxy([1], {}),
    "sloppy arguments": (function (a) { return arguments; })(1, 2), "strict arguments": (function () { "use strict"; return arguments; })(1),
    "math": Math, "json": JSON, "global": globalThis,
    "undefined": undefined, "null": null, "number": 1, "double": 1.5, "string": "ab", "boolean": true, "symbol": Symbol("s"), "bigint": 1n,
};
for (const [name, o] of Object.entries(kinds)) {
    if (name === "global")
        continue;
    if (name.includes("array") && !name.includes("typed") || name === "subclass") {
        for (let round = 0; round < rounds; round++)
            check(name + " isArray", isArray(o), true);
    }
    compare(name, o);
}
for (let round = 0; round < rounds; round++) {
    check("global owns", owns(globalThis, "Object"), true);
    check("global owns none", owns(globalThis, "none"), false);
    check("global enumerable", enumerable(globalThis, "Object"), false);
}

// toString with and without Symbol.toStringTag, own, inherited, a getter, taken away again
compareText("undefined", undefined, "[object Undefined]");
compareText("null", null, "[object Null]");
for (const [value, expected] of [[{}, "Object"], [[], "Array"], [() => 1, "Function"], [/a/, "RegExp"], [new Date(0), "Date"], [new Error(""), "Error"], [1, "Number"], ["s", "String"], [true, "Boolean"], [Symbol(), "Symbol"], [1n, "BigInt"], [new Map(), "Map"], [new Uint8Array(1), "Uint8Array"], [(function () { return arguments; })(), "Arguments"], [new Proxy([], {}), "Array"], [new Proxy({}, {}), "Object"], [Math, "Math"], [Object.create(null), "Object"], [new (class { get [Symbol.toStringTag]() { return "Tagged"; } })(), "Tagged"], [{ [Symbol.toStringTag]: "Own" }, "Own"], [{ [Symbol.toStringTag]: 1 }, "Object"]])
    compareText(expected, value, "[object " + expected + "]");
const tagPrototype = {}, tagged = Object.create(tagPrototype);
compareText("before the tag", tagged, "[object Object]");
tagPrototype[Symbol.toStringTag] = "Added";
compareText("inherited tag", tagged, "[object Added]");
tagPrototype[Symbol.toStringTag] = "Changed";
compareText("changed tag", tagged, "[object Changed]");
delete tagPrototype[Symbol.toStringTag];
compareText("deleted tag", tagged, "[object Object]");
Object.defineProperty(tagPrototype, Symbol.toStringTag, { configurable: true, get() { return "G" + (this === tagged); } });
compareText("getter tag", tagged, "[object Gtrue]");
Object.prototype[Symbol.toStringTag] = "Every";
compareText("every object", { some: 1 }, "[object Every]");
delete Object.prototype[Symbol.toStringTag];
compareText("no longer", { some: 1 }, "[object Object]");

// Changes while the same site runs
function changes() {
    const o = { a: 1 }, seen = [];
    const prototype = Object.getPrototypeOf(o);
    const see = () => { for (let i = 0; i < 5; i++) seen.push(list(keysOf(o)), owns(o, "b"), enumerable(o, "b"), list(symbolsOf(o))); };
    const steps = [
        () => {}, () => { o.b = 2; }, () => { Object.defineProperty(o, "b", { enumerable: false }); },
        () => { Object.defineProperty(o, "b", { enumerable: true }); }, () => { delete o.b; }, () => { o[symbol] = 1; },
        () => { delete o[symbol]; }, () => { prototype.b = 1; }, () => { o.b = 3; }, () => { delete prototype.b; delete o.b; },
        () => { o[5] = 1; }, () => { delete o[5]; }, () => { Object.setPrototypeOf(o, { b: 1 }); }, () => { Object.setPrototypeOf(o, null); },
        () => { Object.freeze(o); },
    ];
    for (const step of steps) {
        step();
        see();
        check("changes", seen.slice(-4).join("|"), [expectKeys(o), expectOwns(o, "b"), expectEnumerable(o, "b"), list(Reflect.ownKeys(o).filter((k) => typeof k === "symbol"))].join("|"));
    }
    return seen.join("|");
}
const firstChanges = changes();
for (let round = 0; round < 100; round++)
    check("changes again", changes(), firstChanges);
// The result is the caller's own array
for (let round = 0; round < 50; round++) {
    const o = { a: 1, b: 2, x: 3 };
    const keys = keysOf(o), joined = concat(keys, symbolsOf(o));
    keys[0] = "changed";
    keys.push("more");
    check("own copy", keysOf(o).join(), "a,b,x");
    check("own concat", joined.join(), "a,b,x");
    joined.length = 1;
    check("shorter", joined.join() + keys.join(), "achanged,b,x,more");
}

// concat: species, isConcatSpreadable, holes, lengths, subclasses, prototypes with elements
const concats = () => {
    const keys = Object.keys({ a: 1, b: 2 });
    return [concat(keys, []), concat(keys, [1]), concat(keys, 3), concat(keys, "s"), concat([], keys), concat(keys, keys), concat([1.5, 2], []), concat([, 1], []), concat(keys, [,]),
        concat(keys, new (class extends Array {})()), concat(keys, Object.assign([], { [Symbol.isConcatSpreadable]: false })), concat(keys, { length: 1, 0: "spread", [Symbol.isConcatSpreadable]: true }), concat(keys, new Array(0)), concat(keys, new Array(2))]
        .map((a) => a.length + ":" + Object.keys(a).join() + ":" + a.map((x) => Array.isArray(x) ? "[" + x.length + "]" : String(x)).join()).join(";");
};
const firstConcats = concats();
check("concats", firstConcats, "2:0,1:a,b;3:0,1,2:a,b,1;3:0,1,2:a,b,3;3:0,1,2:a,b,s;2:0,1:a,b;4:0,1,2,3:a,b,a,b;2:0,1:1.5,2;2:1:,1;3:0,1:a,b,;2:0,1:a,b;3:0,1,2:a,b,[0];3:0,1,2:a,b,spread;2:0,1:a,b;4:0,1:a,b,,");
for (let round = 0; round < 200; round++)
    check("concats again", concats(), firstConcats);

// Another function at the site, the builtin replaced by the page and put back, `this` of a bare call
const called = [];
const through = (f, o, k) => f.call(o, k);
for (let round = 0; round < 300; round++)
    check("through", through(Object.prototype.hasOwnProperty, { a: 1 }, "a"), true);
check("another function", through(function (k) { return "mine " + k + this.a; }, { a: 1 }, "a"), "mine a1");
check("another host function", through(Array.prototype.join, [1, 2], "-"), "1-2");
const originals = { keys: Object.keys, isArray: Array.isArray, owns: Object.prototype.hasOwnProperty };
Object.keys = (o) => { called.push("keys"); return originals.keys(o).reverse(); };
Array.isArray = function () { called.push("isArray"); return "replaced"; };
check("replaced keys", keysOf({ a: 1, b: 2 }).join(), "b,a");
check("replaced isArray", isArray([]), "replaced");
Object.keys = originals.keys;
Array.isArray = originals.isArray;
check("put back", keysOf({ a: 1, b: 2 }).join() + isArray([]), "a,btrue");
check("calls of the page's", called.join(), "keys,isArray");
delete Object.getOwnPropertySymbols;
check("deleted", outcome(symbolsOf, {}), "TypeError");
Object.defineProperty(Object, "getOwnPropertySymbols", { value: (o) => Reflect.ownKeys(o).filter((k) => typeof k === "symbol"), writable: true, configurable: true });
const bare = (k) => { const hasOwnProperty = Object.prototype.hasOwnProperty; return hasOwnProperty(k); };
for (let round = 0; round < 200; round++)
    check("bare", outcome(bare, "a"), "TypeError");
// Proxies: the traps run, in their order
const trapped = [];
const proxy = new Proxy({ a: 1 }, {
    ownKeys(t) { trapped.push("ownKeys"); return Reflect.ownKeys(t); },
    getOwnPropertyDescriptor(t, k) { trapped.push("descriptor " + String(k)); return Reflect.getOwnPropertyDescriptor(t, k); },
    get(t, k) { trapped.push("get " + String(k)); return t[k]; },
});
for (let round = 0; round < 50; round++) {
    trapped.length = 0;
    keysOf(proxy); owns(proxy, "a"); enumerable(proxy, "b"); text(proxy);
    check("traps", trapped.join(), "ownKeys,descriptor a,descriptor a,descriptor b,get Symbol(Symbol.toStringTag)");
}
const { proxy: revoked, revoke } = Proxy.revocable([], {});
revoke();
for (let round = 0; round < 50; round++)
    check("revoked", outcome(isArray, revoked) + outcome(keysOf, revoked), "TypeErrorTypeError");
// Keys made at run time, and one that no object has
for (let round = 0; round < 200; round++) {
    check("rope", owns({ roundabout: 1 }, "round" + "about".slice(0)), true);
    check("new name", owns({ a: 1 }, "never" + round), false);
}

// Another realm's functions and objects: its arrays, its TypeError
if (typeof createGlobalObject === "function") {
    const other = createGlobalObject();
    const otherKeys = (o) => other.Object.keys(o);
    const otherConcat = (a, b) => other.Array.prototype.concat.call(a, b);
    for (let round = 0; round < 300; round++) {
        const o = { a: 1, b: 2 };
        check("other realm keys", otherKeys(o) instanceof other.Array && otherKeys(o).join() === "a,b", true);
        check("other realm object", keysOf(other.eval("({ c: 1 })")).join(), "c");
        check("other realm array", isArray(other.eval("[]")), true);
        check("other realm owns", other.Object.prototype.hasOwnProperty.call(o, "a"), true);
        check("other realm concat", otherConcat(keysOf(o), []).join(), "a,b");
        check("other realm error", outcome(() => other.Object.keys(null)), "TypeError");
    }
    // A realm having a bad time: its arrays have setters from the prototype
    const bad = createGlobalObject();
    const run = bad.eval("(function () { const k = (o) => Object.keys(o); let r; for (let i = 0; i < 500; i++) r = k({ a: 1, b: 2 }); Object.defineProperty(Array.prototype, 5, { set(v) {}, configurable: true }); for (let i = 0; i < 50; i++) r = k({ a: 1, b: 2 }); r[5] = 1; return r.length + r.join(); })");
    check("bad time", run(), "2a,b");
}
// The species and the spreadable symbol of this realm, last: they stay changed
const a = Object.keys({ a: 1 });
Array.prototype[Symbol.isConcatSpreadable] = false;
for (let round = 0; round < 50; round++)
    check("not spreadable", concat(a, []).length, 2);
delete Array.prototype[Symbol.isConcatSpreadable];
for (let round = 0; round < 50; round++)
    check("spreadable again", concat(a, []).length, 1);
Array.prototype.constructor = { [Symbol.species]: function () { return { length: 0, species: true }; } };
for (let round = 0; round < 50; round++)
    check("species", concat(a, []).species, true);
print("OK " + checked + " host intrinsics");
