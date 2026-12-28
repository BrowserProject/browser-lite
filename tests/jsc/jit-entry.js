// A compiled function keeps the callee table alive while the C loop calls
// many functions too briefly to compile. An unreachable direct eval keeps
// the dispatcher interpreted. Repeat with a collection between the calls.
function hot(x) { return (x + 1) | 0; }
for (let i = 0; i < 20000; i++) {
    if (hot(i) !== i + 1) throw new Error("warm-up");
}

const copies = [];
for (let i = 0; i < 1536; i++)
    copies.push(new Function("x", "return (x+" + i + ")|0"));

const dispatch = new Function("copies", "i",
    'let x=0; if (i<0) eval("");' + "x=copies[i](x);".repeat(128) + "return x");
function run() {
    for (let i = 0; i < copies.length; i++) {
        if (dispatch(copies, i) !== 128 * i)
            throw new Error("wrong copy " + i);
    }
}
run();
for (let pass = 0; pass < 2; pass++) {
    const start = preciseTime();
    for (let i = 0; i < 10; i++)
        run();
    print("interpreted calls (ms) " + ((preciseTime() - start) * 1000).toFixed(1));
    if (hot(pass) !== pass + 1) throw new Error("hot entry");
    if (!pass) fullGC();
}
print("OK jit-entry");
