// Both branches use the same boolean conversion, including objects with a
// throwing primitive conversion and even nonzero int32 values (patch 0570).
function branches(x, y) {
    let result = 0;
    if (x)
        result += 1;
    if (!y)
        result += 2;
    return result;
}

const values = [0, 2, -2, 0x7fffffff, -2147483648, true, false, null, undefined, -0,
    NaN, Infinity, -1.25, "", "0", 0n, -1n, Symbol(), [], function () {}, new Boolean(false),
    { [Symbol.toPrimitive]() { throw new Error("coerced object"); } }];
for (let i = 0; i < 50000; ++i) {
    const x = values[i % values.length];
    const y = values[(i >> 5) % values.length];
    if (branches(x, y) !== Number(Boolean(x)) + 2 * Number(!Boolean(y)))
        throw new Error("branch " + i);
}

function loop(a, b, c, d) {
    let n = 0;
    for (let i = 0; i < 200000; ++i) {
        if (a) ++n;
        if (!b) ++n;
        if (c) ++n;
        if (!d) ++n;
    }
    if (n !== 800000)
        throw new Error("branch count " + n);
}

function elapsed(a, b, c, d) {
    const start = preciseTime();
    loop(a, b, c, d);
    return preciseTime() - start;
}
if (typeof arguments !== "undefined" && arguments.length) {
    let mixed = Infinity, bool = Infinity;
    const object = {};
    for (let i = 0; i < 10; ++i) {
        mixed = Math.min(mixed, elapsed(object, undefined, -2, null));
        bool = Math.min(bool, elapsed(true, false, true, false));
    }
    const ratio = mixed / bool;
    print("mixed branches / boolean branches " + ratio.toFixed(2));
    if (!(ratio < Number(arguments[0])))
        throw new Error("slow mixed branches");
}
print("OK branches");
