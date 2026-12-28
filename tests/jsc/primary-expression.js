// Single-token assignment expressions, including the syntax pass over a nested function.
function check(condition) {
    if (!condition)
        throw new Error("wrong primary expression");
}

for (const pad of ["", " ", "/* comment */", "\n"]) {
    for (const name of ["x", "x\u03bb"]) {
        const f = new Function(`return function(${name}) {
            let read = () => ${name}${pad};
            let args = () => arguments${pad};
            let receiver = () => this${pad};
            let choose = (a, b) => a ? b${pad}: null${pad};
            return [read(), args()[0], receiver(), choose(true, ${name}${pad}),
                {key: ${name}${pad}}.key, [${name}${pad}][0], 2, 3.5, "s", true, false, null];
        }`)();
        const object = {};
        const result = f.call(object, 17);
        check(result[2] === object);
        result[2] = 17;
        check(JSON.stringify(result) === '[17,17,17,17,17,17,2,3.5,"s",true,false,null]');
    }
}

for (const source of [
    "class A { static { arguments; } }",
    "class A { field = arguments; }",
    "const f = (a, a) => a;",
    "const f = (a, true) => a;",
    "const f = (a, this) => a;",
    "let x = true ? a:;",
]) {
    let rejected = false;
    try {
        new Function(source);
    } catch (e) {
        rejected = e instanceof SyntaxError;
    }
    check(rejected);
}

// Move one space across each comma. Only the first form ends the expression
// immediately after the token. Both have the same number of characters and tokens.
const source = part => "function f(x){return [" + part.repeat(100000) + "]}";
const compact = source("x, ");
const spaced = source("x ,");
let fast = Infinity;
let full = Infinity;
for (let i = 0; i < 9; i++) {
    fast = Math.min(fast, checkScriptSyntax(compact));
    full = Math.min(full, checkScriptSyntax(spaced));
}
if (fast > 0.85 * full)
    throw new Error("single identifiers took " + fast + " ms against " + full + " ms");
print("OK primary-expression " + fast + " ms against " + full + " ms");
