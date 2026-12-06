// `===` and `!==` against a reference that uses no strict equality, in the interpreter (patch 0185:
// two tags, the same cell and atoms without C++) and in compiled code (docs/jit.md), for every
// pair of values of every kind: numbers as int32 and double, NaN, -0, atoms, ropes, strings made at
// run time and substrings, symbols (also registered ones), BigInts of equal values, objects,
// functions, booleans, null and undefined; then against undefined, null and booleans as constants.
// Then `==` and `!=` of symbols against each other and against objects, whose conversion may give
// the same symbol.
// The text of two strings by relational comparison, which takes no path of `===`
function text(a, b) { return !(a < b || a > b); }
function same(a, b) {
    const ta = typeof a, tb = typeof b;
    if (!text(ta, tb))
        return false;
    if (text(ta, "number"))
        return !(a < b || a > b || Number.isNaN(a) || Number.isNaN(b));
    if (text(ta, "string")) {
        if (a.length < b.length || a.length > b.length)
            return false;
        for (let i = 0; i < a.length; i++) {
            const d = a.charCodeAt(i) - b.charCodeAt(i);
            if (d < 0 || d > 0)
                return false;
        }
        return true;
    }
    if (text(ta, "bigint"))
        return a <= b && a >= b;
    return Object.is(a, b);
}
const obj = {}, fn = function () {}, sym = Symbol("s");
const made = ["ab", "c"].join("");
const values = [0, 1, -1, 1.5, -0, 0.5 + 0.5, NaN, 2 ** 31, Infinity, "", "abc", "ab" + "c", made,
    made.slice(0, 2), "xabcx".substring(1, 4), "abc".repeat(1), "a".repeat(40), "a".repeat(39) + "a", "1", "true",
    "undefined", true, false, null, undefined, obj, {}, fn, [], sym, Symbol("s"), Symbol.for("k"), Symbol.for("k"),
    Symbol.iterator, Object(sym), 1n, BigInt(1), 0n, -0n, 2n ** 70n, 2n ** 70n, String(Number("1"))];
// A rope: a concatenation made at run time, not flattened before the comparison
function rope(s) { return s + ""; }
function eq(a, b) { return a === b; }
function neq(a, b) { return a !== b; }
function jump(a, b) { if (a === b) return 1; return 0; }
function notJump(a, b) { if (a !== b) return 0; return 1; }
let checked = 0;
for (let round = 0; round < 300; round++) {
    for (let i = 0; i < values.length; i++) {
        for (let j = 0; j < values.length; j++) {
            let a = values[i], b = values[j];
            if (round & 1 && text(typeof a, "string"))
                a = rope(a.length ? a.slice(0, 1) : "") + a.slice(1);
            const expected = same(a, b);
            if (eq(a, b) !== expected || neq(a, b) === expected || jump(a, b) !== +expected || notJump(a, b) !== +expected)
                throw new Error("wrong result for " + String(i) + " and " + String(j) + " in round " + round + ": expected " + expected);
            ++checked;
        }
    }
}

// Against undefined, null and the booleans as constants, which compiled code decides at the site by
// tag and payload (a masquerader, where the shell has one, is no undefined to `===`)
function isUndefined(a) { return a === undefined; }
function isNull(a) { return a === null; }
function isTrue(a) { return a === true; }
function isNotFalse(a) { return a !== false; }
function jumpUndefined(a) { if (undefined !== a) return 0; return 1; }
function jumpNull(a) { if (a === null) return 1; return 0; }
const constants = values.concat([typeof makeMasquerader === "function" ? makeMasquerader() : {}, 0, 1, "", "null"]);
for (let round = 0; round < 300; round++) {
    for (let i = 0; i < constants.length; i++) {
        let a = constants[i];
        if (round & 1 && text(typeof a, "string"))
            a = rope(a.length ? a.slice(0, 1) : "") + a.slice(1);
        if (isUndefined(a) !== same(a, undefined) || jumpUndefined(a) !== +same(a, undefined) || isNull(a) !== same(a, null)
            || jumpNull(a) !== +same(a, null) || isTrue(a) !== same(a, true) || isNotFalse(a) === same(a, false))
            throw new Error("wrong result against a constant for " + String(i) + " in round " + round);
        ++checked;
    }
}

// Loose equality of symbols: by identity against each other, against an object through the
// object's conversion to a primitive (called every time), never equal to other primitives
function looseEq(a, b) { return a == b; }
function looseNeq(a, b) { return a != b; }
function looseJump(a, b) { if (a == b) return 1; return 0; }
let conversions = 0;
const converts = { [Symbol.toPrimitive]() { ++conversions; return sym; } };
const loose = [
    [sym, sym, true], [sym, Symbol("s"), false], [Symbol.for("k"), Symbol.for("k"), true], [Symbol.for("k"), sym, false],
    [Symbol.iterator, Symbol.iterator, true], [sym, Object(sym), true], [Object(sym), sym, true], [sym, converts, true],
    [converts, Symbol("s"), false], [sym, obj, false], [sym, "s", false], [sym, 1, false], [sym, undefined, false],
    [sym, null, false], [1n, BigInt(1), true], [1n, 1, true], [NaN, NaN, false], [-0, 0, true],
];
let expectedConversions = 0;
for (let round = 0; round < 3000; round++) {
    for (let i = 0; i < loose.length; i++) {
        const [a, b, expected] = loose[i];
        if (a === converts || b === converts)
            expectedConversions += 3;
        if (looseEq(a, b) !== expected || looseNeq(a, b) === expected || looseJump(a, b) !== +expected)
            throw new Error("wrong loose result for pair " + i + " in round " + round + ": expected " + expected);
        ++checked;
    }
}
if (conversions !== expectedConversions)
    throw new Error("conversions: " + conversions + " instead of " + expectedConversions);
// A cell is loosely equal to itself without a conversion; NaN is no cell and unequal to itself
const selves = [obj, fn, made, rope("ab") + "c", sym, 2n ** 70n, converts, NaN, 1.5];
for (let round = 0; round < 3000; round++) {
    for (const a of selves) {
        const expected = !Number.isNaN(a);
        if (looseEq(a, a) !== expected || looseNeq(a, a) === expected || looseJump(a, a) !== +expected)
            throw new Error("wrong loose result of a value with itself in round " + round);
        ++checked;
    }
}
if (conversions !== expectedConversions)
    throw new Error("a value compared with itself was converted");
print("OK " + checked + " comparisons");
