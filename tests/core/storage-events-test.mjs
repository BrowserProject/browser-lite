// The storage event: a change of localStorage reaches the other views of the same origin (patch 0355)
// and the other frames of the page, not the document that made it, another origin or a frame of the
// origin under another site, which has a storage of its own. Sites log out in all tabs this way, and
// popups for a login answer with it.
//
//   node tests/core/storage-events-test.mjs [engine-dir]
import {
  check,
  collect,
  finish,
  launch,
  openHost,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();

// Names itself in the address: reader, writer or frame
const PAGE = `<!doctype html><title>Storage</title><script>
const name = location.search.slice(1);
const events = [];
addEventListener('storage', ({ key, oldValue, newValue, url, storageArea }) => {
  events.push([key, oldValue, newValue, new URL(url).search, storageArea === localStorage].join('/'));
  // The channel does not reach these two
  if (name === 'other' || name === 'foreign') tell();
});
// Every document tells all it heard, in the order of the names
const told = new BroadcastChannel('told');
const tell = () => console.log('RESULT ' + name + '=' + (events.join() || 'nothing'));
told.onmessage = tell;
if (name === 'writer') {
  document.addEventListener('DOMContentLoaded', () => {
    localStorage.setItem('key', 'first');
    localStorage.setItem('key', 'second');
    localStorage.setItem('key', 'second');
    localStorage.removeItem('key');
    localStorage.setItem('kept', '1');
    sessionStorage.setItem('key', 'session');
    setTimeout(() => {
      told.postMessage('');
      tell();
    }, 500);
  });
}
console.log('RESULT ready_' + name + '=' + localStorage.getItem('kept'));
</script><body>FRAME`;

const site = await serve((request, response) => {
  const { search } = new URL(request.url, 'http://x');
  response
    .writeHead(200, { 'Content-Type': 'text/html' })
    .end(PAGE.replace('FRAME', search === '?reader' ? '<iframe src="/?frame"></iframe>' : ''));
});
const localhost = site.url.replace('127.0.0.1', 'localhost');
// Another site with a frame of the origin
const outer = await serve((request, response) => {
  response
    .writeHead(200, { 'Content-Type': 'text/html' })
    .end(`<!doctype html><iframe src="${site.url}${request.url.slice(1)}"></iframe>`);
});

const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
const results = collect(page);
await openHost(page, stack.app({ url: `${site.url}?reader` }));
const open = async (url, name) => {
  await page.evaluate((url) => void window.blTest.open(url), url);
  await results.wait(`ready_${name}`);
};
await results.wait('ready_frame');
await open(`${localhost}?other`, 'other');
const under = outer.url.replace('127.0.0.1', 'localhost');
await open(`${under}?foreign`, 'foreign');
await open(`${site.url}?writer`, 'writer');

const all = ['key//first', 'key/first/second', 'key/second/', 'kept//1'].map(
  (change) => `${change}/?writer/true`,
);
const equal = async (what, name, wanted) => {
  const value = await results.wait(name);
  check(what, value === wanted, value);
};
await equal('another view of the origin hears every change', 'reader', all.join());
await equal('and a frame in it', 'frame', all.join());
await equal('the document that made them does not', 'writer', 'nothing');
check('no other origin hears them', !results.get('other'), results.get('other'));
check('no frame under another site', !results.get('foreign'), results.get('foreign'));

await open(`${site.url}?later`, 'later');
check('a later page has the value', results.get('ready_later') === '1', results.get('ready_later'));
await open(`${under}?under`, 'under');
check(
  'a frame under another site does not',
  results.get('ready_under') === 'null',
  results.get('ready_under'),
);

await browser.close();
finish();
