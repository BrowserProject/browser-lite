// One host per process. Run the same engine in turn under Xvfb on Linux.
//   BL_BROWSER=firefox xvfb-run -a node tests/bench/hosts.mjs [engine-dir] [clip.webm]
// Run Chromium first to make a common VP8 clip. CPU is the busiest thread of the browser
// (including workers) in ms per stage, wall includes waits for display frames and other processes.
import fs from 'node:fs';
import {
  BROWSER,
  SWIFTSHADER,
  buildDir,
  check,
  collect,
  evalPage,
  finish,
  launch,
  openHost,
  recordClip,
  serve,
  serveBytes,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();
const clipPath = process.argv[3] || `${buildDir}/hosts.webm`;
const browser = await launch({ args: SWIFTSHADER });
if (!fs.existsSync(clipPath) && BROWSER === 'chromium') {
  fs.mkdirSync(buildDir, { recursive: true });
  fs.writeFileSync(clipPath, await recordClip(browser, 3));
}
const clip = fs.readFileSync(clipPath);
const html = `<!doctype html><style>body {margin:0} div {padding:6px;border-bottom:1px solid #ddd} div:nth-child(odd){background:#def}</style>
<body><div>first row</div><script>
for (let i=0;i<500;i++) document.body.appendChild(document.createElement('div')).textContent='Row '+i;
document.onkeydown=()=>console.log('RESULT key='+Date.now());
function jit(){
 let s=1;
 for(let i=0;i<3000000;i++) s=(Math.imul(s,1664525)+1013904223)|0;
 return s;
}
function draw(){
 const canvas=document.createElement('canvas');
 const ctx=canvas.getContext('2d');
 for(let i=0;i<30000;i++){
   ctx.fillStyle=i%2?'#369':'#e00';
   ctx.fillRect(i%250,i%100,50,50);
 }
 return ctx.getImageData(0,0,1,1).data[0];
}
function webgl(){
 const gl=window.gl??=document.createElement('canvas').getContext('webgl2');
 if(!gl)return 'unavailable';
 const pixel=new Uint8Array(4);
 gl.enable(gl.SCISSOR_TEST);
 for(let i=0;i<3000;i++){
   gl.scissor(i%250,i%100,50,50);
   gl.clearColor(1,i%2,0,1);
   gl.clear(gl.COLOR_BUFFER_BIT);
 }
 gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);
 return pixel[0];
}
async function scrollPage(){
 for(let i=1;i<=30;i++){
   await new Promise(requestAnimationFrame);
   scrollTo(0,i*50);
 }
 await new Promise(requestAnimationFrame);
 return scrollY;
}
async function movie(){
 const v=document.createElement('video');
 v.muted=true;
 v.playsInline=true;
 v.style.cssText='position:fixed;top:0;left:0';
 document.body.append(v);
 v.src='/clip.webm';
 await new Promise((resolve,reject)=>{
   v.onended=()=>v.currentTime>=1.5?resolve():reject(Error('ended early at '+v.currentTime));
   v.play().catch(reject);
   setTimeout(()=>reject(Error('timeout at '+v.currentTime)),10000);
 });
 const q=v.getVideoPlaybackQuality();
 return [q.totalVideoFrames,q.droppedVideoFrames].join(',');
}
</script>`;
const { url } = await serve((req, res) => {
  if (req.url === '/clip.webm') return serveBytes(req, res, clip, 'video/webm');
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
});
const stack = await startStack();
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
const results = collect(page);

// Follow only descendants of this process. The relay and site server are separate processes.
function cpu() {
  const times = new Map();
  const visit = (pid) => {
    if (+pid === stack.pageServer.pid || +pid === stack.relay.pid) return;
    const tasks = '/proc/' + pid + '/task';
    let ids;
    try {
      ids = fs.readdirSync(tasks);
    } catch {
      return;
    }
    for (const id of ids) {
      const dir = tasks + '/' + id;
      try {
        if (+pid !== process.pid)
          times.set(id, Number(fs.readFileSync(dir + '/schedstat', 'utf8').split(' ')[0]) / 1e6);
        for (const child of fs
          .readFileSync(dir + '/children', 'utf8')
          .trim()
          .split(' '))
          if (child) visit(child);
      } catch {} // Thread exited
    }
  };
  visit(process.pid);
  return times;
}
async function measure(stage, work) {
  const before = cpu();
  const start = performance.now();
  const answer = await work();
  const wall = Math.round(performance.now() - start);
  let peak = 0;
  for (const [id, ms] of cpu()) peak = Math.max(peak, ms - (before.get(id) ?? 0));
  console.log(JSON.stringify({ browser: BROWSER, stage, wall, cpu: Math.round(peak), answer }));
  return answer;
}
const started = await measure('start', () =>
  openHost(page, stack.app({ log: '1', env: 'BL_WARM_UP=1' })),
);
if (!started) throw new Error('Engine did not start');
await measure('page', () =>
  page.evaluate(
    (url) =>
      new Promise((resolve) => {
        window.blTest.view().on('first-paint', () => resolve(true));
        window.blTest.load(url);
      }),
    url,
  ),
);
console.log(results.logs.filter((s) => s.includes('GPU:') || s.includes('Compositor:')).join('\n'));

// Host keydown to page keydown, using the common wall clock. Log each sample, including zeros.
await page.evaluate(() => {
  window.keys = [];
  addEventListener('keydown', () => window.keys.push(Date.now()), true);
});
async function input(stage, interval) {
  await page.evaluate(() => {
    window.keys.length = 0;
    window.blHost.events.length = 0;
  });
  for (let i = 0; i < 15; i++) {
    await page.keyboard.press('a');
    if (interval) await page.waitForTimeout(interval);
  }
  await page.waitForFunction(
    () => window.blHost.events.filter((e) => e.includes('RESULT key=')).length === 15,
  );
  const times = await page.evaluate(() =>
    window.blHost.events
      .filter((e) => e.includes('RESULT key='))
      .map((e, i) => Number(e.split('key=')[1]) - window.keys[i]),
  );
  console.log(JSON.stringify({ browser: BROWSER, stage, times }));
}
await input('input', 0);
await page.waitForTimeout(1200);
await input('steady', 50);

async function run(name) {
  const [message] = await Promise.all([
    page.waitForEvent('console', { predicate: (msg) => msg.text().includes('RESULT bench=') }),
    evalPage(
      page,
      `Promise.resolve().then(()=>${name}()).then(v=>console.log('RESULT bench='+v),e=>console.log('RESULT bench='+e))`,
    ),
  ]);
  return message.text().split('RESULT bench=')[1].split(' (http')[0];
}
await run('jit');
for (const [name, expected] of [
  ['jit', '-650206015'],
  ['draw', '238'],
  ['webgl', '255'],
  ['scrollPage', '1500'],
  ['movie', /^[1-9]\d*,\d+$/],
]) {
  const answer = await measure(name, () => run(name));
  if (name === 'webgl' && answer === 'unavailable') {
    console.log('skip WebGL 2 unavailable');
    continue;
  }
  check(name, typeof expected === 'string' ? answer === expected : expected.test(answer), answer);
  if (name === 'webgl')
    check('WebGL 2 reuse', (await measure('reuse', () => run(name))) === expected);
}
await browser.close();
finish();
