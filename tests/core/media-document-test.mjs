// A direct media link makes a MediaDocument. Like Chromium, keep the player's
// keys working with document.body focused. Ordinary pages keep their keys.
import {
  check,
  evalPage,
  finish,
  launch,
  load,
  openHost,
  pageReader,
  recordClip,
  serve,
  serveBytes,
  startStack,
  timeLimit,
  waitFor,
  wav,
} from '../lib/index.mjs';

timeLimit();
const browser = await launch();
const tone = wav(30);
const clip = await recordClip(browser, 4);
const { url } = await serve((req, res) => {
  if (req.url === '/tone.wav') return serveBytes(req, res, tone, 'audio/wav');
  if (req.url === '/clip.webm') return serveBytes(req, res, clip, 'video/webm');
  res
    .writeHead(200, { 'Content-Type': 'text/html' })
    .end('<!doctype html><video src="/clip.webm" controls></video>');
});
const stack = await startStack();
const page = await browser.newPage();
const read = pageReader(page);
await openHost(page, stack.app({ url }));
await waitFor(async () => await read('document.querySelector("video")?.readyState>=1'));
await page.keyboard.press('ArrowDown');
check(
  'an embedded player leaves the body its arrow keys',
  await read('document.querySelector("video").volume===1'),
);
for (const file of ['tone.wav', 'clip.webm']) {
  await load(page, url + file);
  const ready = await waitFor(
    async () =>
      await read(
        `location.pathname==='/${file}' && document.querySelector('video')?.classList.contains('media-document') && document.querySelector('video').readyState>=1`,
      ),
  );
  check(file + ' has controls', ready);
  if (!ready) continue;
  await evalPage(
    page,
    `window.player = document.querySelector('video');
    player.loop = true;
    player.muted = true;
    player.play().then(() => window.started = true);`,
  );
  check(
    file + ' is playing with body focus',
    await waitFor(
      async () =>
        await read(
          'window.started && document.activeElement===document.body && !player.paused && player.currentTime>0',
        ),
    ),
  );
  await page.keyboard.press('Space');
  check(
    file + ' Space pauses before the end',
    await waitFor(() => read('player.paused && !player.ended'), 5000),
    await read('[player.paused,player.ended,player.currentTime,document.activeElement.tagName]'),
  );
  await evalPage(page, 'player.muted=false');
  for (const [key, value] of [
    ['ArrowDown', 0.95],
    ['ArrowUp', 1],
  ]) {
    await page.keyboard.press(key);
    check(
      file + ' ' + key + ' changes volume',
      await waitFor(async () => await read(`Math.abs(player.volume-${value})<0.001`), 3000),
    );
  }
  if (file === 'tone.wav') {
    await evalPage(page, 'player.pause(); player.currentTime=5');
    await waitFor(async () => await read('!player.seeking'));
    for (const [key, time] of [
      ['ArrowRight', 5.3],
      ['ArrowLeft', 5],
    ]) {
      await page.keyboard.press(key);
      check(
        file + ' ' + key + ' seeks',
        await waitFor(
          async () => await read(`!player.seeking && Math.abs(player.currentTime-${time})<0.02`),
          3000,
        ),
      );
    }
  }
}
await browser.close();
finish();
