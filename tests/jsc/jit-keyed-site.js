// The one-entry cache of a keyed site (o[key] and o[key] = v with string and symbol keys, docs/jit.md,
// Fast paths; run.sh runs it with and without the JIT, also with the GC every few allocations): a
// site that keeps seeing one shape and one key reads and writes the own data property in WASM, and
// every change of the object afterwards has the language's result. Each scenario runs one object
// and key at a site many times and changes the object halfway: values written by name, properties
// added, deleted, turned into getters and setters, made read-only, frozen objects, dictionaries,
// out-of-line properties, prototype properties and shadowing, keys made at run time (strings that
// are no atoms, of names that exist and that do not, index-like strings, ropes), symbols, proxies and
// objects of the same shape. Expected values come from Reflect.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 600;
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
// The outcome of a strict write: "ok" or the error's name
function strictOutcome(o, k, v) {
    try {
        strictSet(o, k, v);
        return "ok";
    } catch (e) {
        return e.name;
    }
}

// Reads and writes of `key` of the object `make` returns; `change` runs halfway
function scenario(name, make, key, change) {
    const o = make();
    for (let round = 0; round < rounds; round++) {
        if (round === rounds / 2 && change)
            change(o);
        check(name + " read " + round, get(o, key), Reflect.get(o, key));
        const value = round * 3 + 1;
        const before = Reflect.get(o, key);
        const writable = Reflect.set({ __proto__: o }, "probe", 0) && isWritable(o, key);
        set(o, key, value);
        check(name + " write " + round, Reflect.get(o, key), writable ? value : before);
        const strict = strictOutcome(o, key, value + 1);
        check(name + " strict write " + round, strict === "ok" ? Reflect.get(o, key) : strict, writable ? value + 1 : strict === "ok" ? Reflect.get(o, key) : "TypeError");
        checked += 3;
    }
}
// Whether a write of the key sets it (a data property that is writable, an extensible object
// without one, or a setter, which the scenarios check by their value)
function isWritable(o, key) {
    for (let p = o; p; p = Object.getPrototypeOf(p)) {
        const desc = Reflect.getOwnPropertyDescriptor(p, key);
        if (desc) {
            if ("value" in desc)
                return desc.writable && (p === o || Object.isExtensible(o));
            return false;
        }
    }
    return Object.isExtensible(o);
}

function shape() {
    return { a: 1, b: 2, c: 3 };
}
scenario("stable", shape, "b");
scenario("written by name", shape, "b", (o) => { o.b = "named"; });
scenario("added", shape, "b", (o) => { o.d = 4; });
scenario("deleted", shape, "b", (o) => { delete o.b; });
scenario("read-only", shape, "b", (o) => { Object.defineProperty(o, "b", { writable: false }); });
scenario("frozen", shape, "b", (o) => { Object.freeze(o); });
scenario("sealed", shape, "b", (o) => { Object.seal(o); });
scenario("non-extensible", shape, "b", (o) => { Object.preventExtensions(o); });

// Getters and setters in place of the data property
{
    let gets = 0, sets = 0;
    const o = shape();
    for (let round = 0; round < rounds; round++) {
        if (round === rounds / 2)
            Object.defineProperty(o, "b", { get() { gets++; return "got"; }, set(v) { sets++; }, configurable: true });
        const expected = round < rounds / 2 ? round : "got";
        set(o, "b", round);
        check("accessor read " + round, get(o, "b"), expected);
        checked++;
    }
    check("getter calls", gets, rounds / 2);
    check("setter calls", sets, rounds / 2);
}

// Properties past the inline capacity (in the butterfly) and dictionaries
function wide() {
    const o = {};
    for (let i = 0; i < 40; i++)
        o["p" + i] = i;
    return o;
}
scenario("out of line", wide, "p33");
scenario("out of line deleted", wide, "p33", (o) => { delete o.p33; });
scenario("out of line grown", wide, "p33", (o) => { for (let i = 40; i < 80; i++) o["p" + i] = i; });
function dictionary() {
    const o = wide();
    for (let i = 0; i < 30; i += 2)
        delete o["p" + i];
    return o;
}
scenario("dictionary", dictionary, "p33");
scenario("dictionary deleted", dictionary, "p33", (o) => { delete o.p33; });
scenario("dictionary added", dictionary, "p33", (o) => { o.q = 1; delete o.p31; });
scenario("dictionary read-only", dictionary, "p33", (o) => { Object.defineProperty(o, "p33", { writable: false }); });

// Prototype properties: never the site's, shadowing later
{
    const proto = { b: "proto" };
    scenario("prototype", () => Object.create(proto), "b", () => { proto.b = "changed"; });
    const proto2 = { b: "proto" };
    scenario("shadowed", () => Object.create(proto2), "c", (o) => { proto2.c = "late"; });
    scenario("prototype changed", () => Object.create({ b: 1 }), "b", (o) => { Object.setPrototypeOf(o, { b: 2 }); });
}

// Objects of one shape at one site: each one's own value
{
    const objects = [];
    for (let i = 0; i < 8; i++)
        objects.push({ a: i, b: i * 10, c: i * 100 });
    for (let round = 0; round < rounds; round++) {
        const i = round & 7;
        check("same shape " + round, get(objects[i], "b"), round < 8 ? i * 10 : round - 8);
        set(objects[i], "b", round);
        checked++;
    }
}

// Keys made at run time: no atoms, whose text is a name, is no name or is an index
{
    const parts = ["b", "zz", "1"];
    const o = { a: 1, b: 2, 1: "one" };
    for (let round = 0; round < rounds * 2; round++) {
        const part = parts[round % 3];
        // A string made at run time (no atom): the text of `part`
        const key = (part + "!").slice(0, part.length);
        check("made key " + part + " " + round, get(o, key), Reflect.get(o, key));
        set(o, key, round);
        check("made key write " + part + " " + round, Reflect.get(o, key), round);
        checked += 2;
    }
    // A name that only exists as such a string
    const fresh = ("fr" + "esh!").slice(0, 5);
    for (let round = 0; round < rounds; round++) {
        check("fresh " + round, get(o, fresh), round ? round - 1 : undefined);
        set(o, fresh, round);
        checked++;
    }
}

// Ropes as keys (an obfuscated VM's "pre" + name): of names that exist, of no name, of an index,
// of an int32's text, a rope used twice, and one too long to resolve on the stack
{
    const names = ["alpha", "beta", "x1", "7", "nothing"];
    const o = { pre_alpha: 1, pre_beta: 2, pre_x1: 3, pre_7: 4, pre5: "five" };
    const long = "q".repeat(3000);
    o["pre_" + long] = "long";
    for (let round = 0; round < rounds * 2; round++) {
        const name = names[round % 5];
        const key = "pre_" + name;
        check("rope key " + name + " " + round, get(o, key), Reflect.get(o, "pre_" + name));
        check("rope key again " + name + " " + round, get(o, key), Reflect.get(o, "pre_" + name));
        if (name !== "nothing")
            set(o, "pre_" + name, round);
        check("rope key write " + name + " " + round, Reflect.get(o, "pre_" + name), name === "nothing" ? undefined : round);
        check("rope int key " + round, get(o, "pre" + (round % 7)), round % 7 === 5 ? "five" : undefined);
        check("rope long key " + round, get(o, "pre_" + long), "long");
        checked += 5;
    }
    // A rope of a name that does not exist yet, written, then read through other ropes
    for (let round = 0; round < rounds; round++) {
        const key = "late" + "_" + "name";
        check("late " + round, get(o, key), round ? round - 1 : undefined);
        set(o, "la" + "te_name", round);
        checked++;
    }
}

// Symbols: own and inherited, symbols of the registry, and the property turning into a getter
{
    const own = Symbol("own");
    const registered = Symbol.for("registered");
    const o = { [own]: 1, [registered]: 2 };
    for (let round = 0; round < rounds; round++) {
        if (round === rounds / 2)
            Object.defineProperty(o, own, { get() { return "symbol getter"; }, configurable: true });
        check("symbol " + round, get(o, own), round < rounds / 2 ? (round ? round - 1 : 1) : "symbol getter");
        set(o, own, round);
        check("registered " + round, get(o, Symbol.for("registered")), round ? round - 1 + 1000 : 2);
        set(o, registered, round + 1000);
        check("inherited symbol " + round, get(o, Symbol.iterator), undefined);
        checked += 3;
    }
    check("array iterator", get([], Symbol.iterator), Array.prototype[Symbol.iterator]);
}

// A proxy in place of the object: every access through its traps
{
    let traps = 0;
    const target = shape();
    const proxy = new Proxy(target, { get(t, k) { traps++; return Reflect.get(t, k); }, set(t, k, v) { traps++; return Reflect.set(t, k, v); } });
    for (let round = 0; round < rounds; round++) {
        const o = round < rounds / 2 ? target : proxy;
        set(o, "b", round);
        check("proxy " + round, get(o, "b"), round);
        checked++;
    }
    check("proxy traps", traps, rounds);
}

// Many objects that die and the GC that reuses their cells (and structures) between reads
{
    for (let round = 0; round < rounds; round++) {
        const o = { ["k" + (round % 5)]: round, b: round };
        check("short lived " + round, get(o, "b"), round);
        set(o, "b", -round);
        check("short lived write " + round, o.b, -round);
        if (round % 100 === 99 && typeof gc === "function")
            gc();
        checked += 2;
    }
}
print("OK " + checked + " keyed site");
