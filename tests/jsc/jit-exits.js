// Operations of obfuscated VMs that compiled code does in WASM without an exit to an out-of-line
// function or to C++ (#704): `>>>` of doubles, ropes of `+`, names of functions and properties from
// computed keys, unmapped arguments objects, array literals, `typeof` of any object; and of code that
// walks over objects of many shapes (#705): names of elements as keys, `in` by key and by name, reads
// of names some objects have and others lack, `== null`, deepmerge's host functions; and one site that
// reads and writes many keys of objects of many shapes (#604). run.sh runs it at BL_JIT=2 and reads the counter of those exits, which stays far below the operations done (the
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
const shapes = Array.from({ length: 24 }, (_, i) => ({ ["s" + i]: i, 1: "one", 12: "twelve", ...(i % 3 ? {} : { clone: i }) }));
const fields = ["1", "12", "5", "clone", "s1", "s2", "missing"];
function walks(n) {
    let found = 0;
    for (let i = 0; i < n; i++) {
        const o = shapes[i % 24], k = fields[i % 7];
        if (k in o && Object.prototype.hasOwnProperty.call(o, k) && o[k] != null)
            found++;
        if ("clone" in o || o.clone == null)
            found += Array.isArray(o) ? 2 : 1;
        if (i % 7 < 2)
            o[k] = i;
    }
    return found;
}
const keyNames = Array.from({ length: 16 }, (_, k) => "key" + k);
const keyedObjects = Array.from({ length: 8 }, (_, s) => {
    const o = {};
    for (let k = 0; k < s; k++)
        o["pad" + k] = k;
    for (const name of keyNames)
        o[name] = s;
    return o;
});
function keyed(n) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
        const o = keyedObjects[i & 7], k = keyNames[(i >> 3) & 15];
        o[k] = o[k] + 1;
        sum += o[k];
    }
    return sum;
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
    walks(n);
    keyed(n - n % 128);
}
// Each object and key once in 128 iterations
if (keyedObjects[3].key5 !== 3 + 20 * Math.floor(n / 128) || keyed(1) !== 1 + 20 * Math.floor(n / 128))
    throw new Error("wrong keyed result " + keyedObjects[3].key5);
if (names(9) !== 9 || defines(3) !== 6 || cloned(2) !== 6 || literals(2) !== 4 || types(6) !== 5 * 6 + 8 || walks(168) !== 168 + 2 * 24 + 8 + 2)
    throw new Error("wrong results");
print("OK jit-exits");
