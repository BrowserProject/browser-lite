// Clipboard (paste and clipboard of the core, engine/src/Exports.cpp bl_set_clipboard, WebCore
// PasteboardLibWPE.cpp): paste text, HTML and images from the host (paste event of the page,
// formatted in contenteditable), copy with HTML into the real clipboard and
// navigator.clipboard.writeText() and write() of the page into the real clipboard,
// navigator.clipboard.readText() and read() from the real clipboard after the permission prompt
// (engine/src/HostClipboard.cpp, patch 0150). Also double and triple click (the core counts the
// clicks) and text input with a preview (IME, through the DevTools protocol).
//
//   node tests/core/clipboard-test.mjs [engine-dir]
import {
  BROWSER,
  SWIFTSHADER,
  TIMEOUT,
  canvasOrigin,
  check,
  chromiumOnly,
  collect,
  finish,
  launch,
  openHost,
  permissions,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();

const PAGE = `<!doctype html><title>Clipboard test</title>
<style>
body { margin: 0; font: 16px sans-serif }
#editor { position: absolute; left: 20px; top: 20px; width: 400px; height: 100px; border: 1px solid #888 }
#source { position: absolute; left: 20px; top: 200px; width: 400px; height: 40px }
#jp { position: absolute; left: 20px; top: 300px; width: 300px; height: 40px }
button { position: absolute; left: 20px; width: 200px; height: 40px }
</style>
<div id="editor" contenteditable="true"></div>
<div id="source">Copy <i>me</i></div>
<textarea id="jp"></textarea>
<button id="writetext" style="top: 400px">writeText</button>
<button id="writeitem" style="top: 460px">write</button>
<button id="writepng" style="left: 250px; top: 460px">write PNG</button>
<button id="readtext" style="top: 520px">readText</button>
<button id="readall" style="top: 580px">read</button>
<iframe name="denied" style="position: absolute; left: 450px; top: 400px; width: 300px; height: 60px; border: 0" src="FRAME_URL"></iframe>
<iframe name="allowed" allow="clipboard-read" style="position: absolute; left: 450px; top: 500px; width: 300px; height: 60px; border: 0" src="FRAME_URL"></iframe>
<script>
const log = (key, value) => console.log('RESULT ' + key + '=' + String(value).replace(/\\s/g, '_'));
const editor = document.getElementById('editor');
editor.addEventListener('focus', () => log('focus', 1));
document.addEventListener('paste', async (e) => {
  const data = e.clipboardData;
  log('pastetypes', [...data.types].join(','));
  log('pastetext', data.getData('text/plain'));
  log('pastehtml', data.getData('text/html').includes('<b>bold</b>') ? 'yes' : 'no:' + data.getData('text/html'));
  const files = [...data.files];
  const parts = [];
  for (const file of files)
    parts.push(file.name + ':' + file.type + ':' + (await file.arrayBuffer()).byteLength);
  log('pastefiles', parts.join('|'));
  setTimeout(() => log('editor', editor.innerHTML.includes('<b>bold</b>') ? 'formatted' : editor.innerHTML), 300);
});
document.getElementById('source').addEventListener('dblclick', (e) => log('dblclick', e.detail + ':' + getSelection().toString()));
const jp = document.getElementById('jp');
const composition = [];
jp.addEventListener('compositionstart', () => composition.push('start'));
jp.addEventListener('compositionupdate', (e) => composition.push('update:' + e.data + ':' + jp.value));
jp.addEventListener('compositionend', (e) => {
  composition.push('end:' + e.data);
  setTimeout(() => log('composition', composition.join('|') + '|' + jp.value), 100);
});
const settle = (key, promise) => promise.then(() => log(key, 'ok'), (e) => log(key, e.name));
document.getElementById('writetext').onclick = () =>
  settle('writetext', navigator.clipboard.writeText('From writeText'));
document.getElementById('writeitem').onclick = () =>
  settle('writeitem', navigator.clipboard.write([
    new ClipboardItem({ 'text/plain': new Blob(['From ClipboardItem'], { type: 'text/plain' }) }),
  ]));
document.getElementById('writepng').onclick = () => {
  const canvas = document.createElement('canvas');
  canvas.width = 7;
  canvas.height = 3;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'red';
  ctx.fillRect(0, 0, 7, 3);
  settle('writepng', navigator.clipboard.write([new ClipboardItem({
    'image/png': new Promise((resolve) => canvas.toBlob(resolve)),
    'text/plain': new Blob(['Red rectangle'], { type: 'text/plain' }),
    'text/html': new Blob(['<b>Red rectangle</b>'], { type: 'text/html' }),
  })]));
};
document.getElementById('readtext').onclick = () =>
  navigator.clipboard.readText().then((text) => log('readtext', 'ok:' + text), (e) => log('readtext', e.name));
document.getElementById('readall').onclick = async () => {
  try {
    const items = await navigator.clipboard.read();
    const item = items[0];
    const html = await (await item.getType('text/html')).text();
    const png = await item.getType('image/png');
    log('readall', [items.length, item.types.join(','), await (await item.getType('text/plain')).text(),
      /<b[ >][^<]*bold<\\/b>/.test(html) ? 'html' : 'nohtml:' + html, png.type + ':' + png.size].join('|'));
  } catch (e) {
    log('readall', e.name);
  }
};
navigator.clipboard.readText().then(() => log('noactivation', 'ok'), (e) => log('noactivation', e.name));
editor.addEventListener('copy', (e) => {
  e.preventDefault();
  e.clipboardData.setData('text/html', '<b>Editor</b>');
  e.clipboardData.setData('text/plain', 'Editor text');
});
editor.addEventListener('cut', (e) => {
  e.preventDefault();
  e.clipboardData.setData('text/plain', 'Cut text');
  e.clipboardData.setData('text/html', '<i>Cut</i>');
});
document.addEventListener('copy', () => { log('selection', getSelection().toString()); log('copied', 1); });
log('ready', 1);
</script>`;

// Another origin: frames of the page, and a page of its own
const FRAME = `<!doctype html><style>body { margin: 0 } button { width: 100%; height: 60px }</style>
<button>read</button>
<script>
const log = (key, value) => console.log('RESULT ' + key + '=' + String(value).replace(/\\s/g, '_'));
const key = window === top ? 'other' : 'frame' + name;
document.querySelector('button').onclick = () =>
  navigator.clipboard.readText().then((text) => log(key, 'ok:' + text), (e) => log(key, e.name));
log(key + 'ready', 1);
</script>`;
const { url: otherURL } = await serve((req, res) =>
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(FRAME),
);
const { url: siteURL } = await serve((req, res) =>
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(PAGE.replaceAll('FRAME_URL', otherURL)),
);

const stack = await startStack({ token: 'clipboard-token-0123456789abcdef' });
const browser = await launch({ args: SWIFTSHADER });
const context = await browser.newContext({
  viewport: { width: 1000, height: 700 },
  permissions: permissions(['clipboard-read', 'clipboard-write']),
});
const page = await context.newPage();
const results = collect(page);
const result = (key, ms = 20000) => results.wait(key, ms);

await openHost(page, stack.app({ url: siteURL }));
check('page loaded', (await result('ready', TIMEOUT)) === '1');
const box = await canvasOrigin(page);

// 1. Paste from the host: text, HTML and an image (like a screenshot)
await page.mouse.click(box.x + 200, box.y + 70);
check('editor has the focus', (await result('focus')) === '1');
// Firefox gives an untrusted paste event no data: there the paste comes for real from the
// clipboard, which encodes the image again
const realPaste = BROWSER === 'firefox';
await page.evaluate(async (realPaste) => {
  const png = Uint8Array.from(
    atob(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    ),
    (c) => c.charCodeAt(0),
  );
  const html = '<meta charset="utf-8">Hello <b>bold</b>';
  if (realPaste) {
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/plain': new Blob(['Hello bold'], { type: 'text/plain' }),
        'text/html': new Blob([html], { type: 'text/html' }),
        'image/png': new Blob([png], { type: 'image/png' }),
      }),
    ]);
    return;
  }
  const dataTransfer = new DataTransfer();
  dataTransfer.setData('text/plain', 'Hello bold');
  dataTransfer.setData('text/html', html);
  dataTransfer.items.add(new File([png], 'image.png', { type: 'image/png' }));
  document.activeElement.dispatchEvent(
    new ClipboardEvent('paste', { clipboardData: dataTransfer, bubbles: true, cancelable: true }),
  );
}, realPaste);
if (realPaste) await page.keyboard.press('Control+v');
const types = await result('pastetypes');
check(
  'paste: types like Chrome (text/plain, text/html, Files)',
  types === 'text/plain,text/html,Files',
  types,
);
check(
  'paste: getData("text/plain")',
  (await result('pastetext')) === 'Hello_bold',
  results.get('pastetext'),
);
check(
  'paste: getData("text/html")',
  (await result('pastehtml')) === 'yes',
  results.get('pastehtml'),
);
const pastedFiles = await result('pastefiles');
check(
  'paste: image in clipboardData.files',
  realPaste
    ? /^image\.png:image\/png:\d+$/.test(pastedFiles)
    : pastedFiles === 'image.png:image/png:70',
  pastedFiles,
);
check(
  'paste into contenteditable is formatted',
  (await result('editor')) === 'formatted',
  results.get('editor'),
);

// 2. A double click selects a word (the core counts the clicks itself)
await page.mouse.dblclick(box.x + 40, box.y + 210);
check(
  'double click: dblclick with detail 2, word selected',
  (await result('dblclick')) === '2:Copy',
  results.get('dblclick'),
);
await page.waitForTimeout(600);

// 3. Copy in the page: text and HTML in the real clipboard
await page.mouse.click(box.x + 40, box.y + 215, { clickCount: 3 });
await page.keyboard.press('Control+c');
check('copy event in the page', (await result('copied')) === '1', results.get('selection'));
/** The real clipboard, read until `done` holds for it (a write of the core is asynchronous). */
const hostClipboard = async (done) => {
  let copied = null;
  for (let i = 0; i < 25 && !done(copied); i++) {
    await page.waitForTimeout(200);
    copied = await page.evaluate(async () => {
      try {
        const items = await navigator.clipboard.read();
        const out = { types: items[0]?.types.join(',') };
        if (items[0]?.types.includes('text/html'))
          out.html = await (await items[0].getType('text/html')).text();
        if (items[0]?.types.includes('text/plain'))
          out.text = await (await items[0].getType('text/plain')).text();
        if (items[0]?.types.includes('image/png')) {
          const bitmap = await createImageBitmap(await items[0].getType('image/png'));
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          ctx.drawImage(bitmap, 0, 0);
          out.png = [bitmap.width, bitmap.height, ...ctx.getImageData(0, 0, 1, 1).data].join(',');
          bitmap.close();
        }
        return out;
      } catch (e) {
        return { error: e.message };
      }
    });
  }
  return copied;
};
// The previous paste already put HTML on the clipboard.
const copied = await hostClipboard((item) => item?.html && item.text?.trim() === 'Copy me');
check('clipboard: text', copied?.text?.trim() === 'Copy me', JSON.stringify(copied));
check(
  'clipboard: HTML with formatting',
  /<i[^>]*>me<\/i>/.test(copied?.html || ''),
  (copied?.html || '').slice(0, 120),
);

// Editors write both formats in a single event, in either order.
await page.mouse.click(box.x + 200, box.y + 70);
await page.keyboard.press('Control+a');
for (const [key, text, markup] of [
  ['c', 'Editor text', '<b>Editor</b>'],
  ['x', 'Cut text', '<i>Cut</i>'],
]) {
  await page.keyboard.press(`Control+${key}`);
  const both = (item) => item?.text === text && item.html?.includes(markup);
  const item = await hostClipboard(both);
  check(`Control+${key} keeps both formats from setData`, both(item), JSON.stringify(item));
}

// 4. The async Clipboard API of the page writes into the real clipboard (copy buttons of sites)
for (const [id, top, text] of [
  ['writetext', 420, 'From writeText'],
  ['writeitem', 480, 'From ClipboardItem'],
]) {
  await page.mouse.click(box.x + 100, box.y + top);
  check(`${id}: promise resolves`, (await result(id)) === 'ok', results.get(id));
  const written = await hostClipboard((copied) => copied?.text === text);
  check(`${id}: text in the real clipboard`, written?.text === text, JSON.stringify(written));
}

await page.mouse.click(box.x + 300, box.y + 480);
check('PNG write resolves', (await result('writepng')) === 'ok', results.get('writepng'));
const mixed = await hostClipboard((item) => item?.png && item.text === 'Red rectangle');
check(
  'one clipboard item carries the PNG, text and HTML',
  mixed?.png === '7,3,255,0,0,255' &&
    mixed.text === 'Red rectangle' &&
    mixed.html?.includes('Red rectangle'),
  JSON.stringify(mixed),
);

// 5. The page reads the real clipboard after the permission 'clipboard-read' of the top site
// (the handler of the host page: 'wait' holds the question open, 'grant' answers)
const clipboardQuestions = () =>
  page.evaluate(() =>
    window.blHost.permissionRequests
      .filter((r) => r.kind === 'clipboard-read')
      .map((r) => r.origin)
      .join(','),
  );
const answerClipboard = (answer) =>
  page.evaluate((answer) => {
    window.blHost.permissionAnswers['clipboard-read'] = answer;
  }, answer);
check(
  'readText() without a user activation: NotAllowedError',
  (await result('noactivation')) === 'NotAllowedError',
  results.get('noactivation'),
);
await page.evaluate(async () => {
  const png = Uint8Array.from(
    atob(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    ),
    (c) => c.charCodeAt(0),
  );
  await navigator.clipboard.write([
    new ClipboardItem({
      'text/plain': new Blob(['Host text'], { type: 'text/plain' }),
      'text/html': new Blob(['<meta charset="utf-8">Host <b>bold</b>'], { type: 'text/html' }),
      'image/png': new Blob([png], { type: 'image/png' }),
    }),
  ]);
});
await answerClipboard('grant');
await page.mouse.click(box.x + 100, box.y + 540);
check(
  'readText(): the text of the real clipboard',
  (await result('readtext')) === 'ok:Host_text',
  results.get('readtext'),
);
const siteOrigin = new URL(siteURL).origin;
check(
  'readText() asked for the permission clipboard-read of the site',
  (await clipboardQuestions()) === siteOrigin,
  await clipboardQuestions(),
);
await page.mouse.click(box.x + 100, box.y + 600);
const all = await result('readall');
check(
  'read(): text, HTML and the PNG of the real clipboard',
  /^1\|text\/plain,text\/html,image\/png\|Host_text\|html\|image\/png:\d+$/.test(all),
  all,
);
check(
  'read() asks no more (the decision is remembered)',
  (await clipboardQuestions()) === siteOrigin,
  await clipboardQuestions(),
);
await page.mouse.click(box.x + 600, box.y + 430);
check(
  'a frame of another site without allow="clipboard-read": NotAllowedError',
  (await result('framedenied')) === 'NotAllowedError',
  results.get('framedenied'),
);
await page.mouse.click(box.x + 600, box.y + 530);
check(
  'a frame of another site with allow="clipboard-read" reads with the decision of the top site',
  (await result('frameallowed')) === 'ok:Host_text',
  results.get('frameallowed'),
);

// 6. Input method (IME): preview in the page, candidate window at the cursor
if (chromiumOnly('input method (CDP Input.imeSetComposition)')) {
  await page.mouse.click(box.x + 100, box.y + 320);
  await page.waitForTimeout(300);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
  await page.waitForTimeout(300);
  await cdp.send('Input.imeSetComposition', { text: 'にほ', selectionStart: 2, selectionEnd: 2 });
  await page.waitForTimeout(300);
  await cdp.send('Input.insertText', { text: '日本' });
  // compositionupdate comes before the change in the field (like Chrome): at the second one the
  // preview of the first character is already in the field, before the end comes the finished text
  check(
    'IME: compositionstart/update (preview in the field) and end',
    (await result('composition')) ===
      'start|update:に:|update:にほ:に|update:日本:にほ|end:日本|日本',
    results.get('composition'),
  );
  const imePlace = await page.evaluate(() => {
    const canvas = [...document.querySelectorAll('canvas[data-bl-view]')].find(
      (c) => c.style.display !== 'none',
    );
    const rect = canvas.getBoundingClientRect();
    const ime = canvas.nextElementSibling;
    return { x: parseFloat(ime.style.left) - rect.left, y: parseFloat(ime.style.top) - rect.top };
  });
  check(
    'IME field at the cursor (for the candidate window)',
    imePlace.x > 15 && imePlace.x < 80 && imePlace.y > 290 && imePlace.y < 340,
    JSON.stringify(imePlace),
  );
}

// 7. Another site, the question denied: NotAllowedError
await openHost(page, stack.app({ url: otherURL }));
await result('otherready', TIMEOUT);
await answerClipboard('deny');
const otherBox = await canvasOrigin(page);
await page.mouse.click(otherBox.x + 100, otherBox.y + 30);
check(
  'readText() denied: NotAllowedError',
  (await result('other')) === 'NotAllowedError',
  results.get('other'),
);
check(
  'readText() denied: asked for the other site',
  (await clipboardQuestions()) === new URL(otherURL).origin,
  await clipboardQuestions(),
);

await browser.close();
finish();
