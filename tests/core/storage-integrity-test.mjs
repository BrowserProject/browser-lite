// The databases of the pages stay whole, however the host page is left while a page stores all the
// time (#906): what the host kept and what the storage thread still wrote to the disk go together at
// the next start without a commit twice, in the wrong order or missing in between. In each round the
// page stores for a moment, the host leaves in one of five ways, and the next start reads what is
// there and checks the files with SQLite. The newest writes may be missing, never older ones.
//
//   node tests/core/storage-integrity-test.mjs [engine-dir]
//   LEAVES=100 (default 10), KINDS=reload,again (default all)
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {
  TIMEOUT,
  check,
  collect,
  finish,
  launchProfile,
  serve,
  startStack,
  tempDir,
  timeLimit,
  waitFor,
} from '../lib/index.mjs';

const LEAVES = Number(process.env.LEAVES || 10);
const KINDS = {
  reload: 'the host page navigates away',
  again: 'the next start is left again',
  full: 'the host has no room for the commits',
  silent: 'without an event for the core, like a tab closed in Safari on iOS',
  slow: 'a slow disk',
};
const kinds = process.env.KINDS?.split(',') ?? Object.keys(KINDS);
// Leaves per profile: Firefox's content process ends after many engine starts in one tab
const LEAVES_PER_PROFILE = 5;
const DISK_DELAY_MS = 60;
// Enough for the full writes after a start, also on a loaded machine
const SETTLE_MS = 15000;
timeLimit(TIMEOUT + LEAVES * 40000);

// IndexedDB with two indexes, localStorage with new keys, 40 cookies in turn. All of them are
// numbered, so a missing or old one shows
const PAGE = `<!doctype html><title>Integrity</title><script>
const request = (r) => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
const pad = () => Math.random().toString(36).repeat(1 + Math.random() * 30);
// [newest, how many, how many are missing or broken] of numbers that should follow each other
const numbers = (all, broken = 0) => {
  const newest = Math.max(0, ...all);
  const oldest = all.length ? Math.min(...all) : 1;
  return [newest, all.length, broken + Math.abs(newest - oldest + 1 - all.length)];
};
let item = 0;
let cookie = 0;
(async () => {
  const open = indexedDB.open('integrity', 1);
  open.onupgradeneeded = () => {
    const store = open.result.createObjectStore('v', { autoIncrement: true });
    store.createIndex('a', 'a');
    store.createIndex('b', 'b');
  };
  const db = await request(open);
  const store = db.transaction('v').objectStore('v');
  const [keys, values, a, b] = await Promise.all([
    store.getAllKeys(), store.getAll(), store.index('a').getAllKeys(), store.index('b').getAllKeys(),
  ].map(request));
  const inOrder = (list) => list.sort((x, y) => x - y).join();
  const whole = inOrder(a) === keys.join() && inOrder(b) === keys.join();
  const entries = numbers(keys, values.filter((v) => !v.c.endsWith(v.b)).length + (whole ? 0 : 1));
  const names = Object.keys(localStorage).filter((key) => key[0] === 'k');
  const items = numbers(names.map((key) => +key.slice(1)),
    names.filter((key) => !localStorage[key].endsWith(':' + key)).length);
  const cookies = numbers((document.cookie.match(/=\\d+/g) || []).map((value) => +value.slice(1)));
  item = items[0];
  cookie = cookies[0];
  console.log('RESULT read=' + JSON.stringify({ entries, items, cookies }));
  let entry = entries[0];
  window.store = () => {
    (async () => {
      for (;;) {
        const tx = db.transaction('v', 'readwrite');
        for (let i = 0; i < 5; i++) {
          const b = pad();
          tx.objectStore('v').put({ a: Math.random(), b, c: pad() + b });
        }
        await new Promise((resolve) => { tx.oncomplete = resolve; });
        entry += 5;
      }
    })();
    setInterval(() => {
      if (localStorage.length > 1500) localStorage.clear();
      for (let i = 0; i < 3; i++) localStorage['k' + ++item] = pad() + ':k' + item;
    }, 5);
    setInterval(() => {
      document.cookie = 'c' + (++cookie % 40) + '=' + cookie + pad().replace(/\\d/g, 'x').slice(0, 60) + '; max-age=100000';
    }, 15);
    setInterval(() => console.log('RESULT stored=' + [entry, item, cookie]), 100);
  };
})().catch((error) => console.log('RESULT read=' + JSON.stringify({ error: String(error).replace(/\\s+/g, '_') })));
</script>`;

const { url: siteURL } = await serve((req, res) =>
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE),
);
const stack = await startStack({ token: 'integrity-token-0123456789abcdef' });
const app = (kind) =>
  stack.app({
    url: siteURL,
    persistent: '1',
    ...(kind === 'slow' ? { env: `BL_OPFS_WRITE_DELAY_MS=${DISK_DELAY_MS}` } : {}),
  });
const directory = tempDir('integrity');

// The databases on the disk once their commit logs are empty: [name, base64][]. A log whose
// database was replaced right before the engine ended stays until the next commit
async function databases(page) {
  let files = null;
  const settled = Date.now() + SETTLE_MS;
  await waitFor(async () => {
    files = await page.evaluate(async (patient) => {
      const found = [];
      let waiting = false;
      const walk = async (folder, path) => {
        for await (const [name, handle] of folder.entries()) {
          if (handle.kind === 'directory') {
            await walk(handle, `${path}${name}/`);
            continue;
          }
          const file = await handle.getFile();
          if (name.endsWith('-bllog')) waiting ||= file.size > 0;
          else if (/\.(db|sqlite3|localstorage)$/.test(name)) found.push([path + name, file]);
        }
      };
      try {
        await walk(await navigator.storage.getDirectory(), '');
        if (waiting && patient) return null;
        const read = async ([name, file]) => {
          const bytes = new Uint8Array(await file.arrayBuffer());
          let text = '';
          for (let i = 0; i < bytes.length; i += 32768)
            text += String.fromCharCode(...bytes.subarray(i, i + 32768));
          return [name, btoa(text)];
        };
        return await Promise.all(found.map(read));
      } catch {
        // Replaced right now
        return null;
      }
    }, Date.now() < settled);
    return files;
  }, 30000);
  return files;
}

function integrity(name, base64) {
  const file = path.join(directory, 'check.db');
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
  fs.writeFileSync(file, Buffer.from(base64, 'base64'));
  let database;
  try {
    database = new DatabaseSync(file);
    const rows = database.prepare('PRAGMA integrity_check').all();
    return rows.map((row) => row.integrity_check).join(' | ');
  } catch (error) {
    // IndexedDB sorts with a collation of WebKit, its page compares the indexes with the store
    return /collation sequence: IDBKEY/.test(error.message) ? 'ok' : error.message;
  } finally {
    database?.close();
  }
}

const problems = [];
const problem = (text) => {
  problems.push(text);
  console.log(`   ${text}`);
};
const lost = Object.fromEntries(kinds.map((kind) => [kind, []]));
let checkedFiles = 0;

// Reads what is there. expected: at least these [entry, item, cookie], stored: what the page wrote
async function start(page, results, name, expected) {
  const text = await results.wait('read');
  const read = JSON.parse(text ?? '{"error":"no answer"}');
  if (read.error) {
    problem(`${name}: ${read.error}`);
    return expected;
  }
  const all = [read.entries, read.items, read.cookies];
  const wrong = ['IndexedDB', 'localStorage', 'cookies'].filter(
    (_, i) => all[i][2] || all[i][0] < expected[i],
  );
  if (wrong.length) problem(`${name}: ${wrong.join()} of ${text}, had ${expected.join()}`);
  const files = await databases(page);
  if (!files) problem(`${name}: the files cannot be read`);
  for (const [file, data] of files ?? []) {
    checkedFiles++;
    const result = integrity(file, data);
    if (result !== 'ok') problem(`${name}: ${file}: ${result.slice(0, 200)}`);
  }
  return all.map(([newest]) => newest);
}

let context = null;
let page = null;
let results = null;
let before = [0, 0, 0];

async function openTab(existing) {
  page = existing ?? (await context.newPage());
  results = collect(page);
  results.unwatchErrors();
}

for (let round = 0; round < LEAVES; round++) {
  const kind = kinds[round % kinds.length];
  const name = `leave ${round + 1} (${kind})`;
  if (round % LEAVES_PER_PROFILE === 0) {
    await context?.close();
    context = await launchProfile();
    await context.addInitScript(() => {
      localStorage.removeItem('filler');
      const kept = Object.keys(localStorage).find((key) => key.endsWith('-commits'));
      window.keptCommits = kept ? localStorage[kept].length : 0;
      for (const type of ['beforeunload', 'pagehide', 'visibilitychange'])
        addEventListener(type, (event) => window.silent && event.stopImmediatePropagation(), true);
    });
    context.setDefaultTimeout(TIMEOUT);
    await openTab(context.pages()[0]);
    await page.goto(app(kind));
    before = await start(page, results, `${name}, new profile`, [0, 0, 0]);
  }
  await page.evaluate(() => window.blTest.eval('store()'));
  await page.waitForTimeout(300 + Math.random() * 2200);
  const stored = results.get('stored');
  // The next start is the engine that the next round leaves
  const next = app(kinds[(round + 1) % kinds.length]);
  results.clear();
  // Firefox may crash a tab whose workers end while they load (#890): a new tab goes on
  const crashed = async (error) => {
    if (!/crashed/.test(error.message)) throw error;
    console.log(`   ${name}: the tab crashed`);
    await openTab();
    await page.goto(next);
  };
  await Promise.all([
    page.waitForEvent('framenavigated'),
    page.evaluate(
      ({ kind, url }) => {
        window.silent = kind === 'silent';
        if (kind === 'full') {
          let filler = 'x'.repeat(100000);
          try {
            for (;;) localStorage.filler = filler += 'x'.repeat(100000);
          } catch {}
        }
        location.href = url;
      },
      { kind, url: next },
    ),
  ]).catch(crashed);
  if (kind === 'again') {
    await page.waitForTimeout(Math.random() * 1500).catch(() => {});
    results.clear();
    await page.goto(next).catch(crashed);
  }
  const after = await start(page, results, name, before);
  const kept = await page.evaluate(() => window.keptCommits);
  if (stored) lost[kind].push(stored.split(',').map((n, i) => n - after[i]));
  console.log(`   ${name}: ${before.join()} to ${after.join()}, last seen ${stored}, kept ${kept}`);
  before = after;
}
await context.close();

for (const kind of kinds)
  if (lost[kind].length)
    console.log(
      `   ${kind}: ${KINDS[kind]}; missing at most ${[0, 1, 2].map((i) => Math.max(0, ...lost[kind].map((n) => n[i]))).join()}`,
    );
check(
  `${LEAVES} leaves while a page stores: IndexedDB, localStorage and cookies without a gap, ${checkedFiles} files whole`,
  !problems.length && checkedFiles > LEAVES,
  problems.slice(0, 5).join('; '),
);
finish();
