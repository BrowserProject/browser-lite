// A page that seeks a file before its first play(), as players do to go on at a stored position, in a
// host that loads only the metadata until play(), like Safari on iOS (#914): the seek ends, the media
// plays from there to its end, and later seeks and pauses work. Such a host is modelled after WebKit's
// source (tests/lib/waiting-media.mjs), also for Chromium and Firefox. A video that waits like that shows
// what the page has behind it, not the host page through a hole.
//
//   node tests/core/media-waiting-test.mjs [engine-dir]
import {
  SWIFTSHADER,
  canvasOrigin,
  check,
  collect,
  evalPage,
  finish,
  launch,
  near,
  openHost,
  recordClip,
  screenPixel,
  serve,
  serveBytes,
  startStack,
  timeLimit,
  wav,
  withWaitingMedia,
} from '../lib/index.mjs';

timeLimit();

const SOUND = wav(4);
const PAGE = `<!doctype html><title>Waiting media</title>
<body style="margin:0;background:#fd8">
<video src="/clip.webm" preload="auto" style="position:absolute;left:0;top:0;width:200px;height:150px"></video>
<script>
const result = (key, value) => console.log('RESULT ' + key + '=' + value);
const event = (media, type) => new Promise((resolve) => media.addEventListener(type, resolve, { once: true }));
const player = (tag, preload) => {
  const media = document.createElement(tag);
  media.muted = true;
  media.preload = preload;
  media.src = '/sound.wav';
  document.body.append(media);
  return media;
};
// Seeks in the event, plays with or without waiting for the seek, then seeks and pauses once more
async function resume(key, tag, preload, type, waits) {
  const media = player(tag, preload);
  await event(media, type);
  const seeked = event(media, 'seeked');
  media.currentTime = 3;
  if (waits) await seeked;
  const ended = event(media, 'ended');
  await media.play();
  const from = media.currentTime;
  await ended;
  const again = event(media, 'seeked');
  media.currentTime = 1;
  await again;
  await media.play();
  await event(media, 'timeupdate');
  const paused = event(media, 'pause');
  media.pause();
  await paused;
  const { currentTime } = media;
  result(key, from >= 3 && from < 4 && currentTime >= 1 && currentTime < 3 ? 'ok' : from + '/' + currentTime);
  media.remove();
}
document.querySelector('video').addEventListener('loadeddata', () => result('ready', 1));
</script>`;

const browser = await launch({ args: SWIFTSHADER });
const CLIP = await recordClip(browser, 1);
const { url } = await serve((req, res) => {
  if (req.url === '/sound.wav') serveBytes(req, res, SOUND, 'audio/wav');
  else if (req.url === '/clip.webm') serveBytes(req, res, CLIP, 'video/webm');
  else res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
});
const context = await browser.newContext();
await withWaitingMedia(context);
const stack = await startStack();
const page = await context.newPage();
const results = collect(page);
await openHost(page, stack.app({ url }));
await results.wait('ready');
await page.waitForTimeout(1000);
const { x, y } = await canvasOrigin(page);
const { r, g, b } = await screenPixel(page, x + 100, y + 75);
check(
  'video without a frame: the page behind it',
  near([r, g, b], [255, 221, 136]),
  `${r} ${g} ${b}`,
);
let run = 0;
for (const tag of ['video', 'audio'])
  for (const [preload, type] of [
    ['auto', 'loadeddata'],
    ['auto', 'loadedmetadata'],
    ['metadata', 'loadedmetadata'],
  ])
    for (const waits of [true, false]) {
      const key = `run${++run}`;
      await evalPage(page, `resume('${key}', '${tag}', '${preload}', '${type}', ${waits})`);
      const answer = (await results.wait(key, 15000)) ?? 'stuck';
      check(
        `${tag}, preload ${preload}: seek in ${type}, play ${waits ? 'after it' : 'at once'}`,
        answer === 'ok',
        answer,
      );
    }
await browser.close();
finish();
