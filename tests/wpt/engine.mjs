// The engine through the test host page (tests/core/host) in Chromium: a host page per lane.
import { SWIFTSHADER, launch, startStack } from '../lib/index.mjs';
import { VIEWPORT, within } from './lane.mjs';
import { PORTS } from './server.mjs';

// Whose tests open windows without a click: a native browser under automation blocks no popup
const POPUP_ORIGINS = ['web-platform.test', 'not-web-platform.test'].flatMap((domain) =>
  ['', 'www.', 'www1.', 'www2.'].flatMap((prefix) => [
    ...PORTS.http.map((port) => `http://${prefix}${domain}:${port}`),
    ...[...PORTS.https, ...PORTS.h2].map((port) => `https://${prefix}${domain}:${port}`),
  ]),
);

let host = null;

/** The host browser and the servers of the host page, shared by all lanes. */
function startHost(engine) {
  host ??= (async () => {
    const [browser, stack] = await Promise.all([
      launch({ args: [...SWIFTSHADER, '--autoplay-policy=no-user-gesture-required'] }),
      startStack({ engine }),
    ]);
    return { browser, stack };
  })();
  return host;
}

/** A lane of run.mjs in the engine: one host page with its own engine, a new view for each test. */
export class EngineLane {
  constructor({ onMessage, onCrash, engine, authority }) {
    this.onMessage = onMessage;
    this.onCrash = onCrash;
    this.engine = engine;
    this.authority = authority;
  }

  async start() {
    const { browser, stack } = await startHost(this.engine);
    this.context = await browser.newContext({ viewport: VIEWPORT });
    const page = await this.context.newPage();
    this.page = page;
    page.on('crash', () => page === this.page && this.onCrash('the host page ended'));
    await page.addInitScript((extraCA) => {
      window.blTestOptions = { engine: { extraCA } };
    }, this.authority);
    await page.exposeFunction('wptMessage', (text) => page === this.page && this.onMessage(text));
    await page.exposeFunction('wptCrash', (text) => page === this.page && this.onCrash(text));
    // With WebRTC, which the host page has off otherwise
    await page.goto(stack.app({ services: 'default,webrtc' }));
    const ready = await within(
      page.evaluate(() => window.blHost.ready),
      120000,
      'the engine does not start',
    );
    if (!ready) throw new Error('the engine did not start');
    await page.evaluate((origins) => {
      const { browser } = window.blTest;
      for (const origin of origins) browser.setPermission(origin, 'popups', 'grant');
      browser.on('crash', ({ reason }) => window.wptCrash(reason));
      // A native browser shows a popup in a window of its own: it stays behind the test here,
      // both visible, and the input goes to the test
      const behind = document.createElement('div');
      behind.style.cssText = 'position: fixed; inset: 0; z-index: -1';
      document.body.append(behind);
      browser.on('new-view', ({ view }) => {
        view.attach(behind);
        window.wptView.setVisible(true);
        window.wptView.focus();
      });
    }, POPUP_ORIGINS);
    return `engine ${this.engine}`;
  }

  async open(url) {
    // Nothing of the next page lies under the mouse, like in a new window
    await this.page.mouse.move(-1, -1);
    const opened = this.page.evaluate((url) => {
      const { blTest, wptMessage } = window;
      const old = blTest.views();
      const view = blTest.open(url);
      window.wptView = view;
      view.on('console', ({ message }) => {
        if (message.startsWith('WPT-')) wptMessage(message);
      });
      for (const other of old) other.close({ force: true });
      window.blHost.events.length = 0;
    }, url);
    await within(opened, 10000, 'the host page does not answer');
  }

  /** Runs a script in the test, without an answer. */
  run(script) {
    this.page
      .evaluate((script) => {
        const { blTest } = window;
        blTest.browser.debug.eval(window.wptView, script);
      }, script)
      .catch(() => {});
  }

  async stop() {
    this.page = null;
    await within(this.context.close(), 10000, 'the host page does not close').catch(() => {});
  }
}
