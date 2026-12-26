// The page of the warm-up (engine/src/WarmUp.cpp): what pages commonly do, in small steps, the common
// things first. Each call of the function this script returns runs one step and answers its name,
// after the last one with nothing. Nothing here has an effect outside its document, and its content is
// never seen. No storage, no request and nothing that reads a file of lazy/, as the engine thread
// would wait for it: no Intl or localeCompare, no italic text and only Latin-1 (summary has a
// marker of its own by default, a triangle).
(() => {
  const words =
    'the of and to in is you that it for was on are with as they at be this from have or by one had not but what all were when we there can an your which their said if do will each about how up out them then she many some so these would other into has more her two like him see time could no make than first been its who now people my made over did down only way find use may water long little very after words called just where most know'.split(' ');
  const text = (count, start = 0) => Array.from({ length: count }, (_, i) => words[(start * 7 + i * 13) % words.length]).join(' ');
  const root = document.documentElement;

  // Style sheets as frameworks write them: resets, custom properties, utilities, components,
  // states, media queries, animations
  const colors = ['#1a73e8', '#fff', 'rgba(0, 0, 0, .54)', 'rgb(32 33 36 / 87%)', 'hsl(210, 60%, 40%)', 'transparent', 'currentColor', 'white', '#0000001f'];
  const color = (i) => colors[i % colors.length];
  const resets = [
    '*,::before,::after{box-sizing:border-box;border:0 solid;--tw-shadow:0 0 #0000}html{line-height:1.5;-webkit-text-size-adjust:100%;font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;font-size:16px}body{margin:0;color:var(--text);background:var(--back)}h1,h2,h3,h4{font-size:inherit;font-weight:inherit;margin:0 0 .5em}a{color:inherit;text-decoration:inherit}img,svg,video{display:block;max-width:100%;height:auto;vertical-align:middle}button,input,select,textarea{font:inherit;color:inherit;margin:0;padding:0}ul,ol{list-style:none;margin:0;padding:0}table{border-collapse:collapse;text-indent:0}[hidden]{display:none!important}',
    ':root{--text:#202124;--back:#fff;--gap:16px;--radius:8px;--shadow:0 1px 2px rgba(60,64,67,.3),0 1px 3px 1px rgba(60,64,67,.15);--font:"Roboto","Helvetica Neue",Arial,sans-serif;--column:calc((100% - 3*var(--gap))/4)}',
    '@font-face{font-family:"Warm";font-style:normal;font-weight:100 900;font-display:swap;src:local("Warm-None");unicode-range:U+0000-00FF,U+0131,U+0152-0153}',
    '@keyframes spin{from{transform:rotate(0)}to{transform:rotate(360deg)}}@keyframes fade{0%{opacity:0;transform:translateY(8px)}60%{opacity:.8}100%{opacity:1;transform:none}}',
    'summary{list-style:none}@supports (display:grid) and (not (display:inline-grid)){.unused{float:left}}@layer base,components;@layer base{.lay{color:red}}',
  ];
  const rules = [
    (i) => `.m-${i}{margin:${i % 9}px ${i % 5}rem ${i % 7}% auto}.p-${i}{padding:${i % 11}px calc(${i % 3}px + ${i % 4}em)}.w-${i}{width:${i % 100}%;max-width:${i * 10}px;min-width:0}.text-${i}{font-size:${(10 + (i % 20)) / 16}rem;line-height:${1 + (i % 10) / 10};letter-spacing:.0${i % 9}em;color:${color(i)}}`,
    (i) => `.c${i},.c${i}:hover>.d${i} a:not(.x):focus-visible,.no-js .c${i}::before{display:flex;flex-flow:row wrap;flex:1 1 ${i}%;align-items:center;justify-content:space-between;gap:var(--gap) ${i % 8}px;border:1px solid ${color(i + 1)};border-radius:var(--radius) ${i % 4}px;box-shadow:var(--shadow);transition:color .15s ease-in-out,transform ${i * 10}ms cubic-bezier(.4,0,.2,1) 50ms;background:${color(i + 2)} linear-gradient(${i}deg,${color(i)} 0%,${color(i + 3)} 100%) no-repeat center/cover}`,
    (i) => `.g${i}{display:grid;grid-template-columns:repeat(auto-fill,minmax(${120 + i}px,1fr));grid-gap:${i % 20}px;grid-auto-rows:minmax(20px,auto)}.g${i}>li:nth-child(${(i % 5) + 2}n+1){grid-column:span 2}.g${i}>:last-child::after{content:"\\00bb";position:absolute;top:0;right:${i}px;z-index:${i}}`,
    (i) => `@media (min-width:${320 + i * 16}px) and (max-width:${1200 + i}px){.c${i}{flex-direction:column;position:relative;top:0;inset-inline-start:0}.p-${i}{padding:0}}@media screen and (prefers-reduced-motion:reduce),print{.t${i}{transition:none!important;animation-duration:.01ms}}.k${i}{animation:fade ${i * 20}ms ease-out ${i}ms 2 both,spin 1s linear infinite;counter-reset:item ${i};text-wrap:balance;clip-path:inset(0 ${i}px);width:clamp(${i}px,50% + 1rem,min(100vw,${i * 20}px))}`,
    (i) => `.o${i}{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.${i % 10};transform:translate3d(0,${i % 5}px,0) scale(1.0${i % 9});will-change:transform;visibility:visible;cursor:pointer;-webkit-font-smoothing:antialiased;filter:none;aspect-ratio:16/9;object-fit:cover}[data-kind="k${i}"]:is(.a,.b) .e${i},.f${i}+.f${i}~*{font:500 ${12 + (i % 6)}px/1.4 var(--font);text-align:center;vertical-align:top}`,
  ];
  // The rule number n of a part: ten times each kind
  const RULES = 50;
  const rule = (part, n) => rules[n % rules.length](part * 10 + Math.floor(n / rules.length));

  // Markup of a news page or a shop
  const card = (i) =>
    `<li class="card c${i % 160} p-${i % 40}" data-kind="k${i % 160}" id="item-${i}"><a href="/story/${i}?from=home&amp;pos=${i}" class="d${i % 160} o${i % 40}" aria-label="Story ${i}"><picture><source media="(min-width: 600px)" srcset="" type="image/webp"><span class="img w-${i % 100}" style="padding-top:56.25%;background-color:${color(i)}"></span></picture><h3 class="text-${i % 160}">${text(8, i)}</h3></a><p class="lead">${text(24, i + 3)} <b>${text(2, i)}</b>, <strong>caf\u00e9 &ndash; na&iuml;ve</strong>&hellip; <a href="#x">${text(3, i)}</a></p><div class="meta"><time datetime="2026-01-01T00:00:00Z">${i} min</time><span>${text(2, i)}</span><button type="button" class="btn btn-primary" aria-pressed="false"><svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09z"/></svg><span>Save</span></button></div></li>`;
  // Its pieces below each other; the cards go into the list of the third
  const pieces = (part) => [
    `<!-- ${part} --><header class="c1 top"><nav aria-label="Main"><ul class="c2">${Array.from({ length: 8 }, (_, i) => `<li class="c${i}"><a href="/s/${i}">${text(1, i)}</a></li>`).join('')}</ul></nav></header>`,
    `<header><form action="/search" role="search"><label for="q${part}">Search</label><input id="q${part}" type="search" name="q" placeholder="Search" autocomplete="off"><select><option selected>One<option>Two</select><textarea rows="2">text</textarea><input type="checkbox" checked><button>Go</button></form></header>`,
    `<h1 class="text-20">${text(6)}</h1><section class="wide"><ul class="g${part} cards"></ul></section>`,
    `<table><thead><tr><th>${text(1)}<th>${text(1, 2)}</thead><tbody>${Array.from({ length: 6 }, (_, i) => `<tr><td>${i}</td><td colspan="1">${text(3, i)}</td></tr>`).join('')}</tbody></table>`,
    `<aside><details open><summary>${text(2)}</summary><blockquote>${text(20)}</blockquote></details><ol>${'<li>one<li>two'.repeat(3)}</ol><pre><code>let a = 1;\nlet b;</code></pre></aside><footer class="c3"><small>&copy; 2026</small></footer>`,
  ];

  // A bundle: another one each time, so nothing comes from the cache of parsed code. Every second one
  // has a character that makes its source 16 bits wide, like many on the web
  const bundle = (n, count = 2) => `/* ${n % 2 ? '\u2026' : ''} */
"use strict";var e${n}=Object.create,t=Object.defineProperty,r=Object.getOwnPropertyNames,o=Object.prototype.hasOwnProperty;
var i=(e,t)=>function(){return t||(0,e[r(e)[0]])((t={exports:{}}).exports,t),t.exports},a=(e,n)=>{for(var r in n)t(e,r,{get:n[r],enumerable:!0})};
var modules=[${Array.from(
    { length: count },
    (_, k) => `function(e,t,n){"use strict";n.d(t,{Z:function(){return u${k}},x:()=>p${k}});var r=n(${(k + 1) % count}),o=void 0,i=/^(?:https?:)?\\/\\/([^/?#]+)(.*)$/i;
class s${k} extends (r&&r.Base||Object){static defaults={retry:${k},name:"m${n}-${k}"};#count=0;constructor(e={}){super();const{size:t=${k},...n}=e;this.size=t;this.rest={...n,id:\`id-\${t}-\${this.#count}\`}}get count(){return this.#count}add(e){return this.#count+=e??1,this}async load(e){try{const t=await e;return[t,...(this.rest.list||[])]}catch(e){throw new Error("failed: "+e?.message)}finally{this.done=!0}}*[Symbol.iterator](){for(let e=0;e<this.size;e++)yield e}}
function u${k}(e,t){var n,l=arguments.length>2&&void 0!==arguments[2]?arguments[2]:{},c=[];if(null==e||"object"!=typeof e)return"";switch(e.type){case"a":n=1;break;case"b":case"c":n=2;break;default:n=${k}}for(var f in e)o=e[f],Object.prototype.hasOwnProperty.call(e,f)&&("function"==typeof o?c.push(f):o&&c.push(f+"="+String(o)));do{n--}while(n>0);e:for(let e=0;e<3;e++){if(e===1)continue e;l[e]=e<<2|1}return i.test(e.href||"")?c.join("&").replace(/[&<>"']/g,(function(e){return{"&":"&amp;","<":"&lt;"}[e]||e})):c.length?(0,c.sort((e,t)=>e<t?-1:e>t?1:0)).map(e=>e.toUpperCase()).filter(Boolean).slice(0,5).concat([typeof l,n%7,!0]).join(","):null!==t&&void 0!==t?t:""}
const p${k}=(e,{a:t,b:[n,r]=[1,2],...o}={})=>{const i=new Map([["k",e]]),s=new Set(Object.keys(o));let a=0;for(const[e,t]of i)a+=e.length;s.forEach(e=>{a+=e.length});return a>${k}?{...o,a}:t?.b?.[n]??r};
var React${k}={createElement:function(e,t){for(var n=[],r=2;r<arguments.length;r++)n.push(arguments[r]);return{$$typeof:Symbol.for("react.element"),type:e,key:t&&t.key||null,props:Object.assign({},t,{children:n})}}}}`,
  ).join(',')}];
var cache={};function require(e){var t=cache[e];if(void 0!==t)return t.exports;var n=cache[e]={exports:{}};return modules[e](n,n.exports,require),n.exports}
require.d=(e,t)=>{for(var n in t)o.call(t,n)&&!o.call(e,n)&&Object.defineProperty(e,n,{enumerable:!0,get:t[n]})};require.r=e=>{Object.defineProperty(e,"__esModule",{value:!0})};
var out=[];for(let e=0;e<modules.length;e++){const t=require(e);out.push(t.Z({type:"b",href:"https://a.example/x?y=${n}",id:e,on(){}},"x"),t.x("k",{a:{b:[1,2]},q:1}))}return out;`;

  // What a framework does with its components
  const render = (node, parent) => {
    if (typeof node === 'string') return parent.appendChild(document.createTextNode(node));
    const element = document.createElement(node.type);
    for (const [name, value] of Object.entries(node.props)) {
      if (name === 'children') continue;
      if (name.startsWith('on')) element.addEventListener(name.slice(2).toLowerCase(), value);
      else if (name === 'style') Object.assign(element.style, value);
      else if (name === 'className') element.className = value;
      else element.setAttribute(name, value);
    }
    for (const child of node.props.children) render(child, element);
    parent.appendChild(element);
    return element;
  };
  const h = (type, props, ...children) => ({ type, props: { ...props, children } });

  const addStyle = (rules) => {
    const style = document.createElement('style');
    style.textContent = rules;
    document.head.append(style);
  };
  const measure = (host) => {
    let sum = 0;
    for (const element of host.querySelectorAll('li, a, td, button')) {
      const box = element.getBoundingClientRect();
      sum += box.width + element.offsetHeight;
    }
    const style = getComputedStyle(host.lastElementChild);
    return [sum, style.display, style.color, style.getPropertyValue('--gap'), style.transform, style.fontSize];
  };
  const module = (n) => {
    const script = document.createElement('script');
    script.type = 'module';
    script.textContent = `const { first = ${n}, ...others } = { c: 1 }; export const start = async () => { for await (const part of [first]) others.part = part; }; export default class extends Array {} await start(); ${bundle(n, 1).replace('return out;', '').replace('"use strict";', '')}`;
    document.head.append(script);
  };
  const row = (i, onClick) =>
    h('div', { className: `row c${i}`, 'data-id': i, style: { width: `${i}px`, opacity: '0.5' } }, h('button', { type: 'button', onClick, 'aria-label': 'x' }, text(2, i)), h('span', { title: text(3, i) }, text(4, i)));
  const click = (button) => {
    button.click();
    button.closest('.row').classList.toggle('open');
    button.dispatchEvent(new CustomEvent('warm', { bubbles: true, detail: { row: 1 } }));
    button.nextElementSibling.textContent = 'changed';
  };
  const items = (n) => Array.from({ length: 10 }, (_, i) => ({ id: i + n, name: text(3, i), tags: ['a', 'b', null], price: i * 1.5, nested: { on: i % 2 === 0, at: '2026-01-02T03:04:05.000Z' } }));
  // Also as a script, which JSC reads with its JSON parser
  const json = (n) => {
    const source = JSON.stringify(items(n));
    JSON.parse(source);
    JSON.parse(source.replace('two', '\u2026').concat(' '));
    return (0, eval)(`(${source})`).length;
  };
  const clone = (n) => structuredClone(items(n)).length;
  const sort = (n) => {
    const copy = items(n);
    copy.sort((a, b) => b.price - a.price || (a.name < b.name ? -1 : 1));
    const groups = copy.reduce((all, { id, name, ...rest }) => ((all[name[0]] ??= []).push({ id, ...rest }), all), {});
    return new Map(Object.entries(groups)).size + Math.max(...copy.map((item) => item.id));
  };
  const address = (n) => {
    const url = new URL(`/a/b?q=${encodeURIComponent(text(2, n))}#h`, 'https://www.example.com/x/');
    url.searchParams.append('n', String(n));
    return url.href;
  };
  const strings = (n) => {
    const cookies = 'a=1; b=two; c=%20x'.split('; ').map((pair) => pair.split(/=(.*)/s));
    const parts = text(30, n).replace(/\b(\w)(\w*)/g, (_, a, b) => a.toUpperCase() + b).match(/[A-Z]\w+/g);
    return [cookies.length, parts.join('').charCodeAt(3), parseInt('12px', 10), (12.345).toFixed(2)];
  };
  const dates = (n) => {
    const date = new Date(Date.parse('Fri, 02 Jan 2026 03:04:05 GMT') + n);
    return [date.toISOString(), date.getDay()];
  };
  const promises = async () => {
    await Promise.all([Promise.resolve(1), new Promise((resolve) => resolve(2)), (async () => 3)()]);
  };
  const mark = (host) => {
    host.querySelectorAll('.card').forEach((element, i) => i % 3 || element.classList.add('active', `text-${i % 160}`));
  };
  const move = (host) => {
    host.querySelectorAll('.card').forEach((element, i) => i % 5 || element.style.setProperty('margin-top', `${i % 7}px`));
  };
  const theme = () => {
    root.classList.toggle('no-js');
  };

  // One new thing each, so no step makes the engine run much code for the first time
  const singles = [
    '<div></div>',
    '<div style="width:1ex"></div>',
    '<p>the</p>',
    '<p>of <b>and</b> <a href="/x">to</a></p>',
    '<div style="float:left;width:50%;height:9px;margin:1px;color:#123">in</div>',
    '<span style="position:absolute;top:1px;display:inline-block">is</span>',
    '<ul><li>you</ul>',
    '<div style="display:flex"><span>that</span></div>',
    '<div style="display:flex;flex-wrap:wrap;gap:4px"><p style="flex:1 1 50%">it</p><p>for</p></div>',
    '<div style="display:grid;grid-template-columns:1fr 2fr"><p>was</p><p>on</p></div>',
    '<button>Go</button>',
    '<input type="search" placeholder="Search">',
    '<input type="checkbox" checked>',
    '<select><option>One<option>Two</select>',
    '<textarea rows="2">text</textarea>',
    '<table><tr><td>are<td>with</table>',
    '<svg width="16" height="16" viewBox="0 0 24 24"><path d="M12 21l-1-1C5 15 2 12 2 8z"/></svg>',
    '<img alt="as" width="9" height="9"><picture><source srcset="" type="image/webp"></picture>',
    '<details open><summary style="list-style:none">they</summary>be</details>',
  ];

  // The styles of what was added, then its layout
  function* show(host, name) {
    getComputedStyle(host).color;
    yield `style of ${name}`;
    host.offsetHeight;
    yield `layout of ${name}`;
  }

  function* one(html) {
    const host = document.createElement('div');
    host.innerHTML = html;
    document.body.append(host);
    yield html;
    yield* show(host, html);
    host.remove();
  }

  function* styles(part) {
    const size = part ? 10 : 1;
    for (let n = 0; n < RULES; n += size) {
      addStyle(Array.from({ length: size }, (_, i) => rule(part, n + i)).join('\n'));
      yield 'style sheet';
    }
  }

  function* cards(host, part) {
    const list = host.querySelector('.cards');
    for (let i = 0; i < 6; i++) {
      list.insertAdjacentHTML('beforeend', card(i + part * 6));
      yield 'card';
      yield* show(host, 'card');
    }
  }

  function* scripts(part) {
    for (let i = 0; i < 6; i++) {
      const source = bundle(part * 6 + i, part || i ? 2 : 1);
      yield 'source';
      const script = new Function(source);
      yield 'parsing';
      script();
      yield 'script';
    }
    module(part);
    yield 'module';
  }

  function* app(host) {
    const rows = document.createElement('section');
    const observer = new MutationObserver((records) => records.length);
    observer.observe(rows, { childList: true, subtree: true, attributes: true });
    host.prepend(rows);
    for (let i = 0; i < 5; i++) {
      const element = render(row(i, () => rows.classList.add('clicked')), rows);
      yield 'elements';
      click(element.querySelector('button'));
      yield 'events';
    }
    yield* show(host, 'elements');
    observer.disconnect();
  }

  function* data(part) {
    for (const work of [json, clone, sort, address, strings, dates, promises]) {
      work(part);
      yield work.name;
    }
  }

  // A part is a small page. The first one still brings code that never ran, the later ones make the
  // host optimize what runs often
  function* page(part) {
    const host = document.createElement('div');
    document.body.append(host);
    yield* styles(part);
    for (const piece of pieces(part)) {
      host.insertAdjacentHTML('beforeend', piece);
      yield 'markup';
      yield* show(host, 'markup');
    }
    yield* cards(host, part);
    measure(host);
    yield 'boxes';
    yield* scripts(part);
    yield* app(host);
    yield* data(part);
    for (const change of [mark, move, theme]) {
      change(host);
      yield change.name;
      yield* show(host, change.name);
    }
    host.remove();
    root.scrollHeight;
    yield 'removal';
  }

  function* steps() {
    // The first style also reads the engine's own style sheets
    for (let n = 0; n < 5; n++) {
      const text = rule(1, n);
      yield 'rule';
      new CSSStyleSheet().replaceSync(text);
      yield 'parsing of a rule';
    }
    for (const text of resets) {
      addStyle(text);
      yield 'style sheet';
    }
    yield* show(root, 'empty page');
    for (const html of singles) yield* one(html);
    for (let part = 0; part < 10; part++) yield* page(part);
  }
  const all = steps();
  return () => all.next().value;
})();
