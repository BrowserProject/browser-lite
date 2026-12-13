// HTTP cache (engine/js/http-cache.js) without the engine: loaded in node, the Cache API is a
// fake with the same order as in the browser (storing appends at the end, replacing too) that
// refuses 206 like the browser. Key format with the partition, cache names by format version
// (other formats deleted), cleanup, ranges of a resource (206): answered only when complete,
// stitched, versions replaced, found through an index per resource; after a 304 only the headers
// change, never of an entry deleted in the meantime. The index of the engine thread
// (engine/src/HttpCacheIndex.cpp, a fake here) holds every entry whenever it answers.
//   node tests/engine-js/http-cache-test.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let failed = 0;
const check = (name, ok, info = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} ${info}`);
  if (!ok) failed++;
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

class FakeCache {
  constructor() {
    this.entries = new Map();
    this.requests = new Map();
    this.onKeys = null;
    this.onMatch = null;
    this.fail = false;
  }
  async keys() {
    if (this.fail) throw new Error('broken');
    const keys = [...this.entries.keys()].map((url) => this.requests.get(url));
    if (this.onKeys) await this.onKeys();
    return keys;
  }
  async match(request) {
    const url = typeof request === 'string' ? request : request.url;
    // A new response each time, like the Cache API; onMatch runs while it is on its way
    const response = this.entries.get(url)?.clone();
    if (this.onMatch) await this.onMatch(url);
    return response;
  }
  async put(request, response) {
    const url = request.url;
    this.requests.set(url, request);
    if (response.status === 206)
      throw new TypeError('Partial response (status code 206) is unsupported');
    this.entries.delete(url);
    this.entries.set(url, response);
  }
  async delete(request) {
    return this.entries.delete(typeof request === 'string' ? request : request.url);
  }
}

function load(namespace = 'browserlite', names = []) {
  const cache = new FakeCache();
  const opened = [];
  const deleted = [];
  const replies = [];
  const heap = new Uint8Array(1 << 16);
  let top = 8;
  // Like the real one: keys only come in, false empties it. Only complete lists may answer
  const index = { ready: false, keys: new Set(), memory: true };
  const strings = new Map();
  const context = {
    HEAPU8: heap,
    stringToNewUTF8: (text) => {
      if (!index.memory) return 0;
      const pointer = 1000000 + strings.size;
      strings.set(pointer, text);
      return pointer;
    },
    Module: {
      _malloc: (size) => {
        const pointer = top;
        top += size;
        return pointer;
      },
      _free: () => {},
      _bl__http_cache_index_set_ready: (ready) => {
        index.ready = !!ready;
        if (!ready) index.keys.clear();
      },
      _bl__http_cache_index_add: (pointer) => {
        for (const key of strings.get(pointer).split('\n')) if (key) index.keys.add(key);
      },
      _bl__http_cache_result: (id, status, headers, headersLength, body, bodyLength) =>
        replies.push({
          id,
          status,
          headers: new TextDecoder().decode(heap.slice(headers, headers + headersLength)),
          body: new TextDecoder().decode(heap.slice(body, body + bodyLength)),
        }),
    },
    caches: {
      keys: async () => names,
      open: async (name) => {
        opened.push(name);
        return cache;
      },
      delete: async (name) => {
        deleted.push(name);
        return true;
      },
    },
    // From engine-pre.js: the BL_STORAGE_NAMESPACE of the engine
    blStorageNamespace: () => namespace,
    navigator: {},
    Headers,
    Request,
    Response,
    TextEncoder,
    URL,
    URLSearchParams,
    Promise,
    Number,
    String,
    Set,
    Map,
    Math,
  };
  vm.createContext(context);
  vm.runInContext(
    readFileSync(new URL('../../engine/js/http-cache.js', import.meta.url), 'utf8'),
    context,
  );
  const http = vm.runInContext('blHttpCache', context);
  return { http, cache, opened, deleted, replies, index, context, module: context.Module };
}

const seed = (http, cache, url, size) => cache.put(http.request(url, size), new Response(null));

async function fill(http, cache, count, size) {
  await http.open();
  for (let i = 0; i < count; i++) await seed(http, cache, `https://example.test/${i}`, size);
}

// One key list supplies the size of every entry. No background response read races a page load.
{
  const { http, cache } = load();
  for (let i = 0; i < 1000; i++) await seed(http, cache, `https://example.test/${i}`, 100);
  let reads = 0;
  cache.onMatch = () => reads++;
  await http.open();
  check('opening counts stored bytes', http.total === 100000, String(http.total));
  http.limit = 50000;
  await http.trim(false);
  check('eviction opens no responses', reads === 0 && http.total === 40000, String(reads));
}

// The cache is named after the storage namespace and the format version. Opening deletes the
// other formats of the namespace (no migration), clearing deletes all of them, both only touch
// the own namespace
{
  const names = [
    'shop_1-http',
    'shop_1-http-v2',
    'shop_1-http-v3',
    'shop_12-http',
    'other-http-v3',
    'shop_1-httpx',
  ];
  const { http, opened, deleted, module } = load('shop_1', names);
  await http.open();
  check('cache name <namespace>-http-v3', opened.join() === 'shop_1-http-v3', opened.join());
  check(
    'opening deletes the other formats of the namespace',
    deleted.join() === 'shop_1-http,shop_1-http-v2',
    deleted.join(),
  );
  deleted.length = 0;
  await module.blClearHttpCache();
  check(
    'clearing deletes all formats of the own namespace',
    deleted.join() === 'shop_1-http,shop_1-http-v2,shop_1-http-v3',
    deleted.join(),
  );
}

// Key: https://http.invalid/?p=<partition>&u=<url>, form encoded, already in the form the Cache
// API gives back (also for characters the URL parser would encode, like ')
{
  const { http } = load();
  const partition = 's_https://a.test https://b.test';
  const url = "https://c.test/x?y=1&z=it's#no";
  const key = http.key(partition, url);
  const parsed = new URL(key);
  check(
    'key: host and fields',
    parsed.origin === 'https://http.invalid' &&
      parsed.searchParams.get('p') === partition &&
      parsed.searchParams.get('u') === url &&
      [...parsed.searchParams.keys()].join() === 'p,u',
    key,
  );
  check('key: as the Cache API gives it back', parsed.href === key, parsed.href);
}

// A replacement changes the count by the difference only. Guest Vary cannot prevent
// the host from replacing an entry when the synthetic size header changes.
{
  const { http, cache } = load();
  await http.open();
  const headers = 'Vary: X-Bl-Size\nX-Bl-Host-Vary: guest\nX-Bl-Size: external\n';
  for (const size of [100, 100, 40]) {
    http.store('a', 'https://example.test/', 200, headers, new Uint8Array(size));
    await tick();
    check(
      `replacement counts only the latest ${size} bytes`,
      http.total === size,
      String(http.total),
    );
  }
  const response = [...cache.entries.values()][0];
  const text = http.headerText(response);
  check(
    'Vary stays inside the engine and preserves similarly named response headers',
    !response.headers.has('vary') &&
      text.includes('vary: X-Bl-Size\n') &&
      text.includes('x-bl-host-vary: guest\n') &&
      text.includes('x-bl-size: external\n'),
    text,
  );
}

// Lookup only finds an entry in its own partition
{
  const { http, replies } = load();
  await http.open();
  const url = 'https://cdn.test/lib.js';
  http.store(
    'http://a.test http://a.test',
    url,
    200,
    'Content-Type: text/javascript\n',
    new TextEncoder().encode('lib'),
  );
  for (let i = 0; i < 20 && !http.urls.size; i++) await tick();
  http.lookup(1, 'http://a.test http://a.test', url);
  http.lookup(2, 'http://b.test http://b.test', url);
  http.lookup(3, 'http://b.test http://a.test', url);
  for (let i = 0; i < 20 && replies.length < 3; i++) await tick();
  const status = (id) => replies.find((reply) => reply.id === id)?.status;
  check(
    'lookup: hit in the same partition',
    status(1) === 200 && replies.find((reply) => reply.id === 1).body === 'lib',
    JSON.stringify(replies),
  );
  check('lookup: miss from another top site', status(2) === 0, String(status(2)));
  check('lookup: miss in a frame of another top site', status(3) === 0, String(status(3)));

  // After a 304: new headers, the same body
  http.update('http://a.test http://a.test', url, 'Content-Type: text/javascript\nX-New: 1\n', '');
  for (let i = 0; i < 20; i++) await tick();
  http.lookup(4, 'http://a.test http://a.test', url);
  for (let i = 0; i < 20 && replies.length < 4; i++) await tick();
  const updated = replies.find((reply) => reply.id === 4);
  check(
    'update: new headers, same body',
    updated?.status === 200 && updated.body === 'lib' && updated.headers.includes('x-new: 1'),
    JSON.stringify(updated),
  );
}

// Ranges of a resource (206): key with range and version, answered only when the ranges of the
// newest version cover the whole resource, stitched from overlapping ranges, replaced by another
// version, by a range holding them and by a whole response
{
  const { http, cache, replies } = load();
  await http.open();
  const partition = 'http://a.test http://a.test';
  const url = 'https://cdn.test/loop.mp4';
  const file = '0123456789';
  const settle = async () => {
    for (let i = 0; i < 20; i++) await tick();
  };
  const store = async (first, last, version, text = file) => {
    http.store(
      partition,
      url,
      206,
      `Content-Type: video/mp4\nContent-Range: bytes ${first}-${last}/10\nETag: ${version}\n`,
      new TextEncoder().encode(text.slice(first, last + 1)),
      first,
      10,
      version,
    );
    await settle();
  };
  let nextId = 100;
  const lookup = async (start, end, from = partition) => {
    const id = nextId++;
    http.lookup(id, from, url, start, end);
    await settle();
    return replies.find((reply) => reply.id === id);
  };
  const ranges = () =>
    http
      .ranges(http.key(partition, url))
      .map((range) => `${range.first}-${range.last}:${range.version}`)
      .join();

  const key = http.key(partition, url, { first: 0, last: 4, total: 10, version: '"a"\n\n' });
  const parsed = new URL(key);
  check(
    'range key: fields and as the Cache API gives it back',
    [...parsed.searchParams.keys()].join() === 'p,u,r,v' &&
      parsed.searchParams.get('r') === '0-4/10' &&
      parsed.searchParams.get('v') === '"a"\n\n' &&
      parsed.href === key,
    key,
  );

  await store(0, 4, '"a"');
  let reply = await lookup(0, 4);
  check('range: not answered while the resource is incomplete', reply.status === 0);
  await store(3, 9, '"a"');
  const reads = [];
  cache.onMatch = (key) => reads.push(key);
  reply = await lookup(2, 7);
  check(
    'range: each part including the newest is read once',
    reads.length === 2 && new Set(reads).size === 2,
    String(reads.length),
  );
  reads.length = 0;
  const partial = await lookup(4, 6);
  check(
    'range: one read for a slice of the newest part',
    reads.length === 1 && partial.body === '456',
    String(reads.length),
  );
  cache.onMatch = null;
  check(
    'range: complete, stitched from overlapping ranges',
    reply.status === 206 &&
      reply.body === '234567' &&
      reply.headers.includes('content-range: bytes 2-7/10\n') &&
      reply.headers.split('content-range').length === 2 &&
      !reply.headers.includes('x-bl-size'),
    JSON.stringify(reply),
  );
  reply = await lookup(6, -1);
  check(
    'range: open end up to the end of the resource',
    reply.status === 206 && reply.body === '6789' && reply.headers.includes('bytes 6-9/10'),
    JSON.stringify(reply),
  );
  reply = await lookup(8, 2000000);
  check(
    'range: end beyond the resource is cut to it',
    reply.status === 206 && reply.body === '89' && reply.headers.includes('bytes 8-9/10'),
    JSON.stringify(reply),
  );
  reply = await lookup(10, 12);
  check('range: start beyond the resource misses', reply.status === 0);
  reply = await lookup(0, 4, 'http://b.test http://a.test');
  check('range: miss in another partition', reply.status === 0);
  reply = await lookup(-1, -1);
  check('range: ranges do not answer a request for the whole resource', reply.status === 0);

  await store(0, 9, '"a"');
  check('range: a range holding others replaces them', ranges() === '0-9:"a"', ranges());

  await store(0, 4, '"b"', 'ABCDEFGHIJ');
  check('range: another version replaces the old one', ranges() === '0-4:"b"', ranges());
  reply = await lookup(0, 4);
  check('range: the new version alone is incomplete', reply.status === 0);
  await store(5, 9, '"b"', 'ABCDEFGHIJ');
  reply = await lookup(3, 6);
  check(
    'range: new version complete',
    reply.status === 206 && reply.body === 'DEFG' && reply.headers.includes('etag: "b"'),
    JSON.stringify(reply),
  );
  check('range: usage counts the deleted ranges', http.total === 10, String(http.total));

  // After a 304 the newest range of the version gets the new headers, the body stays
  http.update(partition, url, 'Content-Type: video/mp4\nETag: "b"\nX-New: 1\n', '"b"');
  await settle();
  reply = await lookup(0, 9);
  check(
    'range: a 304 updates the headers of the newest range',
    reply.status === 206 &&
      reply.body === 'ABCDEFGHIJ' &&
      reply.headers.includes('x-new: 1') &&
      ranges() === '0-4:"b",5-9:"b"' &&
      cache.requests.get([...cache.entries.keys()].pop()).headers.get('x-bl-size') === '5',
    JSON.stringify(reply),
  );
  reply = await lookup(0, 2);
  check(
    'range: headers still come from the newest part outside the requested bytes',
    reply.status === 206 && reply.body === 'ABC' && reply.headers.includes('x-new: 1'),
    JSON.stringify(reply),
  );
  http.update(partition, url, 'X-Other: 1\n', '"c"');
  await settle();
  reply = await lookup(0, 9);
  check(
    'range: an update of another version changes nothing',
    reply.status === 206 && !reply.headers.includes('x-other'),
    JSON.stringify(reply),
  );

  http.store(partition, url, 200, 'Content-Type: video/mp4\n', new TextEncoder().encode(file));
  await settle();
  check(
    'range: a whole response replaces all ranges',
    ranges() === '' && [...cache.entries.keys()].join() === http.key(partition, url),
    [...cache.entries.keys()].join(),
  );
  reply = await lookup(0, 4);
  check('range: a whole response does not answer ranges', reply.status === 0);
}

// The ranges of a resource come from an index kept with the keys: built when opening, in the order
// of storing, kept up to date by the cleanup; whole responses are not in it
{
  const { http, cache } = load();
  const partition = 'http://a.test http://a.test';
  const url = 'https://cdn.test/loop.mp4';
  const rangeKey = (first, last, version) =>
    http.key(partition, url, { first, last, total: 10, version });
  await seed(http, cache, rangeKey(5, 9, '"a"'), 5);
  await seed(http, cache, http.key(partition, 'https://cdn.test/page.html'), 100);
  await seed(http, cache, rangeKey(0, 4, '"a"'), 5);
  await http.open();
  const ranges = () =>
    http
      .ranges(http.key(partition, url))
      .map((range) => `${range.first}-${range.last}`)
      .join();
  check(
    'range index: built when opening, in the order of storing',
    ranges() === '5-9,0-4' && http.rangesOf.size === 1,
    ranges(),
  );
  http.store(partition, 'https://cdn.test/other.js', 200, '', new Uint8Array(1));
  for (let i = 0; i < 20; i++) await tick();
  check('range index: a whole response is not in it', http.rangesOf.size === 1);
  http.limit = 100;
  await http.trim(false);
  check(
    'range index: the cleanup removes deleted ranges',
    ranges() === '0-4' && http.rangesOf.size === 1,
    `${ranges()} ${[...cache.entries.keys()].join()}`,
  );
}

// A 304 for a range whose version is replaced while its body is read: the old range stays deleted
{
  const { http, cache } = load();
  await http.open();
  const partition = 'http://a.test http://a.test';
  const url = 'https://cdn.test/loop.mp4';
  const settle = async () => {
    for (let i = 0; i < 20; i++) await tick();
  };
  const store = (version) =>
    http.store(partition, url, 206, `ETag: ${version}\n`, new Uint8Array(10), 0, 10, version);
  store('"a"');
  await settle();
  const oldKey = http.key(partition, url, { first: 0, last: 9, total: 10, version: '"a"' });
  cache.onMatch = async () => {
    cache.onMatch = null;
    store('"b"');
    await settle();
  };
  http.update(partition, url, 'ETag: "a"\nX-New: 1\n', '"a"');
  await settle();
  await settle();
  check(
    'update: a range deleted in the meantime does not come back',
    !cache.entries.has(oldKey) && !http.urls.has(oldKey) && cache.entries.size === 1,
    [...cache.entries.keys()].join(),
  );
}

// Above the limit: the oldest go away until 80 % are used
{
  const { http, cache } = load();
  await fill(http, cache, 10, 100);
  http.limit = 900;
  await http.trim(false);
  const left = [...cache.entries.keys()].map((url) => url.split('/').pop());
  check('oldest entries deleted', left.join(',') === '3,4,5,6,7,8,9', left.join(','));
  check('usage counted afterwards', http.total === 700, String(http.total));
}

// Quota full (force): down to 80 % of the usage even below the limit
{
  const { http, cache } = load();
  await fill(http, cache, 10, 100);
  http.limit = 5000;
  await http.trim(true);
  check(
    'quota full: cleaned to 80 %',
    cache.entries.size === 8 && http.total === 800,
    `${cache.entries.size} entries, ${http.total}`,
  );
  await http.trim(false);
  check('below the limit: nothing deleted', cache.entries.size === 8, String(cache.entries.size));
}

// A put while counting replaces an entry (moves to the end): the sizes still
// belong to the right keys
{
  const { http, cache } = load();
  await http.open();
  await seed(http, cache, 'https://example.test/big', 1000);
  for (let i = 0; i < 4; i++) await seed(http, cache, `https://example.test/${i}`, 10);
  http.limit = 900;
  let replaced = false;
  cache.onKeys = async () => {
    if (!replaced) {
      replaced = true;
      await seed(http, cache, 'https://example.test/0', 10);
    }
    await tick();
  };
  await http.trim(false);
  const left = [...cache.entries.keys()].map((url) => url.split('/').pop());
  check(
    'big old entry deleted, small ones stay',
    !left.includes('big') && left.length === 4,
    left.join(','),
  );
}

// Stores while a cleanup counts: a cleanup follows, the cache ends below the limit and the
// usage matches its content
{
  const { http, cache } = load();
  await fill(http, cache, 6, 100);
  http.total = 600;
  http.limit = 500;
  cache.onKeys = tick;
  const running = http.trim(false);
  for (let i = 6; i < 9; i++)
    http.store(
      'https://a.test https://a.test',
      `https://example.test/${i}`,
      200,
      '',
      new Uint8Array(100),
    );
  await running;
  for (let i = 0; i < 50 && http.trimming === null; i++) await tick();
  while (http.trimming) await http.trimming;
  let real = 0;
  for (const request of await cache.keys()) real += Number(request.headers.get('x-bl-size'));
  check('stores during a cleanup: below the limit', real <= 500, `${real} bytes`);
  check(
    'stores during a cleanup: usage counted right',
    http.total === real,
    `${http.total} / ${real}`,
  );
}

// Counting fails: do not count everything again on every store
{
  const { http, cache } = load();
  await http.open();
  cache.fail = true;
  await http.trim(false);
  check('known usage after an error', http.total === 0, String(http.total));
  check('no cleanup pending after an error', http.trimming === null);
}

// The index: every lookup asks the main thread until the list is read, then it holds the whole list,
// each entry stored later (also ranges) and after a cleanup only what is left
{
  const { http, cache, index, module } = load();
  const partition = 'http://a.test http://a.test';
  const key = (url, range) => http.key(partition, url, range);
  const settle = async () => {
    for (let i = 0; i < 20; i++) await tick();
  };
  const complete = () => index.ready && [...http.urls.keys()].every((url) => index.keys.has(url));
  const range = { first: 0, last: 4, total: 10, version: '"a"' };
  await seed(http, cache, key('https://cdn.test/old.js'), 100);
  await seed(http, cache, key('https://cdn.test/loop.mp4', range), 5);
  check('index: not ready before the list is read', !index.ready);
  const opening = http.open();
  check('index: not ready while the list is read', !index.ready);
  await opening;
  check('index: the whole list', complete() && index.keys.size === 2, [...index.keys].join());

  http.store(partition, 'https://cdn.test/new.js', 200, '', new Uint8Array(100));
  await settle();
  check('index: a stored entry', complete() && index.keys.has(key('https://cdn.test/new.js')));
  http.store(partition, 'https://cdn.test/b.mp4', 206, '', new Uint8Array(5), 0, 10, '"a"');
  await settle();
  check(
    'index: a stored range',
    complete() && index.keys.has(key('https://cdn.test/b.mp4', range)),
  );

  // The cleanup deletes the oldest entry; one stored while it counts stays in the index
  http.limit = 150;
  let stored = false;
  cache.onKeys = async () => {
    if (stored) return;
    stored = true;
    http.store(partition, 'https://cdn.test/during.js', 200, '', new Uint8Array(1));
    await settle();
  };
  await http.trim(false);
  while (http.trimming) await http.trimming;
  check(
    'index: filled again after a cleanup, with the entry stored meanwhile',
    complete() &&
      !index.keys.has(key('https://cdn.test/old.js')) &&
      index.keys.has(key('https://cdn.test/during.js')),
    [...index.keys].join(),
  );

  // Clearing: every lookup asks until the new cache is open; stored before that, the entry is in
  await module.blClearHttpCache();
  check('index: empty and not ready after clearing', !index.ready && !index.keys.size);
  cache.entries.clear();
  http.store(partition, 'https://cdn.test/after.js', 200, '', new Uint8Array(1));
  await settle();
  check(
    'index: ready again with the entries of the new cache',
    complete() && [...index.keys].join() === key('https://cdn.test/after.js'),
    [...index.keys].join(),
  );

  // Without memory for a key no lookup may miss it
  index.memory = false;
  http.store(partition, 'https://cdn.test/lost.js', 200, '', new Uint8Array(1));
  await settle();
  check('index: not ready when a key found no memory', !index.ready && http.urls.size === 2);
}

// Without a cache nothing is in it: the index answers every lookup with a miss
{
  const broken = load();
  broken.cache.fail = true;
  await broken.http.open();
  check('index: ready and empty when the cache does not open', broken.index.ready);
  const none = load();
  none.context.caches = undefined;
  await none.http.open();
  check('index: ready and empty without the Cache API', none.index.ready && !none.index.keys.size);
}

// Clearing during a read must not publish a hit or delete a replacement with the same key.
{
  const { http, cache, context, module, replies } = load();
  const key = http.key('p', 'https://example.test/a');
  await cache.put(http.request(key, 3), new Response('old'));
  await http.open();
  let resume;
  cache.onMatch = () =>
    new Promise((resolve) => {
      resume = resolve;
    });
  http.lookup(41, 'p', 'https://example.test/a', -1, -1);
  await tick();
  await module.blClearHttpCache();
  const fresh = new FakeCache();
  context.caches.open = async () => fresh;
  await fresh.put(http.request(key, 3), new Response('new'));
  await http.open();
  resume();
  await tick();
  await tick();
  check('clear: a late read misses', replies.length === 1 && replies[0].status === 0);
  check('clear: a new entry with the same key survives', http.urls.has(key));
}

// An opening cache may still be listing keys when the user clears it.
{
  const { http, cache, context, module, index } = load();
  await seed(http, cache, 'https://example.test/stale', 501);
  let resume;
  cache.onKeys = () =>
    new Promise((resolve) => {
      resume = resolve;
    });
  const old = http.open();
  await tick();
  await module.blClearHttpCache();
  const fresh = new FakeCache();
  context.caches.open = async () => fresh;
  await http.open();
  resume();
  await old;
  check(
    'clear: an old key list cannot replace the active index',
    http.cache === fresh && http.total === 0 && index.ready && !index.keys.size,
  );
}

// A write made after clear starts belongs in the new cache even if deletion is slow.
{
  const { http, cache, context, module } = load('browserlite', ['browserlite-http-v3']);
  await http.open();
  const fresh = new FakeCache();
  let resume;
  context.caches.delete = () =>
    new Promise((resolve) => {
      resume = () => {
        context.caches.open = async () => fresh;
        resolve(true);
      };
    });
  const clearing = module.blClearHttpCache();
  http.store('p', 'https://example.test/later', 200, '', new Uint8Array(4));
  await tick();
  resume();
  await clearing;
  await tick();
  await tick();
  check(
    'clear: post-clear writes wait for deletion',
    cache.entries.size === 0 && fresh.entries.size === 1,
  );
}

// A late quota cleanup must not remove a matching URL in a replacement cache.
{
  const { http, cache, context, module } = load();
  const key = http.key('p', 'https://example.test/new');
  await seed(http, cache, key, 100);
  await http.open();
  let resume;
  cache.onKeys = () =>
    new Promise((resolve) => {
      resume = resolve;
    });
  const trim = http.trim(true);
  await module.blClearHttpCache();
  const fresh = new FakeCache();
  await seed(http, fresh, key, 20);
  context.caches.open = async () => fresh;
  await http.open();
  resume();
  await trim;
  check('clear: old cleanup cannot remove a new entry', http.total === 20 && http.urls.has(key));
}

// A delayed 304 must never put the old body back over a newer 200 with the same URL and size.
{
  const { http, cache } = load();
  const url = 'https://example.test/version';
  const key = http.key('p', url);
  await cache.put(http.request(key, 3), new Response('old'));
  await http.open();
  let resume;
  cache.onMatch = () =>
    new Promise((resolve) => {
      resume = resolve;
    });
  http.update('p', url, 'X-Stale: yes\\n', '');
  await tick();
  http.store('p', url, 200, '', new TextEncoder().encode('new'));
  await tick();
  resume();
  await tick();
  await tick();
  check(
    'update: a same-size replacement survives a late 304',
    (await cache.entries.get(key).text()) === 'new',
  );
}

// A stale write must not change the index or the usage of a replacement cache.
{
  const { http, cache, context, module } = load();
  await http.open();
  let resume;
  cache.put = () =>
    new Promise((resolve) => {
      resume = resolve;
    });
  http.store('p', 'https://example.test/stale', 200, '', new Uint8Array(7));
  await tick();
  await module.blClearHttpCache();
  context.caches.open = async () => new FakeCache();
  await http.open();
  resume();
  await tick();
  check('clear: late store adds nothing', !http.urls.size && http.total === 0);
}

// A failed deletion must not leave all future opens waiting.
{
  const { http, context, module } = load('browserlite', ['browserlite-http-v3']);
  context.caches.delete = async () => {
    throw new Error('busy');
  };
  const failed = await module.blClearHttpCache().then(
    () => false,
    () => true,
  );
  check(
    'clear: deletion errors reach the caller and open can retry',
    failed && !!(await http.open()),
  );
}

if (failed) {
  console.log(`${failed} check(s) failed`);
  process.exit(1);
}
console.log('All checks ok');
