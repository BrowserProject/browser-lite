// Input and page interaction in the demo UI (the engine side is tests/core/input-test.mjs): native
// downloads and the status line of a failed one, mailto: to the host browser, popups as tabs,
// dialogs in the page with the origin, suppressed in background tabs and limited in bursts, the
// context menu of the ui package, the <select> popup (mouse, keyboard, Esc, the element restyled
// during the press), the suggestions of a datalist, the link status bubble and the tooltip, the
// hidden color and date inputs of the host (closed when the page removes the field), the find bar,
// zoom shortcuts, Ctrl + mouse wheel with the zoom indicator and fullscreen of the page area.
//
//   node tests/demo/input-test.mjs [engine-dir]
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  TIMEOUT,
  answerPageDialogs,
  buildDir,
  canvasOrigin,
  check,
  collect,
  finish,
  hasFullscreen,
  launch,
  screenshot,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 240000);

const PAGE = `<!doctype html>
<html><head><title>Input test</title>
<style>
  body { margin: 0; font: 16px sans-serif; height: 3000px; }
  #popup { position: absolute; left: 20px; top: 130px; }
  #download { position: absolute; left: 20px; top: 170px; }
  #fs { position: absolute; left: 20px; top: 250px; width: 120px; height: 30px; }
  #sel { position: absolute; left: 20px; top: 300px; width: 120px; height: 26px; }
  #hoverlink { position: absolute; left: 20px; top: 345px; }
  #color { position: absolute; left: 20px; top: 380px; width: 60px; height: 30px; }
  #date { position: absolute; left: 20px; top: 430px; width: 160px; height: 26px; }
  #gone { position: absolute; left: 250px; top: 430px; width: 160px; height: 26px; }
  #under { position: absolute; left: 250px; top: 520px; width: 200px; height: 60px; background: #cde; }
  #city { position: absolute; left: 20px; top: 480px; width: 200px; height: 26px; }
  #missing { position: absolute; left: 600px; top: 110px; }
  #mail { position: absolute; left: 600px; top: 150px; }
  #map { position: absolute; left: 600px; top: 400px; width: 150px; height: 100px; background: rgb(255, 160, 0); }
  #rich { position: absolute; left: 250px; top: 300px; width: 250px; height: 40px; }
</style></head>
<body>
<a id="popup" href="/popup.html" target="_blank">Popup</a>
<a id="download" href="/file.txt">Download</a>
<button id="fs">Fullscreen</button>
<select id="sel"><option value="a">One</option><optgroup label="Group"><option value="b">Two</option><option value="c">Three</option></optgroup></select>
<a id="hoverlink" href="/target" title="A tip">Hover here</a>
<input id="color" type="color" value="#112233">
<input id="date" type="date" value="2026-10-12">
<input id="gone" type="date">
<div id="under"></div>
<input id="city" list="cities" autocomplete="off">
<datalist id="cities"><option value="Zurich"><option value="Zug" label="Canton Zug"><option value="Bern"></datalist>
<div id="own-menu" style="position:absolute;left:400px;top:20px;width:150px;height:60px;background:#ddd">own menu</div>
<a id="missing" download href="/missing.txt">404</a>
<a id="mail" href="mailto:info@example.com?subject=Hello">Mail</a>
<div id="map"></div>
<div id="rich" contenteditable>rich text</div>
<script>
  document.getElementById('own-menu').addEventListener('contextmenu', (e) => {
    e.preventDefault();
    console.log('RESULT ownmenu=1');
  });
  document.getElementById('fs').addEventListener('click', () => {
    document.documentElement.requestFullscreen().then(() => console.log('RESULT fs=ok'), (e) => console.log('RESULT fs=' + e.name));
  });
  document.addEventListener('fullscreenchange', () => {
    console.log(document.fullscreenElement ? 'RESULT fson=1' : 'RESULT fsoff=1');
  });
  const sel = document.getElementById('sel');
  sel.addEventListener('change', () => console.log('RESULT select=' + sel.value));
  const color = document.getElementById('color');
  color.addEventListener('change', () => console.log('RESULT color=' + color.value));
  const date = document.getElementById('date');
  date.addEventListener('change', () => console.log('RESULT date=' + date.value));
  // A field that goes away while its picker is open, the area below it takes the next click
  const gone = document.getElementById('gone');
  gone.addEventListener('focus', () => setTimeout(() => {
    gone.remove();
    console.log('RESULT gone=1');
  }, 1500));
  document.getElementById('under').addEventListener('pointerdown', () => console.log('RESULT under=1'));
  const city = document.getElementById('city');
  city.addEventListener('input', () => console.log('RESULT city=' + city.value));
  window.addEventListener('resize', () => console.log('RESULT width=' + window.innerWidth));
  // A "map" zooms itself with Ctrl + wheel
  let mapZooms = 0;
  document.getElementById('map').addEventListener('wheel', (e) => {
    if (e.ctrlKey) {
      e.preventDefault();
      console.log('RESULT mapzoom=' + ++mapZooms);
    }
  }, { passive: false });
  // An editor with its own find, Ctrl+L and Ctrl+D (like Google Docs or Monaco)
  const rich = document.getElementById('rich');
  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey && ['f', 'l', 'd'].includes(e.key) && document.activeElement === rich) {
      e.preventDefault();
      console.log('RESULT own' + e.key + '=1');
    }
  }, true);
  rich.addEventListener('input', () => console.log('RESULT underline=' + document.queryCommandState('underline')));
  console.log('RESULT ready=1');
</script>
</body></html>`;

const POPUP =
  '<!doctype html><title>Popup page</title><p>I am a popup</p><script>console.log("RESULT popup=" + document.title)</script>';

const { url: siteURL } = await serve((req, res) => {
  if (req.url === '/') res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE);
  else if (req.url === '/popup.html')
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(POPUP);
  else if (req.url === '/file.txt')
    res
      .writeHead(200, {
        'Content-Type': 'text/plain',
        'Content-Disposition': 'attachment; filename="greeting.txt"',
      })
      .end('Content of the download\n');
  else res.writeHead(404).end();
});

const stack = await startStack({ app: 'demo', token: 'input-token-0123456789abcdef' });
const browser = await launch();
const context = await browser.newContext({
  viewport: { width: 1000, height: 700 },
  acceptDownloads: true,
});
const page = await context.newPage();
const results = collect(page, /RESULT (\w+)=(.*?)(\s+\(|$)/);
const result = (key, timeout = 30000) => results.wait(key, timeout);

await page.goto(stack.app({ url: siteURL }));
check('page ready', (await result('ready', TIMEOUT)) === '1');

// Position in the canvas of the active tab -> position in the window
async function at(x, y) {
  const box = await canvasOrigin(page);
  return [box.x + x, box.y + y];
}

// 1) Download (Content-Disposition: attachment): the demo saves it with the host browser
const downloadPromise = page.waitForEvent('download', { timeout: 30000 }).catch(() => null);
await page.mouse.click(...(await at(40, 178)));
const download = await downloadPromise;
if (download) {
  const file = path.join(buildDir, 'e2e-download.txt');
  await download.saveAs(file);
  check(
    'download saved by the host browser',
    download.suggestedFilename() === 'greeting.txt' &&
      readFileSync(file, 'utf8') === 'Content of the download\n',
    download.suggestedFilename(),
  );
} else {
  check('download saved by the host browser', false, 'no download event');
}

// 2) 404: no file, but an error in the status line like in Chrome
let missingDownload = false;
const onMissing = () => {
  missingDownload = true;
};
page.on('download', onMissing);
await page.mouse.click(...(await at(610, 118)));
const missingStatus = await page
  .waitForFunction(
    () => document.getElementById('status').textContent.startsWith('Download failed'),
    null,
    { timeout: 15000 },
  )
  .then(
    () => page.evaluate(() => document.getElementById('status').textContent),
    () => null,
  );
page.off('download', onMissing);
check(
  'download 404 shows an error',
  missingStatus === 'Download failed: missing.txt (HTTP 404)' && !missingDownload,
  String(missingStatus),
);

// 3) Addresses of other apps go to the host browser in a window of their own (noopener). The demo's
// page never navigates for them (its beforeunload would show it): a web mailer that handles mailto:,
// the fallback address of an intent: or an error page would take the place of the demo
await page.evaluate(() => {
  window.__opened = [];
  window.open = (...args) => {
    window.__opened.push(args);
    return null;
  };
  window.__left = 0;
  addEventListener('beforeunload', () => window.__left++);
});
for (const url of [
  'mailto:info@example.com?subject=Hello',
  'intent://x#Intent;scheme=none;S.browser_fallback_url=https%3A%2F%2Fother.example;end',
  'ws://x/',
]) {
  const scheme = url.slice(0, url.indexOf(':') + 1);
  await page.evaluate((url) => {
    window.__opened = [];
    window.blTest.eval(`document.getElementById('mail').href = ${JSON.stringify(url)}`);
  }, url);
  await page.mouse.click(...(await at(610, 158)));
  await page
    .waitForFunction(() => window.__opened.length > 0, null, { timeout: 10000 })
    .catch(() => {});
  const { opened, left, status } = await page.evaluate(() => ({
    opened: window.__opened,
    left: window.__left,
    status: document.getElementById('status').textContent,
  }));
  check(
    `${scheme} to the host browser in its own window`,
    JSON.stringify(opened) === JSON.stringify([[url, '_blank', 'noopener']]),
    JSON.stringify(opened),
  );
  check(`${scheme} the demo's page does not navigate`, left === 0, `${left} navigations`);
  check(`${scheme} in the status line`, status === `Opened externally: ${url}`, status);
}

// 4) Popup (target=_blank) becomes a new tab
await page.mouse.click(...(await at(40, 138)));
const popup = await result('popup');
const tabCount = await page.evaluate(() => document.querySelectorAll('#tab-list .tab').length);
check(
  'popup as a new tab',
  popup === 'Popup page' && tabCount === 2,
  `title ${popup}, ${tabCount} tabs`,
);
await page.click('#tab-list .tab:first-child .title');

// 5) Dialogs in the page area: with the origin of the page; from a background tab answered right
// away without a dialog
const shownDialogs = [];
let dialogAnswer = (type, text) => (text.includes('many dialogs') ? 'dismiss' : 'accept');
await answerPageDialogs(page, (type, text) => {
  shownDialogs.push(`${type}:${text}`);
  return dialogAnswer(type, text);
});
await page.evaluate(() =>
  window.blTest.eval('console.log("RESULT confirm=" + confirm("Really?"))'),
);
const confirmed = await result('confirm');
check(
  'confirm in the page with the origin',
  confirmed === 'true' &&
    shownDialogs.length === 1 &&
    shownDialogs[0] === `confirm:${new URL(siteURL).host} says:\n\nReally?`,
  JSON.stringify(shownDialogs),
);
// The dialog holds only its tab: the demo goes on, a prompt gets the typed text
dialogAnswer = () => new Promise((resolve) => setTimeout(() => resolve('typed'), 1500));
await page.evaluate(() =>
  window.blTest.eval('console.log("RESULT prompt=" + prompt("Name?", "x"))'),
);
const promptShown = await page
  .waitForSelector('.bl-page-dialog[data-bl-type=prompt] input', { timeout: 10000 })
  .then(
    () => true,
    () => false,
  );
const demoRuns = await page.evaluate(() => {
  document.getElementById('menu-button').click();
  const open = !document.getElementById('side-panel').hidden;
  document.getElementById('menu-button').click();
  return open;
});
check(
  'prompt in the page: the demo answers meanwhile, the typed text reaches the page',
  promptShown && demoRuns && (await result('prompt')) === 'typed',
  `${promptShown} ${demoRuns} ${results.get('prompt')}`,
);
dialogAnswer = (type, text) => (text.includes('many dialogs') ? 'dismiss' : 'accept');
// Escape declines (the helper leaves this one open)
dialogAnswer = () => new Promise(() => {});
await page.evaluate(() =>
  window.blTest.eval('setTimeout(() => console.log("RESULT esc=" + confirm("Esc?")), 10)'),
);
await page.waitForSelector('.bl-page-dialog').catch(() => {});
await page.keyboard.press('Escape');
shownDialogs.length = 1;
check('Escape declines a confirm', (await result('esc')) === 'false', results.get('esc'));
dialogAnswer = (type, text) => (text.includes('many dialogs') ? 'dismiss' : 'accept');
shownDialogs.length = 1;
await page.evaluate(() =>
  window.blTest.eval(
    'setTimeout(() => console.log("RESULT bgalert=" + alert("Background")), 2000)',
  ),
);
await page.click('#tab-list .tab:nth-child(2) .title');
const backgroundAlert = await result('bgalert');
check(
  'alert from a background tab without a dialog',
  backgroundAlert === 'undefined' && shownDialogs.length === 1,
  String(backgroundAlert),
);
// A marker at the tab until it is in front again
const dialogMarker = (n) =>
  page.evaluate(
    (n) => !document.querySelector(`#tab-list .tab:nth-child(${n}) .dialog-blocked`).hidden,
    n,
  );
check('suppressed dialog: marker at the background tab', await dialogMarker(1));
await page.click('#tab-list .tab:first-child .title');
check('suppressed dialog: marker gone when the tab is in front', !(await dialogMarker(1)));

// 6) Many dialogs in a short time: after three the demo asks once whether the page may show more.
// Block blocks the tab, a new page frees it again. In the popup tab, the page here stays.
await page.click('#tab-list .tab:nth-child(2) .title');
shownDialogs.length = 0;
await page.evaluate(() =>
  window.blTest.eval(
    'for (let i = 0; i < 6; i++) alert("Loop " + i); console.log("RESULT loopdone=1")',
  ),
);
await result('loopdone');
const loopDialogs = shownDialogs.map((text) => text.split('\n').pop());
check(
  'dialog loop: three dialogs, one question, then blocked',
  loopDialogs.length === 4 &&
    loopDialogs[2] === 'Loop 2' &&
    loopDialogs[3].includes('is showing many dialogs') &&
    shownDialogs[3].startsWith('many-dialogs:'),
  JSON.stringify(loopDialogs),
);
check('dialog loop: marker at the blocked tab', await dialogMarker(2));
results.delete('popup');
await page.evaluate(() => window.blTest.eval('location.reload()'));
await result('popup');
await page.evaluate(() =>
  window.blTest.eval('alert("After the reload"); console.log("RESULT reloaddone=1")'),
);
await result('reloaddone');
check(
  'dialog loop: a new page frees the tab',
  (shownDialogs.at(-1) ?? '').endsWith('After the reload') && !(await dialogMarker(2)),
);
await page.click('#tab-list .tab:first-child .title');

// 7) Right click: the own menu of the page gets the event, our menu stays closed
await page.mouse.click(...(await at(470, 50)), { button: 'right' });
check('right click: menu of the page', (await result('ownmenu')) === '1');
await page.waitForTimeout(500);
check(
  'right click: our menu stays closed',
  await page.evaluate(() => !document.querySelector('.bl-context-menu')),
);

// 8) Right click on the link: our menu, "Open link in new tab"
await page.mouse.click(...(await at(40, 138)), { button: 'right' });
const menuItem = page.locator('.bl-context-menu button[data-bl-item=open-link]', {
  hasText: 'Open link in new tab',
});
const menuShown = await menuItem.waitFor({ timeout: 10000 }).then(
  () => true,
  () => false,
);
check('right click on a link: menu', menuShown);
if (menuShown) {
  await menuItem.click();
  await page
    .waitForFunction(() => document.querySelectorAll('#tab-list .tab').length === 3, null, {
      timeout: 30000,
    })
    .catch(() => {});
  check(
    'link opened in a new tab',
    (await page.evaluate(() => document.querySelectorAll('#tab-list .tab').length)) === 3,
  );
  const selected = await page.evaluate(() =>
    [...document.querySelectorAll('#tab-list [role=tab]')].map((tab) => tab.ariaSelected),
  );
  check(
    'link from the menu opened in the background like Chrome',
    selected.join() === 'true,false,false',
    selected.join(),
  );
  await page.click('#tab-list .tab:first-child .title');
}

// 9) <select>: a click opens our list, the choice reaches the page
const selectPopup = async () => {
  await page.mouse.click(...(await at(60, 312)));
  return page.waitForSelector('.bl-select-popup .bl-option', { timeout: 10000 }).then(
    () => true,
    () => false,
  );
};
let popupShown = await selectPopup();
const popupRows = await page.evaluate(() =>
  [...document.querySelectorAll('.bl-select-popup > div')]
    .map((d) => `${d.classList[0].replace('bl-', '')}:${d.textContent.trim()}`)
    .join('|'),
);
check(
  'select: list opens',
  popupShown && popupRows === 'option:One|group:Group|option:Two|option:Three',
  popupRows,
);
if (popupShown) {
  await page.locator('.bl-select-popup .bl-option', { hasText: 'Three' }).click();
  check('select: choice with the mouse', (await result('select')) === 'c', results.get('select'));
}
results.delete('select');
popupShown = await selectPopup();
await page.keyboard.press('ArrowUp');
await page.keyboard.press('Enter');
check(
  'select: choice with the keyboard',
  popupShown && (await result('select')) === 'b',
  results.get('select'),
);
results.delete('select');
popupShown = await selectPopup();
await page.keyboard.press('Escape');
await page.waitForTimeout(500);
check(
  'select: Esc closes without a choice',
  popupShown &&
    !results.has('select') &&
    (await page.evaluate(() => !document.querySelector('.bl-select-popup'))),
);
// The page restyles the element while the button is down (a transition, :hover)
popupShown = await selectPopup();
await page.locator('.bl-select-popup .bl-option', { hasText: 'One' }).hover();
await page.mouse.down();
await page.evaluate(() =>
  window.blTest.eval(
    "sel.style.color = 'navy'; requestAnimationFrame(() => setTimeout(() => console.log('RESULT restyled=1'), 50))",
  ),
);
await result('restyled');
await page.mouse.up();
check(
  'select: a restyle during the press keeps the choice',
  popupShown && (await result('select', 10000)) === 'a',
  results.get('select'),
);
await page.keyboard.press('Escape');
// The page changes other entries and the look of all between the arrow key and Enter
results.delete('select');
results.delete('restyled');
popupShown = await selectPopup();
await page.keyboard.press('ArrowDown');
await page.evaluate(() =>
  window.blTest.eval(
    "sel.append(new Option('Four', 'd')); sel.style.textTransform = 'uppercase'; requestAnimationFrame(() => setTimeout(() => console.log('RESULT restyled=1'), 50))",
  ),
);
await result('restyled');
const changedRow = await page
  .waitForSelector('.bl-select-popup .bl-option:text-is("FOUR")', { timeout: 10000 })
  .catch(() => null);
await page.keyboard.press('Enter');
check(
  'select: a changed list keeps the highlight',
  popupShown && !!changedRow && (await result('select', 10000)) === 'b',
  results.get('select'),
);
await page.keyboard.press('Escape');

// 9b) <input list>: typing shows the suggestions below the field, Down and Enter in the field
// take one, a click on an entry too, the field keeps the focus
const cityList = () =>
  page.evaluate(() =>
    [...document.querySelectorAll('.bl-datalist-popup .bl-option')]
      .map((row) => (row.dataset.blHighlighted === undefined ? '' : '>') + row.textContent)
      .join('|'),
  );
const cityListIs = (text) =>
  page
    .waitForFunction(
      (text) =>
        [...document.querySelectorAll('.bl-datalist-popup .bl-option')]
          .map((row) => (row.dataset.blHighlighted === undefined ? '' : '>') + row.textContent)
          .join('|') === text,
      text,
      { timeout: 10000 },
    )
    .then(
      () => true,
      () => false,
    );
const cityValue = async (value) => {
  const end = Date.now() + 10000;
  while (Date.now() < end && results.get('city') !== value) await page.waitForTimeout(100);
  return results.get('city');
};
await page.mouse.click(...(await at(100, 493)));
await page.keyboard.type('Z');
check(
  'datalist: typing shows the suggestions',
  await cityListIs('Zurich|ZugCanton Zug'),
  await cityList(),
);
await page.keyboard.press('ArrowDown');
await page.keyboard.press('ArrowDown');
check('datalist: Down highlights', await cityListIs('Zurich|>ZugCanton Zug'), await cityList());
await page.keyboard.press('Enter');
check(
  'datalist: Enter takes the highlighted one',
  (await cityValue('Zug')) === 'Zug',
  results.get('city'),
);
check('datalist: the list closes', await cityListIs(''), await cityList());
await page.keyboard.press('ControlOrMeta+A');
await page.keyboard.type('er');
check('datalist: the list follows the text', await cityListIs('Bern'), await cityList());
await page.locator('.bl-datalist-popup .bl-option', { hasText: 'Bern' }).click();
check(
  'datalist: a click takes the entry',
  (await cityValue('Bern')) === 'Bern',
  results.get('city'),
);
await page.keyboard.type('!');
check(
  'datalist: the field keeps the focus after the click',
  (await cityValue('Bern!')) === 'Bern!',
  results.get('city'),
);
await page.keyboard.press('Escape');
await page.mouse.click(...(await at(600, 650)));

// 10) Link under the mouse: address bottom left, title as the tooltip
await page.mouse.move(...(await at(40, 352)));
const linkShown = await page
  .waitForFunction(
    () => {
      const status = document.querySelector('.bl-link-status');
      return status && !status.hidden && status.textContent.endsWith('/target');
    },
    null,
    { timeout: 10000 },
  )
  .then(
    () => true,
    () => false,
  );
check('link address bottom left', linkShown);
const tooltip = await page.evaluate(
  () =>
    [...document.querySelectorAll('canvas[data-bl-view]')].find((c) => c.style.display !== 'none')
      .title,
);
check('tooltip (title)', tooltip === 'A tip', JSON.stringify(tooltip));
await page.mouse.move(...(await at(600, 600)));
check(
  'link address goes away again',
  await page
    .waitForFunction(() => document.querySelector('.bl-link-status')?.hidden, null, {
      timeout: 10000,
    })
    .then(
      () => true,
      () => false,
    ),
);

// 11) A field removed while its host date picker is open: the picker closes, no orphaned panel
// of the host (Firefox kept it) swallows the next click below the field
await page.mouse.click(...(await at(395, 443)));
const gonePicker = await page
  .waitForSelector('input.bl-host-picker[type=date]', { state: 'attached', timeout: 10000 })
  .then(
    () => true,
    () => false,
  );
await result('gone', 10000);
const goneClosed = await page
  .waitForSelector('input.bl-host-picker', { state: 'detached', timeout: 10000 })
  .then(
    () => true,
    () => false,
  );
await page.waitForTimeout(500);
await page.mouse.click(...(await at(350, 550)));
check(
  'the date picker of a removed field closes',
  gonePicker && goneClosed && (await result('under', 5000)) === '1',
  `opened ${gonePicker}, input removed ${goneClosed}, click below ${results.get('under')}`,
);

// 12) Color: a hidden color input of the host browser, the value goes to the page
await page.mouse.click(...(await at(50, 395)));
const colorPicker = await page
  .waitForSelector('input.bl-host-picker[type=color]', { state: 'attached', timeout: 10000 })
  .then(
    () => true,
    () => false,
  );
check('color picker opens', colorPicker);
if (colorPicker) {
  const startValue = await page.evaluate(
    () => document.querySelector('input.bl-host-picker').value,
  );
  await page.evaluate(() => {
    const input = document.querySelector('input.bl-host-picker');
    input.value = '#445566';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  check(
    'color reaches the page',
    startValue === '#112233' && (await result('color')) === '#445566',
    `${startValue} -> ${results.get('color')}`,
  );
}

// 13) Date: a hidden date input of the host browser
await page.mouse.click(...(await at(165, 443)));
const datePicker = await page
  .waitForSelector('input.bl-host-picker[type=date]', { state: 'attached', timeout: 10000 })
  .then(
    () => true,
    () => false,
  );
check('date picker opens', datePicker);
if (datePicker) {
  await page.evaluate(() => {
    const input = document.querySelector('input.bl-host-picker');
    input.value = '2027-03-04';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  check('date reaches the page', (await result('date')) === '2027-03-04', results.get('date'));
}

// 13b) Like Chrome, shortcuts that are not reserved reach the page first: an editor that calls
// preventDefault keeps Ctrl+F, Ctrl+L and Ctrl+D, and Ctrl+U underlines in rich text instead of
// opening the page source (the browser runs a shortcut only on unhandled-key, section 14)
const tabsBefore = await page.evaluate(() => document.querySelectorAll('#tab-list .tab').length);
await page.mouse.click(...(await at(300, 320)));
for (const key of ['f', 'l', 'd']) await page.keyboard.press(`Control+${key}`);
const ownKeys = [await result('ownf', 10000), await result('ownl'), await result('ownd')];
await page.keyboard.press('Control+a');
await page.keyboard.press('Control+u');
const underline = await result('underline', 10000);
await page.waitForTimeout(1000);
const afterOwnKeys = await page.evaluate(() => ({
  find: !document.getElementById('find-bar').hidden,
  address: document.activeElement?.id === 'address',
  tabs: document.querySelectorAll('#tab-list .tab').length,
}));
check(
  'the page keeps the shortcuts it handles (Ctrl+F, Ctrl+L, Ctrl+D, Ctrl+U)',
  ownKeys.join() === '1,1,1' &&
    underline === 'true' &&
    !afterOwnKeys.find &&
    !afterOwnKeys.address &&
    afterOwnKeys.tabs === tabsBefore,
  JSON.stringify({ ownKeys, underline, ...afterOwnKeys, tabsBefore }),
);

// 14) Find in the page (Ctrl+F): count matches, Esc closes (also from the buttons of the bar)
await page.mouse.click(...(await at(600, 600)));
await page.keyboard.press('Control+f');
const findOpen = await page.waitForSelector('#find-bar:not([hidden])', { timeout: 5000 }).then(
  () => true,
  () => false,
);
await page.keyboard.type('Hover');
const findCount = await page
  .waitForFunction(() => document.getElementById('find-count').textContent.includes(' of '), null, {
    timeout: 10000,
  })
  .then(
    () => page.evaluate(() => document.getElementById('find-count').textContent),
    () => null,
  );
check('find in the page', findOpen && findCount === '1 of 1', String(findCount));
await page.keyboard.press('Escape');
check('close find', await page.evaluate(() => document.getElementById('find-bar').hidden));
// Esc also closes it after a click on a button of the bar (the button has the focus)
await page.keyboard.press('Control+f');
await page.click('#find-next');
const buttonFocused = await page.evaluate(() => document.activeElement?.id);
await page.keyboard.press('Escape');
check(
  'close find from its buttons',
  await page.evaluate(() => document.getElementById('find-bar').hidden),
  String(buttonFocused),
);

// 15) Zoom (Ctrl +): the page gets narrower in CSS pixels, indicator 110 %
results.delete('width');
await page.keyboard.press('Control+=');
const zoomWidth = await result('width', 10000);
const zoomLabel = await page.evaluate(() => document.getElementById('zoom').textContent);
check(
  'zoom',
  zoomLabel === '110 %' && Number(zoomWidth) < 950,
  `${zoomLabel}, innerWidth ${zoomWidth}`,
);
results.delete('width');
await page.keyboard.press('Control+0');
const resetWidth = await result('width', 10000);
check(
  'reset zoom',
  Number(resetWidth) >= 950 && (await page.evaluate(() => document.getElementById('zoom').hidden)),
  String(resetWidth),
);

// 16) Ctrl + mouse wheel: page zoom with the indicator, a click on it resets; on the "map" the
// page zooms itself and the zoom stays
const ctrlWheelAt = ([x, y]) =>
  page.evaluate(
    ([x, y]) => {
      const canvas = [...document.querySelectorAll('canvas[data-bl-view]')].find(
        (c) => c.style.display !== 'none',
      );
      canvas.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -100,
          ctrlKey: true,
          clientX: x,
          clientY: y,
          bubbles: true,
          cancelable: true,
        }),
      );
    },
    [x, y],
  );
const zoomText = () => page.evaluate(() => document.getElementById('zoom').textContent);
await ctrlWheelAt(await at(300, 600));
await page
  .waitForFunction(() => document.getElementById('zoom').textContent === '110 %', null, {
    timeout: 10000,
  })
  .catch(() => {});
check('Ctrl + mouse wheel: page zoom indicator', (await zoomText()) === '110 %', await zoomText());
await page.click('#zoom');
check(
  'click on the zoom indicator resets',
  await page
    .waitForFunction(() => document.getElementById('zoom').hidden, null, { timeout: 10000 })
    .then(
      () => true,
      () => false,
    ),
);
await ctrlWheelAt(await at(675, 450));
await result('mapzoom', 10000);
await page.waitForTimeout(500);
check(
  'Ctrl + mouse wheel on the map: no page zoom',
  results.get('mapzoom') === '1' &&
    (await page.evaluate(() => document.getElementById('zoom').hidden)),
  await zoomText(),
);

// 17) Fullscreen: the page requests it, the demo makes the page area large; when the host browser
// ends it (like with Esc), the page notices too
if (await hasFullscreen(browser)) {
  await page.mouse.click(...(await at(60, 265)));
  const fullscreen = await result('fs');
  const hostFullscreen = await page
    .waitForFunction(() => document.fullscreenElement?.id === 'pages', null, { timeout: 10000 })
    .then(
      () => true,
      () => false,
    );
  check(
    'fullscreen of the page area',
    fullscreen === 'ok' && (await result('fson')) === '1' && hostFullscreen,
    `page: ${fullscreen}, host: ${hostFullscreen}`,
  );
  // Crash and hang messages and the find bar stay visible in fullscreen
  check(
    'fullscreen holds the engine messages and the find bar',
    await page.evaluate(() =>
      ['boot', 'find-bar'].every((id) =>
        document.fullscreenElement?.contains(document.getElementById(id)),
      ),
    ),
  );
  await page.evaluate(() => document.exitFullscreen().catch(() => {}));
  check('ending fullscreen reaches the page', (await result('fsoff')) === '1');
} else console.log('skip fullscreen (this browser has none)');

await screenshot(page, 'demo-input');
await browser.close();
finish();
