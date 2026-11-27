// Values of registers in WASM locals within a basic block (docs/jit.md, the register cache; run.sh
// runs it with and without the JIT): compiled code keeps a register it read or wrote in a local
// for the next reads of the block and must see every other write of the register. Each function
// reads values again after a clobber point within one block: a slow path that writes the register
// (valueOf, getters, strings, doubles, overflow), a getter that changes a closure variable, a call
// that throws and is caught in the same function, a loop's back edge, a GC in the middle of a
// block, arguments objects of sloppy functions, eval and with scopes, generators that resume, a
// callee that writes its parameters, and values whose tag the compiler knows. The results must
// be those of the interpreter (the expected values are computed without the functions under test).
function check(name, actual, expected) {
    if (actual !== expected && !(actual !== actual && expected !== expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 6000;
let checked = 0;
const values = [1, 7, -3, 0x7fffffff, 2.5, "4", { valueOf() { return 11; } }, null, undefined, true, 2 ** 31];

// A slow path that writes the register read before and after it in the same block
function toNumberTwice(x) {
    const a = x;
    const b = +x;
    const c = x;
    return [a === c, b, typeof c];
}
// The result of arithmetic (int32, its overflow into a double, strings, valueOf) read again
function arithmetic(a, b) {
    let s = a + b;
    let t = s * 2;
    s = s - b;
    t = t + s;
    return [s, t, s + t];
}
function bitops(a, b) {
    let s = a ^ b;
    s = s ^ b;
    let t = s & 0xff;
    s = s | t;
    return [s, t, s >>> 0, (s << 3) + t];
}
function compares(a, b) {
    const less = a < b;
    const equal = a == b;
    const strict = a === b;
    return [less, equal, strict, less && !equal, !strict];
}
function increments(a) {
    let i = a;
    i++;
    const j = i;
    i++;
    i--;
    return [i, j, i + j];
}
function negations(a) {
    let x = -a;
    const y = x;
    x = ~x;
    return [x, y, !x, -y];
}

// A getter that changes a closure variable, which the function reads before and after it
function makeGetterCounter() {
    let count = 0;
    const holder = { get value() { count++; return count * 10; } };
    return function getterCounter(o) {
        const before = count;
        const v = o === null ? holder.value : o.value;
        const after = count;
        const again = holder.value;
        return [before, v, after, again, count];
    };
}
const getterCounter = makeGetterCounter();

// A call that throws, caught in the same function, with values read in the catch and after it
function thrower(n) {
    if (n % 3 === 0)
        throw new Error("x" + n);
    return n * 2;
}
function caught(n) {
    let a = n + 1;
    let b = 0;
    try {
        b = thrower(n);
        a = a + b;
    } catch (e) {
        b = a * 3;
        a = e.message.length + a;
    }
    const c = a + b;
    return [a, b, c];
}
// An exception of valueOf in arithmetic within a try
function valueOfThrows(n) {
    let s = n;
    const o = { valueOf() { if (n % 4 === 1) throw n; return 5; } };
    try {
        s = s + o;
        s = s * 2;
    } catch (e) {
        s = s - e;
    }
    return s + 1;
}

// Loop back edges: a value written late in the body read early in the next iteration
function loops(n) {
    let s = 1, t = 0, u = 2;
    for (let i = 0; i < n; i++) {
        t = t + s;
        s = (s * 3 + i) & 0xffff;
        u = u ^ t;
    }
    let j = 0;
    while (j < n) {
        u = u + j;
        j = j + 2;
    }
    return [s, t, u, j];
}

// A GC in the middle of a block: values read before and after it, cells among them
function collector(n) {
    const o = { n };
    const a = [n, n + 1];
    let s = o.n + a[1];
    if (n % 1000 === 999)
        gc();
    const p = { m: n * 2 };
    const t = s + o.n + a[0] + p.m;
    const q = new Array(16).fill(n);
    return [s, t, o.n, a.length, p.m, q[15]];
}

// Arguments objects of sloppy functions: writes through arguments[i] reach the parameter and back
function sloppyArguments(a, b) {
    const before = a + b;
    arguments[0] = 100;
    const afterWrite = a + b;
    a = 7;
    const viaArguments = arguments[0] + arguments[1];
    b = arguments[0] + 1;
    return [before, afterWrite, viaArguments, a, b, arguments[1]];
}
function sloppyArgumentsInLoop(a, n) {
    let s = 0;
    for (let i = 0; i < n; i++) {
        s = s + a;
        arguments[0] = a + 1;
        s = s + a;
    }
    return [s, a];
}

// Direct eval and with scopes
function withEval(x) {
    let y = x + 1;
    eval("y = y * 2; x = x + 3");
    const z = y + x;
    return [x, y, z];
}
function withScope(o, x) {
    let r = x;
    with (o) {
        r = r + value;
        value = r;
    }
    return [r, o.value, x];
}

// Generators resuming in the middle of a function
function* generator(x) {
    let a = x + 1;
    let b = yield a;
    a = a + b;
    const c = yield a;
    return a + b + c;
}
function runGenerator(x) {
    const g = generator(x);
    const first = g.next().value;
    const second = g.next(first * 2).value;
    const last = g.next(second + 1).value;
    return [first, second, last];
}

// A callee that writes its parameters, which overlap the caller's registers of the call
function writesParameters(a, b) {
    a = a * 2;
    b = a + b;
    return a + b;
}
function callerReads(x) {
    const y = x + 1;
    const r = writesParameters(x, y);
    const s = writesParameters(y, x);
    return [x, y, r, s, x + y];
}

// Known tags: int32 and booleans stored in the block, then overwritten by a slow path
function knownTags(n, o) {
    let i = 5;
    let flag = n > 3;
    i = i + n;
    flag = !flag;
    let j = i;
    i = o;
    i = i + 1;
    return [i, j, flag, flag ? 1 : 2];
}

// Int32 constants and the results of comparisons, whose tags the compiler knows: bit operations
// and comparisons of two known int32 take no other path
function knownInt32(n) {
    let a = 5, b = 7;
    const c = a & b;
    const less = c < a;
    let d = a ^ b;
    d = d << 2;
    a = n;
    const e = a | b;
    return [c, less, d, less ? 1 : 2, e, c > d];
}

// Elements read twice in a block, through the inline path, holes, other indices and types
function elements(a, k) {
    let e = a[k];
    e = e + a[k];
    const f = a[k] | 0;
    a[k] = e;
    return [e, f, a[k], a[k + 1]];
}
// A global variable read twice, while its type and kind change (a getter on the global object)
globalThis.globalValue = 1;
function globals(n) {
    let g = globalValue;
    g = g + globalValue;
    globalValue = n;
    const h = globalValue;
    return [g, h, globalValue + 1];
}

// Reads by name and elements of values written in the block (inline paths and their misses)
function properties(o, a, k) {
    let v = o.p;
    v = v + o.p;
    let e = a[k];
    e = e + a[k];
    o.p = v;
    const w = o.p;
    a[k] = e;
    return [v, e, w, a[k]];
}

function same(name, actual, reference) {
    check(name + " length", actual.length, reference.length);
    for (let i = 0; i < actual.length; i++)
        check(name + "[" + i + "]", actual[i], reference[i]);
    checked++;
}

// Reference results from the first round (interpreted, before any compile) of each call
const references = new Map();
function stable(name, actual) {
    if (!references.has(name)) {
        references.set(name, actual);
        return;
    }
    same(name, actual, references.get(name));
}

for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < values.length; i++) {
        const a = values[i], b = values[(i + round) % values.length];
        const label = i + "," + ((i + round) % values.length);
        stable("toNumberTwice " + i, toNumberTwice(a));
        stable("arithmetic " + label, arithmetic(a, b));
        stable("bitops " + label, bitops(a, b));
        stable("compares " + label, compares(a, b));
        stable("increments " + i, increments(a));
        stable("negations " + i, negations(a));
    }
    const getter = getterCounter(round % 2 ? null : { value: round });
    check("getter before/after", getter[2] - getter[0], round % 2 ? 1 : 0);
    check("getter again", getter[3], getter[4] * 10);
    check("getter count", getter[4], getter[2] + 1);
    stable("caught " + (round % 6), caught(round % 6));
    stable("valueOfThrows " + (round % 8), valueOfThrows(round % 8));
    stable("loops " + (round % 7), loops(round % 7 * 3));
    same("collector", collector(round), [round + round + 1, round + round + 1 + round + round + round * 2, round, 2, round * 2, round]);
    same("sloppyArguments", sloppyArguments(round, 2), [round + 2, 102, 9, 7, 8, 8]);
    same("sloppyArgumentsInLoop", sloppyArgumentsInLoop(round % 5, 4), [2 * (round % 5) * 4 + 4 * 4, round % 5 + 4]);
    same("withEval", withEval(round), [round + 3, (round + 1) * 2, (round + 1) * 2 + round + 3]);
    const scope = { value: round % 9 };
    same("withScope", withScope(scope, 4), [4 + round % 9, 4 + round % 9, 4]);
    same("generator", runGenerator(round % 10), [round % 10 + 1, (round % 10 + 1) * 3, (round % 10 + 1) * 3 + (round % 10 + 1) * 2 + (round % 10 + 1) * 3 + 1]);
    same("callerReads", callerReads(round), [round, round + 1, round * 5 + 1, round * 5 + 4, round * 2 + 1]);
    const o = round % 3 ? round : { valueOf() { return -1; } };
    same("knownTags", knownTags(round % 7, o), [(round % 3 ? round : -1) + 1, 5 + round % 7, !(round % 7 > 3), round % 7 > 3 ? 2 : 1]);
    same("knownInt32", knownInt32(round % 3 ? round : 2.5), [5, false, 8, 2, (round % 3 ? round : 2) | 7, false]);
    const elementInputs = [[[1, 2, 3], 1], [[1, , 3], 1], [[1, 2], 5], [["a", "b"], 0], [new Float64Array([1.5, 2]), 0],
        [new Int32Array([7, 8]), 1], [{ 0: 4, 1: 5 }, 0], [[1.5, 2.5], 1]];
    const [elementArray, elementIndex] = elementInputs[round % elementInputs.length];
    stable("elements " + (round % elementInputs.length), elements(elementArray.slice ? elementArray.slice() : Object.assign({}, elementArray), elementIndex));
    if (round % 100 === 50)
        Object.defineProperty(globalThis, "globalValue", { get() { return 40; }, set(v) { }, configurable: true });
    if (round % 100 === 60) {
        delete globalThis.globalValue;
        globalThis.globalValue = "x";
    }
    const before = globalValue;
    const globalResult = globals(round);
    const globalGetter = round % 100 >= 50 && round % 100 < 60;
    same("globals", globalResult, globalGetter ? [80, 40, 41] : [before + before, round, round + 1]);
    const object = round % 5 ? { p: round } : { get p() { return 3; }, set p(v) { } };
    const array = round % 4 ? [round, 2, 3] : [1.5, round, "s"];
    const k = round % 3;
    const props = properties(object, array, k);
    const v = (round % 5 ? round : 3) * 2;
    const element = (round % 4 ? [round, 2, 3] : [1.5, round, "s"])[k];
    same("properties", props, [v, element + element, round % 5 ? v : 3, element + element]);
}
print("OK jit-locals " + checked);
