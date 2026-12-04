// Switches in compiled code (docs/jit.md, Control flow; run.sh runs it with and without the JIT):
// a switch on numbers is all in WASM, a dense table through a br_table, a sparse one (a list of
// value and offset pairs, which the bytecode generator makes for a range above 1000) through a
// compare chain of up to 8 cases or a binary search; switches on characters and strings ask C++
// for the target and find its block by a search over the targets. Every case value and its
// neighbours, negative and large values, -0, NaN, doubles of an int32's value and of none, and
// values that are no numbers (whose valueOf must not run) must give the interpreter's case. The
// expected case is computed without a switch: the first case whose value is === the scrutinee.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 1500;
let checked = 0;
// A double that holds an int32's value: arithmetic on a double gives one (2 ** 31 is no int32)
const big = 2 ** 31;
function asDouble(value) { return (big + value) - big; }
let valueOfCalls = 0;
const tricky = { valueOf() { valueOfCalls++; return 5; } };

// `switch (x) { case v0: return 0; case v1: return 1; ... default: return -1; }`
function makeSwitch(values) {
    let body = "switch (x) {\n";
    values.forEach((value, i) => { body += "case " + (Object.is(value, -0) ? "-0" : String(value)) + ": return " + i + ";\n"; });
    return new Function("x", body + "default: return -1;\n}");
}
function expected(values, x) {
    return values.findIndex((value) => value === x);
}
function scrutinees(values) {
    const list = [-0, NaN, Infinity, -Infinity, 0.5, -1.5, 2 ** 31, -(2 ** 31) - 1, 2 ** 32, 1e300, "5", "", true, false, null, undefined, tricky, {}, [], Symbol.iterator, 10n];
    for (const value of values) {
        if (typeof value !== "number")
            continue;
        list.push(value, value + 1, value - 1, value + 0.5);
        if (value === (value | 0)) {
            list.push(asDouble(value), String(value));
            if (value + 1 === ((value + 1) | 0))
                list.push(asDouble(value + 1));
        }
    }
    return list;
}
function run(name, f, values) {
    const list = scrutinees(values);
    const results = list.map((x) => expected(values, x));
    for (let round = 0; round < rounds; round++) {
        for (let i = 0; i < list.length; i++) {
            if (f(list[i]) !== results[i])
                check(name + "(" + String(typeof list[i] === "symbol" ? "symbol" : list[i]) + ")", f(list[i]), results[i]);
            checked++;
        }
    }
}

const cases = {
    // Lists: a range above 1000
    sparseFew: [3, 5000, -7],
    sparseEight: [1, 100, 10000, -10000, 1000000, -1000000, 2147483647, -2147483648],
    sparseMany: [0, 3, 17, 101, 250, 999, 1500, 2048, 4000, 7777, 10000, 12345, 20000, 30001, 40000, 50505, 65536, 70000, 80808, 99999,
        -1, -5, -1000, -65536, -2147483648, 2147483647, 2147483646, -2147483647, 123456789, -123456789, 1 << 30, -(1 << 30), 999999999, 42, 43, 44, 45, 46, 47, 48],
    // The first of equal values wins; -0 is case 0 like 0
    duplicates: [5000, 7, 5000, -0, 0, 7, -5000],
    // Dense tables (range up to 1000): out of range below and above, holes
    dense: [0, 1, 2, 3, 5, 8, 13, 21, 34, 55],
    denseNegative: [-3, -2, -1, 1, 2, 3, 500],
};
for (const [name, values] of Object.entries(cases))
    run(name, makeSwitch(values), values);
check("valueOf calls", valueOfCalls, 0);

// Fall through, cases that share their code, a loop around a sparse switch (an obfuscated VM's
// dispatch with opcodes far apart)
function program(ops) {
    let acc = 0, pc = 0;
    while (pc < ops.length) {
        switch (ops[pc++]) {
        case 1001: acc += 1;
        case 2002: acc += 2; break;
        case 3003: case 4004: acc *= 3; break;
        case -5005: acc -= 7; break;
        case 6006: pc++; break;
        case 70000: acc = -acc; break;
        case 800000: acc ^= 0x55; break;
        case 9000000: acc = acc >>> 1; break;
        case 100000000: acc += 100; break;
        case -2147483648: acc = 0; break;
        default: acc += 1000;
        }
    }
    return acc;
}
function programExpected(ops) {
    let acc = 0, pc = 0;
    while (pc < ops.length) {
        const op = ops[pc++];
        if (op === 1001)
            acc += 3;
        else if (op === 2002)
            acc += 2;
        else if (op === 3003 || op === 4004)
            acc *= 3;
        else if (op === -5005)
            acc -= 7;
        else if (op === 6006)
            pc++;
        else if (op === 70000)
            acc = -acc;
        else if (op === 800000)
            acc ^= 0x55;
        else if (op === 9000000)
            acc = acc >>> 1;
        else if (op === 100000000)
            acc += 100;
        else if (op === -2147483648)
            acc = 0;
        else
            acc += 1000;
    }
    return acc;
}
const programs = [
    [1001, 2002, 3003, 4004, -5005, 6006, 1, 70000, 800000, 9000000, 100000000],
    [asDouble(1001), asDouble(3003), 1001.5, NaN, "1001", -0, -2147483648, 1001],
    [70000, 70000, 6006, 6006, 6006, 800000, 4004, 2002],
];
for (let round = 0; round < rounds; round++) {
    for (const ops of programs) {
        check("program", program(ops), programExpected(ops));
        checked++;
    }
}

// Characters and strings: C++ gives the target, compiled code finds its block among many
const letters = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "Ā", "\u{1F600}"];
function character(c) {
    switch (c) {
    case "a": return 0; case "b": return 1; case "c": return 2; case "d": return 3; case "e": return 4;
    case "f": return 5; case "g": return 6; case "h": return 7; case "i": return 8; case "j": return 9;
    case "k": return 10; case "Ā": return 11;
    default: return -1;
    }
}
function sparseCharacter(c) {
    switch (c) {
    case "a": return 0; case " ": return 1; case "　": return 2; case "䀀": return 3; case "倀": return 4;
    case "怀": return 5; case "瀀": return 6; case "耀": return 7; case "退": return 8; case "ꀀ": return 9;
    default: return -1;
    }
}
const sparseLetters = ["a", " ", "　", "䀀", "倀", "怀", "瀀", "耀", "退", "ꀀ"];
const words = ["push", "pop", "add", "sub", "mul", "div", "load", "store", "jump", "call", "return", "throw"];
function word(w) {
    switch (w) {
    case "push": return 0; case "pop": return 1; case "add": return 2; case "sub": return 3;
    case "mul": return 4; case "div": return 5; case "load": return 6; case "store": return 7;
    case "jump": return 8; case "call": return 9; case "return": return 10; case "throw": return 11;
    default: return -1;
    }
}
const others = ["", "ab", "aa".slice(1), "l", "ÿ", 0, 1, null, undefined, tricky, { toString() { valueOfCalls++; return "a"; } }];
const madeWords = words.map((w) => (w + "!").slice(0, w.length));
for (let round = 0; round < rounds; round++) {
    for (const c of letters.concat(others, letters.map((l) => (l + l).slice(1))))
        check("character", character(c), letters.indexOf(c) === 12 ? -1 : letters.indexOf(c)), checked++;
    for (const c of sparseLetters.concat(others))
        check("sparseCharacter", sparseCharacter(c), sparseLetters.indexOf(c)), checked++;
    for (const w of words.concat(madeWords, others))
        check("word", word(w), words.indexOf(w)), checked++;
}
check("toString calls", valueOfCalls, 0);
print("OK " + checked + " switches");
