// Elements and `length` of sloppy arguments objects whose parameters a closure captures
// (ScopedArguments) read in WASM (docs/jit.md, Fast paths; run.sh runs it with and without the JIT,
// also with the GC every few allocations): parameters in the scope, extra arguments in the object's
// own storage, fewer arguments than parameters, parameters written through the scope and through
// arguments, deleted and redefined elements, getters, an overridden length, indices beyond the
// length, negative and double indices, and objects that leave the function. Expected values are
// the language's, computed without arguments objects.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 500;
let checked = 0;

// Every element of `arguments` and its length, with a closure over the parameters
function read(a, b, c) {
    const capture = () => a + b + c;
    const out = [arguments.length];
    for (let i = -1; i <= arguments.length + 1; i++)
        out.push(arguments[i]);
    out.push(arguments[1.5], capture === null);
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

// Parameters written through the scope and through arguments: one value
function writes(a, b) {
    const get = () => a;
    a = "scope";
    const first = arguments[0];
    arguments[1] = "arguments";
    const second = b;
    arguments[3] = "extra";
    return [first, get(), second, arguments[1], arguments[3], arguments.length].join(",");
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
    const capture = () => a + b;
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
    out.push(capture === null);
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

// The object outlives its frame, the parameters still in its scope
function leak(a, b) {
    const set = (v) => { a = v; };
    return { args: arguments, set };
}
function sum(args) {
    let total = 0;
    for (let i = 0; i < args.length; i++)
        total += args[i];
    return total;
}
for (let round = 0; round < rounds; round++) {
    const { args, set } = leak(1, 2, 3);
    check("leaked round " + round, sum(args), 6);
    set(10);
    check("leaked set round " + round, sum(args), 15);
    args[2] = 100;
    check("leaked extra round " + round, sum(args), 112);
    checked += 3;
}

// A prototype element where the object has none: beyond the length nothing is read from it, a
// deleted element reads the prototype's
Object.prototype[5] = "proto five";
Object.prototype[0] = "proto zero";
function withPrototype(a) {
    const capture = () => a;
    if (kind)
        delete arguments[0];
    return [arguments[0], arguments[5], capture === null].join(",");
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
print("OK " + checked + " scoped arguments");
