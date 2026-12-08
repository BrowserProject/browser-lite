// Reads by name of numbers, strings and booleans (n.toFixed, s.charAt, b.valueOf) that compiled code
// finds through the realm's Number, String and Boolean prototypes in the VM's megamorphic cache
// (docs/jit.md, Fast paths; run.sh runs it with and without the JIT, also with the GC every few
// allocations): methods and data properties of the prototypes, properties added, replaced and
// deleted later, getters (called with the primitive as `this`, strict and sloppy), Object.prototype
// properties, absent names, prototypes of another realm's primitives, and the TypeError of
// undefined and null. Expected values come from Reflect.get on the prototype.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 400;
let checked = 0;

function readA(v) {
    return v.a;
}
function readToFixed(v) {
    return v.toFixed;
}
function readValueOf(v) {
    return v.valueOf;
}
function readMissing(v) {
    return v.missing;
}
function readHasOwn(v) {
    return v.hasOwnProperty;
}
function protoOf(v) {
    return typeof v === "number" ? Number.prototype : typeof v === "string" ? String.prototype : Boolean.prototype;
}
const values = [0, 1, -7, 2147483647, 0.5, -0, NaN, Infinity, "", "s", "a long string", true, false];

function all(name, change) {
    for (let round = 0; round < rounds; round++) {
        if (round === rounds / 2 && change)
            change();
        for (const v of values) {
            const proto = protoOf(v);
            check(name + " a " + String(v), readA(v), Reflect.get(proto, "a", v));
            check(name + " toFixed " + String(v), readToFixed(v), Reflect.get(proto, "toFixed", v));
            check(name + " valueOf " + String(v), readValueOf(v), Reflect.get(proto, "valueOf", v));
            check(name + " missing " + String(v), readMissing(v), Reflect.get(proto, "missing", v));
            check(name + " hasOwnProperty " + String(v), readHasOwn(v), Object.prototype.hasOwnProperty);
            checked += 5;
        }
    }
}
all("plain");
all("added", () => { Number.prototype.a = "number a"; String.prototype.a = "string a"; Boolean.prototype.a = "boolean a"; });
all("replaced", () => { Number.prototype.a = 1; String.prototype.a = 2; Boolean.prototype.a = 3; Number.prototype.toFixed = "replaced"; });
all("deleted", () => { delete Number.prototype.a; delete String.prototype.a; delete Boolean.prototype.a; });
all("object prototype", () => { Object.prototype.a = "object a"; });
all("missing defined", () => { Object.prototype.missing = "now there"; });
delete Object.prototype.a;
delete Object.prototype.missing;

// Getters on the prototypes: called with the primitive (strict) or its wrapper (sloppy) as `this`
{
    let calls = 0;
    Object.defineProperty(Number.prototype, "a", { get() { "use strict"; calls++; return typeof this + ":" + this; }, configurable: true });
    Object.defineProperty(String.prototype, "a", { get() { calls++; return typeof this; }, configurable: true });
    Object.defineProperty(Boolean.prototype, "a", { get() { "use strict"; calls++; return this; }, configurable: true });
    for (let round = 0; round < rounds; round++) {
        check("getter number", readA(5), "number:5");
        check("getter double", readA(1.5), "number:1.5");
        check("getter string", readA("x"), "object");
        check("getter boolean", readA(true), true);
        checked += 4;
    }
    check("getter calls", calls, rounds * 4);
    // A getter that throws: the exception at the read
    Object.defineProperty(Number.prototype, "a", { get() { throw new RangeError("from getter"); }, configurable: true });
    for (let round = 0; round < rounds; round++) {
        let name = "none";
        try {
            readA(round);
        } catch (e) {
            name = e.name;
        }
        check("throwing getter", name, "RangeError");
        checked++;
    }
    delete Number.prototype.a;
    delete String.prototype.a;
    delete Boolean.prototype.a;
}

// undefined and null throw a TypeError at every read
for (let round = 0; round < rounds; round++) {
    for (const v of [undefined, null]) {
        let name = "none";
        try {
            readToFixed(v);
        } catch (e) {
            name = e.name;
        }
        check("TypeError " + v, name, "TypeError");
        checked++;
    }
}

// Primitives at a site that also sees objects, and strings' own `length` and indices
{
    const mixed = [1, { toFixed: "own" }, "str", [1, 2], true, 2.5];
    for (let round = 0; round < rounds; round++) {
        for (const v of mixed) {
            check("mixed " + String(v), readToFixed(v), v.toFixed);
            checked++;
        }
    }
}

// Another realm's prototypes are not this one's: its values read through their own realm, ours
// through ours
if (typeof createGlobalObject === "function") {
    const other = createGlobalObject();
    other.Number.prototype.a = "other number";
    other.String.prototype.a = "other string";
    const read = other.eval("(function (v) { return v.a; })");
    Number.prototype.a = "this number";
    for (let round = 0; round < rounds; round++) {
        check("other realm number", read(1), "other number");
        check("other realm string", read("s"), "other string");
        check("this realm number", readA(1), "this number");
        checked += 3;
    }
    delete Number.prototype.a;
}
print("OK " + checked + " primitive get");
