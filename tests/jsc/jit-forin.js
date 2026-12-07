// for-in in compiled code (docs/jit.md, Fast paths; run.sh runs it with and without the JIT, also
// with the GC every few allocations): enumerator_next takes the next name of the enumerator's
// structure or an index's name in WASM, enumerator_get_by_val reads the property at the name's
// offset or the element, everything else goes to their slow paths. Each case runs its loop hot (it
// compiles) and compares every round with the same function's source run once in a fresh copy (the
// interpreter's result): properties deleted and added during the loop, shapes changed mid-loop,
// indexes and names, holes, arrays shrunk and grown, enumerable properties of prototypes (also
// indexed ones), getters, proxies, strings, typed arrays, frozen and dictionary objects, indexes
// beyond the VM's numeric strings, objects of many shapes at one loop.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + actual + " instead of " + expected);
}
let fresh = 0;
// The function's source once in a new function, whose code never warms up (its own text)
function interpreted(f, ...args) {
    return new Function("return (" + f.toString() + ") // " + fresh++)()(...args);
}
function describe(v) {
    if (typeof v === "function")
        return "function";
    if (v && typeof v === "object")
        return "object";
    return typeof v + ":" + String(v);
}
// Keys and values in order, as text
function walk(o) {
    let out = "";
    for (const k in o)
        out += k + "=" + describe(o[k]) + ";";
    return out;
}
const rounds = 600;
let checked = 0;
// Runs `loop` on a new input from `make` for `rounds` rounds against the interpreter's result
function compare(name, loop, make, times = rounds) {
    const expected = interpreted(loop, make());
    for (let round = 0; round < times; round++) {
        check(name + " round " + round, loop(make()), expected);
        checked++;
    }
}

// Plain objects of one shape: the structure's names and their values
const eight = () => ({ a: 1, b: "two", c: 3.5, d: null, e: undefined, f: true, g: [1], h: { x: 1 } });
compare("eight", walk, eight, 3000);
// Many properties, also out of line
compare("many", walk, () => {
    const o = {};
    for (let i = 0; i < 40; i++)
        o["p" + i] = i;
    return o;
});
// Integer keys first, then names in order
compare("indexed and named", walk, () => ({ b: 1, 2: "two", a: 2, 0: "zero", 10: "ten" }));
compare("array with names", walk, () => {
    const a = [1, 2, 3];
    a.x = "x";
    a.y = "y";
    return a;
});
compare("holes", walk, () => [1, , 3, , , 6]);
compare("doubles", walk, () => [1.5, 2.5, , NaN, 4.5]);
compare("contiguous", walk, () => [{}, "s", , null, undefined]);
compare("empty", walk, () => ({}));
compare("empty array", walk, () => []);
// Indexes beyond the VM's numeric strings (1024)
compare("long array", walk, () => {
    const a = [];
    for (let i = 0; i < 1100; i++)
        a.push(i & 7);
    return a;
}, 40);
// Properties deleted, added and changed during the loop
function deleting(o) {
    let out = "";
    for (const k in o) {
        out += k + "=" + describe(o[k]) + ";";
        if (k === "b")
            delete o.d;
        if (k === "c")
            delete o.a;
    }
    return out;
}
compare("deleting", deleting, eight);
function adding(o) {
    let out = "";
    let n = 0;
    for (const k in o) {
        out += k + "=" + describe(o[k]) + ";";
        o["added" + n++] = n;
    }
    return out + Object.keys(o).length;
}
compare("adding", adding, eight);
function changing(o) {
    let out = "";
    for (const k in o) {
        out += k + "=" + describe(o[k]) + ";";
        if (k === "c") {
            // Another structure mid-loop: the next names through the slow path
            delete o.f;
            o.z = 26;
        }
        o[k] = k;
    }
    return out + walk(o);
}
compare("changing", changing, eight);
function shrinking(a) {
    let out = "";
    for (const k in a) {
        out += k + "=" + describe(a[k]) + ";";
        if (k === "2")
            a.length = 4;
        if (k === "0")
            a[1] = undefined;
    }
    return out;
}
compare("shrinking", shrinking, () => [0, 1, 2, 3, 4, 5, 6]);
function growing(a) {
    let out = "";
    for (const k in a) {
        out += k + "=" + describe(a[k]) + ";";
        a.push(k);
    }
    return out + a.length;
}
compare("growing", growing, () => [0, 1, 2]);
function holing(a) {
    let out = "";
    for (const k in a) {
        out += k + "=" + describe(a[k]) + ";";
        delete a[+k + 1];
    }
    return out;
}
compare("holing", holing, () => [0, 1, 2, 3, 4, 5]);
// Prototypes with enumerable properties, shadowed ones, a prototype changed during the loop
const proto = { p: 1, shared: "proto" };
compare("prototype", walk, () => {
    const o = Object.create(proto);
    o.own = 1;
    o.shared = "own";
    return o;
});
function reprototyping(o) {
    let out = "";
    for (const k in o) {
        out += k + "=" + describe(o[k]) + ";";
        Object.setPrototypeOf(o, { late: 1 });
    }
    return out;
}
compare("reprototyping", reprototyping, () => {
    const o = Object.create(proto);
    o.own = 1;
    return o;
});
compare("non-enumerable", walk, () => {
    const o = { a: 1, b: 2 };
    Object.defineProperty(o, "hidden", { value: 3, enumerable: false });
    Object.defineProperty(o, "c", { value: 4, enumerable: true });
    return o;
});
// Getters: read through their call, also one that deletes a later property
compare("getters", walk, () => {
    const o = { a: 1 };
    Object.defineProperty(o, "g", { get() { delete this.z; return "got"; }, enumerable: true });
    o.z = 26;
    return o;
});
compare("getter in prototype", walk, () => {
    const p = {};
    Object.defineProperty(p, "g", { get() { return this.a; }, enumerable: true });
    const o = Object.create(p);
    o.a = 5;
    return o;
});
// Proxies, strings, typed arrays, arguments, wrappers, functions
compare("proxy", walk, () => new Proxy({ a: 1, b: 2, 3: 3 }, {
    get(target, key) { return typeof key === "string" ? "trap " + key : undefined; },
}));
compare("proxy ownKeys", walk, () => new Proxy({ a: 1, b: 2 }, {
    ownKeys() { return ["b", "a", "c"]; },
    getOwnPropertyDescriptor(target, key) { return key === "c" ? undefined : { value: key, enumerable: true, configurable: true }; },
}));
compare("proxy prototype", walk, () => Object.create(new Proxy({ x: 1 }, {})));
compare("string", walk, () => "str" + "ing");
compare("string object", walk, () => {
    const s = new String("ab");
    s.x = 1;
    return s;
});
compare("typed array", walk, () => {
    const t = new Uint8Array(5);
    t[1] = 7;
    return t;
});
compare("arguments", walk, () => (function () { return arguments; })(1, "two", 3));
compare("function", walk, () => {
    function f() {}
    f.a = 1;
    return f;
});
compare("number", walk, () => 42);
compare("null", walk, () => null);
compare("undefined", walk, () => undefined);
// Frozen, sealed, dictionary objects and arrays of array storage
compare("frozen", walk, () => Object.freeze({ a: 1, b: 2 }));
compare("frozen array", walk, () => Object.freeze([1, , 3]));
compare("dictionary", walk, () => {
    const o = {};
    for (let i = 0; i < 80; i++)
        o["k" + i] = i;
    for (let i = 0; i < 80; i += 3)
        delete o["k" + i];
    return o;
});
compare("sparse", walk, () => {
    const a = [1, 2];
    a[100000] = 3;
    return a;
});
// Many shapes at one loop, and the same shapes again after the loop compiled
const shapes = [];
for (let i = 0; i < 12; i++) {
    const o = {};
    for (let j = 0; j <= i; j++)
        o["s" + ((i + j) % 12)] = j;
    shapes.push(o);
}
for (let i = 0; i < shapes.length; i++)
    compare("shape " + i, walk, () => shapes[i], 200);
// Values written through o[k] in the loop
function writing(o) {
    for (const k in o)
        o[k] = typeof o[k] === "number" ? o[k] * 2 : k;
    return walk(o);
}
compare("writing", writing, eight);
// The GC while the loop runs: names of indexes come from the numeric strings, which a GC empties
if (typeof gc === "function") {
    function collecting(a) {
        let out = "";
        for (const k in a) {
            if (k === "40")
                gc();
            out += k + "=" + describe(a[k]) + ";";
        }
        return out;
    }
    compare("collecting", collecting, () => {
        const a = [];
        for (let i = 0; i < 64; i++)
            a.push(i);
        return a;
    }, 60);
}
// An indexed property of Object.prototype added after the loops compiled: arrays read it through
// their holes (in another realm, so the rest of this file keeps its sane chain)
if (typeof createGlobalObject === "function") {
    const other = createGlobalObject();
    const otherWalk = other.eval("(" + walk.toString() + ")");
    other.describe = describe;
    const array = () => other.eval("[1, , 3]");
    for (let round = 0; round < 2000; round++)
        check("other realm round " + round, otherWalk(array()), "0=number:1;2=number:3;");
    other.eval("Object.prototype[1] = 'inherited'; Object.prototype.named = 'n'");
    for (let round = 0; round < 200; round++)
        check("other realm after round " + round, otherWalk(array()), "0=number:1;2=number:3;1=string:inherited;named=string:n;");
    checked += 2200;
}
print("OK " + checked + " for-in");
