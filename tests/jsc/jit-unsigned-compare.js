// Comparisons of uint32 values (`(a >>> 0) < (b >>> 0)`, asm.js and emscripten output), which
// the bytecode generator turns into below and beloweq on the raw int32 bits of `>>>` and the JIT
// compiles as unsigned compares of the payloads (docs/jit.md; run.sh runs it with and without the
// JIT). The results must be those of the same comparisons of the numbers, which take no
// unsigned compare: values around 2^31 and 2^32 - 1, constants, every operand order and jumps.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + actual + " instead of " + expected);
}
// The reference: a difference of the two uint32 numbers (`>>>` keeps its op_unsigned there)
function sign(a, b) {
    const d = (a >>> 0) - (b >>> 0);
    return d < 0 ? -1 : d > 0 ? 1 : 0;
}
function less(a, b) { return (a >>> 0) < (b >>> 0); }
function lessEq(a, b) { return (a >>> 0) <= (b >>> 0); }
function greater(a, b) { return (a >>> 0) > (b >>> 0); }
function greaterEq(a, b) { return (a >>> 0) >= (b >>> 0); }
function jumpLess(a, b) { if ((a >>> 0) < (b >>> 0)) return 1; return 0; }
function jumpLessEq(a, b) { if ((a >>> 0) <= (b >>> 0)) return 1; return 0; }
function jumpGreater(a, b) { if ((a >>> 0) > (b >>> 0)) return 1; return 0; }
function jumpGreaterEq(a, b) { if ((a >>> 0) >= (b >>> 0)) return 1; return 0; }
function notLess(a, b) { if (!((a >>> 0) < (b >>> 0))) return 1; return 0; }
// With a constant on either side (an int32 of at least 0)
function lessConstant(a) { return (a >>> 0) < 2147483647; }
function constantLess(a) { return 1 < (a >>> 0); }
function constantGreaterEq(a) { return 2147483647 >= (a >>> 0); }
// Shifts other than 0
function shifted(a, b) { return (a >>> 1) < (b >>> 3); }

const values = [0, 1, 2, 7, 0x7ffffffe, 0x7fffffff, 0x80000000, 0x80000001, 0xfffffffe, 0xffffffff,
    0x100000000, 0x100000001, -1, -2, -0x80000000, -0x7fffffff, 1.5, -1.5, 2 ** 53, NaN, Infinity,
    -Infinity, -0, "7", "4294967295", null, undefined, true, { valueOf() { return 0x80000000; } }];
const rounds = 400;
let checked = 0;
for (let round = 0; round < rounds; round++) {
    for (const a of values) {
        check("lessConstant " + String(a), lessConstant(a), sign(a, 2147483647) < 0);
        check("constantLess " + String(a), constantLess(a), sign(1, a) < 0);
        check("constantGreaterEq " + String(a), constantGreaterEq(a), sign(2147483647, a) >= 0);
        for (const b of values) {
            const s = sign(a, b);
            const name = String(a) + " and " + String(b);
            check("less " + name, less(a, b), s < 0);
            check("lessEq " + name, lessEq(a, b), s <= 0);
            check("greater " + name, greater(a, b), s > 0);
            check("greaterEq " + name, greaterEq(a, b), s >= 0);
            check("jumpLess " + name, jumpLess(a, b), +(s < 0));
            check("jumpLessEq " + name, jumpLessEq(a, b), +(s <= 0));
            check("jumpGreater " + name, jumpGreater(a, b), +(s > 0));
            check("jumpGreaterEq " + name, jumpGreaterEq(a, b), +(s >= 0));
            check("notLess " + name, notLess(a, b), +(s >= 0));
            const t = (a >>> 1) - (b >>> 3);
            check("shifted " + name, shifted(a, b), t < 0);
            checked += 14;
        }
    }
}

// asm.js style: a loop over uint32 indices that crosses 2^31, and a binary search on uint32 keys
function count(from, to) {
    from = from | 0;
    to = to | 0;
    let n = 0;
    for (let i = from; (i >>> 0) < (to >>> 0); i = (i + 1) | 0)
        n = (n + 1) | 0;
    return n | 0;
}
const keys = new Uint32Array([1, 5, 0x7fffffff, 0x80000000, 0x80000010, 0xfffffff0, 0xffffffff]);
function search(key) {
    let low = 0, high = keys.length;
    while ((low >>> 0) < (high >>> 0)) {
        const middle = (low + high) >>> 1;
        if ((keys[middle] >>> 0) < (key >>> 0))
            low = middle + 1;
        else
            high = middle;
    }
    return low;
}
for (let round = 0; round < 2000; round++) {
    check("count across 2^31", count(0x7ffffff0, 0x80000010), 32);
    check("count to 2^32 - 1", count(-20, -1), 19);
    check("count none", count(0x80000000, 5), 0);
    for (let i = 0; i < keys.length; i++) {
        check("search " + keys[i], search(keys[i]), i);
        check("search before " + keys[i], search(keys[i] - 1), keys[i] - 1 === (i ? keys[i - 1] : -1) ? i - 1 : i);
    }
    check("search past the end", search(0x100000000 - 1), keys.length - 1);
    checked += 4 + 2 * keys.length;
}
print("OK " + checked + " comparisons");
