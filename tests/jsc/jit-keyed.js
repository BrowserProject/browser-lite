// Reads and writes with string keys in compiled code (docs/jit.md, run with BL_JIT=1): a site that
// reads and writes many keys of objects of many shapes, like an obfuscated VM's handler for every
// property access of its program (o[key]), costs a few times an array element's access through the
// VM's megamorphic cache (in the engine 1.1 to 1.2 times; before it every access took the
// interpreter's slow path, 2.3 to 2.9 times). Since an element read of a site that saw only int32
// and contiguous arrays is inline (#646) the elements take less: 1.6 to 1.8 times, and with the
// faster element code since 2.2 to 2.6 times in the jsc shell (keyed 67 to 77 ms, elements 30 ms
// against 35); the slow path would be about 5 times. The loops run long enough for the shell's
// clock of whole milliseconds.
// Results with every kind of key: jit.js.
const now = typeof preciseTime === "function" ? () => preciseTime() * 1000 : () => Date.now();
// The speed part, which run.sh leaves out with the JIT off (argument "correctness")
if (!(typeof arguments !== "undefined" && arguments[0] === "correctness")) {
    const n = 1200000;
    const names = [];
    for (let k = 0; k < 16; k++)
        names.push("key" + k);
    const objects = [];
    for (let s = 0; s < 8; s++) {
        const o = {};
        for (let k = 0; k < s; k++)
            o["pad" + k] = k;
        for (const name of names)
            o[name] = s;
        objects.push(o);
    }
    const elements = [];
    for (let i = 0; i < 128; i++)
        elements.push(i >> 4);
    function keyed() {
        let s = 0;
        for (let i = 0; i < n; i++) {
            const o = objects[i & 7];
            const k = names[(i >> 3) & 15];
            o[k] = o[k] + 1;
            s += o[k];
        }
        return s;
    }
    function indexed() {
        let s = 0;
        for (let i = 0; i < n; i++) {
            const k = (i & 7) + ((i >> 3) & 15) * 8;
            elements[k] = elements[k] + 1;
            s += elements[k];
        }
        return s;
    }
    // The fastest of rounds that alternate the two, so a busy machine slows both alike
    let fastest = Infinity;
    let twinFastest = Infinity;
    for (let round = 0; round < 15; round++) {
        let start = now();
        keyed();
        fastest = Math.min(fastest, now() - start);
        start = now();
        indexed();
        twinFastest = Math.min(twinFastest, now() - start);
    }
    // Each object and key, and each element, once in 128 iterations
    if (objects[3].key5 !== 3 + 15 * n / 128 || elements[45] !== (45 >> 4) + 15 * n / 128)
        throw new Error("wrong result " + objects[3].key5 + " " + elements[45]);
    const ratio = Math.max(fastest, 0.1) / Math.max(twinFastest, 0.1);
    print("keyed reads and writes: " + ratio.toFixed(2) + " times element reads and writes");
    if (ratio > 3.5)
        throw new Error("keyed reads and writes take " + ratio.toFixed(2) + " times the time of element ones (at most 3.5)");
}

// Then the reads of holes and of indices beyond the length: compiled code gives undefined without
// C++ for an array of an original structure of its realm while no prototype of the chain has an
// indexed property and the realm is not having a bad time. A negative index is a name (found on
// Object.prototype here from the start), an array with a named property of its own has another
// structure, an array of another realm another prototype; then Array.prototype and
// Object.prototype get indexed properties, at last an indexed getter, which makes the realm have a
// bad time: every read must find what the interpreter finds.
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
Object.prototype["-1"] = "minus";
function readAt(a, i) { return a[i]; }
function readContiguous(a, i) { return a[i]; }
const int32s = [1, , 3];
int32s[9] = 10;
const doubles = [1.5, , 3.5];
const contiguous = [{}, , "c"];
const literal = [1, 2, 3];
const named = [1, , 3];
named.extra = true;
const foreign = typeof createGlobalObject === "function" ? createGlobalObject().eval("[1, , 3]") : [1, , 3];
const holey = [int32s, doubles, contiguous, literal, named, foreign];
const indices = [0, 1, 2, 5, 9, 40, 2 ** 31 - 1, -1];
let getterCalls = 0;
// Reflect.get, a host function, is the reference
function expectReads(phase, spot) {
    for (let round = 0; round < 3000; round++) {
        holey.forEach((a, k) => {
            for (const i of indices) {
                const actual = readAt(a, i);
                const expected = Reflect.get(a, i);
                if (actual !== expected && !(Number.isNaN(actual) && Number.isNaN(expected)))
                    throw new Error(phase + ": array " + k + " at " + i + " read " + String(actual) + " instead of " + String(expected));
            }
        });
        for (const i of indices) {
            if (readContiguous(contiguous, i) !== Reflect.get(contiguous, i))
                throw new Error(phase + ": the inline site at " + i + " read " + String(readContiguous(contiguous, i)));
        }
    }
    for (const [a, i, expected] of spot) {
        if (readAt(a, i) !== expected)
            throw new Error(phase + ": " + String(readAt(a, i)) + " instead of " + String(expected) + " at " + i);
    }
}
expectReads("sane chain", [[int32s, 1, undefined], [int32s, 5, undefined], [doubles, 1, undefined], [literal, 40, undefined], [int32s, -1, "minus"], [named, 1, undefined]]);
Array.prototype[1] = "array1";
Object.prototype[40] = "object40";
expectReads("indexed prototypes", [[int32s, 1, "array1"], [doubles, 1, "array1"], [contiguous, 40, "object40"], [literal, 40, "object40"], [int32s, 5, undefined]]);
Object.defineProperty(Object.prototype, 5, { get() { getterCalls++; return "getter5"; }, configurable: true });
expectReads("bad time", [[int32s, 5, "getter5"], [doubles, 5, "getter5"], [literal, 5, "getter5"], [int32s, 1, "array1"]]);
if (getterCalls < 3000)
    throw new Error("the indexed getter ran " + getterCalls + " times");
// `length` by key: a JSArray's in WASM, a typed array's through its realm's getter, and what
// replaces that getter or shadows it
function lengthOf(o) { return o["length"]; }
const lengthKey = ["len", "gth"].join("");
function lengthByMadeKey(o) { return o[lengthKey]; }
const typed = [new Uint8Array(7), new Int32Array(3), new Float64Array(0), new BigInt64Array(2)];
const shadowed = new Uint8Array(4);
Object.defineProperty(shadowed, "length", { value: "own" });
const views = [[1, 2, 3], [], [1.5], ["a", , "c"], new Array(9), ...typed, shadowed, new DataView(new ArrayBuffer(8)), { length: "plain" }, "string", function (a, b) {}];
function expectLengths(phase) {
    for (let round = 0; round < 3000; round++) {
        for (const o of views) {
            const expected = Reflect.get(Object(o), "length");
            if (lengthOf(o) !== expected || lengthByMadeKey(o) !== expected)
                throw new Error(phase + ": length " + String(lengthOf(o)) + " instead of " + String(expected));
        }
    }
}
expectLengths("own getter");
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const original = Object.getOwnPropertyDescriptor(typedArrayPrototype, "length");
let replacedCalls = 0;
Object.defineProperty(typedArrayPrototype, "length", { get() { replacedCalls++; return "replaced"; }, configurable: true });
expectLengths("replaced getter");
if (lengthOf(typed[0]) !== "replaced" || replacedCalls < 3000)
    throw new Error("the replaced getter ran " + replacedCalls + " times");
Object.defineProperty(typedArrayPrototype, "length", original);
expectLengths("getter restored");

// Typed arrays' `length` through JSC's getter in WASM, by key and by name (get_length), while the
// property found is that getter and the view has a fixed length: views of every kind, which then
// change (a buffer detached, resizable buffers resized), and every way a page can put another
// getter or value there. A view of more than 2^31 elements (a double length) needs more than the
// 4 GB of memory a WASM build has, so it is not tested here.
function lengthByName(o) { return o.length; }
// The result or the kind of exception (the getter throws for a receiver that is no typed array)
function attempt(read, o) {
    try {
        return read(o);
    } catch (error) {
        return error instanceof TypeError ? "TypeError" : "other " + error;
    }
}
const detachable = new ArrayBuffer(16);
const resizable = new ArrayBuffer(8, { maxByteLength: 32 });
const growable = new SharedArrayBuffer(8, { maxByteLength: 32 });
const kinds = [
    new Uint8Array(5), new Uint8Array(new ArrayBuffer(16), 4, 8), new Uint8Array(12).subarray(2, 9), new Uint8Array(detachable),
    new Uint8Array(resizable), new Uint8Array(resizable, 0, 4), new Uint8Array(growable), new Int16Array(growable, 0, 2),
    new Float16Array(3), new BigUint64Array(2), new Uint8ClampedArray(1), new Float32Array(new SharedArrayBuffer(16)),
    typeof createGlobalObject === "function" ? createGlobalObject().eval("new Uint8Array(6)") : new Uint8Array(6),
    Object.create(Uint8Array.prototype), new DataView(new ArrayBuffer(4)), shadowed,
];
function expectKinds(phase) {
    for (let round = 0; round < 3000; round++) {
        for (let k = 0; k < kinds.length; k++) {
            const o = kinds[k];
            const expected = attempt((v) => Reflect.get(v, "length"), o);
            const byKey = attempt(lengthOf, o), byMadeKey = attempt(lengthByMadeKey, o), byName = attempt(lengthByName, o);
            if (byKey !== expected || byMadeKey !== expected || byName !== expected)
                throw new Error(phase + ": view " + k + " length " + String(byKey) + ", " + String(byMadeKey) + ", " + String(byName) + " instead of " + String(expected));
        }
    }
}
expectKinds("views");
detachable.transfer();
resizable.resize(24);
growable.grow(16);
expectKinds("detached and resized");
check("detached", lengthByName(kinds[3]), 0);
check("tracking", lengthOf(kinds[4]), 24);
resizable.resize(2);
expectKinds("out of bounds");
check("out of bounds", lengthByName(kinds[5]), 0);
// Another getter on Uint8Array.prototype, which shadows %TypedArray%.prototype's for Uint8Arrays only
let uint8Calls = 0;
Object.defineProperty(Uint8Array.prototype, "length", { get() { uint8Calls++; return "uint8"; }, configurable: true });
expectKinds("Uint8Array.prototype getter");
check("Uint8Array.prototype getter", lengthByName(kinds[0]), "uint8");
check("other types", lengthByName(kinds[8]), 3);
delete Uint8Array.prototype.length;
expectKinds("Uint8Array.prototype getter deleted");
// Another host function as the getter: byteLength's
Object.defineProperty(typedArrayPrototype, "length", { get: Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength").get, configurable: true });
expectKinds("byteLength as length");
check("byteLength as length", lengthByName(kinds[8]), 6);
Object.defineProperty(typedArrayPrototype, "length", original);
expectKinds("restored again");
// On the instance: the same getter (the same result), another getter, a value
Object.defineProperty(kinds[0], "length", { get: original.get });
Object.defineProperty(kinds[1], "length", { get() { return "own getter"; } });
Object.defineProperty(kinds[2], "length", { value: 77 });
expectKinds("own properties");
check("own getter", lengthOf(kinds[1]), "own getter");
check("own value", lengthByName(kinds[2]), 77);
check("own original getter", lengthByMadeKey(kinds[0]), 5);
// The getter on an object that is no typed array throws
const plain = Object.defineProperty({}, "length", { get: original.get });
kinds.push(plain);
expectKinds("plain object");
check("plain object", attempt(lengthByName, plain), "TypeError");
if (uint8Calls < 3000)
    throw new Error("Uint8Array.prototype's getter ran " + uint8Calls + " times");

// Getters that keyed reads (keyedLoad) and reads by name at sites of many shapes
// (megamorphicGetById) find in the VM's megamorphic cache: compiled getters called in WASM, host
// getters through compiledCallHost. Getters that throw, recurse (also until the stack overflows),
// read their arguments, run a GC, make a tail call, are replaced while the loop runs, and
// Error.stack through one: the same as interpreted.
function readKey(o, k) { return o[k]; }
function readValue(o) { return o.value; }
function catchRead(read, o, k) {
    try {
        return read(o, k);
    } catch (error) {
        return error.constructor.name + ": " + error.message;
    }
}
function tailTarget(x) { "use strict"; return "tail " + x; }
const getterProto = {
    get value() { return this.base * 2; },
    get boom() { throw new RangeError("boom " + this.base); },
    get args() { return arguments.length + ":" + typeof arguments[0]; },
    get collect() { if (typeof gc === "function" && this.base % 64 === 0) gc(); return { base: this.base }; },
    get tail() { "use strict"; return tailTarget(this.base); },
    get sum() { return this.next ? this.base + this.next[sumKey] : this.base; },
    get forever() { return this[foreverKey]; },
    get stack() { return new Error("here").stack.split("\n").slice(0, 3).join(";"); },
};
const sumKey = "sum", foreverKey = "forever";
// Objects of 8 shapes, the getters on their prototype and on some of them (Array.from: the
// prototypes have indexed getters by now)
const shaped = Array.from({ length: 8 }, (_, k) => {
    const o = Object.create(getterProto);
    for (let p = 0; p < k; p++)
        o["p" + p] = p;
    o.base = k;
    if (k % 3 === 0)
        Object.defineProperty(o, "value", { get() { return "own " + this.base; } });
    return o;
});
// A list of 40 for the recursion: each one's sum is its base plus the next one's
let list = null;
for (let k = 0; k < 40; k++) {
    const node = Object.create(getterProto);
    node["r" + (k % 6)] = k;
    node.base = k;
    node.next = list;
    list = node;
}
const listSum = 40 * 39 / 2;
const hostGetters = [new Map([[1, 2], [3, 4]]), new Set([1]), new Uint8Array(4).buffer];
const hostKeys = ["size", "size", "byteLength"];
const firstStack = catchRead(readKey, shaped[1], "stack");
function expectGetters(phase) {
    for (let round = 0; round < 3000; round++) {
        const o = shaped[round & 7];
        const expectedValue = o.base % 3 === 0 ? "own " + o.base : o.base * 2;
        check(phase + " keyed value", readKey(o, "value"), expectedValue);
        check(phase + " named value", readValue(o), expectedValue);
        check(phase + " throws", catchRead(readKey, o, "boom"), "RangeError: boom " + o.base);
        check(phase + " arguments", readKey(o, "args"), "0:undefined");
        check(phase + " gc", readKey(o, "collect").base, o.base);
        check(phase + " tail call", readKey(o, "tail"), "tail " + o.base);
        check(phase + " recursion", readKey(list, sumKey), listSum);
        check(phase + " stack", catchRead(readKey, shaped[1], "stack"), firstStack);
        const h = round % 3;
        check(phase + " host getter", readKey(hostGetters[h], hostKeys[h]), [2, 1, 4][h]);
    }
}
expectGetters("getters");
check("stack names the reader", /readKey/.test(firstStack), true);
// Recursion until the stack overflows: a RangeError, and the reads go on after it
for (let k = 0; k < 4; k++) {
    check("overflow", catchRead(readKey, shaped[k], foreverKey).startsWith("RangeError"), true);
    check("after the overflow", readKey(shaped[1], "value"), 2);
}
// The getter replaced on the prototype while the loop runs, then on one object, then back
const valueGetter = Object.getOwnPropertyDescriptor(getterProto, "value");
function readAllWhileReplacing() {
    let result = "";
    for (let round = 0; round < 3000; round++) {
        if (round === 1000)
            Object.defineProperty(getterProto, "value", { get() { return "replaced " + this.base; }, configurable: true });
        if (round === 2000)
            Object.defineProperty(shaped[1], "value", { value: "data", configurable: true });
        const v = readKey(shaped[1], "value");
        if (round === 999 || round === 1000 || round === 1999 || round === 2000)
            result += v + "|";
    }
    return result;
}
check("replaced mid-loop", readAllWhileReplacing(), "2|replaced 1|replaced 1|data|");
Object.defineProperty(getterProto, "value", valueGetter);
delete shaped[1].value;
expectGetters("restored");
print("OK jit-keyed, getter " + getterCalls);
