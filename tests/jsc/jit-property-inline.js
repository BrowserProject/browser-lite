// Reads and writes by name whose site's cache had one shape when the function compiled: compiled
// code checks that shape inline against the interpreter's cache read at run time (docs/jit.md).
// Every case warms a function of its own with one shape until it compiles, then changes the
// objects, their prototypes or the cache (a GC) and checks the language's results, with the JIT
// on and off.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
function throwsTypeError(name, f) {
    try {
        f();
    } catch (e) {
        if (e instanceof TypeError)
            return;
        throw new Error(name + ": threw " + e);
    }
    throw new Error(name + ": did not throw");
}
// A function of its own for every case, so each site has its own cache (and code of its own: the
// same source would share its bytecode and warm-up)
let functions = 0;
function fresh(params, body) { return new Function(params, "// " + functions++ + "\n" + body); }
const warm = 20000;
function warmUp(f, ...args) {
    let result;
    for (let i = 0; i < warm; i++)
        result = f(...args);
    return result;
}

// An own property; then other structures: a property added, deleted, the object a dictionary
{
    const read = fresh("o", "return o.p;");
    const o = { p: 1, q: 2 };
    check("own", warmUp(read, o), 1);
    o.r = 3;
    check("property added", read(o), 1);
    delete o.q;
    check("other property deleted", read(o), 1);
    delete o.p;
    check("property deleted", read(o), undefined);
    o.p = 4;
    check("added again", read(o), 4);
    const dict = { p: 5 };
    for (let i = 0; i < 200; i++)
        dict["d" + i] = i;
    delete dict.d7;
    check("dictionary", read(dict), 5);
    dict.p = 6;
    check("dictionary changed", read(dict), 6);
    check("same shape, other object", read({ p: 7, q: 8 }), 7);
    check("other offset", read({ a: 0, b: 0, p: 9 }), 9);
}

// Two shapes when the function compiled (patch 0179): both checked inline, each with its offset
{
    const read = fresh("o", "return o.p;");
    const a = { p: 1 };
    const b = { q: 0, r: 0, p: 2 };
    let sum = 0;
    for (let i = 0; i < warm; i++)
        sum += read(i & 1 ? a : b);
    check("two shapes", sum, warm / 2 * 3);
    b.p = 20;
    check("second changed in place", read(b), 20);
    check("first", read(a), 1);
    check("third shape", read({ s: 0, p: 3 }), 3);
    check("first after a third", read(a), 1);
    check("second after a third", read(b), 20);
    delete b.p;
    check("second deleted", read(b), undefined);
    gc();
    check("first after GC", read(a), 1);
    check("same shape as the second", read({ q: 0, r: 0, p: 4 }), 4);
}

// The cache reset by a GC between runs, the shape made again by new objects
{
    const read = fresh("o", "return o.p;");
    const make = (v) => ({ p: v, s: "x" });
    check("before GC", warmUp(read, make(1)), 1);
    for (let round = 0; round < 3; round++) {
        gc();
        check("after GC " + round, read(make(round)), round);
        let garbage = [];
        for (let i = 0; i < 1000; i++)
            garbage.push({ ["k" + (i % 37)]: i });
        garbage = null;
        gc();
        check("other shapes after GC " + round, read({ q: 1, p: round + 10 }), round + 10);
        check("first shape again " + round, read(make(round + 20)), round + 20);
    }
}

// A prototype's property (the cache's ProtoLoad): shadowed, deleted, replaced by a getter, the
// prototype changed, all after the compile (their watchpoints reset the cache)
{
    function P() { this.own = 1; }
    P.prototype.m = 10;
    const read = fresh("o", "return o.m;");
    const o = new P();
    check("prototype", warmUp(read, o), 10);
    P.prototype.m = 11;
    check("prototype changed", read(o), 11);
    const shadow = new P();
    shadow.m = 12;
    check("shadowed", read(shadow), 12);
    check("not shadowed", read(o), 11);
    o.m = 13;
    check("shadowed after", read(o), 13);
    delete o.m;
    check("shadow deleted", read(o), 11);
    delete P.prototype.m;
    check("prototype's deleted", read(o), undefined);
    Object.defineProperty(P.prototype, "m", { get() { return this.own + 100; }, configurable: true });
    check("getter on the prototype", read(o), 101);
    check("getter, other this", read(new P()), 101);
    Object.defineProperty(P.prototype, "m", { value: 14, configurable: true, writable: true });
    check("data again", read(o), 14);
    Object.setPrototypeOf(o, { m: 15 });
    check("other prototype", read(o), 15);
    Object.prototype.m = 16;
    check("Object.prototype", read({}), 16);
    delete Object.prototype.m;
    check("Object.prototype deleted", read({}), undefined);
}

// A prototype's property read compiled, then a getter that throws
{
    class C { get g() { throw new TypeError("getter"); } }
    class D { }
    D.prototype.g = 1;
    const read = fresh("o", "try { return o.g; } catch (e) { return e instanceof TypeError ? 'thrown' : 'other'; }");
    const d = new D();
    check("prototype data", warmUp(read, d), 1);
    check("throwing getter", read(new C()), "thrown");
    Object.defineProperty(D.prototype, "g", { get() { throw new TypeError("late"); } });
    check("throwing getter installed later", read(d), "thrown");
}

// Proxies and primitives at a site compiled for an object
{
    const read = fresh("o", "return o.p;");
    check("object", warmUp(read, { p: 1 }), 1);
    const proxy = new Proxy({ p: 2 }, { get(target, key) { return key === "p" ? 42 : undefined; } });
    check("proxy", read(proxy), 42);
    check("proxy of the same shape", read(new Proxy({ p: 1 }, {})), 1);
    String.prototype.p = "string";
    Number.prototype.p = "number";
    check("string", read("abc"), "string");
    check("number", read(5), "number");
    check("double", read(5.5), "number");
    delete String.prototype.p;
    delete Number.prototype.p;
    check("string without", read("abc"), undefined);
    throwsTypeError("undefined", () => read(undefined));
    throwsTypeError("null", () => read(null));
    const method = fresh("x", "return x.toFixed;");
    check("number method", warmUp(method, 1.5), Number.prototype.toFixed);
    check("number method of an int", method(3), Number.prototype.toFixed);
}

// Array lengths, then the length of everything else
{
    const length = fresh("a", "return a.length;");
    check("array", warmUp(length, [1, 2, 3]), 3);
    check("empty array", length([]), 0);
    check("double array", length([1.5, 2.5]), 2);
    check("array storage", length((() => { const a = [1, 2]; a[100000] = 3; return a; })()), 100001);
    const huge = [];
    huge.length = 2 ** 31 + 5;
    check("length above INT32_MAX", length(huge), 2 ** 31 + 5);
    check("string", length("abcd"), 4);
    check("rope", length("ab" + String(Math.random()).slice(0, 4)), 6);
    check("typed array", length(new Uint8Array(7)), 7);
    check("object", length({ length: "own" }), "own");
    check("function", length(function (a, b) { }), 2);
    check("arguments", length((function () { return arguments; })(1, 2, 3)), 3);
    check("proxy of an array", length(new Proxy([1, 2], {})), 2);
    class MyArray extends Array { }
    check("subclass", length(MyArray.from([1, 2, 3, 4, 5])), 5);
    throwsTypeError("length of undefined", () => length(undefined));
    const constant = fresh("", "return 'hello'.length + [1, 2].length;");
    check("constant string", warmUp(constant), 7);
}

// Out-of-line properties beyond the inline capacity
{
    const wide = {};
    for (let i = 0; i < 40; i++)
        wide["p" + i] = i;
    const read = fresh("o", "return o.p37;");
    const write = fresh("o, v", "o.p37 = v;");
    check("out of line", warmUp(read, wide), 37);
    warmUp(write, wide, 99);
    check("written out of line", wide.p37, 99);
    check("read after write", read(wide), 99);
    const other = { p37: "inline" };
    check("inline at an out-of-line site", read(other), "inline");
    write(other, "w");
    check("inline write at an out-of-line site", other.p37, "w");
    wide.extra1 = 1;
    wide.extra2 = 2;
    check("butterfly grown", read(wide), 99);
    write(wide, 100);
    check("written after growth", wide.p37, 100);
}

// Writes: a replace compiled, then frozen, non-writable, setters, transitions, prototypes
{
    const write = fresh("o, v", "'use strict'; o.p = v;");
    const sloppy = fresh("o, v", "o.p = v;");
    const o = { p: 0, q: 1 };
    warmUp(write, o, 5);
    warmUp(sloppy, o, 6);
    check("replaced", o.p, 6);
    const frozen = Object.freeze({ p: 1, q: 1 });
    throwsTypeError("frozen, strict", () => write(frozen, 2));
    sloppy(frozen, 3);
    check("frozen, sloppy", frozen.p, 1);
    const readOnly = { p: 1, q: 1 };
    Object.defineProperty(readOnly, "p", { writable: false });
    throwsTypeError("non-writable, strict", () => write(readOnly, 2));
    sloppy(readOnly, 3);
    check("non-writable, sloppy", readOnly.p, 1);
    Object.defineProperty(o, "p", { writable: false });
    throwsTypeError("made non-writable after compile", () => write(o, 7));
    check("value kept", o.p, 6);
    let set = 0;
    const withSetter = { set p(v) { set = v; }, q: 1 };
    write(withSetter, 8);
    check("setter", set, 8);
    const fresh1 = { q: 1 };
    write(fresh1, 9);
    check("transition", fresh1.p, 9);
    function Q() { }
    Object.defineProperty(Q.prototype, "p", { set(v) { set = v * 2; } });
    write(new Q(), 10);
    check("setter on the prototype", set, 20);
    throwsTypeError("write to undefined", () => write(undefined, 1));
    sloppy(5, 1);
    throwsTypeError("primitive, strict", () => write(5, 1));
    const proxyWrites = [];
    write(new Proxy({ p: 0, q: 1 }, { set(t, k, v) { proxyWrites.push(k + "=" + v); return true; } }), 11);
    check("proxy write", proxyWrites.join(), "p=11");
    const target = { p: 0, q: 1 };
    warmUp(write, target, 1);
    gc();
    write(target, 12);
    check("write after GC", target.p, 12);
    // The value is a cell: the write barrier keeps it alive through collections
    const holder = { p: null, q: 1 };
    for (let i = 0; i < 2000; i++) {
        write(holder, { v: i, s: "s" + i });
        if (i % 500 === 0)
            gc();
    }
    gc();
    check("cell written", holder.p.v + holder.p.s, "1999s1999");
}

// A site that sees many shapes after its compile (the module's caches) and Unset
{
    const read = fresh("o", "return o.p;");
    check("first", warmUp(read, { p: 1 }), 1);
    for (let i = 0; i < 50; i++) {
        const o = { ["k" + i]: i, p: i };
        check("shape " + i, read(o), i);
    }
    const missing = fresh("o", "return o.nothing;");
    check("unset", warmUp(missing, { p: 1 }), undefined);
    check("unset, other shape", missing({ nothing: 3 }), 3);
}

print("OK jit-property-inline");
