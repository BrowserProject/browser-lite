// Operations of obfuscated VMs that compiled code does in WASM without an exit to an out-of-line
// function or to C++ (#704): `>>>` of doubles, ropes of `+`, names of functions and properties from
// computed keys, unmapped arguments objects, array literals, `typeof` of any object. run.sh runs it
// at BL_JIT=2 and reads the counter of those exits, which stays far below the operations done (the
// warm-up, a new block of an allocator).
function hash(n) {
    let h = 2166136261;
    for (let i = 0; i < n; i++)
        h = ((h ^ (i & 255)) * 16777619) >>> 0;
    return h >>> 0;
}
function ropes(n, a, b) {
    let length = 0;
    for (let i = 0; i < n; i++) {
        const s = a + b;
        length += (s + a).length;
    }
    return length;
}
const keys = ["alpha", "beta", "gamma"];
const named = (k) => ({ [k]: function () { return 1; } });
function names(n) {
    let calls = 0;
    for (let i = 0; i < n; i++)
        calls += named(keys[i % 3])[keys[i % 3]]();
    return calls;
}
const literal = (k) => ({ [k[0]]: 1, [k[1]]: 2, [k[2]]: 3 });
function defines(n) {
    let sum = 0;
    for (let i = 0; i < n; i++)
        sum += literal(keys).beta;
    return sum;
}
function strict() {
    "use strict";
    return arguments;
}
function cloned(n) {
    let length = 0;
    for (let i = 0; i < n; i++)
        length += strict(i, 2, 3).length;
    return length;
}
const pair = (a, b) => [a, b];
function literals(n) {
    let length = 0;
    for (let i = 0; i < n; i++)
        length += pair(undefined, i).length;
    return length;
}
const objects = [new Error("e"), new Map(), new Uint8Array(1), Promise.resolve(), Object, Math];
function types(n) {
    let length = 0;
    for (let i = 0; i < n; i++)
        length += (typeof objects[i % 6]).length;
    return length;
}
const n = 60000;
// Warm, then measured by the counter: 20 rounds of 60000 each
for (let round = 0; round < 20; round++) {
    hash(n);
    ropes(n, "left ", "right ");
    names(n / 10);
    defines(n / 10);
    cloned(n);
    literals(n);
    types(n);
}
if (names(9) !== 9 || defines(3) !== 6 || cloned(2) !== 6 || literals(2) !== 4 || types(6) !== 5 * 6 + 8)
    throw new Error("wrong results");
print("OK jit-exits");
