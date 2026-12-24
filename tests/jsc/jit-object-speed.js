// Objects of `{}` and `new F` from compiled code (docs/jit.md, run.sh runs it with BL_JIT=1):
// compiled code takes the cell from the allocator's free list instead of calling the
// interpreter's slow path. Before, `{}` cost 4.6 to 4.7 times two writes of an existing object's
// properties and `new F()` of an empty F 2.8 to 3.1 times a call of a function that returns a
// number; now 1.7 to 1.9 and 1.6 to 1.9 times. `jit-objects.js` checks their results.
var now = typeof preciseTime === "function" ? () => preciseTime() * 1000 : () => Date.now();
// The fastest of 7 rounds of each, the functions taking turns, so a busy machine slows both alike
function fastest(functions, n) {
    const best = functions.map(() => Infinity);
    for (let round = 0; round < 7; round++) {
        functions.forEach((f, i) => {
            const start = now();
            f(n);
            best[i] = Math.min(best[i], now() - start);
        });
    }
    return best;
}
let sink = null;
function empties(n) { let o = null; for (let i = 0; i < n; i++) o = {}; sink = o; }
const target = { a: 0, b: 0 };
function writes(n) { const o = target; for (let i = 0; i < n; i++) { o.a = i; o.b = 2; } sink = o; }
function E() { }
function constructs(n) { let o = null; for (let i = 0; i < n; i++) o = new E(); sink = o; }
// (its try keeps it from being inlined into `calls`, so it stays a call like the construct)
function f() { try { return 1; } catch { return 0; } }
function calls(n) { let o = null; for (let i = 0; i < n; i++) o = f(); sink = o; }
// Compiled before timing
for (let i = 0; i < 300; i++) { empties(100); writes(100); constructs(100); calls(100); }
// Long enough for a clock of whole milliseconds
const n = 5000000;
const [empty, write] = fastest([empties, writes], n);
const [construct, call] = fastest([constructs, calls], n);
const ratios = [empty / write, construct / call];
const limits = [3, 2.4];
const text = ratios.map((r) => r.toFixed(1)).join(" ");
for (let i = 0; i < ratios.length; i++) {
    if (ratios[i] > limits[i])
        throw new Error("too slow: " + text + " (limits " + limits.join(" ") + ")");
}
print("OK " + text);
