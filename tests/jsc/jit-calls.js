// Calls in compiled code (docs/jit.md, run with BL_JIT=1): a site that calls many different
// functions, like an obfuscated VM's dispatch (handlers[op](state)), costs about as much as one that
// always calls the same (1.3 to 1.8 times, against 2.3 to 3 times with a cache per site, which
// missed on every call). Results of calls in WASM: jit.js.
const now = typeof preciseTime === "function" ? () => preciseTime() * 1000 : () => Date.now();
const n = 1000000;
const many = [];
for (let k = 0; k < 16; k++)
    many.push(new Function("s", "x", "return (s + x + " + k + ") | 0;"));
const one = many.map(() => many[3]);
function callAll(callees) {
    let s = 0;
    for (let i = 0; i < n; i++)
        s = callees[i & 15](s, i);
    return s;
}
// The fastest of rounds that alternate the two, so a busy machine slows both alike. Over the limit
// it measures again, up to three times: slow code is slow every time (2.07 once in CI, else 1.2 to 1.6)
function compare(name, f, a, twin, twinArgument, limit, attempts = 3) {
    let fastest = Infinity;
    let twinFastest = Infinity;
    for (let round = 0; round < 15; round++) {
        let start = now();
        f(a);
        fastest = Math.min(fastest, now() - start);
        start = now();
        twin(twinArgument);
        twinFastest = Math.min(twinFastest, now() - start);
    }
    const ratio = Math.max(fastest, 0.1) / Math.max(twinFastest, 0.1);
    print(name + ": " + ratio.toFixed(2) + " times its twin");
    if (ratio > limit && attempts > 1)
        return compare(name, f, a, twin, twinArgument, limit, attempts - 1);
    if (ratio > limit)
        throw new Error(name + " takes " + ratio.toFixed(2) + " times the time of its twin (at most " + limit + ")");
}
function expected(addend) {
    let s = 0;
    for (let i = 0; i < n; i++)
        s = (s + i + addend(i)) | 0;
    return s;
}
if (callAll(many) !== expected((i) => i & 15) || callAll(one) !== expected(() => 3))
    throw new Error("wrong result");
compare("many callees at one site", callAll, many, callAll, one, 2);

// Speed of a compiled call (docs/jit.md, Measured): 2 million calls, the fastest of 7 runs, in ns
// per call including the loop around it: one callee, 16 callees at one site, an obfuscated VM's
// dispatch to 8 handlers, three host functions, Function.prototype.call and a bound function
const calls = 2000000;
function add(s, x) { return (s + x) | 0; }
function expectedOf(term) {
    let s = 0;
    for (let i = 0; i < calls; i++)
        s = (s + term(i)) | 0;
    return s;
}
function callOne() {
    let s = 0;
    for (let i = 0; i < calls; i++)
        s = add(s, i);
    return s;
}
function callSixteen() {
    let s = 0;
    for (let i = 0; i < calls; i++)
        s = many[i & 15](s, i);
    return s;
}
const handlers = [];
for (let k = 0; k < 8; k++)
    handlers.push(new Function("state", "state.acc = (state.acc + state.pc * " + (k + 1) + ") | 0; state.pc++;"));
function dispatch() {
    const state = { acc: 0, pc: 0 };
    const program = [0, 3, 1, 7, 2, 5, 4, 6];
    for (let i = 0; i < calls; i++)
        handlers[program[i & 7]](state);
    return state.acc;
}
// Host functions called from compiled code in WASM, like the interpreter calls them
function callMax() {
    let s = 0;
    for (let i = 0; i < calls; i++)
        s = Math.max(s, i);
    return s;
}
function callFromCharCode() {
    let s = 0;
    for (let i = 0; i < calls; i++)
        s = String.fromCharCode(i & 127);
    return s;
}
function callPush() {
    let a = [];
    for (let i = 0; i < calls; i++) {
        if ((i & 1023) === 0)
            a = [];
        a.push(i);
    }
    return a.length;
}
if (callMax() !== calls - 1 || callFromCharCode() !== String.fromCharCode((calls - 1) & 127) || callPush() !== ((calls - 1) & 1023) + 1)
    throw new Error("wrong result of a host function");
// Function.prototype.call as obfuscated code reaches it (f["call"], which the bytecode's shortcut
// for f.call does not catch) to a compiled and a host function, and a bound function: the call
// they forward to in WASM
const callKey = "call";
const base = { base: 1 };
function addThis(x) { return (this.base + x) | 0; }
const charCodeAt = String.prototype.charCodeAt;
const boundAdd = add.bind(null);
function keyedCall() {
    let s = 0;
    for (let i = 0; i < calls; i++)
        s = (s + addThis[callKey](base, i)) | 0;
    return s;
}
function keyedCallHost() {
    let s = 0;
    for (let i = 0; i < calls; i++)
        s = (s + charCodeAt[callKey]("abcdefgh", i & 7)) | 0;
    return s;
}
function callBound() {
    let s = 0;
    for (let i = 0; i < calls; i++)
        s = boundAdd(s, i);
    return s;
}
if (keyedCall() !== expectedOf((i) => (i + 1) | 0) || callBound() !== callOne())
    throw new Error("wrong result of a forwarded call");
// Host functions whose callee is no read by name (by key, from a variable), which the site
// computes by its call link, and a compiled getter that a keyed read calls
const charCodeAtKey = "charCodeAt", pushKey = "push", valueKey = "value";
const fromCharCodeOf = String.fromCharCode;
function keyedCharCodeAt() {
    let s = 0;
    const text = "abcdefgh";
    for (let i = 0; i < calls; i++)
        s = (s + text[charCodeAtKey](i & 7)) | 0;
    return s;
}
function variableFromCharCode() {
    let s = "";
    for (let i = 0; i < calls; i++)
        s = fromCharCodeOf(i & 127);
    return s;
}
function keyedPush() {
    let a = [];
    for (let i = 0; i < calls; i++) {
        if ((i & 1023) === 0)
            a = [];
        a[pushKey](i);
    }
    return a.length;
}
const withGetter = [];
for (let k = 0; k < 4; k++) {
    const o = { get value() { return this.base + 1; } };
    o["pad" + k] = k;
    o.base = k;
    withGetter.push(o);
}
function keyedGetter() {
    let s = 0;
    for (let i = 0; i < calls; i++)
        s = (s + withGetter[i & 3][valueKey]) | 0;
    return s;
}
if (keyedCharCodeAt() !== expectedOf((i) => 97 + (i & 7)) || variableFromCharCode() !== String.fromCharCode((calls - 1) & 127)
    || keyedPush() !== ((calls - 1) & 1023) + 1 || keyedGetter() !== expectedOf((i) => (i & 3) + 1))
    throw new Error("wrong result of a host function by key or a getter");
for (const [name, f] of [["one callee", callOne], ["16 callees at one site", callSixteen], ["a VM of 8 handlers", dispatch],
    ["Math.max(a, b)", callMax], ["String.fromCharCode(x)", callFromCharCode], ["array.push(x)", callPush],
    ["f[\"call\"](t, x)", keyedCall], ["charCodeAt[\"call\"](s, i)", keyedCallHost], ["a bound function", callBound],
    ["s[k](i) of charCodeAt", keyedCharCodeAt], ["fromCharCode(x) from a variable", variableFromCharCode], ["a[k](x) of push", keyedPush],
    ["o[k] of a compiled getter", keyedGetter]]) {
    let fastest = Infinity;
    for (let round = 0; round < 7; round++) {
        const start = now();
        f();
        fastest = Math.min(fastest, now() - start);
    }
    print(name + ": " + (fastest * 1e6 / calls).toFixed(1) + " ns per call");
}
print("OK jit-calls");
