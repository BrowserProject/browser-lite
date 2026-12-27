// HTTP cache of the engine (engine/src/HttpCache.cpp), the part on the main thread.
//
// The entries live in the Cache API of the host browser (on disk, only read
// when needed), in the cache "<namespace>-http-v<format>"; caches of other
// formats are deleted when opening (no migration). The namespace has no "-"
// (BL_STORAGE_NAMESPACE), so caches of different namespaces never mix. The
// request URL of an entry is https://http.invalid/?p=<partition>&u=<url> (form
// encoded; partition: top site, frame site, subframe document;
// HttpCache::partition). The list of keys is kept in memory, so a request that
// is not in the cache costs no disk access, and per resource its stored ranges,
// so finding them does not depend on the size of the cache. The engine's memory has
// an index of the list (engine/src/HttpCacheIndex.cpp), so its thread knows by
// itself that a request is not in the cache: filled once the list is read, each
// stored entry added, filled again after a cleanup.
//
// A range of a resource (206) has the key of the resource plus
// &r=<first>-<last>/<total>&v=<version> (version: validator and Vary values,
// HttpCache.cpp). A range request is answered when the ranges of the newest
// version cover the whole resource; the answer is a 206 with the requested bytes
// and the headers of the newest range. Storing a range deletes the ranges of
// other versions and those inside it, storing a whole response all ranges of
// the resource. After a 304 only the headers change (update).
//
// Limit: 400 MB (BL_HTTP_CACHE_MB), at most a quarter of the host's quota. Only the own content
// counts (request header x-bl-size), not what else is in the OPFS or in the host's
// Cache API. Above it, or when the quota is full, the oldest entries go away
// until 80 % are used.
var blHttpCache = {
  // Version of the entry format, part of the cache name
  format: 3,
  name: null,
  sizeHeader: 'x-bl-size',
  limit: 400 * 1024 * 1024,
  ready: null,
  clearing: null,
  cache: null,
  // Body sizes by key, and per key of a resource its stored ranges by their key
  // ({first, last, total, version}) in the order of storing
  urls: null,
  rangesOf: null,
  // Only while a 304 reads the old body. A newer write cancels that update.
  updating: new Map(),
  // Used bytes, counted when opening and at cleanup
  total: 0,
  trimming: null,
  // A cleanup asked for while one counts runs again right after it: stores in between are
  // not in its count ('force' or 'limit', false when none is pending)
  again: false,

  open: function () {
    if (blHttpCache.ready)
      return blHttpCache.ready;
    if (typeof caches === 'undefined') {
      blHttpCache.setIndexReady(true);
      return blHttpCache.ready = Promise.resolve(null);
    }
    var base = blHttpCache.base();
    blHttpCache.name = base + '-v' + blHttpCache.format;
    if (Module._bl__http_cache_limit_mb)
      blHttpCache.limit = Module._bl__http_cache_limit_mb() * 1024 * 1024;
    if (navigator.storage && navigator.storage.estimate) {
      navigator.storage.estimate().then(function (estimate) {
        if (blHttpCache.ready === opening && estimate.quota)
          blHttpCache.limit = Math.min(blHttpCache.limit, estimate.quota / 4);
      }).catch(function () { });
    }
    var opening = (blHttpCache.clearing || Promise.resolve()).then(function () {
      return blHttpCache.deleteCaches(blHttpCache.name);
    }).then(function () {
      return blHttpCache.ready === opening ? caches.open(blHttpCache.name) : null;
    }).then(function (cache) {
      if (!cache || blHttpCache.ready !== opening)
        return null;
      return cache.keys().then(function (keys) {
        if (blHttpCache.ready !== opening)
          return null;
        blHttpCache.cache = cache;
        blHttpCache.urls = new Map();
        blHttpCache.total = 0;
        blHttpCache.rangesOf = new Map();
        keys.forEach(function (request) { blHttpCache.addKey(request.url, blHttpCache.size(request)); });
        blHttpCache.fillIndex();
        return cache;
      });
    }).catch(function () {
      // Without a cache nothing is in it (a newer one may be open, cleared in the meantime)
      if (blHttpCache.ready === opening) {
        blHttpCache.setIndexReady(false);
        blHttpCache.setIndexReady(true);
      }
      return null;
    });
    return blHttpCache.ready = opening;
  },

  // Every HTTP cache of this namespace is "<base>" or "<base>-<format>"
  base: function () {
    return blStorageNamespace() + '-http';
  },

  // Deletes every HTTP cache of this namespace except keep (undefined: all of them)
  deleteCaches: function (keep) {
    if (typeof caches === 'undefined')
      return Promise.resolve();
    var base = blHttpCache.base();
    return caches.keys().then(function (names) {
      return Promise.all(names.filter(function (name) {
        return name !== keep && (name === base || name.indexOf(base + '-') === 0);
      }).map(function (name) { return caches.delete(name); }));
    });
  },

  // Request URL of the entry of url in partition (with range: of that range of
  // the resource, {first, last, total, version}): already in the form
  // cache.keys() gives back, so it can be compared with those
  key: function (partition, url, range) {
    var fields = { p: partition, u: url };
    if (range) {
      fields.r = range.first + '-' + range.last + '/' + range.total;
      fields.v = range.version;
    }
    return 'https://http.invalid/?' + new URLSearchParams(fields);
  },

  // Resource and range of an entry's key ({resource, range}, range null for a whole response).
  // The values are form encoded, so "&r=" only stands for the range field
  parseKey: function (key) {
    if (key.indexOf('&r=') < 0)
      return { resource: key, range: null };
    var fields = new URL(key).searchParams;
    var match = /^(\d+)-(\d+)\/(\d+)$/.exec(fields.get('r') || '');
    if (!match)
      return { resource: key, range: null };
    return {
      resource: blHttpCache.key(fields.get('p'), fields.get('u')),
      range: { key: key, first: Number(match[1]), last: Number(match[2]), total: Number(match[3]), version: fields.get('v') },
    };
  },

  // The index answers from now on (true), or is empty and every lookup asks here (false)
  setIndexReady: function (ready) {
    Module['_bl__http_cache_index_set_ready'](ready ? 1 : 0);
  },

  // Adds keys (one per line) to the index. Without memory in the engine every lookup asks here,
  // until the index is filled again
  addToIndex: function (keys) {
    var pointer = stringToNewUTF8(keys);
    if (!pointer) {
      blHttpCache.setIndexReady(false);
      return false;
    }
    Module['_bl__http_cache_index_add'](pointer);
    Module['_free'](pointer);
    return true;
  },

  // Once the list is read, and after a cleanup (the index has no way to drop a key)
  fillIndex: function () {
    blHttpCache.setIndexReady(false);
    if (blHttpCache.addToIndex(Array.from(blHttpCache.urls.keys()).join('\n')))
      blHttpCache.setIndexReady(true);
  },

  // A key comes into the cache (storing a range again moves it to the end, like in the Cache API)
  addKey: function (key, size) {
    blHttpCache.updating.delete(key);
    blHttpCache.total += size - (blHttpCache.urls.get(key) || 0);
    blHttpCache.urls.set(key, size);
    var parsed = blHttpCache.parseKey(key);
    if (!parsed.range)
      return;
    var ranges = blHttpCache.rangesOf.get(parsed.resource);
    if (!ranges)
      blHttpCache.rangesOf.set(parsed.resource, ranges = new Map());
    ranges.delete(key);
    ranges.set(key, parsed.range);
  },

  deleteKey: function (key) {
    blHttpCache.updating.delete(key);
    var size = blHttpCache.urls.get(key);
    if (size === undefined)
      return;
    blHttpCache.urls.delete(key);
    blHttpCache.total -= size;
    var resource = blHttpCache.parseKey(key).resource;
    var ranges = blHttpCache.rangesOf.get(resource);
    if (ranges && ranges.delete(key) && !ranges.size)
      blHttpCache.rangesOf.delete(resource);
  },

  // Stored ranges of the resource with this key, in the order of storing
  ranges: function (key) {
    var ranges = blHttpCache.rangesOf.get(key);
    return ranges ? Array.from(ranges.values()) : [];
  },

  // Ranges that together hold first to last, null if a byte is missing. Of the
  // ranges that start at the next missing byte or before it, the one reaching
  // furthest
  cover: function (sorted, first, last) {
    var chosen = [];
    var position = first;
    var i = 0;
    while (position <= last) {
      var best = null;
      for (; i < sorted.length && sorted[i].first <= position; i++) {
        if (!best || sorted[i].last > best.last)
          best = sorted[i];
      }
      if (!best || best.last < position)
        return null;
      chosen.push(best);
      position = best.last + 1;
    }
    return chosen;
  },

  headerText: function (response, skip) {
    var headers = '';
    response.headers.forEach(function (value, name) {
      if (name.startsWith('x-bl-host-'))
        name = name.slice('x-bl-host-'.length);
      if (name !== skip)
        headers += name + ': ' + value + '\n';
    });
    return headers;
  },

  // start < 0: the whole resource, end < 0: up to its end
  lookup: function (id, partition, url, start, end) {
    var key = blHttpCache.key(partition, url);
    var miss = function () { blHttpCache.reply(id, 0, '', null); };
    blHttpCache.open().then(function (cache) {
      if (!cache || cache !== blHttpCache.cache)
        return miss();
      if (start >= 0)
        return blHttpCache.lookupRange(cache, id, key, start, end);
      if (!blHttpCache.urls.has(key))
        return miss();
      return cache.match(key, { ignoreVary: true }).then(function (response) {
        if (cache !== blHttpCache.cache)
          return miss();
        if (!response) {
          blHttpCache.deleteKey(key);
          return miss();
        }
        return response.arrayBuffer().then(function (buffer) {
          if (cache !== blHttpCache.cache)
            return miss();
          blHttpCache.reply(id, response.status, blHttpCache.headerText(response), new Uint8Array(buffer));
        });
      });
    }).catch(miss);
  },

  lookupRange: function (cache, id, key, start, end) {
    var miss = function () { blHttpCache.reply(id, 0, '', null); };
    var ranges = blHttpCache.ranges(key);
    if (!ranges.length)
      return miss();
    var newest = ranges[ranges.length - 1];
    ranges = ranges.filter(function (range) {
      return range.version === newest.version && range.total === newest.total;
    });
    ranges.sort(function (a, b) { return a.first - b.first; });
    var last = end < 0 ? newest.total - 1 : Math.min(end, newest.total - 1);
    if (start > last || !blHttpCache.cover(ranges, 0, newest.total - 1))
      return miss();
    var parts = blHttpCache.cover(ranges, start, last);
    // The newest response supplies the headers. It often supplies some or all of the body too.
    var headerIndex = parts.indexOf(newest);
    var reads = parts;
    if (headerIndex < 0) {
      headerIndex = parts.length;
      reads = parts.concat(newest);
    }
    return Promise.all(reads.map(function (range) {
      return cache.match(range.key, { ignoreVary: true });
    })).then(function (responses) {
      if (cache !== blHttpCache.cache)
        return miss();
      var gone = false;
      responses.forEach(function (response, i) {
        if (!response) {
          blHttpCache.deleteKey(reads[i].key);
          gone = true;
        }
      });
      if (gone)
        return miss();
      return Promise.all(parts.map(function (_, i) { return responses[i].arrayBuffer(); })).then(function (buffers) {
        if (cache !== blHttpCache.cache)
          return miss();
        var body = parts.length === 1 ? null : new Uint8Array(last - start + 1);
        for (var i = 0; i < parts.length; i++) {
          var bytes = new Uint8Array(buffers[i]);
          if (bytes.length !== parts[i].last - parts[i].first + 1)
            return miss();
          var from = Math.max(start, parts[i].first);
          var to = Math.min(last, parts[i].last);
          var slice = bytes.subarray(from - parts[i].first, to - parts[i].first + 1);
          if (body)
            body.set(slice, from - start);
          else
            body = slice;
        }
        var headers = blHttpCache.headerText(responses[headerIndex], 'content-range') +
          'content-range: bytes ' + start + '-' + last + '/' + newest.total + '\n';
        blHttpCache.reply(id, 206, headers, body);
      });
    });
  },

  // Without memory in the engine it becomes a miss (status 0)
  reply: function (id, status, headers, body) {
    var headerBytes = new TextEncoder().encode(headers);
    var bodyLength = body ? body.length : 0;
    var headerPointer = Module['_malloc'](headerBytes.length + 1);
    var bodyPointer = bodyLength ? Module['_malloc'](bodyLength) : 0;
    if (!headerPointer || (bodyLength && !bodyPointer)) {
      Module['_free'](headerPointer);
      Module['_free'](bodyPointer);
      Module['_bl__http_cache_result'](id, 0, 0, 0, 0, 0);
      return;
    }
    HEAPU8.set(headerBytes, headerPointer);
    HEAPU8[headerPointer + headerBytes.length] = 0;
    if (bodyLength)
      HEAPU8.set(body, bodyPointer);
    Module['_bl__http_cache_result'](id, status, headerPointer, headerBytes.length, bodyPointer, bodyLength);
  },

  // Cache.keys() returns the requests with their headers. Count bytes without opening bodies.
  request: function (key, size) {
    var headers = new Headers();
    headers.set(blHttpCache.sizeHeader, String(size));
    return new Request(key, { headers: headers });
  },

  size: function (request) {
    return Number(request.headers.get(blHttpCache.sizeHeader)) || 0;
  },

  usage: function (keys) {
    return keys.reduce(function (sum, request) { return sum + blHttpCache.size(request); }, 0);
  },

  // Headers of an entry from "name: value" lines
  headers: function (headerText) {
    var headers = new Headers();
    headerText.split('\n').forEach(function (line) {
      var colon = line.indexOf(':');
      if (colon <= 0)
        return;
      // Headers cannot hold values outside of Latin-1, only this field is missing then
      try {
        // Only WebCore matches Vary. The host's synthetic request has its own size header.
        var name = line.slice(0, colon).trim().toLowerCase();
        if (name === 'vary' || name.startsWith('x-bl-host-'))
          name = 'x-bl-host-' + name;
        headers.append(name, line.slice(colon + 1).trim());
      } catch (e) { }
    });
    return headers;
  },

  // start < 0: a whole response, else a range of a resource of total bytes and this version
  store: function (partition, url, status, headerText, body, start, total, version) {
    var range = start >= 0 ? { first: start, last: start + body.length - 1, total: total, version: version } : null;
    var key = blHttpCache.key(partition, url, range);
    blHttpCache.open().then(function (cache) {
      if (!cache || cache !== blHttpCache.cache)
        return;
      var headers = blHttpCache.headers(headerText);
      // The Cache API refuses 206: a range is stored as 200, its key says what it is
      var put = function () {
        if (cache !== blHttpCache.cache)
          return;
        blHttpCache.updating.delete(key);
        return cache.put(blHttpCache.request(key, body.length), new Response(body, { status: range ? 200 : status, headers: headers }));
      };
      var stored = function () {
        if (cache !== blHttpCache.cache)
          return;
        blHttpCache.addKey(key, body.length);
        blHttpCache.addToIndex(key);
        blHttpCache.dropRanges(cache, partition, url, range);
        if (blHttpCache.trimming || blHttpCache.total > blHttpCache.limit)
          blHttpCache.trim(false);
      };
      return put().then(stored, function (error) {
        if (cache !== blHttpCache.cache || !error || error.name !== 'QuotaExceededError')
          return;
        return blHttpCache.trim(true).then(put).then(stored);
      });
    }).catch(function () { });
  },

  // After a 304: the entry (version: the newest range of that version) gets the
  // new headers, the body stays in the Cache API
  update: function (partition, url, headerText, version) {
    var key = blHttpCache.key(partition, url);
    blHttpCache.open().then(function (cache) {
      if (!cache || cache !== blHttpCache.cache)
        return;
      if (version) {
        var ranges = blHttpCache.ranges(key).filter(function (range) { return range.version === version; });
        if (!ranges.length)
          return;
        key = ranges[ranges.length - 1].key;
      }
      if (!blHttpCache.urls.has(key))
        return;
      var update = {};
      blHttpCache.updating.set(key, update);
      return cache.match(key, { ignoreVary: true }).then(function (response) {
        if (!response || blHttpCache.updating.get(key) !== update)
          return;
        return response.blob().then(function (body) {
          if (blHttpCache.updating.get(key) === update)
            return cache.put(blHttpCache.request(key, body.size), new Response(body, { status: response.status, headers: blHttpCache.headers(headerText) }));
        });
      }).finally(function () {
        if (blHttpCache.updating.get(key) === update)
          blHttpCache.updating.delete(key);
      });
    }).catch(function () { });
  },

  // After storing range (null: the whole response) of a resource: deletes the
  // ranges it replaces (all for a whole response; other versions and those
  // inside it for a range)
  dropRanges: function (cache, partition, url, range) {
    var keep = blHttpCache.key(partition, url, range);
    blHttpCache.ranges(blHttpCache.key(partition, url)).forEach(function (old) {
      if (old.key === keep)
        return;
      if (range && old.version === range.version && (old.first < range.first || old.last > range.last))
        return;
      blHttpCache.deleteKey(old.key);
      cache.delete(old.key).catch(function () { });
    });
  },

  // Deletes the entries of an origin ("https://example.com"), of whole responses and ranges
  clearOrigin: function (origin) {
    return blHttpCache.open().then(function (cache) {
      if (!cache || cache !== blHttpCache.cache)
        return;
      // The address is the second field of a key. A "&" in the first one is encoded
      var start = '&' + new URLSearchParams({ u: origin + '/' });
      var victims = Array.from(blHttpCache.urls.keys()).filter(function (key) { return key.indexOf(start) >= 0; });
      victims.forEach(function (key) {
        blHttpCache.deleteKey(key);
        cache.delete(key).catch(function () { });
      });
      if (victims.length)
        blHttpCache.fillIndex();
    });
  },

  // Deletes the oldest entries (order of the Cache API = order of storing).
  // force: the quota is full, clean up even below the limit. The size is read
  // per key, so a put in between does not shift the two lists against each
  // other.
  trim: function (force) {
    if (blHttpCache.trimming) {
      if (force || !blHttpCache.again)
        blHttpCache.again = force ? 'force' : 'limit';
      return blHttpCache.trimming;
    }
    var cache = blHttpCache.cache;
    blHttpCache.trimming = cache.keys().then(function (keys) {
      if (cache !== blHttpCache.cache)
        return;
      var total = blHttpCache.usage(keys);
      var target = force || total > blHttpCache.limit ? 0.8 * Math.min(total, blHttpCache.limit) : total;
      var victims = [];
      for (var i = 0; i < keys.length && total > target; i++) {
        total -= blHttpCache.size(keys[i]);
        victims.push(keys[i]);
      }
      var deleted = victims.map(function (request) {
        blHttpCache.deleteKey(request.url);
        return cache.delete(request);
      });
      blHttpCache.total = total;
      return Promise.all(deleted).then(function () {
        if (cache === blHttpCache.cache && victims.length)
          blHttpCache.fillIndex();
      });
    }).catch(function () {
      // Keep the last count. A later store can retry.
    }).then(function () {
      if (cache !== blHttpCache.cache)
        return;
      blHttpCache.trimming = null;
      var again = blHttpCache.again;
      blHttpCache.again = false;
      if (again)
        return blHttpCache.trim(again === 'force');
    });
    return blHttpCache.trimming;
  },
};
// Host: deletes the HTTP caches of this namespace, all formats (browser.storage.clearCaches)
Module['blClearHttpCache'] = function () {
  // Invalidate the handle before yielding. Old reads, writes and cleanups may still finish.
  blHttpCache.ready = blHttpCache.cache = blHttpCache.trimming = null;
  blHttpCache.urls = blHttpCache.rangesOf = null;
  blHttpCache.updating.clear();
  blHttpCache.total = 0;
  blHttpCache.again = false;
  blHttpCache.setIndexReady(false);
  var clearing = (blHttpCache.clearing || Promise.resolve()).then(function () {
    return blHttpCache.deleteCaches();
  });
  // A failed deletion still lets the next open try the Cache API again.
  blHttpCache.clearing = clearing.catch(function () { });
  return clearing;
};
