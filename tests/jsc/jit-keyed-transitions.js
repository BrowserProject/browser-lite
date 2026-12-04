// Keys added by `o[key] = value` in compiled code (docs/jit.md, Fast paths; run.sh runs it with
// and without the JIT, also with the GC every few allocations): the VM's megamorphic cache holds
// transitions, and one that needs a larger butterfly (the 7th key of `{}`, then the 11th, 19th
// ...) runs putReallocatingFromCompiledCode instead of the generic slow path. Fresh objects get
// many keys past their inline capacity, also arrays (a butterfly with elements) and functions;
// frozen, sealed and non-extensible objects must not get them (a TypeError in strict code); a
// setter on the prototype runs instead of a transition, also one added after the transitions were
// cached (the cache's epoch), and objects whose prototype changed; a prototype frozen or made
// read-only for the key after the writes were cached stops them; accessors of other keys on the
// object or its prototype do not. Every value must be readable afterwards, also after GCs. The
// expected values come from Object.keys and plain reads.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 3000;
let checked = 0;
const keys = [];
for (let i = 0; i < 40; i++)
    keys.push("key" + i);

function addKeys(o, count, base) {
    for (let j = 0; j < count; j++)
        o[keys[j]] = base + j;
    return o;
}
function strictAddKeys(o, count, base) {
    "use strict";
    for (let j = 0; j < count; j++)
        o[keys[j]] = base + j;
    return o;
}
function verify(name, o, count, base) {
    const own = Object.keys(o).filter((k) => k.startsWith("key"));
    check(name + " keys", own.length, count);
    for (let j = 0; j < count; j++) {
        check(name + " order", own[j], keys[j]);
        check(name + " value", o[keys[j]], base + j);
    }
    checked++;
}

for (let round = 0; round < rounds; round++) {
    const count = 1 + round % 40;
    // Fresh objects past their inline capacity, values of every kind
    verify("plain", addKeys({}, count, round), count, round);
    const values = addKeys({}, 12, 0.5);
    check("double", values.key11, 11.5);
    // A literal with properties of its own first, a class instance, a function, an array
    verify("literal", addKeys({ a: 1, b: 2, c: 3 }, count, round), count, round);
    verify("instance", addKeys(new (class { constructor() { this.x = 1; } })(), count, round), count, round);
    const f = addKeys(function () {}, count, round);
    verify("function", f, count, round);
    const array = addKeys([1, 2, 3], count, round);
    verify("array", array, count, round);
    check("array elements", array.length + array[0] + array[2], 7);
    array.push(4);
    check("array grown", array[3] + array[keys[count - 1]], 4 + round + count - 1);
    // Strings that are no atoms as keys (made at run time)
    const made = {};
    for (let j = 0; j < count; j++)
        made[("key" + j + "!").slice(0, -1)] = j;
    verify("made keys", made, count, 0);

    // Objects that take no new keys
    const frozen = Object.freeze(addKeys({}, 6, 0));
    addKeys(frozen, 10, 100);
    check("frozen", frozen.key6, undefined);
    check("frozen kept", frozen.key5, 5);
    const sealed = Object.seal(addKeys({}, 6, 0));
    addKeys(sealed, 10, 100);
    check("sealed", sealed.key9, undefined);
    check("sealed written", sealed.key5, 105);
    const closed = Object.preventExtensions(addKeys({}, 7, 0));
    addKeys(closed, 12, 100);
    check("non-extensible", closed.key11, undefined);
    check("non-extensible written", closed.key6, 106);
    let threw = false;
    try {
        strictAddKeys(Object.preventExtensions(addKeys({}, 6, 0)), 10, 0);
    } catch (error) {
        threw = error instanceof TypeError;
    }
    check("strict non-extensible", threw, true);
    verify("strict", strictAddKeys({}, count, round), count, round);
    checked++;
}

// A setter on the prototype for the 8th key: the setter runs, no own property
let setterCalls = 0;
const withSetter = { set key7(value) { setterCalls++; this.seen = value; } };
for (let round = 0; round < rounds; round++) {
    const o = addKeys(Object.create(withSetter), 12, round);
    check("setter own", Object.hasOwn(o, "key7"), false);
    check("setter value", o.seen, round + 7);
    check("setter next", o.key11, round + 11);
}
check("setter calls", setterCalls, rounds);

// A setter added to the prototype after its objects' transitions were cached
const proto = {};
let lateCalls = 0;
for (let round = 0; round < rounds; round++) {
    if (round === rounds / 2)
        Object.defineProperty(proto, "key9", { set(value) { lateCalls++; }, configurable: true });
    const o = addKeys(Object.create(proto), 14, round);
    check("late setter own", Object.hasOwn(o, "key9"), round < rounds / 2);
    check("late setter next", o.key13, round + 13);
}
check("late setter calls", lateCalls, rounds / 2);

// Objects whose prototype changes between their keys
const other = { set key8(value) { this.other = value; } };
for (let round = 0; round < rounds; round++) {
    const o = addKeys({}, 7, round);
    if (round & 1)
        Object.setPrototypeOf(o, other);
    for (let j = 7; j < 12; j++)
        o[keys[j]] = round + j;
    check("changed prototype own", Object.hasOwn(o, "key8"), !(round & 1));
    check("changed prototype setter", o.other, round & 1 ? round + 8 : undefined);
    check("changed prototype next", o.key11, round + 11);
}

// A prototype frozen while it has the key (which does not move the cache's epoch): the objects get
// no own property after that
function putOne(o, key, value) { o[key] = value; }
const frozenLater = { key3: "proto" };
for (let round = 0; round < rounds; round++) {
    if (round === rounds / 2)
        Object.freeze(frozenLater);
    const o = Object.create(frozenLater);
    for (let j = 0; j < 8; j++)
        putOne(o, keys[j], round);
    check("frozen prototype own", Object.hasOwn(o, "key3"), round < rounds / 2);
    check("frozen prototype value", o.key3, round < rounds / 2 ? round : "proto");
    check("frozen prototype next", o.key7, round);
}
// A key made read-only on the prototype, and one added read-only, after the writes were cached
const readOnlyLater = { key2: 0 };
for (let round = 0; round < rounds; round++) {
    if (round === rounds / 2) {
        Object.defineProperty(readOnlyLater, "key2", { writable: false });
        Object.defineProperty(readOnlyLater, "key5", { value: "fixed", writable: false });
    }
    const o = addKeys(Object.create(readOnlyLater), 8, round);
    check("read-only later key2", Object.hasOwn(o, "key2"), round < rounds / 2);
    check("read-only later key5", o.key5, round < rounds / 2 ? round + 5 : "fixed");
    let threw = false;
    try {
        strictAddKeys(Object.create(readOnlyLater), 3, 0);
    } catch (error) {
        threw = error instanceof TypeError;
    }
    check("read-only later strict", threw, round >= rounds / 2);
}
// Objects with accessors of other keys, on themselves and on their class's prototype: the keys are
// added and cached like on plain objects; an accessor of the key itself runs
class WithAccessors {
    get other() { return 1; }
    set other(value) { }
    set key4(value) { this.seen4 = value; }
}
for (let round = 0; round < rounds; round++) {
    const o = addKeys(new WithAccessors(), 12, round);
    check("class setter", o.seen4, round + 4);
    check("class setter own", Object.hasOwn(o, "key4"), false);
    check("class next", o.key11, round + 11);
    const own = { get getter() { return round; }, set key6(value) { this.seen6 = value; } };
    addKeys(own, 10, round);
    check("own setter", own.seen6, round + 6);
    check("own next", own.key9 + own.getter, 2 * round + 9);
}

// A GC between the stores and the reads
for (let round = 0; round < 50; round++) {
    const list = [];
    for (let i = 0; i < 20; i++)
        list.push(addKeys({}, 30, i));
    if (typeof gc === "function")
        gc();
    for (let i = 0; i < 20; i++)
        verify("after gc", list[i], 30, i);
}
print("OK " + checked + " objects");
