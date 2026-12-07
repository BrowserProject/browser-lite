// Strict equality of two registers that hold strings in compiled code (docs/jit.md, Strict
// equality; run.sh runs it with and without the JIT): two atoms are decided by their pointers at
// the site, strings and substrings of up to 32 characters of 8 bits in the module's stringEquals,
// the rest in the out-of-line function or C++. Every value carries the identity of its text (or its
// own for symbols and objects); two values must be strictly equal exactly when the identities match.
// Texts of 8 and 16 bits, lengths around the word size and the limit of 32 characters, a difference
// in the first, a middle and the last character, atoms of the same length, flat strings made at run
// time, ropes, substrings and substrings of substrings, the empty string, symbols, BigInts, numbers
// and objects, through === and !== as values and as jumps.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}

function text(length, first) {
    let s = "";
    for (let i = 0; i < length; i++)
        s += String.fromCharCode(first + (i * 7) % 26);
    return s;
}
// A flat string of the text made at run time (no atom): a rope resolved by reading a character
function flat(t) {
    const s = t.length ? t.slice(0, t.length - 1) + t[t.length - 1] : "".concat("");
    s.charCodeAt(0);
    return s;
}
const atomizer = {};
// A string of the text whose impl is an atom: o[key] makes the key an atom in place
function atom(t) {
    const s = flat(t);
    atomizer[s] = true;
    return s;
}
function rope(t) {
    const half = t.length >> 1;
    return t.slice(0, half) + t.slice(half);
}
// A substring of a longer flat string, and one of a substring
function substring(t) {
    const base = flat("<<" + t + ">>");
    return base.substring(2, 2 + t.length);
}
function substringOfSubstring(t) {
    const outer = flat("[[((" + t + "))]]").substring(2, 6 + t.length + 2);
    return outer.substring(2, 2 + t.length);
}
function change(t, index, code) {
    return t.slice(0, index) + String.fromCharCode(code) + t.slice(index + 1);
}

// [value, identity]
const values = [];
let nextIdentity = 0;
const identities = new Map();
function identityOf(t) {
    if (!identities.has(t))
        identities.set(t, nextIdentity++);
    return identities.get(t);
}
function addText(t) {
    const id = identityOf(t);
    for (const make of [flat, atom, rope, substring, substringOfSubstring])
        values.push([make(t), id]);
}
for (const length of [0, 1, 2, 5, 7, 8, 9, 15, 16, 17, 24, 31, 32, 33, 40]) {
    for (const first of [97, 0x430]) {
        const t = text(length, first);
        addText(t);
        for (const index of length ? [0, length >> 1, length - 1] : [])
            addText(change(t, index, t.charCodeAt(index) + 1));
    }
}
// The same text in 16 bits as in 8: a substring of a 16-bit string, then resolved
for (const length of [3, 8, 17, 32]) {
    const t = text(length, 97);
    const wide = ("Ā" + t).slice(1);
    wide.charCodeAt(0);
    values.push([wide, identityOf(t)]);
    values.push([("Ā" + t).substring(1), identityOf(t)]);
}
// Other kinds: each symbol and object only itself, BigInts by value (two cells of one value),
// numbers by value, and strings of the texts of numbers
const symbolA = Symbol("a"), symbolB = Symbol("a");
values.push([symbolA, nextIdentity++], [symbolB, nextIdentity++]);
const big = 2n ** 70n;
const bigIdentity = nextIdentity++;
values.push([big, bigIdentity], [2n ** 70n + 0n, bigIdentity], [big + 1n, nextIdentity++]);
const objectA = {};
values.push([objectA, nextIdentity++], [[], nextIdentity++]);
values.push([1, nextIdentity], [1.0, nextIdentity++], [1.5, nextIdentity++]);
values.push([flat("1"), identityOf("1")], [atom("1.5"), identityOf("1.5")]);

function strictEqual(a, b) { return a === b; }
function strictNotEqual(a, b) { return a !== b; }
function strictEqualJump(a, b) {
    if (a === b)
        return true;
    return false;
}
function strictNotEqualJump(a, b) {
    if (a !== b)
        return true;
    return false;
}

let checked = 0;
let equal = 0;
for (let round = 0; round < 2; round++) {
    for (let i = 0; i < values.length; i++) {
        const [a, idA] = values[i];
        for (let j = 0; j < values.length; j++) {
            const [b, idB] = values[j];
            const expected = idA === idB && typeof a === typeof b;
            if (strictEqual(a, b) !== expected || strictNotEqual(a, b) === expected || strictEqualJump(a, b) !== expected || strictNotEqualJump(a, b) === expected)
                throw new Error("values " + i + " and " + j + " (" + typeof a + ", " + typeof b + "): " + strictEqual(a, b) + " " + strictNotEqual(a, b) + " " + strictEqualJump(a, b) + " " + strictNotEqualJump(a, b) + ", expected equal " + expected);
            checked++;
            if (expected)
                equal++;
        }
    }
}

// A loop of one site over substrings against atoms, like an obfuscated VM's decoder
const program = flat("pushpop_addsubcalljmp_retnop_");
const opcodes = ["push", "pop_", "add", "sub", "call", "jmp_", "ret", "nop_"].map(atom);
function decode(at, length) {
    const piece = program.substring(at, at + length);
    for (let k = 0; k < opcodes.length; k++) {
        if (opcodes[k] === piece)
            return k;
    }
    return -1;
}
let found = 0;
for (let round = 0; round < 2000; round++) {
    found += decode(0, 4) === 0 ? 1 : 0;
    found += decode(8, 3) === 2 ? 1 : 0;
    found += decode(4, 4) === 1 ? 1 : 0;
    found += decode(1, 4) === -1 ? 1 : 0;
}
check("decoded", found, 8000);

print("OK strings-substring-eq " + checked + " pairs, " + equal + " equal");
