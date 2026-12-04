// Arguments objects and `f.apply(this, arguments)` in compiled code (docs/jit.md, Calls; run.sh runs
// it with and without the JIT, also with the GC every few allocations): create_direct_arguments
// makes the object in WASM, and call_varargs and tail_call_varargs with an arguments object that
// nothing overrode copy its elements into the callee's frame in WASM and call through compiledCall.
// Arguments written by index, a length written, elements deleted or defined, names added, elements
// beyond the length, mapped parameters of sloppy code, fewer and more arguments than parameters,
// more than 64 arguments, compiled, host, bound and proxy callees, other array-likes, exceptions
// caught in the caller, a stack overflow's RangeError, GCs, and the tail call of a strict function
// (Function.prototype.apply ends in one) that leaves no frame in Error.stack. The expected values
// come from the language's rules.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 3000;
let checked = 0;

function list() { return Array.prototype.join.call(arguments, ","); }
function count() { return arguments.length; }
function four(a, b, c, d) { return [a, b, c, d, arguments.length].join(","); }
function forward() { return list.apply(this, arguments); }
function forwardFour() { return four.apply(this, arguments); }
function forwardCount() { return count.apply(this, arguments); }
function self() { return this; }
function forwardThis() { return self.apply(this, arguments); }
function expected(n, base) {
    const values = [];
    for (let i = 0; i < n; i++)
        values.push(base + i);
    return values.join(",");
}

for (let round = 0; round < rounds; round++) {
    const n = round % 9;
    const args = [];
    for (let i = 0; i < n; i++)
        args.push(round + i);
    // Through a call with that many arguments (not apply), so the arguments object is the frame's
    check("forward " + n, forward(...args), expected(n, round));
    check("count " + n, forwardCount(...args), n);
    check("four " + n, forwardFour(...args), [0, 1, 2, 3].map((i) => (i < n ? round + i : "")).join(",") + "," + n);
    const receiver = { round };
    check("this", forwardThis.call(receiver, 1, 2), receiver);
    // Fewer arguments than parameters: the object has the frame's count
    function params(a, b, c) { return list.apply(null, arguments) + "|" + arguments.length; }
    check("fewer", params(round), round + "|1");
    // Elements and names
    function writeIndex(a, b) { arguments[1] = "w"; return list.apply(null, arguments); }
    check("write index", writeIndex(round, 2, 3), round + ",w,3");
    function writeLength(a, b, c) { arguments.length = 2; return list.apply(null, arguments); }
    check("write length", writeLength(round, 2, 3), round + ",2");
    function deleteFirst() { delete arguments[0]; return list.apply(null, arguments); }
    check("delete", deleteFirst(round, 2), ",2");
    function define() { Object.defineProperty(arguments, 1, { value: "d" }); return list.apply(null, arguments); }
    check("define", define(round, 2, 3), round + ",d,3");
    function named() { arguments.extra = round; return list.apply(null, arguments) + arguments.extra; }
    check("named", named(1, 2), "1,2" + round);
    function beyond() { arguments[3] = "b"; return list.apply(null, arguments); }
    check("beyond length", beyond(1, 2), "1,2");
    // Mapped parameters of sloppy code
    function mapped(a, b) { a = "m"; arguments[1] = "n"; return list.apply(null, arguments) + b; }
    check("mapped", mapped(round, 2), "m,nn");
    function callee() { return arguments.callee; }
    check("callee", callee(round), callee);
    function spread() { return [...arguments].join(","); }
    check("spread", spread(round, 1), round + ",1");
    // An arguments object that escaped, of another function
    function escape() { return arguments; }
    const escaped = escape(round, "e");
    check("escaped", list.apply(null, escaped), round + ",e");
    checked++;
}

// More than 64 arguments, and the limits around it
for (let round = 0; round < 300; round++) {
    for (const n of [63, 64, 65, 100, 1000]) {
        const args = [];
        for (let i = 0; i < n; i++)
            args.push(i);
        check("many " + n, forwardCount(...args), n);
        check("many values " + n, forward(...args), expected(n, 0));
    }
}

// Callees of every kind
function hostForward() { return Math.max.apply(Math, arguments); }
const bound = list.bind(null, "bound");
function boundForward() { return bound.apply(null, arguments); }
let trapped = 0;
const proxy = new Proxy(list, { apply(target, thisArg, args) { trapped++; return "proxy:" + target.apply(thisArg, args); } });
function proxyForward() { return proxy.apply(null, arguments); }
function notCallable() { return {}.apply; }
const thrower = function () { throw new Error("thrown " + arguments.length); };
function throwForward() {
    try {
        return thrower.apply(null, arguments);
    } catch (error) {
        return error.message;
    }
}
for (let round = 0; round < rounds; round++) {
    check("host", hostForward(round, round + 5, 3), round + 5);
    check("bound", boundForward(round), "bound," + round);
    check("proxy", proxyForward(round, 1), "proxy:" + round + ",1");
    check("thrown", throwForward(round, 1, 2), "thrown 3");
    // Other array-likes go the general way
    check("array", list.apply(null, [round, 1]), round + ",1");
    check("array-like", list.apply(null, { length: 2, 0: round, 1: "x" }), round + ",x");
    check("undefined", count.apply(null, undefined), 0);
    let threw = false;
    try {
        count.apply(null, 5);
    } catch (error) {
        threw = error instanceof TypeError;
    }
    check("not an object", threw, true);
}
check("proxy traps", trapped, rounds);

// A recursion through apply runs out of stack: a RangeError, caught
function recurse() { return recurse.apply(this, arguments); }
for (let round = 0; round < 5; round++) {
    let caught = null;
    try {
        recurse(1, 2, 3);
    } catch (error) {
        caught = error;
    }
    check("overflow", caught instanceof RangeError, true);
}

// The tail call of a strict function with a sloppy function's arguments object (as
// Function.prototype.apply makes it): its frame is gone, the callee sees its caller below
function stack() { return new Error().stack; }
function strictTail(args) { "use strict"; return stack.apply(undefined, args); }
function sloppyCaller() { return strictTail(arguments); }
function strictTailList(args) { "use strict"; return list.apply(undefined, args); }
function sloppyList() { return strictTailList(arguments); }
function viaApply() { return Function.prototype.apply.call(list, null, arguments); }
for (let round = 0; round < rounds; round++) {
    const trace = sloppyCaller(round, 2);
    check("tail frame", trace.includes("strictTail"), false);
    check("tail caller", trace.includes("sloppyCaller"), true);
    check("tail values", sloppyList(round, "t"), round + ",t");
    check("builtin apply", viaApply(round, "a"), round + ",a");
}

// A GC between the arguments object's making and its use, and in the callee
function collecting() {
    if (typeof gc === "function")
        gc();
    return list.apply(null, arguments);
}
function make() { return arguments; }
for (let round = 0; round < 50; round++) {
    const kept = [];
    for (let i = 0; i < 100; i++)
        kept.push(make(i, { value: i }, "s" + i));
    check("gc callee", collecting(round, "g"), round + ",g");
    if (typeof gc === "function")
        gc();
    for (let i = 0; i < 100; i++)
        check("gc kept", kept[i][0] + kept[i][1].value + kept[i][2], 2 * i + "s" + i);
}
print("OK " + checked + " rounds");
