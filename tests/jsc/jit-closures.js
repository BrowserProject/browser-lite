// Closures made by compiled code (docs/jit.md, run.sh runs it with BL_JIT=0 and 1, also with the GC
// every few allocations and collecting continuously). Compiled code takes the function's cell from
// the free list of JSFunction's allocator and writes it itself (the compile invalidates the
// executable's singleton watchpoint); the results must equal the interpreter's: captured `let` and
// `var`, arrows' `this` and `arguments`, strict and sloppy functions, `name`, `length` and
// `prototype` (made at its first read), methods, getters and setters, the first closures of an
// executable in compiled code, class constructors and computed names (which keep the slow path),
// closures made in try and catch, and many closures while the GC runs.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 20000;

// Captured variables: each iteration's own `let`, one `var` for all, the call's parameters
function lets(n) {
    const list = [];
    for (let i = 0; i < n; i++)
        list.push(() => i);
    return list;
}
function vars(n) {
    const list = [];
    for (var i = 0; i < n; i++)
        list.push(function () { return i; });
    return list;
}
function counter(start) {
    let count = start;
    return { inc: () => ++count, get: function () { return count; } };
}
for (let r = 0; r < rounds; r++) {
    const l = lets(4);
    check("let 0", l[0](), 0);
    check("let 3", l[3](), 3);
    check("let distinct", l[0] === l[1], false);
    const v = vars(3);
    check("var", v[0]() + v[2](), 6);
    const c = counter(r);
    c.inc();
    c.inc();
    check("counter", c.get(), r + 2);
    check("counter fresh", counter(r).get(), r);
}

// Arrows: `this`, `arguments` and new.target of the enclosing function, no prototype, no construct
const holder = {
    value: 7,
    make() { return (x) => this.value + x + arguments.length; },
};
function argumentsOf() { return () => arguments[0] + arguments.length; }
function newTarget() { return () => new.target; }
for (let r = 0; r < rounds; r++) {
    const a = holder.make(1, 2);
    check("arrow this", a(r), 7 + r + 2);
    check("arrow arguments", argumentsOf(r, 0, 0)(), r + 3);
    check("arrow prototype", Object.prototype.hasOwnProperty.call(a, "prototype"), false);
    check("arrow new.target", newTarget()(), undefined);
    if (r % 1000 === 0) {
        let threw = false;
        try { new a(1); } catch (e) { threw = e instanceof TypeError; }
        check("arrow construct", threw, true);
    }
}

// Strict and sloppy functions: `this` of a plain call, `caller` of a strict one
function sloppyMaker() { return function () { return this; }; }
function strictMaker() { "use strict"; return function () { return this; }; }
for (let r = 0; r < rounds; r++) {
    check("sloppy this", sloppyMaker()(), globalThis);
    check("strict this", strictMaker()(), undefined);
    check("strict call this", strictMaker().call(r), r);
    if (r % 1000 === 0) {
        let threw = false;
        try { strictMaker().caller; } catch (e) { threw = e instanceof TypeError; }
        check("strict caller", threw, true);
    }
}

// name, length, prototype at its first read, toString, constructing
function named() { return function inner(a, b, c) { return a; }; }
function inferred() { const fromVariable = function (a, b = 2, ...rest) { return b; }; return fromVariable; }
function anonymous() { return [function () {}][0]; }
for (let r = 0; r < rounds; r++) {
    const f = named();
    check("name", f.name, "inner");
    check("length", f.length, 3);
    const g = inferred();
    check("inferred name", g.name, "fromVariable");
    check("default length", g.length, 1);
    check("anonymous name", anonymous().name, "");
    if (r & 1) {
        const p = f.prototype;
        check("prototype constructor", p.constructor, f);
        check("prototype same", f.prototype, p);
        check("prototype distinct", named().prototype === p, false);
        const o = new f(1);
        check("construct proto", Object.getPrototypeOf(o), p);
        check("instanceof", o instanceof f, true);
    } else {
        f.prototype = { replaced: r };
        check("prototype written", new f().replaced, r);
    }
    check("toString", g.toString().startsWith("function (a, b = 2"), true);
    check("own keys", Object.getOwnPropertyNames(named()).sort().join(), "length,name,prototype");
    f.extra = r;
    check("expando", f.extra, r);
    delete f.name;
    check("deleted name", f.name, "");
}

// Methods, getters and setters of literals, made at every evaluation
function literal(v) {
    return {
        v,
        m() { return this.v; },
        get g() { return this.v * 2; },
        set s(x) { this.v = x; },
        f: function () { return this.v + 1; },
    };
}
for (let r = 0; r < rounds; r++) {
    const o = literal(r);
    check("method", o.m(), r);
    check("method prototype", o.m.prototype, undefined);
    check("method name", o.m.name, "m");
    check("getter", o.g, 2 * r);
    o.s = r + 1;
    check("setter", o.v, r + 1);
    check("property function name", o.f.name, "f");
    check("property function prototype", typeof o.f.prototype, "object");
    check("literal distinct", literal(r).m === o.m, false);
    if (r % 1000 === 0) {
        let threw = false;
        try { new o.m(); } catch (e) { threw = e instanceof TypeError; }
        check("method construct", threw, true);
    }
}

// Function declarations, made at every call of the function around them
function declares(i) {
    function inner() { return i + helper(); }
    function helper() { return 1; }
    return inner;
}
function blockDeclaration(i) {
    if (i & 1) {
        function inBlock() { return "odd"; }
        return inBlock;
    }
    return null;
}
for (let r = 0; r < rounds; r++) {
    const d = declares(r);
    check("declaration", d(), r + 1);
    check("declaration name", d.name, "inner");
    check("declaration distinct", declares(r) === d, false);
    const b = blockDeclaration(r);
    check("block declaration", b ? b() : null, r & 1 ? "odd" : null);
}

// The first closures of an executable in compiled code: the function compiled long before its
// closure expression first runs, also from a loop
function late(i) {
    if (i >= rounds - 5)
        return (x) => i + x;
    return null;
}
const lateClosures = [];
for (let r = 0; r < rounds; r++) {
    const f = late(r);
    if (f)
        lateClosures.push(f);
}
check("late count", lateClosures.length, 5);
for (let k = 0; k < 5; k++)
    check("late " + k, lateClosures[k](1), rounds - 5 + k + 1);
check("late distinct", lateClosures[0] === lateClosures[1] || lateClosures[1] === lateClosures[2], false);
function lateInLoop(n) {
    const made = [];
    for (let i = 0; i < n; i++) {
        if (i >= n - 3)
            made.push(function () { return i * 2; });
    }
    return made;
}
const fromLoop = lateInLoop(200000);
check("late loop", fromLoop.map((f) => f()).join(), [199997, 199998, 199999].map((x) => x * 2).join());

// Class constructors and computed names keep the slow path; their closures work all the same
function classes(i) {
    const C = class { constructor(x) { this.x = x + i; } get y() { return this.x; } };
    return C;
}
function computed(key) {
    return { [key]: function () { return key; }, [key + "M"]() { return 1; } };
}
for (let r = 0; r < rounds; r++) {
    const C = classes(r);
    check("class", new C(1).y, r + 1);
    check("class name", C.name, "C");
    if (r % 1000 === 0) {
        let threw = false;
        try { C(); } catch (e) { threw = e instanceof TypeError; }
        check("class call", threw, true);
    }
    const key = "k" + (r & 7);
    const o = computed(key);
    check("computed name", o[key].name, key);
    check("computed method name", o[key + "M"].name, key + "M");
    check("computed value", o[key](), key);
}

// Closures made in try and catch, over the caught value, and throwing ones
function inTry(i) {
    try {
        const f = () => { if (i % 100 === 0) throw new Error("e" + i); return i; };
        return f();
    } catch (e) {
        const g = () => e.message;
        return g();
    }
}
for (let r = 0; r < rounds; r++)
    check("try", inTry(r), r % 100 === 0 ? "e" + r : r);

// Many closures alive at once while the GC runs (run.sh: every few allocations, continuously)
function many(n, base) {
    const list = new Array(n);
    for (let i = 0; i < n; i++)
        list[i] = (x) => x + i + base;
    return list;
}
let total = 0;
for (let r = 0; r < 200; r++) {
    const list = many(500, r);
    for (let i = 0; i < list.length; i += 50)
        total += list[i](1);
}
check("many", total, (function () {
    let t = 0;
    for (let r = 0; r < 200; r++) {
        for (let i = 0; i < 500; i += 50)
            t += 1 + i + r;
    }
    return t;
})());
print("OK jit-closures " + total);
