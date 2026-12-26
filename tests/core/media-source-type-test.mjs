// The type of a <source> at the address of a MediaSource counts as in canPlayType, like in the host:
// a container without codecs is loaded, also in Chromium, whose MediaSource.isTypeSupported refuses
// it, a type with unknown codecs fails. Video.js 10 gives its <source> the type video/mp4.
//
//   node tests/core/media-source-type-test.mjs [engine-dir]
import {
  TIMEOUT,
  check,
  finish,
  launch,
  openHost,
  pageReader,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 60000);

const TYPES = [
  '',
  'video/mp4',
  'video/webm',
  'audio/mp4',
  'audio/webm',
  'video/webm; codecs="vp8"',
  'video/mp4; codecs="nope"',
  'video/webm; codecs="nope"',
  'video/nope',
  'application/octet-stream',
];
// Runs in the page and, for the reference, in the host
async function sourceTypes(types) {
  const ask = (type) =>
    new Promise((resolve) => {
      const video = document.createElement('video');
      const source = document.createElement('source');
      const media = new MediaSource();
      media.onsourceopen = () => resolve('open');
      source.onerror = () => resolve('error');
      if (type) source.type = type;
      source.src = URL.createObjectURL(media);
      video.append(source);
      setTimeout(() => resolve('nothing'), 10000);
    });
  const answers = {};
  for (const type of types)
    answers[type || 'no type'] =
      `${await ask(type)}, isTypeSupported ${MediaSource.isTypeSupported(type)}`;
  // The first <source> that fails leads to the next one
  const video = document.createElement('video');
  const media = new MediaSource();
  for (const type of ['video/mp4; codecs="nope"', 'video/mp4']) {
    const source = document.createElement('source');
    source.type = type;
    source.src = URL.createObjectURL(media);
    video.append(source);
  }
  answers['second <source>'] = await new Promise((resolve) => {
    media.onsourceopen = () =>
      resolve(video.currentSrc === video.children[1].src ? 'open' : 'wrong');
    setTimeout(() => resolve('nothing'), 10000);
  });
  return answers;
}

const { url } = await serve((req, res) =>
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(`<!doctype html><title>types</title><body><script>${sourceTypes}
sourceTypes(${JSON.stringify(TYPES)}).then((answers) => { window.answers = answers; });
</script>`),
);
const stack = await startStack({ token: 'source-type-token-0123456789abcdef' });
const browser = await launch();
const tab = await browser.newPage();
const read = pageReader(tab);
check('host page starts', await openHost(tab, stack.app({ url })));
check('the page asked for every type', await waitFor(() => read('!!window.answers'), TIMEOUT));
const answers = (await read('window.answers')) ?? {};
const host = await tab.evaluate(sourceTypes, TYPES);
for (const [type, wanted] of Object.entries(host))
  check(
    `<source type>: ${type} like the host`,
    answers[type] === wanted,
    `${answers[type]}, host: ${wanted}`,
  );
check('<source type="video/mp4"> opens', /^open/.test(answers['video/mp4']), answers['video/mp4']);

await browser.close();
finish();
