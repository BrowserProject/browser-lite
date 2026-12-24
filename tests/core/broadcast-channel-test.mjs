// BroadcastChannel (engine/src/BroadcastChannels.cpp): a message of one tab reaches the other tab, a
// frame, a dedicated, a shared and a service worker of the same origin, each once, but neither the
// channel that sent it, one with another name nor another origin. A worker's message reaches the
// tabs. A closed channel and a page that was left get nothing more.
//
//   node tests/core/broadcast-channel-test.mjs [engine-dir]
import {
  TIMEOUT,
  check,
  finish,
  launch,
  load,
  openHost,
  openView,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit(2 * TIMEOUT);

// Every channel reports to the server what it gets; who: the name of the page or worker
const CHANNEL = `
const report = (text) => fetch('/report?' + encodeURIComponent(text));
const listen = (who, name) => {
  const channel = new BroadcastChannel(name);
  channel.onmessage = ({ data, origin }) => {
    report(who + '<' + data.from + ':' + data.text + (origin === location.origin ? '' : ' origin ' + origin));
    if (data.text === 'answer' && who !== data.from) channel.postMessage({ from: who, text: 'here' });
  };
  return channel;
};`;
const WORKER = (who) => `${CHANNEL}
const channel = listen('${who}', 'news');
report('ready ${who}');`;
const page = (script) =>
  `<!doctype html><link rel="icon" href="data:,"><body><script>${CHANNEL}${script}</script>`;

const PAGES = {
  '/one': page(`
    const channel = listen('one', 'news');
    listen('other-name', 'sports');
    const closed = listen('closed', 'news');
    closed.close();
    const workers = [new Worker('/worker.js'), new SharedWorker('/shared.js')];
    navigator.serviceWorker.register('/service.js');
    const frame = document.createElement('iframe');
    frame.src = '/frame';
    document.body.append(frame);
    report('ready one');`),
  '/two': page(`
    const channel = listen('two', 'news');
    report('ready two');`),
  '/frame': page(`listen('frame', 'news'); report('ready frame');`),
  '/foreign': page(`
    const channel = listen('foreign', 'news');
    channel.postMessage({ from: 'foreign', text: 'hello' });
    report('ready foreign');`),
  '/left': page(`report('ready left');`),
};
const SCRIPTS = {
  '/worker.js': WORKER('worker'),
  '/shared.js': WORKER('shared'),
  '/service.js': WORKER('service'),
};

let reports = [];
const { url: siteURL } = await serve((req, res) => {
  const { pathname, search } = new URL(req.url, 'http://test');
  if (pathname === '/report') {
    reports.push(decodeURIComponent(search.slice(1)));
    return res.writeHead(204).end();
  }
  const [type, body] = PAGES[pathname]
    ? ['text/html', PAGES[pathname]]
    : ['text/javascript', SCRIPTS[pathname]];
  if (!body) return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }).end(body);
});
const ready = (who) => waitFor(() => reports.includes(`ready ${who}`), TIMEOUT / 2);

const stack = await startStack();
const browser = await launch();
const host = await browser.newPage();
check('host page starts', await openHost(host, stack.app({ url: 'about:blank' })));
await load(host, `${siteURL}one`);
for (const who of ['one', 'frame', 'worker', 'shared', 'service'])
  check(`${who} has its channel`, await ready(who), reports.join(', '));
const two = await openView(host, `${siteURL}two`);
check('two has its channel', await ready('two'));
const foreign = await openView(host, `${siteURL.replace('127.0.0.1', 'localhost')}foreign`);
check('a page of another origin has its channel', await ready('foreign'));

const inView = (id, source) =>
  host.evaluate(
    ([id, source]) =>
      window.blTest.browser.debug.eval(
        window.blTest.views().find((view) => view.id === id),
        source,
      ),
    [id, source],
  );
// Runs the script in a view and returns what the channels got until it is quiet
async function broadcast(id, source, count) {
  reports = [];
  await inView(id, source);
  await waitFor(() => reports.length >= count, 30000);
  await host.waitForTimeout(1500);
  return reports.sort().join(' ');
}
const expectReports = async (name, id, source, expected) => {
  const got = await broadcast(id, source, expected.length);
  check(name, got === expected.join(' '), got || 'nothing');
};

const one = await host.evaluate(() => window.blTest.views()[0].id);
await expectReports(
  'a message of one tab reaches the other tab, the frame and the workers once',
  two,
  `channel.postMessage({ from: 'two', text: 'hello' })`,
  ['frame', 'one', 'service', 'shared', 'worker'].map((who) => `${who}<two:hello`),
);
await expectReports(
  'another origin has its own channel',
  foreign,
  `channel.postMessage({ from: 'foreign', text: 'again' })`,
  [],
);
const answers = await broadcast(two, `channel.postMessage({ from: 'two', text: 'answer' })`, 25);
check(
  'the answers of the workers reach the tab',
  ['worker', 'shared', 'service'].every((who) => answers.includes(`two<${who}:here`)),
  answers || 'nothing',
);
await inView(one, `location.href = '/left'`);
check('the first tab goes to another page', await ready('left'));
const afterLeaving = await broadcast(two, `channel.postMessage({ from: 'two', text: 'bye' })`, 1);
check(
  'the page that was left and its frame get nothing more',
  !/\b(one|frame)</.test(afterLeaving),
  afterLeaving || 'nothing',
);

await browser.close();
finish();
