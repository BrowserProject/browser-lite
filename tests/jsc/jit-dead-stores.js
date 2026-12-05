// Registers written right before a point that reads the frame (docs/jit.md; run.sh runs it with
// the JIT off and on, with BL_JIT=4, while the GC collects continuously, and compares the printed
// digest of all results with the interpreter's). Compiled code that kept a written register only in
// WASM locals would have to store it wherever something reads the frame: a call, an exception, a
// tail call, the exit at a loop hint, a jump to another block (#682 tried that and did not take
// it). Each function writes registers just before such a point and reads them after it: getters,
// valueOf and proxies that throw, catch blocks, generators that resume, sloppy arguments, eval and
// with, a GC in a getter, tail calls, a long loop that leaves and enters the function again,
// Error.stack, branches and switches.
"use strict";
function check(name, actual, expected) {
    if (actual !== expected && !(actual !== actual && expected !== expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 12000;
let checked = 0;
// FNV-1a over the text of every result, printed at the end
let digest = 2166136261;
function hash(text) {
    for (let i = 0; i < text.length; i++)
        digest = Math.imul(digest ^ text.charCodeAt(i), 16777619) >>> 0;
}
function text(value) {
    if (Array.isArray(value))
        return "[" + value.map(text).join(",") + "]";
    if (typeof value === "object" && value !== null)
        return "{" + Object.keys(value).map((k) => k + ":" + text(value[k])).join(",") + "}";
    return typeof value + ":" + String(value);
}
// Results of the first call with a label (interpreted, before any compile) against the later ones
const references = new Map();
function stable(name, actual) {
    const t = text(actual);
    hash(name + "=" + t);
    if (!references.has(name)) {
        references.set(name, t);
        return;
    }
    check(name, t, references.get(name));
    checked++;
}

// A getter that throws between writes and their reads in the catch block
function getterThrows(o, n) {
    let a = n * 3;
    let b = a + 1;
    let c = 0;
    try {
        c = a + b;
        a = o.p;
        b = a + b;
    } catch (e) {
        return ["caught", a, b, c, e];
    }
    return [a, b, c];
}
const quiet = { p: 5 };
const throwing = { get p() { throw "getter"; } };

// valueOf that throws in the middle of a register read and written by the same instruction
function valueOfThrows(o, n) {
    let s = n;
    let t = n & 7;
    try {
        s = s + 1;
        t = t ^ s;
        s = s + o;
        t = t + s;
    } catch (e) {
        return ["caught", s, t, e];
    }
    return [s, t];
}
const five = { valueOf() { return 5; } };
const failing = { valueOf() { throw "valueOf"; } };

// A proxy whose traps throw, after writes of every kind of value
function proxyThrows(p, n) {
    let i = n | 0;
    let d = n + 0.5;
    let flag = n > 10;
    let obj = { n };
    try {
        i = i + 2;
        d = d * 2;
        flag = !flag;
        obj = { m: i };
        const v = p.x;
        i = i + v;
    } catch (e) {
        return ["caught", i, d, flag, obj.m, e];
    }
    return [i, d, flag, obj.m];
}
const passing = new Proxy({}, { get() { return 1; } });
const rejecting = new Proxy({}, { get() { throw "proxy"; } });

// A throw right after the writes, caught in the function, and an exception of a callee
function throwAfterWrite(n) {
    let a = n + 1;
    let b = 0;
    try {
        b = a * 2;
        a = a + b;
        if (n % 3 === 0)
            throw a;
        a = a + 1;
    } catch (e) {
        return ["caught", a, b, e];
    }
    return [a, b];
}
function fails(n) {
    if (n % 4 === 1)
        throw new Error("callee " + n);
    return n;
}
function calleeThrows(n) {
    let a = n - 1;
    let b = a * a;
    let r = 0;
    try {
        a = a + 3;
        b = b ^ a;
        r = fails(n);
        a = r;
    } catch (e) {
        return ["caught", a, b, r, e.message];
    }
    return [a, b, r];
}
// Exceptions that leave the function: the caller sees the values the frame had at the throw
// through a closure variable written from the registers
function leaves(n) {
    let a = n + 7;
    let b = a & 3;
    a = a + b;
    if (n % 5 === 2)
        throw [a, b];
    b = b + a;
    return [a, b];
}
function callsLeaves(n) {
    try {
        return leaves(n);
    } catch (e) {
        return ["caught", e];
    }
}
// finally after a write, with a return from the finally
function finallyReturns(n) {
    let a = n;
    try {
        a = a + 1;
        if (n % 2)
            throw a;
        a = a * 2;
    } finally {
        return [a, n];
    }
}

// Generators: values written before a yield and read after the resume
function* counter(n) {
    let a = n + 1;
    let b = a * 2;
    a = a + b;
    const x = yield a;
    b = b + x;
    a = a ^ b;
    const y = yield b;
    a = a + y;
    return [a, b];
}
function runCounter(n) {
    const g = counter(n);
    const first = g.next().value;
    const second = g.next(first + 1).value;
    const last = g.next(second & 15).value;
    return [first, second, last];
}

// Sloppy arguments aliasing the parameters, written through both
const sloppyArguments = Function("a", "b", `
    let s = a + b;
    a = s * 2;
    const viaArguments = arguments[0];
    arguments[1] = s + 1;
    s = s + b;
    b = b + a;
    return [s, a, b, viaArguments, arguments[0], arguments[1]];
`);

// Direct eval and with read and write the function's variables
const evalAndWith = Function("o", "n", `
    let x = n + 1;
    let y = x * 2;
    x = x + y;
    eval("y = y + x; x = x - 1");
    let z = x + y;
    with (o) {
        z = z + value;
        value = z;
    }
    return [x, y, z, o.value];
`);

// A getter that runs the GC and allocates, between writes of cells and their reads
const collecting = {
    get value() {
        gc();
        const garbage = [];
        for (let i = 0; i < 50; i++)
            garbage.push({ i });
        return garbage.length;
    }
};
function gcInGetter(o, n) {
    let cell = { n, list: [n, n + 1] };
    let str = "s" + n;
    let i = n + 1;
    cell = { n: i, list: [i, str] };
    str = str + i;
    const v = o.value;
    return [cell.n, cell.list[1], str, i + v];
}

// Tail calls right after writes of their arguments and of other registers
function tailCallee(a, b) {
    return [a, b, a + b];
}
function tailCaller(n) {
    let a = n + 1;
    let b = a * 3;
    a = a ^ b;
    b = b - 1;
    return tailCallee(a, b);
}
function tailCallerVarargs(n) {
    let a = n * 2;
    let list = [a, a + 1];
    a = a + 5;
    list = [a, list[1]];
    return tailCallee(...list);
}

// One call with a long loop: every 10000 iterations the compiled function leaves at its loop hint
// and is called again from the block after it, from the values in the frame
function longLoop(n) {
    let a = n, b = 1, c = 0;
    for (let i = 0; i < 25000; i++) {
        c = a + b;
        a = (b * 7 + i) & 0xffff;
        b = c & 0xfff;
    }
    return [a, b, c];
}

// Error.stack and the line of a throw after writes
function stackAfterWrite(n) {
    let a = n + 1;
    let b = a * 2;
    a = a + b;
    try {
        null.p;
    } catch (e) {
        return [a, b, String(e.stack).split("\n").length, String(e)];
    }
}
function errorAfterWrite(n) {
    let a = n * 5;
    a = a + 1;
    const error = new Error("at " + a);
    a = a + 2;
    return [a, error.message, String(error.stack).split("\n")[0]];
}

// Branches and switches after writes: registers dirty at the jump, read in its target or dead there
function branches(n) {
    let a = n * 2;
    let b = n + 1;
    let dead = n * 9;
    dead = b + 1;
    if (n & 1)
        a = a + b;
    else
        b = b + a;
    switch (n % 4) {
    case 0: a = a + 1; break;
    case 1: b = b + 2; break;
    case 2: a = b; break;
    default: b = a;
    }
    return [a, b];
}
// Writes in a loop with a call inside, whose callee throws now and then
function loopWithCall(n) {
    let s = 0, t = 1, errors = 0;
    for (let i = 0; i < 8; i++) {
        s = s + i;
        t = (t * 3) & 0xff;
        try {
            s = s + fails(i + n);
        } catch (e) {
            errors = errors + s + t;
        }
    }
    return [s, t, errors];
}

const values = [1, 7, -3, 0x7fffffff, 2.5, "4", null, true];
for (let round = 0; round < rounds; round++) {
    const k = round % 16;
    stable("getterThrows " + (k % 4), getterThrows(k % 4 === 3 ? throwing : quiet, k % 4));
    stable("valueOfThrows " + k % 3, valueOfThrows(k % 3 === 2 ? failing : five, k % 3));
    stable("valueOfThrows value " + (k % values.length), valueOfThrows(values[k % values.length], 4));
    stable("proxyThrows " + k % 5, proxyThrows(k % 5 === 4 ? rejecting : passing, k % 5));
    stable("throwAfterWrite " + k % 6, throwAfterWrite(k % 6));
    stable("calleeThrows " + k % 8, calleeThrows(k % 8));
    stable("callsLeaves " + k % 10, callsLeaves(k % 10));
    stable("finallyReturns " + k % 4, finallyReturns(k % 4));
    stable("runCounter " + k % 7, runCounter(k % 7));
    stable("sloppyArguments " + k % 5, sloppyArguments(k % 5, 3));
    stable("evalAndWith " + k % 3, evalAndWith({ value: k % 3 }, k % 3));
    stable("tailCaller " + k, tailCaller(k));
    stable("tailCallerVarargs " + k, tailCallerVarargs(k));
    stable("stackAfterWrite " + k % 3, stackAfterWrite(k % 3));
    stable("errorAfterWrite " + k % 3, errorAfterWrite(k % 3));
    stable("branches " + k, branches(k));
    stable("loopWithCall " + k % 4, loopWithCall(k % 4));
    if (round % 50 === 0)
        stable("gcInGetter " + (round % 200), gcInGetter(collecting, round % 200));
    else
        stable("gcInGetter quiet " + k, gcInGetter({ value: 1 }, k));
    if (round % 400 === 0)
        stable("longLoop " + (round % 1200), longLoop(round % 1200));
}
check("checked", checked > rounds * 15, true);
print("OK jit-dead-stores " + digest.toString(16));
