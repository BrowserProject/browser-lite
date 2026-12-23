// Recursions of compiled code, each in a task of its own. jit-stack-probe.mjs counts how often the
// JIT probes the machine stack in each.
const tree = (n) => (n ? { below: tree(n - 1) } : null);
const walk = (t) => (t ? walk(t.below) + 1 : 0);
const compare = (a, b) => a - b;
const sort = () => [3, 1, 2].sort(compare)[2];

const task = async (name, run, expected) => {
    await 0;
    print("task " + name);
    const result = run();
    if (result !== expected)
        throw new Error(name + ": " + result);
};
(async () => {
    const shallow = tree(5);
    for (let i = 0; i < 20000; i++) {
        walk(shallow);
        sort();
    }
    for (const depth of [7, 30, 60, 80, 5000]) {
        const deep = tree(depth);
        await task("walk" + depth, () => walk(deep), depth);
    }
    await task("sort", sort, 3);
    print("OK jit-stack-probe");
})().catch((error) => print("FAIL " + error));
