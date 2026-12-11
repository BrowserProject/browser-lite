// A long script of a cross-site frame pauses for the user (engine/src/FramePause.cpp): all frames
// share the engine thread, and keys to a page whose cross-site frame ran tasks of seconds (an
// anti-bot challenge like Cloudflare's Turnstile) waited for each task. Now the keys of the page
// run within milliseconds and its rendering goes on, while the frame's task pauses with its
// locals intact. Input that reaches the paused frame (a click into it) and the frame's resize
// observer wait for its task instead of running inside it or being dropped; the frame's script
// is stopped when the page removes the frame meanwhile; a frame of the same site (one event loop
// with the page) does not pause, its keys wait as before. Only a long task pauses: a frame that
// runs a little script per animation frame keeps running while the user types next to it. A pause
// ends once the input is answered and its frame shown, and the task then runs a slice as long as
// the pause: while the user keeps typing or tapping the frame's task still gets about half of the
// engine thread, and every input waits at most about one slice. A finger that went down in the
// frame lifts during a later task: its release waits for that task too, without a hit test. A
// frame the task added (srcdoc) that loads during a pause gets its load event after the task, not
// dropped, its mutation observers and slotchange run before the promises queued after them, and the
// events of its XMLHttpRequest see the readyState they are for.
//
//   node tests/core/frame-pause-test.mjs [engine-dir]
import {
  canvasOrigin,
  check,
  chromiumOnly,
  collect,
  finish,
  launch,
  load,
  openHost,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();

const TASK_MS = 3000;

// The page: a field at the top left, the frame below it; keys report their time, whether their
// stack shows the frame's functions and how many animation frames the page had. Key r widens the
// frame, key x removes it.
const mainPage = (frame) => `<!doctype html><title>main</title><body style="margin:0">
<input style="position:absolute;left:10px;top:10px;width:300px;height:30px">
<iframe src="${frame}" style="position:absolute;left:10px;top:80px;width:300px;height:200px;border:0"></iframe>
<script>
let frames = 0;
const tick = () => { frames++; requestAnimationFrame(tick); };
requestAnimationFrame(tick);
// Taps on the page next to the frame report their number and time
let taps = 0;
document.addEventListener('mousedown', (e) => {
  if (!e.target.closest('input')) console.log('RESULT tap=' + ++taps + ':' + Date.now());
});
document.querySelector('input').onkeydown = (e) => {
  const stack = new Error().stack.includes('frameTaskStep') ? 'frame' : 'own';
  console.log('RESULT keydown=' + e.key + ':' + Date.now() + ':' + stack + ':' + frames);
  if (e.key === 'r') document.querySelector('iframe').style.width = '320px';
  if (e.key === 'x') document.querySelector('iframe').remove();
};
console.log('RESULT loaded=main');
</script>`;

// Tasks of TASK_MS back to back, each calling functions five levels deep that check their
// argument and local after their calls. Each task reports its number, start, end, the longest gap
// between two of its steps, the broken locals and how many steps it made; a mousedown
// and the resize observer report whether a task was running.
const framePage = `<!doctype html><title>frame</title><body style="margin:0;background:#ddd">frame<script>
let end = 0, last = 0, gap = 0, broken = 0, running = false, task = 0, steps = 0;
function frameTaskStep() { const now = Date.now(); steps++; gap = Math.max(gap, now - last); last = now; return now < end; }
const level = (next) => (a) => {
  if (!frameTaskStep()) return a;
  const k = a * 3 + 1;
  ${'next(k);'.repeat(30)}
  if (k !== a * 3 + 1 || a !== (k - 1) / 3) broken++;
  return k % 1000;
};
let calls = frameTaskStep;
for (let i = 0; i < 5; i++) calls = level(calls);
const channel = new MessageChannel();
channel.port1.onmessage = () => {
  const start = Date.now();
  end = start + ${TASK_MS}; last = start; gap = 0; broken = 0; steps = 0; running = true; task++;
  console.log('RESULT taskstart=' + task + ':' + start);
  while (Date.now() < end) calls(1);
  running = false;
  console.log('RESULT task=' + task + ':' + start + ':' + Date.now() + ':' + gap + ':' + broken + ':' + steps);
  channel.port2.postMessage(0);
};
document.onmousedown = () => console.log('RESULT framedown=' + running + ':' + Date.now());
document.onpointerdown = (e) => { if (e.pointerType === 'touch') console.log('RESULT framepress=' + running + ':' + Date.now()); };
document.onpointerup = (e) => { if (e.pointerType === 'touch') console.log('RESULT framelift=' + running + ':' + Date.now()); };
let observed = 0;
new ResizeObserver(() => { if (observed++) console.log('RESULT resized=' + running + ':' + Date.now()); }).observe(document.documentElement);
channel.port2.postMessage(0);
</script>`;

// The frame's tasks each add a frame of their own (srcdoc), whose load event reports the task, its
// time and whether a task was running. Each also sends an XMLHttpRequest and reports the
// readyStates its events saw, and the order in which the frame's mutation observer, a slotchange
// and a promise queued after them came
const childPage = framePage.replace(
  "console.log('RESULT taskstart=' + task + ':' + start);",
  `console.log('RESULT taskstart=' + task + ':' + start);
  const child = document.createElement('iframe'), number = task;
  child.onload = () => console.log('RESULT childload=' + number + ':' + Date.now() + ':' + running);
  child.srcdoc = '<p>child ' + number;
  const order = [];
  const observer = new MutationObserver(() => {
    order.push('mutation');
    observer.disconnect();
  });
  observer.observe(document.body, { childList: true });
  document.body.append(child);
  const host = document.createElement('div');
  host.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot>';
  host.shadowRoot.firstChild.onslotchange = () => order.push('slotchange');
  host.append('text');
  Promise.resolve().then(() => {
    order.push('promise');
    setTimeout(() => console.log('RESULT microtasks=' + number + ':' + order), 0);
  });
  const states = [], request = new XMLHttpRequest();
  request.open('GET', '/data');
  request.onreadystatechange = () => states.push(request.readyState);
  request.onloadend = () => console.log('RESULT xhr=' + number + ':' + states);
  request.send();`,
);

// Short tasks: an interval of 16 ms with 6 ms of script each and an animation frame counter,
// reported every 250 ms (ticks, animation frames, time)
const tickerPage = `<!doctype html><title>ticker</title><body style="margin:0;background:#cde">ticker<script>
let ticks = 0, frames = 0;
setInterval(() => { const end = performance.now() + 6; while (performance.now() < end); ticks++; }, 16);
const frame = () => { frames++; requestAnimationFrame(frame); };
requestAnimationFrame(frame);
setInterval(() => console.log('RESULT ticker=' + ticks + ':' + frames + ':' + Date.now()), 250);
</script>`;

const pages = { '/data': 'data', '/frame': framePage, '/child': childPage, '/ticker': tickerPage };
const handler = (req, res) => {
  const url = new URL(req.url, 'http://x');
  const page =
    url.pathname === '/main' ? mainPage(url.searchParams.get('frame')) : pages[url.pathname];
  if (!page) return res.writeHead(404).end();
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    .end(page);
};
const { url: siteURL } = await serve(handler);
const port = new URL(siteURL).port;
// localhost is another site than 127.0.0.1: WebKit gives the frame an event loop of its own
const crossSiteFrame = `http://localhost:${port}/frame`;
// Another port of 127.0.0.1: another origin of the same site, one event loop with the page
const { url: otherPortURL } = await serve(handler);

const stack = await startStack();
const browser = await launch();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// All RESULT lines of key, in order: [value, ...]
const all = (results, key) =>
  results.logs.flatMap((line) => {
    const match = new RegExp(`RESULT ${key}=(\\S*)`).exec(line);
    return match ? [match[1]] : [];
  });

async function openPage(frame, report = 'task', options = {}) {
  const tab = await browser.newPage({ viewport: { width: 1000, height: 700 }, ...options });
  const results = collect(tab);
  check('host page starts', await openHost(tab, stack.app({ url: 'about:blank' })));
  await load(tab, `${siteURL}main?frame=${encodeURIComponent(frame)}`);
  check('the page loads', (await results.wait('loaded', 30000)) === 'main');
  check('the frame runs its tasks', !!(await results.wait(report, 30000)));
  return { tab, results, origin: await canvasOrigin(tab) };
}

// Waits until a task of the frame started 300 ms ago; returns its number
async function inFrameTask(results) {
  const seen = all(results, 'taskstart').length;
  for (const end = Date.now() + 20000; Date.now() < end; await sleep(20)) {
    const starts = all(results, 'taskstart');
    if (starts.length > seen) {
      await sleep(300);
      return Number(starts.at(-1).split(':')[0]);
    }
  }
  return null;
}

// The task's report: { start, end, gap, broken, steps }, after it ended
async function taskReport(results, number) {
  for (const end = Date.now() + 20000; Date.now() < end; await sleep(100)) {
    const found = all(results, 'task').find((value) => Number(value.split(':')[0]) === number);
    if (found) {
      const [, start, stop, gap, broken, steps] = found.split(':').map(Number);
      return { start, end: stop, gap, broken, steps };
    }
  }
  return null;
}

// Keys into the field during one task of the frame, one every interval ms: their latencies (ms)
// and reports
async function typeDuringTask(page, keys, interval = 150) {
  const task = await inFrameTask(page.results);
  const before = all(page.results, 'keydown').length;
  const sent = [];
  for (const key of keys) {
    sent.push(Date.now());
    await page.tab.keyboard.press(key);
    await sleep(interval);
  }
  for (
    const end = Date.now() + 20000;
    Date.now() < end && all(page.results, 'keydown').length < before + keys.length;
  )
    await sleep(100);
  const downs = all(page.results, 'keydown')
    .slice(before)
    .map((value) => value.split(':'));
  return {
    task,
    latencies: downs.map((down, i) => Number(down[1]) - sent[i]),
    stacks: downs.map((down) => down[2]),
    frames: downs.map((down) => Number(down[3])),
  };
}

// A frame of another site: the page answers during the frame's tasks
{
  const page = await openPage(crossSiteFrame);
  await page.tab.mouse.click(page.origin.x + 100, page.origin.y + 25);
  const typed = await typeDuringTask(page, ['a', 'b', 'c', 'd', 'e', 'f']);
  const worst = Math.max(...typed.latencies);
  check(
    'cross-site frame: keys to the page during a task of 3 s of the frame wait under 500 ms',
    typed.latencies.length === 6 && worst < 500,
    `latencies ${typed.latencies.join(', ')} ms`,
  );
  check(
    'cross-site frame: the key handlers see no frame of the paused script',
    typed.stacks.every((s) => s === 'own'),
    typed.stacks.join(','),
  );
  check(
    'cross-site frame: the page renders meanwhile (animation frames between the keys)',
    typed.frames.at(-1) > typed.frames[0],
    `animation frames ${typed.frames.join(', ')}`,
  );
  const report = await taskReport(page.results, typed.task);
  check(
    'cross-site frame: its task paused while the user typed and went on with intact locals',
    report && report.gap >= 40 && report.broken === 0,
    JSON.stringify(report),
  );

  // The user keeps typing through a task: it pauses at most 500 ms at a time and runs slices
  const steady = await typeDuringTask(page, [...'ghijklmnop'], 250);
  const steadyReport = await taskReport(page.results, steady.task);
  check(
    'cross-site frame: while the user keeps typing its task goes on, paused under 1 s at a time',
    steadyReport && steadyReport.gap < 1000 && steadyReport.broken === 0,
    JSON.stringify(steadyReport),
  );
  check(
    'cross-site frame: keys during its slices still wait under 500 ms',
    steady.latencies.length === 10 && Math.max(...steady.latencies) < 500,
    `latencies ${steady.latencies.join(', ')} ms`,
  );

  // A click into the frame during its task waits for the task and is not dropped
  const clickTask = await inFrameTask(page.results);
  await page.tab.mouse.click(page.origin.x + 100, page.origin.y + 150);
  const down = await page.results.wait('framedown', 20000);
  const clickReport = await taskReport(page.results, clickTask);
  check(
    'cross-site frame: a click into it during its task arrives right after the task',
    down?.startsWith('false:') &&
      clickReport &&
      Number(down.split(':')[1]) >= clickReport.end &&
      Number(down.split(':')[1]) - clickReport.end < 500,
    `framedown ${down}, task ${JSON.stringify(clickReport)}`,
  );

  // The page resizes the frame during its task: the frame's observer runs after the task
  await page.tab.mouse.click(page.origin.x + 100, page.origin.y + 25);
  await inFrameTask(page.results);
  await page.tab.keyboard.press('r');
  const resized = await page.results.wait('resized', 20000);
  check(
    'cross-site frame: its resize observer runs after its task, not inside it',
    resized?.startsWith('false:'),
    `resized ${resized}`,
  );

  // The page removes the frame during its task: the frame's script stops, the engine is free
  const removedTask = await inFrameTask(page.results);
  await page.tab.keyboard.press('x');
  await sleep(1000);
  const before = all(page.results, 'keydown').length;
  const sent = Date.now();
  await page.tab.keyboard.press('y');
  for (
    const end = Date.now() + 20000;
    Date.now() < end && all(page.results, 'keydown').length <= before;
  )
    await sleep(50);
  const latency = Number(all(page.results, 'keydown')[before]?.split(':')[1]) - sent;
  await sleep(TASK_MS);
  const removedReport = all(page.results, 'task').find(
    (value) => Number(value.split(':')[0]) === removedTask,
  );
  check(
    'cross-site frame: removed during its task, its script stops and the page answers',
    !removedReport && latency < 500,
    `report of the task ${removedReport}, next key ${latency} ms`,
  );
  await page.tab.close();
}

// The user types while the frame's task added a frame: the added frame loads during a pause, its
// load event (an event of the engine for the paused frame) comes after the task instead of being
// skipped; Turnstile's challenge waited for one and failed after a minute (300031)
{
  const page = await openPage(`http://localhost:${port}/child`);
  await page.tab.mouse.click(page.origin.x + 100, page.origin.y + 25);
  const typed = await typeDuringTask(page, ['a', 'b', 'c', 'd', 'e', 'f']);
  const report = await taskReport(page.results, typed.task);
  let load;
  for (const end = Date.now() + 10000; Date.now() < end && !load; await sleep(100))
    load = all(page.results, 'childload').find(
      (value) => Number(value.split(':')[0]) === typed.task,
    );
  const [, time, running] = load?.split(':') ?? [];
  check(
    'cross-site frame: the load event of a frame its task added comes after the paused task',
    report && report.gap >= 40 && load && Number(time) >= report.end && running === 'false',
    `childload ${load}, task ${JSON.stringify(report)}`,
  );
  const ofTask = async (key) => {
    for (const end = Date.now() + 10000; Date.now() < end; await sleep(100)) {
      const found = all(page.results, key).find(
        (value) => Number(value.split(':')[0]) === typed.task,
      );
      if (found) return found.split(':')[1];
    }
    return undefined;
  };
  const microtasks = await ofTask('microtasks');
  check(
    'cross-site frame: the microtasks of the paused task come after it in their order',
    microtasks === 'mutation,slotchange,promise',
    microtasks,
  );
  const states = await ofTask('xhr');
  check(
    'cross-site frame: the events of a request of the paused task see their readyState',
    states === '2,3,4',
    states,
  );
  check(
    'cross-site frame adding a frame: keys to the page wait under 500 ms',
    typed.latencies.length === 6 && Math.max(...typed.latencies) < 500,
    `latencies ${typed.latencies.join(', ')} ms`,
  );
  await page.tab.close();
}

// Taps on the page every 250 ms through a whole task of the frame (Turnstile while the user taps
// the page): the frame keeps at least 40 % of its progress without input, as each pause ends once
// the tap is answered and shown and a slice as long follows; every tap is answered, in order, within
// 600 ms. Before, a pause lasted while input kept coming within 1 s, up to 500 ms, followed by a
// slice of 100 ms.
{
  const page = await openPage(crossSiteFrame);
  const quietTask = await inFrameTask(page.results);
  const quiet = await taskReport(page.results, quietTask);
  let tapping = true;
  const sent = [];
  const tapper = (async () => {
    while (tapping) {
      sent.push(Date.now());
      await page.tab.mouse.click(page.origin.x + 600, page.origin.y + 400);
      await sleep(250);
    }
  })();
  // The task after the next one runs from start to end while the page is tapped
  const busy = await taskReport(page.results, quietTask + 2);
  tapping = false;
  await tapper;
  for (
    const end = Date.now() + 20000;
    Date.now() < end && all(page.results, 'tap').length < sent.length;
  )
    await sleep(100);
  const taps = all(page.results, 'tap').map((value) => value.split(':').map(Number));
  const waits = taps.map(([, time], i) => time - sent[i]);
  check(
    'taps next to the frame: its task keeps at least 40 % of its progress',
    quiet && busy && busy.start > sent[0] && busy.steps >= quiet.steps * 0.4,
    `${busy?.steps} steps while tapped, ${quiet?.steps} without input`,
  );
  check(
    'taps next to the frame: every tap is answered in order',
    taps.length === sent.length && taps.every(([number], i) => number === i + 1),
    `${taps.length} of ${sent.length} taps: ${taps.map(([number]) => number).join(',')}`,
  );
  check(
    'taps next to the frame: no tap waits more than 600 ms',
    waits.length > 10 && Math.max(...waits) <= 600,
    `waits ${waits.join(', ')} ms`,
  );
  await page.tab.close();
}

// A finger goes down in the frame during a task and lifts during a later one: the press waits for
// the first task, the release for the second (it goes to the frame the finger went down in)
if (chromiumOnly('a touch into a paused frame (CDP Input.dispatchTouchEvent)')) {
  const page = await openPage(crossSiteFrame, 'task', { hasTouch: true });
  const cdp = await page.tab.context().newCDPSession(page.tab);
  const point = { x: page.origin.x + 100, y: page.origin.y + 150 };
  const pressTask = await inFrameTask(page.results);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  const press = await page.results.wait('framepress', 20000);
  const pressReport = await taskReport(page.results, pressTask);
  check(
    'cross-site frame: a finger going down in it during its task arrives right after the task',
    press?.startsWith('false:') && pressReport && Number(press.split(':')[1]) >= pressReport.end,
    `framepress ${press}, task ${JSON.stringify(pressReport)}`,
  );
  const liftTask = await inFrameTask(page.results);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const lift = await page.results.wait('framelift', 20000);
  const liftReport = await taskReport(page.results, liftTask);
  check(
    'cross-site frame: the finger lifting during its next task arrives right after that task',
    lift?.startsWith('false:') &&
      liftReport &&
      Number(lift.split(':')[1]) >= liftReport.end &&
      Number(lift.split(':')[1]) - liftReport.end < 500,
    `framelift ${lift}, task ${JSON.stringify(liftReport)}`,
  );
  await cdp.detach();
  await page.tab.close();
}

// A frame of another site with short tasks does not pause: it keeps running while the user types
{
  const page = await openPage(`http://localhost:${port}/ticker`, 'ticker');
  await page.tab.mouse.click(page.origin.x + 100, page.origin.y + 25);
  await sleep(1000);
  const reports = () => all(page.results, 'ticker').map((value) => value.split(':').map(Number));
  const seen = reports().length;
  const start = Date.now();
  const before = all(page.results, 'keydown').length;
  for (let i = 0; i < 20; i++) {
    await page.tab.keyboard.press('a');
    await sleep(150);
  }
  const end = Date.now();
  const during = reports()
    .slice(seen)
    .filter(([, , time]) => time <= end);
  const times = [start, ...during.map(([, , time]) => time), end];
  const gap = Math.max(...times.slice(1).map((time, i) => time - times[i]));
  const ticks = during.length > 1 ? during.at(-1)[0] - during[0][0] : 0;
  const frames = during.length > 1 ? during.at(-1)[1] - during[0][1] : 0;
  check(
    'cross-site frame with short tasks: it keeps running while the user types next to it',
    gap < 1000 && ticks > 20 && frames > 10,
    `longest gap between its reports ${gap} ms, ${ticks} ticks and ${frames} animation frames in ${end - start} ms`,
  );
  for (
    const until = Date.now() + 20000;
    Date.now() < until && all(page.results, 'keydown').length < before + 20;
  )
    await sleep(100);
  check(
    'cross-site frame with short tasks: every key reaches the page',
    all(page.results, 'keydown').length - before === 20,
    `${all(page.results, 'keydown').length - before} of 20`,
  );
  await page.tab.close();
}

// A frame of the same site shares the page's event loop: it does not pause, keys wait
{
  const page = await openPage(`${otherPortURL}frame`);
  await page.tab.mouse.click(page.origin.x + 100, page.origin.y + 25);
  const typed = await typeDuringTask(page, ['a']);
  check(
    'same-site frame: the key waits for its task (one event loop, no pause)',
    typed.latencies[0] > 1500,
    `latency ${typed.latencies[0]} ms`,
  );
  await page.tab.close();
}

await browser.close();

finish();
