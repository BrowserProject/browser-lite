// The base of the JIT's warm-up (engine/jit/WasmJIT.cpp warmUpFires): a small function called
// 1500 times (about 30 fires of the interpreter's counter) and one called 20 times. run.sh reads
// the JIT's log: with the default base of 64 fires neither compiles, with BL_JIT_WARMUP_BASE=16
// the first does; every compile logs what it cost.
function often(a) { return (a * 3 + 1) | 0; }
function rare(a) { return (a * 3 + 1) | 0; }
let s = 0;
for (let i = 0; i < 1500; i++) s = often(s + i);
let t = 0;
for (let i = 0; i < 20; i++) t = rare(t + i);
let u = 0;
for (let i = 0; i < 1500; i++) u = ((u + i) * 3 + 1) | 0;
let v = 0;
for (let i = 0; i < 20; i++) v = ((v + i) * 3 + 1) | 0;
if (s !== u || t !== v) throw new Error(`results ${s} ${t}, expected ${u} ${v}`);
print('OK warm-up base');
