// Reads, writes and `in` by key and by name at sites of many shapes and keys in compiled code
// (docs/jit.md, Fast paths; run.sh runs it with and without the JIT, also with the GC every few
// allocations): 40 shapes by 30 keys against Reflect, while objects gain and lose properties, get
// accessors, are frozen, change their prototype or a prototype changes, and for proxies, index like
// strings and symbols. Reads by name of properties that some objects have themselves and
// others inherit or lack (which the interpreter's cache gives up on) after collections and
// prototype changes. `-- short`: fewer rounds, for the runs with many collections.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const gc = globalThis.gc ?? (() => {});
const isShort = globalThis.arguments?.[0] === "short";
let checked = 0;
const get = (o, k) => o[k];
const has = (o, k) => k in o;
const set = (o, k, v) => { o[k] = v; };
const setStrict = (o, k, v) => { "use strict"; o[k] = v; };
function attempt(f, ...values) {
    try {
        return f(...values);
    } catch (e) {
        return e.name;
    }
}

// 40 shapes by 30 keys
const symbol = Symbol("key");
const keys = [];
for (let i = 0; i < 24; i++)
    keys.push("k" + i);
keys.push("0", "7", "-1", "1.5", symbol, "toString");
function shape(i) {
    const o = i % 5 === 4 ? Object.create({ k1: "inherited", k30: 1 }) : {};
    for (let j = 0; j < keys.length; j++) {
        const k = keys[(j * 7 + i) % keys.length];
        if ((i * 31 + j * 17) % 3)
            o[k] = i * 100 + j;
    }
    return o;
}
const makeObjects = () => Array.from({ length: 40 }, (_, i) => shape(i));
function compareAll(name, objects) {
    for (let i = 0; i < objects.length; i++) {
        for (const k of keys) {
            check(name + " get " + i + " " + String(k), get(objects[i], k), Reflect.get(objects[i], k));
            check(name + " in " + i + " " + String(k), has(objects[i], k), Reflect.has(objects[i], k));
            checked += 2;
        }
    }
}
let objects = makeObjects();
const rounds = isShort ? 3 : 30;
for (let round = 0; round < rounds; round++)
    compareAll("round " + round, objects);
// Writes: replacements and transitions, also past the inline and out-of-line capacities
for (let round = 0; round < rounds; round++) {
    objects = makeObjects();
    for (let i = 0; i < objects.length; i++) {
        for (let j = 0; j < keys.length; j++) {
            const k = keys[(j * 11 + round) % keys.length];
            const before = Reflect.ownKeys(objects[i]).length, own = Object.hasOwn(objects[i], k);
            (round & 1 ? set : setStrict)(objects[i], k, round * 1000 + j);
            check("set " + i + " " + String(k), Reflect.get(objects[i], k), round * 1000 + j);
            check("count", Reflect.ownKeys(objects[i]).length, before + (own ? 0 : 1));
            checked += 2;
        }
    }
    compareAll("written", objects);
}

// Changes between the rounds of the same warm sites
const change = [
    (o) => { delete o.k3; },
    (o) => { o.added = 1; o.k3 = "back"; },
    (o, i) => { Object.defineProperty(o, "k5", { configurable: true, get() { return "got " + i; }, set(v) { this.was = v; } }); },
    (o) => { Object.defineProperty(o, "k6", { configurable: true, writable: false, value: "read only" }); },
    (o, i) => { if (i % 2) Object.setPrototypeOf(o, { k3: 1, k40: 2, get k7() { return "inherited getter"; } }); },
    () => { Object.prototype.k4 = "everywhere"; },
    () => { Object.defineProperty(Object.prototype, "k8", { configurable: true, get() { return typeof this; } }); },
    () => { delete Object.prototype.k4; delete Object.prototype.k8; },
    (o, i) => { if (i % 3 === 0) Object.freeze(o); else if (i % 3 === 1) Object.preventExtensions(o); },
    () => gc(),
];
objects = makeObjects();
for (const [step, apply] of change.entries()) {
    objects.forEach(apply);
    for (let round = 0; round < (isShort ? 1 : 3); round++) {
        compareAll("change " + step, objects);
        const copies = objects.map((o) => Object.create(Object.getPrototypeOf(o), Object.getOwnPropertyDescriptors(o)));
        for (let i = 0; i < objects.length; i++) {
            if (Object.isFrozen(objects[i]))
                Object.freeze(copies[i]);
            else if (!Object.isExtensible(objects[i]))
                Object.preventExtensions(copies[i]);
            for (const k of ["k3", "k5", "k6", "k9", "k41", symbol]) {
                // Like Reflect.set: whether the write took, what the object holds then
                const took = Reflect.set(copies[i], k, round);
                check("strict write " + step + " " + i + " " + String(k), attempt(setStrict, objects[i], k, round), took ? undefined : "TypeError");
                check("written " + step + " " + i + " " + String(k), Reflect.get(objects[i], k), Reflect.get(copies[i], k));
                check("names " + step + " " + i, Reflect.ownKeys(objects[i]).map(String).join(), Reflect.ownKeys(copies[i]).map(String).join());
                checked += 3;
            }
        }
    }
}
// Proxies among them: every trap runs
const traps = [];
const proxy = new Proxy({ k1: 1 }, { get(t, k, r) { traps.push("get " + String(k)); return Reflect.get(t, k, r); }, has(t, k) { traps.push("has " + String(k)); return k in t; }, set(t, k, v) { traps.push("set " + String(k)); t[k] = v; return true; } });
const inherits = Object.create(proxy);
for (let round = 0; round < 50; round++) {
    traps.length = 0;
    check("proxy", [get(proxy, "k1"), has(proxy, "k2"), get(inherits, "k1"), has(inherits, "k9"), get({ k1: 5 }, "k1")].join(), "1,false,1,false,5");
    set(proxy, "k1", 1);
    check("traps", traps.join(), "get k1,has k2,get k1,has k9,set k1");
}

// Names at sites whose objects have the property themselves, inherit it or lack it
const named = (o) => [o.clone, o.customMerge, o.isMergeableObject, "clone" in o, "customMerge" in o, o?.clone == null, o.customMerge != null];
const base = { customMerge: "inherited" };
const cases = [{ clone: 1 }, { clone: 2, x: 1 }, {}, { x: 1, y: 2 }, Object.create(base), Object.create(base, { clone: { value: 3 } }), { customMerge: undefined }, { clone: null }, [1], () => 1, new Map(), Object.create(null)];
const expected = (o) => [Reflect.get(o, "clone"), Reflect.get(o, "customMerge"), Reflect.get(o, "isMergeableObject"), Reflect.has(o, "clone"), Reflect.has(o, "customMerge"), Reflect.get(o, "clone") === undefined || Reflect.get(o, "clone") === null, !(Reflect.get(o, "customMerge") === undefined || Reflect.get(o, "customMerge") === null)];
for (let round = 0; round < 400; round++) {
    if (round % 100 === 50)
        gc();
    if (round === 220)
        base.customMerge = "changed";
    if (round === 260)
        Object.prototype.isMergeableObject = "everywhere";
    if (round === 300)
        delete Object.prototype.isMergeableObject;
    if (round === 340)
        Object.defineProperty(base, "customMerge", { get() { return "getter " + Object.hasOwn(this, "clone"); } });
    for (const [i, o] of cases.entries())
        check("named " + i + " round " + round, named(o).map(String).join(), expected(o).map(String).join());
    checked += cases.length;
}
for (const primitive of [1, "s", true, Symbol("p"), 1n]) {
    check("primitive in", attempt(() => "clone" in primitive), "TypeError");
    check("primitive read", primitive.clone, undefined);
}
check("undefined in", attempt((o) => "clone" in o, undefined), "TypeError");
check("undefined read", attempt((o) => o.clone, undefined), "TypeError");
// == null as a value
const isNull = (x) => x == null, isNotNull = (x) => x != null;
for (let round = 0; round < 200; round++) {
    for (const [value, nullish] of [[undefined, true], [null, true], [0, false], ["", false], [false, false], [NaN, false], [{}, false], [Symbol.iterator, false], [0n, false]]) {
        check("== null", isNull(value), nullish);
        check("!= null", isNotNull(value), !nullish);
    }
    if (typeof makeMasquerader === "function") {
        check("masquerader", isNull(makeMasquerader()), true);
        check("no masquerader", isNotNull(makeMasquerader()), false);
    }
}

// Names of elements (what Object.keys and JSON give: "0", "12", an id) mean the index: every read,
// write, `in` and hasOwnProperty by such a string as by the number, of every kind of storage
{
    const names = ["0", "1", "2", "5", "9", "10", "63", "007", "00", "-0", "+1", "1e1", "0x1", "1 ", "", "999999999", "1000000000", "4294967294", "4294967295", "99999999999999999999"];
    names.push(...[3, 4, 17, 250].map(String), [1, 2].join(""), "\u0661", "1\u0661");
    const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const enumerable = (o, k) => Object.prototype.propertyIsEnumerable.call(o, k);
    const kinds = [
        () => ({}),
        () => ({ a: 1 }),
        () => Object.assign({ b: 2 }, { 0: "zero", 1: "one", 5: "five" }),
        () => [1, 2, 3],
        () => [1.5, 2.5, , 3.5],
        () => ["x", , "y", {}],
        () => Array.from({ length: 70 }, (_, i) => i),
        () => Object.freeze([1, 2, 3]),
        () => Object.freeze({ 1: 1, c: 3 }),
        () => Object.defineProperty({ 2: 2 }, "5", { configurable: true, get() { return "getter"; }, set(v) { this.was = v; } }),
        () => Object.defineProperty([1, 2, 3], "1", { writable: false, enumerable: false, value: "hidden" }),
        () => Object.create({ 1: "inherited", 9: 9 }),
        () => Object.create(null),
        () => { const a = [1]; a[100000] = 2; return a; },
        () => new Uint8Array(12),
        () => new Float64Array(3),
        () => Object("text"),
        () => (function () { return arguments; })("a", "b"),
        () => () => 1,
        () => new Proxy({ 1: "target" }, {}),
    ];
    const all = (name) => {
        for (const [i, make] of kinds.entries()) {
            const o = make(), twin = make();
            for (const pass of [0, 1]) {
                for (const k of names) {
                    const at = name + " " + i + " " + JSON.stringify(k) + " pass " + pass;
                    const same = (a, b) => typeof a === "object" ? typeof b === "object" : Object.is(a, b);
                    if (!same(get(o, k), Reflect.get(twin, k)))
                        throw new Error("get " + at + ": " + get(o, k));
                    check("in " + at, has(o, k), Reflect.has(twin, k));
                    check("own " + at, hasOwn(o, k), !!Reflect.getOwnPropertyDescriptor(twin, k));
                    check("enumerable " + at, enumerable(o, k), !!Reflect.getOwnPropertyDescriptor(twin, k)?.enumerable);
                    if (pass === 0 && k.length < 4) {
                        const value = [7, 0.5, "v", null][(i + k.length) % 4];
                        const took = Reflect.set(twin, k, value);
                        check("set " + at, attempt(setStrict, o, k, value), took ? undefined : "TypeError");
                        check("names " + at, Reflect.ownKeys(o).map(String).join(), Reflect.ownKeys(twin).map(String).join());
                    }
                    checked += 4;
                }
            }
        }
    };
    for (let round = 0; round < (isShort ? 3 : 25); round++)
        all("element");
    Object.prototype[5] = "everywhere";
    all("element of Object.prototype");
    Array.prototype[2] = "arrays";
    all("element of Array.prototype");
    delete Object.prototype[5];
    delete Array.prototype[2];
    all("elements gone again");
}
print("OK " + checked + " megamorphic");
