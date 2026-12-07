// The compiled code of a large function stays small (docs/jit.md, run with BL_JIT=2, run.sh checks
// the module's size in the JIT's log). An obfuscated VM (Cloudflare's Turnstile) is one function of
// about 50 KB of bytecode whose instructions are mostly reads and writes of global variables,
// closure variables and elements; with their fast paths inline at every site its module was 30 to
// 40 times its bytecode and ran little faster than the interpreter, its code too large for the
// processor's instruction caches (#630). The fast paths of these instructions are functions of the
// module now, called from every site.
var cases = [];
for (var i = 0; i < 200; i++)
    cases.push("case " + i + ": s = (s ^ (g" + (i % 8) + " || (g" + (i % 8) + " = " + (i + 1) + "))) + c" + (i % 4)
        + " + table[s & 7] + names[keys[s & 3]]; table[pc & 7] = s & 255; done" + (i % 8) + " = s; break;");
var source = "var c0 = 1, c1 = 2, c2 = 3, c3 = 4;\n"
    + "return function vmDispatch(steps) {\n"
    + "  var s = 1, pc = 0;\n"
    + "  for (var q = 0; q < steps; q++) {\n"
    + "    pc = (pc * 31 + 7) % 200;\n"
    + "    switch (pc) {\n" + cases.join("\n") + "\n    }\n"
    + "    s = s & 1023;\n"
    + "  }\n"
    + "  return s;\n"
    + "};";
var table = [1, 2, 3, 4, 5, 6, 7, 8], names = { p0: 1, p1: 2, p2: 3, p3: 4 }, keys = ["p0", "p1", "p2", "p3"];
// Globals the VM's code creates by assignment, like an obfuscator's string cache
for (var k = 0; k < 8; k++) {
    globalThis["g" + k] = 0;
    globalThis["done" + k] = 0;
}
var vmDispatch = new Function(source)();
// Bytes per statement: the same dispatch with 1 and with 5 copies of a statement in each of its 200
// cases (run.sh reads both modules' sizes). Arithmetic, comparisons and conditions beyond int32 run
// out of line: inline, `if (s) t = u` was about 260 bytes and `s = s ^ c` about 230. With the
// register cache `s` and `c` stay in WASM locals from one statement to the next (#666). A product
// of doubles has its numbers inline where its site's profile saw doubles (`d = d * h`, #690).
var statements = { ifmov: "if (s) t = u;", xor: "s = s ^ c;", add: "s = s + j;", dmul: "d = d * h;" };
var statementRuns = [];
for (var kind in statements) {
    for (var copies of [1, 5]) {
        var body = [];
        for (var i = 0; i < 200; i++)
            body.push("case " + i + ": " + Array(copies).fill(statements[kind]).join(" ") + " t = t + " + i + "; break;");
        statementRuns.push(new Function("return function stmt_" + kind + "_" + copies + "(steps) {\n"
            + "  var s = 1, t = 0, u = 2, c = 5, j = 3, pc = 0, d = 1.5, h = 1.0001;\n"
            + "  for (var q = 0; q < steps; q++) {\n"
            + "    pc = (pc * 31 + 7) % 200;\n"
            + "    switch (pc) {\n" + body.join("\n") + "\n    }\n"
            + "    s = s & 1023; t = t & 1023;\n"
            + "  }\n"
            + "  return s + t + (d > 0);\n"
            + "};")());
    }
}
for (var r = 0; r < 300; r++) {
    for (var f of statementRuns)
        f(2000);
}
// A read by name whose site's cache had one shape when its function compiled checks that shape
// inline before it calls the module's function (77 bytes per read before, about 120 now):
// functions without a loop, which compile after their warm-up, when every read ran
var o = { p: 3 };
for (var copies of [1, 5]) {
    var reads = new Function("return function stmt_prop_" + copies + "(o) {\n  var s = 0;\n"
        + Array(200 * copies).fill("  s = o.p;\n").join("") + "  return s;\n};")();
    for (var r = 0; r < 40000; r++)
        reads(o);
}
// A tiny function: its module holds its own code and imports the helpers it calls from the
// thread's runtime module (here the read by name and the addition beyond int32), at most 820 bytes
// with the slow entry count of BL_JIT=2 (1644 to 1813 bytes with a copy of each helper in the module)
function tiny(o, i) { return o.a + i; }
var tinyObject = { a: 1 };
for (var r = 0; r < 40000; r++)
    tiny(tinyObject, r);
var result = 0;
for (var r = 0; r < 300; r++)
    result = vmDispatch(5000);
if (result !== vmDispatch(5000) || typeof result !== "number")
    throw new Error("unexpected result " + result);
print("OK jit-size " + result);
