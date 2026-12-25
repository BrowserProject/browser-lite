// Seeks in quick succession, as when a person drags the progress bar of a player: the page and the
// <video> of the host both end at the last one, for a file and for Media Source, paused and while it
// plays. The host is still at the seek before when the next one comes (#915).
//
//   node tests/core/media-scrub-test.mjs [engine-dir]
import {
  SWIFTSHADER,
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

const PAGE = `<!doctype html><title>Scrub</title>
<video id="video" muted playsinline style="width:320px;height:180px"></video>
<script>
const video = document.getElementById('video');
const result = (key, value) => console.log('RESULT ' + key + '=' + value);
const event = (target, type) => new Promise((resolve) => target.addEventListener(type, resolve, { once: true }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
(async () => {
  const ready = event(video, 'canplay');
  if (location.search === '?mse') {
    const source = new MediaSource();
    video.src = URL.createObjectURL(source);
    await event(source, 'sourceopen');
    const buffer = source.addSourceBuffer('video/webm; codecs="vp8"');
    const added = event(buffer, 'updateend');
    buffer.appendBuffer(await (await fetch('/clip.webm')).arrayBuffer());
    await added;
    source.endOfStream();
  } else video.src = '/clip.webm';
  await ready;
  // A recorded file has no duration, and so nothing to seek in, until it played to its end
  const ended = event(video, 'ended');
  video.playbackRate = 8;
  await video.play();
  await ended;
  // Slowly: while it plays, a lost seek does not get to the next time by itself
  video.playbackRate = 0.25;
  result('ready', 1);
})();
const arrived = (time) =>
  !video.seeking && video.currentTime >= time - 0.05 && video.currentTime < time + 1.5;
// Seeks to each time, the next one when the last has begun ('seeking') or after some ms
async function scrub(key, times, gap, playing) {
  if (playing) await video.play();
  else video.pause();
  for (const time of times) {
    const seeking = event(video, 'seeking');
    video.currentTime = time;
    await (gap === 'seeking' ? seeking : sleep(gap));
  }
  const last = times.at(-1);
  for (let i = 0; i < 80 && !arrived(last); i++) await sleep(100);
  // A seek that comes too late would move it again
  await sleep(400);
  result(key, (arrived(last) ? 'ok ' : 'wrong ') + video.currentTime);
}
</script>`;

const browser = await launch({ args: SWIFTSHADER });
const CLIP = await recordClip(browser, 7);
const { url } = await serve((req, res) => {
  if (req.url === '/clip.webm') serveBytes(req, res, CLIP, 'video/webm');
  else res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
});
const stack = await startStack();
let run = 0;
for (const [mode, name] of [
  ['?mse', 'Media Source'],
  ['', 'file'],
]) {
  const page = await browser.newPage();
  const results = collect(page);
  await openHost(page, stack.app({ url: url + mode }));
  if (!(await results.wait('ready'))) {
    check(`${name}: can play`, false);
    continue;
  }
  for (const playing of [false, true]) {
    const wrong = [];
    for (const gap of ['seeking', 5, 15, 60])
      for (const times of [
        [1, 5],
        [5, 0.5, 2, 4],
      ]) {
        const key = `run${++run}`;
        await evalPage(page, `scrub('${key}', [${times}], ${JSON.stringify(gap)}, ${playing})`);
        const answer = (await results.wait(key, 20000)) ?? 'stuck';
        const host = await page.evaluate(
          () =>
            [...document.querySelectorAll('video')].find((video) => video.currentSrc)?.currentTime,
        );
        if (!answer.startsWith('ok') || Math.abs(host - times.at(-1)) > 1.5)
          wrong.push(`${times} after ${gap}: ${answer}, host ${host}`);
      }
    check(
      `${name}, ${playing ? 'playing' : 'paused'}: ends at the last of several seeks`,
      wrong.length === 0,
      wrong.join('; '),
    );
  }
  await page.close();
}
await browser.close();
finish();
