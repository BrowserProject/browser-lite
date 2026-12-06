// Ropes made by compiled code and the lengths it reads from them (docs/jit.md, run.sh runs it with
// BL_JIT=0 and 1, also with the GC every few allocations). `+` of two strings and template literals
// (strcat) of strings make a rope in WASM, `length` of a rope comes from the rope; the results must
// equal the interpreter's: empty strings on either side, 8-bit and 16-bit characters and their
// mixes, substrings, ropes of ropes, the RangeError of a length beyond the maximum, ropes as keys,
// in `===`, `switch` and charCodeAt, an add compiled before it saw strings, template literals whose
// parts convert with side effects in order, a Symbol's TypeError, and `length` at sites of strings,
// ropes, arrays and String objects.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 20000;

function add(a, b) { return a + b; }
function concat3(a, b, c) { return `${a}${b}${c}`; }
function concat2(a, b) { return `${a}${b}`; }
function between(a, b) { return `${a}-${b}`; }
function length(s) { return s.length; }
function codes(s) {
    let out = "";
    for (let i = 0; i < s.length; i++)
        out += s.charCodeAt(i).toString(16) + ".";
    return out;
}

const narrow = ["", "a", "bc", "def", "ghij"];
const wide = ["\u20ac", "x\u0100", "\ud83d\ude00"];
const long = "abcdefghij".repeat(20);
for (let r = 0; r < rounds; r++) {
    const a = narrow[r % 5], b = narrow[(r >> 3) % 5], w = wide[r % 3];
    // Empty strings on either side and both
    check("add", add(a, b), a.concat(b));
    check("add length", length(add(a, b)), a.length + b.length);
    check("add empty left", add("", b), b);
    check("add empty right", add(a, ""), a);
    check("add both empty", add("", "").length, 0);
    // 8-bit and 16-bit
    const mixed = add(a, w);
    check("mixed", mixed, a.concat(w));
    check("mixed length", mixed.length, a.length + w.length);
    check("mixed codes", codes(mixed), codes(a.concat(w)));
    const wideFirst = add(w, b);
    check("wide first codes", codes(wideFirst), codes(w.concat(b)));
    check("wide wide", add(w, w).charCodeAt(w.length), w.charCodeAt(0));
    // Ropes of ropes and of substrings
    const sub = long.substring(r % 7, 100 + (r % 50));
    const deep = add(add(sub, w), add(b, sub));
    check("deep length", length(deep), 2 * sub.length + w.length + b.length);
    check("deep", deep, sub.concat(w, b, sub));
    check("deep char", deep.charCodeAt(sub.length), w.charCodeAt(0));
    let s = "";
    for (let k = 0; k < 20; k++)
        s += k & 1 ? w : narrow[k % 5];
    check("loop length", s.length, 10 * w.length + [0, 2, 4, 6, 8, 10, 12, 14, 16, 18].reduce((t, k) => t + narrow[k % 5].length, 0));
    s = s + s;
    check("doubled", s.slice(s.length / 2), s.slice(0, s.length / 2));
    // Template literals of strings (strcat of 2 and 3)
    check("strcat3", concat3(a, w, b), a.concat(w, b));
    check("strcat3 empties", concat3("", a, ""), a);
    check("strcat3 all empty", concat3("", "", "").length, 0);
    check("strcat3 middle empty", concat3(a, "", w), a.concat(w));
    check("strcat2", concat2(w, a), w.concat(a));
    check("between", between(a, b), a + "-" + b);
    check("between length", length(between(w, sub)), w.length + 1 + sub.length);
    // Ropes as keys, in ===, switch, numbers and comparisons
    const key = add("k", narrow[r % 5]);
    const o = {};
    o[key] = r;
    check("key", o["k" + narrow[r % 5]], r);
    check("key in", key in o, true);
    check("strict equal", add("de", "f") === "def", true);
    check("strict unequal", add("de", "g") === "def", false);
    check("equal", add("1", "2") == 12, true);
    check("less", add("a", "b") < add("a", "c"), true);
    switch (add("gh", "ij")) {
    case "ghij": break;
    default: throw new Error("switch");
    }
    check("number", Number(add("1", String(r))), Number("1" + r));
}

// An add whose profile saw only numbers when its function compiled: strings later take the slow path
function sum(a, b) { return a + b; }
for (let r = 0; r < rounds; r++)
    check("numbers first", sum(r, 0.5), r + 0.5);
for (let r = 0; r < rounds; r++) {
    check("strings later", sum("s", narrow[r % 5]), "s" + narrow[r % 5]);
    check("strings later length", length(sum(narrow[r % 5], wide[r % 3])), narrow[r % 5].length + wide[r % 3].length);
}

// Not strings: numbers, objects with toString and valueOf, null, a Symbol, BigInt (the slow path)
const log = [];
const first = { toString() { log.push("first"); return "F"; }, valueOf() { log.push("valueOf"); return 1; } };
const second = { toString() { log.push("second"); return "S"; } };
const thrower = { toString() { log.push("throw"); throw new Error("toString"); } };
for (let r = 0; r < rounds; r++) {
    check("number left", add(r, "x"), r + "x");
    check("number right", add("x", r), "x" + r);
    check("object add", add("x", first), "x1");
    check("template order", between(first, second), "F-S");
    check("template number", between(r, null), r + "-null");
    check("template bigint", concat2(1n, "x"), "1x");
    if (r % 500 === 0) {
        log.length = 0;
        check("template order log", between(first, second) + between(second, first), "F-SS-F");
        check("log", log.join(), "first,second,second,first");
        let error = null;
        try { between(Symbol("s"), "x"); } catch (e) { error = e; }
        check("symbol TypeError", error instanceof TypeError, true);
        error = null;
        try { add("x", Symbol("s")); } catch (e) { error = e; }
        check("symbol add TypeError", error instanceof TypeError, true);
        log.length = 0;
        error = null;
        try { concat3(first, thrower, second); } catch (e) { error = e; }
        check("toString throws", error && error.message, "toString");
        check("toString order", log.join(), "first,throw");
    }
}

// A length beyond JSString::MaxLength (2^31 - 1) throws the same RangeError, from + and from a
// template literal; exactly the maximum is a string. Only ropes, none is resolved.
const powers = ["x"];
for (let k = 1; k <= 30; k++)
    powers.push(add(powers[k - 1], powers[k - 1]));
check("power length", length(powers[30]), 2 ** 30);
function overflow(r) {
    let all = "";
    for (let k = 30; k >= 0; k--)
        all = add(all, powers[k]);
    check("maximum length", length(all), 2 ** 31 - 1);
    let error = null;
    try { add(all, r & 1 ? "y" : "\u20ac"); } catch (e) { error = e; }
    check("add RangeError", error instanceof RangeError, true);
    check("add RangeError message", error.message, "Out of memory");
    error = null;
    try { between(powers[30], powers[30]); } catch (e) { error = e; }
    check("strcat RangeError", error instanceof RangeError, true);
    error = null;
    try { concat2(powers[30], powers[30]); } catch (e) { error = e; }
    check("strcat2 RangeError", error instanceof RangeError, true);
    check("strcat below maximum", length(concat3(powers[29], powers[29], powers[28])), 2 ** 30 + 2 ** 28);
    return all;
}
for (let r = 0; r < 3000; r++)
    overflow(r);

// `length` at one site of strings, ropes, arrays, String objects, objects with a length and functions
const bases = ["abc", add("ab", "\u20ac"), [1, 2, 3, 4], new String("xyz12"), { length: 6 }, function (a, b) {}, ""];
const lengths = [3, 3, 4, 5, 6, 2, 0];
for (let r = 0; r < rounds; r++) {
    const k = r % bases.length;
    check("mixed site length", length(bases[k]), lengths[k]);
    check("rope site length", length(add(narrow[r % 5], "q")), narrow[r % 5].length + 1);
}
print("OK jit-ropes");
