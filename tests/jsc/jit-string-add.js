// + of a string and an int32 in compiled code: the rope of the string and the int32's decimal string
// (docs/jit.md, Fast paths; run.sh runs it with and without the JIT, also with the GC every few
// allocations): both orders, 0, negative values, the int32 limits, values past the VM's caches of
// numeric strings, empty strings, ropes, 16-bit strings, and the operands that keep their own paths
// (doubles and -0, objects with valueOf and toString, symbols, BigInts, the RangeError beyond the
// maximum length). Expected values are built digit by digit.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 300;
let checked = 0;

function digits(n) {
    if (n === 0)
        return "0";
    let negative = n < 0;
    let rest = negative ? -n : n;
    let out = "";
    while (rest > 0) {
        out = "0123456789"[rest % 10] + out;
        rest = Math.floor(rest / 10);
    }
    return (negative ? "-" : "") + out;
}
function stringFirst(s, n) {
    return s + n;
}
function numberFirst(n, s) {
    return n + s;
}
function keyed(n) {
    return "k" + n;
}

const ints = [0, 1, 9, 10, 99, 1023, 1024, 4096, 65535, 123456789, 2147483647, -1, -10, -1024, -2147483648];
const strings = ["", "a", "abc", "\u00e9t\u00e9", "\u4e2d\u6587", "x".repeat(40)];
for (let round = 0; round < rounds; round++) {
    // Many values through the caches, which drop their strings at collections
    for (let i = 0; i < 40; i++) {
        const n = round * 7919 + i * 104729 - 1000000;
        check("keyed " + n, keyed(n), "k" + digits(n));
        checked++;
    }
    for (const n of ints) {
        for (const s of strings) {
            check("string first " + n, stringFirst(s, n), s + digits(n));
            check("number first " + n, numberFirst(n, s), digits(n) + s);
            checked += 2;
        }
        // A rope as the string
        const rope = stringFirst(strings[2], strings[5]);
        check("rope " + n, stringFirst(rope, n), rope + digits(n));
        check("rope length " + n, stringFirst(rope, n).length, rope.length + digits(n).length);
        checked += 2;
    }
}

// Other operands at the same sites
const symbol = Symbol("s");
let valueOfCalls = 0;
const object = { valueOf() { valueOfCalls++; return 42; }, toString() { return "object"; } };
for (let round = 0; round < rounds; round++) {
    check("double", stringFirst("d", 1.5), "d1.5");
    check("negative zero", stringFirst("z", -0), "z0");
    check("large double", stringFirst("l", 2147483648), "l2147483648");
    check("NaN", numberFirst(NaN, "!"), "NaN!");
    check("object", stringFirst("o", object), "o42");
    check("boolean", stringFirst("b", true), "btrue");
    check("undefined", numberFirst(undefined, "u"), "undefinedu");
    check("bigint", stringFirst("n", 12n), "n12");
    check("numbers", stringFirst(2, 3), 5);
    let name = "none";
    try {
        stringFirst("s", symbol);
    } catch (e) {
        name = e.name;
    }
    check("symbol", name, "TypeError");
    checked += 10;
}
check("valueOf calls", valueOfCalls, rounds);

// Beyond the maximum length a RangeError, also with an int32
{
    let long = "x".repeat(1 << 20);
    let name = "none";
    try {
        for (let i = 0; i < 4096; i++)
            long = stringFirst(long, long) + 1;
    } catch (e) {
        name = e.name;
    }
    check("too long", name, "RangeError");
    checked++;
}
print("OK " + checked + " string add");
