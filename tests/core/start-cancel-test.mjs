// Fail the data request at each side of acquiring the storage lock. A late lock must never
// run a cancelled profile open, and an open in progress remains the only writer until it ends.
import { check, finish, launch, startStack, timeLimit } from '../lib/index.mjs';

timeLimit();
const stack = await startStack();
const browser = await launch();
const page = await browser.newPage();
await page.goto(stack.app({ manual: '1' }));
for (const pending of [true, false]) {
  const result = await page.evaluate(async (pending) => {
    const namespace = pending ? 'waiting' : 'writing';
    const key = namespace + '-data';
    const host = window.blHost;
    const original = window.fetch;
    let opened = 0;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let fail;
    const data = new Promise((resolve) => {
      fail = () => resolve(new Response('', { status: 503 }));
    });
    let wasmSignal;
    window.fetch = (url, init) => {
      if (String(url).endsWith('engine.data')) return data;
      if (String(url).endsWith('engine.wasm')) {
        wasmSignal = init?.signal;
        return new Promise((_, reject) =>
          wasmSignal?.addEventListener('abort', () => reject(wasmSignal.reason)),
        );
      }
      return original(url, init);
    };
    const available = () => navigator.locks.request(key, { ifAvailable: true }, (lock) => !!lock);
    const start = () =>
      host
        .start({
          storage: {
            persistent: true,
            namespace,
            async beforeStart() {
              opened++;
              fail();
              await gate;
            },
          },
        })
        .catch((error) => error.code);
    try {
      const code = pending
        ? await navigator.locks.request(key, () => {
            const result = start();
            fail();
            return result;
          })
        : await start();
      const protectedOpen = pending || !(await available());
      release();
      const free = await navigator.locks
        .request(key, { signal: AbortSignal.timeout(1500) }, () => true)
        .catch(() => false);
      return { code, opened, protectedOpen, free, aborted: !!wasmSignal?.aborted };
    } finally {
      release();
      window.fetch = original;
    }
  }, pending);
  const label = pending ? 'waiting for lock' : 'opening profile';
  check(label + ': startup rejects', result.code === 'engine-load-failed', result.code);
  check(label + ': cancels outstanding engine fetch', result.aborted);
  check(
    label + ': only a live start opens storage',
    result.opened === Number(!pending),
    result.opened,
  );
  check(label + ': no overlapping writers', result.protectedOpen);
  check(label + ': storage lock released', result.free);
}
// A corrupt main module must fail the start even when engine.data never answers.
const broken = await page.evaluate(async () => {
  const original = window.fetch;
  let dataSignal;
  window.fetch = (url, init) => {
    if (String(url).endsWith('engine.wasm')) return Promise.resolve(new Response('invalid'));
    if (String(url).endsWith('engine.data')) {
      dataSignal = init?.signal;
      return new Promise((_, reject) =>
        dataSignal?.addEventListener('abort', () => reject(dataSignal.reason)),
      );
    }
    return original(url, init);
  };
  try {
    const code = await Promise.race([
      window.blHost.start().catch((error) => error.code),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 5000)),
    ]);
    return { code, aborted: !!dataSignal?.aborted };
  } finally {
    window.fetch = original;
  }
});
check('a bad module fails before data arrives', broken.code === 'engine-load-failed', broken.code);
check('a bad module aborts the data request', broken.aborted);
check(
  'a new start succeeds on the same page',
  await page.evaluate(() =>
    window.blHost.start({
      storage: { persistent: true, namespace: 'waiting' },
    }),
  ),
);
check(
  'the new start can use persistent storage',
  await page.evaluate(
    () =>
      window.blTest.browser.storage.persistent &&
      window.blTest.browser.storage.directory?.name === 'waiting',
  ),
);
await browser.close();
finish();
