// JSON.parse of strings that are ropes (patch 0189): a slice, substring or substr of a longer
// string stays a rope whose text lies in its base, a concatenation one of its parts until read.
// Each parsed many times (the cache makes its template at the second parse, the engine ended
// there) gives what an uncached parse gives, also after the base string and the GC moved on.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}

// Deep comparison by what a script can see: prototypes, own keys in order, descriptors, values
function same(name, a, b) {
    if (typeof a !== "object" || a === null) {
        check(name, a, b);
        return;
    }
    if (typeof b !== "object" || b === null)
        throw new Error(name + ": object against " + String(b));
    if (a === b)
        throw new Error(name + ": the same object twice");
    check(name + " prototype", Object.getPrototypeOf(a), Object.getPrototypeOf(b));
    check(name + " array", Array.isArray(a), Array.isArray(b));
    const ka = Reflect.ownKeys(a), kb = Reflect.ownKeys(b);
    check(name + " keys", ka.join(","), kb.join(","));
    for (const k of ka)
        same(name + "." + String(k), a[k], b[k]);
}

// A reviver that keeps every value takes the uncached path
function uncached(text) {
    return JSON.parse(text, (key, value) => value);
}

function gcNow(full) {
    if (full && typeof fullGC === "function")
        fullGC();
    else if (typeof edenGC === "function")
        edenGC();
    else if (typeof gc === "function")
        gc();
}

const obj = { items: [] };
for (let i = 0; i < 40; i++)
    obj.items.push({ id: i, name: "item" + i, ok: i % 2 === 0, score: i / 4 });
const json = JSON.stringify(obj);
const wideJson = JSON.stringify({ snow: "\u2603".repeat(150), list: ["\u00e9", "a", 1.5], items: obj.items.slice(0, 10) });

// Each maker returns a new rope of the text: called for every parse, so every parse sees a string
// it has not resolved yet
function makers(text) {
    const wrapped = "[" + text + "]";
    wrapped.charCodeAt(0); // resolved: slices of it are substring ropes
    const padded = " ".repeat(5000) + text + "x".repeat(5000);
    padded.charCodeAt(0);
    const half = text.length >> 1;
    return {
        slice: () => wrapped.slice(1, -1),
        substring: () => wrapped.substring(1, wrapped.length - 1),
        substr: () => wrapped.substr(1, wrapped.length - 2),
        "slice of a large base": () => padded.slice(5000, 5000 + text.length),
        concatenation: () => text.slice(0, half) + text.slice(half),
        "concatenation of three": () => text.slice(0, 10) + text.slice(10, half) + text.slice(half),
        "slice of a concatenation": () => ("[" + text + "]").slice(1, -1),
    };
}

function parseAll(label, text) {
    const reference = uncached(text);
    for (const [kind, make] of Object.entries(makers(text))) {
        for (let i = 0; i < 6; i++) {
            const s = make();
            check(label + " " + kind + " length", s.length, text.length);
            const r = JSON.parse(s);
            same(label + " " + kind + " " + i, r, reference);
            same(label + " " + kind + " " + i + " uncached", uncached(s), reference);
            if (i === 3)
                gcNow(kind.length % 2 === 0);
        }
    }
    // Alternating kinds of the same text, and the plain string between them
    const all = Object.values(makers(text));
    for (let i = 0; i < 20; i++) {
        same(label + " alternating " + i, JSON.parse(all[i % all.length]()), reference);
        same(label + " plain " + i, JSON.parse(text), reference);
    }
}

parseAll("8 bit", json);
parseAll("16 bit", wideJson);

// Hot: in a function that the JIT compiles, the same slices many times
function hot(make, n) {
    let sum = 0;
    for (let i = 0; i < n; i++)
        sum += JSON.parse(make()).items.length;
    return sum;
}
{
    const m = makers(json);
    for (let round = 0; round < 20; round++) {
        check("hot slice " + round, hot(m.slice, 30), 30 * 40);
        check("hot substring " + round, hot(m.substring, 30), 30 * 40);
    }
}

// A substring whose base goes away: the cached text must not depend on it
{
    let base = "[" + json + "]";
    base.charCodeAt(0);
    let s = base.slice(1, -1);
    const reference = uncached(json);
    same("before the base goes", JSON.parse(s), reference);
    same("second parse", JSON.parse(s), reference);
    base = null;
    s = null;
    gcNow(false);
    gcNow(false);
    for (let i = 0; i < 4; i++)
        same("after the base went " + i, JSON.parse(json), reference);
}

// Invalid JSON in a substring throws the same error every time
{
    const bad = ("[" + json.slice(0, -1) + "]").slice(1, -1);
    for (let i = 0; i < 4; i++) {
        let error = null;
        try {
            JSON.parse(bad);
        } catch (e) {
            error = e;
        }
        check("invalid substring " + i, error instanceof SyntaxError, true);
    }
}

print("OK json-parse-cache-ropes");
