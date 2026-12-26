// Elements and `length` of sloppy arguments objects whose parameters no closure captures
// (DirectArguments) read in WASM, like jit-scoped-arguments.js for the others (docs/jit.md, Fast
// paths; run.sh runs it with and without the JIT, also with the GC every few allocations): extra and
// missing arguments, parameters written by name and through arguments, deleted and redefined
// elements, getters, an overridden length, indices beyond the length, negative and double indices,
// strict functions, and objects that leave the function.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 500;
let checked = 0;

// Every element of `arguments` and its length
function read(a, b, c) {
    const out = [arguments.length];
    for (let i = -1; i <= arguments.length + 1; i++)
        out.push(arguments[i]);
    out.push(arguments[1.5], false);
    return out.join(",");
}
function expectedRead(values) {
    const out = [values.length, undefined];
    for (let i = 0; i <= values.length + 1; i++)
        out.push(values[i]);
    out.push(undefined, false);
    return out.join(",");
}
const lists = [[], [1], [1, 2], [1, 2, 3], [1, 2, 3, 4], [1, 2, 3, 4, 5, 6, 7], ["x", undefined, null, 4.5]];
for (let round = 0; round < rounds; round++) {
    for (const values of lists) {
        check("read " + values.length + " round " + round, read(...values), expectedRead(values));
        checked++;
    }
}

// Parameters written by name and through arguments: one value
function writes(a, b) {
    a = "scope";
    const first = arguments[0];
    arguments[1] = "arguments";
    const second = b;
    arguments[3] = "extra";
    return [first, a, second, arguments[1], arguments[3], arguments.length].join(",");
}
for (let round = 0; round < rounds; round++) {
    check("writes 3 round " + round, writes(1, 2, 3), "scope,scope,arguments,arguments,extra,3");
    check("writes 1 round " + round, writes(1), "scope,scope,,arguments,extra,1");
    check("writes 5 round " + round, writes(1, 2, 3, 4, 5), "scope,scope,arguments,arguments,extra,5");
    checked += 3;
}

// Deleted and redefined elements, getters and an overridden length: after the change every read
// follows it
let kind = 0;
function changed(a, b) {
    if (kind === 1)
        delete arguments[0];
    if (kind === 2)
        Object.defineProperty(arguments, 1, { get() { return "getter"; } });
    if (kind === 3)
        arguments.length = 1;
    if (kind === 4)
        delete arguments[2];
    if (kind === 5)
        Object.defineProperty(arguments, 0, { value: "fixed", writable: false });
    a = "late";
    const out = [arguments.length];
    for (let i = 0; i < 4; i++)
        out.push(arguments[i]);
    out.push(false);
    return out.join(",");
}
const changedExpected = [
    "3,late,2,3,,false",
    "3,,2,3,,false",
    "3,late,getter,3,,false",
    "1,late,2,3,,false",
    "3,late,2,,,false",
    "3,fixed,2,3,,false",
];
for (let round = 0; round < rounds; round++) {
    for (kind = 0; kind < changedExpected.length; kind++) {
        check("changed " + kind + " round " + round, changed(1, 2, 3), changedExpected[kind]);
        checked++;
    }
}

// A strict function's arguments are not its parameters
function strict(a, b) {
    "use strict";
    a = "name";
    arguments[1] = "element";
    return [a, b, arguments[0], arguments[1], arguments.length].join(",");
}
// The object outlives its frame and is read by a function that sees arrays too
function leak(a, b) {
    a++;
    return arguments;
}
function sum(args) {
    let total = 0;
    for (let i = 0; i < args.length; i++)
        total += args[i];
    return total;
}
for (let round = 0; round < rounds; round++) {
    check("strict round " + round, strict(1, 2, 3), "name,2,1,element,3");
    const args = leak(1, 2, 3);
    check("leaked round " + round, sum(args), 7);
    args[2] = 100;
    args[0] = 1.5;
    check("leaked elements round " + round, sum(args), 103.5);
    args.length = 1;
    check("leaked length round " + round, sum(args), 1.5);
    check("array round " + round, sum([1, 2, 3]), 6);
    checked += 5;
}

// A prototype element where the object has none: beyond the length nothing is read from it, a
// deleted element reads the prototype's
Object.prototype[5] = "proto five";
Object.prototype[0] = "proto zero";
function withPrototype(a) {
    if (kind)
        delete arguments[0];
    return [arguments[0], arguments[5], false].join(",");
}
for (let round = 0; round < rounds; round++) {
    kind = 0;
    check("prototype round " + round, withPrototype(1), "1,proto five,false");
    kind = 1;
    check("prototype deleted round " + round, withPrototype(1), "proto zero,proto five,false");
    checked += 2;
}
delete Object.prototype[5];
delete Object.prototype[0];
print("OK " + checked + " direct arguments");
