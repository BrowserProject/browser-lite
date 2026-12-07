// Host functions of another realm called from compiled code (docs/jit.md, Calls) run in their own
// realm, like the interpreter calls them: the constructors of builtins (InternalFunction, not
// JSFunction) give objects with that realm's prototypes, through a plain call, fn.call, a bound
// function, apply and new; JSFunction host functions too. `new` of a function that is no constructor
// throws its TypeError in the callee's realm for host functions and InternalFunctions (their native
// constructor throws) and in the caller's for the rest, like the interpreter. run.sh runs this with
// and without the JIT.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const g = $262.createRealm().global;
const values = [
    [null, g.Object],
    [undefined, g.Object],
    ["text", g.String],
    [42, g.Number],
    [false, g.Boolean],
    [Symbol("s"), g.Symbol],
];

function callIt(f, v) { return f(v); }
function callCall(f, v) { return f.call(null, v); }
function callApply(f, v) { return f.apply(null, [v]); }
function construct(F, v) { return new F(v); }
function callNoArgument(f) { return f(); }

const boundObject = g.Object.bind(null);
// Which realm's TypeError `new F()` throws
function constructError(F) {
    try {
        new F(1);
    } catch (e) {
        if (e instanceof g.TypeError) return "callee";
        if (e instanceof TypeError) return "caller";
        return "other";
    }
    return "constructed";
}
const notConstructors = [
    ["Math.max", g.Math.max, "callee"],
    ["JSON.parse", g.JSON.parse, "callee"],
    ["bound toString", g.Object.prototype.toString.bind(null), "callee"],
    ["Symbol", g.Symbol, "callee"],
    ["BigInt", g.BigInt, "callee"],
    ["Function.prototype", g.Function.prototype, "callee"],
    ["arrow", g.Function("return () => 1")(), "caller"],
    ["method", g.eval("({ m() {} }).m"), "caller"],
    ["generator", g.eval("(function* () {})"), "caller"],
    ["proxy", new g.Proxy(g.Math.max, {}), "caller"],
    ["own Math.max", Math.max, "caller"],
];
for (let i = 0; i < 20000; i++) {
    for (const [value, cls] of values) {
        check("Object(" + String(value) + ")", Object.getPrototypeOf(callIt(g.Object, value)), cls.prototype);
        check("instanceof " + cls.name, callIt(g.Object, value) instanceof cls, true);
        check("Object.call", Object.getPrototypeOf(callCall(g.Object, value)), cls.prototype);
        check("Object.apply", Object.getPrototypeOf(callApply(g.Object, value)), cls.prototype);
        check("bound Object", Object.getPrototypeOf(callIt(boundObject, value)), cls.prototype);
    }
    check("Array(3)", Object.getPrototypeOf(callIt(g.Array, 3)), g.Array.prototype);
    check("new Array(3)", Object.getPrototypeOf(construct(g.Array, 3)), g.Array.prototype);
    check("new Object", Object.getPrototypeOf(construct(g.Object, 1)), g.Number.prototype);
    check("Error()", Object.getPrototypeOf(callIt(g.Error, "m")), g.Error.prototype);
    check("Object()", Object.getPrototypeOf(callNoArgument(g.Object)), g.Object.prototype);
    check("JSON.parse", Object.getPrototypeOf(callIt(g.JSON.parse, "{}")), g.Object.prototype);
    check("Array.from", Object.getPrototypeOf(callCall(g.Array.from, [1])), g.Array.prototype);
    check("own Object", Object.getPrototypeOf(callIt(Object, 1)), Number.prototype);
    if (i % 10 === 0) {
        for (const [name, F, realm] of notConstructors)
            check("new " + name, constructError(F), realm);
    }
}
print("OK host functions run in their realm");
