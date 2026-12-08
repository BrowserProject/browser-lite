// The arrays of Array.prototype.map, filter, slice, splice and concat made in WASM when the source is
// an array of the realm with the original species (new_array_with_species, docs/jit.md, Fast paths;
// run.sh runs it with and without the JIT, also with the GC every few allocations): lengths from 0
// past the inline limit, every indexing type, holes, results the program writes and grows, and
// sources that need the species: subclasses, an own `constructor`, a changed Array[Symbol.species]
// or Array.prototype.constructor, arrays of another realm, proxies and non-arrays. Expected values
// are built without the species methods.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 300;
let checked = 0;

function describe(array) {
    const out = [Array.isArray(array), Object.getPrototypeOf(array) === Array.prototype, array.constructor === Array, array.length];
    for (let i = 0; i < array.length; i++)
        out.push(i in array ? array[i] : "hole");
    return out.join(",");
}
function expected(values, isArray = true) {
    const out = [isArray, true, true, values.length];
    for (let i = 0; i < values.length; i++)
        out.push(i in values ? values[i] : "hole");
    return out.join(",");
}

function mapped(a) {
    return a.map((x) => x);
}
function filtered(a) {
    return a.filter(() => true);
}
function sliced(a) {
    return a.slice(0);
}
function spliced(a) {
    return a.slice().splice(0, a.length);
}

// Lengths and indexing types, results written past their length
const sources = [[], [1], [1, 2, 3], [1.5, 2.5], ["a", {}, null], [1, , 3]];
for (const length of [17, 128, 129, 300]) {
    const ints = [];
    for (let i = 0; i < length; i++)
        ints.push(i);
    sources.push(ints);
}
for (let round = 0; round < rounds; round++) {
    for (const source of sources) {
        // map keeps holes, filter and the others drop or copy them
        const dense = source.filter(() => true);
        check("map " + source.length, describe(mapped(source)), expected(source));
        check("filter " + source.length, describe(filtered(source)), expected(dense));
        check("slice " + source.length, describe(sliced(source)), expected(source));
        check("splice " + source.length, describe(spliced(source)), expected(source));
        const grown = mapped(source);
        grown.push("end");
        grown[grown.length + 2] = 1.5;
        check("grown " + source.length, grown.length, source.length + 4);
        check("grown end " + source.length, grown[source.length], "end");
        checked += 6;
    }
}

// Sources whose species decides the result's kind
class Sub extends Array {}
const sub = Sub.from([1, 2, 3]);
const own = [1, 2, 3];
own.constructor = function Own() {};
own.constructor[Symbol.species] = undefined;
for (let round = 0; round < rounds; round++) {
    check("subclass map", mapped(sub) instanceof Sub, true);
    check("subclass filter", filtered(sub) instanceof Sub, true);
    check("own constructor", describe(mapped(own)), expected([1, 2, 3]));
    check("array-like", describe(Array.prototype.map.call({ length: 2, 0: "x", 1: "y" }, (x) => x)), expected(["x", "y"]));
    checked += 4;
}
// An own constructor whose species makes something else
{
    const special = [1, 2];
    let made = 0;
    special.constructor = { [Symbol.species]: function Species(n) { made++; return { length: n, made: true }; } };
    for (let round = 0; round < rounds; round++) {
        check("own species", mapped(special).made, true);
        checked++;
    }
    check("own species calls", made, rounds);
}
// A proxy around an array: the species read through its traps
{
    let reads = 0;
    const proxy = new Proxy([1, 2, 3], { get(t, k) { if (k === "constructor") reads++; return Reflect.get(t, k); } });
    for (let round = 0; round < rounds; round++) {
        check("proxy", describe(mapped(proxy)), expected([1, 2, 3]));
        checked++;
    }
    check("proxy constructor reads", reads, rounds);
}

// Another realm's arrays: results of that realm's Array
if (typeof createGlobalObject === "function") {
    const other = createGlobalObject();
    const foreign = other.eval("[1, 2, 3]");
    for (let round = 0; round < rounds; round++) {
        const result = mapped(foreign);
        check("other realm", result instanceof other.Array, true);
        check("other realm values", result.join(), "1,2,3");
        checked += 2;
    }
}

// The realm's species changed while the methods run: Array[Symbol.species], then
// Array.prototype.constructor
{
    let made = 0;
    for (let round = 0; round < rounds * 2; round++) {
        if (round === rounds / 2) {
            Object.defineProperty(Array, Symbol.species, { get() { made++; return Sub; }, configurable: true });
        }
        if (round === rounds) {
            Object.defineProperty(Array, Symbol.species, { get() { return Array; }, configurable: true });
            Array.prototype.constructor = function Other() {};
        }
        const result = mapped([1, 2]);
        const kind = round < rounds / 2 ? "Array" : round < rounds ? "Sub" : "Array";
        check("species changed " + round, result instanceof Sub ? "Sub" : Array.isArray(result) ? "Array" : "other", kind);
        checked++;
    }
    check("species getter calls", made, rounds / 2);
}
print("OK " + checked + " species");
