// Objects of `{}` and `new F` and the scopes of closures from compiled code (docs/jit.md, run.sh
// runs it with BL_JIT=0 and 1, also with the GC every few allocations and collecting
// continuously). Compiled code takes the cell from the free list of the allocator and writes its
// header itself; the results must equal the interpreter's: shapes, prototypes, property order and
// values, also when the profile changes (`prototype` replaced, a second closure of the same
// constructor, poly proto structures), new.target is another function, a bound function, a proxy
// or of another realm; captured variables of every kind, each call's and each iteration's own,
// `let` before its declaration; and the GC runs while objects and scopes are made.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
function describe(o) {
    return Object.keys(o).map((k) => k + "=" + String(o[k])).join(",");
}
const rounds = 20000;

// `{}` with properties added later, past the inline capacity (a butterfly), and literals
function empty() { return {}; }
function grow(i) {
    const o = {};
    o.a = i;
    if (i & 1)
        o.b = "odd";
    for (let k = 0; k < (i & 15); k++)
        o["k" + k] = k;
    return o;
}
function literal(i) { return { x: i, y: i + 1, z: [i] }; }
function nested(i) { return { inner: { value: i }, list: [{}, {}] }; }
for (let i = 0; i < rounds; i++) {
    const e = empty();
    check("empty keys", Object.keys(e).length, 0);
    check("empty proto", Object.getPrototypeOf(e), Object.prototype);
    check("empty fresh", e === empty(), false);
    e.p = i;
    check("empty add", e.p, i);
    const g = grow(i);
    let expected = "a=" + i + (i & 1 ? ",b=odd" : "");
    for (let k = 0; k < (i & 15); k++)
        expected += ",k" + k + "=" + k;
    check("grow", describe(g), expected);
    const l = literal(i);
    check("literal", l.x + l.y + l.z[0], 3 * i + 1);
    check("literal json", JSON.stringify(l), '{"x":' + i + ',"y":' + (i + 1) + ',"z":[' + i + "]}");
    const n = nested(i);
    check("nested", n.inner.value, i);
    check("nested distinct", n.list[0] === n.list[1], false);
    check("nested empty", Object.keys(n.list[1]).length, 0);
    check("hasOwn", Object.prototype.hasOwnProperty.call(e, "q"), false);
    check("in", "toString" in e, true);
}

// Constructors: plain, with a setter on the prototype, returning another object, throwing
function Point(x, y) { this.x = x; this.y = y; }
Point.prototype.sum = function () { return this.x + this.y; };
let setterCalls = 0;
function Setter(v) { this.v = v; }
Object.defineProperty(Setter.prototype, "v", { set(value) { setterCalls++; this.stored = value; }, configurable: true });
function Returns(o) { this.ignored = 1; return o; }
function Throws(i) { this.a = i; if (i % 1000 === 999) throw new Error("t" + i); }
let thrown = 0;
for (let i = 0; i < rounds; i++) {
    const p = new Point(i, 2);
    check("point", p.sum(), i + 2);
    check("point proto", Object.getPrototypeOf(p), Point.prototype);
    check("point instanceof", p instanceof Point, true);
    check("point keys", describe(p), "x=" + i + ",y=2");
    const s = new Setter(i);
    check("setter", s.stored, i);
    check("setter own", Object.prototype.hasOwnProperty.call(s, "v"), false);
    const target = { t: i };
    check("returns object", new Returns(target), target);
    check("returns primitive", new Returns(i).ignored, 1);
    try {
        check("throws", new Throws(i).a, i);
    } catch (e) {
        thrown++;
        check("thrown", e.message, "t" + i);
    }
}
check("setter calls", setterCalls, rounds);
check("thrown count", thrown, rounds / 1000);

// `prototype` replaced between calls (the profile is cleared and made again), also by a primitive
// (the realm's Object.prototype) and by an object with a getter for what the constructor writes
function Replaced(i) { this.i = i; }
for (let i = 0; i < rounds; i++) {
    if (i % 500 === 0) {
        if (i % 1500 === 0)
            Replaced.prototype = 7;
        else
            Replaced.prototype = { round: i };
    }
    const r = new Replaced(i);
    check("replaced i", r.i, i);
    if (typeof Replaced.prototype === "object") {
        check("replaced proto", Object.getPrototypeOf(r), Replaced.prototype);
        check("replaced round", r.round, i - (i % 500));
    } else
        check("replaced primitive proto", Object.getPrototypeOf(r), Object.prototype);
}

// Closures of the same constructor (the site sees many callees), each with its own prototype, and
// one site's code making objects of many prototypes (poly proto structures without an allocator)
function makeClass(tag) {
    function C(v) { this.v = v; this.tag = tag; }
    C.prototype.get = function () { return this.tag + ":" + this.v; };
    return C;
}
const classes = [];
for (let k = 0; k < 12; k++)
    classes.push(makeClass("c" + k));
function construct(C, v) { return new C(v); }
for (let i = 0; i < rounds; i++) {
    const C = classes[i % (i < rounds / 2 ? 2 : classes.length)];
    const o = construct(C, i);
    check("closure get", o.get(), C.prototype.get.call({ tag: o.tag, v: i }));
    check("closure proto", Object.getPrototypeOf(o), C.prototype);
    check("closure instanceof", o instanceof C, true);
    check("closure keys", describe(o), "v=" + i + ",tag=" + o.tag);
}

// new.target: Reflect.construct with another constructor, a bound function, a proxy, a function of
// another realm, and new.target read in the constructor
function Base(v) { this.v = v; this.target = new.target; }
function Other() { }
Other.prototype.kind = "other";
const Bound = Other.bind(null);
let trapCalls = 0;
const Proxied = new Proxy(Other, { get(target, key, receiver) { if (key === "prototype") trapCalls++; return Reflect.get(target, key, receiver); } });
const realm = typeof createGlobalObject === "function" ? createGlobalObject() : null;
const Foreign = realm ? realm.Function("") : Other;
for (let i = 0; i < rounds; i++) {
    const plain = new Base(i);
    check("target plain", plain.target, Base);
    check("target plain proto", Object.getPrototypeOf(plain), Base.prototype);
    const other = Reflect.construct(Base, [i], Other);
    check("target other", other.target, Other);
    check("target other proto", Object.getPrototypeOf(other), Other.prototype);
    check("target other kind", other.kind, "other");
    check("target other v", other.v, i);
    if (i % 10 === 0) {
        const bound = Reflect.construct(Base, [i], Bound);
        check("target bound", bound.target, Bound);
        // A bound function has no `prototype`: the realm's Object.prototype
        check("target bound proto", Object.getPrototypeOf(bound), Object.prototype);
        const proxied = Reflect.construct(Base, [i], Proxied);
        check("target proxy", proxied.target, Proxied);
        check("target proxy proto", Object.getPrototypeOf(proxied), Other.prototype);
        const foreign = Reflect.construct(Base, [i], Foreign);
        check("target foreign proto", Object.getPrototypeOf(foreign), Foreign.prototype);
    }
}
check("proxy trap", trapCalls, rounds / 10);
if (realm) {
    // A foreign constructor without an object prototype: the instance gets its realm's
    // Object.prototype
    const NoProto = realm.Function("this.x = 1");
    NoProto.prototype = null;
    for (let i = 0; i < rounds; i++) {
        const o = new NoProto();
        check("foreign no proto", Object.getPrototypeOf(o), realm.Object.prototype);
        check("foreign no proto x", o.x, 1);
    }
}

// Classes: without and with fields, derived (no create_this of their own), with a computed field
class Plain { constructor(v) { this.v = v; } get double() { return this.v * 2; } }
class Fields { a = 1; b = this.a + 1; #c = 3; constructor(v) { this.v = v; } c() { return this.#c; } }
class Derived extends Fields { d = 4; constructor(v) { super(v); this.e = 5; } }
class Deeper extends Derived { }
const key = "computed";
class Computed { [key] = "k"; static s = 1; }
for (let i = 0; i < rounds; i++) {
    check("class plain", new Plain(i).double, 2 * i);
    const f = new Fields(i);
    check("class fields", describe(f), "a=1,b=2,v=" + i);
    check("class private", f.c(), 3);
    const d = new Derived(i);
    check("class derived", describe(d), "a=1,b=2,v=" + i + ",d=4,e=5");
    check("class derived proto", Object.getPrototypeOf(d), Derived.prototype);
    check("class deeper", Object.getPrototypeOf(new Deeper(i)), Deeper.prototype);
    check("class computed", new Computed().computed, "k");
    let threw = false;
    try {
        Plain(i);
    } catch (e) {
        threw = e instanceof TypeError;
    }
    check("class call", threw, true);
}

// Objects kept across collections with a value in every inline slot (and beyond), made while the
// GC runs (run.sh: every few allocations)
function Full(i) {
    this.a = i; this.b = i + 1; this.c = "c" + i; this.d = { i }; this.e = [i]; this.f = i * 0.5;
    this.g = i & 1 ? null : undefined; this.h = -i;
}
function fullLiteral(i) { return { a: i, b: { i }, c: "s" + i, d: [i, i], e: i * 0.25, f: true }; }
const kept = [];
for (let i = 0; i < 100000; i++) {
    const o = new Full(i);
    const l = fullLiteral(i);
    if (i % 100 === 0)
        kept.push(o, l);
}
if (typeof gc === "function")
    gc();
for (let k = 0; k < kept.length; k += 2) {
    const i = (k / 2) * 100;
    const o = kept[k];
    const l = kept[k + 1];
    check("kept", describe(o), "a=" + i + ",b=" + (i + 1) + ",c=c" + i + ",d=[object Object],e=" + i + ",f=" + i * 0.5 + ",g=" + (i & 1 ? "null" : "undefined") + ",h=" + -i);
    check("kept d", o.d.i, i);
    check("kept e", o.e[0], i);
    check("kept literal", l.b.i + l.d[1], 2 * i);
    check("kept literal c", l.c, "s" + i);
}

// Scopes of closures: captured parameters, `var`, `let` and `const`, each call's own, `let` read
// before its declaration (a ReferenceError), a loop's scope per iteration, nested scopes, many
// variables, closures kept across collections
function counter(start) { let n = start; return () => ++n; }
function captured(a, b) { var v = a + b; const c = a * 2; let l = b; const get = () => v + c + l; l = 1; return get(); }
function tdz(early) {
    const read = () => x;
    if (early) {
        try {
            return read();
        } catch (e) {
            return e instanceof ReferenceError ? "tdz" : "other";
        }
    }
    let x = "set";
    return read();
}
function perIteration(n) {
    const fs = [];
    for (let i = 0; i < n; i++)
        fs.push(() => i);
    return fs.map((f) => f()).join("");
}
function nestedScopes(i) {
    let outer = i;
    const middle = () => { let inner = outer + 1; return () => outer * 1000 + inner; };
    return middle()();
}
function many(i) {
    let a0 = i, a1 = i + 1, a2 = i + 2, a3 = i + 3, a4 = i + 4, a5 = i + 5, a6 = i + 6, a7 = i + 7, a8 = i + 8, a9 = i + 9;
    let b0 = "b", b1 = null, b2 = undefined, b3 = 0.5, b4 = { i }, b5 = [i], b6 = true, b7 = -0, b8 = NaN, b9 = 2 ** 40;
    const f = () => [a0, a1, a2, a3, a4, a5, a6, a7, a8, a9].reduce((s, x) => s + x, 0) + ":" + [b0, b1, b2, b3, b4.i, b5[0], b6, Object.is(b7, -0), b8, b9].join(",");
    return f();
}
// A sloppy eval adds its `var` to the function's scope, a property beyond its symbol table
function withEval(i) { let kept = i; eval("var added = " + i + " * 2"); return () => kept + added; }
const counters = [];
for (let i = 0; i < rounds; i++) {
    check("eval scope", withEval(i)(), 3 * i);
    const next = counter(i);
    check("counter", next() + next(), 2 * i + 3);
    check("captured", captured(i, 2), i + 2 + 2 * i + 1);
    check("tdz early", tdz(true), "tdz");
    check("tdz late", tdz(false), "set");
    check("per iteration", perIteration(4), "0123");
    check("nested", nestedScopes(i), i * 1000 + i + 1);
    check("many", many(i), (10 * i + 45) + ":b,,,0.5," + i + "," + i + ",true,true,NaN,1099511627776");
    if (i % 100 === 0)
        counters.push(counter(i));
}
if (typeof gc === "function")
    gc();
for (let k = 0; k < counters.length; k++)
    check("kept counter", counters[k](), k * 100 + 1);

// A global object having a bad time (an indexed setter on Object.prototype): new objects of both
// kinds call it for indexed writes
let indexed = 0;
Object.defineProperty(Object.prototype, "0", { set(v) { indexed += v; }, configurable: true });
for (let i = 0; i < rounds; i++) {
    const o = empty();
    o[0] = 1;
    check("bad time own", Object.prototype.hasOwnProperty.call(o, "0"), false);
    const p = new Point(i, 0);
    p[0] = 1;
}
check("bad time setter", indexed, 2 * rounds);
delete Object.prototype[0];
print("OK " + rounds + " rounds");
