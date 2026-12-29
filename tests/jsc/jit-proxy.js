// Reads and writes of proxies and `in` in compiled code, whose traps run without a VM entry (docs/jit.md,
// Fast paths): by name, by key, by index and of `length`; what a trap gets, traps that are not
// compiled functions, changed and removed traps, no trap, the invariants of the target, revoked
// proxies, exceptions, strict and sloppy writes, a proxy of a proxy, recursion without an end.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
function attempt(f, ...values) {
    try {
        return f(...values);
    } catch (e) {
        return e instanceof Error ? e.constructor.name : e;
    }
}
const rounds = 400;
const byName = (o) => o.a;
const byLength = (o) => o.length;
const byKey = (o, k) => o[k];
const setName = (o, v) => { o.a = v; return v; };
const setKey = (o, k, v) => { o[k] = v; return v; };
const setStrict = (o, v) => { "use strict"; o.a = v; return v; };
const setKeyStrict = (o, k, v) => { "use strict"; o[k] = v; return v; };
const symbol = Symbol("s");

// What the traps get
let last;
const target = { a: 1, b: 2, 5: "five", [symbol]: "symbol", length: 7 };
const handler = {
    get(...values) { last = [this, ...values]; return Reflect.get(...values); },
    set(...values) { last = [this, ...values]; return Reflect.set(values[0], values[1], values[2]); },
};
const proxy = new Proxy(target, handler);
const got = (name, key, ...rest) => {
    check(name + " this", last[0], handler);
    check(name + " target", last[1], target);
    check(name + " key", last[2], key);
    check(name + " key type", typeof last[2], typeof key);
    rest.forEach((value, i) => check(name + " argument " + i, last[3 + i], value));
    check(name + " arguments", last.length, 3 + rest.length);
};
for (let round = 0; round < rounds; round++) {
    check("name", byName(proxy), target.a); got("name", "a", proxy);
    check("length", byLength(proxy), 7); got("length", "length", proxy);
    check("key", byKey(proxy, "b"), 2); got("key", "b", proxy);
    check("made key", byKey(proxy, "mis" + "sing" + round), undefined); got("made key", "missing" + round, proxy);
    check("symbol", byKey(proxy, symbol), "symbol"); got("symbol", symbol, proxy);
    check("index", byKey(proxy, 5), "five"); got("index", "5", proxy);
    check("large index", byKey(proxy, 2147483647), undefined); got("large index", "2147483647", proxy);
    check("negative", byKey(proxy, -1), undefined); got("negative", "-1", proxy);
    check("double", byKey(proxy, 1.5), undefined); got("double", "1.5", proxy);
    setName(proxy, round); got("set name", "a", round, proxy); check("set name", target.a, round);
    setKey(proxy, "b", 2); got("set key", "b", 2, proxy);
    setKey(proxy, 6, round); got("set index", "6", round, proxy); check("set index", target[6], round);
    setKey(proxy, symbol, "symbol"); got("set symbol", symbol, "symbol", proxy);
}

// Traps of every kind: few and many parameters, bound, a proxy, a host function, a class's method
const many = (t, k, r, a, b, c) => [t === target, k, a, b, c].join();
const kinds = [
    [{ get: () => 1 }, 1],
    [{ get(t, k) { return k; } }, "a"],
    [{ get: many }, "true,a,,,"],
    [{ get: function (x, t, k) { return x + k; }.bind(null, "bound ") }, "bound a"],
    [{ get: new Proxy((t, k) => "proxied " + k, {}) }, "proxied a"],
    [{ get: Reflect.get }, target.a],
    [new (class { get(t, k) { return "method " + k; } })(), "method a"],
    [{ get: null }, target.a],
    [{}, target.a],
    [{ get: 1 }, "TypeError"],
    [{ get() { throw "thrown"; } }, "thrown"],
].map(([handler, expected]) => [new Proxy(target, handler), expected]);
for (let round = 0; round < rounds; round++) {
    for (const [i, [proxy, expected]] of kinds.entries()) {
        check("kind " + i, attempt(byName, proxy), expected);
        check("kind " + i + " by key", attempt(byKey, proxy, "a"), expected);
    }
}

// Getters and setters of the target see the proxy, changed handlers count at once
const accessors = { get self() { return this; }, set self(v) { this.set = v; } };
const plain = new Proxy(accessors, {});
const changing = {};
const changed = new Proxy({ a: 0 }, changing);
for (let round = 0; round < rounds; round++) {
    check("getter's this", plain.self, plain);
    plain.self = round;
    check("setter's this", accessors.set, round);
    changing.get = () => round;
    check("changed trap", byName(changed), round);
    delete changing.get;
    check("removed trap", byName(changed), 0);
    Object.prototype.get = () => "inherited";
    check("trap of Object.prototype", byName(changed), "inherited");
    delete Object.prototype.get;
    check("trap gone from Object.prototype", byName(changed), 0);
}

// Invariants, falsy results of set, revoked proxies
const frozen = Object.freeze({ a: 1 });
const lying = new Proxy(frozen, { get: () => 2, set: () => true });
const honest = new Proxy(frozen, { get: () => 1, set: () => false });
const failing = new Proxy({}, { set: () => 0 });
const revocable = Proxy.revocable({ a: 1 }, { get: () => 1, set: () => true });
for (let round = 0; round < rounds; round++) {
    check("get of a frozen property", attempt(byName, lying), "TypeError");
    check("get of a frozen property by key", attempt(byKey, lying, "a"), "TypeError");
    check("set of a frozen property", attempt(setName, lying, 3), "TypeError");
    check("set of a frozen property to its value", attempt(setName, lying, 1), 1);
    check("honest", byName(honest), 1);
    check("refused, sloppy", attempt(setName, failing, 1), 1);
    check("refused, strict", attempt(setStrict, failing, 1), "TypeError");
    check("refused by key, sloppy", attempt(setKey, failing, 3, 1), 1);
    check("refused by key, strict", attempt(setKeyStrict, failing, 3, 1), "TypeError");
    check("strict", attempt(setStrict, proxy, 1), 1);
    if (round === rounds / 2) revocable.revoke();
    check("revoked", attempt(byName, revocable.proxy), round < rounds / 2 ? 1 : "TypeError");
    check("revoked, set", attempt(setName, revocable.proxy, 1), round < rounds / 2 ? 1 : "TypeError");
}

// A proxy of a proxy, traps that read proxies, and one that reads itself without an end
const outer = new Proxy(new Proxy({ a: 3 }, { get: (t, k, r) => Reflect.get(t, k, r) + 1 }), { get: (t, k) => t[k] * 2 });
const endless = new Proxy({}, { get: (t, k, r) => r[k], set(t, k, v, r) { r[k] = v; return true; } });
for (let round = 0; round < rounds; round++)
    check("proxy of a proxy", byName(outer), 8);
for (let round = 0; round < 3; round++) {
    check("endless get", attempt(byName, endless), "RangeError");
    check("endless set", attempt(setName, endless, 1), "RangeError");
}
// `in`: what the trap gets, its result as a boolean, invariants, exceptions
const has = (o, k) => k in o;
const hasName = (o) => "a" in o;
const asking = new Proxy(target, { has(...values) { last = [this, ...values]; return Reflect.has(...values); } });
const always = (value) => new Proxy({ a: 1 }, { has: () => value });
const answers = [[always(1), true], [always(""), false], [always({}), true], [always(undefined), false],
    [new Proxy({ a: 1 }, {}), true], [new Proxy({}, { has: null }), false], [new Proxy({ a: 1 }, { has: 1 }), "TypeError"],
    [new Proxy({}, { has() { throw "thrown"; } }), "thrown"], [new Proxy(frozen, { has: () => false }), "TypeError"],
    [new Proxy(Object.preventExtensions({ a: 1 }), { has: () => false }), "TypeError"],
    [new Proxy(new Proxy({}, { has: (t, k) => k === "a" }), {}), true]];
const revocableHas = Proxy.revocable({}, { has: () => true });
const endlessHas = new Proxy({}, { has: (t, k) => k in endlessHas });
for (let round = 0; round < rounds; round++) {
    for (const key of ["a", symbol, "missing" + round]) {
        check("has", has(asking, key), key !== "missing" + round);
        check("has key", last[2], key); check("has target", last[1], target); check("has arguments", last.length, 3);
    }
    check("has index", has(asking, 5), true); check("has index key", last[2], "5");
    for (const [i, [proxy, expected]] of answers.entries()) {
        check("in " + i, attempt(hasName, proxy), expected);
        check("in by key " + i, attempt(has, proxy, "a"), expected);
    }
    if (round === rounds / 2) revocableHas.revoke();
    check("revoked, in", attempt(has, revocableHas.proxy, "a"), round < rounds / 2 ? true : "TypeError");
}
for (let round = 0; round < 3; round++)
    check("endless in", attempt(has, endlessHas, "a"), "RangeError");

// Traps of class instances (Vue 3): shared by the proxies of all instances with that structure,
// changes on the instance and anywhere on its prototype chain count at once
class Base { get(t, k) { return "base " + k; } has() { return true; } }
class Derived extends Base { set(t, k, v) { t.seen = v; return true; } }
for (let round = 0; round < rounds; round++) {
    const target = { a: 0 };
    const handler = new Derived();
    const proxy = new Proxy(target, handler);
    const other = new Proxy({}, new Derived());
    check("class", byName(proxy), "base a"); check("class in", has(proxy, "b"), true);
    setName(proxy, round); check("class set", target.seen, round);
    Derived.prototype.get = () => "derived";
    check("shadowed on the chain", byName(proxy), "derived"); check("shadowed, other proxy", byName(other), "derived");
    Derived.prototype.get = () => "replaced";
    check("replaced on the chain", byName(proxy), "replaced");
    Derived.prototype.get = undefined;
    check("undefined on the chain", byName(proxy), 0);
    Derived.prototype.get = 1;
    check("no function on the chain", attempt(byName, proxy), "TypeError");
    delete Derived.prototype.get;
    check("chain again", byName(proxy), "base a");
    handler.get = () => "own";
    check("own trap", byName(proxy), "own"); check("own trap, other proxy", byName(other), "base a");
    delete handler.get;
    check("own trap gone", byName(proxy), "base a");
    Object.defineProperty(handler, "get", { get() { return () => this === handler; }, configurable: true });
    check("trap from a getter", byName(proxy), true); check("trap from a getter again", byName(proxy), true);
    Object.setPrototypeOf(handler, { has: () => false });
    check("other prototype", has(proxy, "a"), false);
    Object.setPrototypeOf(handler, null); delete handler.get;
    check("no prototype", byName(proxy), 0); check("no prototype, in", has(proxy, "seen"), true);
    Object.setPrototypeOf(handler, new Proxy({}, { get: (t, k) => k === "get" ? () => "from a proxy" : undefined }));
    check("prototype is a proxy", byName(proxy), "from a proxy"); check("prototype is a proxy again", byName(proxy), "from a proxy");
}
print("OK jit-proxy");
