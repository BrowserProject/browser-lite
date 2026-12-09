// A memory release is a step of its own (engine/src/MemoryWatch.cpp): it no longer runs at the end
// of the task that made it due, which it made longer by its full collection (1.4 s of the 19 s Back
// of 20min.ch at 4x). A page holds many objects (so the release's collection takes a while) and
// then runs one long task that grows malloc past BL_MEMORY_RELEASE_MB. In the debug log the task's
// step ends without a "Memory released" line inside it, and the release follows as its own step
// "(memory release)" after the task's step and its frame.
//
//   node tests/engine/memory-release-step-test.mjs [engine-dir]
import { enginePath as resolveEngine, runEngine } from './engine-node.mjs';

const enginePath = resolveEngine(process.argv[2]);
process.env.BL_DEBUG = '1';
process.env.BL_MEMORY_RELEASE_MB = '64';

// The long task starts 4 s after the load: a release due within 3 s of the host's navigation waits
const html = `<!DOCTYPE html><body>release<script>
const keep = [];
for (let i = 0; i < 600000; i++) keep.push({ i, s: 'x' + i, a: [i] });
setTimeout(() => {
  console.log('RELEASE-TEST task start');
  const end = Date.now() + 400;
  for (let i = 0; i < 6; i++) keep.push(new Uint8Array(16 << 20).fill(i + 1));
  while (Date.now() < end);
  document.body.append(' grown');
  console.log('RELEASE-TEST task done');
}, 4000);
</script>`;

// Every line of the engine's stderr and of the page's console, in order
const lines = [];
const released = () =>
  lines.some((line, i) => i > taskDoneAt() && line.includes('Memory released'));
const taskDoneAt = () => lines.findIndex((line) => line.includes('RELEASE-TEST task done'));
await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('no release within 60 s')), 60000);
  runEngine({
    enginePath,
    html,
    url: 'https://release-step.test/',
    width: 400,
    height: 300,
    onPrintErr: (text) => lines.push(text),
    onConsole: (message) => lines.push(`console ${message}`),
  }).catch(reject);
  const poll = setInterval(() => {
    if (taskDoneAt() >= 0 && released()) {
      clearInterval(poll);
      clearTimeout(timer);
      // The release's step line comes when its task returns to the event loop
      setTimeout(resolve, 2000);
    }
  }, 100);
});

const failed = [];
const check = (name, ok, detail) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` (${detail})`}`);
  if (!ok) failed.push(name);
};
const step = (line) => /RunLoop step took (\d+) ms(?: \(([a-z ]+)\))?/.exec(line);
const time = (line) => Number(/^\[engine (\d+)\]/.exec(line)?.[1]);
const done = taskDoneAt();
// The task's step: the first step line after its end
const taskStep = lines.findIndex((line, i) => i > done && step(line));
const releasedAt = lines.findIndex((line, i) => i > done && line.includes('Memory released'));
const releaseEnd = time(lines[releasedAt]);
const releaseMs = Number(/ in (\d+) ms/.exec(lines[releasedAt])?.[1]);
// The logged step that holds the release: it ends after the release's line and starts before it.
// Steps of 50 ms or less are not logged, so a quick release may have no step line.
const releaseStep = lines.findIndex((line, i) => {
  const match = i > releasedAt && step(line);
  return match && time(line) >= releaseEnd && time(line) - Number(match[1]) <= releaseEnd;
});
const context = lines
  .slice(Math.max(0, done - 2), releaseStep >= 0 ? releaseStep + 2 : lines.length)
  .filter((line) => /RELEASE-TEST|Memory|RunLoop step/.test(line))
  .join(' | ');
check(
  "the long task's step is logged",
  taskStep > done && Number(step(lines[taskStep])?.[1]) >= 350,
  context,
);
check("no release inside the task's step", taskStep >= 0 && releasedAt > taskStep, context);
check(
  'the release is a step of its own, named in the log',
  releaseStep > releasedAt
    ? step(lines[releaseStep])?.[2] === 'memory release'
    : releasedAt >= 0 && releaseMs <= 50,
  context,
);
if (failed.length) {
  console.error(`FAIL memory-release-step: ${failed.join(', ')}`);
  process.exit(1);
}
console.log('OK memory-release-step');
process.exit(0);
