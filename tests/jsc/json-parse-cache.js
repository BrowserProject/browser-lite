// JSON.parse of a string parsed before builds its result from a template of the first result
// (patch 0189): every result must be new and the same as a parse, whatever the realm, its
// prototypes and the GC do in between. Optional argument: how much faster a parse of a string
// seen before must be than one of a new string (default 2).
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}

// Deep comparison by what a script can see: prototypes, own keys in order, descriptors, values
function same(name, a, b, seen = new Set()) {
    if (typeof a !== "object" || a === null) {
        check(name, a, b);
        return;
    }
    if (typeof b !== "object" || b === null)
        throw new Error(name + ": object against " + String(b));
    if (a === b)
        throw new Error(name + ": the same object twice");
    if (seen.has(a) || seen.has(b))
        throw new Error(name + ": an object shared inside a result");
    seen.add(a);
    seen.add(b);
    check(name + " prototype", Object.getPrototypeOf(a), Object.getPrototypeOf(b));
    check(name + " array", Array.isArray(a), Array.isArray(b));
    check(name + " extensible", Object.isExtensible(a), Object.isExtensible(b));
    const ka = Reflect.ownKeys(a), kb = Reflect.ownKeys(b);
    check(name + " keys", ka.join(","), kb.join(","));
    for (const k of ka) {
        const da = Object.getOwnPropertyDescriptor(a, k), db = Object.getOwnPropertyDescriptor(b, k);
        check(name + "." + String(k) + " descriptor", `${da.writable} ${da.enumerable} ${da.configurable}`, `${db.writable} ${db.enumerable} ${db.configurable}`);
        same(name + "." + String(k), da.value, db.value, seen);
    }
}

function gcNow(full) {
    if (full && typeof fullGC === "function")
        fullGC();
    else if (typeof edenGC === "function")
        edenGC();
    else if (typeof gc === "function")
        gc();
}

const pad = "x".repeat(300);
// A config like the one 20min.ch parses for every component: nested objects, arrays of every
// kind of element, strings, numbers, booleans and null
const config = {
    application: "20min", pad, reloadTime: 1200000, ratio: 0.75, negative: -3, zero: -0.5 + 0.5,
    big: 1e300, small: 5e-324, yes: true, no: false, nothing: null,
    address: { street: "Werdstrasse 21", postal: "8004", city: "Zürich", country: "CH" },
    languages: ["de", "fr"], ints: [1, 2, 3, -4], doubles: [1.5, -0.25, 3], mixed: [1, "a", null, true, { k: [] }, []],
    empty: {}, emptyArray: [], nested: { a: { b: { c: { d: [[[{ e: "deep" }]]] } } } },
    escapes: "quote \" backslash \\ newline \n tab \t unicode ☃ 😀",
};
const text = JSON.stringify(config);
const reference = JSON.parse(text);

// Many parses of one string: new objects every time, all equal to the first
for (let i = 0; i < 200; i++) {
    const r = JSON.parse(text);
    same("parse " + i, r, reference);
    check("same object as before", r === reference, false);
    check("nested not shared", r.address === reference.address, false);
    check("array not shared", r.languages === reference.languages, false);
    if (i % 50 === 25)
        gcNow(i % 100 === 25);
}

// A result changed in every way does not change the next one
{
    const r = JSON.parse(text);
    r.application = "changed";
    r.address.city = "Bern";
    r.languages.push("it");
    r.ints[0] = 100;
    r.doubles.length = 0;
    r.mixed[4].k.push(1);
    delete r.nested.a;
    r.added = 1;
    Object.freeze(r.empty);
    Object.setPrototypeOf(r.address, null);
    const next = JSON.parse(text);
    same("after changes", next, reference);
    check("frozen stays apart", Object.isFrozen(next.empty), false);
}

// The same characters in another string (made at run time, 8 and 16 bit) hit as well
{
    const built = text.slice(0, 100) + text.slice(100);
    same("built string", JSON.parse(built), reference);
    same("built string again", JSON.parse(built), reference);
    const wide = JSON.stringify({ snow: "☃".repeat(200), list: ["é", "a"], pad });
    const wideRef = JSON.parse(wide);
    for (let i = 0; i < 5; i++)
        same("16 bit " + i, JSON.parse(wide), wideRef);
    check("16 bit value", JSON.parse(wide).snow.length, 200);
}

// Strings of one length that differ only where the sampled hash does not look
{
    const base = '{"v":"' + "a".repeat(10000) + '"}';
    const other = base.slice(0, 7) + "b" + base.slice(8);
    for (let i = 0; i < 4; i++) {
        check("first of two " + i, JSON.parse(base).v[1], "a");
        check("second of two " + i, JSON.parse(other).v[1], "b");
    }
}

// Duplicate keys (the last wins, at the first's place), numeric keys (indexed, in index order)
// and __proto__ (an own property, not the prototype) behave like a parse
{
    const dup = '{"a":1,"b":2,"a":3,"pad":"' + pad + '"}';
    for (let i = 0; i < 4; i++) {
        const r = JSON.parse(dup);
        check("duplicate value", r.a, 3);
        check("duplicate order", Object.keys(r).join(), "a,b,pad");
    }
    const numeric = '{"b":1,"2":"two","0":"zero","pad":"' + pad + '","1e3":true}';
    for (let i = 0; i < 4; i++) {
        const r = JSON.parse(numeric);
        check("numeric order", Object.keys(r).join(), "0,2,b,pad,1e3");
        check("numeric value", r[2], "two");
    }
    const proto = '{"__proto__":{"evil":1},"pad":"' + pad + '"}';
    for (let i = 0; i < 4; i++) {
        const r = JSON.parse(proto);
        check("__proto__ is own", Object.prototype.hasOwnProperty.call(r, "__proto__"), true);
        check("__proto__ keeps the prototype", Object.getPrototypeOf(r), Object.prototype);
        check("__proto__ value", Object.getOwnPropertyDescriptor(r, "__proto__").value.evil, 1);
        check("no inherited evil", r.evil, undefined);
    }
}

// A reviver sees every value every time and its changes stay in its result
{
    for (let i = 0; i < 4; i++) {
        let calls = 0;
        const r = JSON.parse(text, function (key, value) {
            calls++;
            return key === "application" ? "revived" + i : value;
        });
        check("reviver result", r.application, "revived" + i);
        check("reviver calls", calls > 40, true);
        same("plain after reviver", JSON.parse(text), reference);
    }
    // A reviver that is no function is ignored
    same("reviver not callable", JSON.parse(text, 1), reference);
}

// Deep nesting (deeper than the parser recurses) and wide objects (out-of-line and dictionary
// storage)
{
    const deep = "[".repeat(5000) + '"' + pad + '"' + "]".repeat(5000);
    for (let i = 0; i < 3; i++) {
        let r = JSON.parse(deep), depth = 0;
        while (Array.isArray(r)) {
            check("deep single element", r.length, 1);
            r = r[0];
            depth++;
        }
        check("deep depth", depth, 5000);
        check("deep leaf", r, pad);
    }
    const deepObject = '{"a":'.repeat(3000) + '"' + pad + '"' + "}".repeat(3000);
    for (let i = 0; i < 3; i++) {
        let r = JSON.parse(deepObject), depth = 0;
        while (typeof r === "object") {
            r = r.a;
            depth++;
        }
        check("deep object depth", depth, 3000);
    }
    for (const n of [20, 100, 1000]) {
        const wide = {};
        for (let k = 0; k < n; k++)
            wide["key" + k] = k % 3 ? k : "s" + k;
        const wideText = JSON.stringify(wide);
        const wideRef = JSON.parse(wideText);
        for (let i = 0; i < 3; i++)
            same("wide " + n + " " + i, JSON.parse(wideText), wideRef);
    }
}

// Other realms: each gets objects and arrays of its own prototypes, also alternating
if (typeof createGlobalObject === "function") {
    const realms = [createGlobalObject(), createGlobalObject()];
    for (let i = 0; i < 6; i++) {
        const realm = realms[i % 2];
        const r = realm.JSON.parse(text);
        check("realm object prototype " + i, Object.getPrototypeOf(r), realm.Object.prototype);
        check("realm array prototype " + i, Object.getPrototypeOf(r.languages), realm.Array.prototype);
        check("realm nested prototype " + i, Object.getPrototypeOf(r.nested.a.b.c.d[0]), realm.Array.prototype);
        check("own realm unchanged " + i, Object.getPrototypeOf(JSON.parse(text)), Object.prototype);
        same("realm values " + i, JSON.stringify(r), text);
    }
}

// Speed: a string parsed before at least `limit` times as fast as new strings of its size (before
// the realm has a bad time below)
{
    const limit = Number(typeof arguments !== "undefined" && arguments[0]) || 2;
    const big = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ id: i, name: "item " + i, tags: ["a", "b"], ok: i % 2 === 0, score: i / 3 })) });
    // New strings: each seen once (made before, so the loop measures only the parses)
    const variants = Array.from({ length: 5 * 64 }, (_, i) => big + " ".repeat(i + 1));
    const rounds = 64;
    let best = Infinity, bestNew = Infinity;
    for (let attempt = 0; attempt < 5; attempt++) {
        let t = Date.now();
        for (let i = 0; i < rounds; i++)
            JSON.parse(big);
        best = Math.min(best, Date.now() - t);
        t = Date.now();
        for (let i = 0; i < rounds; i++)
            JSON.parse(variants[attempt * rounds + i]);
        bestNew = Math.min(bestNew, Date.now() - t);
    }
    if (best * limit > bestNew)
        throw new Error("repeated parses " + best + " ms against new strings " + bestNew + " ms, less than " + limit + " times as fast");
    print("repeated " + best + " ms, new " + bestNew + " ms");
}

// Setters on the prototypes are not called: JSON.parse defines own properties. An indexed
// accessor on Array.prototype makes the realm "have a bad time" (every array changes its
// storage), after which the cache steps aside
{
    let called = 0;
    Object.defineProperty(Object.prototype, "application", { set() { called++; }, get() { return "inherited"; }, configurable: true });
    for (let i = 0; i < 3; i++) {
        const r = JSON.parse(text);
        check("own over setter", Object.getOwnPropertyDescriptor(r, "application").value, "20min");
    }
    delete Object.prototype.application;
    check("object setter not called", called, 0);

    const arrays = '{"list":[1,2,3],"words":["a","b"],"pad":"' + pad + '"}';
    for (let i = 0; i < 4; i++)
        check("array before bad time", JSON.parse(arrays).list.join(), "1,2,3");
    Object.defineProperty(Array.prototype, 0, { set() { called++; }, get() { return "proto"; }, configurable: true });
    for (let i = 0; i < 4; i++) {
        const r = JSON.parse(arrays);
        check("array after bad time", r.list.join(), "1,2,3");
        check("own element after bad time", Object.getOwnPropertyDescriptor(r.words, 0).value, "a");
        check("empty array still inherits", [][0], "proto");
        same("config after bad time " + i, JSON.parse(text), reference);
    }
    delete Array.prototype[0];
    check("array setter not called", called, 0);
}

print("OK json-parse-cache");
