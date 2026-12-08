// Jumps on <, <=, > and >= (and their negations in loops and conditions) with an int32 and a double in
// compiled code, compared as doubles inline (docs/jit.md, Fast paths; run.sh runs it with and
// without the JIT): both orders, NaN (every compare false, so the negated jumps jump), -0 against 0,
// infinities, values beyond int32, int32 limits against doubles next to them, and the operands that
// keep their own paths (strings, objects with valueOf, undefined, null, booleans, BigInts). Expected
// values come from the compares of two doubles.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 300;
let checked = 0;

// Each compare as a jump (if) and as a negated jump (if with else first and a loop condition)
function compares(a, b) {
    let bits = 0;
    if (a < b) bits |= 1;
    if (a <= b) bits |= 2;
    if (a > b) bits |= 4;
    if (a >= b) bits |= 8;
    if (!(a < b)) bits |= 16;
    if (!(a <= b)) bits |= 32;
    if (!(a > b)) bits |= 64;
    if (!(a >= b)) bits |= 128;
    let n = 0;
    while (n < 1 && a < b) n++;
    bits |= n << 8;
    n = 0;
    for (; !(a >= b) && n < 1; n++);
    bits |= n << 9;
    return bits;
}
// The same bits from doubles only (a + 0.5 - 0.5 keeps the value and makes a double)
function expected(a, b) {
    const x = typeof a === "number" ? a * 1.0 : a, y = typeof b === "number" ? b * 1.0 : b;
    let bits = 0;
    if (x < y) bits |= 1;
    if (x <= y) bits |= 2;
    if (x > y) bits |= 4;
    if (x >= y) bits |= 8;
    if (!(x < y)) bits |= 16;
    if (!(x <= y)) bits |= 32;
    if (!(x > y)) bits |= 64;
    if (!(x >= y)) bits |= 128;
    bits |= (x < y ? 1 : 0) << 8;
    bits |= (!(x >= y) ? 1 : 0) << 9;
    return bits;
}
// Reference bits written out for the cases where no compare is needed to know them
function known(lt, eq, unordered) {
    if (unordered)
        return 16 | 32 | 64 | 128 | 512;
    const gt = !lt && !eq;
    return (lt ? 1 | 256 | 512 : 0) | (lt || eq ? 2 : 0) | (gt ? 4 : 0) | (gt || eq ? 8 : 0)
        | (!lt ? 16 : 0) | (gt ? 32 : 0) | (!gt ? 64 : 0) | (lt ? 128 : 0);
}

const ints = [0, 1, -1, 7, -7, 2147483647, -2147483648];
const doubles = [0.5, -0.5, -0, 1.0000001, 6.999999, 7.5, 2147483647.5, 2147483648, -2147483648.5, -2147483649, Infinity, -Infinity, NaN, 1e300, -1e-300];
for (let round = 0; round < rounds; round++) {
    for (const i of ints) {
        for (const d of doubles) {
            check(i + " vs " + d, compares(i, d), expected(i, d));
            check(d + " vs " + i, compares(d, i), expected(d, i));
            checked += 2;
        }
        check(i + " vs itself", compares(i, i), known(false, true, false));
        checked++;
    }
}
// Values the language fixes
for (let round = 0; round < rounds; round++) {
    check("NaN right", compares(1, NaN), known(false, false, true));
    check("NaN left", compares(NaN, 1), known(false, false, true));
    check("-0 and 0", compares(0, -0), known(false, true, false));
    check("-0 and 0 reversed", compares(-0, 0), known(false, true, false));
    check("below", compares(2147483647, 2147483648), known(true, false, false));
    check("above", compares(-2147483648, -2147483648.5), known(false, false, false));
    check("infinity", compares(5, Infinity), known(true, false, false));
    checked += 7;
}
// Other operands at the same sites: their own conversions
let valueOfCalls = 0;
const object = { valueOf() { valueOfCalls++; return 2.5; } };
const others = ["3", "abc", "", object, undefined, null, true, false, 3n, [2], "2.5"];
for (let round = 0; round < rounds; round++) {
    for (const other of others) {
        for (const n of [2, 2.5, 3]) {
            check("other " + String(other) + " vs " + n, compares(other, n), expected(other, n));
            check(n + " vs other " + String(other), compares(n, other), expected(n, other));
            checked += 2;
        }
    }
}
// Every compare with the object converted it: at least once per compare of compares()
check("valueOf calls", valueOfCalls >= rounds * 6 * 8, true);
print("OK " + checked + " mixed compare");
