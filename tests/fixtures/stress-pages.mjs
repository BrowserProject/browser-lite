// Pages of tests/core/stress.mjs: one of each kind, all with links to the others and a script that
// keeps changing the document. Everything random comes from the seed in the address (?s=), so a
// page does the same again; what the user and the network do in between stays a race.
import { wav } from '../lib/index.mjs';

const TONE = wav(2);
const PIXEL =
  '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60" fill="teal"/><circle cx="40" cy="30" r="20" fill="gold"/></svg>';
const lorem = (n) => Array.from({ length: n }, (_, i) => `word${(i * 7) % 31}`).join(' ');

// In every page: a seeded random, links, and changes of the document every now and then
const COMMON = `
const seed = Number(new URLSearchParams(location.search).get('s')) || 1;
let state = seed;
const random = () => {
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (n) => Math.floor(random() * n);
const pick = (list) => list[int(list.length)];
const all = () => [...document.body.querySelectorAll('*:not(script):not(style)')];
const CHANGES = [
  () => pick(all())?.remove(),
  () => { const e = pick(all()); if (e) e.style.display = pick(['none', '', 'block', 'flex', 'grid', 'contents']); },
  () => { const e = pick(all()); if (e) e.style.position = pick(['fixed', 'sticky', 'absolute', '', 'relative']); },
  () => { const e = pick(all()); if (e) e.style.transform = pick(['rotate(5deg)', 'scale(1.5)', 'translateZ(0)', '', 'none']); },
  () => { const e = pick(all()); if (e) e.style.willChange = pick(['transform', 'opacity', 'scroll-position', '']); },
  () => { const e = pick(all()); if (e) e.style.overflow = pick(['auto', 'hidden', 'scroll', 'clip', '']); },
  () => { const e = pick(all()); if (e) { e.style.height = int(900) + 'px'; e.style.filter = pick(['', 'blur(2px)', 'none']); } },
  () => { const e = pick(all()); if (e) e.style.contentVisibility = pick(['auto', 'hidden', '']); },
  () => { const a = pick(all()), b = pick(all()); if (a && b && !a.contains(b)) b.append(a); },
  () => { const e = pick(all()); if (e && e.children.length < 40) e.append(e.cloneNode(true)); },
  () => { const e = pick(all()); e?.scrollIntoView({ behavior: pick(['smooth', 'auto']), block: 'center' }); },
  () => scrollTo({ top: int(4000), left: int(300), behavior: pick(['smooth', 'instant']) }),
  () => scrollBy(0, int(2000) - 1000),
  () => pick([...document.querySelectorAll('input,select,textarea,button,a')])?.focus(),
  () => document.activeElement?.blur(),
  () => { const e = pick(all()); if (e) getSelection().selectAllChildren(e); },
  () => { document.body.style.zoom = pick(['1', '1.2', '0.8', '']); },
  () => { document.documentElement.style.scrollBehavior = pick(['smooth', '']); },
  () => { const f = document.createElement('iframe'); f.src = other(); f.width = 300; document.body.prepend(f); },
  () => pick([...document.querySelectorAll('iframe')])?.remove(),
  () => { const f = pick([...document.querySelectorAll('iframe')]); if (f) f.src = other(); },
  () => { const s = document.createElement('style'); s.textContent = 'p{color:rgb(' + int(255) + ',0,0);column-count:' + (1 + int(3)) + '}'; document.head.append(s); },
  () => pick([...document.querySelectorAll('style')])?.toggleAttribute('disabled'),
  () => { const e = pick(all()); e?.animate?.([{ transform: 'translateX(0)' }, { transform: 'translateX(200px)', opacity: 0.3 }], { duration: 100 + int(2000), iterations: pick([1, 3, Infinity]) }); },
  () => document.getAnimations().forEach((animation) => pick([() => animation.pause(), () => animation.cancel(), () => animation.reverse(), () => {}])()),
  () => document.startViewTransition?.(() => pick(CHANGES.slice(0, 10))()),
];
const names = window.STRESS_NAMES;
const other = () => pick(names) + '?s=' + (1 + int(1e6));
const change = () => { try { pick(CHANGES)(); } catch {} };
const later = (f, ms) => setTimeout(f, int(ms));
addEventListener('DOMContentLoaded', () => {
  const nav = document.createElement('nav');
  for (let i = 0; i < 6; i++) {
    const a = document.createElement('a');
    a.href = other();
    a.textContent = 'link ' + a.pathname + ' ';
    if (i === 5) a.target = '_blank';
    nav.append(a);
  }
  nav.style.cssText = 'font-size:24px;line-height:2';
  document.body.prepend(nav);
  // Half of the pages stay calm
  if (seed % 2) {
    const loop = () => { change(); later(loop, 700); };
    later(loop, 1500);
  }
});
`;

const KINDS = {
  text: () => `<style>header{position:fixed;top:0;background:#eee;right:0}h2{position:sticky;top:0}</style>
    <header>fixed header</header>${Array.from({ length: 30 }, (_, i) => `<h2 id="h${i}">Part ${i}</h2><p>${lorem(120)}</p>`).join('')}`,
  form: () => `<form action="form" method="post"><input name="a" value="text"><input type="password"><input type="number"><input type="range">
    <input type="date"><input type="time"><input type="color"><input type="file"><input type="checkbox"><input type="radio" name="r"><input type="radio" name="r">
    <input list="d"><datalist id="d"><option>alpha<option>beta<option>gamma</datalist><input type="search"><input autofocus>
    <select id="one" style="font-size:20px"><option>One<option>Two<optgroup label="Group"><option>Three<option>Four</optgroup></select>
    <select multiple size="4"><option>A<option>B<option>C<option>D<option>E</select><select id="many"></select>
    <textarea rows="4">${lorem(40)}</textarea><div contenteditable style="border:1px solid">edit ${lorem(20)}</div>
    <progress></progress><meter value=".4"></meter><button>send</button><button type="reset">reset</button></form>
    <details><summary>more</summary>${lorem(30)}</details>
    <script>
      const many = document.getElementById('many');
      const fill = () => many.replaceChildren(...Array.from({ length: int(60) }, (_, i) => new Option('Option ' + i, i)));
      fill();
      setInterval(() => { try { pick([fill, () => many.options[int(9)]?.remove(), () => document.getElementById('one').append(new Option('new')),
        () => { document.getElementById('one').style.color = 'red'; }, () => many.showPicker?.()])(); } catch {} }, 900);
      document.addEventListener('beforeinput', (e) => int(5) || e.target.remove?.());
    </script>`,
  frames:
    () => `<div style="height:300px;overflow:auto"><iframe src="text?s=2" height="500"></iframe><iframe src="scroll?s=3"></iframe></div>
    <iframe srcdoc="<body style='height:2000px'>inner<input></body>"></iframe><iframe src="layers?s=5" style="position:fixed;bottom:0;right:0"></iframe>
    <iframe src="form?s=4" width="600"></iframe><iframe sandbox="allow-scripts" src="canvas?s=6"></iframe><div style="height:3000px">below</div>
    <script>setInterval(() => { const f = pick([...document.querySelectorAll('iframe')]); try { pick([() => f.remove(), () => f.contentWindow.location.reload(),
      () => f.contentWindow.scrollTo(0, 300), () => f.contentDocument.write('<p>written'), () => document.body.append(f), () => { f.width = 100 + int(500); }])(); } catch {} }, 1200);</script>`,
  canvas:
    () => `<canvas id="a" width="400" height="300"></canvas><canvas id="b" width="300" height="200"></canvas><div style="height:1500px"></div>
    <script>
      const c = document.getElementById('a').getContext('2d');
      const gl = document.getElementById('b').getContext(pick(['webgl2', 'webgl', '2d']));
      let n = 0;
      const draw = () => { n++; c.fillStyle = 'hsl(' + n % 360 + ' 80% 50%)'; c.fillRect(n % 400, n % 300, 60, 40); c.fillText('frame ' + n, 10, 20);
        if (gl?.clear) { gl.clearColor(Math.sin(n / 20), 0, 1, 1); gl.clear(gl.COLOR_BUFFER_BIT); }
        if (n % 97 === 0) document.getElementById('a').width = 200 + int(400);
        requestAnimationFrame(draw); };
      draw();
      try { const o = document.createElement('canvas'); document.body.append(o); const w = new Worker(URL.createObjectURL(new Blob(['onmessage=e=>{const c=e.data.getContext("2d");let n=0;const f=()=>{c.fillRect(n++%300,0,9,99);requestAnimationFrame(f)};f()}'])));
        const t = o.transferControlToOffscreen(); w.postMessage(t, [t]); later(() => w.terminate(), 5000); } catch {}
    </script>`,
  layers:
    () => `<style>@keyframes m{to{transform:translate(300px,200px) rotate(360deg)}}@keyframes o{50%{opacity:.1}}
    .l{width:120px;height:90px;margin:8px;background:linear-gradient(red,blue);will-change:transform;animation:m 3s infinite alternate}
    .o{animation:o 1s infinite;backdrop-filter:blur(3px)}.p{perspective:300px;transform-style:preserve-3d;mix-blend-mode:multiply}
    .k{mask-image:linear-gradient(#000,transparent);clip-path:circle(60px)}</style>
    ${Array.from({ length: 24 }, (_, i) => `<div class="${['l', 'l o', 'l p', 'l k'][i % 4]}"><div class="o">layer ${i}</div></div>`).join('')}`,
  table:
    () => `<table border="1">${Array.from({ length: 120 }, (_, r) => `<tr>${Array.from({ length: 10 }, (_, c) => `<td>${r}/${c}</td>`).join('')}</tr>`).join('')}</table>
    <script>const table = document.querySelector('table'); table.addEventListener('mouseover', (e) => { e.target.style.background = 'yellow'; });
      setInterval(() => { try { pick([() => table.deleteRow(int(table.rows.length)), () => table.insertRow(int(9)).insertCell().append('new'), () => table.append(...[...table.rows].reverse()), () => { table.style.display = pick(['flex', '', 'block']); }])(); } catch {} }, 300);</script>`,
  media:
    () => `<audio controls src="tone.wav"></audio><video controls src="tone.wav" width="320" height="180"></video><video src="missing.mp4" autoplay muted></video>
    <img src="picture.svg"><picture><source srcset="picture.svg?2"><img loading="lazy" src="picture.svg?3"></picture><div style="height:1800px"></div><img loading="lazy" src="picture.svg?4">
    <script>setInterval(() => { const m = pick([...document.querySelectorAll('audio,video')]); try { pick([() => m.play().catch(() => {}), () => m.pause(), () => { m.currentTime = random() * 2; }, () => m.load(), () => m.remove(), () => { m.playbackRate = 2; },
      () => { const x = new AudioContext(); const o = x.createOscillator(); o.connect(x.destination); o.start(); later(() => x.close(), 900); }])(); } catch {} }, 800);</script>`,
  dialogs:
    () => `<dialog id="d">modal <button onclick="d.close()">close</button><input></dialog><div popover id="p">popover ${lorem(9)}</div><button popovertarget="p">popover</button>
    <button onclick="alert('alert')">alert</button><button onclick="d.showModal()">dialog</button><button onclick="print()">print</button><button onclick="document.title=prompt('name','x')">prompt</button>
    <div style="height:1500px">${lorem(300)}</div>
    <script>if (int(3) === 0) addEventListener('beforeunload', (e) => e.preventDefault());
      later(() => alert('late'), 9000); later(() => confirm('sure?') && d.showModal(), 6000); later(() => p.showPopover(), 3000); later(() => print(), 12000);
      if (int(4) === 0) addEventListener('pagehide', () => { try { alert('hide'); } catch {} });</script>`,
  fullscreen:
    () => `<div id="f" style="background:#cfc;height:300px" tabindex="0">click for fullscreen<video controls src="tone.wav"></video></div><div style="height:2000px"></div>
    <script>f.addEventListener('click', () => (document.fullscreenElement ? document.exitFullscreen() : pick([f, document.documentElement, document.querySelector('video')]).requestFullscreen()).catch(() => {}));
      f.onkeydown = () => f.click(); document.addEventListener('fullscreenchange', () => { if (int(3) === 0) later(() => pick([() => f.remove(), () => { location.href = other(); }, () => document.exitFullscreen()])(), 800); });</script>`,
  scroll:
    () => `<style>html{scroll-snap-type:y proximity}section{height:90vh;scroll-snap-align:start;border:2px solid}
    @keyframes g{from{width:0}to{width:100%}}#bar{position:fixed;top:0;height:5px;background:red;animation:g linear;animation-timeline:scroll()}
    .in{overflow:auto;height:200px;width:300px;scroll-snap-type:both mandatory;overscroll-behavior:contain}.in div{height:180px;width:900px;scroll-snap-align:center;background:#def;margin:9px}
    .v{animation:g linear both;animation-timeline:view();background:#fcc}</style><div id="bar"></div>
    ${Array.from({ length: 12 }, (_, i) => `<section>${i}<div class="in"><div>a</div><div>b</div><div>c</div></div><p class="v">view</p></section>`).join('')}
    <script>addEventListener('scroll', () => { document.title = 'at ' + Math.round(scrollY); });
      addEventListener('wheel', (e) => { if (int(9) === 0) e.preventDefault(); }, { passive: false }); addEventListener('touchmove', (e) => { if (e.cancelable && int(9) === 0) e.preventDefault(); }, { passive: false });
      const seen = new IntersectionObserver((list) => list.forEach((x) => x.target.classList.toggle('v', x.isIntersecting)), { threshold: [0, 0.5, 1] }); document.querySelectorAll('section').forEach((s) => seen.observe(s));
      new ResizeObserver(() => { if (int(4) === 0) document.querySelector('.in')?.scrollTo(200, 200); }).observe(document.body);</script>`,
  history:
    () => `<style>@view-transition{navigation:auto}#x{view-transition-name:x;width:99px;height:99px;background:lime}</style><div id="x"></div><div style="height:2500px" id="low">${lorem(200)}</div>
    <script>let steps = 0; const step = () => { if (steps++ > 6) return; pick([() => history.pushState({ n: steps }, '', '?s=' + seed + '#p' + steps), () => history.replaceState(null, '', '#r' + steps), () => { location.hash = pick(['x', 'low', 'none']); },
      () => history.back(), () => history.forward(), () => navigation?.navigate?.('#n' + steps), () => document.startViewTransition?.(() => { document.getElementById('x').style.marginLeft = int(300) + 'px'; }), () => location.replace(other())])(); later(step, 1500); }; later(step, 1500);
      navigation?.addEventListener('navigate', (e) => { if (e.canIntercept && int(4) === 0) e.intercept({ handler: () => new Promise((r) => later(r, 500)) }); });</script>`,
  slow: () =>
    `<link rel="stylesheet" href="late.css?ms=700"><p>${lorem(200)}</p><img src="late.svg?ms=2500"><script src="late.js?ms=400"></script><img src="late.svg?ms=5000"><p>${lorem(300)}</p><iframe src="late.html?ms=1500"></iframe>`,
  shadow:
    () => `<x-box>light ${lorem(20)}</x-box><x-box><b slot="s">slotted</b></x-box><div id="host"></div>
    <script>customElements.define('x-box', class extends HTMLElement { connectedCallback() { if (!this.shadowRoot) this.attachShadow({ mode: 'open' }).innerHTML = '<style>:host{display:block;border:1px solid;container-type:inline-size}@container (width>300px){p{color:red}}</style><p><slot></slot></p><slot name="s"></slot><input>'; } disconnectedCallback() { later(() => document.body?.append(this), 500); } });
      new MutationObserver((list) => { if (list.length > 3) document.body.dataset.n = list.length; }).observe(document, { subtree: true, childList: true });
      setInterval(() => { const x = document.createElement('x-box'); x.textContent = 'made ' + int(99); document.body.append(x); if (document.body.children.length > 60) document.querySelector('x-box')?.remove(); }, 250);
      const w = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(1), 50)']))); w.onmessage = () => { document.body.dataset.t = Date.now() % 9; };</script>`,
  type: () => `<style>@font-face{font-family:F;src:url(late.svg?ms=900)}.w{writing-mode:vertical-rl;height:300px}.c{columns:3;font-family:F,serif}.r{direction:rtl}</style>
    <p class="c">${lorem(300)}</p><p class="w">\u7e26\u66f8\u304d ${lorem(60)}</p><p class="r">\u0634\u0628\u0643\u0629 \u05e9\u05dc\u05d5\u05dd ${lorem(40)}</p><p>\u{1f600}\u{1f468}\u200d\u{1f469}\u200d\u{1f467} <ruby>\u6f22<rt>kan</rt></ruby> a\u0301\u0302\u0303</p><p contenteditable spellcheck="true">${lorem(30)} mispeled wrods</p><math><mfrac><mi>a</mi><msqrt><mi>b</mi></msqrt></mfrac></math>`,
  windows:
    () => `<button onclick="open(other())">open</button><button onclick="open('about:blank').document.write('<p>written')">write</button><p>${lorem(200)}</p>
    <script>addEventListener('message', () => {}); if (opener) { later(() => { try { opener.postMessage(1, '*'); pick([() => close(), () => { opener.location.href = other(); }, () => {}])(); } catch {} }, 4000); }
      const channel = new BroadcastChannel('stress'); channel.onmessage = change; setInterval(() => channel.postMessage(1), 1000); try { localStorage.n = Number(localStorage.n || 0) + 1; indexedDB.open('s'); } catch {}</script>`,
  touch:
    () => `<meta name="viewport" content="width=700, initial-scale=1"><div id="m" style="touch-action:none;width:400px;height:300px;background:#fda">map</div><div draggable="true" style="width:99px;height:60px;background:#ada">drag</div><div style="touch-action:pan-x;overflow:auto;width:300px"><div style="width:2000px;height:200px;background:linear-gradient(90deg,red,blue)"></div></div><p style="position:fixed;bottom:0">fixed</p><div style="height:4000px;width:1600px">${lorem(400)}</div>
    <script>let z = 1; m.addEventListener('wheel', (e) => { if (e.ctrlKey) { e.preventDefault(); z *= Math.exp(-e.deltaY / 100); m.style.transform = 'scale(' + Math.min(4, z) + ')'; } }, { passive: false });
      m.addEventListener('pointerdown', (e) => m.setPointerCapture(e.pointerId)); m.addEventListener('pointermove', (e) => { m.style.marginLeft = e.offsetX % 100 + 'px'; });
      visualViewport.addEventListener('resize', () => { if (int(5) === 0) scrollTo(0, 100); }); addEventListener('dragstart', (e) => e.dataTransfer.setData('text', 'x')); addEventListener('dragover', (e) => e.preventDefault()); addEventListener('drop', (e) => { e.preventDefault(); change(); });</script>`,
  svg: () => `<svg width="600" height="400" viewBox="0 0 60 40"><defs><filter id="f"><feGaussianBlur stdDeviation="1"/></filter><linearGradient id="g"><stop stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient><g id="u"><rect width="9" height="9"/></g></defs>
    ${Array.from({ length: 30 }, (_, i) => `<circle cx="${i * 2}" cy="${(i * 7) % 40}" r="3" fill="url(#g)" ${i % 5 ? '' : 'filter="url(#f)"'}><animate attributeName="r" values="1;5;1" dur="${1 + (i % 3)}s" repeatCount="indefinite"/></circle>`).join('')}<use href="#u" x="20"/><foreignObject x="5" y="5" width="30" height="20"><p xmlns="http://www.w3.org/1999/xhtml" style="font-size:3px">html ${lorem(10)}</p></foreignObject><text x="5" y="35" font-size="4">text</text></svg><div style="height:900px"></div>`,
};
const NAMES = Object.keys(KINDS);

const html = (name) =>
  `<!doctype html><meta charset="utf-8"><title>${name}</title><script>window.STRESS_NAMES=${JSON.stringify([...NAMES, ...EXTRA])};${COMMON}</script>${KINDS[name]()}`;

// What is not a page of its own: a picture, plain text, XML, an answer without a page, a
// download, a redirect, an error and a page that breaks off
const EXTRA = ['picture.svg', 'plain.txt', 'data.xml', 'nothing', 'file.bin', 'moved', 'broken'];

/** Names of the pages, for addresses like `<site>/<name>?s=<seed>`. */
export const STRESS_PAGES = [...NAMES, ...EXTRA];

/** Request handler of the site. */
export function stressSite(req, res) {
  const url = new URL(req.url, 'http://x');
  const name = url.pathname.slice(1);
  const send = (type, body, status = 200, headers = {}) =>
    res.writeHead(status, { 'Content-Type': type, ...headers }).end(body);
  const wait = Number(url.searchParams.get('ms')) || 0;
  if (KINDS[name]) {
    req.resume();
    return send('text/html; charset=utf-8', html(name));
  }
  if (name === 'tone.wav') return send('audio/wav', TONE);
  if (name === 'picture.svg') return send('image/svg+xml', PIXEL);
  if (name === 'plain.txt') return send('text/plain', lorem(3000));
  if (name === 'data.xml') return send('text/xml', '<a><b c="1">text</b><b/></a>');
  if (name === 'nothing') return res.writeHead(204).end();
  if (name === 'file.bin')
    return send('application/octet-stream', PIXEL, 200, {
      'Content-Disposition': 'attachment; filename="file.bin"',
    });
  if (name === 'moved') return res.writeHead(302, { Location: `text${url.search}` }).end();
  if (name === 'broken') {
    res.writeHead(200, { 'Content-Type': 'text/html' }).write(html('text').slice(0, 9000));
    return setTimeout(() => res.destroy(), 600);
  }
  if (name === 'late.css') return setTimeout(() => send('text/css', 'p{color:navy}'), wait);
  if (name === 'late.js') return setTimeout(() => send('text/javascript', 'change()'), wait);
  if (name === 'late.svg') return setTimeout(() => send('image/svg+xml', PIXEL), wait);
  if (name === 'late.html') return setTimeout(() => send('text/html', '<p>late'), wait);
  return send('text/plain', 'not found', 404);
}
