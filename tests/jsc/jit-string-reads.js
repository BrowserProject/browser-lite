// Reads of a primitive string by a computed key in compiled code (docs/jit.md, Fast paths; run.sh
// runs it with and without the JIT): a character at an int32 index within the length up to 0xFF
// is the VM's string of it; `length` is the string's; any other name but an index is read from
// the realm's String.prototype through the VM's megamorphic cache. Getters there or on
// Object.prototype get the string as this, a proxy on the chain answers with the string as the
// receiver, changed and deleted methods and prototypes are seen at once, a function of another
// realm reads that realm's String.prototype.
function check(name, actual, expected) {
    if (!Object.is(actual, expected))
        throw new Error(name + ": " + String(actual) + " instead of " + String(expected));
}
const rounds = 300;
let checked = 0;

// A flat string of the text made at run time (no atom), a rope and a substring of it
function flat(text) {
    const s = text.slice(0, text.length - 1) + text[text.length - 1];
    s.charCodeAt(0);
    return s;
}
function rope(text) {
    const half = text.length >> 1;
    return text.slice(0, half) + text.slice(half);
}
function read(s, key) { return s[key]; }

// Characters: 8-bit, Latin-1 above 0x7F, 16-bit up to 0xFF and above, ropes, substrings, every
// index around the length
const texts = ["hello", "h\u00e9llo\u00ff", "\u0100\u20ac\u00e9", "a", ""];
const strings = [];
for (const text of texts) {
    strings.push(text);
    if (text.length) {
        strings.push(flat(text), rope(text), ("<" + text + ">").substr(1, text.length));
        strings.push(flat(("\u0100" + text).slice(1)));
    }
}
for (let round = 0; round < rounds; round++) {
    for (const s of strings) {
        for (const i of [-1, 0, 1, s.length - 1, s.length, s.length + 1, 0x7fffffff]) {
            check("character " + i + " of " + JSON.stringify(s), read(s, i), i >= 0 && i < s.length ? s.charAt(i) : undefined);
            checked++;
        }
        check("index as a name", read(s, "0"), s.length ? s.charAt(0) : undefined);
        check("index 1.0", read(s, 2 / 2), s.length > 1 ? s.charAt(1) : undefined);
        checked += 2;
    }
}

// `length` with the atom and with keys of its text made at run time, of strings and ropes
const lengthKeys = ["length", flat("length"), rope("length")];
for (let round = 0; round < rounds; round++) {
    for (const s of strings) {
        for (const key of lengthKeys) {
            check("length of " + JSON.stringify(s), read(s, key), s.length);
            checked++;
        }
    }
    check("length of a new rope", read(rope("abcdef" + round), "length"), 6 + String(round).length);
    checked++;
}

// Methods and other names of String.prototype and Object.prototype, absent names, symbols
const methodKeys = ["charCodeAt", flat("charCodeAt"), rope("charCodeAt"), "indexOf", "slice", "toString", "constructor", "hasOwnProperty"];
for (let round = 0; round < rounds; round++) {
    for (const s of ["abc", flat("abc"), rope("abcdef"), "\u0100x"]) {
        for (const key of methodKeys)
            check(String(key), read(s, key), String.prototype[key]);
        check("call", read(s, "charCodeAt").call(s, 1), s.charCodeAt(1));
        check("absent", read(s, "notThere"), undefined);
        check("__proto__", read(s, "__proto__"), String.prototype);
        check("symbol", read(s, Symbol.iterator), String.prototype[Symbol.iterator]);
        check("absent symbol", read(s, Symbol.unscopables), undefined);
        checked += methodKeys.length + 5;
    }
}

// Changes of String.prototype and Object.prototype: added, replaced and deleted properties,
// getters (strict code gets the string itself as this), another prototype, a proxy on the chain
for (let round = 0; round < rounds; round++) {
    const s = round & 1 ? "text" : flat("text");
    check("not yet", read(s, "added"), undefined);
    String.prototype.added = round;
    check("added", read(s, "added"), round);
    String.prototype.added = "again";
    check("replaced", read(s, "added"), "again");
    delete String.prototype.added;
    check("deleted", read(s, "added"), undefined);
    Object.prototype.inherited = round;
    check("from Object.prototype", read(s, "inherited"), round);
    delete Object.prototype.inherited;
    check("deleted from Object.prototype", read(s, "inherited"), undefined);

    const slice = String.prototype.slice;
    String.prototype.slice = function () { return "mine"; };
    check("method replaced", read(s, "slice").call(s), "mine");
    String.prototype.slice = slice;
    check("method restored", read(s, "slice"), slice);

    Object.defineProperty(String.prototype, "self", { get() { "use strict"; return this; }, configurable: true });
    check("strict getter", read(s, "self"), s);
    Object.defineProperty(String.prototype, "self", { get() { return typeof this; }, configurable: true });
    check("sloppy getter", read(s, "self"), "object");
    delete String.prototype.self;
    Object.defineProperty(Object.prototype, "inheritedSelf", { get() { "use strict"; return this; }, configurable: true });
    check("getter on Object.prototype", read(s, "inheritedSelf"), s);
    delete Object.prototype.inheritedSelf;
    check("getter deleted", read(s, "inheritedSelf"), undefined);

    Object.setPrototypeOf(String.prototype, Object.assign(Object.create(null), { onTheNewPrototype: round }));
    check("another prototype", read(s, "onTheNewPrototype"), round);
    check("Object.prototype left the chain", read(s, "hasOwnProperty"), undefined);
    Object.setPrototypeOf(String.prototype, new Proxy({}, { get(target, key, receiver) { return typeof key === "string" ? key + " of " + receiver : undefined; } }));
    check("proxy", read(s, "asked"), "asked of text");
    Object.setPrototypeOf(String.prototype, Object.prototype);
    check("prototype restored", read(s, "hasOwnProperty"), Object.prototype.hasOwnProperty);
    check("absent again", read(s, "asked"), undefined);
    checked += 19;
}

// A function of another realm reads that realm's String.prototype
if (typeof createGlobalObject === "function") {
    const other = createGlobalObject();
    const otherRead = other.Function("s", "key", "return s[key];");
    String.prototype.realm = "this one";
    other.String.prototype.realm = "the other";
    for (let round = 0; round < rounds; round++) {
        const s = round & 1 ? "abc" : flat("abc");
        check("this realm", read(s, "realm"), "this one");
        check("the other realm", otherRead(s, "realm"), "the other");
        check("the other realm's method", otherRead(s, "slice"), other.String.prototype.slice);
        check("this realm's method", read(s, "slice"), String.prototype.slice);
        check("the other realm's length", otherRead(s, "length"), 3);
        checked += 5;
    }
    delete String.prototype.realm;
}
print("OK " + checked + " checks");
