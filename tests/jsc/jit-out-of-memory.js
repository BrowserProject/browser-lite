// Compiles with the heap about full (docs/jit.md, Tier-up), after WebKit's
// JSTests/stress/typed-array-subarray-can-throw-oom-error.js: run.sh runs this with the JIT and the
// lowest thresholds, so every function compiles at its first fire. Typed arrays of 2^24 elements
// made from a getter fill the heap until allocations fail with a RangeError; functions that warm
// up then stay interpreted, where the script catches that error, instead of a failed allocation of
// the compiler ending the process.
function foo() {
    Object.freeze(arguments);
}

let counter = 0;
function canThrow(func, errorMessage) {
    let errorThrown = false;
    let error = null;
    try {
        func();
    } catch (e) {
        errorThrown = true;
        error = e;
    }
    if (errorThrown && String(error) !== errorMessage)
        throw new Error(`bad error: ${String(error)}`);
    if (errorThrown) {
        if (counter++ > 20)
            return true;
    }
    return false;
}

foo();

const a0 = [];
a0.__proto__ = {};
a0.length = 2 ** 24;
Object.defineProperty(a0, 0, { get: bar });

function bar() {
    new ArrayBuffer(100000);
    new Int16Array(a0);
}

for (let i = 0; i < 100; i++)
    new Promise(bar);

for (let i = 0; i < 100; i++) {
    const result = canThrow(() => {
        new Uint32Array(1000).subarray();
    }, "RangeError: Out of memory");
    if (result)
        break;
}
print("OK compiles with the heap about full");
