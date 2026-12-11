// Reads of host accessors (DOM attributes are such) by name and by key from compiled code: the
// getter of the megamorphic cache's entry called in WASM (docs/jit.md, Fast paths). The shell's test
// objects ($vm, run.sh passes --useDollarVM=1): an accessor that returns its `this` or its realm,
// one that checks the class of its `this`; also inherited, redefined, deleted, of another realm and
// as the property of a primitive's prototype.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const byName = (o) => o.customAccessor;
const realmByName = (o) => o.customAccessorGlobalObject;
const byKey = (o, k) => o[k];
const nodeValue = (o) => o.customGetter2;
function attempt(f, ...values) {
    try {
        return f(...values);
    } catch (e) {
        return e.constructor.name;
    }
}
const shapes = (f) => Array.from({ length: 30 }, (_, i) => Object.assign(f(i), { ["p" + i]: i }));
const own = shapes(() => $vm.createCustomTestGetterSetter());
const prototype = $vm.createCustomTestGetterSetter();
const inherited = shapes(() => Object.create(prototype));
const plain = shapes((i) => ({ customAccessor: i }));
for (let round = 0; round < 300; round++) {
    for (const [i, o] of own.entries()) {
        check("own", byName(o), o);
        check("own by key", byKey(o, "customAccessor"), o);
        check("inherited", byName(inherited[i]), inherited[i]);
        check("inherited by key", byKey(inherited[i], "customAccessor"), inherited[i]);
        check("plain", byName(plain[i]), i);
        check("realm", realmByName(o), globalThis);
        check("realm by key", byKey(inherited[i], "customAccessorGlobalObject"), globalThis);
        check("value", byKey(o, "customValueGlobalObject"), globalThis);
        check("other", byKey(inherited[i], "p" + i), i);
        check("has", "customAccessor" in inherited[i], true);
        check("hasOwn", Object.hasOwn(inherited[i], "customAccessor"), false);
        check("hasOwn of the holder", Object.hasOwn(o, "customAccessor"), true);
    }
}
// The class check of a DOM attribute's getter
const getter = $vm.createDOMJITGetterObject();
const wrong = Object.create(getter);
const expected = attempt(() => Reflect.get(getter, "customGetter2"));
check("class", typeof expected, "number");
for (let round = 0; round < 2000; round++) {
    check("right class", nodeValue(getter), expected);
    check("wrong class", attempt(nodeValue, wrong), "TypeError");
    check("wrong class by key", attempt(byKey, wrong, "customGetter2"), "TypeError");
    check("right class by key", byKey(getter, "customGetter2"), expected);
}
// Another realm's accessor returns that realm
const other = $vm.createGlobalObject();
const otherThis = other.Function("return this")();
const create = other.Function("vm", "return vm.createCustomTestGetterSetter()");
const foreign = shapes(() => Object.create(create(other.$vm)));
for (let round = 0; round < 300; round++) {
    for (const o of foreign) {
        check("foreign realm", realmByName(o), otherThis);
        check("foreign realm by key", byKey(o, "customAccessorGlobalObject"), otherThis);
        check("foreign this", byName(o), o);
    }
}
// As the property of a primitive's prototype: `this` is the primitive
Object.setPrototypeOf(String.prototype, prototype);
for (let round = 0; round < 1000; round++) {
    check("string", typeof byName("text"), "string");
    check("string by key", typeof byKey("text", "customAccessor"), "string");
    check("String object", typeof byKey(Object("text"), "customAccessor"), "object");
}
Object.setPrototypeOf(String.prototype, Object.prototype);
// Redefined and deleted while the sites are warm
Object.defineProperty(prototype, "customAccessor", { configurable: true, get() { return "page's " + Object.keys(this).length; } });
for (const o of inherited) {
    check("redefined", byName(o), "page's 1");
    check("redefined by key", byKey(o, "customAccessor"), "page's 1");
}
delete prototype.customAccessor;
for (const o of inherited) {
    check("deleted", byName(o), undefined);
    check("deleted by key", byKey(o, "customAccessor"), undefined);
}
inherited[0].customAccessor = 5;
check("shadowed", byName(inherited[0]), 5);
print("OK custom getters");
