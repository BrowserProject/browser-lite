// Native WebKit, the reference: Playwright's build, one browser per lane.
import { webkit } from 'playwright';
import { VIEWPORT, within } from './lane.mjs';

/** A lane of run.mjs in WebKit: one context, a new page for each test. */
export class NativeLane {
  constructor({ onMessage, onCrash }) {
    this.onMessage = onMessage;
    this.onCrash = onCrash;
  }

  async start() {
    this.browser = await webkit.launch();
    this.context = await this.browser.newContext({ ignoreHTTPSErrors: true, viewport: VIEWPORT });
    return `WebKit ${this.browser.version()} (Playwright)`;
  }

  async open(url) {
    const old = this.context.pages();
    const page = await this.context.newPage();
    this.page = page;
    for (const other of old) await within(other.close(), 5000, 'page does not close');
    page.on('console', (message) => page === this.page && this.onMessage(message.text()));
    page.on('crash', () => page === this.page && this.onCrash('the web process ended'));
    // Dialogs, also of popups, get the answers of the engine's host page
    const answer = (dialog) =>
      dialog.accept(dialog.type() === 'prompt' ? 'answer' : undefined).catch(() => {});
    page.on('dialog', answer);
    page.on('popup', (popup) => popup.on('dialog', answer));
    // A test may end before its load event, and one that navigates ends this load with an error
    page.goto(url, { waitUntil: 'commit' }).catch(() => {});
  }

  /** Runs a script in the test, without an answer. */
  run(script) {
    this.page.evaluate(script).catch(() => {});
  }

  async stop() {
    await within(this.browser.close(), 10000, 'browser does not close').catch(() => {});
  }
}
