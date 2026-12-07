// `instanceof` of an ordinary constructor against a comparison in the same loop, fastest of 7
// alternating rounds (run.sh gives the limit): its caches hold Function.prototype's
// Symbol.hasInstance (patch 0187), so interpreted it costs about 1.5 times the comparison instead of
// 2.6 to 2.8, compiled (docs/jit.md) about 1.8 times instead of 6 to 9 through the slow path. The
// shell's clock counts whole milliseconds, so the comparison runs about 30 ms (a CI runner measured
// 3.67 times with 10 ms).
const limit = Number(globalThis.arguments?.[0] ?? 3);
const now = typeof preciseTime === "function" ? () => preciseTime() * 1000 : () => Date.now();
function P(a) {
    this.a = a;
}
const list = [];
for (let i = 0; i < 1024; i++)
    list.push(new P(i));
const n = 3000000;
function instance() {
    let c = 0;
    for (let i = 0; i < n; i++) {
        if (list[i & 1023] instanceof P)
            c++;
    }
    return c;
}
function plain() {
    let c = 0;
    for (let i = 0; i < n; i++) {
        if (list[i & 1023] !== null)
            c++;
    }
    return c;
}
if (instance() !== n || plain() !== n)
    throw new Error("wrong count");
let fastest = Infinity;
let fastestPlain = Infinity;
for (let round = 0; round < 7; round++) {
    let start = now();
    instance();
    fastest = Math.min(fastest, now() - start);
    start = now();
    plain();
    fastestPlain = Math.min(fastestPlain, now() - start);
}
const ratio = fastest / Math.max(fastestPlain, 0.1);
print("instanceof: " + ratio.toFixed(2) + " times a comparison");
if (ratio > limit)
    throw new Error("instanceof is " + ratio.toFixed(1) + " times a comparison (at most " + limit + ")");
print("OK instanceof-speed");
