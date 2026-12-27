// What a page stored last is there after the host page was left right then (#906), and leaving does
// not run into the limit of its wait. Each round a page writes localStorage, a cookie and IndexedDB
// and the host page reloads at once, or a moment later; the next one reads all three. Before,
// changes of localStorage of the last 100 ms were lost, and in Safari, where the engine cannot open
// a file while the page main thread waits, leaving took 0.5 to 1.3 s. With a slow disk
// (BL_OPFS_WRITE_DELAY_MS) the commits do not reach it in any browser: the host's localStorage
// keeps them until the next start. Safari on iOS closes a tab without any event: then the commits
// have to be in the logs on the disk already.
//
//   node tests/core/storage-leave-test.mjs [engine-dir]
import {
  TIMEOUT,
  check,
  collect,
  finish,
  launchProfile,
  serve,
  startStack,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 300000);

// Milliseconds between the last write and the reload, one round each
const DELAYS = [0, 0, 50, 50, 150, 150];
// Below the core's limit of 500 ms: the wait ended because all was done
const LEAVE_LIMIT_MS = 400;
const DISK_DELAY_MS = 400;
// More than a commit takes to its log on a loaded machine, behind a full write of its database
const LOGGED_MS = 1500;

const PAGE = `<!doctype html><title>Leave</title><script>
const request = (r) => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
(async () => {
  const open = indexedDB.open('leave', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('v');
  const db = await request(open);
  const cookie = /\\bn=(\\d+)/.exec(document.cookie)?.[1];
  const stored = await request(db.transaction('v').objectStore('v').get('n'));
  console.log('RESULT read=' + [localStorage.n, cookie, stored].join());
  // Written by the host's test: the value, then how many more follow every 40 ms
  const write = (n) => new Promise((resolve) => {
    const tx = db.transaction('v', 'readwrite');
    tx.objectStore('v').put(n, 'n');
    tx.oncomplete = () => {
      document.cookie = 'n=' + n + '; max-age=100000';
      localStorage.n = n;
      resolve();
    };
  });
  window.store = async (n, count) => {
    for (let i = count - 1; i >= 0; i--) {
      await write(n - i);
      if (i) await new Promise((resolve) => setTimeout(resolve, 40));
    }
    console.log('STORED');
  };
  // Does not wait for its transaction. Not the first of the engine for this origin, which counts the
  // origin's files
  window.storeLate = async (n) => {
    await write(n - 1);
    write(n);
    console.log('STORED');
  };
})().catch((e) => console.log('RESULT read=error:' + e.name));
</script>`;

const { url: siteURL } = await serve((req, res) =>
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE),
);
const stack = await startStack({ token: 'leave-token-0123456789abcdef' });
const context = await launchProfile();
// How long the pagehide of the core takes (its listener comes between these two), and what the host
// kept of the engine before
await context.addInitScript(() => {
  window.keptCommits = Object.keys(localStorage).filter((key) => key.endsWith('-commits'));
  let start = 0;
  addEventListener('pagehide', () => {
    start = performance.now();
  });
  // Without telling the core that the page goes away
  for (const type of ['beforeunload', 'pagehide', 'visibilitychange'])
    addEventListener(type, (event) => window.silent && event.stopImmediatePropagation(), true);
  window.lastPagehide = () =>
    addEventListener('pagehide', () => {
      localStorage.leaveTime = Math.round(performance.now() - start);
    });
});
const page = context.pages()[0] || (await context.newPage());
const results = collect(page);
// The reloads cancel what the engine loads in idle time, WebKit reports that as errors
results.unwatchErrors();

/** Stores n in the page (count values in a row), leaves after the delay, resolves what is there. */
async function leaveAfter(
  n,
  { delay = 0, count = 1, late = false, silent = false, crash = false } = {},
) {
  results.clear();
  await page.evaluate(
    ({ n, delay, count, late, silent, crash }) => {
      window.lastPagehide();
      window.silent = silent;
      const view = window.blTest.view();
      view.on('console', ({ message }) => {
        if (message !== 'STORED') return;
        if (crash) window.blTest.crash('abort');
        const leave = () => {
          if (!crash || window.blHost.events.some((event) => event.startsWith('crash:')))
            location.reload();
          else setTimeout(leave, 10);
        };
        setTimeout(leave, delay);
      });
      window.blTest.eval(late ? `storeLate(${n})` : `store(${n}, ${count})`);
    },
    { n, delay, count, late, silent, crash },
  );
  const read = await results.wait('read');
  return {
    read,
    time: await page.evaluate(() => Number(localStorage.leaveTime)),
    kept: await page.evaluate(() => window.keptCommits.length),
  };
}

/** Stores n in the page, then leaves for a host page that starts no browser. */
async function leaveManual(n) {
  await page.evaluate((n) => {
    window.blTest.view().on('console', ({ message }) => {
      if (message === 'STORED') location.search += '&manual=1';
    });
    window.blTest.eval(`store(${n}, 8)`);
  }, n);
  await page.waitForURL(/manual=1/);
}

await page.goto(stack.app({ url: siteURL, persistent: '1' }));
check('nothing stored at first', (await results.wait('read')) === ',,', results.get('read'));

let n = 0;
const times = [];
for (const [round, delay] of DELAYS.entries()) {
  // Every other time the last of several values, whose commits are on their way
  n += 10;
  const { read, time } = await leaveAfter(n, { delay, count: round % 2 ? 8 : 1 });
  times.push(time);
  check(
    `left ${delay} ms after ${round % 2 ? 'the last of several writes' : 'a write'}: localStorage, cookie and IndexedDB are there`,
    read === `${n},${n},${n}`,
    `${read} instead of ${n}`,
  );
}
check(
  `leaving does not run into the limit of its wait (${times.join(', ')} ms)`,
  [...times].sort((a, b) => a - b)[times.length >> 1] < LEAVE_LIMIT_MS,
);

// The page is left while a transaction of IndexedDB is under way, which gets 100 ms to finish
let finished = 0;
for (let round = 0; round < 3; round++) {
  n += 10;
  const { read } = await leaveAfter(n, { late: true });
  if (read?.endsWith(`,${n}`)) finished++;
}
check('left with a transaction under way: it finishes', finished >= 2, `${finished} of 3`);

n += 10;
const silent = await leaveAfter(n, { delay: LOGGED_MS, count: 8, silent: true });
check(
  `left without an event ${LOGGED_MS} ms after the last write: all three are there`,
  silent.read === `${n},${n},${n}` && !silent.kept,
  `${silent.read} instead of ${n}, kept ${silent.kept}`,
);

results.clear();
const slowApp = stack.app({
  url: siteURL,
  persistent: '1',
  env: `BL_OPFS_WRITE_DELAY_MS=${DISK_DELAY_MS}`,
});
await page.goto(slowApp);
await results.wait('read');
for (let round = 0; round < 3; round++) {
  n += 10;
  const { read, kept } = await leaveAfter(n, { count: 8 });
  check(
    `slow disk, round ${round + 1}: the commits that did not reach it are there`,
    read === `${n},${n},${n}`,
    `${read} instead of ${n}`,
  );
  check(`slow disk, round ${round + 1}: the host kept them until this start`, kept === 1);
}
n += 10;
const crashed = await leaveAfter(n, { count: 8, crash: true });
// The ended engine thread still has the changes of localStorage since the last sync, which waits for
// the disk
check(
  'slow disk, left after a crash: the commits that did not reach it are there',
  crashed.read?.endsWith(`,${n},${n}`) && Number.parseInt(crashed.read, 10) > n - 10,
  `${crashed.read} instead of ${n}, kept ${crashed.kept}`,
);
// Once they are in the logs, on the slow disk. A crashed engine can hold its files for longer than the
// new one waits for them (restoreLimit in engine/src/MemoryVFS.cpp): then the start after it takes them
const taken = () =>
  waitFor(
    () => page.evaluate(() => !Object.keys(localStorage).some((key) => key.endsWith('-commits'))),
    10000,
  );
let takenOver = await taken();
if (!takenOver && results.logs.some((line) => line.includes('cannot write the last commits'))) {
  results.clear();
  await page.goto(slowApp);
  const read = await results.wait('read');
  takenOver = read === crashed.read && (await taken());
}
check('the engine took them over', takenOver);

// The next start cannot write the kept commits to their logs, here because another tab has the files
// open. It has them all the same, and so does the one after it
n += 10;
await leaveManual(n);
const other = await context.newPage();
await other.goto(`${stack.app({})}&manual=1`);
const held = await other.evaluate(async () => {
  const key = Object.keys(localStorage).find((key) => key.endsWith('-commits'));
  if (!key) return 'nothing kept';
  // LeftCommits::appendTo in engine/src/CommitLog.cpp: size and path, size and log of each database
  const bytes = Uint8Array.from(atob(localStorage[key]), (char) => char.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  const paths = [];
  for (let at = 0; at < bytes.length; ) {
    const end = at + 4 + view.getUint32(at, true);
    paths.push(new TextDecoder().decode(bytes.subarray(at + 4, end)));
    at = end + 4 + view.getUint32(end, true);
  }
  const source = `onmessage = async ({ data }) => {
    const folders = data.replace('/data/', 'browserlite/').split('/');
    const name = '.' + folders.pop() + '-bllog';
    // Safari closes the files of an ended engine a moment later
    for (let tries = 0; ; tries++) {
      try {
        let folder = await navigator.storage.getDirectory();
        for (const child of folders) folder = await folder.getDirectoryHandle(child);
        const file = await folder.getFileHandle(name, { create: true });
        (self.handles ??= []).push(await file.createSyncAccessHandle());
        return postMessage('');
      } catch (error) {
        if (tries === 150) return postMessage(String(error));
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  };`;
  window.holder = new Worker(URL.createObjectURL(new Blob([source])));
  for (const path of new Set(paths)) {
    const error = await new Promise((resolve) => {
      window.holder.onmessage = (event) => resolve(event.data);
      window.holder.postMessage(path);
    });
    if (error) return error;
  }
  return `${paths.length} logs held`;
});
const next = stack.app({ url: siteURL, persistent: '1' });
results.clear();
await page.goto(next);
const blocked = await results.wait('read');
const notWritten = results.logs.some((line) => line.includes('cannot write the last commits'));
await page.waitForTimeout(2500);
const stillKept = await page.evaluate(() =>
  Object.keys(localStorage).some((key) => key.endsWith('-commits')),
);
await other.close();
results.clear();
await page.goto(next);
const after = await results.wait('read');
check(
  'a log that cannot be written: the commits of the host are there, and at the start after it',
  held.endsWith('held') &&
    notWritten &&
    stillKept &&
    [blocked, after].every((read) => read === `${n},${n},${n}`),
  `${held}, log line ${notWritten}, kept ${stillKept}, ${blocked} then ${after} instead of ${n}`,
);

// Commits kept at the last leave, no browser started since
n += 10;
results.clear();
await page.goto(slowApp);
await results.wait('read');
await leaveManual(n);
const cleared = await page.evaluate(async () => {
  const kept = window.keptCommits.length;
  const { clearStorage } = await import('@browser-lite/core');
  await clearStorage();
  return `${kept},${Object.keys(localStorage).filter((key) => key.endsWith('-commits')).length}`;
});
check('clearStorage() deletes kept commits', cleared === '1,0', cleared);
results.clear();
await page.goto(stack.app({ url: siteURL, persistent: '1' }));
check('nothing is there after it', (await results.wait('read')) === ',,', results.get('read'));

await context.close();
finish();
