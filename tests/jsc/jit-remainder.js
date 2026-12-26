// `%` of numbers in WASM (docs/jit.md, Fast paths; run.sh runs it with and without the JIT): a power
// of two divisor and integers below 2^52 are computed there, the rest by fmod in the slow path. Every
// result is that of a function that never compiled, and for integers the one of BigInt.
let seed = 12345;
const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const special = [0, -0, 1, -1, 2, 3, 7, 0.5, 1.5, -2.5, 1e-7, 5e-324, 1e308, Infinity, -Infinity, NaN, 2 ** 31, 2 ** 31 - 1,
    -(2 ** 31), 2 ** 32, 2 ** 32 - 1, 2 ** 52, 2 ** 52 - 1, 2 ** 53, 2 ** 53 - 1, 2 ** 59 + 2 ** 10, 2 ** 63, 2 ** 64, 2 ** 1023,
    134775813 * 4294967295 + 1, 4503599627370495 / 3];
const pairs = [];
for (const x of special) {
    for (const y of special)
        pairs.push([x, y]);
}
for (let i = 0; i < 6000; i++) {
    const x = random() * 2 ** (random() * 66 - 2), y = random() * 2 ** (random() * 56 - 2);
    pairs.push([x, y], [Math.floor(x), Math.floor(y)], [x, 2 ** Math.floor(random() * 64)], [Math.floor(x), Math.max(1, Math.floor(y))]);
    // A quotient right below and at an integer
    const divisor = Math.floor(random() * 2 ** 26) + 1, factor = Math.floor(random() * 2 ** 25) + 1;
    pairs.push([divisor * factor, divisor], [divisor * factor - 1, divisor], [divisor * factor + 1, divisor]);
}
// Interpreted: a function of its own per block of pairs, called too seldom to compile
const cold = [];
for (let i = 0; i < pairs.length; i += 20) {
    const remainder = new Function("x", "y", "return x % y; //" + i);
    for (const [x, y] of pairs.slice(i, i + 20))
        cold.push(remainder(x, y));
}
function remainder(x, y) { return x % y; }
function byPowerOfTwo(x) { return x % 4294967296; }
// The int32 result is one: it indexes, and `| 0` keeps it
function index(x, y, list) { return list[x % y]; }
for (let i = 0; i < 20000; i++) {
    remainder(i + 0.5, 3);
    byPowerOfTwo(i * 1e6);
}
let checked = 0;
for (let round = 0; round < 3; round++) {
    pairs.forEach(([x, y], i) => {
        const value = remainder(x, y);
        if (!Object.is(value, cold[i]))
            throw new Error(x + " % " + y + ": " + value + " instead of " + cold[i]);
        if (Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y > 0 && value !== Number(BigInt(x) % BigInt(y)))
            throw new Error(x + " % " + y + ": " + value + " is not BigInt's");
        checked++;
    });
}
for (let i = 0; i < 20000; i++) {
    const x = i * 134775813 * 97 + 1;
    if (byPowerOfTwo(x) !== Number(BigInt(x) % 4294967296n))
        throw new Error("by 2^32: " + x);
    if (index(4294967296 + (i % 3), 4294967296, ["a", "b", "c"]) !== "abc"[i % 3])
        throw new Error("index " + i);
    checked++;
}
// Objects still convert, with their exceptions
let order = "";
const object = (name, value) => ({ valueOf() { order += name; return value; } });
for (let i = 0; i < 200; i++) {
    order = "";
    if (remainder(object("x", 7.5), object("y", 2)) !== 1.5 || order !== "xy")
        throw new Error("objects " + order);
    let caught = "";
    try { remainder({ valueOf() { throw "stop"; } }, 1); } catch (e) { caught = e; }
    if (caught !== "stop" || remainder("9.5", 2) !== 1.5)
        throw new Error("conversion " + caught);
}
print("OK " + checked + " remainders");
