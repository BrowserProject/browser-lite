// Bit operations of doubles in compiled code (docs/jit.md, Fast paths; run.sh runs it with and
// without the JIT): `>>>` takes ToInt32 of number operands inline at every site (its result above
// 2^31 is a double after op_unsigned), the other bit operations where the profile saw doubles; a
// double of at least 2^63 in magnitude and NaN take the out-of-line path. Every result against
// ToUint32 and ToInt32 written out with Math, for NaN, the infinities, -0, the bounds of 2^31,
// 2^32, 2^53 and 2^63 and fractions on both sides, on either side of the operator and with
// objects and strings among them (valueOf and its order).
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const two32 = 4294967296;
function toUint32(x) {
    x = Number(x);
    if (!Number.isFinite(x))
        return 0;
    const t = Math.trunc(x);
    const m = t - Math.floor(t / two32) * two32;
    return m === 0 ? 0 : m;
}
function toInt32(x) {
    const m = toUint32(x);
    return m >= 2147483648 ? m - two32 : m;
}
const values = [NaN, Infinity, -Infinity, 0, -0, 0.5, -0.5, 1.5, -1.5, 2147483647, 2147483647.5, 2147483648, -2147483648,
    -2147483648.5, -2147483649, 4294967295, 4294967295.5, 4294967296, -4294967296, 4294967297, -4294967297, 2 ** 53,
    -(2 ** 53), 2 ** 53 - 1, 2 ** 53 + 2, 2 ** 62, 2 ** 63, -(2 ** 63), 2 ** 63 + 2 ** 11, 2 ** 64, 2 ** 64 + 2 ** 12,
    -(2 ** 64), 1e300, -1e300, 5e-324, 3000000000.7, -3000000000.7, 0x9e3779b9, 0xdeadbeef];
const shifts = [0, 1, 5, 16, 31, 32, 33, -1, 0.5, 31.9, 2 ** 32 + 3, NaN];

function urshift(a, b) { return a >>> b; }
function rshift(a, b) { return a >> b; }
function lshift(a, b) { return a << b; }
function and(a, b) { return a & b; }
function or(a, b) { return a | b; }
function xor(a, b) { return a ^ b; }
function hash(h, c) { return ((h ^ c) * 16777619) >>> 0; }
function urshiftZero(a) { return a >>> 0; }

// The expected results once, before the functions warm up
const bits = (op) => values.map((a) => values.map((b) => toInt32(Number(op(BigInt(toUint32(a)), BigInt(toUint32(b)))))));
const ands = bits((x, y) => x & y), ors = bits((x, y) => x | y), xors = bits((x, y) => x ^ y);
const rounds = 60;
for (let r = 0; r < rounds; r++) {
    values.forEach((a, i) => {
        check("urshift zero " + a, urshiftZero(a), toUint32(a));
        for (const b of shifts) {
            const s = toUint32(b) & 31;
            check("urshift " + a + " " + b, urshift(a, b), Math.floor(toUint32(a) / 2 ** s));
            check("rshift " + a + " " + b, rshift(a, b), Math.floor(toInt32(a) / 2 ** s));
            check("lshift " + a + " " + b, lshift(a, b), toInt32(toUint32(a) * 2 ** s));
            check("urshift right double " + b + " " + a, urshift(b, a), Math.floor(toUint32(b) / 2 ** (toUint32(a) & 31)));
        }
        values.forEach((b, j) => {
            check("and " + a + " " + b, and(a, b), ands[i][j]);
            check("or " + a + " " + b, or(a, b), ors[i][j]);
            check("xor " + a + " " + b, xor(a, b), xors[i][j]);
        });
    });
    // An FNV-like hash whose state is a double above 2^31 half the time (the product rounds)
    let h = 2166136261;
    let expected = 2166136261;
    for (let i = 0; i < 64; i++) {
        h = hash(h, i * 31 + r);
        expected = toUint32((toInt32(expected) ^ (i * 31 + r)) * 16777619);
        check("hash " + i, h, expected);
    }
}
// Other values at the same sites: objects (valueOf once, left first), strings, booleans, undefined
let order = "";
const left = { valueOf() { order += "l"; return 2 ** 32 + 5; } };
const right = { valueOf() { order += "r"; return 1.5; } };
check("objects", urshift(left, right), 2);
check("order", order, "lr");
check("string", urshift("4294967297.9", 0), 1);
check("string shift", rshift(-8.5, "2"), -2);
check("boolean", lshift(true, 31.5), -2147483648);
check("undefined", or(undefined, 2 ** 31), -2147483648);
check("null", xor(null, -1.5), -1);
let thrown = "";
try {
    urshift(Symbol(), 1.5);
} catch (e) {
    thrown = e.name;
}
check("symbol", thrown, "TypeError");
let bigint = "";
try {
    and(1n, 2.5);
} catch (e) {
    bigint = e.name;
}
check("bigint", bigint, "TypeError");
check("bigint pair", and(6n, 3n), 2n);
print("OK jit-urshift-doubles");
