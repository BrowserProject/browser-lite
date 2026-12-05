// Calls from compiled code without C++ (docs/jit.md, Calls): host functions in WASM, compiled
// callees with too few arguments (the interpreter's arity fixup in WASM), and apply and spread to
// compiled, host and bound callees. Every check runs interpreted first and then compiled, against
// the language's results. run.sh runs this with and without the JIT, and with the GC every few
// allocations.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 3000;
let checks = 0;
function round(name, body) {
    for (let i = 0; i < rounds; i++) {
        body(i);
        ++checks;
    }
}

// A host function that throws, caught in the compiled caller and in its caller
function parseOrCatch(text) {
    try {
        return JSON.parse(text);
    } catch (e) {
        return e;
    }
}
function parse(text) { return JSON.parse(text); }
round("host throws", (i) => {
    check("parsed", parseOrCatch("[" + i + "]")[0], i);
    const caught = parseOrCatch("{" + i);
    check("SyntaxError caught in the caller", caught instanceof SyntaxError, true);
    let thrown;
    try {
        parse("}" + i);
    } catch (e) {
        thrown = e;
    }
    check("SyntaxError through the caller", thrown instanceof SyntaxError, true);
    check("value after the throw", parse("" + i), i);
});

// Host functions that call back into JS: toJSON, a sort comparator, a replace function
function stringify(i) { return JSON.stringify({ a: { toJSON() { return [i, this === undefined]; } }, b: i }); }
function sortDescending(values) { return values.slice().sort((x, y) => y - x).join(","); }
function replaceDigits(text, add) { return text.replace(/\d/g, (digit) => String((Number(digit) + add) % 10)); }
round("host calls back", (i) => {
    check("toJSON", stringify(i), '{"a":[' + i + ',false],"b":' + i + "}");
    check("sort", sortDescending([i, i + 2, i + 1, 3]), [i + 2, i + 1, i, 3].sort((x, y) => y - x).join(","));
    check("replace", replaceDigits("a1b2c9", i), "a" + (1 + i) % 10 + "b" + (2 + i) % 10 + "c" + (9 + i) % 10);
});

// A host function in the middle of a compiled caller's live values: gc() from compiled code, and
// host functions that allocate (the frame holds every value at the call)
function liveAcrossGC(i) {
    const object = { value: i, list: [i, i + 1] };
    const text = "s" + i;
    if (i % 500 === 0 && typeof gc === "function")
        gc();
    const pushed = [];
    pushed.push(object, text);
    const max = Math.max(object.value, object.list[1]);
    return [object.value, object.list[1], text, pushed[1], max].join("/");
}
round("gc from compiled code", (i) => {
    check("values after gc", liveAcrossGC(i), [i, i + 1, "s" + i, "s" + i, i + 1].join("/"));
});

// Host functions of another realm: they run in their realm (results with its prototypes, its
// TypeError)
const other = createGlobalObject();
const otherKeys = other.Object.keys;
const otherDefineProperty = other.Object.defineProperty;
function keysOf(f, o) { return f(o); }
function defineOn(f, target) {
    try {
        f(target, "x", { value: 1 });
        return null;
    } catch (e) {
        return e;
    }
}
round("host of another realm", (i) => {
    const keys = keysOf(otherKeys, { a: i, b: 2 });
    check("keys", keys.join(), "a,b");
    check("keys of the other realm", Object.getPrototypeOf(keys), other.Array.prototype);
    check("own keys", Object.getPrototypeOf(keysOf(Object.keys, { a: i })), Array.prototype);
    const error = defineOn(otherDefineProperty, i);
    check("TypeError of the other realm", error instanceof other.TypeError, true);
    check("not of this realm", error instanceof TypeError, false);
    check("own TypeError", defineOn(Object.defineProperty, i) instanceof TypeError, true);
});

// Deep recursion through host functions ends in a RangeError, not a crash, and the stack is usable
// after it
function recurseThroughStringify(n) { return JSON.stringify({ toJSON() { return recurseThroughStringify(n + 1); } }); }
function recurseThroughSort(n) {
    let result = 0;
    [2, 1].sort((x, y) => { result = recurseThroughSort(n + 1); return x - y; });
    return result;
}
function recurseThroughMax(n) { return Math.max(n, recurseThroughMax(n + 1)); }
for (const recurse of [recurseThroughStringify, recurseThroughSort, recurseThroughMax]) {
    for (let i = 0; i < 4; i++) {
        let error;
        try {
            recurse(0);
        } catch (e) {
            error = e;
        }
        check("RangeError of " + recurse.name, error instanceof RangeError, true);
        check("after the RangeError", Math.max(i, 1), Math.max(i, 1));
        ++checks;
    }
}

// Error.stack through a host frame: the same frames and lines compiled as interpreted
function thrower() { throw new Error("from toJSON"); }
function stringifyThrowing() { return JSON.stringify({ toJSON: thrower }); }
function stackThroughHost() {
    try {
        stringifyThrowing();
    } catch (e) {
        return e.stack.split("\n").slice(0, 4).join("\n");
    }
}
const firstStack = stackThroughHost();
check("frames", /thrower[\s\S]*stringify[\s\S]*stringifyThrowing[\s\S]*stackThroughHost/.test(firstStack), true);
round("stack through a host frame", () => check("stack", stackThroughHost(), firstStack));

// Too few arguments: 1, 2 and 3 missing parameters (odd and even padding), with `arguments`, its
// length and writes to it and to the parameters; the caller's values around the call
function two(a, b) { return [a, b, arguments.length, arguments[0], arguments[1]].join("/"); }
function three(a, b, c) { return [a, b, c, arguments.length].join("/"); }
function four(a, b, c, d) {
    a = (a | 0) + 1;
    d = 7;
    return [a, b, c, d, arguments.length, arguments[0], arguments[3]].join("/");
}
function sloppyWrite(a, b) {
    arguments[1] = "written";
    return [a, b, arguments[1], arguments.length].join("/");
}
function strictMissing(a, b, c) {
    "use strict";
    return [a, b, c, arguments.length, arguments[2]].join("/");
}
function arityCaller(i) {
    const before = i * 3;
    const s = [two(i), two(), three(i), three(), four(i), four(i, i), four(), sloppyWrite(i), strictMissing(i)].join("|");
    const after = before + 1;
    return s + "|" + before + "|" + after;
}
round("arity fixup", (i) => {
    const expected = [
        [i, "", 1, i, ""].join("/"),
        ["", "", 0, "", ""].join("/"),
        [i, "", "", 1].join("/"),
        ["", "", "", 0].join("/"),
        [i + 1, "", "", 7, 1, i + 1, ""].join("/"),
        [i + 1, i, "", 7, 2, i + 1, ""].join("/"),
        [1, "", "", 7, 0, "", ""].join("/"),
        [i, "", "written", 1].join("/"),
        [i, "", "", 1, ""].join("/"),
        i * 3, i * 3 + 1,
    ].join("|");
    check("arity", arityCaller(i), expected);
});

// A compiled callee with too few arguments that makes a tail call, a call with more arguments
// than its caller had, and recursion with missing arguments
function tailTarget(a, b, c, d, e) {
    "use strict";
    return [a, b, c, d, e, arguments.length].join("/");
}
function tailFromFixedFrame(a, b, c) {
    "use strict";
    return tailTarget(a, b, c, 4, 5);
}
function countDown(n, accumulator, unused) {
    if (n <= 0)
        return accumulator | 0;
    return countDown(n - 1, (accumulator | 0) + n);
}
round("arity fixup and tail calls", (i) => {
    check("tail call from a moved frame", tailFromFixedFrame(i), [i, "", "", 4, 5, 5].join("/"));
    check("recursion", countDown(i % 50), (i % 50) * (i % 50 + 1) / 2);
});

// apply and spread: compiled, host and bound callees, too few arguments, `arguments`, construct
function sum3(a, b, c) { return (a | 0) + (b | 0) + (c | 0) + arguments.length * 1000; }
const boundSum = sum3.bind(null, 100);
function Point(x, y) { this.x = x; this.y = y; }
function forward() { return sum3.apply(this, arguments); }
function varargs(i) {
    const values = [i, i + 1, i + 2];
    return [
        sum3.apply(null, values),
        sum3(...values),
        sum3.apply(null, [i]),
        sum3(...[i, i]),
        forward(i, 1),
        Math.max.apply(Math, values),
        Math.max(...values, -1),
        boundSum.apply(null, [i]),
        boundSum(...values),
        Reflect.apply(sum3, null, values),
        new Point(...values).y,
        Reflect.construct(Point, [i, i * 2]).y,
        String.fromCharCode.apply(null, [65 + i % 26, 66]),
    ].join("|");
}
round("apply and spread", (i) => {
    const expected = [
        3 * i + 3 + 3000, 3 * i + 3 + 3000, i + 1000, 2 * i + 2000, i + 1 + 2000,
        i + 2, i + 2, 100 + i + 2000, 100 + i + i + 1 + 3000 + 1000,
        3 * i + 3 + 3000, i + 1, i * 2, String.fromCharCode(65 + i % 26, 66),
    ].join("|");
    check("varargs", varargs(i), expected);
});

// apply with a host function that throws, and a callee that is not callable
function applyThrowing(text) {
    try {
        return JSON.parse.apply(JSON, [text]);
    } catch (e) {
        return e instanceof SyntaxError ? "SyntaxError" : "other";
    }
}
function applyNotCallable(value) {
    try {
        return Function.prototype.apply.call(value, null, [1]);
    } catch (e) {
        return e instanceof TypeError ? "TypeError" : "other";
    }
}
round("apply throws", (i) => {
    check("apply throws", applyThrowing("{" + i), "SyntaxError");
    check("apply returns", applyThrowing("" + i), i);
    check("not callable", applyNotCallable(i), "TypeError");
});

// Constant callees: the host functions that builtins and object spread call as link time
// constants (copying properties, Map and Set iteration, RegExp's exec), a throw through one
function spreadCopy(source, i) { return { ...source, i }; }
function spreadThrowing(i) {
    try {
        return { ...{ get a() { throw new Error("getter " + i); } } };
    } catch (e) {
        return e.message;
    }
}
function iterateMap(map) {
    let sum = 0;
    for (const [key, value] of map)
        sum += key * value;
    return sum;
}
function iterateSet(set) {
    let sum = 0;
    for (const value of set)
        sum += value;
    return sum;
}
function matchAll(text) { return text.replace(/(\d)/g, "<$1>") + "|" + (text.match(/\d+/) || [""])[0]; }
round("constant callees", (i) => {
    const copy = spreadCopy({ a: i, b: "x" }, i);
    check("spread", [copy.a, copy.b, copy.i, Object.keys(copy).join()].join("/"), [i, "x", i, "a,b,i"].join("/"));
    check("spread throws", spreadThrowing(i), "getter " + i);
    check("map", iterateMap(new Map([[1, i], [2, 3]])), i + 6);
    check("set", iterateSet(new Set([i, 1, 2])), i === 1 || i === 2 ? 3 : i + 3);
    check("regexp", matchAll("a" + i + "b"), "a" + String(i).replace(/(\d)/g, "<$1>") + "b|" + i);
});

// One site with compiled and host callees in turn, and a host callee replaced
const callees = [Math.max, (a, b) => a + b, Math.min, function (a, b) { return a * b; }];
function callEach(f, a, b) { return f(a, b); }
round("mixed callees at one site", (i) => {
    const a = i % 7, b = i % 5;
    check("max", callEach(callees[0], a, b), Math.max(a, b));
    check("add", callEach(callees[1], a, b), a + b);
    check("min", callEach(callees[2], a, b), Math.min(a, b));
    check("mul", callEach(callees[3], a, b), a * b);
    check("parseInt", callEach(parseInt, "" + i, 10), i);
});

// Function.prototype.call (also as f["call"], which the bytecode's shortcut for f.call does not
// catch) and bound functions without arguments of their own give way to the call they make, in
// WASM: compiled, host and bound targets, too few arguments, call.call, the call of a bound
// Function.prototype.call, a replaced call, targets that are no JSFunction, a construct. Each site
// also runs with a callee of another kind in turn (its cache holds a forwarder or a function).
const fcall = Function.prototype.call;
function who(a, b) { "use strict"; return [typeof this === "object" && this ? this.tag : String(this), a, b, arguments.length].join(); }
function sloppyWho(a) { return [typeof this, this === globalThis, a].join(); }
function manyParameters(a, b, c, d, e) { "use strict"; return [this && this.tag, a, b, c, d, e, arguments.length].join(); }
const tag = { tag: "t" };
const boundWho = who.bind(tag);
const boundBoundWho = boundWho.bind({ tag: "ignored" });
const boundWhoWithArgument = who.bind(tag, "b");
const boundCharCodeAt = String.prototype.charCodeAt.bind("abc");
const callOfWho = fcall.bind(who);
const charCodeAt = String.prototype.charCodeAt;
const push = Array.prototype.push;
const otherRealm = createGlobalObject();
const otherWho = otherRealm.eval("(function (a) { return [typeof this, a].join(); })");
otherRealm.Function.prototype.call = function (t, a) { return "replaced " + a; };
const ownCall = function (a) { return "own " + a; };
ownCall.call = function (t, a) { return "own call " + a; };
class Klass {}
function keyed0(f) { return f["call"](); }
function keyed1(f, t) { return f["call"](t); }
function keyed2(f, t, a) { return f["call"](t, a); }
function keyed3(f, t, a, b) { return f["call"](t, a, b); }
function plain2(f, a, b) { return f(a, b); }
function callCall3(f, t, a) { return fcall["call"](f, t, a); }
function callCallCall(f, t, a) { return fcall["call"](fcall, f, t, a); }
function fiveLevels(f, t, a) { return fcall["call"](fcall, fcall, fcall, fcall, f, t, a); }
function constructBound(C, a) { return new C(a); }
function caught(body) {
    try {
        return body();
    } catch (e) {
        return e.constructor.name + ": " + e.message;
    }
}
round("Function.prototype.call and bound functions", (i) => {
    check("call 2", keyed2(who, tag, i), "t," + i + ",,1");
    check("call 3", keyed3(who, tag, i, "x"), "t," + i + ",x,2");
    check("call 1", keyed1(who, tag), "t,,,0");
    check("call 0", keyed0(who), "undefined,,,0");
    check("call primitive this", keyed2(who, 5, i), "5," + i + ",,1");
    check("call sloppy", keyed2(sloppyWho, undefined, i), "object,true," + i);
    check("call sloppy primitive", keyed2(sloppyWho, "s", i), "object,false," + i);
    check("call too few", keyed3(manyParameters, tag, i, 2), ["t", i, 2, "", "", "", 2].join());
    check("call too few 1", keyed1(manyParameters, tag), ["t", "", "", "", "", "", 0].join());
    check("call host", keyed2(charCodeAt, "abcdef", i % 6), 97 + i % 6);
    const list = [i];
    check("call push", keyed3(push, list, 1, 2), 3);
    check("pushed", list.join(), [i, 1, 2].join());
    check("call max", keyed3(Math.max, null, i, 7), Math.max(i, 7));
    check("call host without arguments", keyed0(Math.max), -Infinity);
    check("call bound", keyed2(boundWho, null, i), "t," + i + ",,1");
    check("call bound 0", keyed0(boundWho), "t,,,0");
    check("call bound twice", keyed2(boundBoundWho, null, i), "t," + i + ",,1");
    check("call bound with argument", keyed2(boundWhoWithArgument, null, i), "t,b," + i + ",2");
    check("call bound host", keyed2(boundCharCodeAt, null, i % 3), 97 + i % 3);
    check("call call", callCall3(who, tag, i), "t," + i + ",,1");
    check("call call call", callCallCall(who, tag, i), "t," + i + ",,1");
    check("five levels", fiveLevels(who, tag, i), "t," + i + ",,1");
    check("bound call", plain2(callOfWho, tag, i), "t," + i + ",,1");
    check("bound", plain2(boundWho, i, 2), "t," + i + ",2,2");
    check("bound twice", plain2(boundBoundWho, i, 2), "t," + i + ",2,2");
    check("bound with argument", plain2(boundWhoWithArgument, i, 2), "t,b," + i + ",3");
    check("bound host", plain2(boundCharCodeAt, i % 3), 97 + i % 3);
    check("plain at a site of forwarders", plain2(who, i, 2), "undefined," + i + ",2,2");
    check("call of another realm replaced", keyed2(otherWho, null, i), "replaced " + i);
    check("own call", keyed2(ownCall, null, i), "own call " + i);
    check("call of a proxy", keyed2(new Proxy(who, {}), tag, i), "t," + i + ",,1");
    check("call of no function", caught(() => keyed2(fcall, {}, i)).startsWith("TypeError"), true);
    check("call of a class", caught(() => keyed1(Klass, null)).startsWith("TypeError"), true);
    check("construct bound", constructBound(Point.bind(null, i), 2).y, 2);
    check("construct bound x", constructBound(Point.bind(null, i), 2).x, i);
});

// Exceptions through Function.prototype.call and bound functions: caught in the caller, and
// Error.stack the same compiled as interpreted (the forwarding frames are not in it, as before)
function throwing(a) { "use strict"; if (a >= 0) throw new RangeError("thrown " + a); return a; }
const boundThrowing = throwing.bind(null);
function throughCall(a) { return throwing["call"](null, a); }
function throughBound(a) { return boundThrowing(a); }
function throughHost(text) { return JSON.parse["call"](JSON, text); }
function catchThrough(f, a) {
    try {
        return f(a);
    } catch (e) {
        return e.message + "|" + e.stack.split("\n").slice(0, 3).join(";");
    }
}
const firstThroughCall = catchThrough(throughCall, 1);
const firstThroughBound = catchThrough(throughBound, 1);
check("stack through call", /throwing[\s\S]*throughCall[\s\S]*catchThrough/.test(firstThroughCall), true);
check("stack through bound", /throwing[\s\S]*throughBound[\s\S]*catchThrough/.test(firstThroughBound), true);
round("exceptions through call and bound functions", (i) => {
    check("stack through call", catchThrough(throughCall, 1), firstThroughCall);
    check("stack through bound", catchThrough(throughBound, 1), firstThroughBound);
    check("returned through call", throughCall(-i - 1), -i - 1);
    check("host throws through call", catchThrough(throughHost, "{" + i).startsWith("JSON Parse error"), true);
    check("host returns through call", throughHost("" + i), i);
});

// Deep recursion through Function.prototype.call and bound functions ends in a RangeError and the
// stack is usable after it; a tail call through call neither nests nor grows the stack
function recurseThroughCall(n) { return recurseThroughCall["call"](null, n + 1) + 1; }
function recurseThroughBound(n) { return boundRecurse(n + 1) + 1; }
const boundRecurse = recurseThroughBound.bind(null);
function tailThroughCall(n) { "use strict"; return n ? tailThroughCall["call"](null, n - 1) : "done"; }
for (const recurse of [recurseThroughCall, recurseThroughBound]) {
    for (let i = 0; i < 4; i++) {
        let error;
        try {
            recurse(0);
        } catch (e) {
            error = e;
        }
        check("RangeError of " + recurse.name, error instanceof RangeError, true);
        check("after the RangeError", keyed2(who, tag, i), "t," + i + ",,1");
        ++checks;
    }
}
round("tail call through call", (i) => check("tail", tailThroughCall(i % 20), "done"));
check("deep tail call through call", tailThroughCall(100000), "done");

print("OK " + checks + " checks of calls from compiled code");
