// `instanceof` in compiled code, which takes the interpreter's cached path in WASM and leaves the
// rest to C++ (docs/jit.md; run.sh runs it with and without the JIT, and with the GC collecting
// every few allocations). Every result, exception and side effect must be the interpreter's:
// against Function.prototype[Symbol.hasInstance] (which takes no instanceof) and counted calls of
// getters, traps and custom Symbol.hasInstance (`same` evaluates every case twice, as a value and
// as a jump), also when they change after the code compiled.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const ordinary = Function.prototype[Symbol.hasInstance];
const rounds = 3000;
let checked = 0;
function isA(v, C) { return v instanceof C; }
function jumpIsA(v, C) { if (v instanceof C) return 1; return 0; }
// The error's constructor name, or the result
function attempt(v, C) {
    try {
        return isA(v, C);
    } catch (e) {
        return e.constructor.name;
    }
}
function same(name, v, C, expected) {
    check(name, attempt(v, C), expected);
    if (typeof expected === "boolean")
        check(name + " (jump)", jumpIsA(v, C), +expected);
    ++checked;
}

class A {}
class B extends A {}
function F() {}
const objects = [new A(), new B(), new F(), {}, [], Object.create(null), Object.create(B.prototype), function () {}, new Date(0)];
const constructors = [A, B, F, Object, Array, Function, Date];
const primitives = [0, 1.5, "s", true, null, undefined, Symbol("p"), 10n];

// Ordinary cases against the reference
for (let round = 0; round < rounds; round++) {
    for (const C of constructors) {
        for (const v of objects)
            same("object", v, C, ordinary.call(C, v));
        for (const v of primitives)
            same("primitive", v, C, false);
    }
}

// A right-hand side that is no object: TypeError, also for a primitive left
for (let round = 0; round < rounds; round++) {
    for (const C of [5, "F", undefined, null, true, Symbol("c"), 3n]) {
        same("no object", {}, C, "TypeError");
        same("no object, primitive left", 1, C, "TypeError");
    }
    // Not callable and no Symbol.hasInstance
    same("plain object", {}, {}, "TypeError");
    same("null prototype object", {}, Object.create(null), "TypeError");
}

// A prototype that is no object: TypeError for an object on the left, false for a primitive
function NoPrototype() {}
NoPrototype.prototype = 3;
const arrow = () => {};
for (let round = 0; round < rounds; round++) {
    same("prototype 3", {}, NoPrototype, "TypeError");
    same("prototype 3, primitive left", 1, NoPrototype, false);
    // An arrow function has no prototype: undefined
    same("arrow", {}, arrow, "TypeError");
    same("arrow, primitive left", "s", arrow, false);
}

// The prototype replaced and the value's prototype changed after the code compiled
function Changing() {}
const instance = new Changing();
for (let round = 0; round < rounds; round++) {
    if (round === rounds / 3)
        Changing.prototype = {};
    if (round === (2 * rounds) / 3)
        Object.setPrototypeOf(instance, Changing.prototype);
    same("replaced prototype", instance, Changing, round < rounds / 3 || round >= (2 * rounds) / 3);
    same("set prototype of A's instance", objects[0], Changing, false);
}
const moving = new A();
for (let round = 0; round < rounds; round++) {
    Object.setPrototypeOf(moving, round & 1 ? B.prototype : A.prototype);
    same("moving A", moving, A, true);
    same("moving B", moving, B, (round & 1) === 1);
}

// A custom Symbol.hasInstance defined after the code compiled, on the constructor and on its
// parent, and a getter of it: called every time, with the constructor as this
class Custom {}
class CustomChild extends Custom {}
let hasInstanceCalls = 0;
for (let round = 0; round < rounds; round++) {
    if (round === rounds / 2) {
        Object.defineProperty(Custom, Symbol.hasInstance, {
            value(v) {
                ++hasInstanceCalls;
                check("this of Symbol.hasInstance", this === Custom || this === CustomChild, true);
                return v === 42;
            },
        });
    }
    const custom = round >= rounds / 2;
    same("custom", 42, Custom, custom);
    same("custom child", 42, CustomChild, custom);
    same("custom object", new Custom(), Custom, !custom);
}
check("Symbol.hasInstance calls", hasInstanceCalls, 6 * (rounds / 2));
let getterCalls = 0;
const withGetter = function () {};
Object.defineProperty(withGetter, Symbol.hasInstance, {
    get() {
        ++getterCalls;
        return ordinary;
    },
});
for (let round = 0; round < rounds; round++)
    same("Symbol.hasInstance getter", new withGetter(), withGetter, true);
check("Symbol.hasInstance getter calls", getterCalls, 2 * rounds);

// A getter of prototype (an arrow function's, which has no own one): called only for objects
let prototypeCalls = 0;
const lazy = () => {};
Object.defineProperty(lazy, "prototype", {
    get() {
        ++prototypeCalls;
        return A.prototype;
    },
});
for (let round = 0; round < rounds; round++) {
    same("prototype getter", new B(), lazy, true);
    same("prototype getter, other object", {}, lazy, false);
    same("prototype getter, primitive", 1, lazy, false);
}
check("prototype getter calls", prototypeCalls, 4 * rounds);

// A Proxy in the value's prototype chain, as the value and as the constructor: traps run every time
let trapCalls = 0;
const proxy = new Proxy({}, {
    getPrototypeOf() {
        ++trapCalls;
        return A.prototype;
    },
});
const behindProxy = Object.create(proxy);
let getTrapCalls = 0;
const proxyConstructor = new Proxy(A, {
    get(target, key) {
        ++getTrapCalls;
        return Reflect.get(target, key);
    },
});
for (let round = 0; round < rounds; round++) {
    same("proxy in the chain", behindProxy, A, true);
    same("proxy as value", proxy, A, true);
    same("proxy in the chain, other constructor", behindProxy, B, false);
    same("proxy constructor", new A(), proxyConstructor, true);
}
check("getPrototypeOf trap calls", trapCalls, 6 * rounds);
check("get trap calls", getTrapCalls, 4 * rounds);

// Bound functions as constructors: the target's prototype
const BoundA = A.bind(null);
const BoundBoundB = B.bind(null).bind(null);
for (let round = 0; round < rounds; round++) {
    same("bound", new B(), BoundA, true);
    same("bound twice", new A(), BoundBoundB, false);
    same("bound twice, instance", new B(), BoundBoundB, true);
    same("bound, primitive", 1, BoundA, false);
}

// Chains around the walk's limit of 64 links and beyond
function chain(length, base) {
    let object = Object.create(base);
    for (let i = 1; i < length; i++)
        object = Object.create(object);
    return object;
}
const lengths = [1, 2, 62, 63, 64, 65, 66, 100, 300];
const chains = lengths.map((n) => chain(n, A.prototype));
for (let round = 0; round < rounds / 10; round++) {
    for (let i = 0; i < chains.length; i++) {
        same("chain of " + lengths[i], chains[i], A, true);
        same("chain of " + lengths[i] + ", not B", chains[i], B, false);
        same("chain of " + lengths[i] + ", Object", chains[i], Object, true);
    }
}

// Constructors made by a factory share their code, so their instances have poly proto structures
function factory() {
    return function Made() {
        this.x = 1;
    };
}
const made = [];
for (let i = 0; i < 20; i++)
    made.push(factory());
const madeInstances = made.map((M) => new M());
for (let round = 0; round < rounds / 10; round++) {
    for (let i = 0; i < made.length; i++) {
        same("poly proto, own", madeInstances[i], made[i], true);
        same("poly proto, other", madeInstances[i], made[(i + 1) % made.length], false);
        same("poly proto, Object", madeInstances[i], Object, true);
    }
}

// Functions and instances of another realm: its Function.prototype[Symbol.hasInstance]
if (typeof createGlobalObject === "function") {
    const other = createGlobalObject();
    const otherArray = new other.Array();
    for (let round = 0; round < rounds; round++) {
        same("other realm's array, our Array", otherArray, Array, false);
        same("other realm's array, its Array", otherArray, other.Array, true);
        same("our array, other Array", [], other.Array, false);
        same("other realm's Object", {}, other.Object, false);
    }
}

// The GC between runs: compiled code reads its caches again
for (let pass = 0; pass < 3; pass++) {
    if (typeof gc === "function")
        gc();
    const fresh = [];
    for (let i = 0; i < 200; i++)
        fresh.push(i & 1 ? new B() : new A());
    for (let round = 0; round < rounds / 10; round++) {
        for (let i = 0; i < fresh.length; i++) {
            same("after GC, A", fresh[i], A, true);
            same("after GC, B", fresh[i], B, (i & 1) === 1);
        }
    }
}
print("OK " + checked + " instanceof");
