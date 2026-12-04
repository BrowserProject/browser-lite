// Strict equality against constants in compiled code (docs/jit.md, Strict equality; run.sh runs it
// with and without the JIT): a value against a constant string that is an atom (bytecode string
// constants are identifiers) is decided inline, the same cell equal, another tag or a cell that is
// no string unequal, a string that is no rope and whose text is an atom equal only as the same
// atom; ropes and strings that are no atoms go to the out-of-line function. Two cells that are the
// same are strictly equal inline too. Every value against every constant through ===, !== as
// values and as jumps, the constant on either side; the expected result comes from Object.is
// (SameValue), which differs from === only for NaN and the zeros.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
function reference(a, b) {
    if (Number.isNaN(a) || Number.isNaN(b))
        return false;
    const zero = (x) => Object.is(x, 0) || Object.is(x, -0);
    if (zero(a) && zero(b))
        return true;
    return Object.is(a, b);
}
const rounds = 300;
let checked = 0;

// A flat string of the text made at run time (no atom), a rope and a substring of it, the same
// text in 16 bits
function flat(text) {
    const s = text.length ? text.slice(0, text.length - 1) + text[text.length - 1] : "".concat("");
    s.charCodeAt(0);
    return s;
}
function rope(text) {
    const half = text.length >> 1;
    return text.slice(0, half) + text.slice(half);
}
function wide(text) {
    return flat(("\u0100" + text).slice(1));
}
const symbol = Symbol("abc");
const object = { toString() { return "abc"; } };
// A different cell of the atom "abc": a property name
const keyCell = Object.keys({ abc: 1 })[0];
const values = [
    "abc", flat("abc"), rope("abc"), "xabcx".substr(1, 3), wide("abc"), keyCell, "abd", flat("abd"), "ab", "abcd", rope("abcd"),
    "", flat(""), "a", "abc"[0], String.fromCharCode(97), "\u00e9\u20ac", flat("\u00e9\u20ac"), "\u0100", wide("\u0100"),
    object, [], [1], new String("abc"), symbol, Symbol("abc"), Symbol.iterator, 10n, BigInt(10), 11n,
    undefined, null, true, false, 0, -0, 1, 1.5, -1.5, NaN, Infinity, 0x7fffffff, 2 ** 31, "1", "1.5", "true", "undefined",
];

// Each constant on both sides, as values and as jumps
function sAbc(x) { return x === "abc"; }
function nAbc(x) { return "abc" !== x; }
function jAbc(x) { if (x === "abc") return 1; return 0; }
function jnAbc(x) { if ("abc" !== x) return 0; return 1; }
function sEmpty(x) { return x === ""; }
function jEmpty(x) { if ("" === x) return 1; return 0; }
function sA(x) { return x === "a"; }
function jnA(x) { if (x !== "a") return 0; return 1; }
function sWide(x) { return x === "\u00e9\u20ac"; }
function sU100(x) { return "\u0100" === x; }
function sOne(x) { return x === "1"; }
function sTrue(x) { return x === "true"; }
function sUndefinedText(x) { return x === "undefined"; }
function sBig(x) { return x === 10n; }
function jBig(x) { if (10n === x) return 1; return 0; }
function sZero(x) { return x === 0; }
function sMinusZero(x) { return x === -0; }
function sHalf(x) { return x === 1.5; }
function sNaN(x) { return x === NaN; }
function sUndefined(x) { return x === undefined; }
function sNull(x) { return null === x; }
function jTrue(x) { if (x === true) return 1; return 0; }
const tests = [
    [sAbc, "abc", false], [nAbc, "abc", true], [jAbc, "abc", false], [jnAbc, "abc", false],
    [sEmpty, "", false], [jEmpty, "", false], [sA, "a", false], [jnA, "a", false], [sWide, "\u00e9\u20ac", false], [sU100, "\u0100", false],
    [sOne, "1", false], [sTrue, "true", false], [sUndefinedText, "undefined", false], [sBig, 10n, false], [jBig, 10n, false],
    [sZero, 0, false], [sMinusZero, -0, false], [sHalf, 1.5, false], [sNaN, NaN, false], [sUndefined, undefined, false],
    [sNull, null, false], [jTrue, true, false],
];
for (let round = 0; round < rounds; round++) {
    for (const [f, constant, negated] of tests) {
        for (let i = 0; i < values.length; i++) {
            const expected = reference(values[i], constant);
            const actual = f(values[i]);
            if (Number(actual) !== Number(expected !== negated))
                throw new Error(f.name + " of value " + i + " (" + typeof values[i] + "): " + actual + ", expected equal " + expected);
            checked++;
        }
    }
}

// Constants up to 16 characters of 8 bits compare with strings made at run time word by word:
// every length around the word sizes, a difference in each position, Latin-1 characters, the same
// text in 16 bits, ropes and substrings of the same and of another length
function s1(x) { return x === "q"; }
function s2(x) { return x === "qr"; }
function s3(x) { return x === "qrs"; }
function s4(x) { return x === "qrst"; }
function s7(x) { return x === "qrstuvw"; }
function s8(x) { return x === "qrstuvwx"; }
function s9(x) { return x === "qrstuvwxy"; }
function s15(x) { return x === "qrstuvwxyzabcde"; }
function s16(x) { return x === "qrstuvwxyzabcdef"; }
function s17(x) { return "qrstuvwxyzabcdefg" !== x; }
function sLatin1(x) { return x === "caf\u00e9\u00ff"; }
function sameText(a, b) {
    if (a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i++) {
        if (a.charCodeAt(i) !== b.charCodeAt(i))
            return false;
    }
    return true;
}
const byLength = [[s1, "q"], [s2, "qr"], [s3, "qrs"], [s4, "qrst"], [s7, "qrstuvw"], [s8, "qrstuvwx"], [s9, "qrstuvwxy"],
    [s15, "qrstuvwxyzabcde"], [s16, "qrstuvwxyzabcdef"], [s17, "qrstuvwxyzabcdefg", true], [sLatin1, "caf\u00e9\u00ff"]];
const candidates = byLength.map(([f, text]) => {
    const list = [text, flat(text), rope(text), ("." + text + ".").substr(1, text.length), wide(text), flat(text + "z"), flat(text.slice(1)), rope(text + "z")];
    for (let i = 0; i < text.length; i++)
        list.push(flat(text.slice(0, i) + (text[i] === "z" ? "y" : "z") + text.slice(i + 1)));
    return list;
});
for (let round = 0; round < rounds; round++) {
    for (let k = 0; k < byLength.length; k++) {
        const [f, text, negated = false] = byLength[k];
        for (const value of [...candidates[k], ...candidates[(k + 1) % byLength.length]]) {
            if (f(value) !== (sameText(value, text) !== negated))
                throw new Error(f.name + " of " + JSON.stringify(value) + ": " + f(value));
            checked++;
        }
    }
}

// A loop whose condition compares with a constant
function count(list) {
    let i = 0;
    while (list[i] !== "end")
        i++;
    return i;
}
const list = [flat("x"), "y", rope("end!"), flat("en"), {}, 1, flat("end")];
for (let round = 0; round < rounds; round++) {
    check("loop to a string made at run time", count(list), 6);
    check("loop to the atom", count(["a", "end"]), 1);
    checked += 2;
}

// Two values that are the same cell, also a rope (equal without resolving it) and NaN (no cell)
function same(a, b) { return a === b; }
function notSame(a, b) { if (a !== b) return 1; return 0; }
const cells = [object, [], symbol, 10n, rope("abc"), flat("abc"), "abc", function () {}];
for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < cells.length; i++) {
        const c = cells[i];
        check("same cell " + i, same(c, c), true);
        check("not same cell " + i, notSame(c, c), 0);
        const other = cells[(i + 1) % cells.length];
        check("other cell " + i, same(c, other), reference(c, other));
    }
    check("NaN", same(NaN, NaN), false);
    check("NaN jump", notSame(NaN, NaN), 1);
    check("zeros", same(0, -0), true);
    check("strings of the same text", same(rope("abc"), flat("abc")), true);
    check("BigInts of the same value", same(10n, BigInt(10)), true);
    checked += cells.length * 3 + 5;
}
print("OK " + checked + " comparisons");
