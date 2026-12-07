// `in` with a value as the key in compiled code (docs/jit.md, Fast paths; run.sh runs it with and
// without the JIT, also with the GC every few allocations): an int32 index of an array or plain
// object is decided in WASM (holes and indices past the end false only while the realm's array
// prototype chain is sane), a string key through the VM's megamorphic cache for `in`, which a miss
// fills by JSC's rules; everything else through the interpreter's slow path. Every result against
// Reflect.has, which is the language's [[HasProperty]], also when the realm's prototypes gain
// indexed properties or prototypes change while the loop runs, for proxies (each `has` trap call
// counted), symbols, getters (not called), typed arrays, strings and the TypeError of primitives.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + actual + " instead of " + expected);
}
function has(o, k) { return k in o; }
function hasJump(o, k) {
    if (k in o)
        return true;
    return false;
}
// The result or the error's name
function outcome(f, o, k) {
    try {
        return f(o, k);
    } catch (e) {
        return e.name;
    }
}
const rounds = 400;
let checked = 0;
function compare(name, o, keys, times = rounds) {
    for (let round = 0; round < times; round++) {
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            const expected = outcome(Reflect.has, o, k);
            check(name + " key " + String(k) + " round " + round, outcome(has, o, k), expected);
            check(name + " jump key " + String(k) + " round " + round, outcome(hasJump, o, k), expected);
            checked += 2;
        }
    }
}
const indices = [0, 1, 2, 3, 4, 5, 7, 8, 100, -1, 1.5, -0, 2 ** 31, 4294967294, 4294967295];
compare("int32 array", [1, 2, 3, 4], indices);
compare("double array", [1.5, 2.5, NaN, 4.5], indices);
compare("contiguous array", [{}, "s", null, undefined], indices);
compare("holes", [1, , 3, , 5], indices);
compare("double holes", [1.5, , 3.5], indices);
compare("contiguous holes", ["a", , "c"], indices);
compare("empty", [], indices);
compare("copy on write", [1, 2, 3], indices);
compare("plain object", { 0: "a", 2: "c", x: 1 }, indices.concat(["0", "1", "x", "y"]));
compare("array names", Object.assign([1, 2], { x: 1 }), indices.concat(["x", "length", "push", "toString", "y", "1", "01"]));
compare("frozen", Object.freeze([1, , 3]), indices);
compare("sparse", (() => { const a = [1]; a[1000] = 2; return a; })(), [0, 1, 999, 1000, 1001]);
compare("derived", new (class extends Array {})(3).fill(1), indices);
compare("typed array", new Int8Array(4), indices.concat(["0", "-0", "1.5", "length"]));
compare("arguments", (function () { return arguments; })(1, 2), indices);
compare("string object", new String("abc"), indices.concat(["length"]));
compare("function", function f(a, b) {}, ["length", "name", "prototype", "call", 0, "x"]);
const symbol = Symbol("s");
compare("symbols", { [symbol]: 1, s: 2 }, [symbol, Symbol.iterator, "s", Symbol("s")]);
compare("getter", Object.defineProperty({}, "g", { get() { throw new Error("getter called"); } }), ["g", "h", 0]);
compare("primitives", 1, [0, "x"], 10);
compare("string base", "abc", [0, "length"], 10);
compare("null base", null, [0, "x"], 10);
compare("undefined base", undefined, [0], 10);
compare("dictionary", (() => {
    const o = {};
    for (let i = 0; i < 100; i++)
        o["k" + i] = i;
    delete o.k5;
    return o;
})(), ["k0", "k5", "k99", "k100", 0]);
compare("null prototype", Object.create(null), ["x", "toString", 0]);
compare("global", globalThis, ["print", "Object", "nothing", 0]);

// Proxies: the trap once per `in`
let traps = 0;
const proxy = new Proxy({ a: 1, 0: 2 }, {
    has(target, key) {
        traps++;
        return key === "b" || key in target;
    },
});
for (let round = 0; round < rounds; round++) {
    const before = traps;
    check("proxy a", has(proxy, "a"), true);
    check("proxy b", has(proxy, "b"), true);
    check("proxy c", has(proxy, "c"), false);
    check("proxy 0", has(proxy, 0), true);
    check("proxy 1", has(proxy, 1), false);
    check("proxy traps", traps - before, 5);
    checked += 6;
}
check("proxy prototype", has(Object.create(proxy), "b"), true);

// Many shapes at one site, then prototypes changed: the megamorphic cache's entries go stale
const proto = { inherited: 1 };
const shapes = [];
for (let i = 0; i < 40; i++) {
    const o = Object.create(proto);
    o["own" + i] = i;
    o.common = 1;
    shapes.push(o);
}
const names = ["inherited", "common", "own3", "missing", "toString", "late"];
function checkShapes(label) {
    for (let round = 0; round < 50; round++) {
        for (const o of shapes) {
            for (const name of names) {
                check(label + " " + name, has(o, name), Reflect.has(o, name));
                checked++;
            }
        }
    }
}
checkShapes("shapes");
proto.late = 1;
checkShapes("prototype gained a name");
delete proto.inherited;
checkShapes("prototype lost a name");
Object.setPrototypeOf(proto, { toString: 1, missing: 2 });
checkShapes("prototype of the prototype replaced");
Object.setPrototypeOf(shapes[3], null);
checkShapes("an object's prototype replaced");
Object.prototype.late = 1;
checkShapes("Object.prototype gained a name");
delete Object.prototype.late;
checkShapes("Object.prototype lost it again");
Object.setPrototypeOf(proto, new Proxy({}, { has(t, k) { return k === "trapped"; } }));
names.push("trapped");
checkShapes("a proxy in the chain");

// Indexed properties added to the prototypes while the loop runs, in other realms (so the rest of
// this file keeps its sane chain), and at the end in this one
function holes(realm, label, change) {
    const hasThere = realm.eval("(" + has.toString() + ")");
    const arrays = realm.eval("[[1, , 3, , 5], [1.5, , 3.5], ['a', , 'c'], [], [1, 2, 3]]");
    for (let round = 0; round < 3000; round++) {
        if (round === 1500)
            change();
        for (let a = 0; a < arrays.length; a++) {
            for (const i of [0, 1, 3, 4, 7]) {
                check(label + " array " + a + " index " + i + " round " + round, hasThere(arrays[a], i), Reflect.has(arrays[a], i));
                checked++;
            }
        }
    }
}
if (typeof createGlobalObject === "function") {
    const one = createGlobalObject();
    holes(one, "Array.prototype", () => { one.Array.prototype[3] = 1; });
    const two = createGlobalObject();
    holes(two, "Object.prototype", () => { two.Object.prototype[1] = 1; });
    const three = createGlobalObject();
    holes(three, "Array.prototype getter", () => Object.defineProperty(three.Array.prototype, 4, { get() { throw new Error("getter called"); } }));
    const four = createGlobalObject();
    holes(four, "Array.prototype replaced", () => Object.setPrototypeOf(four.Array.prototype, { 7: 1 }));
    // An array of another realm at a site of this one
    const other = createGlobalObject();
    compare("other realm", other.eval("[1, , 3]"), [0, 1, 2, 3]);
}
holes({ eval: (s) => (0, eval)(s) }, "this realm", () => { Array.prototype[1] = 1; });
print("OK " + checked + " in");
