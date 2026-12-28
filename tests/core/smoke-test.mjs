// Smoke test of @browser-lite/core in Chromium: the test host page (tests/core/host) starts a
// browser through the public API with a real engine, the relay of @browser-lite/server and local
// test pages, then checks rendering, navigation and title events, keyboard input, a download, a
// <select> popup through a request handler, Web Audio through the audio worklet, a media file
// through the service worker, the English error page, option errors, crash detection, destroy()
// and new browsers in the same page (without services: no features for the pages, copy still
// reaches the host clipboard; without a new-view listener a popup loads in its opener), dialogs
// answered later by a promise, permissions dismissed and set by setPermission, cancelling a
// download, storage namespaces and the host's screen.
//
//   node tests/core/smoke-test.mjs [engine-dir]      (default build/webcore/bin)
// Environment: E2E_TIMEOUT (ms per wait, default 60000), E2E_VERBOSE=1, CHROMIUM_PATH.
import http from 'node:http';
import { check, finish, launch, permissions, startStack, wav } from '../lib/index.mjs';

const WAIT = Number(process.env.E2E_TIMEOUT || 60000);
const VERBOSE = !!process.env.E2E_VERBOSE;
setTimeout(() => {
  console.log('FAIL time limit for the whole test');
  process.exit(1);
}, WAIT * 8).unref();

function listen(server) {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(server.address().port)),
  );
}

// Pages for the engine (reached through the relay)
const TONE = wav(20);
const PAGE = `<!doctype html><title>Core smoke</title>
<style>
body { margin: 0; font: 16px sans-serif; background: #fff }
#red { position: absolute; left: 0; top: 0; width: 100px; height: 100px; background: #ff0000 }
#field { position: absolute; left: 150px; top: 20px; width: 200px; height: 30px }
#sel { position: absolute; left: 150px; top: 80px; width: 200px; height: 30px }
#dl { position: absolute; left: 150px; top: 140px; display: block; width: 200px; height: 30px; background: #ccc }
#beep { position: absolute; left: 150px; top: 200px; width: 200px; height: 30px }
</style>
<div id="red"></div>
<input id="field">
<select id="sel"><option>zero</option><option>one</option><option>two</option></select>
<a id="dl" href="/file.txt" download="hello.txt">download</a>
<button id="beep">beep</button>
<audio id="tone" src="/tone.wav" muted loop></audio>
<script>
const field = document.getElementById('field');
const sel = document.getElementById('sel');
field.addEventListener('input', () => { document.title = 'typed:' + field.value; });
sel.addEventListener('change', () => { document.title = 'select:' + sel.value; });
document.getElementById('beep').addEventListener('click', () => {
  const context = new AudioContext();
  const oscillator = context.createOscillator();
  oscillator.connect(context.destination);
  oscillator.start();
  document.title = 'beep';
});
document.getElementById('tone').play().then(() => console.log('tone playing'), (e) => console.log('tone ' + e.name));
</script>`;
// Second page: file chooser, dialogs, geolocation, popup, hang, paste, find
const MORE = `<!doctype html><title>More</title>
<style>
body { margin: 0; font: 16px sans-serif; background: #fff }
#file { position: absolute; left: 150px; top: 20px; width: 200px; height: 30px }
button, #text { position: absolute; left: 150px; width: 200px; height: 30px }
p { position: absolute; left: 400px; top: 20px }
</style>
<input id="file" type="file">
<button id="dialogs" style="top: 80px">dialogs</button>
<button id="geo" style="top: 140px">geo</button>
<button id="popup" style="top: 200px">popup</button>
<button id="hang" style="top: 260px">hang</button>
<input id="text" style="top: 320px">
<a id="slow" href="/slow.bin" download style="position: absolute; left: 150px; top: 380px; display: block; width: 200px; height: 30px; background: #ccc">slow</a>
<p title="find tip">findme findme findme</p>
<script>
const $ = (id) => document.getElementById(id);
console.log('more console');
console.log('%cstyled %s and %d%%', 'color: red', 'text', 42, { a: 1 }, 'rest');
$('file').addEventListener('change', async () => {
  const file = $('file').files[0];
  document.title = 'file:' + file.name + ':' + (await file.text());
});
$('dialogs').addEventListener('click', () => {
  alert('a');
  const confirmed = confirm('c');
  const answer = prompt('p', 'd');
  document.title = 'dialogs:' + confirmed + ':' + answer;
});
$('geo').addEventListener('click', () => {
  navigator.geolocation.getCurrentPosition((p) => { document.title = 'geo:' + p.coords.latitude; }, (e) => { document.title = 'geoerror:' + e.code; });
});
$('popup').addEventListener('click', () => window.open('/', '_blank'));
$('hang').addEventListener('click', () => {
  const end = Date.now() + 13000;
  while (Date.now() < end) {}
  document.title = 'hang done';
});
$('text').addEventListener('input', () => { document.title = 'text:' + $('text').value; });
</script>`;
// The slow download sends a chunk every 100 ms for 30 s; slowClosed: the engine hung up early
let slowClosed = false;
const pages = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/slow.bin') {
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': 300 * 1024,
    });
    let sent = 0;
    const timer = setInterval(() => {
      res.write(Buffer.alloc(1024, 1));
      if (++sent === 300) {
        clearInterval(timer);
        res.end();
      }
    }, 100);
    res.on('close', () => {
      clearInterval(timer);
      if (sent < 300) slowClosed = true;
    });
    return;
  }
  if (url.pathname === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE);
  if (url.pathname === '/device')
    return res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(
        "<title>device</title><script>document.title = [screen.width, screen.height, devicePixelRatio, matchMedia('(pointer: coarse)').matches, navigator.maxTouchPoints > 0, navigator.platform, /^Mozilla\\/5.0 \\(X11; Linux x86_64\\) .* Version\\/60.5 Safari/.test(navigator.userAgent)].join(':');</script>",
      );
  if (url.pathname === '/more')
    return res.writeHead(200, { 'Content-Type': 'text/html' }).end(MORE);
  // Work queued behind each other: 40 loads whose load events each take 100 ms, and a button
  if (url.pathname === '/busy-input')
    return res.writeHead(200, { 'Content-Type': 'text/html' }).end(
      `<title>busy-input</title>
        <button id=b style="position:absolute;left:0;top:0;width:300px;height:100px">b</button>
        <script>
        const finished = [];
        let pressed;
        let clicked = false;
        const button = document.getElementById('b');
        button.onmousedown = () => { pressed = finished.length; };
        button.onclick = () => {
          clicked = true;
          document.title = 'clicked:' + JSON.stringify({ pressed, finished });
        };
        for (let i = 0; i < 40; i++) {
          const x = new XMLHttpRequest();
          x.onload = () => {
            const end = performance.now() + 100;
            while (performance.now() < end);
            finished.push(Date.now());
            if (!clicked) document.title = 'busy:' + finished.length;
          };
          x.open('GET', '/file.txt?' + i);
          x.send();
        }
        </script>`,
    );
  // Deferred and async scripts of 100 ms each: their order holds while input makes them yield
  if (url.pathname === '/script-order')
    return res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(
        `<title>scripts</title><script>window.order = []; document.addEventListener('DOMContentLoaded', () => order.push('dcl')); onload = () => { document.title = 'order:' + order.join(); };</script>${[0, 1, 2, 3, 4].map((i) => `<script defer src="/order.js?d${i}"></script>`).join('')}<script async src="/order.js?a"></script><p>scripts</p>`,
      );
  if (url.pathname === '/order.js')
    return res
      .writeHead(200, { 'Content-Type': 'text/javascript' })
      .end(
        `{ const end = performance.now() + 100; while (performance.now() < end); } order.push(${JSON.stringify(url.search.slice(1))});`,
      );
  if (url.pathname === '/untitled')
    return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<p>no title</p>');
  if (url.pathname === '/titled')
    return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>titled</title>');
  // An iframe that navigates after the page loaded (like an ad that rotates)
  if (url.pathname === '/late-frame')
    return res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(
        "<title>late-frame</title><iframe id=f></iframe><script>onload = () => setTimeout(() => { const f = document.getElementById('f'); f.onload = () => { document.title = 'late-frame:done'; }; f.src = '/file.txt'; }, 300);</script>",
      );
  // A page that keeps the engine thread busy, and answers that come only after 1.5 s
  if (url.pathname === '/ticker')
    return res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(
        "<title>tick:0</title><script>let n = 0; setInterval(() => { document.title = 'tick:' + ++n; }, 50);</script>",
      );
  if (url.pathname === '/late')
    return setTimeout(
      () => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>late</title>'),
      1500,
    );
  if (url.pathname === '/late-empty') return setTimeout(() => res.writeHead(204).end(), 1500);
  if (url.pathname === '/features')
    return res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(
        "<title>features</title><script>document.title = 'features:' + [typeof AudioContext, 'clipboard' in navigator, 'geolocation:' + typeof navigator.geolocation].join(':');</script>",
      );
  if (url.pathname === '/notify')
    return res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(
        "<title>notify</title><p>copy me</p><script>const n = new Notification('hello', { body: 'b', icon: 'https://tracker.invalid/i.png' }); n.onshow = () => { document.title = 'shown'; n.close(); }; n.onclose = () => { document.title = 'closed'; };</script>",
      );
  if (url.pathname === '/store')
    return res
      .writeHead(200, { 'Content-Type': 'text/html' })
      .end(
        "<title>store</title><script>localStorage.setItem('kept', 'yes'); document.title = 'stored';</script>",
      );
  if (url.pathname === '/file.txt')
    return res.writeHead(200, { 'Content-Type': 'text/plain' }).end('hello from the download');
  if (url.pathname === '/tone.wav') {
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (!range)
      return res
        .writeHead(200, {
          'Content-Type': 'audio/wav',
          'Content-Length': TONE.length,
          'Accept-Ranges': 'bytes',
        })
        .end(TONE);
    const start = Number(range[1]);
    const end = Math.min(range[2] ? Number(range[2]) : TONE.length - 1, TONE.length - 1);
    return res
      .writeHead(206, {
        'Content-Type': 'audio/wav',
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${TONE.length}`,
        'Accept-Ranges': 'bytes',
      })
      .end(TONE.subarray(start, end + 1));
  }
  res.writeHead(404).end();
});
const pagesPort = await listen(pages);
const PAGE_URL = `http://127.0.0.1:${pagesPort}/`;

// Test host page and relay of the server package (local addresses allowed, only for tests)
const stack = await startStack({ app: 'core' });
const ORIGIN = stack.origin;

// ------------------------------------------------------------- browser

const browser = await launch();
const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
const page = await context.newPage();
const consoleLines = [];
page.on('console', (message) => {
  consoleLines.push(message.text());
  if (VERBOSE) console.log('   [page]', message.text());
});
page.on('pageerror', (error) => console.log('   page error:', error.message));

async function waitForConsole(text, ms = WAIT) {
  for (
    const end = Date.now() + ms;
    Date.now() < end;
    await new Promise((resolve) => setTimeout(resolve, 100))
  )
    if (consoleLines.some((line) => line.includes(text))) return true;
  return false;
}

const waitFor = (fn, arg, ms = WAIT) =>
  page.waitForFunction(fn, arg, { timeout: ms, polling: 100 }).then(
    () => true,
    () => false,
  );

try {
  await page.goto(stack.app({ url: PAGE_URL }));
  const started = await page.evaluate(() => window.blHost.ready);
  const startError = await page.evaluate(() => window.blHost.error);
  check('createBrowser resolves', started === true, startError ? JSON.stringify(startError) : '');
  if (!started) throw new Error('no browser');
  check('state ready', (await page.evaluate(() => window.blTest.browser.state)) === 'ready');
  check(
    'blTest hook object',
    await page.evaluate(
      () =>
        [
          'view',
          'views',
          'open',
          'load',
          'eval',
          'pagePixel',
          'pageRow',
          'memory',
          'memoryPressure',
          'crash',
          'audioState',
          'mediaState',
          'rtcState',
          'framesShown',
        ].every((name) => typeof window.blTest[name] === 'function') &&
        window.blTest.views().length === 1,
    ),
  );

  // Navigation and title events, first paint, pixels of the page
  check(
    'navigation event',
    await waitFor((url) => window.blHost.events.includes(`navigation:${url}`), PAGE_URL),
  );
  check('title event', await waitFor(() => window.blTest.view()?.title === 'Core smoke'));
  check(
    'the view is an image named after its page for assistive technology',
    (await page.getByRole('img', { name: /^Core smoke \(/ }).count()) === 1,
  );
  check('load event', await waitFor(() => window.blHost.events.includes('load')));
  check(
    'page renders (pagePixel red)',
    await waitFor(() => {
      const [r, g, b] = window.blTest.pagePixel(50, 50);
      return r > 200 && g < 60 && b < 60;
    }),
    JSON.stringify(await page.evaluate(() => window.blTest.pagePixel(50, 50))),
  );
  check(
    'view properties',
    await page.evaluate(
      (url) => window.blTest.view().url === url && window.blTest.view().title === 'Core smoke',
      PAGE_URL,
    ),
  );

  // Keyboard into an input of the page
  await page.mouse.click(250, 35);
  await page.waitForTimeout(300);
  await page.keyboard.type('hello');
  check('typing into an input', await waitFor(() => window.blTest.view()?.title === 'typed:hello'));
  check(
    'user-activation event',
    await page.evaluate(() => window.blHost.events.includes('user-activation')),
  );

  // <select> popup through the selectPopup handler
  await page.evaluate(() => {
    window.blHost.selectAnswer = 2;
  });
  await page.mouse.click(250, 95);
  check(
    'select popup handler called',
    await waitFor(() => window.blHost.selectRequests.length > 0),
  );
  const request = await page.evaluate(() => window.blHost.selectRequests[0]);
  check(
    'select request data',
    request?.items?.join() === 'zero,one,two' && request.selectedIndex === 0,
    JSON.stringify(request),
  );
  check(
    'select answer reaches the page',
    await waitFor(() => window.blTest.view()?.title === 'select:two'),
  );

  // Download through the download event
  await page.mouse.click(250, 155);
  check('download event', await waitFor(() => window.blHost.downloads.length > 0));
  check(
    'download done',
    await waitFor(() => window.blHost.downloads[0]?.text === 'hello from the download'),
    JSON.stringify(await page.evaluate(() => window.blHost.downloads[0])),
  );

  // Web Audio: the audio worklet of the core plays what the page renders
  await page.mouse.click(250, 215);
  check('audio click', await waitFor(() => window.blTest.view()?.title === 'beep'));
  check(
    'audio worklet runs',
    await waitFor(
      () => {
        const state = window.blTest.audioState();
        return state.outputs > 0 && state.state === 'running' && state.peak > 0.01;
      },
      undefined,
      20000,
    ),
    JSON.stringify(await page.evaluate(() => window.blTest.audioState())),
  );

  // Media file through the service worker of the core (prefix from its scope)
  check(
    'media plays through the service worker',
    await waitFor(
      () => {
        const players = window.blTest.mediaState();
        return players.length > 0 && players.some((player) => player.time > 0.5);
      },
      undefined,
      30000,
    ),
    JSON.stringify(await page.evaluate(() => window.blTest.mediaState())),
  );
  check(
    'no warnings',
    (await page.evaluate(() => window.blHost.warnings.join())) === '',
    await page.evaluate(() => window.blHost.warnings.join()),
  );

  // ---------------------------------------------------------- second page
  const MORE_URL = `${PAGE_URL}more`;
  await page.evaluate((url) => window.blTest.load(url), MORE_URL);
  check('second page loads', await waitFor(() => window.blTest.view()?.title === 'More'));
  check(
    'console event',
    await waitFor(() => window.blHost.events.includes('console:log:more console')),
  );
  check(
    'console event with all arguments and format specifiers',
    await waitFor(() =>
      window.blHost.events.includes('console:log:styled text and 42% Object rest'),
    ),
    (await page.evaluate(() => window.blHost.events.filter((e) => e.includes('styled')).join())) ||
      'no event',
  );

  await page.evaluate(() => window.blTest.view().find('findme'));
  check(
    'find event with its text',
    await waitFor(() => window.blHost.events.includes('find:findme:3')),
    await page.evaluate(() => window.blHost.events.filter((e) => e.startsWith('find')).join()),
  );
  await page.evaluate(() => window.blTest.view().stopFind());

  await page.evaluate(() => window.blTest.view().print());
  check(
    'print event with a PDF',
    await waitFor(() => window.blHost.events.includes('print:application/pdf:true')),
  );

  await page.evaluate(() => window.blTest.view().viewSource());
  check(
    'viewSource asks for a view-source: tab',
    await waitFor(
      (url) => window.blHost.events.includes(`open-tab:foreground:view-source:${url}`),
      MORE_URL,
    ),
  );

  await page.evaluate(() => window.blTest.view().setZoom(1.5));
  check(
    'zoom event',
    await page.evaluate(
      () => window.blHost.events.includes('zoom:1.5') && window.blTest.view().zoom === 1.5,
    ),
  );
  await page.evaluate(() => window.blTest.view().setZoom(1));

  // File chooser handler -> upload into the engine file system -> File in the page
  await page.evaluate(() => {
    window.blHost.fileAnswer = [['a.txt', 'abc']];
  });
  await page.mouse.click(250, 35);
  check(
    'file chooser handler',
    await waitFor(() => window.blHost.events.includes('filechooser:false')),
  );
  check(
    'uploaded file reaches the page',
    await waitFor(() => window.blTest.view()?.title === 'file:a.txt:abc'),
  );

  // Dialog handler (synchronous)
  await page.mouse.click(250, 95);
  check(
    'dialogs answered by the handler',
    await waitFor(() => window.blTest.view()?.title === 'dialogs:true:answer'),
  );
  check(
    'dialog requests',
    await page.evaluate(() =>
      ['dialog:alert:a', 'dialog:confirm:c', 'dialog:prompt:p'].every((e) =>
        window.blHost.events.includes(e),
      ),
    ),
  );

  // The dialog handler answers later (a promise): the host page keeps running meanwhile
  await page.evaluate(() => {
    window.blHost.dialogMode = 'async';
    window.blHost.dialogDelay = 1500;
    window.blHost.events.length = 0;
    window.blTest.eval("document.title = 'More'");
  });
  await waitFor(() => window.blTest.view()?.title === 'More');
  await page.mouse.click(250, 95);
  check(
    'async dialog: the request arrives',
    await waitFor(() => window.blHost.events.includes('dialog:alert:a')),
  );
  const startedAt = Date.now();
  await page.evaluate(() => 1);
  const hostDelay = Date.now() - startedAt;
  check('async dialog: the host page is not blocked', hostDelay < 500, `${hostDelay} ms`);
  check(
    'async dialog: answers reach the page',
    await waitFor(() => window.blTest.view()?.title === 'dialogs:true:answer'),
    await page.evaluate(() => window.blTest.view()?.title),
  );
  check(
    'async dialog: no unresponsive event',
    !(await page.evaluate(() => window.blHost.events.includes('unresponsive'))),
  );
  await page.evaluate(() => {
    window.blHost.dialogMode = 'answer';
  });

  // Permission handler + geolocation of the devices service: 'dismiss' is not remembered, so
  // the page asks again; setPermission decides without asking
  await context.grantPermissions(['geolocation'], { origin: ORIGIN });
  await context.setGeolocation({ latitude: 47.25, longitude: 8.5 });
  await page.evaluate(() => {
    window.blHost.permissionAnswer = 'dismiss';
  });
  await page.mouse.click(250, 155);
  check(
    'permission handler',
    await waitFor(() => window.blHost.events.includes('permission:geolocation')),
  );
  check(
    'dismissed permission: denied for now',
    await waitFor(() => window.blTest.view()?.title === 'geoerror:1'),
    await page.evaluate(() => window.blTest.view()?.title),
  );
  // A document keeps the answer of its first geolocation request: new documents from here on
  await page.evaluate((origin) => {
    window.blHost.permissionAnswer = 'deny';
    window.blTest.browser.setPermission(origin, 'geolocation', 'grant');
    window.blTest.view().reload();
  }, new URL(PAGE_URL).origin);
  await waitFor(() => window.blTest.view()?.title === 'More');
  await page.mouse.click(250, 155);
  check(
    'setPermission grant: geolocation through the host without asking',
    await waitFor(() => window.blTest.view()?.title === 'geo:47.25'),
    await page.evaluate(() => window.blTest.view()?.title),
  );
  check(
    'setPermission grant: asked only once',
    (await page.evaluate(
      () => window.blHost.events.filter((e) => e === 'permission:geolocation').length,
    )) === 1,
  );
  await page.evaluate((origin) => {
    window.blTest.browser.setPermission(origin, 'geolocation', null);
    window.blTest.view().reload();
  }, new URL(PAGE_URL).origin);
  await waitFor(() => window.blTest.view()?.title === 'More');
  await page.mouse.click(250, 155);
  check(
    'setPermission null: the page is asked again',
    await waitFor(
      () => window.blHost.events.filter((e) => e === 'permission:geolocation').length === 2,
    ),
  );
  check(
    'and the denial applies',
    await waitFor(() => window.blTest.view()?.title === 'geoerror:1'),
    await page.evaluate(() => window.blTest.view()?.title),
  );

  // Cancelling a running download stops the engine request
  const downloadsBefore = await page.evaluate(() => window.blHost.downloadObjects.length);
  await page.mouse.click(250, 395);
  check(
    'slow download starts',
    await waitFor((count) => window.blHost.downloadObjects.length > count, downloadsBefore),
  );
  await page.waitForTimeout(500);
  const cancelled = await page.evaluate(() => {
    const download = window.blHost.downloadObjects.at(-1);
    download.cancel();
    return { state: download.state, error: download.error, view: download.view?.id };
  });
  check(
    'cancel(): state error Cancelled',
    cancelled.state === 'error' && cancelled.error === 'Cancelled' && cancelled.view > 0,
    JSON.stringify(cancelled),
  );
  for (let i = 0; i < 50 && !slowClosed; i++) await page.waitForTimeout(100);
  check('cancel(): the engine closes the request', slowClosed);

  // Tooltip of the element under the mouse on the canvas
  await page.mouse.move(420, 40);
  await page.mouse.move(440, 45);
  check(
    'tooltip on the canvas',
    await waitFor(() => window.blTest.view().canvas.title === 'find tip'),
    await page.evaluate(
      () =>
        `"${window.blTest.view().canvas.title}" ${window.blHost.events.filter((e) => e.startsWith('hover')).join()}`,
    ),
  );

  // Context menu request
  await page.mouse.click(500, 400, { button: 'right' });
  check(
    'context-menu event',
    await waitFor(() => window.blHost.events.some((e) => e.startsWith('context-menu:500,400'))),
  );

  // window.open: new-view, the host makes it the active view, close
  const openerId = await page.evaluate(() => window.blTest.view().id);
  await page.mouse.click(250, 215);
  check(
    'new-view event',
    await waitFor(() => window.blHost.events.some((e) => e.startsWith('new-view:'))),
  );
  const popup = await page.evaluate(() => ({
    id: window.blTest.view().id,
    count: window.blTest.views().length,
    opener: window.blHost.events.find((e) => e.startsWith('new-view:')),
  }));
  check(
    'new view has its opener and is active',
    popup.opener === `new-view:${openerId}` && popup.id !== openerId && popup.count === 2,
    JSON.stringify(popup),
  );
  check(
    'new view navigates',
    await waitFor((url) => window.blHost.events.includes(`popup-navigation:${url}`), PAGE_URL),
  );
  const closed = await page.evaluate(() => window.blTest.view().close());
  const afterClose = await page.evaluate(
    (id) => ({
      closedEvent: window.blHost.events.includes('popup-close'),
      gone: !window.blTest.browser.views.has(id),
      active: window.blTest.view().id,
    }),
    popup.id,
  );
  check(
    'close() of the new view',
    closed === true && afterClose.closedEvent && afterClose.gone && afterClose.active === openerId,
    JSON.stringify(afterClose),
  );

  // Paste through the API
  await page.mouse.click(250, 335);
  await page.evaluate(() => window.blTest.view().paste('pasted'));
  check('paste()', await waitFor(() => window.blTest.view()?.title === 'text:pasted'));

  // History
  await page.evaluate(() => window.blTest.view().back());
  check(
    'back()',
    await waitFor(
      (url) => window.blTest.view().url === url && window.blTest.view().canGoForward,
      PAGE_URL,
    ),
  );
  await page.evaluate(() => window.blTest.view().forward());
  check(
    'forward()',
    await waitFor(
      (url) => window.blTest.view().url === url && !window.blTest.view().canGoForward,
      MORE_URL,
    ),
  );
  check(
    'history',
    await page.evaluate(() => window.blTest.view().history?.entries?.length >= 2),
    JSON.stringify(await page.evaluate(() => window.blTest.view().history)),
  );

  // Watchdog: a busy page does not answer input for more than 10 s
  await page.mouse.click(250, 275);
  await page.waitForTimeout(500);
  await page.keyboard.press('a');
  check(
    'unresponsive event',
    await waitFor(() => window.blHost.events.includes('unresponsive'), undefined, 15000),
  );
  check(
    'responsive event',
    await waitFor(() => window.blHost.events.includes('responsive'), undefined, 15000),
  );
  check(
    'page runs again after the hang',
    await waitFor(() => window.blTest.view()?.title === 'hang done'),
  );

  await page.evaluate(() => window.blTest.memoryPressure());
  check(
    'memory-pressure event (debug)',
    await page.evaluate(() => window.blHost.events.includes('memory-pressure')),
  );
  check('debug memory', (await page.evaluate(() => window.blTest.memory())) > 1e8);
  const used = await page.evaluate(() => window.blTest.browser.debug.memoryUsed());
  check(
    'debug memoryUsed',
    used > 1e6 && used < (await page.evaluate(() => window.blTest.memory())),
    String(used),
  );

  // Features of the default services reach the pages (webrtc is opt-in)
  await page.evaluate((url) => window.blTest.load(url), `${PAGE_URL}features`);
  check(
    'default services: features present',
    await waitFor(
      () => window.blTest.view()?.title === 'features:function:true:geolocation:object',
    ),
    await page.evaluate(() => window.blTest.view()?.title),
  );

  // The loading progress belongs to the page: an iframe that navigates after the load does not
  // show it again
  const before = await page.evaluate(() => window.blHost.events.length);
  await page.evaluate((url) => window.blTest.load(url), `${PAGE_URL}late-frame`);
  check(
    'progress only for the page load',
    await waitFor(() => window.blTest.view()?.title === 'late-frame:done'),
    await page.evaluate(() => window.blTest.view()?.title),
  );
  const progress = await page.evaluate((start) => {
    const events = window.blHost.events.slice(start);
    const load = events.indexOf('load');
    return { during: events.slice(0, load), after: events.slice(load + 1) };
  }, before);
  check(
    'progress: page load reaches 1, the late iframe reports none',
    progress.during.includes('progress:1') &&
      !progress.after.some((e) => e.startsWith('progress:')),
    JSON.stringify(progress),
  );

  // A page without <title> after one with a title: the title is empty, not the last page's
  await page.evaluate((url) => window.blTest.load(url), `${PAGE_URL}untitled`);
  check(
    'page without a title: empty title',
    await waitFor(
      (url) => window.blTest.view()?.url === url && window.blTest.view().title === '',
      `${PAGE_URL}untitled`,
      15000,
    ),
    await page.evaluate(() => window.blTest.view()?.title),
  );

  // Back from the back/forward cache to it: its address, then its empty title, never the title of
  // the page being left
  await page.evaluate((url) => window.blTest.load(url), `${PAGE_URL}titled`);
  await waitFor(() => window.blTest.view()?.title === 'titled');
  const backStart = await page.evaluate(() => window.blHost.events.length);
  await page.evaluate(() => window.blTest.view().back());
  check(
    'back to a page without a title: empty title',
    await waitFor(
      (url) => window.blTest.view()?.url === url && window.blTest.view().title === '',
      `${PAGE_URL}untitled`,
      15000,
    ),
    await page.evaluate(() => window.blTest.view()?.title),
  );
  const backEvents = await page.evaluate(
    (start) => window.blHost.events.slice(start).filter((e) => /^(navigation|title):/.test(e)),
    backStart,
  );
  const arrived = backEvents.indexOf(`navigation:${PAGE_URL}untitled`);
  check(
    'back: title events only after the address of the restored page',
    arrived >= 0 &&
      backEvents.slice(arrived).includes('title:') &&
      !backEvents.slice(0, arrived).some((e) => e.startsWith('title:')),
    JSON.stringify(backEvents),
  );
  await page.evaluate(() => window.blTest.view().forward());
  check(
    'forward to a page with a title: its title',
    await waitFor(
      (url) => window.blTest.view()?.url === url && window.blTest.view().title === 'titled',
      `${PAGE_URL}titled`,
      15000,
    ),
    await page.evaluate(() => window.blTest.view()?.title),
  );

  // Deferred scripts keep their order and run before DOMContentLoaded while input waits
  await page.evaluate((url) => window.blTest.load(url), `${PAGE_URL}script-order`);
  const moving = (async () => {
    for (let i = 0; i < 60; i++) {
      await page.mouse.move(100 + (i % 50), 300);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
  const ordered = await waitFor(() => window.blTest.view()?.title?.startsWith('order:'));
  await moving;
  const order = (await page.evaluate(() => window.blTest.view()?.title)).slice(6).split(',');
  const deferred = order.filter((name) => /^d\d$/.test(name));
  check(
    'deferred scripts in order before DOMContentLoaded while input waits',
    ordered &&
      deferred.join() === 'd0,d1,d2,d3,d4' &&
      order.indexOf('dcl') > order.indexOf('d4') &&
      order.includes('a'),
    `${ordered} ${order.join()}`,
  );

  // Input before queued work: a click while load events of 100 ms each wait runs after one or two
  // of them, not after the whole queue (about 10 locally before)
  await page.evaluate((url) => window.blTest.load(url), `${PAGE_URL}busy-input`);
  const busyStarted = await waitFor(
    () => Number(window.blTest.view()?.title?.match(/^busy:(\d+)$/)?.[1]) >= 2,
  );
  // Match each host event to its page handler. The last title can lag behind the
  // actual work, and the host may send the release much later than the press.
  await page.evaluate(() => {
    window.inputTimes = {};
    for (const event of ['pointerdown', 'pointerup']) {
      window.addEventListener(
        event,
        () => {
          window.inputTimes[event] = Date.now();
        },
        { capture: true, once: true },
      );
    }
  });
  await page.mouse.click(150, 50);
  const clicked = await waitFor(() => /^clicked:/.test(window.blTest.view()?.title ?? ''));
  const { pointerdown, pointerup } = await page.evaluate(() => window.inputTimes);
  const { pressed, finished = [] } = clicked
    ? JSON.parse(await page.evaluate(() => window.blTest.view().title.slice('clicked:'.length)))
    : {};
  const countBefore = (time) => finished.filter((end) => end < time).length;
  const down = countBefore(pointerdown);
  const up = countBefore(pointerup);
  check(
    'input runs before queued work',
    busyStarted &&
      clicked &&
      pointerdown <= pointerup &&
      down >= 2 &&
      up <= 35 &&
      pressed - down <= 4 &&
      finished.length - up <= 4,
    `press ${down} -> ${pressed}, release ${up} -> ${finished.length}`,
  );

  // Error page of the engine (English default template) for a host that does not exist
  const FAILING_URL = 'http://does-not-exist.invalid/';
  await page.evaluate((url) => window.blTest.load(url), FAILING_URL);
  check(
    'error page commit',
    await waitFor(() => window.blHost.events.includes('commit:network')),
    await page.evaluate(() => window.blHost.events.filter((e) => e.startsWith('commit')).join()),
  );
  check(
    'error page keeps the address',
    await waitFor((url) => window.blTest.view().url === url, FAILING_URL),
  );
  await page.evaluate(() =>
    window.blTest.eval(
      "document.querySelector('h1').textContent + '|' + document.querySelector('.code').textContent",
    ),
  );
  check(
    'error page in English',
    await waitForConsole("This site can't be reached|ERR_NAME_NOT_RESOLVED"),
    consoleLines.filter((line) => line.includes('[eval')).join(' / '),
  );

  // GPU context loss of the engine (debug): the page is painted again afterwards
  await page.evaluate((url) => window.blTest.load(url), PAGE_URL);
  check('page again', await waitFor(() => window.blTest.view()?.title === 'Core smoke'));
  await page.evaluate(() => window.blTest.browser.debug.gpu('lose'));
  await page.waitForTimeout(500);
  await page.evaluate(() => window.blTest.browser.debug.gpu('restore'));
  await page.evaluate(() =>
    window.blTest.eval("document.getElementById('red').style.background = '#0000ff'"),
  );
  check(
    'renders after GPU context loss and restore',
    await waitFor(() => {
      const [r, g, b] = window.blTest.pagePixel(50, 50);
      return r < 60 && g < 60 && b > 200;
    }),
    JSON.stringify(await page.evaluate(() => window.blTest.pagePixel(50, 50))),
  );

  // API errors
  const errors = await page.evaluate(async () => {
    const { createBrowser, clearStorage } = await import('@browser-lite/core');
    const codeOf = (promise) =>
      promise.then(
        () => 'resolved',
        (error) => error.code,
      );
    const transport = new EventTarget();
    transport.openTCP = () => {};
    transport.connected = true;
    return {
      running: await codeOf(createBrowser({ engineUrl: '/engine/', transport })),
      namespace: await codeOf(
        createBrowser({ engineUrl: '/engine/', transport, storage: { namespace: 'Bad!' } }),
      ),
      env: await codeOf(
        createBrowser({ engineUrl: '/engine/', transport, engine: { env: { BL_FEATURES: '' } } }),
      ),
      crossOrigin: await codeOf(
        createBrowser({ engineUrl: 'https://example.com/engine/', transport }),
      ),
      clear: await codeOf(clearStorage('Bad!')),
    };
  });
  check(
    'second createBrowser while running: already-running',
    errors.running === 'already-running',
    errors.running,
  );
  check('bad namespace: invalid-options', errors.namespace === 'invalid-options', errors.namespace);
  check('core-owned env key: invalid-options', errors.env === 'invalid-options', errors.env);
  check(
    'cross-origin engine: invalid-options',
    errors.crossOrigin === 'invalid-options',
    errors.crossOrigin,
  );
  check(
    'clearStorage bad namespace: invalid-options',
    errors.clear === 'invalid-options',
    errors.clear,
  );

  // A trap in WebAssembly of the embedding page is no engine crash
  await page.evaluate(() => {
    const bytes = [
      0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 7, 5, 1, 1, 0x66, 0, 0,
      0x0a, 5, 1, 3, 0, 0, 0x0b,
    ];
    const { f } = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(bytes))).exports;
    setTimeout(f);
  });
  await page.waitForTimeout(500);
  check(
    'foreign WebAssembly trap is no crash',
    (await page.evaluate(() => window.blTest.browser.state)) === 'ready',
  );

  // Crash (engine test hook, needs debug): crash event with the WebAssembly stack in the reason,
  // state crashed
  await page.evaluate(() => window.blTest.crash('abort'));
  check(
    'crash event',
    await waitFor(() => window.blHost.events.some((e) => e.startsWith('crash:'))),
  );
  const crashReasons = () =>
    page.evaluate(() =>
      window.blHost.events.filter((e) => e.startsWith('crash:')).map((e) => e.slice(6)),
    );
  const [abortReason = ''] = await crashReasons();
  check(
    'crash reason of abort(): error and WebAssembly stack, bounded',
    abortReason.includes('Aborted(') &&
      /wasm-function\[\d+\]/.test(abortReason) &&
      abortReason.length <= 4096,
    abortReason.slice(0, 600),
  );
  const crashed = await page.evaluate(() => {
    let code = '';
    try {
      window.blTest.browser.createView();
    } catch (error) {
      code = error.code;
    }
    return { state: window.blTest.browser.state, code };
  });
  check(
    'crashed state',
    crashed.state === 'crashed' && crashed.code === 'crashed',
    JSON.stringify(crashed),
  );

  // destroy() and a new browser on the same page
  const destroyed = await page.evaluate(async () => {
    const browser = window.blTest.browser;
    const view = window.blTest.view();
    await window.blHost.stop();
    let code = '';
    try {
      browser.createView();
    } catch (error) {
      code = error.code;
    }
    return {
      state: browser.state,
      closed: view.closed,
      canvases: document.querySelectorAll('canvas').length,
      code,
      events: window.blHost.events.includes('close'),
    };
  });
  check('destroy: state destroyed', destroyed.state === 'destroyed', JSON.stringify(destroyed));
  check(
    'destroy: view closed and canvas removed',
    destroyed.closed && destroyed.canvases === 0 && destroyed.events,
  );
  check('createView after destroy: destroyed', destroyed.code === 'destroyed');
  // The second browser runs without services: no features for the pages, but copy in a page
  // still reaches the host clipboard
  const second = await page.evaluate(() => {
    window.blHost.listenNewView = false;
    return window.blHost.start({ services: [] }).then(
      () => 'ready',
      () => window.blHost.error?.code,
    );
  });
  check('second createBrowser after destroy', second === 'ready', second);
  if (second !== 'ready') throw new Error('no second browser');
  // Without a new-view listener a popup loads its address in the opener
  await page.evaluate((url) => window.blTest.load(url), `${PAGE_URL}more`);
  check(
    'second browser: page with a popup button',
    await waitFor(() => window.blTest.view()?.title === 'More'),
  );
  await page.mouse.click(250, 215);
  check(
    'no new-view listener: the popup address loads in the opener',
    await waitFor(
      (url) =>
        window.blTest.view()?.url === url &&
        window.blTest.view()?.title === 'Core smoke' &&
        window.blTest.browser.views.size === 1,
      PAGE_URL,
    ),
    await page.evaluate(() => `${window.blTest.view()?.url} ${window.blTest.browser.views.size}`),
  );
  await page.evaluate((url) => window.blTest.load(url), PAGE_URL);
  check(
    'second browser renders',
    await waitFor(() => {
      const [r, g, b] = window.blTest.pagePixel(50, 50);
      return r > 200 && g < 60 && b < 60;
    }),
  );
  await page.evaluate((url) => window.blTest.load(url), `${PAGE_URL}features`);
  check(
    'services: [] gives the pages no features',
    await waitFor(
      () => window.blTest.view()?.title === 'features:undefined:false:geolocation:object',
    ),
    await page.evaluate(() => window.blTest.view()?.title),
  );
  await context.grantPermissions(permissions(['clipboard-read', 'clipboard-write']), {
    origin: ORIGIN,
  });
  await page.evaluate(() => navigator.clipboard.writeText('before'));
  await page.evaluate((url) => window.blTest.load(url), MORE_URL);
  await waitFor(() => window.blTest.view()?.title === 'More');
  await page.evaluate(() => {
    window.blTest.view().command('SelectAll');
    window.blTest.view().command('Copy');
  });
  check(
    'copy reaches the host clipboard without devices()',
    await waitFor(
      async () => (await navigator.clipboard.readText().catch(() => '')).includes('findme'),
      undefined,
      10000,
    ),
    await page.evaluate(() => navigator.clipboard.readText().catch((error) => error.message)),
  );
  // A WebAssembly trap in the engine thread (worker error event) is a crash
  await page.evaluate(() => window.blTest.crash('trap'));
  check(
    'trap in the engine: crash event',
    await waitFor(() => window.blHost.events.filter((e) => e.startsWith('crash:')).length === 2),
    await page.evaluate(() =>
      window.blHost.events.filter((e) => e.startsWith('crash:')).join(' | '),
    ),
  );
  const trapReason = (await crashReasons())[1] ?? '';
  check(
    'crash reason of a trap: error and WebAssembly stack',
    /\bunreachable\b/i.test(trapReason) && /wasm-function\[\d+\]/.test(trapReason),
    trapReason.slice(0, 600),
  );
  // A crashed browser is destroyed and replaced in the same page, this time with handlers of
  // the integrator for notifications and copy
  const third = await page.evaluate(async () => {
    await window.blHost.stop();
    window.blHost.listenNewView = true;
    const { defaultServices, devices } = await import('@browser-lite/core');
    const shown = [];
    window.blHost.notifications = shown;
    window.blHost.copied = [];
    const notifications = {
      show(notification) {
        const { title, body, icon, view } = notification;
        shown.push(`${title}:${body}:${icon}:${view?.id ?? 0}`);
        notification.signal.addEventListener('abort', () => {
          shown.push('closed');
          notification.closed();
        });
        notification.shown();
      },
    };
    return window.blHost
      .start({
        services: [
          ...defaultServices().filter((service) => service.name !== 'devices'),
          devices({ notifications }),
        ],
        handlers: {
          clipboardWrite: ({ text }) => {
            window.blHost.copied.push(text);
          },
        },
      })
      .then(
        () => 'ready',
        () => window.blHost.error?.code,
      );
  });
  check('new browser after a crash', third === 'ready', third);
  check(
    'it renders',
    await waitFor(() => {
      const [r, g, b] = window.blTest.pagePixel(50, 50);
      return r > 200 && g < 60 && b < 60;
    }),
  );
  await page.evaluate((origin) => {
    window.blTest.browser.setPermission(origin, 'notifications', 'grant');
  }, new URL(PAGE_URL).origin);
  await page.evaluate((url) => window.blTest.load(url), `${PAGE_URL}notify`);
  check(
    'notification handler: shown, closed by the page',
    await waitFor(() => window.blTest.view()?.title === 'closed'),
    await page.evaluate(() => window.blTest.view()?.title),
  );
  const shown = await page.evaluate(() => ({
    list: window.blHost.notifications,
    view: window.blTest.view().id,
  }));
  check(
    'notification handler: data, view and no remote icon',
    shown.list.join('|') === `hello:b::${shown.view}|closed`,
    JSON.stringify(shown),
  );
  await page.evaluate(() => {
    window.blTest.view().command('SelectAll');
    window.blTest.view().command('Copy');
  });
  check(
    'clipboardWrite handler gets the copied text',
    await waitFor(() => window.blHost.copied.some((text) => text.includes('copy me'))),
    await page.evaluate(() => JSON.stringify(window.blHost.copied)),
  );
  await page.evaluate(() => window.blHost.stop());
  await page.close();

  // Leaving a page: it pauses until the answer of the new page arrives (the commit does not wait
  // behind its work), runs on when the navigation ends without a page, and comes back running
  // from the back/forward cache
  const leave = await context.newPage();
  await leave.goto(stack.app({ url: `${PAGE_URL}ticker` }));
  const tick = () => leave.evaluate(() => Number(window.blTest.view()?.title?.split(':')[1] ?? -1));
  await leave.waitForFunction(
    () => Number(window.blTest.view()?.title?.match(/^tick:(\d+)$/)?.[1]) >= 3,
    undefined,
    { timeout: WAIT },
  );
  await leave.evaluate((url) => window.blTest.view().load(url), `${PAGE_URL}late-empty`);
  await leave.waitForTimeout(300);
  const pausedFrom = await tick();
  await leave.waitForTimeout(800);
  const pausedTo = await tick();
  check('a page being left pauses', pausedTo === pausedFrom, `${pausedFrom} -> ${pausedTo}`);
  await leave.waitForTimeout(1200);
  const resumedFrom = await tick();
  await leave.waitForTimeout(500);
  check(
    'it runs on when the navigation brings no page (204)',
    (await tick()) > resumedFrom,
    `${resumedFrom} -> ${await tick()}`,
  );
  await leave.evaluate((url) => window.blTest.view().load(url), `${PAGE_URL}late`);
  check(
    'the new page commits after its answer',
    await leave
      .waitForFunction(() => window.blTest.view()?.title === 'late', undefined, { timeout: WAIT })
      .then(
        () => true,
        () => false,
      ),
  );
  await leave.evaluate(() => window.blTest.view().back());
  await leave.waitForFunction(() => window.blTest.view()?.title?.startsWith('tick:'), undefined, {
    timeout: WAIT,
  });
  const backFrom = await tick();
  await leave.waitForTimeout(500);
  check(
    'back from the cache: the page runs again',
    (await tick()) > backFrom,
    `${backFrom} -> ${await tick()}`,
  );
  await leave.evaluate(() => window.blHost.stop());
  await leave.close();

  // Storage: OPFS namespace, Web Lock across tabs, beforeStart, clearStorage; the host's screen
  const storageQuery = (extra) => stack.app({ url: PAGE_URL, persistent: '1', ...extra });
  const first = await context.newPage();
  await first.goto(storageQuery({ url: `${PAGE_URL}device` }));
  check(
    'persistent browser starts',
    (await first.evaluate(() => window.blHost.ready)) === true,
    JSON.stringify(await first.evaluate(() => window.blHost.error)),
  );
  const firstState = await first.evaluate(() => ({
    persistent: window.blTest.browser.storage.persistent,
    directory: window.blTest.browser.storage.directory?.name,
    beforeStart: window.blHost.beforeStart,
  }));
  check(
    'storage namespace directory and beforeStart',
    firstState.persistent &&
      firstState.directory === 'browserlite' &&
      firstState.beforeStart === 'browserlite',
    JSON.stringify(firstState),
  );
  // A desktop host: its screen, a fine pointer, WebKitGTK's desktop identity (#667, #670). The
  // host's screen is the viewport in Chromium, the X screen in Firefox
  const hostScreen = await first.evaluate(() => `${screen.width}:${screen.height}`);
  check(
    'the page sees the host screen and the desktop identity',
    await first
      .waitForFunction(
        (size) => window.blTest.view()?.title === `${size}:1:false:false:Linux x86_64:true`,
        hostScreen,
        { timeout: WAIT },
      )
      .then(
        () => true,
        () => false,
      ),
    await first.evaluate(() => window.blTest.view()?.title),
  );
  const secondTab = await context.newPage();
  await secondTab.goto(storageQuery({ url: PAGE_URL }));
  check('second tab starts', (await secondTab.evaluate(() => window.blHost.ready)) === true);
  check(
    'second tab: warning storage-locked, memory only',
    await secondTab
      .waitForFunction(
        () =>
          window.blHost.warnings.includes('storage-locked') &&
          !window.blTest.browser.storage.persistent,
        undefined,
        { timeout: WAIT },
      )
      .then(
        () => true,
        () => false,
      ),
  );
  const clearLocked = await secondTab.evaluate(async () => {
    const { clearStorage } = await import('@browser-lite/core');
    return clearStorage().then(
      () => 'cleared',
      (error) => error.code,
    );
  });
  check('clearStorage while in use: storage-locked', clearLocked === 'storage-locked', clearLocked);
  await first.close({ runBeforeUnload: false });
  const cleared = await secondTab.evaluate(async () => {
    const { clearStorage } = await import('@browser-lite/core');
    for (let i = 0; i < 50; i++) {
      const result = await clearStorage().then(
        () => 'cleared',
        (error) => error.code,
      );
      if (result !== 'storage-locked') return result;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    return 'still locked';
  });
  check('clearStorage after the tab closed', cleared === 'cleared', cleared);
  await secondTab.close();

  // Own storage namespace: OPFS directory, Cache API prefix, clearStorage(namespace)
  const NS = 'smoke_ns';
  const own = await context.newPage();
  await own.goto(storageQuery({ url: `${PAGE_URL}store`, namespace: NS }));
  check(
    'browser with its own namespace starts',
    (await own.evaluate(() => window.blHost.ready)) === true,
    JSON.stringify(await own.evaluate(() => window.blHost.error)),
  );
  const ownState = await own.evaluate(() => ({
    directory: window.blTest.browser.storage.directory?.name,
    beforeStart: window.blHost.beforeStart,
  }));
  check(
    'own namespace directory and beforeStart',
    ownState.directory === NS && ownState.beforeStart === NS,
    JSON.stringify(ownState),
  );
  check(
    'page stores in the own namespace',
    await own
      .waitForFunction(() => window.blTest.view()?.title === 'stored', undefined, { timeout: WAIT })
      .then(
        () => true,
        () => false,
      ),
  );
  const ownFiles = await own.evaluate(async (ns) => {
    // Without waiting on the main thread: Firefox lets the engine write only then
    window.blTest.browser.storage.flush();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const root = await navigator.storage.getDirectory();
    const names = [];
    for await (const name of root.keys()) names.push(name);
    const files = [];
    const walk = async (dir, prefix) => {
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind === 'directory') await walk(handle, `${prefix}${name}/`);
        else files.push(prefix + name);
      }
    };
    await walk(await root.getDirectoryHandle(ns), '');
    return { names, files, caches: await caches.keys() };
  }, NS);
  check(
    'OPFS root holds the namespace directory with files',
    ownFiles.names.includes(NS) && ownFiles.files.length > 0,
    JSON.stringify(ownFiles),
  );
  check(
    'own namespace caches exist',
    ownFiles.caches.includes(`${NS}-http-v3`),
    ownFiles.caches.join(),
  );
  check(
    'caches only with the prefixes of the namespaces',
    ownFiles.caches.every((name) => name.startsWith(`${NS}-`) || name.startsWith('browserlite-')),
    ownFiles.caches.join(),
  );
  const ownCleared = await own.evaluate(async (ns) => {
    await window.blHost.stop();
    const { clearStorage } = await import('@browser-lite/core');
    const result = await clearStorage(ns).then(
      () => 'cleared',
      (error) => error.code,
    );
    const root = await navigator.storage.getDirectory();
    const names = [];
    for await (const name of root.keys()) names.push(name);
    return {
      result,
      names,
      caches: (await caches.keys()).filter((name) => name.startsWith(`${ns}-`)),
    };
  }, NS);
  check(
    'clearStorage(namespace) removes directory and caches',
    ownCleared.result === 'cleared' &&
      !ownCleared.names.includes(NS) &&
      ownCleared.caches.length === 0,
    JSON.stringify(ownCleared),
  );
  await own.close();
} catch (error) {
  check('test ran through', false, error.message);
} finally {
  await browser.close();
  pages.close();
}
finish();
