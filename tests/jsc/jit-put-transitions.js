// Writes by name (`o.p = v`, put_by_id) in compiled code (docs/jit.md, Fast paths; run.sh runs it
// with and without the JIT, also with the GC every few allocations): after the interpreter's cache
// a site looks the name up in the VM's megamorphic cache, which holds the replacements and
// transitions of sites of several shapes and the transitions that need a larger butterfly (the 7th
// name added to `{}`, the 11th, the 19th). Objects of many shapes at one site, names past the
// inline capacity of plain objects, instances, functions and arrays; a prototype's data property
// shadowed and that prototype frozen later; setters and read-only properties added to the
// prototype after the writes were cached; objects frozen, sealed or made non-extensible after
// that; object literals, which define their names even where a prototype has a setter; proxies,
// primitives, dictionaries, `__proto__` and an array's `length`; GCs between; TypeErrors in strict
// code. The expected values come from the language's rules, checked with plain reads.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 3000;
let checked = 0;

// Twenty names, each written by a site of its own
function add20(o, v) {
    o.p0 = v; o.p1 = v + 1; o.p2 = v + 2; o.p3 = v + 3; o.p4 = v + 4; o.p5 = v + 5; o.p6 = v + 6;
    o.p7 = v + 7; o.p8 = v + 8; o.p9 = v + 9; o.p10 = v + 10; o.p11 = v + 11; o.p12 = v + 12;
    o.p13 = v + 13; o.p14 = v + 14; o.p15 = v + 15; o.p16 = v + 16; o.p17 = v + 17; o.p18 = v + 18;
    o.p19 = v + 19;
    return o;
}
function strictAdd20(o, v) {
    "use strict";
    o.p0 = v; o.p1 = v + 1; o.p2 = v + 2; o.p3 = v + 3; o.p4 = v + 4; o.p5 = v + 5; o.p6 = v + 6;
    o.p7 = v + 7; o.p8 = v + 8; o.p9 = v + 9; o.p10 = v + 10; o.p11 = v + 11; o.p12 = v + 12;
    o.p13 = v + 13; o.p14 = v + 14; o.p15 = v + 15; o.p16 = v + 16; o.p17 = v + 17; o.p18 = v + 18;
    o.p19 = v + 19;
    return o;
}
function verify(name, o, v) {
    const own = Object.keys(o).filter((k) => /^p\d+$/.test(k));
    check(name + " names", own.length, 20);
    for (let j = 0; j < 20; j++) {
        check(name + " order", own[j], "p" + j);
        check(name + " value", o["p" + j], v + j);
    }
    checked++;
}

// Fresh objects of several kinds at the same sites: the 7th, 11th and 19th names need a larger
// butterfly
function E() {}
class K { constructor() { this.k = 1; } }
for (let round = 0; round < rounds; round++) {
    verify("plain", add20({}, round), round);
    verify("instance", add20(new E(), round), round);
    verify("class", add20(new K(), round), round);
    verify("literal", add20({ a: 1, b: 2, c: 3 }, round), round);
    verify("function", add20(function () {}, round), round);
    const array = add20([1, 2, 3], round);
    verify("array", array, round);
    array.push(4);
    check("array elements", array.length + array[3], 8);
    verify("strict", strictAdd20({}, round), round);
    const doubles = add20({}, round + 0.5);
    check("double", doubles.p18, round + 18.5);
    // Values of every kind
    const values = {};
    values.a = null; values.b = undefined; values.c = "s"; values.d = values; values.e = true;
    values.f = 1.5; values.g = Symbol.iterator; values.h = 10n; values.i = -0;
    check("values", values.a === null && values.b === undefined && values.c === "s" && values.d === values && values.e === true && values.f === 1.5 && values.g === Symbol.iterator && values.h === 10n && Object.is(values.i, -0), true);
}

// One site, many shapes: replacements and transitions of each
function setX(o, v) { o.x = v; }
const shapes = [];
for (let i = 0; i < 12; i++) {
    const o = {};
    for (let j = 0; j <= i; j++)
        o["s" + j] = j;
    shapes.push(o);
}
for (let round = 0; round < rounds; round++) {
    const fresh = {};
    for (let j = 0; j < round % 12; j++)
        fresh["s" + j] = j;
    setX(fresh, round);
    check("many shapes add", fresh.x, round);
    check("many shapes keys", Object.keys(fresh).length, round % 12 + 1);
    const o = shapes[round % 12];
    setX(o, round);
    check("many shapes replace", o.x, round);
}

// A writable data property of the prototype shadowed by the write (Octane's Splay), the prototype
// frozen later: no own property after that, a TypeError in strict code
function Node(key) { this.key = key; }
Node.prototype.left = null;
Node.prototype.right = null;
function setLeft(node, value) { node.left = value; }
function strictSetLeft(node, value) { "use strict"; node.left = value; }
const nodes = [];
for (let round = 0; round < rounds; round++) {
    if (round === rounds / 2)
        Object.freeze(Node.prototype);
    const node = new Node(round);
    if (round & 1)
        node.right = round;
    setLeft(node, round);
    check("shadowed own", Object.hasOwn(node, "left"), round < rounds / 2);
    check("shadowed value", node.left, round < rounds / 2 ? round : null);
    if (round < rounds / 2) {
        nodes.push(node);
        // Replacements of two shapes at one site
        setLeft(nodes[round % nodes.length], -round);
        check("shadowed replace", nodes[round % nodes.length].left, -round);
    } else {
        let threw = false;
        try {
            strictSetLeft(new Node(round), round);
        } catch (error) {
            threw = error instanceof TypeError;
        }
        check("shadowed strict", threw, true);
    }
}

// Setters and read-only properties added to the prototype after the writes were cached, and
// Object.defineProperty on it
function P() {}
const pproto = P.prototype;
let setterCalls = 0;
function setPQ(o, v) { o.p8 = v; o.q = v; }
function strictSetPQ(o, v) { "use strict"; o.p8 = v; o.q = v; }
for (let round = 0; round < rounds; round++) {
    if (round === rounds / 3)
        Object.defineProperty(pproto, "p8", { set(value) { setterCalls++; this.seen = value; }, configurable: true });
    if (round === 2 * rounds / 3)
        Object.defineProperty(pproto, "q", { value: "fixed", writable: false, configurable: true });
    const o = add20(new P(), round);
    const r = new P();
    for (let j = 0; j < 9; j++)
        r["r" + j] = j;
    setPQ(r, round);
    if (round < rounds / 3) {
        verify("before setter", o, round);
        check("before setter r", r.p8, round);
    } else {
        check("setter own", Object.hasOwn(o, "p8"), false);
        check("setter seen", o.seen, round + 8);
        check("setter next", o.p19, round + 19);
        check("setter r", r.seen, round);
    }
    check("read-only q", r.q, round < 2 * rounds / 3 ? round : "fixed");
    if (round >= 2 * rounds / 3) {
        let threw = false;
        try {
            strictSetPQ(new P(), round);
        } catch (error) {
            threw = error instanceof TypeError;
        }
        check("read-only strict", threw, true);
    }
}
// Two writes of p8 per round after the setter, and the strict one of the last third
check("setter calls", setterCalls, 2 * (rounds - rounds / 3) + rounds / 3);

// Objects frozen, sealed or made non-extensible after their writes were cached
function setAll(o, v) { o.a = v; o.b = v; o.c = v; o.d = v; o.e = v; o.f = v; o.g = v; o.h = v; }
function strictSetAll(o, v) { "use strict"; o.a = v; o.b = v; o.c = v; o.d = v; o.e = v; o.f = v; o.g = v; o.h = v; }
for (let round = 0; round < rounds; round++) {
    const base = {};
    base.a = 0; base.b = 0; base.c = 0; base.d = 0; base.e = 0; base.f = 0;
    const kind = round % 4;
    if (kind === 1)
        Object.freeze(base);
    else if (kind === 2)
        Object.seal(base);
    else if (kind === 3)
        Object.preventExtensions(base);
    setAll(base, round);
    check("closed a", base.a, kind === 1 ? 0 : round);
    check("closed g", base.g, kind === 0 ? round : undefined);
    check("closed keys", Object.keys(base).length, kind === 0 ? 8 : 6);
    if (kind) {
        let threw = false;
        try {
            const again = {};
            again.a = 0; again.b = 0; again.c = 0; again.d = 0; again.e = 0; again.f = 0;
            strictSetAll(kind === 1 ? Object.freeze(again) : kind === 2 ? Object.seal(again) : Object.preventExtensions(again), round);
        } catch (error) {
            threw = error instanceof TypeError;
        }
        check("closed strict", threw, true);
    }
}

// Object literals (direct puts) define their names even where a prototype has a setter for one;
// a write by name of the same name runs it
function literal(v) { return { lit0: v, lit1: v, lit2: v, lit3: v, lit4: v, lit5: v, lit6: v, lit7: v, lit8: v }; }
function setLit(o, v) { o.lit7 = v; }
let litSetter = 0;
for (let round = 0; round < rounds; round++) {
    if (round === rounds / 2)
        Object.defineProperty(Object.prototype, "lit7", { set(value) { litSetter++; }, configurable: true });
    const o = literal(round);
    check("literal own", Object.hasOwn(o, "lit7") && o.lit7 === round && o.lit8 === round, true);
    const p = {};
    for (let j = 0; j < 7; j++)
        p["lit" + j] = j;
    setLit(p, round);
    check("literal write", Object.hasOwn(p, "lit7"), round < rounds / 2);
}
delete Object.prototype.lit7;
check("literal setter", litSetter, rounds / 2);

// Proxies, primitives, dictionaries, __proto__ and an array's length
function setY(o, v) { o.y = v; }
function strictSetY(o, v) { "use strict"; o.y = v; }
let trapped = 0;
let expectedTraps = 0;
const handler = { set(target, key, value, receiver) { trapped++; target[key] = value * 2; return true; } };
for (let round = 0; round < rounds; round++) {
    const proxy = new Proxy({}, handler);
    setY(proxy, round);
    check("proxy", proxy.y, 2 * round);
    const behind = Object.create(new Proxy({}, handler));
    setY(behind, round);
    check("proxy prototype", Object.hasOwn(behind, "y"), false);
    setY("string", round);
    let threw = false;
    try {
        strictSetY("string", round);
    } catch (error) {
        threw = error instanceof TypeError;
    }
    check("primitive strict", threw, true);
    const dictionary = {};
    for (let j = 0; j < 40; j++)
        dictionary["d" + j] = j;
    delete dictionary.d3;
    setY(dictionary, round);
    setY(dictionary, round + 1);
    check("dictionary", dictionary.y, round + 1);
    const withProto = {};
    withProto.__proto__ = Node.prototype;
    check("__proto__", Object.getPrototypeOf(withProto), Node.prototype);
    const array = [1, 2, 3, 4];
    array.length = round % 4;
    check("length", array.length + (array[3] === undefined), round % 4 + 1);
    const shapes = [{}, { y: 0 }, { z: 0 }, proxy, Object.create(null)];
    setY(shapes[round % 5], round);
    expectedTraps += round % 5 === 3 ? 3 : 2;
}
check("proxy traps", trapped, expectedTraps);

// A GC between the writes and the reads
for (let round = 0; round < 50; round++) {
    const list = [];
    for (let i = 0; i < 20; i++)
        list.push(add20(i & 1 ? new E() : {}, i));
    if (typeof gc === "function")
        gc();
    for (let i = 0; i < 20; i++)
        verify("after gc", list[i], i);
}
print("OK " + checked + " objects");
