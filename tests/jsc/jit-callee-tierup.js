// Callees of compiled code (docs/jit.md, Tier-up and Calls): a function that compiled code calls
// through the general path warms up faster (every few calls count as a fire of its warm-up), and an
// interpreted callee is entered with `this` and the arguments where the caller's bytecode put
// them. run.sh runs this with and without the JIT, also with the GC every few allocations, and
// reads the JIT's log for the compiles of the handlers.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}

// A function that never compiles: dead code beyond the JIT's limit of bytecode (256000 bytes), so
// it stays an interpreted callee however often compiled code calls it
const deadCode = "if (arguments.length === -1) { let s = 0;\n" + "s = (s * 31 + 7) | 0;\n".repeat(7500) + "}\n";
function interpreted(parameters, body, strict) {
    return new Function(...parameters, (strict ? '"use strict";\n' : "") + deadCode + body);
}

// A handler table like an obfuscated VM's, each handler its own script (its own UnlinkedCodeBlock),
// dispatched from a loop that compiles: with the faster warm-up they compile, without it (about 30
// fires of the interpreter's counter each) they stay interpreted
const handlerCount = 200;
const callsPerHandler = 1000;
const handlers = [];
for (let k = 0; k < handlerCount; k++)
    handlers.push(eval("(function h" + k + "(s, x) { return (s * 31 + x + " + k + ") | 0; })"));
function dispatch(table, rounds) {
    let s = 0;
    for (let i = 0; i < rounds; i++)
        s = table[(i * 7) % handlerCount](s, i);
    return s;
}
let expected = 0;
for (let i = 0; i < handlerCount * callsPerHandler; i++)
    expected = (expected * 31 + i + (i * 7) % handlerCount) | 0;
check("handler table", dispatch(handlers, handlerCount * callsPerHandler), expected);

// Arity, `this` and the arguments object of interpreted callees; generators, async functions and
// class constructors called from compiled code
const sloppyThis = interpreted([], 'return typeof this + ":" + arguments.length;');
const strictThis = interpreted([], 'return String(this) + ":" + arguments.length;', true);
const params = interpreted(["a", "b", "c"], "return String(a) + String(b) + String(c) + arguments.length;");
const mapped = interpreted(["a"], 'arguments[0] = "changed"; return a;');
function* generator(a, b) { yield a; yield b; }
async function asyncFunction(a) { return a * 2; }
class Klass { constructor() { this.x = 1; } }
function shapes(i) {
    check("sloppy this", sloppyThis.call(i, 1, 2), "object:2");
    check("sloppy undefined this", sloppyThis(), "object:0");
    check("strict this", strictThis.call(i), String(i) + ":0");
    check("strict undefined this", strictThis(1), "undefined:1");
    check("too few", params(1), "1undefinedundefined1");
    check("too many", params(1, 2, 3, 4, 5), "1235");
    const argument = "kept";
    check("mapped", mapped(argument), "changed");
    check("caller's register", argument, "kept");
    const g = generator(i, i + 1);
    check("generator", g.next().value + g.next().value, 2 * i + 1);
    check("async", asyncFunction(i) instanceof Promise, true);
    let error = null;
    try {
        Klass();
    } catch (e) {
        error = e;
    }
    check("class without new", error instanceof TypeError, true);
    return i;
}
for (let i = 0; i < 3000; i++)
    shapes(i);

// Functions made at run time, called once each from compiled code: no CodeBlock before the call
function fresh(n) {
    let s = 0;
    for (let i = 0; i < n; i++)
        s += new Function("a", "b", "return a * b + " + (i % 5))(i, 2);
    return s;
}
let freshExpected = 0;
for (let i = 0; i < 400; i++)
    freshExpected += i * 2 + (i % 5);
check("fresh functions", fresh(400), freshExpected);

// Exceptions of interpreted callees in try/finally of a compiled caller, errors and other values
const throwsSometimes = interpreted(["x"], 'if (x % 7 === 3) throw new Error("e" + x); if (x % 11 === 5) throw x; return x;');
function catchAll(n) {
    let s = 0;
    let finallies = 0;
    let errors = 0;
    let values = 0;
    for (let i = 0; i < n; i++) {
        try {
            try {
                s += throwsSometimes(i);
            } finally {
                finallies++;
            }
        } catch (e) {
            if (e instanceof Error) {
                errors++;
                s += e.message.length;
            } else {
                values++;
                s -= e;
            }
        }
    }
    return [s, finallies, errors, values].join();
}
let catchExpected = [0, 0, 0, 0];
for (let i = 0; i < 20000; i++) {
    catchExpected[1]++;
    if (i % 7 === 3) {
        catchExpected[2]++;
        catchExpected[0] += ("e" + i).length;
    } else if (i % 11 === 5) {
        catchExpected[3]++;
        catchExpected[0] -= i;
    } else
        catchExpected[0] += i;
}
check("exceptions", catchAll(20000), catchExpected.join());

// Forwarding calls to interpreted targets: Function.prototype.call, bound functions, a tail call of
// strict code
const target = interpreted(["a", "b"], "return (this && this.base || 0) + a + b;");
const bound = target.bind({ base: 100 });
function tailCaller(a) { "use strict"; return target(a, 1); }
function forwarding(i) {
    let s = 0;
    s += target.call({ base: 1 }, i, 2);
    s += target["call"]({ base: 2 }, i, 3);
    s += bound(i, 4);
    s += tailCaller(i);
    return s;
}
let forwardingSum = 0;
let forwardingExpected = 0;
for (let i = 0; i < 5000; i++) {
    forwardingSum += forwarding(i);
    forwardingExpected += (1 + i + 2) + (2 + i + 3) + (100 + i + 4) + (i + 1);
}
check("forwarding calls", forwardingSum, forwardingExpected);

// Getters of keyed reads from the callee table: typed arrays' `length` (a host getter), a compiled
// and an interpreted getter, one that throws, `this` of each
const lengthKey = ["len", "gth"].join("");
const valueKey = ["val", "ue"].join("");
const typedArrays = [new Uint8Array(3), new Int32Array(7), new Float64Array(0), new Uint8Array(new ArrayBuffer(8), 2)];
class Getters {
    constructor(k) { this.k = k; }
    get value() { return this.k * 3; }
}
class SlowGetters {
    constructor(k) { this.k = k; }
}
Object.defineProperty(SlowGetters.prototype, "value", { get: interpreted([], "return this.k * 5;") });
class ThrowingGetter {
    get value() { throw new Error("getter " + valueKey); }
}
const getterObjects = [new Getters(1), new SlowGetters(2), new Getters(3), new ThrowingGetter()];
function readByKey(n) {
    let s = 0;
    let thrown = 0;
    for (let i = 0; i < n; i++) {
        s += typedArrays[i & 3][lengthKey];
        try {
            s += getterObjects[i & 3][valueKey];
        } catch (e) {
            thrown += e.message === "getter value" ? 1 : 1000;
        }
    }
    return s + "/" + thrown;
}
for (let round = 0; round < 5; round++)
    check("getters by key", readByKey(4000), 1000 * (3 + 7 + 0 + 6) + 1000 * (3 + 10 + 9) + "/1000");

// Stack walks through the VM entry of an interpreted callee: Error.stack, Function.caller
const interpretedThrower = interpreted([], 'throw new Error("deep");');
function compiledMiddle() { return interpretedThrower(); }
const whoCalled = interpreted([], "return whoCalled.caller;");
function sloppyOuter() { return whoCalled(); }
for (let i = 0; i < 3000; i++) {
    let stack = "";
    try {
        compiledMiddle();
    } catch (e) {
        stack = e.stack;
    }
    const thrower = stack.indexOf("anonymous");
    const middle = stack.indexOf("compiledMiddle");
    check("Error.stack lists both", thrower >= 0 && middle > thrower, true);
    check("caller", sloppyOuter(), sloppyOuter);
}

// Recursion through interpreted callees until the stack is full: a RangeError, then calls work again
const interpretedDown = interpreted(["n"], "return n === 0 ? 0 : 1 + compiledDown(n - 1);");
function compiledDown(n) { return interpretedDown(n); }
for (let i = 0; i < 200; i++)
    check("recursion", compiledDown(50), 50);
let overflow = null;
try {
    compiledDown(1e7);
} catch (e) {
    overflow = e;
}
check("stack overflow", overflow instanceof RangeError, true);
check("after the overflow", compiledDown(100), 100);
check("handler table again", dispatch(handlers, handlerCount * callsPerHandler), expected);
print("OK callee tier-up");
