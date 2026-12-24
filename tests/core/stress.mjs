// Random use of the browser until the engine ends: several visible views that navigate, go back
// and forward, reload, stop, pinch, zoom, resize, scroll, type, choose, find, print, open dialogs
// and fullscreen, open and close, on pages that keep changing (fixtures/stress-pages.mjs). Not part
// of a suite: a tool to look for crashes and hangs. The seed fixes what is done, not the timing.
//
//   node tests/core/stress.mjs [engine-dir]
//   STRESS_SEED      first seed (default 1), after a crash the next one goes on
//   STRESS_MINUTES   how long (default 10)
//   STRESS_ACTIONS   only these actions, STRESS_PAGES only these pages (comma separated)
//   STRESS_VIEWS     most views at a time (default 4)
//   STRESS_PAUSE     longest pause between two actions in ms (default 250)
// Each end of the engine prints its error and stack, the last actions and the engine's last lines.
import { STRESS_PAGES, stressSite } from '../fixtures/stress-pages.mjs';
import { BROWSER, SWIFTSHADER, launch, openHost, serve, startStack } from '../lib/index.mjs';

const list = (name) => (process.env[name] || '').split(',').filter(Boolean);
const MINUTES = Number(process.env.STRESS_MINUTES || 10);
const VIEWS = Number(process.env.STRESS_VIEWS || 4);
const PAUSE = Number(process.env.STRESS_PAUSE || 250);
const PAGES = list('STRESS_PAGES').length ? list('STRESS_PAGES') : STRESS_PAGES;
const HANG = 90000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function seeded(seed) {
  let state = seed;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n) => Math.floor(random() * n);
  return { random, int, pick: (items) => items[int(items.length)] };
}

const { url: siteURL } = await serve(stressSite);
const stack = await startStack();
const browser = await launch({ args: SWIFTSHADER });

// Where the threads of a page that hangs are: the stack of each that still runs code. The others
// wait (Atomics.wait) or sit in a call of the browser.
async function stacks(cdp) {
  const threads = new Map();
  const describe = ({ callFrames }) =>
    callFrames
      .slice(0, 40)
      .map(
        ({ functionName, location: { lineNumber, columnNumber } }) =>
          `    ${functionName || 'anonymous'} ${lineNumber}:${columnNumber}`,
      );
  const paused = (name, params) => threads.set(name, describe(params));
  cdp.on('Debugger.paused', (params) => paused('main thread', params));
  cdp.on('Target.attachedToTarget', ({ sessionId, targetInfo }) => {
    const name = `${targetInfo.type} ${targetInfo.title || targetInfo.url} ${targetInfo.targetId.slice(0, 6)}`;
    threads.set(name, ['    does not run code']);
    cdp.on('Target.receivedMessageFromTarget', ({ sessionId: from, message }) => {
      const { method, params } = JSON.parse(message);
      if (from === sessionId && method === 'Debugger.paused') paused(name, params);
    });
    for (const [id, method] of ['Debugger.enable', 'Debugger.pause'].entries())
      cdp
        .send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method }) })
        .catch(() => {});
  });
  threads.set('main thread', ['    does not run code']);
  cdp
    .send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: false,
    })
    .catch((error) => threads.set('workers', [`    ${error.message}`]));
  cdp.send('Debugger.enable').catch(() => {});
  cdp.send('Debugger.pause').catch(() => {});
  await sleep(4000);
  // Else the page never closes
  cdp.send('Debugger.disable').catch(() => {});
  return [...threads].map(([name, lines]) => `  ${name}\n${lines.join('\n')}`).join('\n');
}

// One host page with one engine, until `end` or the engine's end. Returns what it did.
async function run(seed, end) {
  const { random, int, pick } = seeded(seed);
  const context = await browser.newContext({
    viewport: { width: 900, height: 650 },
    hasTouch: BROWSER === 'chromium',
  });
  const tab = await context.newPage();
  const cdp = BROWSER === 'chromium' ? await context.newCDPSession(tab) : null;
  const done = [];
  const lines = [];
  let failure = null;
  tab.on('pageerror', (error) => {
    lines.push(`page error: ${error.stack || error.message}`);
    if (
      /^Aborted\(|unreachable|RuntimeError/.test(error.message) ||
      /engine.*\.wasm/.test(error.stack || '')
    )
      failure ??= `${error.message}\n${error.stack}`;
  });
  tab.on('console', (message) => {
    const text = message.text();
    lines.push(text);
    if (lines.length > 4000) lines.splice(0, 2000);
    if (/RuntimeError|Aborted\(|CRASH/.test(text) && !text.startsWith('[page')) failure ??= text;
  });
  tab.on('crash', () => {
    failure ??= 'the page of the host browser crashed';
  });

  const url = () => `${siteURL}${pick(PAGES)}?s=${1 + int(1e6)}`;
  const point = () => {
    const { width, height } = tab.viewportSize();
    return [int(width), int(height)];
  };
  // On a random view: source is a function of the view and args, it runs in the host page
  const onView = (source, ...args) =>
    tab.evaluate(
      ([source, at, args]) => {
        const views = window.blTest.views();
        const view = views[Math.floor(at * views.length)];
        if (view) return new Function(`return (${source})(...arguments)`)(view, ...args);
      },
      [source.toString(), random(), args],
    );
  const touch = async (count, moves) => {
    if (!cdp) return;
    const [x, y] = point();
    const from = 40 + int(100);
    const to = 40 + int(300);
    const [dx, dy] = [int(300) - 150, int(600) - 300];
    const points = (t) =>
      Array.from({ length: count }, (_, id) => ({
        x: x + dx * t + (count > 1 ? (id ? 1 : -1) * (from + (to - from) * t) * 0.5 : 0),
        y: y + dy * t,
        id,
      }));
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(0) });
    for (let i = 1; i <= moves; i++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: points(i / moves),
      });
      if (int(3) === 0) await sleep(int(60));
    }
    await cdp.send('Input.dispatchTouchEvent', {
      type: int(8) ? 'touchEnd' : 'touchCancel',
      touchPoints: [],
    });
  };

  const ACTIONS = {
    load: () => onView((view, url) => view.load(url), url()),
    html: () => onView((view, base) => view.loadHTML('<p>html<a href="text">x</a>', base), siteURL),
    link: () =>
      onView((view, at) => {
        window.browserEval(
          view,
          `(() => { const a = document.links[Math.floor(${at} * document.links.length)]; a?.click(); })()`,
        );
      }, random()),
    back: () => onView((view) => view.back()),
    forward: () => onView((view) => view.forward()),
    go: () => onView((view, offset) => view.go(offset), int(7) - 3),
    reload: () => onView((view, bypassCache) => view.reload({ bypassCache }), int(2) === 0),
    stop: () => onView((view) => view.stop()),
    pinch: async () => {
      const [x, y] = point();
      const steps = 1 + int(12);
      const delta = random() * 30 - 15;
      for (let i = 0; i < steps; i++) {
        await tab.evaluate(
          ([clientX, clientY, deltaY]) =>
            document.elementFromPoint(clientX, clientY)?.dispatchEvent(
              new WheelEvent('wheel', {
                deltaY,
                ctrlKey: true,
                clientX,
                clientY,
                bubbles: true,
                cancelable: true,
              }),
            ),
          [x, y, delta],
        );
        if (int(3) === 0) await sleep(int(50));
      }
    },
    fingers: () => touch(2, 2 + int(8)),
    pan: () => touch(1, 1 + int(8)),
    wheel: async () => {
      await tab.mouse.move(...point());
      for (let i = int(12); i >= 0; i--)
        await tab.mouse.wheel(int(5) ? 0 : 60, pick([120, -120, 700, -900]));
    },
    zoom: () => onView((view, zoom) => view.setZoom(zoom), pick([0.5, 0.8, 1, 1, 1.25, 2, 3])),
    resize: () => tab.setViewportSize({ width: 200 + int(1000), height: 150 + int(700) }),
    rotate: () => {
      const { width, height } = tab.viewportSize();
      return tab.setViewportSize({ width: height, height: width });
    },
    move: async () => tab.mouse.move(...point(), { steps: 1 + int(6) }),
    click: async () =>
      tab.mouse.click(...point(), { button: int(8) ? 'left' : 'right', clickCount: 1 + int(3) }),
    drag: async () => {
      await tab.mouse.move(...point());
      await tab.mouse.down();
      await tab.mouse.move(...point(), { steps: 1 + int(5) });
      if (int(2)) await sleep(int(300));
      await tab.mouse.move(...point(), { steps: 1 + int(5) });
      await tab.mouse.up();
    },
    key: () =>
      tab.keyboard.press(
        pick([
          'Tab',
          'Shift+Tab',
          'Enter',
          'Space',
          'ArrowDown',
          'ArrowUp',
          'PageDown',
          'End',
          'Home',
          'Escape',
          'Backspace',
          'Delete',
          'Control+a',
          'Control+z',
          'Alt+ArrowDown',
        ]),
      ),
    // A key of the user on a control: opens lists, dialogs, windows and fullscreen
    press: async () => {
      await tab.evaluate((at) => {
        const view = window.blTest.view();
        if (!view) return;
        view.focus();
        window.browserEval(
          view,
          `(() => { const all = document.querySelectorAll('button, select, summary, a[target], input, video, [tabindex]'); all[Math.floor(${at} * all.length)]?.focus(); })()`,
        );
      }, random());
      await sleep(30 + int(100));
      await tab.keyboard.press(pick(['Enter', 'Space', 'Space', 'Alt+ArrowDown']));
    },
    type: () => tab.keyboard.type(pick(['hello', 'mispeled wrod ', '12', '\u{1f600}a'])),
    command: () =>
      onView(
        (view, name) => view.command(name),
        pick(['SelectAll', 'Copy', 'Cut', 'Paste', 'Undo', 'Redo']),
      ),
    paste: () => onView((view) => view.paste({ text: 'pasted', html: '<b>pasted</b><img src=x>' })),
    select: () =>
      tab.evaluate(
        ([index, answer]) => {
          window.blHost.answerSelect(index);
          window.blHost.selectAnswer = answer;
        },
        [int(6), int(3) ? 'wait' : int(4)],
      ),
    openSelect: () =>
      onView((view, i) => {
        window.browserEval(
          view,
          `(() => { const s = document.querySelectorAll('select')[${i}]; s?.focus(); s?.showPicker(); })()`,
        );
      }, int(3)),
    find: () =>
      onView(
        (view, text, backwards, again) => view.find(text, { backwards, again }),
        pick(['word', 'o', 'frame', 'zzz', '']),
        int(2) === 0,
        int(2) === 0,
      ),
    stopFind: () => onView((view) => view.stopFind()),
    focus: () => onView((view) => view.focus()),
    focusFirst: () => onView((view, forward) => view.focusFirstElement(forward), int(2) === 0),
    blur: () => tab.evaluate(() => document.activeElement?.blur()),
    dialogs: () =>
      tab.evaluate(
        (mode) => {
          const host = window.blHost;
          host.dialogMode = mode;
          host.dialogDelay = 700;
          for (const { message } of [...host.heldDialogs]) host.answerDialog(message, true);
        },
        pick(['answer', 'async', 'hold']),
      ),
    fullscreen: () =>
      onView((view) =>
        window.browserEval(
          view,
          "document.querySelector('video, div, p, svg')?.requestFullscreen().catch(() => {})",
        ),
      ),
    exitFullscreen: () => onView((view) => view.exitFullscreen()),
    print: () => onView((view) => view.print()),
    source: () => onView((view) => view.viewSource()),
    save: () => onView((view) => view.savePage()),
    open: () =>
      tab.evaluate(
        ([url, most]) => {
          if (window.blTest.views().length < most) window.blTest.open(url);
        },
        [url(), VIEWS],
      ),
    close: () =>
      onView((view, force) => {
        void view.close({ force });
      }, int(3) > 0),
    show: () => onView((view) => view.setVisible(true)),
    hide: () => onView((view) => view.setVisible(false)),
    activate: () =>
      tab.evaluate(
        (at) => window.blHost.select(Math.floor(at * window.blTest.views().length)),
        random(),
      ),
    detach: () =>
      onView((view, ms) => {
        view.detach();
        setTimeout(() => view.closed || view.attach(document.getElementById('view')), ms);
      }, int(400)),
    mute: () => onView((view, muted) => view.setMuted(muted), int(2) === 0),
    memory: () => tab.evaluate(() => window.blTest.memoryPressure()),
    script: () =>
      onView(
        (view, source) => window.browserEval(view, source),
        pick([
          'history.back()',
          'history.forward()',
          'location.reload()',
          "location.hash = 'x'",
          'history.pushState(1, 0, "#q")',
          'document.body.replaceChildren()',
          "document.open(); document.write('<p>new'); document.close()",
          'document.documentElement.remove()',
          'const until = Date.now() + 700; while (Date.now() < until);',
          'scrollTo({ top: 1e6, behavior: "smooth" })',
          'close()',
          'print()',
          'stop()',
          "location.replace('table?s=3')",
          "location.href = 'scroll?s=5'; setTimeout(() => history.back(), 30)",
          "alert('script')",
          "document.querySelector('iframe')?.requestFullscreen()",
          'document.exitFullscreen()',
          "document.designMode = 'on'",
          'document.querySelector("dialog")?.showModal()',
        ]),
      ),
  };
  // Page changes and gestures are what crashed so far: they come more often
  const OFTEN = [
    'load',
    'link',
    'back',
    'back',
    'forward',
    'reload',
    'pinch',
    'fingers',
    'pan',
    'wheel',
    'wheel',
    'click',
    'press',
    'press',
    'select',
    'resize',
    'open',
    'close',
    'show',
  ];
  const chosen = list('STRESS_ACTIONS');
  const names = chosen.length ? chosen : [...Object.keys(ACTIONS), ...OFTEN];

  // The engine answers: a script of a page that is there reaches the host
  const beats = async () => {
    const start = Date.now();
    while (!failure && Date.now() - start < HANG) {
      const answered = await Promise.race([
        tab.evaluate(async () => {
          const host = window.blHost;
          for (const { message } of [...host.heldDialogs]) host.answerDialog(message, true);
          if (!window.blTest.views().length) window.blTest.open();
          window.beat = false;
          const view = window.blTest.views()[0];
          view.load('about:blank#beat');
          for (let i = 0; i < 50 && !window.beat; i++) {
            window.browserEval(view, "console.log('BEAT')");
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          return window.beat;
        }),
        sleep(15000),
      ]).catch(() => false);
      if (answered) return;
    }
    if (failure) return;
    const hostAnswers = await Promise.race([
      tab.evaluate(() =>
        JSON.stringify([
          window.blHost.dialogMode,
          window.blHost.heldDialogs.length,
          window.blTest.views().map(({ id, url, loading }) => [id, url, loading]),
        ]),
      ),
      sleep(5000).then(() => 'no'),
    ]).catch((error) => error.message);
    failure = `the engine does not answer for ${HANG / 1000} s; the host page answers: ${hostAnswers}\n${cdp ? await stacks(cdp) : ''}`;
  };

  const start = Date.now();
  await openHost(tab, stack.app({ url: url(), log: '1' }));
  await tab.evaluate((origin) => {
    window.blHost.selectAnswer = 'wait';
    window.blHost.permissionAnswer = 'grant';
    void window.blTest.browser.setPermission(origin, 'popups', 'grant');
    window.browserEval = (view, source) => window.blTest.browser.debug.eval(view, source);
    const watch = (view) =>
      view.on('console', ({ message }) => {
        if (message === 'BEAT') window.beat = true;
      });
    const open = window.blTest.open;
    window.blTest.open = (url) => {
      const view = open(url);
      watch(view);
      return view;
    };
    window.blTest.views().forEach(watch);
    window.blTest.browser.on('new-view', ({ view }) => watch(view));
  }, new URL(siteURL).origin);
  let count = 0;
  while (!failure && Date.now() < end) {
    // Popups on top of the opened views
    if ((await tab.evaluate(() => window.blTest.views().length).catch(() => 0)) > VIEWS + 2)
      await ACTIONS.close();
    const name = pick(names);
    done.push(`${((Date.now() - start) / 1000).toFixed(1)} ${name}`);
    const error = await Promise.race([
      Promise.resolve()
        .then(() => ACTIONS[name]())
        .catch((error) => error),
      sleep(30000).then(() => new Error('the host page does not answer for 30 s')),
    ]);
    if (error instanceof Error && !/closed|undefined|null/.test(error.message))
      done.push(`  ${error.message.split('\n')[0]}`);
    const views = await tab
      .evaluate(() => {
        if (!window.blTest.views().length) window.blTest.open();
        return window.blHost.events.find((event) => event.startsWith('crash:'));
      })
      .catch(() => null);
    if (views) failure ??= views;
    if (++count % 60 === 0) await beats();
    await sleep(int(PAUSE));
  }
  // The rest of the error arrives
  if (failure) await sleep(1000);
  // What happened in the views, to see that the run does what it should
  const seen = await tab
    .evaluate(() => {
      const { events, selectRequests, dialogs, contextMenus, downloads } = window.blHost;
      const count = (text) =>
        events.filter((event) => event.replace('popup-', '').startsWith(text)).length;
      return `${count('commit')} commits, ${count('load')} loads, ${count('new-view')} popups, ${count('scroll')} scrolls, ${selectRequests.length} select lists, ${dialogs.length} dialogs, ${count('fullscreen:true')} fullscreens, ${count('print')} prints, ${count('find')} searches, ${contextMenus.length} menus, ${downloads.length} downloads`;
    })
    .catch(() => 'nothing known');
  await Promise.race([context.close().catch(() => {}), sleep(20000)]);
  return { failure, done, lines, count, seen, seconds: Math.round((Date.now() - start) / 1000) };
}

const end = Date.now() + MINUTES * 60000;
let crashes = 0;
let actions = 0;
let seed = Number(process.env.STRESS_SEED || 1);
while (Date.now() < end) {
  // A new engine now and then: what a short life ends with shows too
  const result = await run(seed, Math.min(end, Date.now() + 240000)).catch((error) => error);
  if (result instanceof Error) {
    console.log(`seed ${seed}: the host page did not start, ${result.message.split('\n')[0]}`);
    await sleep(5000);
    continue;
  }
  actions += result.count;
  console.log(
    `seed ${seed}: ${result.count} actions in ${result.seconds} s${result.failure ? ', the engine ended' : ''} (${result.seen})`,
  );
  if (result.failure) {
    crashes++;
    console.log(result.failure);
    console.log(`last actions:\n${result.done.slice(-40).join('\n')}`);
    console.log(
      `last lines:\n${result.lines
        .slice(-60)
        .map((line) => line.slice(0, 1500))
        .join('\n')}`,
    );
    console.log('----');
  }
  seed++;
}
console.log(`${actions} actions in ${MINUTES} min, ${crashes} end(s) of the engine`);
await browser.close();
process.exit(crashes ? 1 : 0);
