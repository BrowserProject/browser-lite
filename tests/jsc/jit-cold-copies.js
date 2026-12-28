// Alternate two bodies so the constructor cannot reuse its last executable.
// Each copy gets its own CodeBlock but shares the counter of its body.
// run.sh counts compiles of the two hot copies and the ones called just once.
function makeCopy(i) {
    return new Function("x", "return x + 42;//" + (i % 2));
}

function drive(f) {
    for (let i = 0; i < 20000; i++) {
        if (f(i) !== i + 42)
            throw new Error("hot copy");
    }
}

const first = makeCopy(0);
drive(first);
const copies = [];
for (let i = 0; i < 1000; i++)
    copies.push(makeCopy(i + 1));
for (let i = 0; i < copies.length; i++) {
    if (copies[i](i) !== i + 42)
        throw new Error("cold copy");
}
drive(copies[1]);
print("OK jit-cold-copies");
