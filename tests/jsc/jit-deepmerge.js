// deepmerge from compiled code (docs/jit.md): its work is Object.keys, hasOwnProperty.call,
// propertyIsEnumerable.call, Object.prototype.toString.call, Array.isArray, concat, `in` and keyed
// reads and writes over objects of many shapes. Its results against a plain twin by its rules,
// with and without the JIT, also with the GC every few allocations; `-- <limit>`: also its time
// against JSON.stringify of the same trees, which is C++.
const symbol = Symbol("key");
function check(name, actual, expected) {
    if (actual !== expected)
        throw new Error(name + ": " + actual + " instead of " + expected);
}

// MIT, Josh Duff, as bundlers minify it
const deepmerge = (() => {
    var t = function (e) { var t, n, i; return !!(t = e) && "object" == typeof t && (n = e, "[object RegExp]" !== (i = Object.prototype.toString.call(n)) && "[object Date]" !== i && n.$$typeof !== r) }, r = "function" == typeof Symbol && Symbol.for ? Symbol.for("react.element") : 60103; function n(e, t) { return !1 !== t.clone && t.isMergeableObject(e) ? s(Array.isArray(e) ? [] : {}, e, t) : e } function i(e, t, r) { return e.concat(t).map(function (e) { return n(e, r) }) } function o(e) { return Object.keys(e).concat(Object.getOwnPropertySymbols ? Object.getOwnPropertySymbols(e).filter(function (t) { return Object.propertyIsEnumerable.call(e, t) }) : []) } function a(e, t) { try { return t in e } catch (e) { return !1 } } function s(e, r, u) { (u = u || {}).arrayMerge = u.arrayMerge || i, u.isMergeableObject = u.isMergeableObject || t, u.cloneUnlessOtherwiseSpecified = n; var c, l, d = Array.isArray(r); return d !== Array.isArray(e) ? n(r, u) : d ? u.arrayMerge(e, r, u) : (l = {}, (c = u).isMergeableObject(e) && o(e).forEach(function (t) { l[t] = n(e[t], c) }), o(r).forEach(function (t) { a(e, t) && !(Object.hasOwnProperty.call(e, t) && Object.propertyIsEnumerable.call(e, t)) || (a(e, t) && c.isMergeableObject(r[t]) ? l[t] = (function (e, t) { if (!t.customMerge) return s; var r = t.customMerge(e); return "function" == typeof r ? r : s })(t, c)(e[t], r[t], c) : l[t] = n(r[t], c)) }), l) }
    return s;
})();
const isPlain = (x) => typeof x === "object" && x !== null && !(x instanceof RegExp) && !(x instanceof Date) && x.$$typeof !== Symbol.for("react.element");
function plainCopy(x) {
    if (!isPlain(x))
        return x;
    return Array.isArray(x) ? x.map(plainCopy) : plainMerge({}, x);
}
function plainMerge(left, right) {
    if (Array.isArray(left) !== Array.isArray(right))
        return plainCopy(right);
    if (Array.isArray(left))
        return [...left, ...right].map(plainCopy);
    const result = {};
    const own = (o) => Reflect.ownKeys(o).filter((k) => Reflect.getOwnPropertyDescriptor(o, k).enumerable);
    const isObject = Object(left) === left;
    for (const k of isPlain(left) ? own(left) : [])
        result[k] = plainCopy(left[k]);
    for (const k of own(right)) {
        if (!isObject || !Reflect.has(left, k))
            result[k] = plainCopy(right[k]);
        else if (Reflect.getOwnPropertyDescriptor(left, k)?.enumerable)
            result[k] = isPlain(right[k]) ? plainMerge(left[k], right[k]) : right[k];
    }
    return result;
}
const description = (x) => {
    if (typeof x !== "object" || x === null)
        return typeof x === "function" ? "function" : String(x);
    if (!isPlain(x))
        return Object.prototype.toString.call(x) + (x.type ?? "");
    return (Array.isArray(x) ? "[" : "{") + Reflect.ownKeys(x).map((k) => String(k) + ":" + description(x[k])).join() + "}";
};
let seed = 7;
const random = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
function tree(depth) {
    const o = {};
    for (let i = 3 + random(9); i > 0; i--) {
        const kind = random(14);
        o["key" + random(40)] = depth && kind < 5 ? tree(depth - 1) : [[1, "a", { v: i }], "s" + i, i, null, undefined, new Date(i), /r/, { $$typeof: Symbol.for("react.element"), type: "e" + i }, i / 2, () => 1][random(10)];
    }
    if (!random(6))
        o[symbol] = { in: i => i };
    if (!random(6))
        Object.defineProperty(o, "hidden", { value: 1, enumerable: false });
    return random(8) ? o : Object.setPrototypeOf(o, { key1: "inherited", key2: {} });
}
for (let round = 0; round < 40; round++) {
    const left = tree(3), right = round % 3 ? tree(3) : Object.assign(tree(1), left);
    const text = description(left) + description(right);
    for (let again = 0; again < 3; again++)
        check("merge " + round, description(deepmerge(left, right)), description(plainMerge(left, right)));
    check("sources " + round, description(left) + description(right), text);
}
if (globalThis.arguments?.[0]) {
    const limit = Number(globalThis.arguments[0]);
    const now = typeof preciseTime === "function" ? () => preciseTime() * 1000 : () => performance.now();
    const pairs = Array.from({ length: 12 }, () => [tree(4), tree(4)]);
    let merging = Infinity, writing = Infinity;
    for (let round = 0; round < 60; round++) {
        const start = now();
        for (const [left, right] of pairs)
            deepmerge(left, right);
        const merged = now();
        for (let times = 0; times < 10; times++) {
            for (const pair of pairs)
                JSON.stringify(pair);
        }
        merging = Math.min(merging, merged - start);
        writing = Math.min(writing, now() - merged);
    }
    const ratio = 10 * merging / writing;
    if (ratio > limit)
        throw new Error("too slow: " + ratio.toFixed(1) + " times JSON.stringify (limit " + limit + ")");
    print("ratio " + ratio.toFixed(1));
}
print("OK deepmerge");
