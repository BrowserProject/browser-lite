// Calls through the call caches of the interpreter (patch 0019): one target, several targets,
// closures, a changing target, a wrong argument count, new, apply/spread, tail recursion, native
// functions, exceptions. Every call site runs often enough to get linked.
let checks = 0;
function check(name, actual, expected) {
    checks++;
    if (actual !== expected)
        throw new Error(name + ": expected " + expected + ", got " + actual);
}

const N = 2000;

// One target
function add(a, b) { return a + b; }
let s = 0;
for (let i = 0; i < N; i++)
    s = add(s, i);
check("monomorph", s, N * (N - 1) / 2);

// Several targets at the same place
const targets = [(x) => x + 1, (x) => x * 2, (x) => x - 3, function (x) { return x; }, Math.abs, String];
let r = 0;
for (let i = 0; i < N; i++) {
    const v = targets[i % targets.length](i);
    r += typeof v === "string" ? v.length : v;
}
let expected = 0;
for (let i = 0; i < N; i++) {
    const k = i % 6;
    expected += [i + 1, i * 2, i - 3, i, Math.abs(i), String(i).length][k];
}
check("polymorph", r, expected);

// Many closures of the same function (closure call), then more than the cache holds
const closures = [];
for (let i = 0; i < 50; i++)
    closures.push(() => i);
let c = 0;
for (let k = 0; k < 40; k++) {
    for (const f of closures)
        c += f();
}
check("closures", c, 40 * 49 * 50 / 2);
const many = [];
for (let i = 0; i < 40; i++)
    many.push(new Function("x", "return x + " + i));
let m = 0;
for (let k = 0; k < 20; k++) {
    for (let i = 0; i < many.length; i++)
        m += many[i](1);
}
check("megamorph", m, 20 * (40 + 39 * 40 / 2));

// The target changes after linking
let current = (x) => x;
function callCurrent(x) { return current(x); }
for (let i = 0; i < N; i++)
    callCurrent(i);
current = (x) => -x;
check("switch", callCurrent(5), -5);
current = 42;
let threw = false;
try {
    callCurrent(1);
} catch (e) {
    threw = e instanceof TypeError;
}
check("no-function", threw, true);
current = (x) => x * 10;
check("function-again", callCurrent(3), 30);

// Wrong argument count
function three(a, b, c) { return (a | 0) + (b | 0) + (c | 0) + arguments.length * 1000; }
let a = 0;
for (let i = 0; i < N; i++)
    a += three(1) + three(1, 2, 3, 4);
check("arity", a, N * (1 + 1000 + 6 + 4000));

// new, classes, inheritance
class Base { constructor(x) { this.x = x; } get() { return this.x; } }
class Derived extends Base { constructor(x) { super(x * 2); } get() { return super.get() + 1; } }
let o = 0;
for (let i = 0; i < N; i++)
    o += new Base(i).get() + new Derived(i).get();
check("construct", o, (N * (N - 1) / 2) * 3 + N);
threw = false;
try {
    const arrow = () => 1;
    new arrow();
} catch (e) {
    threw = e instanceof TypeError;
}
check("no-constructor", threw, true);

// apply, call, spread, bind
function sum(...xs) { let t = 0; for (const x of xs) t += x; return t; }
const bound = sum.bind(null, 100);
let v = 0;
for (let i = 0; i < N; i++)
    v += sum.apply(null, [i, 1]) + sum.call(null, i) + sum(...[1, 2, 3]) + bound(i);
check("varargs", v, 2 * (N * (N - 1) / 2) + N + 6 * N + 100 * N + N * (N - 1) / 2);

// Tail recursion (strict)
const tail = (function () {
    "use strict";
    function loop(n, acc) { if (!n) return acc; return loop(n - 1, acc + 1); }
    return loop;
})();
check("tail-recursion", tail(100000, 0), 100000);

// Deep recursion and exceptions through linked calls
function fib(n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }
check("fib", fib(20), 6765);
function thrower(i) { if (i % 7 === 3) throw new Error("x" + i); return i; }
let caught = 0;
for (let i = 0; i < N; i++) {
    try {
        thrower(i);
    } catch (e) {
        caught++;
    }
}
check("exceptions", caught, Math.floor((N - 4) / 7) + 1);

// Getters/setters, Proxy, native callbacks
const obj = { _v: 0, get v() { return this._v; }, set v(x) { this._v = x; } };
for (let i = 0; i < N; i++)
    obj.v = obj.v + 1;
check("getter", obj.v, N);
const proxied = new Proxy(function (x) { return x; }, { apply: (t, self, args) => args[0] * 3 });
let p = 0;
for (let i = 0; i < N; i++)
    p += proxied(i);
check("proxy", p, 3 * N * (N - 1) / 2);
const arr = Array.from({ length: N }, (_, i) => i);
check("native", arr.map((x) => x * 2).filter((x) => x % 4).reduce((t, x) => t + x, 0), N * N / 2);
check("sort", [5, 3, 9, 1].sort((x, y) => x - y).join(), "1,3,5,9");

// GC between the calls (callees must stay alive)
for (let k = 0; k < 20; k++) {
    const fns = [];
    for (let i = 0; i < 20; i++)
        fns.push(new Function("return " + i));
    if (typeof gc === "function")
        gc();
    let t = 0;
    for (const f of fns)
        t += f();
    check("gc", t, 190);
}

// The frame a call sets up (compiled code: the callee's own call entry, docs/jit.md): its
// variables undefined also where an earlier call left values in the same stack slots (4 and 24
// variables: unrolled and in a loop), its scope from the callee cell of each call (closures of one
// function at one call site)
function fewVars(fill) {
    var a, b, c, d;
    const before = [a, b, c, d].map((x) => typeof x).join();
    if (fill) { a = 1; b = "b"; c = {}; d = [fill]; }
    return before;
}
function manyVars(fill) {
    var v0, v1, v2, v3, v4, v5, v6, v7, v8, v9, v10, v11, v12, v13, v14, v15, v16, v17, v18, v19, v20, v21, v22, v23;
    const before = [v0, v1, v7, v15, v16, v22, v23].map((x) => typeof x).join();
    if (fill) { v0 = v1 = v2 = v3 = v4 = v5 = v6 = v7 = 1; v8 = v9 = v10 = v11 = v12 = v13 = v14 = v15 = "s"; v16 = v17 = v18 = v19 = v20 = v21 = v22 = v23 = {}; }
    return before;
}
function callVars(f, fill) { return f(fill); }
const undefinedList = (n) => Array(n).fill("undefined").join();
for (let i = 0; i < 6000; i++) {
    check("variables undefined", callVars(fewVars, i & 1), undefinedList(4));
    check("many variables undefined", callVars(manyVars, i & 1), undefinedList(7));
}
function makeCounter(base) {
    let n = base;
    return function (d) { n += d; return n; };
}
function callCounter(f, d) { return f(d); }
const counters = [];
for (let i = 0; i < 6; i++)
    counters.push(makeCounter(i * 100000));
for (let r = 0; r < 2000; r++) {
    for (let i = 0; i < counters.length; i++)
        callCounter(counters[i], 1);
    // The same cell again and again at one site, then the others
    for (let k = 0; k < 3; k++)
        callCounter(counters[r % counters.length], 0);
}
for (let i = 0; i < counters.length; i++)
    check("closure scope " + i, callCounter(counters[i], 0), i * 100000 + 2000);

// A call site whose callee goes away in a GC: functions of two codes made again every round, so a
// new cell may take the address of the last one, and closures of one code
const plusOne = () => new Function("x", "return x + 1;");
const timesTwo = () => new Function("x", "return x * 2;");
function callAfterGC(f, x) { return f(x); }
for (let round = 0; round < 40; round++) {
    const one = round & 1;
    let f = one ? plusOne() : timesTwo();
    let t = 0;
    for (let i = 0; i < 400; i++)
        t += callAfterGC(f, i);
    check("callee after GC " + round, t, one ? 400 * 399 / 2 + 400 : 400 * 399);
    f = null;
    if (typeof gc === "function" && round % 4 === 0)
        gc();
    else if (typeof edenGC === "function")
        edenGC();
}

// Too few and too many arguments at one compiled site, the parameters and `arguments`
function fourParameters(a, b, c, d) { return [a, b, c, d, arguments.length].join("/"); }
function callFour(n, x) {
    switch (n) {
    case 0: return fourParameters();
    case 1: return fourParameters(x);
    case 3: return fourParameters(x, x, x);
    case 4: return fourParameters(x, x, x, x);
    default: return fourParameters(x, x, x, x, x, x);
    }
}
for (let i = 0; i < 3000; i++) {
    check("no arguments", callFour(0, i), "////0");
    check("one argument", callFour(1, i), i + "////1");
    check("three arguments", callFour(3, i), [i, i, i].join("/") + "//3");
    check("four arguments", callFour(4, i), [i, i, i, i].join("/") + "/4");
    check("six arguments", callFour(6, i), [i, i, i, i].join("/") + "/6");
}

// new and new.target through one site, a constructor that returns an object
function Point(x) { this.x = x; this.target = new.target === Point; }
function Boxed(x) { return { boxed: x, target: new.target === Boxed }; }
function make(C, x) { return new C(x); }
for (let i = 0; i < 8000; i++) {
    const p = make(Point, i);
    check("construct", p.x === i && p.target && p instanceof Point, true);
    const b = make(Boxed, i);
    check("construct returns an object", b.boxed === i && b.target && !(b instanceof Boxed), true);
}
check("new.target through Reflect", Reflect.construct(Point, [1], Boxed).target, false);

// Recursion beyond the depths where the machine stack is probed (64, 1000) and until JSC's limit
function depth(n) { return n ? depth(n - 1) + 1 : 0; }
for (let i = 0; i < 300; i++) {
    check("recursion 70", depth(70), 70);
    if (i % 30 === 0) {
        check("recursion 1200", depth(1200), 1200);
        check("recursion 5000", depth(5000), 5000);
    }
}
let overflow = null;
try {
    depth(1e7);
} catch (e) {
    overflow = e;
}
check("recursion to the limit", overflow instanceof RangeError, true);
check("recursion after the limit", depth(100), 100);

// Chains of tail calls between two functions through cached sites, deeper than the stack
const [even, odd] = (function () {
    "use strict";
    function even(n, acc) { if (n === 0) return acc; return odd(n - 1, acc + 1); }
    function odd(n, acc) { if (n === 0) return -acc; return even(n - 1, acc + 1); }
    return [even, odd];
})();
function callEven(n) { return even(n, 0); }
for (let i = 0; i < 2000; i++)
    check("tail calls", callEven(i & 63), (i & 63) & 1 ? -(i & 63) : i & 63);
check("deep tail calls", callEven(200000), 200000);

// Exceptions from a callee caught by its caller, with the frames of both in the stack
function failAt(i, at) { if (i === at) throw new Error("at " + i); return i; }
function catchFail(n, at) {
    let s = 0;
    for (let i = 0; i < n; i++) {
        try {
            s += failAt(i, at);
        } catch (e) {
            s -= 1;
            check("thrown stack", e.stack.indexOf("failAt") >= 0 && e.stack.indexOf("failAt") < e.stack.indexOf("catchFail"), true);
        }
    }
    return s;
}
for (let r = 0; r < 40; r++)
    check("caught " + r, catchFail(2000, r * 47), 1999 * 2000 / 2 - r * 47 - 1);

// Error.stack through compiled calls: each frame once, innermost first
function stackInner() { return new Error("s").stack; }
function stackMiddle(x) { return stackInner(x, x); }
function stackOuter() { return stackMiddle(); }
for (let i = 0; i < 8000; i++) {
    const lines = stackOuter().split("\n");
    const at = (name) => lines.findIndex((l) => l.indexOf(name) >= 0);
    check("stack order", at("stackInner") >= 0 && at("stackInner") < at("stackMiddle") && at("stackMiddle") < at("stackOuter"), true);
    check("stack frames", lines.filter((l) => l.indexOf("stackMiddle") >= 0).length, 1);
}

// Getters a compiled read calls (in a frame of the caller), throwing and recursing ones too
const shapes = [];
for (let i = 0; i < 12; i++) {
    const o = { ["k" + i]: i };
    Object.defineProperty(o, "g", { get() { return this["k" + i] * 2; } });
    shapes.push(o);
}
const throwingGetter = { get g() { throw new RangeError("getter"); } };
const deep = { n: 0, get g() { return this.n > 0 ? (this.n--, this.g + 1) : 0; } };
function readG(o) { return o.g; }
for (let r = 0; r < 500; r++) {
    for (let i = 0; i < shapes.length; i++)
        check("getter " + i, readG(shapes[i]), i * 2);
    let error = null;
    try {
        readG(throwingGetter);
    } catch (e) {
        error = e;
    }
    check("throwing getter", error instanceof RangeError, true);
    deep.n = 100;
    check("recursing getter", readG(deep), 100);
}

print("OK calls " + checks + " checks");
