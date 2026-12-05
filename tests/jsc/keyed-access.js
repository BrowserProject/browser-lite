// Reads, writes and `in` with a string or symbol key (o[key], o[key] = v, key in o) at sites that
// see many shapes and keys, interpreted and compiled (compiled code goes through the VM's
// megamorphic cache, docs/jit.md; run.sh runs it with and without the JIT, also with the GC every
// few allocations): getters and setters added later to the object or its prototype, prototypes
// changed, read-only properties, frozen objects and prototypes, proxies as bases and on the chain,
// symbols, index-like strings, dictionaries, transitions past the inline capacity, the global
// object through its proxy and another realm's global object. The expected values come from the
// language's rules, checked against Reflect.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
function throws(name, f, type) {
    try {
        f();
    } catch (e) {
        if (!(e instanceof type))
            throw new Error(name + ": threw " + e);
        return;
    }
    throw new Error(name + ": did not throw");
}
const rounds = 400;
let checked = 0;

function get(o, k) {
    return o[k];
}
function set(o, k, v) {
    o[k] = v;
}
function strictSet(o, k, v) {
    "use strict";
    o[k] = v;
}
function has(o, k) {
    return k in o;
}

// Many shapes and keys at one site, own and prototype properties and absences
const keys = [];
for (let k = 0; k < 24; k++)
    keys.push("k" + k);
const proto = { shared: "p", k3: "proto3" };
const objects = [];
for (let s = 0; s < 12; s++) {
    const o = Object.create(s & 1 ? proto : Object.prototype);
    for (let k = 0; k < s * 2; k++)
        o[keys[k]] = s * 100 + k;
    objects.push(o);
}
const probes = keys.concat(["shared", "missing", "toString", "hasOwnProperty"]);
for (let r = 0; r < rounds; r++) {
    for (const o of objects) {
        for (const k of probes) {
            check("read " + k, get(o, k), Reflect.get(o, k));
            check("in " + k, has(o, k), Reflect.has(o, k));
            checked++;
        }
    }
}

// Writes: replacements, transitions, past the inline capacity (new butterflies)
for (let r = 0; r < rounds / 4; r++) {
    const o = {};
    const s = r & 1 ? Object.create(proto) : {};
    for (let k = 0; k < 24; k++) {
        set(o, keys[k], r + k);
        strictSet(s, keys[k], r - k);
    }
    for (let k = 0; k < 24; k++) {
        set(o, keys[k], get(o, keys[k]) + 1);
        check("write", Object.getOwnPropertyDescriptor(o, keys[k]).value, r + k + 1);
        check("strict write", Object.getOwnPropertyDescriptor(s, keys[k]).value, r - k);
    }
    check("order", Object.keys(o).join(), keys.join());
    checked++;
}

// A getter and a setter added to the object and to its prototype after the site cached them
{
    const base = { a: 1 };
    const derived = Object.create(base);
    derived.own = 2;
    for (let r = 0; r < rounds; r++) {
        check("before getter", get(derived, "a"), 1);
        check("before own getter", get(derived, "own"), 2);
    }
    let seenThis = null;
    Object.defineProperty(base, "a", { get() { seenThis = this; return "getter"; }, configurable: true });
    check("prototype getter", get(derived, "a"), "getter");
    check("getter this", seenThis, derived);
    Object.defineProperty(derived, "own", { get() { return "own getter"; }, configurable: true });
    check("own getter", get(derived, "own"), "own getter");
    for (let r = 0; r < rounds; r++)
        set(derived, "s", r);
    let written = null;
    Object.defineProperty(base, "t", { set(v) { written = [this, v]; }, configurable: true });
    for (let r = 0; r < rounds; r++)
        set(Object.create(base), "t", r);
    check("setter value", written[1], rounds - 1);
    const target = Object.create(base);
    set(target, "t", "x");
    check("setter this", written[0], target);
    check("setter shadows nothing", Object.hasOwn(target, "t"), false);
    Object.defineProperty(base, "s", { set(v) { written = [this, v]; }, configurable: true });
    const fresh = Object.create(base);
    set(fresh, "s", "late");
    check("late setter", written[1], "late");
    check("late setter no own", Object.hasOwn(fresh, "s"), false);
    Object.defineProperty(base, "a", { get() { throw new RangeError("from getter"); }, configurable: true });
    throws("getter throws", () => get(derived, "a"), RangeError);
    checked++;
}

// Prototypes changed after the site cached a prototype property and an absence
{
    const p1 = { x: "p1" };
    const p2 = { x: "p2", y: "p2y" };
    const o = Object.create(p1);
    for (let r = 0; r < rounds; r++) {
        check("p1 x", get(o, "x"), "p1");
        check("p1 y", get(o, "y"), undefined);
        check("p1 in y", has(o, "y"), false);
    }
    Object.setPrototypeOf(o, p2);
    check("p2 x", get(o, "x"), "p2");
    check("p2 y", get(o, "y"), "p2y");
    check("p2 in y", has(o, "y"), true);
    p1.y = "late";
    Object.setPrototypeOf(o, p1);
    check("p1 late y", get(o, "y"), "late");
    Object.setPrototypeOf(o, null);
    check("null x", get(o, "x"), undefined);
    check("null in x", has(o, "x"), false);
    // A name added to the prototype after its absence was cached
    const q = {};
    const r0 = Object.create(q);
    for (let r = 0; r < rounds; r++)
        check("absent", get(r0, "later"), undefined);
    q.later = 7;
    check("added later", get(r0, "later"), 7);
    check("in added later", has(r0, "later"), true);
    Object.prototype.fromObjectPrototype = 8;
    check("Object.prototype added", get({}, "fromObjectPrototype"), 8);
    delete Object.prototype.fromObjectPrototype;
    check("Object.prototype deleted", get({}, "fromObjectPrototype"), undefined);
    checked++;
}

// Read-only properties and frozen, sealed and non-extensible objects and prototypes
{
    const p = { ro: 1, w: 2 };
    for (let r = 0; r < rounds; r++) {
        const o = Object.create(p);
        set(o, "w", r);
        check("shadowing write", Object.hasOwn(o, "w"), true);
    }
    Object.defineProperty(p, "ro", { writable: false });
    const o = Object.create(p);
    set(o, "ro", 5);
    check("read-only prototype", Object.hasOwn(o, "ro"), false);
    throws("strict read-only prototype", () => strictSet(o, "ro", 5), TypeError);
    Object.freeze(p);
    const o2 = Object.create(p);
    set(o2, "w", 9);
    check("frozen prototype", Object.hasOwn(o2, "w"), false);
    throws("strict frozen prototype", () => strictSet(o2, "w", 9), TypeError);
    const objs = [];
    for (let r = 0; r < 8; r++) {
        const a = { a: 1, b: 2 };
        for (let r2 = 0; r2 < rounds / 8; r2++) {
            set(a, "a", r2);
            set(a, "n" + r, r2);
        }
        objs.push(a);
    }
    Object.freeze(objs[0]);
    Object.seal(objs[1]);
    Object.preventExtensions(objs[2]);
    set(objs[0], "a", "frozen");
    check("frozen replace", objs[0].a, rounds / 8 - 1);
    throws("strict frozen replace", () => strictSet(objs[0], "a", 1), TypeError);
    set(objs[1], "a", "sealed");
    check("sealed replace", objs[1].a, "sealed");
    set(objs[1], "c", 1);
    check("sealed add", Object.hasOwn(objs[1], "c"), false);
    set(objs[2], "c", 1);
    check("non-extensible add", Object.hasOwn(objs[2], "c"), false);
    throws("strict non-extensible add", () => strictSet(objs[2], "c", 1), TypeError);
    set(objs[3], "c", 1);
    check("extensible add", objs[3].c, 1);
    checked++;
}

// Proxies as the base and on the prototype chain
{
    const log = [];
    const target = { a: 1 };
    const proxy = new Proxy(target, {
        get(t, k, receiver) { log.push("get " + String(k)); return k === "self" ? receiver : Reflect.get(t, k, receiver); },
        set(t, k, v, receiver) { log.push("set " + String(k)); return Reflect.set(t, k, v, receiver); },
        has(t, k) { log.push("has " + String(k)); return k === "virtual" || Reflect.has(t, k); },
    });
    for (let r = 0; r < rounds; r++) {
        check("proxy get", get(proxy, "a"), 1);
        check("proxy has", has(proxy, "virtual"), true);
        set(proxy, "b", r);
    }
    check("proxy traps", log.length, rounds * 3);
    check("proxy set", target.b, rounds - 1);
    check("proxy receiver", get(proxy, "self"), proxy);
    const child = Object.create(proxy);
    check("proxy on chain receiver", get(child, "self"), child);
    check("proxy on chain has", has(child, "virtual"), true);
    set(child, "c", 3);
    check("proxy on chain set", Object.hasOwn(child, "c"), true);
    const thrower = new Proxy({}, { get() { throw new SyntaxError("trap"); } });
    throws("proxy trap throws", () => get(thrower, "x"), SyntaxError);
    checked++;
}

// Symbols, index-like strings and the names the cache leaves out
{
    const s1 = Symbol("one");
    const s2 = Symbol.for("two");
    const o = { [s1]: 1, "1.5": "one and a half", "01": "zero one", "-0": "minus zero" };
    o[0] = "zero";
    o[4294967294] = "max index";
    o["4294967295"] = "not an index";
    for (let r = 0; r < rounds; r++) {
        check("symbol", get(o, s1), 1);
        check("absent symbol", get(o, s2), undefined);
        check("in symbol", has(o, s1), true);
        check("index string", get(o, "0"), "zero");
        check("max index", get(o, "4294967294"), "max index");
        check("past max index", get(o, "4294967295"), "not an index");
        check("1.5", get(o, "1.5"), "one and a half");
        check("01", get(o, "01"), "zero one");
        check("-0", get(o, "-0"), "minus zero");
        check("iterator", get([], Symbol.iterator), Array.prototype[Symbol.iterator]);
    }
    set(o, s2, 2);
    check("symbol write", o[s2], 2);
    set(o, "7", "seven");
    check("index write", o[7], "seven");
    Object.defineProperty(Object.getPrototypeOf(o), s1, { get() { return "never"; }, configurable: true });
    check("own symbol shadows", get(o, s1), 1);
    delete Object.prototype[s1];
    const symbolGetter = { get [s2]() { return this; } };
    check("symbol getter this", get(symbolGetter, s2), symbolGetter);
    const f = function named() {};
    const a = [1, 2, 3];
    const typed = new Uint8Array(4);
    for (let r = 0; r < rounds; r++) {
        check("function name", get(f, "name"), "named");
        check("function length", get(f, "length"), 0);
        check("function prototype", get(f, "prototype"), f.prototype);
        check("array length", get(a, "length"), 3);
        check("typed length", get(typed, "length"), 4);
        check("typed 1.5", get(typed, "1.5"), undefined);
        check("typed -0", get(typed, "-0"), undefined);
        check("__proto__", get(a, "__proto__"), Array.prototype);
    }
    set(a, "length", 1);
    check("array length write", a.length, 1);
    const target = {};
    set(target, "__proto__", proto);
    check("__proto__ write", Object.getPrototypeOf(target), proto);
    set(typed, "1.5", 9);
    check("typed 1.5 write", Object.hasOwn(typed, "1.5"), false);
    checked++;
}

// Dictionaries: names deleted and added again, many names
{
    const d = {};
    for (let k = 0; k < 200; k++)
        d["d" + k] = k;
    for (let k = 0; k < 200; k += 3)
        delete d["d" + k];
    for (let r = 0; r < 4; r++) {
        for (let k = 0; k < 200; k++)
            check("dictionary", get(d, "d" + k), k % 3 ? k : undefined);
        for (let k = 0; k < 200; k += 3)
            set(d, "d" + k, -k);
        for (let k = 0; k < 200; k += 3)
            check("dictionary rewritten", get(d, "d" + k), -k);
        for (let k = 0; k < 200; k += 3)
            delete d["d" + k];
    }
    checked++;
}

// The global object through its proxy (window[name] in a page): var and function declarations,
// names defined later, deleted and turned into accessors; let is not a property
var globalVar = "var";
function globalFunction() {}
let globalLet = "let";
{
    const g = globalThis;
    for (let r = 0; r < rounds; r++) {
        check("global var", get(g, "globalVar"), "var");
        check("global function", get(g, "globalFunction"), globalFunction);
        check("global builtin", get(g, "Math"), Math);
        check("global let", get(g, "globalLet"), undefined);
        check("global in", has(g, "globalVar"), true);
        check("global inherited", get(g, "hasOwnProperty"), Object.prototype.hasOwnProperty);
        check("global absent", get(g, "notThere" + (r & 3)), undefined);
    }
    globalVar = "changed";
    check("global var changed", get(g, "globalVar"), "changed");
    for (let r = 0; r < rounds; r++) {
        set(g, "globalLater" + (r & 7), r);
        check("global later", get(g, "globalLater" + (r & 7)), r);
    }
    delete g.globalLater3;
    check("global deleted", get(g, "globalLater3"), undefined);
    check("global deleted in", has(g, "globalLater3"), false);
    Object.defineProperty(g, "globalLater4", { get() { return this; }, configurable: true });
    check("global getter this", get(g, "globalLater4"), g);
    Object.prototype.onObjectPrototype = "inherited";
    check("global inherited later", get(g, "onObjectPrototype"), "inherited");
    delete Object.prototype.onObjectPrototype;
    check("global inherited deleted", get(g, "onObjectPrototype"), undefined);
    Object.defineProperty(g, "globalReadOnly", { value: 1, writable: false, configurable: true });
    set(g, "globalReadOnly", 2);
    check("global read-only", get(g, "globalReadOnly"), 1);
    throws("strict global read-only", () => strictSet(g, "globalReadOnly", 2), TypeError);
    // Another realm's global object: its own names, never this realm's
    const other = createGlobalObject();
    other.otherName = "other";
    for (let r = 0; r < rounds; r++) {
        check("other realm", get(other, "otherName"), "other");
        check("other realm var", get(other, "globalVar"), undefined);
        check("other realm Math", get(other, "Math") === Math, false);
        check("this realm", get(g, "otherName"), undefined);
    }
    other.otherName = "changed";
    check("other realm changed", get(other, "otherName"), "changed");
    checked++;
}

// Values the GC may move between the cache's fill and its use
{
    const made = [];
    for (let r = 0; r < rounds; r++) {
        const o = { ["n" + (r & 15)]: { v: r } };
        made.push(o);
        if (made.length > 32)
            made.shift();
        for (const m of made) {
            const k = Object.keys(m)[0];
            check("gc read", typeof get(m, k).v, "number");
        }
    }
    checked++;
}

print("OK keyed-access " + checked);
