// The frame a stopped video shows is the one of its time, as in every browser: the last one after it
// ended, that of a pause and that of a seek, also of a looping video and of Media Source, with frames
// painted into the page (BL_VIDEO_OVERLAY=0) and with the video overlay (#232), and the last one also
// when no frame got to the screen for a while before the end (#903). In the ended and seeked events,
// which always come, the page's canvas.drawImage(video) draws that frame (#904), and currentTime is
// that of the frame, also after a pause (#905). A file whose server knows no ranges cannot seek: there
// the frame of before stays, and the first one does not come back (#937).
//
// Every frame of the clip shows its number in 8 black and white fields. The expected number is the one
// the host's own <video> shows, which plays the clip.
//
//   node tests/core/video-stop-test.mjs [engine-dir]
import fs from 'node:fs';
import {
  SWIFTSHADER,
  TIMEOUT,
  canvasOrigin,
  check,
  chromiumOnly,
  collect,
  evalPage,
  finish,
  launch,
  load,
  oneCluster,
  openHost,
  serve,
  serveBytes,
  shownScreenshot,
  startStack,
  timeLimit,
} from '../lib/index.mjs';
import { decodePNG } from '../lib/png.mjs';

const ROUNDS = Number(process.env.VIDEO_ROUNDS || 4);
// Now and then the browser itself has the last frame, or the time of a pause (Firefox), only a moment
// after its event
const FEW = Math.floor(ROUNDS / 4);
// A frame of the clip lasts 40 ms, a little more when the recording was late
const FRAME = 0.06;

timeLimit(TIMEOUT + ROUNDS * 120000);

// The number in a picture of 320x240 from its pixels at the middle of each field; null without a
// picture. A white bar at the bottom tells a frame from an empty picture
const readNumber = `(pixel) => {
  const bright = (x, y) => { const [r, g, b, a = 255] = pixel(x, y); return a > 200 && r + g + b > 380; };
  if (!bright(300, 230) || bright(20, 230)) return null;
  let number = 0;
  for (let i = 0; i < 8; i++) if (bright(40 + 80 * (i % 4), 55 + 110 * (i >> 2))) number |= 1 << i;
  return number;
}`;
const numberOf = new Function(`return ${readNumber}`)();
// The number a <video> shows now, through a canvas
const readVideo = `(video) => {
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 240;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.drawImage(video, 0, 0, 320, 240);
  const { data } = context.getImageData(0, 0, 320, 240);
  return (${readNumber})((x, y) => data.slice(4 * (y * 320 + x), 4 * (y * 320 + x) + 4));
}`;

/** WebM (VP8) whose frames count up, 40 ms each. */
async function countingClip(browser, frames) {
  const recorder = await browser.newPage();
  await recorder.goto('about:blank');
  const bytes = await recorder.evaluate(async (frames) => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const context = canvas.getContext('2d');
    const media = new MediaRecorder(canvas.captureStream(25), {
      mimeType: 'video/webm;codecs=vp8',
      videoBitsPerSecond: 4000000,
    });
    const chunks = [];
    media.ondataavailable = (e) => chunks.push(e.data);
    const paint = (number) => {
      context.fillStyle = '#000';
      context.fillRect(0, 0, 320, 240);
      context.fillStyle = '#fff';
      context.fillRect(160, 220, 160, 20);
      for (let i = 0; i < 8; i++)
        if (number & (1 << i)) context.fillRect(80 * (i % 4), 110 * (i >> 2), 80, 110);
    };
    paint(1);
    media.start();
    for (let number = 1; number <= frames; number++) {
      paint(number);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    await new Promise((resolve) => {
      media.onstop = resolve;
      media.stop();
    });
    return Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()));
  }, frames);
  await recorder.close();
  return oneCluster(bytes);
}

/** Asks the browser itself for the number of the frame at a time in seconds. */
async function frameNumbers(browser, url) {
  const page = await browser.newPage();
  await page.goto(url);
  await page.evaluate(`(async () => {
    const video = document.createElement('video');
    const until = (type) => new Promise((resolve) => video.addEventListener(type, resolve, { once: true }));
    video.muted = true;
    video.preload = 'auto';
    video.src = '/clip.webm';
    await until('loadeddata');
    window.numberAt = async (time) => {
      const seeked = until('seeked');
      video.currentTime = time;
      await seeked;
      return (${readVideo})(video);
    };
    // A recorded clip has no duration until something looked for its end
    await window.numberAt(1e6);
  })()`);
  return (time) => page.evaluate((time) => window.numberAt(time), time);
}

/** The GPU processes of the browser this test started. */
function gpuProcesses() {
  const parents = new Map();
  const found = [];
  for (const pid of fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'latin1');
      parents.set(Number(pid), Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]));
      if (fs.readFileSync(`/proc/${pid}/cmdline`, 'latin1').includes('--type=gpu-process'))
        found.push(Number(pid));
    } catch {
      // Ended meanwhile
    }
  }
  const isOurs = (pid) => pid === process.pid || (parents.has(pid) && isOurs(parents.get(pid)));
  return found.filter(isOurs);
}

/**
 * The GPU process stands still for 1.2 s from `time` of the playback on, over its stop, as when it
 * compiles shaders on a loaded machine: Chromium's <video> then keeps a frame of before (#903).
 */
async function stall(page, time) {
  await page.waitForFunction(
    (time) =>
      [...document.querySelectorAll('video')].some((v) => !v.paused && v.currentTime > time),
    time,
    // Not with the frames of the page: they stand still too
    { polling: 20 },
  );
  const processes = gpuProcesses();
  for (const pid of processes) process.kill(pid, 'SIGSTOP');
  await new Promise((resolve) => setTimeout(resolve, 1200));
  for (const pid of processes) process.kill(pid, 'SIGCONT');
}

const PAGE = `<!doctype html><title>Video stops</title><body style="margin:0;background:#888">
<video id="video" muted playsinline style="position:absolute;left:0;top:0;width:320px;height:240px"></video>
<script>
const result = (key, value) => console.log('RESULT ' + key + '=' + value);
const video = document.getElementById('video');
const readVideo = ${readVideo};
const until = (type) => new Promise((resolve) => video.addEventListener(type, resolve, { once: true }));
async function source() {
  if (location.search !== '?mse') return '/clip.webm' + location.search;
  const media = new MediaSource();
  media.addEventListener('sourceopen', async () => {
    const buffer = media.addSourceBuffer('video/webm; codecs="vp8"');
    buffer.addEventListener('updateend', () => media.endOfStream(), { once: true });
    buffer.appendBuffer(await (await fetch('/clip.webm')).arrayBuffer());
  }, { once: true });
  return URL.createObjectURL(media);
}
// What stops the video, then the number its canvas gets in that event
const step = (stop) => async (key, value) => {
  await stop(value);
  result(key, readVideo(video) + '/' + video.currentTime.toFixed(3));
};
const end = step(async () => {
  const ended = until('ended');
  video.src = await source();
  await video.play();
  await ended;
});
const pause = step(async (ms) => {
  await video.play();
  await new Promise((resolve) => setTimeout(resolve, ms));
  const paused = until('pause');
  video.pause();
  await paused;
});
const seek = step(async (time) => {
  const seeked = until('seeked');
  video.currentTime = time;
  await seeked;
});
result('ready', '1');
</script>`;

const browser = await launch({ args: SWIFTSHADER });
const CLIP = await countingClip(browser, 40);
// The duration in the header (EBML element 0x4489) a little earlier: when it is the start of the last
// frame, the host cuts that frame with Media Source and ends before the page (docs/status.md)
const duration = CLIP.indexOf(Buffer.from([0x44, 0x89, 0x88])) + 3;
if (duration > 2) CLIP.writeDoubleBE(CLIP.readDoubleBE(duration) - 0.5, duration);
const { url: siteURL } = await serve((req, res) => {
  if (req.url === '/clip.webm') serveBytes(req, res, CLIP, 'video/webm');
  else if (req.url === '/clip.webm?whole')
    res.writeHead(200, { 'Content-Type': 'video/webm' }).end(CLIP);
  else res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
});
const stack = await startStack();
const numberAt = await frameNumbers(browser, siteURL);
const LAST = await numberAt(1e6);
const stalls = chromiumOnly('stops while the GPU process stands still');

async function scenario(label, search, params) {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const results = collect(page);
  await openHost(page, stack.app({ url: `${siteURL}${search}`, ...params }));
  await results.wait('ready');
  const origin = await canvasOrigin(page);
  const shown = async () =>
    numberOf(
      decodePNG(await shownScreenshot(page, { clip: { ...origin, width: 320, height: 240 } }))
        .pixel,
    );
  const hostShows = () =>
    page.evaluate(
      `(() => { const video = [...document.querySelectorAll('video')].find((v) => v.currentSrc); return { number: (${readVideo})(video), time: video.currentTime }; })()`,
    );
  const count = { wrong: 0, wrongDraws: 0, wrongTimes: 0, log: [] };
  let steps = 0;
  const ask = async (call) => {
    const key = `step${++steps}`;
    await evalPage(page, call(`'${key}'`));
    return `${await results.wait(key, 30000)}`;
  };
  // Shown must be the number of the host's <video>, at least `least`
  // `rest`: how far the page may be ahead of the host. At the end of Media Source the page is at its
  // duration, a host that stopped on the last frame by itself still at the time of that frame
  const step = async (name, call, least = 1, rest = 0) => {
    const [draw, time] = (await ask(call)).split('/');
    // Until both show the same twice in a row: on a loaded machine a frame takes its time
    let expected;
    let seen;
    let same = 0;
    for (const until = Date.now() + 20000; same < 2 && Date.now() < until; ) {
      await page.waitForTimeout(250);
      [expected, seen] = [await hostShows(), await shown()];
      same = seen === expected.number && seen >= least ? same + 1 : 0;
    }
    const pageTime = Number(await ask((key) => `result(${key}, video.currentTime)`));
    // Without a time the event of the stop never came
    if (same < 2 || !time) count.wrong++;
    if (draw !== `${expected.number}`) count.wrongDraws++;
    const ahead = pageTime - expected.time;
    if (!(ahead > -0.001 && ahead < rest + 0.001)) count.wrongTimes++;
    count.log.push(
      `${name}: shown ${seen}, drawn ${draw} at ${time}, then at ${pageTime.toFixed(3)}, host ${expected.number} at ${expected.time.toFixed(3)}`,
    );
  };
  // `inEvent`: how many may draw another frame in the event of the stop, not checked without
  const report = (name, inEvent) => {
    const { wrong, wrongDraws, wrongTimes, log } = count;
    check(`${label}: ${name}`, wrong === 0, `${wrong} of ${log.length} wrong`);
    check(`${label}: ${name}, currentTime`, wrongTimes <= FEW, `${wrongTimes} wrong`);
    if (inEvent !== undefined)
      check(`${label}: ${name}, drawn in the event`, wrongDraws <= inEvent, `${wrongDraws} wrong`);
    if (wrong || wrongTimes || (inEvent !== undefined && wrongDraws) || process.env.VIDEO_LOG)
      console.log(log.map((line) => `     ${line}`).join('\n'));
    Object.assign(count, { wrong: 0, wrongDraws: 0, wrongTimes: 0, log: [] });
  };
  if (search === '?whole') {
    // The standstill begins after 22 frames
    for (let i = 0; i < ROUNDS; i++) {
      const standstill = stall(page, 0.9);
      await step('stalled end', (key) => `end(${key})`, 15, FRAME);
      await standstill;
    }
    report('no earlier frame after an end while no frame got to the screen');
    await page.close();
    return;
  }
  // One frame less looks to the core like a last frame that lasts until the end, and a loaded
  // Chromium may stop there by itself
  for (let i = 0; i < ROUNDS; i++) await step('end', (key) => `end(${key})`, LAST - 1, FRAME);
  report('the last frame after the end', FEW);
  if (stalls) {
    for (let i = 0; i < ROUNDS; i++) {
      const standstill = stall(page, 0.9);
      await step('stalled end', (key) => `end(${key})`, LAST - 1, FRAME);
      await standstill;
    }
    report('the last frame after an end while no frame got to the screen');
    let late = 0;
    for (let i = 0; i < ROUNDS; i++) {
      await ask((key) => `seek(${key}, 0)`);
      const standstill = stall(page, 0.4);
      await step('stalled pause', (key) => `pause(${key}, 1100)`);
      await standstill;
      const { number, time } = await hostShows();
      const behind = (await numberAt(time)) - number;
      count.log.push(`${count.log.pop()}, ${behind} frames behind`);
      if (Math.abs(behind) > 2) late++;
    }
    report('the frame of a pause while no frame got to the screen');
    check(`${label}: that frame is the one of its time`, late === 0, `${late} wrong`);
  }
  for (let i = 0; i < ROUNDS; i++)
    await step('seek', (key) => `seek(${key}, ${(0.1 + ((i * 0.37) % 1.2)).toFixed(2)})`);
  report('the frame of a seek', 0);
  for (let i = 0; i < ROUNDS; i++) {
    await ask((key) => `seek(${key}, 0)`);
    await step('pause', (key) => `pause(${key}, ${150 + ((i * 137) % 700)})`);
  }
  report('the frame of a pause');
  await evalPage(page, 'video.loop = true');
  for (let i = 0; i < ROUNDS; i++)
    await step('loop', (key) => `pause(${key}, ${1700 + ((i * 337) % 1500)})`);
  report('the frame of a pause of a looping video');
  await load(page, 'about:blank');
  await page.close();
}

const only = process.env.VIDEO_ONLY;
for (const [name, search] of [
  ['file', ''],
  ['Media Source', '?mse'],
  ...(stalls ? [['file of a server without ranges', '?whole']] : []),
])
  for (const [how, params] of [
    ['frames painted into the page', { env: 'BL_VIDEO_OVERLAY=0' }],
    ['overlay', {}],
  ])
    if (!only || `${name} ${how}`.includes(only)) await scenario(`${name}, ${how}`, search, params);

await browser.close();
finish();
