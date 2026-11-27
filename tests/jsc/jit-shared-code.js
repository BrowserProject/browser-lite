// One script in several realms (docs/jit.md, Install): the CodeBlocks of its functions in each
// realm write the same module, which they share, each with its own context (metadata, constants,
// global object, sites). run.sh runs this with and without the JIT, with the GC every few
// allocations, with CodeBlocks thrown away (`jettison`: a recompile, like deleteAllCode when
// memory is short), and checks in the JIT's log that realms reused modules. Each realm must see
// its own constants (template objects, the link-time constants that `new Array(a, b)` and
// `f.apply` compare their callee with), globals (var, let, properties), structures of new arrays,
// constructors for instanceof, caches warmed with other shapes, closures and call sites; one
// realm's CodeBlocks go away in a full GC while the others keep running.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const jettison = typeof arguments !== "undefined" && arguments[0] === "jettison";
const rounds = 3000;
let checked = 0;

const source = `
var realmTag = 0;
var counter = 0;
let lexical = 0;
var Point = class {
    constructor(x, y) { this.x = x; this.y = y; }
};
function id(strings) { return strings; }
function site() { return id\`a\${1}b\`; }
function literal(i) { return [1, 2, 3, i]; }
function buffer() { return [1, 2, 3]; }
function isArray(a) { return a instanceof Array; }
function isPoint(p) { return p instanceof Point; }
function makeArray(a, b) { return new Array(a, b); }
function apply(f, args) { return f.apply(null, args); }
function bump(n) { counter = counter + n; lexical = lexical + 1; return counter; }
function readGlobals() { return counter * 1000 + lexical; }
function property(o) { return o.x + o.y; }
function store(o, v) { o.x = v; return o.x; }
function glob() { return globalThis; }
function callee(a) { return a + realmTag; }
function caller(n) { let s = 0; for (let i = 0; i < n; i++) s = (s + callee(i)) | 0; return s; }
function text(s) { return s === "shared" ? realmTag : -1; }
function truthy(x) { return x ? 1 : 0; }
function typeError() { try { null.x; } catch (e) { return e instanceof TypeError; } return false; }
function makeCounter() { let c = realmTag; return () => ++c; }
`;

// A realm with the script, its tag in realmTag; the shapes its caches see depend on `variant`
function makeRealm(tag) {
    const realm = $262.createRealm();
    realm.evalScript(source);
    realm.evalScript("realmTag = " + tag + ";");
    return { tag, realm, global: realm.global, arrayPrototype: realm.global.Array.prototype, counter: 0, lexical: 0 };
}

// Every function of the script in the realm, against the values it must give there
function drive(r, variant, others) {
    const g = r.global;
    const first = g.site();
    for (let i = 0; i < rounds; i++) {
        check("template object", g.site(), first);
        check("template raw", first.raw[0], "a");

        const array = g.literal(i);
        check("literal prototype", Object.getPrototypeOf(array), r.arrayPrototype);
        check("literal element", array[3], i);
        const copy = g.buffer();
        check("buffer prototype", Object.getPrototypeOf(copy), r.arrayPrototype);
        check("buffer element", copy[2], 3);
        copy[0] = i;
        check("buffer copy on write", g.buffer()[0], 1);

        check("instanceof the global Array", g.isArray(array), g.Array.prototype === r.arrayPrototype);
        check("instanceof main realm's array", g.isArray([]), false);
        check("instanceof own Point", g.isPoint(new g.Point(1, 2)), true);
        for (const other of others)
            check("instanceof other realm's Point", g.isPoint(new other.global.Point(1, 2)), false);

        const made = g.makeArray(i, 4);
        check("new Array prototype", Object.getPrototypeOf(made), g.Array.prototype);
        check("new Array element", made[0], i);
        check("apply", g.apply(Math.max, [i, 5]), Math.max(i, 5));

        r.counter += i & 3;
        r.lexical += 1;
        check("global var", g.bump(i & 3), r.counter);
        check("global let and var", g.readGlobals(), r.counter * 1000 + r.lexical);

        // Each realm warms its caches with other shapes
        const o = variant === 0 ? { x: i, y: 1 } : variant === 1 ? new g.Point(i, 1) : { y: 1, z: 0, x: i };
        check("property", g.property(o), i + 1);
        check("store", g.store(o, i + 2), i + 2);

        check("globalThis", g.glob(), g);
        check("text", g.text("shared"), r.tag);
        check("truthy", g.truthy(variant ? "" : "x"), variant ? 0 : 1);
        check("own TypeError", g.typeError(), true);
        if ((i & 63) === 0) {
            check("call site", g.caller(100), 4950 + 100 * r.tag);
            const next = g.makeCounter();
            next();
            check("closure", next(), r.tag + 2);
        }
        checked++;
    }
}

let a = makeRealm(1);
const b = makeRealm(2);
drive(a, 0, [b]);
drive(b, 1, [a]);
drive(a, 0, [b]);
drive(b, 1, [a]);

// a's CodeBlocks go away with its global object; b goes on with the modules they shared
a = null;
for (let i = 0; i < 3; i++)
    fullGC();
drive(b, 1, []);

// A realm made after the GC: its compiles find b's modules. Its global Array is b's, so its
// `new Array(a, b)` must not take the path of its own Array, whose link-time constant it compares
const c = makeRealm(3);
c.global.Array = b.global.Array;
drive(c, 2, [b]);
drive(b, 1, [c]);

if (jettison) {
    // Compiled CodeBlocks older than this go in the next full GC (--forceCodeBlockToJettisonDueToOldAge);
    // their replacements warm up and compile again
    sleepSeconds(5.5);
    fullGC();
    drive(c, 2, [b]);
    drive(b, 1, [c]);
}
print("OK " + checked + " checks in shared code");
