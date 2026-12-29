// WebAssembly of the pages, host side (runs in the engine worker, --pre-js).
//
// The page's WebAssembly API (engine/js/wasm-guest.js, runs in JSC) sends
// commands here through the C++ bridge (engine/src/wasm/WasmBridge.cpp).
// Modules are rewritten with blWasmRewrite and run in the real WASM engine of
// the browser, their memory lives in the engine memory.
//
// Values go through "slots" of 16 bytes in the engine memory:
//   u32 tag, u32 a, 8 bytes value
// tag: 0 undefined, 1 null, 2 number (f64), 3 BigInt (i64), 4 bool,
//      5 value from JSC (id, realm a), 6 object here (id), 7 like 5, released
//      afterwards, 8 function here (id),
//      9 bytes (pointer, length a), 10 UTF-16 text (pointer, code units a, cache slot + 1 in hi),
//      11 cached string (slot a)
// The first result is always the status: 0 ok, 1 exception from JSC,
// 2 error (name, text), 3 WebAssembly.Exception.
//
// Everything here belongs to a realm (global object in JSC). When the GC tears
// down the global object there, C++ calls releaseRealm.

var blWasmHost = (function () {
  'use strict';
  const SLOT = 16;
  const PAGE = 65536;
  // Slots of a call into JSC and of the shared buffers in C++
  const CAP = 1024;

  // Per realm: objects here (functions, tables, globals, modules, ...) with
  // their id and the placeholders for values from JSC
  const realms = new Map();
  function realmState(realm) {
    let state = realms.get(realm);
    if (!state) {
      state = { realm, refs: new Map(), ids: new Map(), tokens: new Map(), strings: [], nextString: 0 };
      realms.set(realm, state);
    }
    return state;
  }
  function clearStrings() {
    for (const state of realms.values()) {
      state.strings.length = 0;
      state.nextString = 0;
    }
  }
  function releaseRealm(realm) {
    const state = realms.get(realm);
    if (!state)
      return;
    realms.delete(realm);
    tokenRegistry.unregister(state);
    memoryUsers.unregister(state);
  }

  let nextHostId = 1;
  function hostId(state, object) {
    let id = state.ids.get(object);
    if (id === undefined) {
      id = nextHostId++;
      state.ids.set(object, id);
      state.refs.set(id, object);
    }
    return id;
  }
  function release(state, id) {
    const object = state.refs.get(id);
    if (object !== undefined) {
      state.refs.delete(id);
      state.ids.delete(object);
      const owner = directUsers.get(object);
      if (owner) {
        directUsers.delete(object);
        releaseUser(owner);
      }
    }
  }

  // Values from JSC: one placeholder per id while it lives
  class GuestRef {
    constructor(realm, id) {
      this.realm = realm;
      this.id = id;
    }
  }
  // Exception from JSC that passes through WebAssembly code
  class GuestThrow {
    constructor(token) { this.token = token; }
  }
  const tokenRegistry = new FinalizationRegistry(({ realm, id }) => {
    const state = realms.get(realm);
    const live = state && state.tokens.get(id);
    if (!state || (live && live.deref()))
      return;
    state.tokens.delete(id);
    Module._bl__wasm_release_guest(realm, id);
  });
  function guestToken(state, id) {
    const ref = state.tokens.get(id);
    let token = ref && ref.deref();
    if (!token) {
      token = new GuestRef(state.realm, id);
      state.tokens.set(id, new WeakRef(token));
      tokenRegistry.register(token, { realm: state.realm, id }, state);
    }
    return token;
  }

  // ------------------------------------------------------------ Slots

  // The views once per read and write: with threads and a growing memory Emscripten makes every
  // HEAP access look whether the memory grew (growMemViews, the buffer getter of a shared memory)
  function read(ptr, count, state, calling = false) {
    const values = [];
    const u32 = HEAPU32;
    const f64 = HEAPF64;
    for (let i = 0; i < count; i++) {
      const p = ptr + i * SLOT;
      const tag = u32[p >> 2];
      const a = u32[(p + 4) >> 2];
      const lo = u32[(p + 8) >> 2];
      const hi = u32[(p + 12) >> 2];
      switch (tag) {
      case 0: values.push(undefined); break;
      case 1: values.push(null); break;
      case 2: values.push(f64[(p + 8) >> 3]); break;
      case 3: values.push(BigInt.asIntN(64, (BigInt(hi) << 32n) | BigInt(lo))); break;
      case 4: values.push(!!lo); break;
      case 5: case 7: values.push(guestToken(realmState(a), lo)); break;
      case 6: case 8: {
        const object = state.refs.get(lo);
        // As an argument, import or callback result the function can outlive its wrapper.
        if (!calling || i !== 0) {
          const owner = directUsers.get(object);
          if (owner && owner.ids)
            waitForHost(state, owner);
        }
        values.push(object);
        break;
      }
      case 9: values.push(HEAPU8.slice(lo, lo + a)); break;
      case 10: {
        const units = new Uint16Array(wasmMemory.buffer, lo, a);
        let text = '';
        for (let start = 0; start < a; start += 4096)
          text += String.fromCharCode(...units.subarray(start, start + 4096));
        if (hi) {
          state.strings[hi - 1] = text;
          state.nextString = hi % 4;
        }
        values.push(text);
        break;
      }
      case 11: values.push(state.strings[a]); break;
      default: throw new Error('unknown slot ' + tag);
      }
    }
    return values;
  }

  function write(ptr, values, state, cap = CAP) {
    if (values.length > cap)
      throw new RangeError('too many values');
    let u32 = HEAPU32;
    let f64 = HEAPF64;
    for (let i = 0; i < values.length; i++) {
      const p = ptr + i * SLOT;
      // A module can catch a JavaScript exception with JSTag and return it.
      let value = values[i];
      if (value instanceof GuestThrow)
        value = value.token;
      let tag, a = 0;
      u32[(p + 8) >> 2] = 0;
      u32[(p + 12) >> 2] = 0;
      if (value === undefined)
        tag = 0;
      else if (value === null)
        tag = 1;
      else if (typeof value === 'number') {
        tag = 2;
        f64[(p + 8) >> 3] = value;
      } else if (typeof value === 'bigint') {
        tag = 3;
        const v = BigInt.asUintN(64, value);
        u32[(p + 8) >> 2] = Number(v & 0xffffffffn);
        u32[(p + 12) >> 2] = Number(v >> 32n);
      } else if (typeof value === 'boolean') {
        tag = 4;
        u32[(p + 8) >> 2] = value ? 1 : 0;
      } else if (value instanceof GuestRef) {
        tag = 5;
        a = value.realm;
        u32[(p + 8) >> 2] = value.id;
      } else if (typeof value === 'string') {
        tag = 10;
        const length = value.length;
        // See StringCache in WasmBridge.cpp. Repeated calls from a string
        // polyfill must not copy the whole string for every character.
        if (length > 64 && length <= 1024 * 1024) {
          const index = state.strings.indexOf(value);
          if (index >= 0) {
            u32[p >> 2] = 11;
            u32[(p + 4) >> 2] = index;
            continue;
          }
          state.strings[state.nextString] = value;
          u32[(p + 12) >> 2] = state.nextString + 1;
          state.nextString = (state.nextString + 1) % 4;
        }
        const buffer = Module._malloc(Math.max(2, length * 2));
        const units = new Uint16Array(wasmMemory.buffer, buffer, length);
        for (let k = 0; k < length; k++)
          units[k] = value.charCodeAt(k);
        // malloc may have grown the memory: views of the grown buffer
        u32 = HEAPU32;
        f64 = HEAPF64;
        u32[(p + 8) >> 2] = buffer;
        a = length;
      } else if (value instanceof ReleaseGuest) {
        tag = 7;
        a = value.token.realm;
        u32[(p + 8) >> 2] = value.token.id;
      } else {
        tag = typeof value === 'function' ? 8 : 6;
        u32[(p + 8) >> 2] = hostId(state, value);
      }
      u32[p >> 2] = tag;
      u32[(p + 4) >> 2] = a;
    }
    return values.length;
  }

  // Only for write(): a value from JSC that is released afterwards
  class ReleaseGuest {
    constructor(token) { this.token = token; }
  }

  function error(e) {
    if (e instanceof GuestThrow)
      return [1, new ReleaseGuest(e.token)];
    if (typeof WebAssembly.Exception !== 'undefined' && e instanceof WebAssembly.Exception)
      return [3, e];
    const name = e && e.name ? String(e.name) : 'Error';
    const message = e && e.message !== undefined ? String(e.message) : String(e);
    return [2, name, message];
  }

  // ------------------------------------------------------------ Calls into JSC

  let scratch = 0;
  function callGuest(token, args) {
    const state = realms.get(token.realm);
    if (!state)
      throw new Error('The page is gone');
    if (!scratch)
      scratch = Module._malloc(2 * CAP * SLOT);
    const count = write(scratch, args, state);
    const out = scratch + CAP * SLOT;
    const n = Module._bl__wasm_call_guest(token.realm, token.id, scratch, count, out, CAP);
    const result = read(out, n, state);
    const status = result[0];
    if (status === 1)
      throw new GuestThrow(result[1]);
    if (status === 3)
      throw result[1];
    if (status !== 0)
      throw new Error(result[2] || 'Error in the engine');
    const values = result.slice(1);
    return values.length === 0 ? undefined : values.length === 1 ? values[0] : values;
  }

  // ------------------------------------------------------------ Memory

  // id -> { realm, base, bytes, pages (globals), grow }, managed by C++
  const memories = new Map();
  function memoryCreate(id, realm, base, pages) {
    memories.set(id, {
      realm,
      base: new WebAssembly.Global({ value: 'i32', mutable: true }, base | 0),
      bytes: new WebAssembly.Global({ value: 'i64', mutable: true }, BigInt(pages) * BigInt(PAGE)),
      pages: new WebAssembly.Global({ value: 'i32', mutable: true }, pages),
      grow: (delta) => Module._bl__wasm_memory_grow(id, delta),
    });
    return [0];
  }
  function memoryUpdate(id, base, pages) {
    const memory = memories.get(id);
    if (!memory)
      return [0];
    memory.base.value = base | 0;
    memory.bytes.value = BigInt(pages) * BigInt(PAGE);
    memory.pages.value = pages;
    if (pages < 0) {
      // Released: every access traps now
      memory.bytes.value = 0n;
      memories.delete(id);
    }
    return [0];
  }

  // ------------------------------------------------------------ Modules

  // The instance holds its memory, also through its functions and tables, as
  // long as the host engine holds it
  const memoryUsers = new FinalizationRegistry((id) => Module._bl__wasm_memory_release(id));

  // With only numeric calls across the module boundary, the instance and its
  // exported functions are the only ways in. Release their memory together
  // when JSC drops the last wrapper. Otherwise wait for the host GC, which
  // cannot see how many bytes a module uses inside the shared engine heap.
  const directUsers = new WeakMap();
  const numeric = (type) => type === 'i32' || type === 'i64' || type === 'f32' || type === 'f64';
  const direct = (entry) => entry.kind === 'memory' || (entry.kind === 'function' && entry.signature
    && entry.signature.params.every(numeric) && entry.signature.results.every(numeric));
  function releaseUser(owner) {
    if (!--owner.remaining && owner.ids) {
      for (const memory of owner.ids)
        Module._bl__wasm_memory_release(memory);
    }
  }
  function waitForHost(state, owner) {
    for (const id of owner.ids)
      memoryUsers.register(owner.instance, id, state);
    owner.ids = null;
  }
  function retainMemories(state, instance, info, ids, imports, exports) {
    for (const id of ids)
      Module._bl__wasm_memory_retain(id);
    const owner = { instance, ids, remaining: 0 };
    // A re-export of an imported WASM function could already belong to another instance.
    if (!info.imports.every(direct) || !info.exports.every(direct)
        || imports.some((value) => typeof value === 'function'))
      return waitForHost(state, owner);
    const users = new Set([instance, ...exports]);
    owner.remaining = users.size;
    for (const user of users)
      directUsers.set(user, owner);
  }

  // What blWasmRewrite cannot handle validate() also reports as invalid, so
  // pages load another variant (e.g. without threads)
  function supported(bytes) {
    try {
      blWasmRewrite.analyze(bytes);
      return true;
    } catch (e) {
      return false;
    }
  }

  // Tells which imports the host resolves itself, for a module that compiled with these options.
  // Not from the module's own import list: Safari describes the types there and throws for types
  // without a name in JS. A module of ours with only that import has none of them.
  function hostImports(options) {
    let constants;
    const functions = new Map();
    const resolves = (entry) => {
      try {
        return !WebAssembly.Module.imports(new WebAssembly.Module(blWasmRewrite.importModule(entry), options)).length;
      } catch {
        // The host knows the builtin, with another signature
        return true;
      }
    };
    return (entry) => {
      if (entry.kind === 'global' && entry.module === options.importedStringConstants)
        return constants ??= resolves(entry);
      if (entry.kind !== 'function' || !options.builtins.some((name) => entry.module === 'wasm:' + name))
        return false;
      const key = entry.module + ' ' + entry.name;
      if (!functions.has(key))
        functions.set(key, resolves(entry));
      return functions.get(key);
    };
  }

  function compile(bytes, options) {
    let result;
    try {
      result = blWasmRewrite(bytes, options);
    } catch (e) {
      // Invalid? Then the browser's message
      if (!WebAssembly.validate(bytes, options)) {
        try {
          new WebAssembly.Module(bytes, options);
        } catch (compileError) {
          return error(compileError);
        }
      }
      return [2, 'CompileError', 'browser-lite: ' + e.message];
    }
    const { info } = result;
    // The rewrite replaces memory imports. The original must still reject a
    // memory in the namespace reserved for string constants.
    if (options && info.imports.some((entry) => entry.kind === 'memory' && entry.module === options.importedStringConstants))
      new WebAssembly.Module(bytes, options);
    const module = new WebAssembly.Module(result.bytes, options);
    if (options) {
      const resolved = hostImports(options);
      info.imports = info.imports.filter((entry) => !resolved(entry));
    }
    return [0, { module, info }, JSON.stringify(info)];
  }

  // memoryIds: one page memory per memory of the module
  function instantiate(state, compiled, memoryIds, imports) {
    const { module, info } = compiled;
    const object = Object.create(null);
    info.imports.forEach((entry, i) => {
      if (entry.kind === 'memory')
        return;
      let value = imports[i];
      if (entry.kind === 'function' && value instanceof GuestRef) {
        const token = value;
        value = (...args) => callGuest(token, args);
      }
      (object[entry.module] || (object[entry.module] = Object.create(null)))[entry.name] = value;
    });
    if (info.rewritten) {
      const bl = { memory: wasmMemory };
      memoryIds.forEach((id, k) => {
        // The ids come from the page: only memories of the own realm
        const memory = memories.get(id);
        if (!memory || memory.realm !== state.realm)
          throw new Error('Memory is missing');
        Object.assign(bl, { ['grow' + k]: memory.grow, ['base' + k]: memory.base, ['bytes' + k]: memory.bytes, ['pages' + k]: memory.pages });
      });
      object[info.memoryModule] = bl;
    }
    const instance = new WebAssembly.Instance(module, object);
    if (info.rewritten)
      instance.exports.__bl_init();
    const exports = [];
    for (const entry of info.exports) {
      if (entry.kind !== 'memory')
        exports.push(instance.exports[entry.name]);
    }
    if (info.rewritten)
      retainMemories(state, instance, info, memoryIds, imports, exports);
    return [0, instance, ...exports];
  }

  function valueOf(results) {
    if (results === undefined)
      return [];
    if (Array.isArray(results))
      return results;
    return [results];
  }

  // ------------------------------------------------------------ Commands

  const ops = {
    1: ([bytes, options]) => compile(bytes, options && JSON.parse(options)),
    2: ([compiled, ...values], state) => {
      const count = compiled.info.memories.length;
      return instantiate(state, compiled, values.slice(0, count), values.slice(count));
    },
    3: ([fn, ...args]) => {
      // A guest callback can collect wrappers while the WASM call is still running.
      const owner = directUsers.get(fn);
      if (owner)
        owner.remaining++;
      try {
        return [0, ...valueOf(fn(...args))];
      } finally {
        if (owner)
          releaseUser(owner);
      }
    },
    6: ([element, address, initial, maximum, value]) => {
      // table64: limits as BigInt
      const limit = address === 'i64' ? BigInt : Number;
      const descriptor = { element, initial: limit(initial) };
      if (address === 'i64')
        descriptor.address = address;
      if (maximum !== undefined)
        descriptor.maximum = limit(maximum);
      return [0, value === undefined ? new WebAssembly.Table(descriptor) : new WebAssembly.Table(descriptor, value)];
    },
    7: ([table, index]) => [0, table.get(index)],
    8: ([table, index, value]) => (value === undefined ? table.set(index) : table.set(index, value), [0]),
    9: ([table, delta, value]) => [0, value === undefined ? table.grow(delta) : table.grow(delta, value)],
    10: ([table]) => [0, table.length],
    11: ([type, mutable, value]) => [0, value === undefined ? new WebAssembly.Global({ value: type, mutable }) : new WebAssembly.Global({ value: type, mutable }, value)],
    12: ([global]) => [0, global.value],
    13: ([global, value]) => (global.value = value, [0]),
    14: ([params]) => [0, new WebAssembly.Tag({ parameters: JSON.parse(params) })],
    15: ([tag, ...values]) => [0, new WebAssembly.Exception(tag, values)],
    16: ([exception, tag]) => [0, exception.is(tag)],
    17: ([exception, tag, index]) => [0, exception.getArg(tag, index)],
    18: ([id], state) => (release(state, id), [0]),
    19: ([bytes, options]) => [0, WebAssembly.validate(bytes, options && JSON.parse(options)) && supported(bytes)],
    // Type of a global/table (for the page's API)
    20: ([object]) => [0, object instanceof WebAssembly.Table ? 'table' : object instanceof WebAssembly.Global ? 'global' : typeof object],
    21: () => [0, WebAssembly.JSTag],
  };

  // Call from C++: run the command, write the result to out
  function dispatch(realm, op, argsPtr, count, outPtr, cap) {
    const state = realmState(realm);
    let result;
    try {
      result = ops[op](read(argsPtr, count, state, op === 3), state);
    } catch (e) {
      result = error(e);
    }
    if (result.length > cap)
      result = [2, 'RangeError', 'too many results'];
    return write(outPtr, result, state, cap);
  }

  return { dispatch, memoryCreate, memoryUpdate, releaseRealm, clearStrings };
})();
