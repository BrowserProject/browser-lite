// Video overlay (#232): the host shows its own <video> behind the view canvas, where the engine's
// compositor, or without WebGL its painting on the CPU, left a hole in the page. Checked with
// screenshots of the host page (what Chromium really shows): the video appears through the hole, page content above the
// video stays above it, no frames are copied into the engine, requestVideoFrameCallback and
// canvas.drawImage(video) still work (frames only on demand), the video follows scrolling, a
// video with opacity falls back to frames painted into the page, getVideoPlaybackQuality() counts
// the frames of both, a video hidden and shown again gets its hole back, the frames copied into
// the engine are read off the host's main thread (a worker, where the host has VideoFrame), and a
// page that was left keeps the last picture of its video until the next page paints (before, its
// hole was white from the commit on), also when the page unloads the video itself while it is left, like
// YouTube (the document counts as hidden then, and the video of a hidden page went at once), and also
// when it is left while it scrolls (the page left went at once, the view was white); then the
// host's <video> is gone, also when the view is hidden.
//
//   node tests/core/video-overlay-test.mjs [engine-dir]
import {
  TIMEOUT,
  canvasOrigin,
  check,
  collect,
  finish,
  launch,
  openHost,
  recordClip,
  screenPixel,
  serve,
  serveBytes,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 300000);

const browser = await launch();
// WebM: 3 s, the canvas always red
const CLIP = await recordClip(browser, 3);

const PAGE = `<!doctype html><title>Overlay test</title><body style="margin:0;background:#fff;height:3000px">
<video id="video" src="/clip.webm" muted loop playsinline autoplay style="position:absolute;left:40px;top:40px;width:320px;height:240px"></video>
<div style="position:absolute;left:150px;top:130px;width:40px;height:40px;background:rgb(0,0,255)"></div>
<video id="faded" src="/clip.webm" muted loop playsinline autoplay style="position:absolute;left:420px;top:40px;width:320px;height:240px;opacity:0.5"></video>
<script>
const result = (key, value) => console.log('RESULT ' + key + '=' + value);
const video = document.getElementById('video');
video.addEventListener('playing', () => result('playing', '1'), { once: true });
const seen = [];
const onFrame = (now, metadata) => {
  seen.push(metadata.presentedFrames);
  if (seen.length < 3)
    return video.requestVideoFrameCallback(onFrame);
  result('rvfc', seen[0] < seen[1] && seen[1] < seen[2] ? 'ok' : seen.join('/'));
};
video.requestVideoFrameCallback(onFrame);
// canvas.drawImage(video): the first reads find no frame yet, the host copies some on demand
const canvas = document.createElement('canvas');
canvas.width = 320;
canvas.height = 240;
const context = canvas.getContext('2d');
const draw = setInterval(() => {
  if (video.readyState < 2)
    return;
  context.drawImage(video, 0, 0, 320, 240);
  const [r, g, b] = context.getImageData(160, 120, 1, 1).data;
  if (r > 180 && g < 60 && b < 60) {
    clearInterval(draw);
    result('draw', r + ',' + g + ',' + b);
  }
}, 200);
</script>`;

// Left like YouTube: the document is hidden, and an update of the video's renderer (any new poster)
// tells its player so before the player ends. No canvas reads this video, it would count as visible.
// The page lies like the one above scrolled by 100 px
const UNLOADS = `<!doctype html><title>Unloads its video</title><body style="margin:0;background:#fff">
<video id="video" src="/clip.webm" muted loop playsinline autoplay style="position:absolute;left:40px;top:-60px;width:320px;height:240px"></video>
<div style="position:absolute;left:150px;top:30px;width:40px;height:40px;background:rgb(0,0,255)"></div>
<script>
addEventListener('pagehide', () =>
  document.addEventListener('visibilitychange', () => {
    console.log('RESULT unloaded=' + document.hidden);
    video.pause();
    video.poster = '';
    video.removeAttribute('src');
    video.load();
  }),
);
</script>`;

// The stylesheet of /next answers when the test lets it: until then the page left stays in view
const heldStyles = [];
const { url: siteURL } = await serve((req, res) => {
  if (req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
    return;
  }
  if (req.url === '/unloads') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(UNLOADS);
    return;
  }
  if (req.url === '/next') {
    res
      .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      .end(
        '<!doctype html><link rel=stylesheet href="/held.css"><body style="margin:0"><h1>Next</h1>',
      );
    return;
  }
  if (req.url === '/held.css') {
    heldStyles.push(() =>
      res
        .writeHead(200, { 'Content-Type': 'text/css', 'Cache-Control': 'no-store' })
        .end('body { background: rgb(0, 0, 255) }'),
    );
    return;
  }
  if (req.url === '/clip.webm') {
    serveBytes(req, res, CLIP, 'video/webm');
    return;
  }
  res.writeHead(404).end();
});

const stack = await startStack();
// Composited, and painted on the CPU like in a browser without WebGL 2 (#768)
async function run(label, params) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  const results = collect(page);
  // drawImage(<video>) on the host's main thread: a synchronous GPU readback per frame copied into
  // the engine (95 ms for a 1080p frame with SwiftShader), the host UI waited for each
  await page.addInitScript(() => {
    window.blVideoDrawsHere = 0;
    for (const type of [CanvasRenderingContext2D, OffscreenCanvasRenderingContext2D]) {
      const drawImage = type.prototype.drawImage;
      type.prototype.drawImage = function (source, ...rest) {
        if (source instanceof HTMLVideoElement) window.blVideoDrawsHere++;
        return drawImage.call(this, source, ...rest);
      };
    }
  });
  const result = (key, timeout = TIMEOUT) => results.wait(key, timeout);

  const isRed = (p) => !!p && p.r > 180 && p.g < 60 && p.b < 60;
  const isBlue = (p) => !!p && p.b > 180 && p.r < 60 && p.g < 60;
  const isWhite = (p) => !!p && p.r > 220 && p.g > 220 && p.b > 220;
  // Half transparent red on white
  const isPink = (p) => !!p && p.r > 200 && p.g > 80 && p.g < 190 && p.b > 80 && p.b < 190;

  /** Pixel of the host page at x, y of the view until test(pixel) holds (at most 20 s). */
  async function waitForScreen(x, y, test) {
    const origin = await canvasOrigin(page);
    let pixel = null;
    await waitFor(
      async () => test((pixel = await screenPixel(page, origin.x + x, origin.y + y))),
      20000,
      250,
    );
    return pixel;
  }

  const players = () => page.evaluate(() => window.blTest.mediaState());

  await openHost(page, stack.app({ url: siteURL, ...params }));
  check(`${label}: video plays`, (await result('playing')) === '1');

  const shown = await waitForScreen(250, 100, isRed);
  check(`${label}: video shows through the hole in the page`, isRed(shown), JSON.stringify(shown));
  const behind = await page.evaluate(() => {
    const video = [...document.querySelectorAll('video')].find((v) =>
      v.nextElementSibling?.matches('canvas[data-bl-view]'),
    );
    return video
      ? `${video.style.transform.startsWith('matrix(')}:${getComputedStyle(video).position}`
      : 'none';
  });
  check(
    `${label}: the host <video> lies behind the view canvas`,
    behind === 'true:absolute',
    behind,
  );
  const cover = await waitForScreen(170, 150, isBlue);
  check(
    `${label}: page content above the video stays above it`,
    isBlue(cover),
    JSON.stringify(cover),
  );

  const faded = await waitForScreen(580, 160, isPink);
  check(
    `${label}: a video with opacity falls back to frames painted into the page`,
    isPink(faded),
    JSON.stringify(faded),
  );

  check(
    `${label}: requestVideoFrameCallback`,
    (await result('rvfc')) === 'ok',
    results.get('rvfc'),
  );
  const drawn = (await result('draw')) || '';
  const [r, g, b] = drawn.split(',').map(Number);
  check(`${label}: canvas.drawImage(video) gets frames on demand`, isRed({ r, g, b }), drawn);

  // The drawImage reads stopped: after their 2 s the overlay player copies no frames anymore,
  // the faded one (frames painted into the page) copies all
  await page.waitForTimeout(3000);
  const before = (await players()).map((p) => p.frames).sort((x, y) => x - y);
  await page.waitForTimeout(2000);
  const after = (await players()).map((p) => p.frames).sort((x, y) => x - y);
  check(
    `${label}: no frames copied for the overlay, all for the fallback`,
    before.length === 2 && after[0] - before[0] <= 2 && after[1] - before[1] > 4,
    `${before.join('/')} -> ${after.join('/')}`,
  );
  const here = await page.evaluate(() => ({
    draws: window.blVideoDrawsHere,
    videoFrame: typeof VideoFrame === 'function',
  }));
  check(
    `${label}: copied frames are read off the host main thread`,
    !here.videoFrame || here.draws === 0,
    JSON.stringify(here),
  );

  // getVideoPlaybackQuality(): the frames the host decoded, for the overlay and the fallback;
  // "total/dropped/corrupted" per video
  const quality = async (key) => {
    await page.evaluate(
      (key) =>
        window.blTest.eval(
          `console.log('RESULT ${key}=' + ['video', 'faded'].map((id) => { const q = document.getElementById(id).getVideoPlaybackQuality(); return [q.totalVideoFrames, q.droppedVideoFrames, q.corruptedVideoFrames].join('/'); }).join('_'))`,
        ),
      key,
    );
    return ((await result(key)) || '').split('_').map((counts) => counts.split('/').map(Number));
  };
  const firstCounts = await quality('quality1');
  await page.waitForTimeout(1500);
  const counts = await quality('quality2');
  check(
    `${label}: getVideoPlaybackQuality() counts the frames (overlay and fallback)`,
    counts.length === 2 &&
      counts.every(
        ([total, dropped, corrupted], i) =>
          total > firstCounts[i][0] && dropped <= total && corrupted === 0,
      ),
    `${results.get('quality1')} -> ${results.get('quality2')}`,
  );

  // Hidden and shown again (YouTube does that around its consent dialog): WebCore makes a new
  // layer for the video, which must get the hole again (patch 0048)
  await page.evaluate(() =>
    window.blTest.eval("document.getElementById('video').style.display = 'none'"),
  );
  await waitForScreen(250, 100, isWhite);
  await page.evaluate(() =>
    window.blTest.eval("document.getElementById('video').style.display = ''"),
  );
  const again = await waitForScreen(250, 100, isRed);
  check(
    `${label}: hidden and shown again, the video shows through the hole`,
    isRed(again),
    JSON.stringify(again),
  );

  // Scrolling: the video moves up with the page, the hole and the host video together
  await page.evaluate(() => window.blTest.eval('scrollTo(0, 100)'));
  const scrolled = await waitForScreen(250, 30, isRed);
  check(`${label}: the video follows scrolling`, isRed(scrolled), JSON.stringify(scrolled));
  const below = await waitForScreen(250, 200, isWhite);
  check(
    `${label}: below the scrolled video the page shows again`,
    isWhite(below),
    JSON.stringify(below),
  );

  // Scrolled out of the view (by less than its height, which moves the pixels painted on the CPU) and
  // below a view that gets shorter: without the compositor, which places it there, the video goes
  const placedVideos = () => page.evaluate(() => window.blPlacedVideos());
  await page.evaluate(() => {
    window.blPlacedVideos = () =>
      document.querySelectorAll('video:has(~ canvas[data-bl-view])').length;
  });
  const placedIs = async (count) => {
    await waitFor(async () => (await placedVideos()) === count, 10000);
    return (await placedVideos()) === count;
  };
  const outside = params.gpu === '0' ? 0 : 1;
  await page.evaluate(() => window.blTest.eval('scrollTo(0, 400)'));
  await waitForScreen(170, 50, isWhite);
  await page.waitForTimeout(300);
  check(
    `${label}: a video scrolled out of the view is not left behind it`,
    await placedIs(outside),
    `${await placedVideos()} videos`,
  );
  await page.evaluate(() =>
    window.blTest.eval("document.getElementById('video').style.top = '400px'; scrollTo(0, 0)"),
  );
  const lower = await waitForScreen(250, 460, isRed);
  check(
    `${label}: back in the view it shows again`,
    isRed(lower) && (await placedIs(1)),
    JSON.stringify(lower),
  );
  await page.setViewportSize({ width: 1000, height: 350 });
  await page.waitForTimeout(300);
  check(
    `${label}: nor one below a view that got shorter`,
    await placedIs(outside),
    `${await placedVideos()} videos`,
  );
  await page.setViewportSize({ width: 1000, height: 700 });
  const grown = await waitForScreen(250, 460, isRed);
  check(`${label}: in a view that grows again it shows`, isRed(grown), JSON.stringify(grown));
  await page.evaluate(() =>
    window.blTest.eval("document.getElementById('video').style.top = '40px'; scrollTo(0, 100)"),
  );
  await waitForScreen(170, 50, isBlue);
  await waitForScreen(250, 30, isRed);

  // Leaving the page: the next one commits and waits for its stylesheet; the page left, known by its
  // blue box, stays in view meanwhile (at most 4 s) with its video
  await page.evaluate(() =>
    window.blTest.view().on('commit', () => {
      window.blCommitted = true;
      window.blPlacedAtCommit = window.blPlacedVideos();
    }),
  );
  const leave = async (what, whileScrolling = false) => {
    let scrolls = whileScrolling;
    const scrolling = (async () => {
      for (let i = 0; scrolls; i++) await page.mouse.wheel(0, i % 2 ? 3 : -3);
    })();
    await page.evaluate(() => {
      window.blCommitted = false;
      window.blTest.eval("location.href = '/next'");
    });
    const origin = await canvasOrigin(page);
    const left = [];
    await waitFor(
      async () => {
        const committed = await page.evaluate(() => window.blCommitted);
        const pixel = await screenPixel(page, origin.x + 250, origin.y + 30);
        const boxShows = isBlue(await screenPixel(page, origin.x + 170, origin.y + 50));
        if (committed && boxShows) left.push(pixel);
        return committed && !boxShows;
      },
      30000,
      50,
    );
    scrolls = false;
    await scrolling;
    const atCommit = await page.evaluate(() => window.blPlacedAtCommit);
    check(
      `${label}: ${what} keeps the picture of its video until the next page paints`,
      atCommit === 1 && left.length > 0 && left.every(isRed),
      `${atCommit} videos at the commit, ${JSON.stringify(left)}`,
    );
    await waitFor(() => heldStyles.length > 0, 20000);
    for (const answer of heldStyles.splice(0)) answer();
    const next = await waitForScreen(250, 30, isBlue);
    check(`${label}: ${what}: then the next page shows`, isBlue(next), JSON.stringify(next));
    await waitFor(async () => (await placedVideos()) === 0, 5000);
    check(
      `${label}: ${what}: and the video is gone`,
      (await placedVideos()) === 0,
      `${await placedVideos()} videos`,
    );
  };
  await leave('the page left');
  await page.evaluate((url) => window.blTest.load(url), new URL('/unloads', siteURL).href);
  await waitForScreen(250, 30, isRed);
  await leave('a page that unloads its video when left');
  check(`${label}: that page was hidden then`, (await result('unloaded', 5000)) === 'true');

  // The scrolling thread moves the layers of the page while the engine takes them apart
  await page.evaluate((url) => window.blTest.load(url), siteURL);
  await waitForScreen(250, 100, isRed);
  await page.evaluate(() => window.blTest.eval('scrollTo(0, 100)'));
  await waitForScreen(250, 30, isRed);
  await page.mouse.move(600, 500);
  await leave('a page left while it scrolls', true);

  // Left again, but the view is hidden before the next page paints
  results.delete('playing');
  await page.evaluate((url) => window.blTest.load(url), siteURL);
  await result('playing');
  await waitFor(async () => (await placedVideos()) === 1, 20000);
  await page.evaluate(() => {
    window.blCommitted = false;
    window.blTest.eval("location.href = '/next'");
  });
  await page.waitForFunction(() => window.blCommitted);
  await page.evaluate(() => window.blTest.view().setVisible(false));
  check(`${label}: a hidden view keeps no video of the page left`, (await placedVideos()) === 0);
  await page.close();
}

await run('compositor', {});
await run('without WebGL', { gpu: '0' });

await browser.close();
finish();
