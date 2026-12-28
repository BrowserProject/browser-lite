// In compiled code a trap sees the same string cell for repeated reads by
// name between collections. Compare cells with the shell's addressOf because
// === compares the text. Keep the first string alive across the second read.
const proxy = new Proxy({}, { get(target, key) { return key; } });
function read(proxy) {
    return proxy.longPropertyName;
}

for (let i = 0; i < 100000; ++i)
    read(proxy);
for (let i = 0; i < 4; ++i) {
    gc();
    const first = read(proxy);
    const second = read(proxy);
    if (first !== "longPropertyName" || second !== first
        || addressOf(first) === undefined || addressOf(first) !== addressOf(second))
        throw new Error("new string for the same proxy property");
}
print("OK proxy names");
