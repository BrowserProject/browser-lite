// Reads and writes with string keys in compiled code (docs/jit.md, run with BL_JIT=1): a site that
// reads and writes many keys of objects of many shapes, like an obfuscated VM's handler for every
// property access of its program (o[key]), costs a few times an array element's access through the
// VM's megamorphic cache (in the engine 1.1 to 1.2 times; before it every access took the
// interpreter's slow path, 2.3 to 2.9 times). Since an element read of a site that saw only int32
// and contiguous arrays is inline (#646) the elements take less: 1.6 to 1.8 times.
// Results with every kind of key: jit.js.
const now = typeof preciseTime === "function" ? () => preciseTime() * 1000 : () => Date.now();
// The speed part, which run.sh leaves out with the JIT off (argument "correctness")
if (!(typeof arguments !== "undefined" && arguments[0] === "correctness")) {
    const n = 400000;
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
    if (ratio > 2.5)
        throw new Error("keyed reads and writes take " + ratio.toFixed(2) + " times the time of element ones (at most 2.5)");
}

// Then the reads of holes and of indices beyond the length: compiled code gives undefined without
// C++ for an array of an original structure of its realm while no prototype of the chain has an
// indexed property and the realm is not having a bad time. A negative index is a name (found on
// Object.prototype here from the start), an array with a named property of its own has another
// structure, an array of another realm another prototype; then Array.prototype and
// Object.prototype get indexed properties, at last an indexed getter, which makes the realm have a
// bad time: every read must find what the interpreter finds.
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
print("OK jit-keyed, getter " + getterCalls);
