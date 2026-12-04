// Equality of strings in compiled code (docs/jit.md, Strict equality; run.sh runs it with and
// without the JIT): two strings that are no ropes (or substrings) and have the same length
// compare in WASM, 8-bit with 8-bit and 16-bit with 16-bit in 64-bit words, 8-bit with 16-bit
// character by character; ropes go to C++. Lengths around the word size and the old limit of 64
// characters, a difference in the first, a middle and the last character, the same text in 8 and
// 16 bits, ropes, substrings and the empty string, through ===, !==, == and != as values and as
// jumps. The expected result comes from comparing charCodeAt of every character.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 400;
let checked = 0;

function sameText(a, b) {
    if (a.length !== b.length)
        return false;
    for (let i = 0; i < a.length; i++) {
        if (a.charCodeAt(i) !== b.charCodeAt(i))
            return false;
    }
    return true;
}
// A flat string of the text, made at run time (no atom): a rope resolved by reading a character
function flat(text) {
    const s = text.length ? text.slice(0, text.length - 1) + text[text.length - 1] : "".concat("");
    s.charCodeAt(0);
    return s;
}
function rope(text) {
    const half = text.length >> 1;
    return text.slice(0, half) + text.slice(half);
}
// The same text in a 16-bit string: a substring of a 16-bit one, then resolved
function wide(text) {
    const s = ("Ā" + text).slice(1);
    return flat(s);
}
function text(length, first) {
    let s = "";
    for (let i = 0; i < length; i++)
        s += String.fromCharCode(first + (i * 7) % 26);
    return s;
}
function change(s, index, code) {
    return s.slice(0, index) + String.fromCharCode(code) + s.slice(index + 1);
}

const pairs = [];
for (const length of [0, 1, 3, 7, 8, 9, 15, 16, 17, 31, 63, 64, 65, 100, 127, 128, 1000]) {
    for (const first of [97, 0x430]) {
        const base = text(length, first);
        const variants = [flat(base), rope(base), base.length ? base.slice(0) : base, wide(base)];
        if (first === 97)
            variants.push(wide(base));
        for (const a of variants) {
            for (const b of variants)
                pairs.push([a, b]);
        }
        for (const index of length ? [0, length >> 1, length - 1] : []) {
            for (const code of [first === 97 ? 98 : 0x431, 0x100, 0x61]) {
                const other = flat(change(base, index, code));
                pairs.push([flat(base), other], [other, flat(base)], [wide(base), other], [rope(base), other]);
            }
        }
        // Of another length
        pairs.push([flat(base), flat(base + "x")], [flat(base + "x"), wide(base)]);
    }
}
// Substrings of a longer string against flat strings
const long = text(300, 97), longWide = text(300, 0x430);
for (const [start, length] of [[0, 64], [1, 65], [10, 100], [200, 100], [5, 8], [3, 1000 - 900]]) {
    pairs.push([long.substr(start, length), flat(long.substr(start, length))]);
    pairs.push([longWide.substr(start, length), flat(longWide.substr(start, length))]);
    pairs.push([long.substr(start, length), long.substr(start + 1, length)]);
}
const expected = pairs.map(([a, b]) => sameText(a, b));

function strict(a, b) { return a === b; }
function notStrict(a, b) { return a !== b; }
function loose(a, b) { return a == b; }
function notLoose(a, b) { return a != b; }
function jumps(a, b) {
    let r = 0;
    if (a === b)
        r |= 1;
    if (a !== b)
        r |= 2;
    if (a == b)
        r |= 4;
    if (a != b)
        r |= 8;
    return r;
}
for (let round = 0; round < rounds; round++) {
    for (let i = 0; i < pairs.length; i++) {
        const [a, b] = pairs[i];
        const equal = expected[i];
        if (strict(a, b) !== equal || notStrict(a, b) === equal || loose(a, b) !== equal || notLoose(a, b) === equal || jumps(a, b) !== (equal ? 5 : 10))
            throw new Error("pair " + i + " (" + a.length + " and " + b.length + " characters): " + [strict(a, b), notStrict(a, b), loose(a, b), notLoose(a, b), jumps(a, b)] + ", equal " + equal);
        checked++;
    }
}
// Strings against other values
for (let round = 0; round < rounds; round++) {
    check("number", strict("1", 1), false);
    check("loose number", loose(flat("1000"), 1000), true);
    check("object", loose(flat("ab"), { toString() { return "ab"; } }), true);
    check("strict object", strict(flat("ab"), { toString() { return "ab"; } }), false);
    checked += 4;
}
print("OK " + checked + " comparisons of " + pairs.length + " pairs");
