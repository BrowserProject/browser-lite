// When the JIT probes the machine stack (roomForCompiledCode in engine/jit/WasmJIT.cpp, #800). In
// Safari from the 8th level of compiled code on and after a sort's C++, each by one frame, which
// costs nearly nothing; without room the interpreter takes the calls. Elsewhere a probe costs about
// 20 us, so nothing below 64 levels makes one, nor does a sort.
//   node tests/jsc/jit-stack-probe.mjs jsc.js
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const beside = (name) => new URL(name, import.meta.url);
const jsc = process.argv[2];
let failed = false;

// The probes of each task by their kind, for example { walk7: '', walk30: 'frame frame frame' }
function probes(env) {
  const { stdout, stderr } = spawnSync(
    process.execPath,
    ['--import', beside('probe-log.mjs').href, jsc, fileURLToPath(beside('jit-stack-probe.js'))],
    { env: { ...process.env, BL_JIT: '1', ...env }, encoding: 'utf8' },
  );
  const tasks = {};
  let task;
  for (const line of stdout.split('\n')) {
    const [word, name] = line.split(' ');
    if (word === 'task') tasks[(task = name)] = [];
    if (word === 'probe' && task) tasks[task].push(name);
  }
  if (!stdout.includes('OK jit-stack-probe')) {
    console.log(`FAIL ${JSON.stringify(env)}: ${stdout.slice(-500)}${stderr.slice(-500)}`);
    failed = true;
  }
  return tasks;
}

function check(host, tasks, expected) {
  for (const [task, [kind, least, most]] of Object.entries(expected)) {
    const made = tasks[task] ?? [];
    if (made.length >= least && made.length <= most && made.every((probe) => probe === kind))
      continue;
    console.log(`FAIL ${host}, ${task}: ${made.length} probes (${[...new Set(made)]}), expected ${least} to ${most} by a ${kind}`);
    failed = true;
  }
}

check('Safari', probes({ BL_TEST_SAFARI: '1' }), {
  walk7: ['frame', 0, 0],
  walk30: ['frame', 2, 4],
  walk60: ['frame', 5, 8],
  sort: ['frame', 1, 2],
});
check('Safari without room', probes({ BL_TEST_SAFARI: '1', BL_TEST_NO_ROOM: '1' }), {
  walk7: ['frame', 0, 0],
  walk30: ['frame', 1, 1],
  walk5000: ['frame', 1, 1],
});
check('other browsers', probes({}), {
  walk7: ['recursion', 0, 0],
  walk30: ['recursion', 0, 0],
  walk60: ['recursion', 0, 0],
  walk80: ['recursion', 1, 3],
  sort: ['recursion', 0, 0],
});
if (failed) process.exit(1);
console.log('OK jit-stack-probe');
