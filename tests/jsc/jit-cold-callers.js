// A compiled caller repeatedly visits copies of a hot function. With credit
// shared across copies, every eighth call can land on the same few copies.
function copy() {
    // A different body evicts the constructor's last executable.
    new Function("return 0");
    return new Function("x", "return x + 42");
}

function drive(functions, rounds) {
    for (let round = 0; round < rounds; round++) {
        for (let i = 0; i < functions.length; i++) {
            if (functions[i](i) !== i + 42)
                throw new Error("wrong result");
        }
    }
}

drive([copy()], 200000);
const copies = [];
for (let i = 0; i < 408; i++)
    copies.push(copy());
drive(copies, 6);
drive([copies[0]], 20000);
print("OK jit-cold-callers");
