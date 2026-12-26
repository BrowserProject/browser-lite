// What a page stored is on the disk a moment later, whatever else is written (#908). The host page is
// left without an event for the core here, like Safari on iOS closes a tab: only what is in the
// commit logs counts then. With a slow disk (BL_OPFS_WRITE_DELAY_MS) a page
// - stores small values while its big database is written as a whole, which takes seconds. The logs
//   once waited for that write: the last seconds of all databases were lost,
// - clears localStorage and stores new values in one task. That once was two commits: with only the
//   first one on the disk localStorage was empty at the next start. The two are too close for a leave
//   in between, so the test counts the commits in the log.
//
//   node tests/core/storage-silent-test.mjs [engine-dir]
import {
  TIMEOUT,
  check,
  collect,
  finish,
  launchProfile,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit(TIMEOUT + 300000);

const DATABASE_MB = 30;
const LEAVES = 4;
const DISK_DELAY_MS = 60;
const STORE_MS = 50;
// The three logs, one write each, and the pieces of the big database between them take less. Not in
// one of the leaves: on a loaded machine a file may take longer to open
const LOST_LIMIT_MS = 1000;
const SLOW_LEAVES = 1;
// The start writes the database too when it finds commits in its log, about 2 s, and the next full
// write comes four times as long after it. The logs open with the first new commit, and Firefox opens
// no file while it closes a big one
const START_WRITE_MS = 12000;
const CLEAR_ROUNDS = 3;
// Until the full write a second after a change empties the log again, also on a loaded machine
const CLEAR_WAIT_MS = 15000;

const PAGE = `<!doctype html><title>Silent</title><script>
const request = (r) => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
(async () => {
  const open = indexedDB.open('silent', 1);
  open.onupgradeneeded = () => open.result.createObjectStore('v');
  const db = await request(open);
  const put = (value, key) => {
    const tx = db.transaction('v', 'readwrite');
    tx.objectStore('v').put(value, key);
    return new Promise((resolve) => { tx.oncomplete = resolve; });
  };
  const stored = await request(db.transaction('v').objectStore('v').get('n'));
  const cookie = /\\bn=(\\d+)/.exec(document.cookie)?.[1];
  const items = Object.keys(localStorage).filter((key) => key !== 'n').join();
  console.log('RESULT read=' + [localStorage.n, cookie, stored].map((n) => n || 0).join());
  console.log('RESULT items=' + items);
  window.fill = async (count) => {
    for (let i = 0; i < count; i++) await put(new Uint8Array(1 << 20).fill(i + 1), i);
    console.log('RESULT filled=1');
  };
  window.store = (n) => setInterval(() => {
    n++;
    localStorage.n = n;
    document.cookie = 'n=' + n + '; max-age=100000';
    const entry = n;
    put(entry, 'n').then(() => console.log('RESULT complete=' + entry));
    console.log('RESULT stored=' + n);
  }, ${STORE_MS});
  window.replaceItems = (name) => {
    localStorage.clear();
    for (let i = 0; i < 5; i++) localStorage[name + i] = i;
  };
})().catch((error) => console.log('RESULT read=error:' + error.name));
</script>`;

const { url: siteURL } = await serve((req, res) =>
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE),
);
const stack = await startStack({ token: 'silent-token-0123456789abcdef' });
const app = (delay) =>
  stack.app({ url: siteURL, persistent: '1', env: `BL_OPFS_WRITE_DELAY_MS=${delay}` });
const context = await launchProfile();
await context.addInitScript(() => {
  for (const type of ['beforeunload', 'pagehide', 'visibilitychange'])
    addEventListener(type, (event) => window.silent && event.stopImmediatePropagation(), true);
});
let page = null;
let results = null;
let crashed = false;
function openTab(tab) {
  page = tab;
  crashed = false;
  page.on('crash', () => {
    crashed = true;
  });
  results = collect(page);
  results.unwatchErrors();
}
openTab(context.pages()[0] || (await context.newPage()));

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Once the tab crashed leave() goes on in a new one
const run = (code) =>
  page
    .evaluate((code) => window.blTest.eval(code), code)
    .catch((error) => {
      if (!crashed) throw error;
    });
const leave = async (url) => {
  results.clear();
  await Promise.all([
    page.waitForEvent('framenavigated'),
    page.evaluate((url) => {
      window.silent = true;
      location.href = url;
    }, url),
  ]).catch(() => {});
  const read = await results.wait('read', TIMEOUT, () => crashed);
  if (read || !crashed) return read;
  // Firefox may crash a tab whose engine did not end (#890): a new tab reads what is there
  console.log('   the tab crashed');
  openTab(await context.newPage());
  await page.goto(url);
  return results.wait('read');
};

await page.goto(app(DISK_DELAY_MS));
await results.wait('read');
await run(`fill(${DATABASE_MB})`);
await results.wait('filled');
let n = 0;
const lost = [];
for (let i = 0; i < LEAVES; i++) {
  await pause(START_WRITE_MS);
  await run(`store(${n})`);
  // The full write comes a second after the first change and takes 2 s
  await pause(2000 + Math.random() * 1000);
  const stored = Number(results.get('stored'));
  const complete = Number(results.get('complete') ?? 0);
  const read = await leave(app(DISK_DELAY_MS));
  const [item, cookie, entry] = read.split(',').map(Number);
  // Of IndexedDB what the page saw as complete. At most what it stored since its start: the numbers
  // have a gap before that
  const missing = (last, value) => Math.max(0, Math.min(last - value, last - n)) * STORE_MS;
  lost.push([missing(stored, item), missing(stored, cookie), missing(complete, entry)]);
  n = stored + 100;
}
check(
  `left while a database of ${DATABASE_MB} MB is written to a slow disk: at most the last second is missing`,
  lost.filter((times) => Math.max(...times) >= LOST_LIMIT_MS).length <= SLOW_LEAVES,
  `ms of localStorage, cookies and IndexedDB: ${lost.join(' | ')}`,
);

/** The commits in the log of localStorage (engine/src/CommitLog.h): those after its base. */
const loggedCommits = () =>
  page.evaluate(async () => {
    const logs = [];
    const walk = async (folder) => {
      for await (const [name, handle] of folder.entries()) {
        if (handle.kind === 'directory') await walk(handle);
        else if (name.endsWith('.localstorage-bllog')) logs.push(handle);
      }
    };
    try {
      await walk(await navigator.storage.getDirectory());
      const data = new DataView(await (await logs[0].getFile()).arrayBuffer());
      let base = null;
      let last = 0n;
      for (let at = 0; at + 28 <= data.byteLength; ) {
        const isBase = data.getUint8(at + 2) === 'B'.charCodeAt(0);
        const [pageSize, pages, , positions] = [4, 8, 12, 16].map((i) =>
          data.getUint32(at + i, true),
        );
        const size = isBase ? 36 : 28 + positions * 16 + pages * (4 + pageSize);
        if (at + size > data.byteLength) break;
        const number = data.getBigUint64(at + (isBase ? 12 : 4 + positions * 16), true);
        if (isBase) base ??= number;
        if (number > last) last = number;
        at += size;
      }
      return base === null ? 0 : Number(last - base);
    } catch {
      // Replaced right now
      return null;
    }
  });
/** Waits until the log is empty, resolves the most commits it had. */
const mostLoggedCommits = async (limit) => {
  let most = 0;
  for (const end = Date.now() + limit; Date.now() < end; await pause(50)) {
    const commits = await loggedCommits();
    if (commits === 0 && most) break;
    most = Math.max(most, commits ?? 0);
  }
  return most;
};

await leave(app(0));
await run("replaceItems('old')");
await mostLoggedCommits(CLEAR_WAIT_MS);
const commits = [];
for (let i = 0; i < CLEAR_ROUNDS; i++) {
  await run(`replaceItems('round${i}-')`);
  commits.push(await mostLoggedCommits(CLEAR_WAIT_MS));
}
check(
  'localStorage.clear() and the new values are one commit',
  commits.every((count) => count === 1),
  `commits in the log: ${commits}`,
);
await leave(app(0));
const items = await results.wait('items');
const expected = Array.from({ length: 5 }, (_, i) => `round${CLEAR_ROUNDS - 1}-${i}`);
check(
  'the next start finds the new values and no old one',
  items?.split(',').sort().join() === expected.join(),
  items,
);

await context.close();
finish();
