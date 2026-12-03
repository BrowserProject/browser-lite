// The helper functions of compiled code are one runtime module per thread, which every compiled
// module imports the helpers it calls from (docs/jit.md, Install). Helpers that read their
// caller's CodeBlock take its context as a parameter: the slow path's instruction (the line of an
// exception, the handler that catches it), the global object of ToBoolean's and instanceof's paths,
// the array structures and the bad time of array literals, the global object of a write to a global
// variable. Here several functions in several realms, each its own module or instance, call the same
// helpers, interleaved, through GCs (run.sh also with the GC every few allocations), after one
// realm's code went away and after all compiled code went away (`jettison`: the next compiles
// import the same runtime). run.sh runs this with and without the JIT.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const jettison = typeof arguments !== "undefined" && arguments[0] === "jettison";
const rounds = 2000;
let checked = 0;

// Line numbers matter: lineOf names the line of each throwing instruction
const source = `var realmTag = 0;
var total = 0;
function sumA(o, i) { return o.a + i; }
function sumB(o, i) { let s = i; s = s * 2; return s + o.b; }
function addA(x, y) {
    return x + y;
}
function addB(x, y) {
    let z = y | 0;
    return x + z;
}
function lessA(x, y) {
    return x < y ? 1 : 0;
}
function lessB(x, y) {
    if (x < y) return 1;
    return 0;
}
function hasA(k, o) {
    return k in o;
}
function hasB(k, o) {
    let r = 0;
    try {
        r = k in o ? 1 : 2;
    } catch (e) {
        r = e.line * 10;
    }
    return r;
}
function truthA(x) { return x ? 1 : 0; }
function truthB(x) { if (!x) return 0; return 1; }
function pairA(i) { return [i, 2]; }
function pairB(i) { return [3, i, 5]; }
function isA(x, C) { return x instanceof C; }
function isB(x, C) { let r = x instanceof C; return r ? 1 : 0; }
function writeA(n) { total = total + n; return total; }
function writeB(n) { total = total - n; total = total + 2 * n; return total; }
`;
const lineOf = { addA: 6, addB: 10, lessA: 13, lessB: 16, hasA: 20, hasB: 25 };

function makeRealm(tag) {
    const realm = $262.createRealm();
    realm.evalScript(source);
    realm.evalScript("realmTag = " + tag + ";");
    return { tag, global: realm.global, arrayPrototype: realm.global.Array.prototype, total: 0 };
}

// The line of the exception that f(...args) throws, or 0
function lineOfThrow(f, ...args) {
    try {
        f(...args);
    } catch (e) {
        return e.line;
    }
    return 0;
}

function drive(r, others) {
    const g = r.global;
    const symbol = Symbol("s");
    const objects = [{ a: 1, b: 2 }, { b: 2, a: 1 }, new g.Object(), { c: 0, a: 1, b: 2 }];
    objects[2].a = 1;
    objects[2].b = 2;
    for (let i = 0; i < rounds; i++) {
        const o = objects[i & 3];
        check("sumA", g.sumA(o, i), i + 1);
        check("sumB", g.sumB(o, i), 2 * i + 2);
        check("addA", g.addA(i, 0.5), i + 0.5);
        check("addB", g.addB(0.25, i), i + 0.25);
        check("lessA", g.lessA(i + 0.5, i), 0);
        check("lessB", g.lessB(i, i + 0.5), 1);
        check("hasA", g.hasA("a", o), true);
        check("hasB", g.hasB("z", o), 2);
        check("truthA", g.truthA(i & 1 ? 1n : 0n), i & 1);
        check("truthB", g.truthB(i & 2 ? 2n : 0n), i & 2 ? 1 : 0);
        const p = g.pairA(i), q = g.pairB(i);
        check("pairA prototype", Object.getPrototypeOf(p), r.arrayPrototype);
        check("pairB prototype", Object.getPrototypeOf(q), r.arrayPrototype);
        check("pairA", p[0] + p[1], i + 2);
        check("pairB", q[1] + q[2], i + 5);
        check("isA own", g.isA(p, g.Array), true);
        check("isB own", g.isB(new g.Object(), g.Object), 1);
        for (const other of others) {
            check("isA other", g.isA(p, other.global.Array), false);
            check("isB other", g.isB(new other.global.Object(), g.Object), 0);
        }
        r.total += i & 7;
        check("writeA", g.writeA(i & 7), r.total);
        r.total += 3;
        check("writeB", g.writeB(3), r.total);
        // Exceptions of the slow paths of the shared helpers: each function's own instruction
        if ((i & 31) === 0) {
            check("addA throws", lineOfThrow(g.addA, symbol, 1), lineOf.addA);
            check("addB throws", lineOfThrow(g.addB, symbol, 1), lineOf.addB);
            check("lessA throws", lineOfThrow(g.lessA, symbol, 1), lineOf.lessA);
            check("lessB throws", lineOfThrow(g.lessB, 1, symbol), lineOf.lessB);
            check("hasA throws", lineOfThrow(g.hasA, "a", 5), lineOf.hasA);
            check("hasB catches", g.hasB("a", 5), lineOf.hasB * 10);
        }
        checked++;
    }
}

let a = makeRealm(1);
const b = makeRealm(2);
drive(a, [b]);
drive(b, [a]);
drive(a, [b]);

// a's CodeBlocks go away; b goes on with the same helpers
a = null;
for (let i = 0; i < 3; i++)
    fullGC();
drive(b, []);

const c = makeRealm(3);
drive(c, [b]);
drive(b, [c]);

if (jettison) {
    // Every compiled CodeBlock goes in the next full GC (--forceCodeBlockToJettisonDueToOldAge), so
    // the thread has no compiled code left; the next compiles import the same runtime
    sleepSeconds(5.5);
    fullGC();
    drive(c, [b]);
    drive(b, [c]);
}
print("OK " + checked + " checks of the runtime's helpers");
