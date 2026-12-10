// Unmapped arguments objects made by compiled code (op_create_cloned_arguments, docs/jit.md, Fast
// paths; run.sh runs it with and without the JIT, also with the GC every few allocations): strict
// functions and functions with default, rest or destructured parameters get a ClonedArguments of
// the frame's arguments in WASM; a realm having a bad time and sizes beyond the small cells take the
// interpreter's slow path. Every outcome against the same function's source run once in a fresh
// copy (the interpreter's): own properties with their attributes in order, the strict callee's
// TypeError, the iterator, changes to elements and length, deletes, added properties, escaping
// objects, no arguments, fewer and more arguments than parameters, and thousands through apply.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + actual + " instead of " + expected);
}
let fresh = 0;
function copy(f) {
    return new Function("return (" + f.toString() + ") // " + fresh++)();
}
function describe(a) {
    if (a === null || typeof a !== "object")
        return typeof a + ":" + String(a);
    let out = Object.prototype.toString.call(a) + " " + Object.getPrototypeOf(a)?.constructor?.name + ":";
    for (const key of Reflect.ownKeys(a)) {
        const d = Object.getOwnPropertyDescriptor(a, key);
        let v;
        try {
            v = "get" in d ? (d.get ? "accessor " + typeof d.get + (d.get === d.set) : "none") : typeof d.value === "object" && d.value !== null ? "object" : typeof d.value + " " + String(d.value);
        } catch (e) {
            v = e.name;
        }
        out += String(key) + "=" + v + (d.writable ? "w" : "") + (d.enumerable ? "e" : "") + (d.configurable ? "c" : "") + ";";
    }
    return out;
}
function outcome(f, args) {
    try {
        return describe(f(...args));
    } catch (e) {
        return e.name;
    }
}
const rounds = 600;
let checked = 0;
function compare(name, f, args, times = rounds) {
    const expected = outcome(copy(f), args);
    for (let round = 0; round < times; round++) {
        check(name + " round " + round, outcome(f, args), expected);
        checked++;
    }
}
// Kinds of functions that make unmapped arguments
compare("strict", function (a, b) { "use strict"; return arguments; }, [1, "two", { three: 3 }]);
compare("strict none", function () { "use strict"; return arguments; }, []);
compare("strict fewer", function (a, b, c, d) { "use strict"; return arguments; }, [1]);
compare("defaults", function (a, b = 2) { return arguments; }, [1]);
compare("rest", function (a, ...rest) { return arguments; }, [1, 2, 3, 4]);
compare("destructured", function ({ x }, [y]) { return arguments; }, [{ x: 1 }, [2], 3]);
compare("strict callee", function () { "use strict"; return arguments.callee; }, [1]);
compare("sloppy mapped (for comparison)", function (a) { return arguments; }, [1, 2]);
compare("doubles and holes", function (a) { "use strict"; return arguments; }, [1.5, NaN, undefined, null, -0]);
// Reads and changes
compare("length and elements", function (a, b) { "use strict"; return { n: arguments.length, a: arguments[0], b: arguments[1], c: arguments[5] }; }, [7, 8]);
compare("parameter unmapped", function (a) { "use strict"; a = 9; arguments[0] = 10; return { a, first: arguments[0] }; }, [1]);
compare("defaults unmapped", function (a, b = 1) { a = 9; return { a, first: arguments[0] }; }, [1, 2]);
compare("length changed", function () { "use strict"; arguments.length = 1; return arguments; }, [1, 2, 3]);
compare("length deleted", function () { "use strict"; delete arguments.length; return arguments; }, [1, 2]);
compare("element deleted", function () { "use strict"; delete arguments[0]; return arguments; }, [1, 2]);
compare("element added", function () { "use strict"; arguments[5] = "far"; arguments.extra = 1; return arguments; }, [1]);
compare("element appended", function () { "use strict"; arguments[arguments.length] = "next"; return arguments; }, [1, 2]);
compare("frozen", function () { "use strict"; return Object.freeze(arguments); }, [1, 2]);
compare("iterate", function () { "use strict"; return [...arguments]; }, [1, "b", 3]);
compare("slice", function () { "use strict"; return Array.prototype.slice.call(arguments, 1); }, [1, 2, 3]);
compare("apply", function () { "use strict"; return Math.max.apply(null, arguments); }, [4, 9, 2]);
compare("iterator", function () { "use strict"; return { same: arguments[Symbol.iterator] === Array.prototype.values }; }, [1]);
compare("toString", function () { "use strict"; return { s: String(Object.prototype.toString.call(arguments)) }; }, []);
compare("json", function () { "use strict"; return { j: JSON.stringify(arguments) }; }, [1, "x", null]);
compare("callee throws", function () { "use strict"; try { return arguments.callee; } catch (e) { return { error: e.name }; } }, []);
// Escaping objects keep their values after the frame is gone
const kept = [];
function keep() {
    "use strict";
    kept.push(arguments);
    return arguments.length;
}
for (let i = 0; i < 3000; i++)
    keep(i, i * 0.5, "s" + i);
for (let i = 0; i < 3000; i += 97)
    check("kept " + i, kept[i][0] + "," + kept[i][1] + "," + kept[i][2] + "," + kept[i].length, i + "," + i * 0.5 + ",s" + i + ",3");
// Many arguments: beyond the small cells
const many = Array.from({ length: 5000 }, (_, i) => i);
compare("many", function () { "use strict"; return { n: arguments.length, last: arguments[arguments.length - 1], sum: Array.prototype.reduce.call(arguments, (a, b) => a + b, 0) }; }, many, 50);
compare("some", function () { "use strict"; return arguments; }, many.slice(0, 40), 200);
if (checked < 10000)
    throw new Error("too few checks: " + checked);
print("OK jit-cloned-arguments");
