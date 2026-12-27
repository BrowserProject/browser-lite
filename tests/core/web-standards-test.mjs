// What the web platform tests (tests/wpt) found to differ from native WebKit, each with a check of its
// own here, because they do not run in CI.
// - a video of another origin: the page cannot read its frames, with crossorigin the server decides
// - Cross-Origin-Resource-Policy keeps a response from other origins
// - a Content Security Policy without 'wasm-unsafe-eval' lets no WebAssembly compile
// - repeated headers count together: Link, Content-Security-Policy
// - a body in chunks that is cut off fails
// - shared workers have the APIs of the workers of a page
// - WebSocket.bufferedAmount counts the messages, not their frames
// - cookie name prefixes in any case, private keys as JWK, HKDF without a salt
//
//   node tests/core/web-standards-test.mjs [engine-dir]
import http from 'node:http';
import { WebSocketServer } from 'ws';
import {
  check,
  collect,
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

const page = (other) => `<!doctype html><title>Web standards</title><script>
const report = (key, value) => console.log('RESULT ' + key + '=' + value);
const attempt = async (key, task) => report(key, await task().catch((error) => error.name));
// Whether the page can read a frame of the video, 'error' when it does not load
const frame = (src, crossOrigin) => new Promise((resolve) => {
  const video = document.createElement('video');
  if (crossOrigin) video.crossOrigin = crossOrigin;
  video.muted = true;
  video.onerror = () => resolve('error');
  video.oncanplaythrough = () => {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    context.drawImage(video, 0, 0);
    try {
      context.getImageData(0, 0, 1, 1);
      resolve('readable');
    } catch (error) {
      resolve(error.name);
    }
  };
  video.src = src;
});
const compiled = (policy) => new Promise((resolve) => {
  onmessage = ({ data }) => resolve(data);
  const inner = document.createElement('iframe');
  inner.src = '/policy?' + encodeURIComponent(policy);
  document.documentElement.append(inner);
});
(async () => {
  document.cookie = 'other=1; path=/';
  await attempt('own', () => frame('/clip.webm'));
  await attempt('foreign', () => frame('${other}clip.webm'));
  await attempt('redirected', () => frame('/redirect'));
  await attempt('shared', () => frame('${other}clip.webm?shared', 'anonymous'));
  await attempt('refused', () => frame('${other}clip.webm', 'anonymous'));
  await attempt('free', async () => (await fetch('${other}text', { mode: 'no-cors' })).type);
  await attempt('policy', async () => (await fetch('${other}text?policy', { mode: 'no-cors' })).type);
  await attempt('strict', () => compiled("script-src 'unsafe-inline'"));
  await attempt('wasm', () => compiled("script-src 'unsafe-inline' 'wasm-unsafe-eval'"));
  await attempt('policies', () => compiled("script-src 'unsafe-inline'|img-src 'none'"));
  await attempt('repeated', async () => {
    const { headers } = await fetch('/repeated');
    return [headers.get('Link'), headers.get('Own'), headers.get('Content-Type')].join(';').replaceAll(' ', '');
  });
  await attempt('cut', async () => (await (await fetch('/cut')).text()).length);
  await attempt('worker', () => new Promise((resolve) => {
    const source = 'onconnect = ({ ports }) => ports[0].postMessage([typeof CompressionStream, typeof DecompressionStream, typeof FileSystemFileHandle].join())';
    new SharedWorker(URL.createObjectURL(new Blob([source]))).port.onmessage = ({ data }) => resolve(data);
  }));
  await attempt('socket', () => new Promise((resolve, reject) => {
    const socket = new WebSocket(location.href.replace('http', 'ws') + 'socket');
    socket.onerror = () => reject(new Error());
    socket.onopen = () => {
      const amounts = [];
      for (const message of ['', 'abc', 'x'.repeat(70000), new Uint8Array(10), new Blob(['blob'])]) {
        socket.send(message);
        amounts.push(socket.bufferedAmount);
      }
      const end = performance.now() + 5000;
      const wait = () => {
        if (socket.bufferedAmount && performance.now() < end) return setTimeout(wait, 10);
        resolve(amounts + ',then,' + socket.bufferedAmount);
      };
      wait();
    };
  }));
  for (const name of ['__Host-a', '__hOsT-b', '__sEcUrE-c']) document.cookie = name + '=1; path=/';
  report('cookies', document.cookie.replaceAll(' ', ''));
  await attempt('jwk', async () => {
    const lengths = new Set();
    for (let i = 0; i < 40; i++) {
      const { privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-521' }, true, ['sign']);
      lengths.add((await crypto.subtle.exportKey('jwk', privateKey)).d.length);
    }
    return [...lengths].join();
  });
  await attempt('hkdf', async () => {
    const key = await crypto.subtle.importKey('raw', new Uint8Array(16), 'HKDF', false, ['deriveBits']);
    const algorithm = { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: new Uint8Array() };
    const bits = new Uint8Array(await crypto.subtle.deriveBits(algorithm, key, 128));
    return [...bits].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  });
  report('done', 1);
})();
</script>`;
// The document of a frame with a policy tells whether it can compile a module
const POLICY_PAGE = `<!doctype html><script>
const module = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
let now;
try { new WebAssembly.Module(module); now = 'ok'; } catch (error) { now = error.constructor === WebAssembly.CompileError; }
WebAssembly.compile(module).then(() => 'ok', (error) => error.constructor === WebAssembly.CompileError)
  .then((later) => parent.postMessage(now + ',' + later, '*'));
</script>`;

const browser = await launch();
const CLIP = await recordClip(browser, 1);
let shared;
const preloaded = [];
const { url: other } = await serve((req, res) => {
  const { pathname, search } = new URL(req.url, 'http://other');
  if (pathname === '/text') {
    if (search) res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    return res.end('text');
  }
  if (search) {
    shared = `${req.headers.origin === new URL(url).origin},${req.headers.cookie ?? 'no cookie'}`;
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  serveBytes(req, res, CLIP, 'video/webm');
});
const server = http.createServer((req, res) => {
  const { pathname, search } = new URL(req.url, 'http://own');
  if (pathname === '/clip.webm') return serveBytes(req, res, CLIP, 'video/webm');
  if (pathname === '/redirect') return res.writeHead(302, { Location: `${other}clip.webm` }).end();
  if (/^\/(ahead|repeated)/.test(pathname)) {
    preloaded.push(pathname);
    // Raw, as node joins some of them by itself
    return res
      .writeHead(200, [
        'Link',
        '<a>',
        'Link',
        '<b>',
        'Own',
        '1',
        'Own',
        '2',
        'Content-Type',
        'text/a',
        'Content-Type',
        'text/b',
      ])
      .end();
  }
  if (pathname === '/cut') {
    res.write('x'.repeat(1000));
    return setTimeout(() => res.destroy(), 200);
  }
  res.setHeader('Content-Type', 'text/html');
  if (pathname !== '/policy') {
    res.setHeader('Link', [
      '</ahead1>; rel=preload; as=script',
      '</ahead2>; rel=preload; as=script',
    ]);
    return res.end(page(other));
  }
  res.setHeader('Content-Security-Policy', decodeURIComponent(search.slice(1)).split('|'));
  res.end(POLICY_PAGE);
});
new WebSocketServer({ server });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;

const stack = await startStack();
const host = await browser.newPage();
const results = collect(host);
check('host page starts', await openHost(host, stack.app({ url })));
await results.wait('done');
const equal = (what, key, wanted) => check(what, results.get(key) === wanted, results.get(key));
equal('a video of the page: its frames are readable', 'own', 'readable');
equal('a video of another origin: they are not', 'foreign', 'SecurityError');
equal('nor after a redirect to another origin', 'redirected', 'SecurityError');
equal('crossorigin and a server that allows it: they are', 'shared', 'readable');
check('that request names the page and has no cookies', shared === 'true,no cookie', shared);
equal('crossorigin and a server that does not: no video', 'refused', 'error');
equal('a response of another origin without a policy', 'free', 'opaque');
equal('Cross-Origin-Resource-Policy: same-origin', 'policy', 'TypeError');
equal('WebAssembly without wasm-unsafe-eval does not compile', 'strict', 'true,true');
equal('with it, it does', 'wasm', 'ok,ok');
equal('of several policies all count', 'policies', 'true,true');
equal('repeated headers are one list, the last type counts', 'repeated', '<a>,<b>;1,2;text/b');
check(
  'every Link header preloads',
  preloaded.includes('/ahead1') && preloaded.includes('/ahead2'),
  preloaded.join(),
);
equal('a body in chunks that is cut off', 'cut', 'TypeError');
equal('APIs in a shared worker', 'worker', 'function,function,function');
equal('bufferedAmount', 'socket', '0,3,70003,70013,70017,then,0');
equal('prefixes of cookie names count in any case', 'cookies', 'other=1');
equal('the private part of a JWK has its full length', 'jwk', '88');
equal('HKDF with an empty salt', 'hkdf', '91e4e0640eb3242eb4ab90de0ba63abb');

await browser.close();
server.close();
finish();
