# JIT to WebAssembly

JSC runs the C loop interpreter (`ENABLE_JIT=OFF`): plain JS is 20 to 40 times slower than in V8,
about 55 cycles per bytecode, and neither a tail-call interpreter nor more inline caches change
that (#321). The JIT compiles hot JSC bytecode into WebAssembly at runtime, in the thread of the
VM. On by default (#324), `BL_JIT=0` turns it off.

## Shape

A baseline JIT like JSC's own: one WASM function per hot `CodeBlock`, every virtual register in
its slot of the call frame (tag and payload in linear memory), so the frames look exactly like
the interpreter's. The function has no dispatch and no operand decoding; the fast paths of the
interpreter are inlined (int32 arithmetic, comparisons, branches, property access through the
`CodeBlock`'s metadata), everything else calls the interpreter's slow paths
(`llint_slow_path_*`, `slow_path_*`) through the function table. Metadata is read at run time,
never baked into the code (the GC resets inline caches).

- **Control flow**: the basic blocks of the bytecode are WASM blocks nested in one loop with a
  `br_table` at its head. The code of block i sits after the end of the i-th of them, so a jump
  forward is a branch out to the end of its target's block and only a jump back goes through
  the `br_table`. A `switch` on numbers is all in WASM (#676): an int32 or a double of an int32's
  value (an obfuscated VM's dispatch) goes to its case, -0 to case 0, every other value (NaN,
  other doubles, no number) to the default like in the interpreter. A dense table (a range up to
  1000) takes a `br_table` of its own, a sparse one (a list of value and offset pairs, which the
  bytecode generator makes for wider ranges) a compare chain of up to 8 cases or a binary search
  over its values, constants of the `UnlinkedCodeBlock`. Before, a sparse table, NaN and other
  values called `llint_slow_path_switch_imm`, which searched the list linearly, and the site then
  compared the returned target with each of its targets in turn. A `switch` on strings whose
  cases are all atoms (the identifiers of the bytecode generator) takes a value that is no string
  to the default and an atom to the case of the same pointer, else to the default, by the same
  search over the atoms' addresses (#686); ropes and strings that are no atoms, and switches on
  characters, still ask C++ for the target, whose block the same search over the targets'
  offsets finds.
- **Install**: the compiler writes a module that imports the engine's memory and function table,
  an immutable global `ctx` and the helper functions it calls from the thread's runtime module
  (below), and the module holds no address of its `CodeBlock` (#669): what
  belongs to it is in a context the JIT allocates per compiled `CodeBlock` (the `CodeBlock`, the
  bases of its metadata and its constant registers, its first instruction, the global object with
  its lexical environment, the watchpoint sets and array structures the fast paths read, then its
  call sites and the sites of its reads by name). The function reads `ctx` into a local at its
  entry, with the base of the metadata, and passes it to the helpers that read it. A cell constant
  is loaded from the constant registers (numbers, booleans, undefined and null stay immediates),
  an instruction's address is its bytecode offset from the context's first instruction, and only
  addresses of the VM, of the thread and static ones stay in the code (the callee table's storage
  keeps one address per thread). So `CodeBlock`s of the same code whose compiles write the same
  bytes share one `WebAssembly.Module`: the same script in another frame or document, the builtins
  of another realm, the `CodeBlock` that replaces one thrown away. The compiler still runs for
  every `CodeBlock` (it fills the context and decides by that `CodeBlock`'s profiles); a map of the
  thread finds the module by a hash of the bytes, confirmed by comparing them, so Firefox and
  Safari, which cache no modules, share too. Only a module not there is compiled, synchronously in
  the thread (`new WebAssembly.Module`, about 0.1 ms for a small one); every `CodeBlock` gets its
  own `WebAssembly.Instance` with its context and its own slot of the thread's table (tables are
  per thread), and a map of the thread keeps the slot and the context by `CodeBlock`. A module
  found serves its optimized code at once, without Liftoff first. It lives while one of its
  `CodeBlock`s does, and after that among the last released modules up to 4 MB of their bytes
  (V8 keeps about twice that in machine code), for the next document of a site or code compiled
  again. The code still follows the profiles and caches its compile saw (array modes, scope
  types, the shapes of reads by name): other profiles write other bytes, which miss the map, never
  wrong ones.
- **Entry**: the compiled function is `(cfr, block) -> status` and starts at a basic block.
  The callee table counts live compiled blocks in 2048 buckets by `CodeBlock`
  address. At a zero count `slow_path_enter` skips the executable lookup and
  the compiled code map. Collisions only cause an extra lookup. Counts change
  on successful install and release, independently of the callee table's GC
  epoch (#1232). For a hit `slow_path_enter` runs the function from the first block and hands the C loop an `op_ret` of the `this`
  slot, where compiled code leaves the return value. A hot loop (`llint_loop_osr`) compiles the
  function and runs the rest of the call from the block after its `op_loop_hint`, then points the
  frame's bytecode offset (which the C loop reloads) at that `op_ret`.
- **Loops call again**: V8 compiles WebAssembly in two tiers, Liftoff first and the optimized code
  in the background, and a running function keeps the code it was called with (no on-stack
  replacement for WebAssembly). A loop entered once, like an obfuscated VM's dispatch or a proof
  of work, ran to its end in Liftoff, about 2.5x slower. At every `op_loop_hint` the function
  counts down from 10000 and at 0 returns 2 plus the block after it, and `runCompiled` calls it
  again from there (the frame holds every value), so the next call takes the optimized code
  once it is ready (`tests/jsc/jit-tierup.js`: one long call 2.3 to 2.9x the time of many short
  ones before, 0.9 to 1.3x now).
- **Tier-up**: the interpreter's counters with the JIT off (`llint_replace` at returns,
  `llint_loop_osr` at loops) call the compiler instead of giving up, after 64 firings plus one
  per 6 bytes of bytecode, at most 512 (one is about 50 calls or 500 loop iterations; #566,
  #630). A compile costs in proportion to the code: the module is 8 to 20 times the bytecode and
  V8 compiles it with Liftoff on the engine thread at its first call (in the engine about 4 ms
  for 25 KB, 0.35 ms of that our compiler), and code fresh from Liftoff runs little faster than
  the interpreter, so a function compiles once it ran long enough to pay that back. A small
  function's compile costs about 0.35 ms whatever its size (our compiler 0.1, V8's
  `new WebAssembly.Module` 0.2, the instance 0.05, Liftoff's at its first call on top; `BL_JIT=2`
  logs it for every compile), yet a base of 16 fires instead of 64 measured slower on routes
  (#674, Measured); `BL_JIT_WARMUP_BASE` sets the base for A/B runs. The counter
  belongs to the `UnlinkedCodeBlock`, which all `CodeBlock`s of the same code share (the same
  script in other frames, the builtins of every global object, the one that replaces a
  `CodeBlock` thrown away), so it keeps firing after a compile instead of stopping for good, which
  had kept all of them interpreted. The JIT counts the firings by `UnlinkedCodeBlock` too: a full
  GC throws away a `CodeBlock` that is not compiled and older than 5 s, and counted by
  `CodeBlock` a large function started its warm-up again at every GC (#630). Code that compiled
  before (by the hash of its script's text, its range in it and its kind) also starts warm
  in another `UnlinkedCodeBlock` of it, such as a new document's copy (#669). Once warm, the
  shared counter can fire on the first call of a fresh `CodeBlock`. The JIT waits for a second
  fire on that block before compiling it (#1040). The first fire and the calls from compiled
  code toward the next fire belong to that block until it goes away (#1042). The entries of
  the shared warm-up map age in
  fires of the thread instead of a clock read at every fire (the host's `performance.now()`, about
  0.7 us in a worker of Chromium), and once the map has 4096 entries those not fired among the
  last 65536 fires go; the next pruning waits until the map doubled. Before, while more than 4096
  functions had fired within a minute, every fire went through the whole map (#632).
  A fire counts calls and iterations, not the time they take: the large functions of an
  obfuscated VM run a whole instruction of the VM per iteration and fired every 100 to 150 ms, so
  their 512 fires took up to 45 s. A function from 2688 bytes of bytecode (where the warm-up
  reaches its maximum with the default base) therefore also compiles once its time in the
  interpreter is 30 times the estimated cost of its compile (about 0.3 us per byte of bytecode, at least 100 ms in all) (#654). That
  time is sampled: while such a function warms up, the JIT asks the embedder for a safepoint of
  the running script 5 ms later (`EngineLoop.cpp`, through the trap of `requestSafepointAfter`)
  and credits the time to the interpreted function on top there, or to its caller when the
  safepoint is the entry of a function, which ran nothing yet; the next sample follows while the
  interpreter runs. The `jsc` shell has no embedder and counts only fires.
  A function that compiled code calls while it is not compiled (an obfuscated VM's handlers, each
  a function of its own, called from the VM's compiled dispatch) also gets a fire for every 8 such
  calls to that copy (#680, #1042, `BL_JIT_CALLEE_CREDIT` sets the number for A/B runs, 0 turns it off). It reaches
  its warm-up after about a seventh of the calls (a handler of 2 KB after about 3000 instead of
  20000), where Turnstile's handlers had run up to 17000 times through a VM entry each. A large
  function still compiles by its sampled time too, whichever comes first. A smaller number (4 or
  2 calls) left less interpreted code on routes but cost more compiles than it saved (Measured).
  A compile first checks that the heap has room for it (1 MB and 40 bytes per byte of bytecode,
  allocated and freed again): a failed allocation of the compiler ends the process, so with the
  heap about full the function stays interpreted, where the script gets its RangeError for
  memory, and compiles at a later fire (#672).
- **Code size**: the fast paths of property access by id, element and keyed access, scope
  access (`resolve_scope`, `get_from_scope`, `put_to_scope`) and `Math.imul` are helper functions
  (in the runtime module below since #673) that every site of the instruction calls with its
  operands' values, the metadata and the destination's address, and a slow path is called
  through one helper (#630). Inline at every site they made a module 25 to 40 times the
  bytecode, now 8 to 20 times: an obfuscated VM of 50 KB of bytecode was 1.6 MB of WASM, about
  3 MB of machine code, and ran little faster than the interpreter, its code too large for the processor's instruction caches
  (`perf stat` on the engine thread: 0.58 instructions per cycle against the interpreter's 1.22,
  24 % of instruction fetches missed the L1 cache, 23 % of the cycles waited for them). Scope
  access is inline for the type its metadata had when the function compiled, like JSC's baseline
  JIT before it shared its code: a closure variable that the bytecode generator or linking
  resolved (`ResolvedClosureVar`, `ClosureVar`, for good) through its scope's chain at the linked
  depth and offset, without a check; a global variable, global `let` or property of the global
  object behind a check that the metadata still has that type (and its cache: the epoch of the
  global lexical bindings, the global object's structure, the kind of offset), else the slow
  path. Only unresolved names change their type after their first runs: those keep the module's
  function, which dispatches on the type. The types with var injection checks (a function
  inside or below a sloppy `eval`, or a script after one) take the same paths while the realm's
  var injection watchpoint, read at run time from the context, is not invalidated; once an
  `eval` added a `var` they go to C++ like in the interpreter (#686). A free variable of a function is such a closure
  variable or a global, so an obfuscated VM reads its state and calls its top-level functions this
  way; the call of the module's function for every one was 13 to 15 % of the engine thread in
  Turnstile's challenge (#646). A closure variable is also written inline (with the write
  barrier) when its write fires no watchpoint: none, or one already invalidated, which stays so;
  an obfuscated VM's handlers move its program counter in their interpreter's closure for nearly
  every instruction (#655). Arithmetic, bit operations,
  comparisons, equality and conditional jumps keep only their int32 path inline (and `if`, `!` and
  `&&` that of booleans and int32) where their profile saw no double (below, #690); doubles,
  ToInt32, cells and the slow path are one helper per opcode, called with the frame, the
  instruction and the operands' values, which returns whether the instruction threw or jumped. A constant operand's tag check is left out.
  Inline, `if (s) t = u` was about 260 bytes of WASM, `s = s ^ c` about 230, now about 75 and 90
  (`tests/jsc/jit-size.js` checks both). Reads by name whose site was warm when its function
  compiled check that case inline before they call the helper (below), about 40 bytes
  more per read: `s = o.p` about 120 bytes instead of 77 (`jit-size.js` checks at most 137). The call of
  the helper passes only the frame and the site's `GetByIdSite`, which holds the
  operands (base and destination register, metadata, name, instruction), so a read that was cold
  or megamorphic at the compile takes 24 bytes instead of 75. A write that replaced a property leaves out the code of
  transitions: `o.p = s` 179 bytes instead of 369.
- **Register cache** (#666): within a basic block, compiled code keeps the tag and the payload of a
  register in WASM locals of a pool (up to 32, added as a function needs them) where later
  instructions of the block read it again, instead of loading it from the frame at every read.
  JSC's own analysis of what each bytecode reads and writes (`BytecodeUseDef`) tells which
  registers the rest of the block reads: a register it reads again is loaded once, at the start of
  the instruction that first reads it (the load is moved there, so it runs on every path of that
  instruction); a register an instruction writes and a later one reads keeps the stored value, and
  where the instruction has branches (an int32 path and its out-of-line function, an inline cache
  hit and the helper) every branch sets the same two locals, the slow ones by loading
  the register again after their call. Stores still write the frame, always: the frame is the
  truth, at every safepoint every value is in its register (#60), and frames look exactly like the
  interpreter's (stores deferred to where the frame is read gained nothing in the engine, #682,
  Measured). A value in a local holds only within the WASM block, loop or branch where its
  local was set (`FunctionBody::scope`), and it is dropped at every basic block's start (jumps,
  loop heads, exception handlers, entries), at every store of the register, when its address goes
  to a helper, when a WASM loop starts and after every call of the instruction
  (slow paths, the helpers, callees, the trap check) for the registers that call may
  write: what the bytecode defines, for a call also the callee's frame from its `argv` down (its
  header, `this` and arguments overlap the caller's registers, a callee may write its
  parameters), and every register for varargs calls, eval, iterators, arguments objects, traps,
  `catch` and the generic slow paths. JS code that a slow path runs (getters, `valueOf`, proxies)
  cannot write the caller's registers otherwise: sloppy `arguments` objects keep their own copy of
  the arguments (`get_from_arguments`), eval and `with` move variables into scope objects, and
  generators save their registers through scope access and resume at a block start. Known tags:
  a store of an int32, a boolean or a cell (a scope, an object after a type check), a constant
  moved and the result of a comparison (a boolean on every path) record the tag, so later reads
  of it take the constant, arithmetic and `if` leave out the tag check, and bit operations and
  comparisons of two known int32 need no out-of-line call at all. Known doubles (#690): an
  instruction whose operands are both known numbers, one of them no int32 (a constant double, a
  known double), has only its f64 path, and its result stays in an f64 local of a second pool (up
  to 8, the least recently used one taken for a new value, never one the instruction reads), so
  later arithmetic, bit operations and comparisons of the block read it from there and compare
  with `f64.lt` and the like, without a tag check or an out-of-line call. `BL_JIT=4` compiles without the cache (and logs like 2), for A/B runs and bisects.
- **Branch hints**: the module has a section of branch hints (the custom section
  `metadata.code.branch_hint` of the WebAssembly standard; a browser without them ignores it). The
  slow path after a fast path missed, the exits at an exception, the trap checks and the double
  and overflow side of int32 arithmetic and comparisons are marked unlikely, so V8's optimizing
  compiler puts their code behind the rest of the function and the code that runs stays dense in
  the instruction cache, which a phone has less of (#643). Equality, bit operations and
  conditions take their out-of-line side often (strings, objects, uint32 values above 2^31) and
  get no hint. `tests/jsc/jit-branch-hints.mjs` checks the section: V8 drops all of it when one
  entry is wrong.
- **Fast paths**: the interpreter's, reading its caches at run time: int32 and double arithmetic
  and comparisons, equality, property access (own, prototype, array length, unset, transitions;
  reads of own properties also from the last 4 structures of the site, until the next GC, looked
  up in C++ after the inline cache missed),
  array elements (int32, double, contiguous, array storage), scopes (closure, global), `switch`.
  An element read or write whose site's array profile saw only int32 and contiguous butterflies
  within bounds (an obfuscated VM's stack, registers and operands) is inline, like JSC's baseline
  JIT for its array mode: within the public length, into an int32 butterfly only an int32, with
  the write barrier; after a miss the site calls the helper (#646). A site that saw double
  butterflies, alone or with int32 and contiguous ones (an array of numbers starts as int32), reads
  and writes them inline too (#678): a read that is no hole (NaN) stores the double as the
  interpreter does, a write takes a number but NaN (an int32 as a double) without a write barrier;
  NaN, other values, copy-on-write butterflies and everything out of bounds go to the helper,
  which converts the array as before. The helper reads primitive strings too (#678), which before
  went through the interpreter's slow path in C++: a character of a string or a substring at an
  int32 index within its length as the VM's string of that character up to 0xFF (all made when
  the VM starts), `length` with the atom as the key (C++ makes the atom of a key with its text),
  and any other name but an index from the megamorphic cache's entry for the realm's
  String.prototype (its address in the context): an obfuscated script reads its string methods
  as `s[name]`, 59 % of the element reads that reached C++ in Turnstile's challenge (`charCodeAt`
  and `length`). A getter there, or a proxy or another object that answers by its own lookup on
  the chain, takes the interpreter's slow path, which gives it the string as this. `BL_JIT=2`
  logs why element reads and writes reach C++, by kind of base and key, at every power of two
  from 1024 counted, and counts every entry of compiled code into an out-of-line function or a
  C++ slow path (the slow path call, an out-of-line function's own C++ call, the C++ of `getById`
  and `putById`) by opcode, the kinds of its first two operands (int32, double, atom, string,
  rope, substring, the cell's type and so on) and a detail (the resolve type, the cache's mode,
  the indexing type, two strings of the same length), with the most common keys of keyed misses
  (#686): the list says which path pays off next. Its count call makes the out-of-line functions
  of `BL_JIT=2` about 18 bytes larger. The C++ counters are `NEVER_INLINE` behind a check of the
  level at their call: inlined into `getByIdFromCompiledCode` and the other slow paths (an early
  return inside) they made those paths slower also without `BL_JIT=2`, Gameboy 2 % more
  instructions in the `jsc` shell.
  A hole or an index past the end of an array of one of the realm's original array structures
  (int32, double, contiguous and their copy-on-write forms) reads `undefined` in WASM while the
  realm's watchpoint that its array prototype chain is sane (no indexed property on
  Array.prototype or Object.prototype) holds and it has no bad time; both are read at run time
  from the context (#686). Negative indices (names), foreign arrays and everything after an
  indexed property reached a prototype go to C++. `a["length"]` of a `JSArray` with a butterfly is
  its public length in WASM.
  Reads and writes with a string key (`o[key]`, which an obfuscated VM's handlers do for every
  property access of its program, so one site sees every key and shape) go through JSC's own
  megamorphic cache of the VM, which this build had but did not use: entries by structure and key
  for an own or prototype data property, its absence, a replacement and a transition, emptied by
  every GC and every change of a prototype chain (its epoch). A helper
  looks the key up there in WASM (a string that is no rope: its atom); a transition that needs a
  larger butterfly (the 7th key added to `{}`, then the 11th, the 19th ...) calls
  `putReallocatingFromCompiledCode`, which does what JSC's `operationPutByMegamorphicReallocating`
  does (the base's structure and the epoch checked again, the larger out-of-line storage
  allocated, the structure nuked, the butterfly set, the value stored, the new structure set, with
  the write barriers) instead of the generic slow path (#676); allocating only requests a GC,
  which runs at the next safepoint. Writes by name (`put_by_id`) use the same entries (#679,
  below). A write goes by the key along the prototype chain, like
  `JSObject::putInlineSlow` finds it (#676): the base's own writable data property, or a key no
  object of the chain has, is written and cached; accessors, read-only, custom and builtin
  properties of the key, static properties not reified yet and objects with their own prototype
  or (but the base) put take `putInlineSlow`, other keys do not matter. Before, like JSC's
  `putByValMegamorphic`, any accessor or read-only property in the chain sent every write to the
  objects of a class with a getter through `putInlineSlow` (3.1 to 4.9 % of the second phase of
  Turnstile's challenge). A write that shadows a writable data property of a prototype is not
  cached: freezing that prototype moves no epoch, and the cached write had gone on adding the
  property after `Object.freeze` (since #604). The
  slow path fills it like JSC's JITs (`getByValMegamorphic`, `putByValMegamorphic`), atomizing
  the key first so the next access finds it; `length` (but a typed array's), `name`, `prototype`,
  `__proto__`, index keys and objects with their own lookup stay with the interpreter's slow path
  (#604). Getters go into that cache too, an own or prototype accessor like a data property: the
  WASM lookup leaves them to C++, which calls the getter in a frame above the caller's registers
  like a call of compiled code (a compiled or host getter such as a typed array's `length` through
  the callee table like `compiledCall`, #680, the rest through `callInFrame`) instead of the VM
  entry of `GetterSetter::callGetter`. Since #689 the WASM lookup (`keyedLoad`,
  `megamorphicGetById`) calls them itself through the runtime's `callGetter`: a compiled getter in
  the callee table at its call entry in that frame (`this` its only argument, the caller's
  bytecode offset in the caller's frame, at most one parameter, shallow nesting, room in the C
  loop's stack), a host getter through `compiledCallHost`; other getters and anything refused
  still go to C++, which writes the frame again. The getter's frame lies below the caller's stack
  pointer, so C++ moves the pointer below it before anything that may allocate: an allocation
  clears the C loop's stack below the pointer (`CLoopStack::sanitizeStack`), which had cleared
  `this` of a getter that the call compiled while the compile allocated (the JIT's own Math or
  String objects), and that getter saw the number 0 as `this`. A `get_by_id` or `get_length` whose interpreter cache missed (it takes
  only data properties) caches a getter there after the interpreter's slow path read it, and
  looks it up there first; a site whose misses found no getter 4 times stops looking (#646).
  A typed array's `length` needs no call (#688): where the entry that `keyedLoad` or
  `megamorphicGetById` found holds a getter that is a `JSFunction` of JSC's static host function
  `typedArrayViewProtoGetterFuncLength` and the base is a typed array (no DataView) of a fixed
  length (no resizable or growable buffer), the value is its `m_length`, an int32 or above
  INT32_MAX a double, which is what that getter returns (a detached view's is 0). The getter comes
  from the property the lookup found, so another getter on Uint8Array.prototype or
  %TypedArray%.prototype (which moves the epoch), another host function there (`byteLength`'s), an
  own property of the instance (another structure) and a receiver that is no typed array (the
  getter throws) still take C++. `keyedLoad` returns the address of the value, so the length goes
  through a slot of the thread that its caller reads right after the return.
  A `get_by_id` whose interpreter cache is full (two own properties, patch 0179, or a prototype's
  property or an absence) and still misses reads through that cache as well: after the
  interpreter's cache the `getById` helper calls `megamorphicGetById`, which looks
  the name up there in WASM (in `getById` itself it made every read by name 5 to 8 % slower),
  and the miss in C++ fills it (`getMegamorphic`) instead of replacing the interpreter's cache at every new
  shape. React's reads of `props`, elements and fibers of many shapes took the interpreter's slow
  path for every read before (#656). So does a site whose cache gave up (#705): the interpreter tries
  to cache a prototype's property or an absence once (`hitCountForLLIntCaching`) and never again
  after an own property, a collection that took the cached structure or a change on the prototype
  chain emptied its cache, so a site like `options.customMerge` or `Object.hasOwnProperty` walked
  the chain in C++ for every read. Such a miss of a name the object does not have itself now fills
  the megamorphic cache (`readsMegamorphic`).
  The getter of a DOM attribute (`tagName`, `nodeType`, `parentElement`: a `CustomGetterSetter` on a
  prototype, two thirds of the reads by name that reached C++ on 20min.ch) has an entry like a data
  property too (#705), made after the class of the base passed the attribute's check, which its
  structure decides; `callCustomGetter` of the runtime calls the host function with the base and the
  realm of the prototype, as `PropertySlot::customGetter` does. A wrong `this` (a TypeError) and a
  `CustomValue` get no entry, a primitive's read calls none. Every reader of the load entries checks
  the type of the cell it finds (`GetterSetter`, `CustomGetterSetter`).
  A string key that names an index (`Object.keys` gives the names of elements, a map has ids) means
  the element and never has an entry: after the lookup missed, `keyIndex` parses up to nine digits
  without a leading zero and `keyedLoad`, `keyedStore` and `inByVal` ask `getByVal`, `putByVal` and
  `inByVal` for the int32 (#705). Those calls are the last thing the lookups do: made by `getByVal`
  itself after a miss, its operands had to outlive the lookup, which made every hit 10 % slower.
  A `put_by_id` whose interpreter cache misses goes the same way (#679): the runtime's `putById`
  checks the interpreter's cache (a replacement, or a transition without a new butterfly whose
  prototype chain still matches), then `megamorphicPutById` looks the name up among the store
  entries of the megamorphic cache in WASM (the code of `keyedStore` with the name's uid from the
  site's record instead of a string key): a replacement, a transition, one that needs a larger
  butterfly through `putReallocatingFromCompiledCode`. A miss calls `putByIdFromCompiledCode`,
  which runs the interpreter's slow path unchanged and then fills the megamorphic cache by the
  rules of keyed writes (`plainWrite`: the base's own writable data property or a name no object of
  the chain has, no exotic object, not `__proto__`) where the interpreter's cache cannot hold the
  write: at a site that held another structure (its one entry was replaced at every miss, like
  Splay's nodes, whose `left` and `right` come in either order) and for a transition that needs a
  larger butterfly (the 7th name added to `{}`, the 11th, the 19th, which the interpreter never
  caches). A write that shadows a prototype's property stays with the interpreter's cache, whose
  transition checks the prototype chain: freezing the prototype moves no epoch of the megamorphic
  cache. A direct put (an object literal) takes the same rule, so an entry serves both kinds, and
  a site whose misses found nothing to cache 4 times in a row stops looking. Before, every such
  write took `llint_slow_path_put_by_id`: 15 % of Splay and 10 % of TypeScript.
- **Proxies**: a read or write of a proxy by name, key or index (`getFromProxy`, `putToProxy`) does
  in C++ what `ProxyObject` does and calls the `get` or `set` trap in a frame above the caller's
  registers (`callAboveRegisters`), like a getter, so a compiled trap runs without a VM entry
  (#1025). For a named property, reuse its JS string from 64 slots per VM,
  indexed by the atom hash and checked by atom identity. The callee table
  clears these non-owning pointers at both GC boundaries (#1311). An index
  uses the numeric string cache. A keyed access already has its JS value.
  `key in proxy` calls the `has` trap the same way (`hasInProxy`). `proxyTrap` finds these three
  traps in the megamorphic cache by the handler's structure, so all proxies whose handlers are
  instances of one class share it (#1331). The other traps go through `ProxyObject`.
- **Property access inline** (`get_by_id`, `get_length`, `put_by_id`): a site whose interpreter
  cache was filled when its function compiled checks that case at the site, like JSC's baseline
  JIT, instead of calling the `getById` helper for every read (a third of Richards' time and a
  fifth of DeltaBlue's was that function, #665). The base is a cell and the cache, read at run
  time (never baked, so a GC's reset, a watchpoint's and the interpreter's repatching stay
  visible), still has the mode, structure and offset it had then; the value is loaded from the
  address that offset gives, a constant from the object or below its butterfly (a prototype's
  property from the cache's `cachedSlot`). A site of two shapes (patch 0179) checks its second one
  too. An array's length needs no cache: a `JSArray` with a butterfly and a public length up to
  INT32_MAX. A write that replaced a property checks the structure, that no transition was cached
  since and the offset, and stores after the write barrier; sites of transitions keep their code.
  A miss calls the helper as before (second structure, megamorphic cache, getters, C++; for a
  write `putById`, #679), and a site that was cold, unset or megamorphic at the compile only
  calls it. No call in the inline path, so no safepoint. A site whose check misses more than it hits stays so until its
  function compiles again.
- **Strict equality**: two values of different tags are strictly equal only as two numbers, so
  `x === undefined` or `x !== null` of an object is false in the out-of-line function without a
  call into C++; before it went to the slow path like any cell. The interpreter does the same in
  its assembly (patch 0185), and also takes the same cell and two strings that are no ropes and
  are the same text or two atoms without C++ (#656). Two other cells are strictly equal only as
  two strings or two BigInts, so two objects, symbols or cells of different types (a symbol and
  a string) compare there too; `==` of two symbols is their identity. An object against a
  primitive (its conversion may run code) and two BigInts stay with C++ (#663). Two strings that
  are no ropes compare in WASM at any length and of both widths (Fast paths, #676); only ropes
  and BigInts call `JSValue::strictEqual`. A value against a constant string (bytecode string
  constants are atoms) is decided at the site (#678): the same cell or the same atom equal,
  another tag, a cell that is no string, another atom or a string of another length (a rope's
  length is in the rope) unequal; a string made at run time of the same length compares with a
  constant of up to 16 characters of 8 bits word by word against the constant's characters in
  the code. Only ropes and 16-bit strings of the constant's length and longer constants call the
  out-of-line function. Two operands that are the same cell are strictly equal at the site too.
  More is decided at the site since #686: against `undefined`, `null` or a boolean only the tag
  and the payload count, so `x === undefined` never calls the out-of-line function; where the
  inline compare of two registers does not decide, two tags of which one is no number are
  unequal and so are two cells whose first is no string or BigInt (symbols, objects), and `==` of
  the same cell is true (no conversion runs), all before the call and on that side only, so the
  common case runs no more code.
  Two strings of two registers are decided there too since #688: two whose texts are atoms (an
  obfuscated VM's keys, which `o[key]` made atoms) by the pointers of their atoms, other strings
  and substrings by `stringEquals`, a function in each module that calls it (another length is
  unequal, the same characters equal, two 8-bit ones of up to 32 characters compare in words that
  may overlap: i64 words from the end, the first and last 4 or 2 bytes below 8). V8 inlines it
  only into small callers (it is 392 bytes; the budget of a caller is about a tenth more than its
  own size), so it costs a call within the module, not one into the runtime's.
  Only numbers of two tags, BigInts, ropes, 16-bit strings and strings of more than 32 characters
  call the function.
  `x == null` as a value (`eq_null`, `neq_null`) is decided at the site like the jump of it (#705):
  only a cell that masquerades as undefined (`document.all`) calls C++, before every one did.
- **Unsigned compares** (`below`, `beloweq`, `jbelow`, `jbeloweq`): the bytecode generator emits
  them for `(a >>> b) < (c >>> d)` and the like (asm.js and emscripten output, Octane's zlib),
  whose operands are the raw int32 bits of `>>>`; compiled code compares the payloads with
  `i32.lt_u` and `i32.le_u` like the interpreter, without a tag check or a slow path. Before, a
  function with one of them was not compiled at all (#663).
- **`instanceof`** on the interpreter's cached path in a helper: the constructor
  an object whose cached `Symbol.hasInstance` (the instruction's first cache, its modes like
  `get_by_id`'s; a hit is always a data property) is the global object's
  `Function.prototype[Symbol.hasInstance]` and whose structure implements the default, the value
  no object (false) or an object whose chain of stored prototypes reaches the cached `prototype`
  (true) or null (false) within 64 links. A miss, a constructor that is no object (TypeError), a
  custom `Symbol.hasInstance` (bound functions too), a `prototype` that is no object, an object in
  the chain that overrides `[[GetPrototypeOf]]` (a Proxy) or has a poly proto structure, and
  longer chains go to `llint_slow_path_instanceof` as before. No allocation and no call, so no
  safepoint. EarleyBoyer spent a third of its time in that slow path. JSC never ran the
  constructor of an `instanceof`'s metadata (it is not linked like a `get_by_id`'s), so its caches
  started with a hit count of 0 and never cached a prototype's property: `Symbol.hasInstance` of
  every function missed, in the interpreter too; patch 0187 links it (#663).
- **`typeof`** as a value in a helper: the VM's type strings of undefined, null,
  booleans, numbers, strings, symbols and BigInts, `function` for a `JSFunction` and an
  `InternalFunction`, `object` for every object whose class leaves `getCallData` alone (#704; only
  plain objects and arrays before), none masquerading as undefined; those and classes that may be
  callable (proxies, a few of WebCore) call `slow_path_typeof` (#663).
- **Array literals** (`new_array`, `new_array_buffer`) without a call into C++, like JSC's JITs
  make them: the array's cell and its butterfly bumped from the free lists of their allocators
  (from the current interval or the next one of the list, decoded with the list's secret like
  `FreeList::allocateWithCellSize` and JSC's JITs do, #685; at the list's end the slow path, which
  sweeps another block; never a call between the two), the structure of the indexing type that the
  site's allocation profile selects (its last array checked like `selectIndexingType`, which
  updates the profile in C++ when the array changed its type), the elements checked against that
  type (an int32 array takes only int32 values, a double array numbers but NaN, its hole) and the
  rest of the vector filled with holes; a literal of constants gets the constant's copy-on-write
  butterfly. Up to 32 elements and while the global object has no bad time; everything else is the
  slow path (#646).
  Objects of `{}` (`new_object`) and the `this` of a constructor (`create_this`) without a call
  into C++ either, like JSC's baseline JIT (#677): a cell from the free list of the allocation
  profile's allocator (as above, never a call between the two), the header of the profile's
  structure (its structure ID and the word of indexing type, type, flags and cell state), no
  butterfly and the inline storage up to the structure's capacity zeroed like `JSFinalObject`'s
  constructor. The profile is read at run time: a `new_object`'s is the `CodeBlock`'s metadata, a
  `create_this`'s the `FunctionRareData` of the callee (new.target, a `JSFunction`) when the
  site's cached callee is that function or the marker of many, and its profile has an allocator.
  The slow path makes the rare data and the profile, which a write of
  `prototype` clears; a poly proto structure has no allocator, nor does a host function's (bound
  functions), and new.target of another kind (a proxy) takes the slow path, which reads its
  `prototype`. A global object's bad time does not matter here: the slow path makes the object of
  the same structure. The object is stored right after the helper returns, before any call, and
  the destination's tag is known to be a cell. The scope of a closure's variables
  (`create_lexical_environment`, made at every call of a function whose variables a closure
  captures) the same way, like `JSLexicalEnvironment::create`: a cell from the allocator of the
  size its symbol table (a constant) asks for, the global object's activation structure, the next
  scope, the symbol table and every variable set to the initial value (undefined, or empty for a
  `let` before its declaration). Its constructor also tells the symbol table of the new scope,
  which records the first as the only one until a second invalidates that for good, for DFG and
  FTL, which this build does not have; a site takes this path only if that happened before its
  function compiled, else the slow path. The arguments object of a function that reads
  `arguments` and captures none of its parameters (`create_direct_arguments`, a
  `DirectArguments`) too (#679), like `DirectArguments::createByCopying`: its size is the frame's
  argument count or the number of parameters, whichever is more, so the helper takes the allocator
  of that size class from the subspace's table at run time like JSC's JITs for cells of a variable
  size; the realm's structure of arguments objects (in the context), the callee, length and
  capacity, no overrides and the frame's arguments copied. The unmapped arguments object of strict
  code and of functions with default, rest or destructured parameters
  (`create_cloned_arguments`, a `ClonedArguments`) too (#704), like
  `ClonedArguments::createWithInlineFrame`: the cell, a butterfly of the structure's out-of-line
  capacity and a contiguous vector of exactly the frame's arguments, `length` at its out-of-line
  place and the callee (the specials stay unmaterialized); a realm having a bad time (another
  structure) and sizes beyond the small cells go to C++.
  Closures (`new_func`, `new_func_exp`) the same way (#685), like the FTL makes them: a cell of
  JSFunction's allocator, the structure the global object gives functions of the executable's kind
  (arrow, strict or sloppy, with or without `prototype`, builtin; chosen at the compile and kept
  with the executable in a `FunctionSite` of the context), no butterfly, the scope operand and the
  executable. `JSFunction::create` also tells the executable's singleton watchpoint, which records
  the first closure until a second invalidates it for good, for the DFG and FTL only, which this
  build does not have: the compile invalidates it, and the site checks at run time that it is
  invalidated. Class constructors keep the slow path; generators and async functions have opcodes
  of their own. A function that a `set_function_name` names (computed keys of literals and
  classes) is named in WASM (`setFunctionName`, #704) when it is as its site's `new_func_exp` made
  it (the site's structure and executable, no rare data, no butterfly) and the name is a string:
  the interpreter's slow path names the first one, and where that was a single transition adding
  `name` (ReadOnly, DontEnum) to out-of-line storage, the site keeps the new structure, the
  storage's allocator and size and the place of `name`, valid for the callee table's epoch (no GC
  since, so the structure ID is still that structure). The helper then writes a `FunctionRareData`
  copied from the first one the thread's slow path made (a fresh one: no allocation profile, no
  watchpoints; its executable set), the storage with the key's string and the new structure, with
  the write barrier. Symbols, getters, setters and class constructors (whose names differ) take
  C++. Strings of `+` and
  of template literals (`strcat` of 2 or 3 operands) make their rope in WASM (`newRope`, #685):
  two or three strings (else the slow path, which runs `toString` with its side effects in order
  and throws for a symbol), empty ones left out like JSC's `RopeBuilder` (one left is the result
  itself), a sum beyond `JSString::MaxLength` to the slow path, which throws the RangeError, else
  a `JSRopeString` from the rope subspace's allocator with its fibers, length and the 8-bit flag
  of all of them, laid out as on 32 bits (checked by static asserts). `+` takes it after the
  numbers in a second out-of-line function (`StringAdd`), which only sites whose profile saw an
  operand that is no number call: the 36 bytes it adds cost V8's inlining of the function at sites
  of numbers (5.5 % more instructions in NavierStokes). Such a site calls `newRope` itself for two
  cells (#704), so the strings of an obfuscated VM's string building skip the out-of-line
  function. `length` of a string (a site whose cache
  the strings left empty inline, any other `get_length` and `get_by_id` of `length` in the
  `getById` helper) reads a rope's length from the rope, where it went to C++.
  Numbers by the profile (#690): `+`, `-`, `*`, `/` and the bit operations but `>>>` read their
  site's `BinaryArithProfile`; where it saw a number that is no int32, an inline path of two
  numbers follows the int32 one (f64 arithmetic stored as a double, ToInt32 of the bit operations
  inline), and only other values call the out-of-line function. At `+`, `-` and `*` sites where
  both nonconstant operands have only been doubles (#1192), check the tags and load both f64
  values from the frame. On a miss the shared helper keeps a mixed pair's result as a double
  and passes two int32 to the interpreter to box the result.
  `>>>` has no profile and takes the path of two numbers at every site (#704): its operands are
  the uint32 values of hashes, doubles above 2^31, and ToUint32 has the bits of ToInt32.
  `/` has no int32 path: where its
  profile saw numbers on both sides it divides two numbers inline and stores an int32 like the
  interpreter where both operands are int32 and the quotient is one (0 too, but not -0), else the
  double (the out-of-line function, which other values still call, had made an int32 of any integral
  quotient but 0, also of doubles, and a double of 0). `%` has its int32 path at the site and the one
  of two numbers out of line (#921): `x` minus `floor(x / y) * y` where that is exact, for `x` not below 0 and
  `y` a power of two (random number generators) or both integers below 2^52, else `fmod` in C++.
  Where int32 arithmetic is inline, overflow is stored as a double there too (`*` also -0).
  Other sites keep only their int32 path: `s = s + j` takes 117 bytes instead of 113 (the
  overflow), `d = d * h` at a site of doubles 125 instead of 155 (`jit-size.js` checks at most 118
  and 140).
  Beyond the interpreter, for hashing code (bot checks, fingerprinting, #424): bit operations
  and `~` also on doubles (ToInt32 inline, `i64.trunc_sat` below 2^63, so uint32 values above
  2^31 stay inline), `op_unsigned` (`x >>> 0`) and `>>>` with any result, elements of typed
  arrays (all but Float16, BigInt and resizable ones; a Uint32 above 2^31 and Float32 too, NaN
  made pure) read and written with the conversions of the spec, inline where the site's array
  profile saw only one typed array type within bounds (an obfuscated script's bytecode in a
  `Uint8Array`), else in the helper (#655).
  ToBoolean (`if`, `while`, `&&`, `!`) also of strings and doubles, where the interpreter takes
  only booleans (`!`) or booleans, int32, undefined, null and objects: a string is false only
  as the VM's empty string, which every empty string is (JSC's own JITs rely on that too), a
  double unless it is 0, -0 or NaN (#502). Equality of two strings that are no ropes: the same
  text or two atoms compare as pointers, another length is unequal, and the characters of two
  strings of equal length compare in WASM (strings an obfuscated VM decodes at run time against
  its atoms, #646): since #676 at any length, two 8-bit or two 16-bit strings in i64 words, an
  8-bit one against a 16-bit one character by character (before only two 8-bit strings of up to
  64 characters). Ropes go to C++, which resolves them (an allocation).
  The VM operations of for-in, `in`, `typeof` compares, `this` and own element definitions run in
  helpers of the runtime module, called with the site's operands, without a call or an allocation
  (#691), and take the interpreter's slow path for the rest. `enumerator_next` like JSC's baseline
  JIT: in the enumerator's own structure mode the next of its cached names while the base keeps
  the enumerator's structure, an index of an int32, double or contiguous butterfly within its
  public length that is no hole (of an array or a plain object) with its name from the VM's
  numeric strings (below 1024; the C++ after a miss fills that entry, which a GC empties), the
  end of the names as the sentinel; `enumerator_get_by_val` the property at the name's offset
  (inline, then out of line) while the structure matches, an index through the element read's
  helper. `in` by value: an int32 index of an array or plain object within its public length that
  is no hole is true, a hole or an index past the end of an array of the realm's original
  structures false while its array prototype chain is sane and it has no bad time (of a plain object
  whose prototype is the realm's Object.prototype too, #705), a string key, and the name of
  `"name" in object` (`in_by_id`, the helper `inById`, #705),
  through the megamorphic cache's entry of reads (structure, atom, epoch; a holder or none), which
  `hasMegamorphic` fills by the rules of reads (no index, `length`, `name`, `prototype` or
  `__proto__`, objects with their own lookup and proxies uncached). JSC keeps entries of their own
  for `in`, a fourth as many: deepmerge asks an empty object for every name of a theme, and they
  evicted each other (#705). `is_callable`,
  `typeof_is_object` and `typeof_is_function` by one type class of the value (`typeClass`):
  primitives, `null`, objects, functions and internal functions are known, objects that
  masquerade as undefined (`document.all`) and those with their own call data (callable proxies,
  host objects) go to C++. `to_this` keeps every object that is no scope (JSC's range of scope
  types, the global object among them) in sloppy and strict code alike. `put_by_val_direct` (array
  literals after a hole or a spread, the builtins' `@putByValDirect`, computed keys) like the fast
  path of `JSObject::putDirectIndex`: an int32 index within the vector of a writable int32
  (an int32), double (a number but NaN) or contiguous butterfly, holes and indices past the public
  length too (which then grows), with the write barrier; conversions, copy-on-write butterflies
  and array storage (frozen, sealed, non-extensible arrays and those of a read-only `length`) go
  to C++. A string or symbol key of an object (computed keys of literals, class fields) takes a
  transition entry of the VM's megamorphic cache for writes (`keyedDefine`, #704): such an entry
  adds a property that no object of the chain had, which a definition adds the same way; a
  replacement (its attributes stay, which a definition would change or reject) and everything
  else go to C++, which after the interpreter's slow path enters such a definition's transition
  like a write's (`putByValDirectFromCompiledCode`: only where a write of the key would add it
  too, so the entry holds for writes).
  A keyed site whose array profile saw objects without indexed properties (an obfuscated VM's
  `A[e[1511]]`: one site, one object, one key) keeps the last own data property that `keyedLoad`
  found or `keyedStore` replaced through the megamorphic cache (#695): the structure ID, the
  key's uid, the property's place (from the cell or below the butterfly) and the callee table's
  epoch, which every GC moves (only after one can a structure ID or a uid be another's). The site
  checks the base's structure, then the key's string or symbol against it inline and reads or
  writes the value without a call (a write with the barrier); anything else calls the helper,
  which fills the site, at most 16 times per epoch (a site of many objects or keys then pays only
  the structure check). The megamorphic cache's own epoch also moves with changes of prototype
  chains, which an own data property does not depend on: a structure that gains, loses or
  changes a property is another structure, and uncacheable dictionaries, which change in place,
  never enter the megamorphic cache. A key that is a string made at run time takes the atom of
  its text where one exists (`AtomStringImpl::lookUp`, no allocation; none means no property has
  that name: C++), a rope (`"pre" + name`) the same through `toExistingAtomString` up to 2048
  characters (resolved in a buffer on the stack, the rope then holds the atom), a symbol its uid.
  An element of a ScopedArguments (sloppy `arguments` whose
  parameters a closure captured) at an int32 index below its length, while it overrode nothing,
  comes from the scope's variable that its table names or from its overflow storage, like JSC's
  `IndexedScopedArgumentsLoad`, its `length` is the number of arguments; deleted or redefined
  elements (an invalid table entry, an empty storage slot) and indices beyond take C++. The same
  for a DirectArguments (no closure captures its parameters), whose arguments are in the object
  itself while it overrode nothing (#921). `n.x` and
  `b.x` of numbers and booleans read the realm's Number and Boolean prototypes like `s[name]`
  reads String.prototype: a data property or an absence from the megamorphic cache, which
  `getByIdFromCompiledCode` fills; getters stay with C++, which gives them the primitive.
  `new_array_with_species` (the result of `map`, `filter`, `slice`, `splice`, `concat` and
  `flatMap`) is made like an array literal when the source has one of the realm's original
  array structures (Array.prototype, no own `constructor`), the realm's species watchpoint is
  watched (Array.prototype.constructor and Array[Symbol.species] the original ones) and the
  length is an int32 up to 128 (the butterflies' allocators and vector lengths by length in a
  table of the thread), else C++ with the species. `+` of a string and an int32 takes the int32's
  string from the VM's numeric strings, made there by a call into C++ without a collection when
  missing, into the rope of #685; doubles keep the slow path. Jumps of `<`, `<=`, `>`, `>=` and
  their negations compare other numbers (an int32 and a double) as doubles inline instead of the
  out-of-line function. `get_property_enumerator` returns the enumerator that its structure's rare
  data caches, like the LLInt's fast path: a cell without indexed properties, an enumerator that
  is valid without a walk of the prototype chain.
- **Host functions at their call site**: a call whose callee a `get_by_id` of the same basic
  block read by the name of one (`Math.imul(a, b)`, `s.charCodeAt(i)`, `view.getUint16(i, true)`
  and the other DataView getters of numbers) checks that the callee is that host function (its
  `NativeExecutable`'s function, which JSC keeps static: taken from a Math object, a String
  prototype and a DataView prototype of the JIT's own, so a page that replaces one gets its own)
  and computes the result in WASM: ToInt32 of two numbers and their product; a character of a
  string or a substring at an int32 index within its length; the bytes of a DataView of a fixed
  length at an int32 offset within it, in the order a boolean argument gives (big endian without
  one). Anything else (another callee, a rope, an index beyond the end, a detached or resizable
  buffer, arguments of other types) makes the call, so the host function throws or converts.
  Other sites emit nothing; before, every call with two arguments called a function of the module
  that looked for `Math.imul` (#655).
  Since #689 also where no name gives the callee (`charCodeAt`, `push` or `String.fromCharCode`
  through a key or a variable): a site whose interpreter call link saw one of these host functions
  as its only callee computes it the same way, with the same check at run time. More functions
  are computed there: `String.fromCharCode` of an int32 up to 0xFF (the VM's single character
  strings), `Math.floor` and `abs` of an int32 (but `abs` of INT32_MIN) and of a double
  (`f64.floor`, `f64.abs`, the result an int32 where it is one), `min` and `max` of two int32, and
  `Array.prototype.push` of one value onto an array whose indexing mode is exactly int32 (an
  int32 value) or contiguous, with room in its vector: copy on write, frozen, sealed and
  non-extensible arrays, a read-only length and array storage have other modes and make the call;
  the length grows by one, a cell gets the write barrier, the result is the new length. The C
  loop's executables carry no intrinsics, so the link's callee is known by its native function,
  compared with those of the JIT's own objects (now also an Array prototype and a String
  constructor), which are made with collections deferred to the next allocation.
  The functions that code walking over objects of many shapes calls for every key (deepmerge,
  react-query's keys) are computed the same way (#705), each by a helper of the runtime module that
  checks the callee and returns 0 when the host function has to run; `f.call(x, k)` is a call of `f`
  with `this` x in the bytecode, so it is one of them. `Object.keys` and
  `Object.getOwnPropertySymbols` of an object whose structure caches its names
  (`Structure::cachedPropertyNames`, from the third call on; never with elements, as a dictionary or
  for an object with its own names): a new copy-on-write array of the callee's realm over them, as
  `ownPropertyKeys` makes it. `hasOwnProperty`, `Object.hasOwn` and `propertyIsEnumerable` of an
  object and a string or symbol: the megamorphic entry of reads says whether the property is the
  object's own, a prototype's or absent (enumerable when the structure has no property that is
  not); without one `hasOwnFromCompiledCode` answers and fills it, also for the names of elements of
  plain objects and arrays. `Object.prototype.toString`: the string that the structure's rare data
  caches for its `Symbol.toStringTag`, the VM's for undefined and null. `Array.isArray`: the cell's
  type, a proxy is left to C++. `a.concat(b)` of an array over copy-on-write values (what
  `Object.keys` returns) and an empty one, both of the realm's original structures, while its
  species, `Symbol.isConcatSpreadable` and array prototype chain are untouched: a new array over the
  same values. Replaced and foreign functions, other arguments and everything that may run JS or
  throw make the call.
- **Runtime module** (#673): the larger helper functions of compiled code (`compiledCall`,
  `compiledCallMiss`, `compiledTailCalls` and
  `varargsFrame`, `getById` and `megamorphicGetById`, `putById` and `megamorphicPutById`,
  `getByVal` and `putByVal`, `keyedLoad` and `keyedStore`, the scope functions, `newArray` and
  `newArrayBuffer`, `newObject`, `createThis`, `newLexicalEnvironment`, `newDirectArguments`,
  `newFunction` and `newRope`, `instanceOf`, `typeOf` and the out-of-line functions of equality)
  are one module per thread, compiled and instantiated once at the thread's first compile (53
  functions, 29.2 KB), whose
  instance every compiled module imports
  the helpers it calls from (namespace `rt`, in the order its sites first need them, so equal code
  still writes equal bytes for the map above). Before, every module carried its own copy of each
  helper it called: about 60 % of the bytes of a small function's module, which V8 compiled again
  for every module. The small helpers stay in the module that calls them: `slowPathCall`,
  `toBoolean` and the out-of-line functions of arithmetic, bit operations and relational
  comparisons (17 to 200 bytes each, together about 7 % of the helpers' bytes). V8 inlines a
  function of the same module of at most 500 bytes into a hot caller, never one of another
  instance: with all helpers imported, Octane's NavierStokes took 1.9 times the cycles in compiled
  code (its double arithmetic in `outOfLine op_add` and `op_mul` had been inlined), a call of a
  helper that is not inlined costs about the same either way. A helper that reads its caller's `CodeBlock`
  takes the context as its last parameter, which the site pushes from its local: the slow path
  call and the out-of-line functions (the instruction's address), `toBoolean` and `instanceOf`
  (the global object), the array literals (the array structures and the bad time) and
  `putToScope` (the global object, its lexical environment, the watchpoint of read only vars);
  the others read only the site's `GetByIdSite` or `CallSiteCache`, the metadata and their
  operands. The runtime's code holds only addresses of the VM, of the thread (the callee table,
  the C loop's stack, the depth of compiled calls) and static ones, so another VM of the thread
  gets a runtime of its own; its compiler has no `CodeBlock`, and every use of one there stops
  the process. A browser that refuses the runtime module leaves the thread's JIT off.
- **Names**: the modules have a name section, so CPU profiles show the compiled function as
  `js:<name>#<hash>` of its `CodeBlock` and the helpers by kind, those of the runtime module with
  `rt:` (`rt:getByVal`, `rt:outOfLine op_jstricteq`, `outOfLine op_add`) instead of
  `wasm-function[n]`.
- **Calls**: to a compiled function directly in the frame the bytecode prepared. The VM's callee
  table (direct mapped by the callee's executable, 2048 entries) holds what a call needs of a
  compiled or host callee: its `CodeBlock`, table index and frame sizes, or its host function. One
  table serves every call site, so a site that calls many functions (an obfuscated VM that calls
  its handlers from one site) hits it like a site with one. Its epoch moves at the start and the
  end of every GC (a `HeapObserver`), which empties it; it lives while the VM has compiled code. A
  call of a compiled callee in the table with shallow nesting runs in WASM, without a call into
  C++: the helper `compiledCall` (in the runtime module) writes the header of the callee's frame
  (caller, return pc, callee, argument count), puts the C loop's stack pointer below its registers
  (patch 0096 gives its offset and that of the stack's limit) and calls the callee with
  `call_indirect` at its call entry, and again after a loop's return (see below). With too few
  arguments it first does the interpreter's arity fixup (#675): the frame moves down by the
  missing parameters rounded up to the stack alignment, `this` and the arguments with it, the
  missing ones are undefined, the room check takes the moved frame, and the caller reads the result
  where the frame moved; the frame's argument count stays the one of the call (`arguments.length`).
  A host function in the table (a `JSFunction` with a `NativeExecutable`; the table holds its
  function) runs from `compiledCall` too (#675), like the interpreter calls it: room for the frame
  in the C loop's stack and in the C stack (`VM::isSafeToRecurseSoft` as a comparison of
  `emscripten_stack_get_current()`, called through the table, with the VM's soft stack limit; the
  machine stack has room at a depth below the trusted one), the whole frame in use for a host
  function that enters the VM again, the callee's frame as the top frame during the call and the
  caller's after it, the function called with `call_indirect` and its realm (the global object of
  its structure, `JSObject::realm`), its result in the `this` slot like a compiled callee's and an
  exception in the VM's exception field. Since #689 a site's cache keeps a host callee too, and
  `compiledCall` takes it to `compiledCallHost` (behind an unlikely branch), which `compiledCallMiss`
  and `callGetter` call as well; before, every host call went through the miss path. A constant callee (the link time constants that builtins
  and object spread call, like `@copyDataProperties` or Map iteration's helpers, most of them host
  functions) goes the same way: its site first stores it in the callee slot of the callee's frame,
  which the call writes anyway, and `compiledCall` reads it there (#675); such sites called C++
  for every call before, 25 to 40 % of the host calls on routes. The call entry is
  a block of every compiled function in front of its first block that does the work of `op_enter`
  and `slow_path_enter` with the constants of its own `CodeBlock`: the frame's `CodeBlock` and the
  write barrier on it, its variables undefined (up to 16 stores, a loop beyond), its scope register
  from the callee; C++ calls of compiled functions (`callFromCompiledCode`, `callInFrame`) take it
  too, the interpreter's entries (`slow_path_enter`, a loop's OSR) start after it, where `op_enter`
  already ran. Before, the caller did that work from what the table holds of the callee, a loop
  over its variables at every call. `compiledCall` is a helper, which the
  sites call (done at every site instead, it made compiled code 20 to 40 % larger and a large VM
  function slower). Each site keeps its first compiled callee of the current epoch
  (`CallSiteCache`: the cell, the epoch, the callee's table index, its number of parameters and the
  size of its registers) and its own operands, so it passes two values and a call of that function
  again reads neither its executable nor the table. The epoch moves at every GC, so a cell freed by
  a collection and made again as another function never passes for the old one, and the cell is
  only compared, never read. Other callees at the site go through the table without writing the
  cache, which a site of many callees (an obfuscated VM's dispatch) would do at every call.
  `compiledCall` itself is only the common case, straight and with few locals (#684): the site's
  callee of this epoch or its entry in the table, a compiled function with enough arguments,
  shallow nesting and room in the C loop's stack; it writes the header, moves the stack pointer
  and the depth and makes the `call_indirect`, with the loop's calls again and the tail calls
  (`compiledTailCalls`) behind unlikely branches. Everything else is `compiledCallMiss`, with the
  same parameters and results: the site's cache filled at the first callee of an epoch, host
  functions, the arity fixup, and the calls that `Function.prototype.call` and bound functions
  make (below). Before, one function of 1.4 KB with 22 locals did all of it, whose frame and
  spills cost every call.
  Everything else goes through C++: `callFromCompiledCode` makes the same calls (what the WASM
  path refused: a nesting or stack its checks refused, more than 4 levels of forwarding), the
  general path fills the table, calls the builtin constructors of another realm in
  that realm (`InternalFunction`s, whose results take that realm's prototypes, #672), throws the
  TypeError of `new` of a host function or `InternalFunction` that is no constructor in the
  callee's realm like their native constructor in the interpreter (#692) and enters an
  interpreted callee in place (#680): its `ProtoCallFrame` points at `this` and the arguments where
  the caller's bytecode put them, and `vmEntryToJavaScript` runs it after the checks of JSC's
  `executeCall` (the VM entry in the callee's realm, the stack, the entry permission, deferred
  traps, `prepareForExecution`), without copying the arguments into a `MarkedArgumentBuffer` for
  `JSC::call`. Constructs, proxies, bound functions with arguments of their own and other host
  objects keep JSC's generic call or construct. Varargs (`apply`, spread) get a frame like the
  interpreter's (`sizeFrameForVarargs`, `loadVarargs`), then a compiled or host callee in the
  table is called like `callFromCompiledCode` calls it (#675), the rest through the general path;
  construct varargs always take the general path. A call or tail call of an arguments object that
  nothing overrode (`f.apply(this, arguments)`: a `DirectArguments` without `m_mappedArguments`,
  so its length and elements are its own) makes its frame in WASM (#679): the runtime's
  `varargsFrame` puts it where `calleeFrameForVarargs` does, checks the C loop's stack and copies
  `this` and up to 64 elements; the call goes through `compiledCall` with this call's argument
  count and frame written into the site's cache, a tail call leaves the function like an
  `op_tail_call`. Strict code's arguments objects (`ClonedArguments`), arrays, more arguments,
  a frame without room and callees `compiledCall` does not take go through C++ as before, which
  makes the frame again.
  `Function.prototype.call` (a builtin in JS, which obfuscated code reaches as
  `f["call"](a, b)` and the bytecode's own shortcut for `f.call` does not catch) and bound
  functions without arguments of their own give way to the call they make: `this` and the arguments
  move in the frame and the target is called like any callee, where each of them had made a VM
  entry of the generic call (2 to 3 times faster). Since #684 that happens in WASM too, in
  `compiledCallMiss`, up to 4 levels (`f.call.call(...)`, bound functions of bound functions,
  `Function.prototype.call.bind(f)`) like C++'s `unwrapForwardingCall`: C++ puts their executables
  into the callee table under a key of their own (the executable's address plus 2, in the
  executable's slot, so no call of a callee matches it) with how they forward, and the site's cache
  keeps such a callee too. The WASM path reads the chain first (the target of `call` is its `this`,
  a `JSFunction`, the arguments move down by one or `this` becomes undefined without arguments; a
  bound function with no arguments of its own gives its `this` and its target), looks the last
  target up in the table and changes the frame only once every check passed, so C++ finds the frame
  as it was when the WASM path leaves the call to it. A compiled target is called like any, a host
  target (`charCodeAt`, `push`) in its realm with the stack checks and the top frame of the host
  path. The forwarding frames vanish as in C++ (`call` ends in a tail call, a bound function's frame
  does not count for the incumbent realm, patch 0164), so `Error.stack`, `postMessage`'s source and
  frame walks are unchanged. Function.prototype.call is found by that entry and not by the
  builtin's `UnlinkedFunctionExecutable`, which `VM::deleteAllCode` may make anew at another
  address. Constructs, tail calls through `call` and targets that are no `JSFunction` stay with
  C++. The interpreter's calls of compiled functions (`slow_path_enter`) find compiled callees in
  the same table.
- **Tail calls** (`return f()` in strict code, `op_tail_call` and `op_tail_call_varargs`): the
  callee's frame replaces the caller's, like in the interpreter, so no stack walk sees the frame
  that made the call. JSC's `Function.prototype.call` and `apply` and `Reflect.apply` end in such
  a call (`this.@apply(...)`): WebCore takes the incumbent realm (the `source` of `postMessage`,
  #626) from the first frame below the called function, which must not be theirs, and
  `Error.stack` does not list them either. A bound function's frame does not count for the
  incumbent realm either (patch 0164, like Chrome and Firefox), where compiled code calls its
  target directly anyway. The compiled function returns at the tail call with the
  call's bytecode offset in its frame (status -1, the call itself for the module's call function).
  The interpreter, when it ran the function, goes on at that instruction and makes the tail call
  itself; the call function of a compiled caller moves the callee's `this` and arguments to where
  the frame ended (`prepareForTailCall`) and calls a compiled callee there again, also the next
  tail calls, so a chain of them neither nests nor grows the JS stack, and a host function there
  too (its frame is the top frame for the stack check: with more arguments than the caller had,
  it covers the caller's header, whose code block a stale top frame pointed to and the check read
  garbage, an abort on developer.friendlycaptcha.com; for the same reason a call from compiled code
  makes its caller the top frame before its stack check, after a tail call to a compiled function
  that then calls a host function, which aborted weather.com and blick.ch); everything else
  (varargs of other values, other callees) goes through `finishTailCall`, which does the same
  in C++ through the general path. Speed against the ordinary call before: about the same for
  compiled and host callees from compiled code, a strict recursion of 100 levels 7 to 9 times
  faster (it nested before), a compiled function with a tail call called from interpreted code
  about 120 ns slower per call (the interpreter's tail call and entry instead of a call in WASM).
- **Inlining** (#687): a call (`op_call`, `op_call_ignore_result`) whose interpreter call link
  saw one `JSFunction` runs a small leaf callee's instructions inside the caller's function. A
  leaf has at most 64 instructions in 72 bytes of bytecode, jumps only forward, calls only the
  host functions computed at their site (`charCodeAt`, `Math.imul`, the DataView getters), and has
  no handler, arguments object, rest parameter, closure, eval, `with`, generator, async body or
  tail call; the call passes every parameter and the callee has the caller's global object (the
  incumbent realm). The site first checks that the callee is a `JSFunction` of the expected
  executable whose `codeBlockForCall` is the inlined `CodeBlock` (both in the caller's context),
  else it makes its call as before. Then it writes the callee's frame exactly as `compiledCall`
  and the call entry write it: the room check, the header, the caller's bytecode offset, the C
  loop's stack pointer below the callee's registers, the `CodeBlock` with its write barrier, the
  variables, the scope, and the trap check. The check of the callee, the room check, the header
  and the stack pointer are one function of the module (`inlinedFrame`, like the way back,
  `inlinedLeave`): about 45 bytes at each site instead of 185, for about 1.5 ns more per call
  (V8 does not inline it); from the runtime module the call cost half the gain. So stack walks
  (`Error.stack`, `Function.caller`, the incumbent realm), the GC and exceptions see a call. The register cache starts empty at both
  edges. `op_ret` puts the result into the caller's destination, an exception leaves like a
  `compiledCall` that returned 1 (to the call's handler or out). The compiler emits the callee's
  instructions for a frame context of the callee (its `CodeBlock`, its own context with metadata,
  constants and sites, its frame and base locals, its blocks), so the callee must have compiled;
  a leaf that a warm caller would inline but that has not compiled yet compiles right before the
  caller, as a callee called only from there warms up no sooner. The caller's context lists its
  inlined callees, a map of the thread finds them by the callee's `CodeBlock`, and when that goes
  away (`wasmJITForget`) its entries are cleared, so the check fails and the site calls.
  `BL_JIT=6` logs like 2 without inlining.
- **Exceptions**: an instruction within a `try` goes to its handler (known by its bytecode offset),
  whose `op_catch` takes the exception like the interpreter's; otherwise the compiled function
  returns a status and the interpreter unwinds.
- **Machine stack**: compiled calls nest on the host's stack, which JSC does not see and which V8
  would stop halfway. Past 64 levels a probe (`MachineStack.cpp`: a WASM recursion of known frame
  size, about 20 us) checks for 214 KB of room at every 8 levels beyond the last checked one (per
  outermost run); without room the interpreter takes the calls, which nest only in the JS stack.
  Safari has less room, so there it probes past 8 levels and after C++ that took 4 KB of shadow
  stack in between (#800), by one frame that costs about 0.1 us (#802). JSC's own recursion checks
  probe too (patch 0075, [architecture](architecture.md#javascript)).
- **GC**: at its safepoints (trap checks, calls) every live value is in the frame and the
  `CLoopStack` pointer is current, as in the interpreter (#60); the register cache keeps values in
  WASM locals only between safepoints, and nothing lives only in WASM locals across
  them. A compiled function checks the traps at its entry too, like the interpreter's stack check:
  calls between compiled functions check no limit that a trap moves, so code of calls without a
  loop reached no safepoint at all (no watchdog, no pause of a hidden view for the user, #585). A
  call of a callee that is not compiled yet enters the VM again (in place or through JSC's generic
  call); between that
  entry and the compiled caller C++ holds no JS values outside the frames, so the safepoint GC
  looks through these entries (the JIT counts them, `wasmJITGenericEntries`, patch 0090, #448).
  Before, the GC waited inside them until the task ended: Cloudflare's Turnstile piled up 0.5 to
  1.5 GB of garbage that way, which the WASM memory kept for good. JSC's bound functions count
  their call of a JS target with the same `GenericEntry` (patch 0115, #516).
- **Code lifetime**: the instance and the context belong to their `CodeBlock` and go with it (the
  slot of the table is released and the context freed together); the module, which holds nothing
  of a `CodeBlock`, stays for the next `CodeBlock` of the same code (Install), like JSC's baseline
  code goes on to the next `CodeBlock`. A full
  GC throws away every `CodeBlock` that is not running and older than 5 s; one with compiled
  code stays (patch 0095), until its function goes away or memory is short (`deleteAllCode`,
  #441). Before, every full GC sent the hot code of a page back to warm-up, and the counter
  above then kept it interpreted for good (6x slower for a hot loop, `tests/jsc/jit-recompile.js`).

## Measured

In the `jsc` shell (node), interpreter against compiled: an int32 loop 352 against 28 ms, with
`%` 494 against 18 ms, property reads and writes 451 against 41 ms, `fib(25)` 37 against 13 ms,
a call 174 against 43 ns. Octane scores (higher is better): Richards 275 against 666 to 748,
DeltaBlue 263 against 705 to 723, Crypto 312 against 1516, RayTrace 698 against 1181,
NavierStokes 422 against 2508. The TypeScript
compiler (transpiling 176 KB) runs about 13 % faster: its many small functions are compiled once
each (V8 compiles a module at its first call) and called a few times. In the engine (Chromium, 2026-10-31) Octane ran 2x faster
(Richards 324 against 671, DeltaBlue 348 against 696, Crypto 646 against 1453, NavierStokes 876
against 1736), on an iPhone 16 with iOS 18 (BrowserStack) 3 to 7x (Richards 701 against 2123,
DeltaBlue 713 against 2072, Crypto 660 against 4658); page loads take as long as without it (the
code of a load runs once; as long as functions compiled after 50 calls, weather.com loaded 18 %
slower, #327). The
modules of the TypeScript compiler (1772 functions) are 11.9 MB of WASM; functions with more than
256 KB of bytecode stay interpreted (100 KB until #663, when modules were 25 to 40 times their
bytecode and YouTube's bundles gave modules of 19 and 102 MB; now 5 to 8 times: Octane zlib's hot
function of 130 KB 0.79 MB, the largest of Mandreel and TypeScript 0.25 MB, of YouTube's home and
watch pages 32 KB, none of them beyond 100 KB hot). With
YouTube open the engine's memory is the same as without the JIT, the renderer about 25 MB more.
React's hydration of blick.ch, one task of cold code (2026-11-11, local, 3 runs each): 3.3 to 3.6 s
with the JIT, 3.1 to 3.4 s with a 4 times higher warm-up (`JSC_thresholdForJITAfterWarmUp=2000`),
2.5 to 2.8 s without it. In its profile the calls between compiled and interpreted code take about
15 % (`slow_path_enter` with the lookup of compiled code, `callFromCompiledCode`, `callInFrame`
with the VM entry of a generic call), the compiles 4 %, compiled code 22 %. A cache of
CodeBlocks known to have no compiled code in front of that lookup measured no gain.
Loads of heavy sites (2026-11-14, local, Chromium host, load 1 to 6, 30 s after the load, 2 runs
each, without the JIT `BL_JIT=0`): the engine thread's RunLoop steps add up to 17.8 against 13.8 s
on ricardo.ch, 7.7 to 8.4 against 7.1 to 7.2 s on netflix.com and 11.5 to 13.6 against 10.0 to
11.6 s on webflow.com; the longest step takes 4.9 to 5.1 against 2.3 s on ricardo, 1.8 to 1.9
against 1.4 s on netflix. In a profile of ricardo (45 s) compiled code runs 5.3 s, as long as the
interpreter time it replaces (7.0 against 1.7 s), the calls between compiled and interpreted code
add about 2 s and the compiles 0.75 s. V8 tiering its optimized code in sooner
(`--wasm-tiering-budget=20000`) leaves compiled code at 4.5 s, so it is not Liftoff: on this code
compiled code saves nothing yet, open (phase 4).

Warm-up by size (#566, 2026-11-14, local, Chromium host, load 3 to 6): before, a function compiled
after 4000 / bytecode bytes firings (4 to 64), so a large one compiled first: the module function
of a bundle (8 KB of bytecode) whose loop ran a few thousand times once per page became 300 KB of
WASM. Speedometer 3.1 (NewsSite-Next and TodoMVC-React-Redux, 10 iterations, each in a new frame
whose `CodeBlock`s compile again) compiled 974 functions into 22.7 MB of WASM in 30 s, and V8's
compile of them took 3 to 4 s of the engine thread, about 4 ms per module (in node Liftoff
compiles them at 25 to 35 MB/s); the score was 0.94 to 1.01 against 1.54 to 1.71 without the
JIT. A higher counter threshold alone (`JSC_thresholdForJITAfterWarmUp`, which JSC clips at 1000)
and compiling only from loops still scored 0.8 and 1.1 to 1.2. Now the score is 1.21 to 1.56
(median 1.42, 3 runs; without the JIT 1.67 in the same round), Octane is unchanged (Richards 883
against 872, DeltaBlue 875 against 868, Crypto 1695 against 1767, NavierStokes 2803 against 2910,
RayTrace 1385 against 1421), and 20min.ch compiles 295 functions into 1.5 MB in its first 50 s
instead of 789 into 12.1 MB. Its tap on an article (`tests/engine/jit-warmup-test.mjs` checks
the warm-up itself): the click handlers 214 to 309 ms instead of 284 to 357, the data fetch of
the route starts 0.91 to 1.03 s after the click instead of 1.11 to 1.21 s (4 runs each).

Keyed reads and writes (#604, 2026-11-17, in the engine, the loop now in `tests/jsc/jit-exits.js`: 8
shapes and 16 keys at one site): 23 to 26 ms against 58 to 63 ms before, 1.1 to 1.2 times an array
element's read and write instead of 2.3 to 2.9 times. tiktok.com (local, Chromium host, load 6 to 9,
45 s, 3 runs each): its bot defence (`webmssdk.js`, an obfuscated VM) and app bundles spent 14 % of
the engine thread in the slow paths of `get_by_val` and `put_by_val` from compiled code, 4.4 % now
(what is left: getters such as a typed array's `length`, ropes without an atom, DOM objects); the
longest step took 5.5 to 6.7 s instead of 7.5 to 8.2 s. Chromium's longest task on the same page is
0.35 to 0.6 s: the rest is compiled code (31 % of the engine thread), the interpreter (15 %) and the
calls between them.

Calls (#459, jsc shell, 2 million calls each, fastest of 3): one callee 84 against 62 ms, 16
callees at one site 232 against 116 ms, 2 alternating 219 against 100 ms, a VM of 8 handlers 235
against 130 ms, `fib(30)` 159 against 148 ms; in the engine 16 callees 216 against 126 ms, 2
alternating 190 against 115 ms, the VM 226 against 145 ms. Octane in the jsc shell: Richards 859
to 916 against 961 to 977, DeltaBlue 864 to 883 against 945 to 952, the score 1446 to 1491
against 1510 to 1517. A VM function of 45 KB of bytecode with 800 call sites: 988 against 1058 KB
of WASM, 40 runs 1033 against 863 ms (with the call's work at every site 1.4 MB and slower).

Cheaper calls (#664, 2026-11-26, local, the machine shared at a load of 5 to 16: medians of
interleaved runs against the build before). `perf` of the `jsc` shell's loop of calls of one callee
split `compiledCall` (about half of the 25 ns of a call and its loop): the lookup in the callee
table 28 %, nesting and room 15 %, the frame's header and `op_enter`'s work 25 % (a loop over the
callee's variables from its entry in the table), `call_indirect` 8 %, the loops after it 15 %, its
prologue 7 %. With the call entry and the site caches its common path is about 60 machine
instructions instead of 110, and the loops after it are off that path. `tests/jsc/jit-calls.js` (2
million calls, fastest of 7, in ns per call with its loop; 6 to 8 runs each): one callee 26 instead
of 28 at a load of 5, 30 instead of 35 at 8 to 12; 16 callees at one site 41 instead of 52, the VM
of 8 handlers 90 instead of 107. Octane in the engine (10 runs each, Chromium host): Richards 954
instead of 880 (1.08 times), DeltaBlue 927 instead of 818 (1.13 times); `compiledCall` 13 % of
Richards instead of 17 to 20 %, 13 to 14 % of DeltaBlue instead of 19 to 20 %. In Turnstile's
challenge (peet.ws's managed widget, `BL_JIT=2`, its phase of the most compiled code: from `pat` to
`ci` or, when the requests come the other way round, to the checkbox) `compiledCall` stays at 8.8
to 9.2 % (8.9 to 9.1 % before) and calls at 13 to 14 %: the VM calls its handlers from one site, so
the site cache misses and the lookup by executable in the table stays; its handlers have few
variables, so the work that moved into them is small. The routes on an emulated phone (4x slowd):
`compiledCall` 3.7 to 4.1 % of 20min.ch's Back instead of 4.3 to 4.8 %, 2.9 to 3.5 % of blick.ch's
tap instead of 3.7 to 4.3 %. The C++ call path and `callInFrame` stay at 3.6 to 4.4 % and 5.3 to
6.1 %: an instrumented build counted 12 million calls through `callFromCompiledCode` on 20min's
Back, 10 million of them host functions, 0.9 million compiled callees with too few arguments and
0.9 million interpreted ones (blick: 9.5 million host functions in C++, 2.1 million more through
the general path, 0.6 million interpreted). The VM entry of an interpreted callee (JSC's generic
call with its `MarkedArgumentBuffer`, `Interpreter::executeCall` and the copy into a
`ProtoCallFrame`) takes 0.2 % of 20min's Back and 0.4 % of blick's tap, so it keeps that entry; an
own entry would only pay above 2 %. Speedometer 3.1 (NewsSite-Next and TodoMVC-React-Redux, 3
interleaved rounds): 1.22 instead of 1.17.

Code size (#630, 2026-11-19): the module of a VM-like function (`tests/jsc/jit-size.js`, 74 KB of
bytecode: global variables, closure variables, element and keyed access in 200 cases of a
switch) is 0.61 MB instead of 2.29 MB, per statement `s = g` 114 instead of 674 bytes, `s =
arr[i]` 179 instead of 1510, `arr[j] = s` 195 instead of 1534, `s = obj[k]` 287 instead of
2192, `s = obj.p` 179 instead of 1088, a call 359 instead of 536. The same dispatch with 256
cases (2.0 MB of WASM before, 0.58 MB now) ran a million steps in 470 ms in Liftoff and 270 ms
once optimized (after 5 s), with 16 cases (0.13 MB) in 85 ms: the work was the same, the code
too large. Now 120 to 160 ms from the start, with 16 cases 85 to 100 ms. On the engine thread
with Turnstile's challenge (`perf stat`): 0.58 instructions per cycle before, 24 % of the
instruction fetches missed the L1 cache and 23 % of the cycles waited for them (the interpreter
alone: 1.22, 7.5 %, 6 %); now 0.77, 19.5 % and 17 %. V8's optimizing compile of the VM's main
function took 12.3 s in the background before (1.6 MB). With the warm-up counted by
`UnlinkedCodeBlock` and the lower threshold, 17 % of the JS samples at the watchdog's checks are
interpreted instead of 37 % (the VM's functions of 4 to 12 KB stayed interpreted for a minute).
peet.ws's managed widget: the checkbox 31.5 to 44.2 s after the widget's start (median 40.1)
instead of 40.8 to 72.5 s (median 54.0), the longest step 9.7 to 17.3 s instead of 12.9 to
26.3 s (5 interleaved runs each). 20min.ch compiles 241 functions into 1.4 MB in its first
50 s instead of 181 into 1.1 MB.

Route changes of news sites (#632, 2026-11-20, local, phone emulation, the renderer at a fourth of
the CPU by cgroup; a build that counted the interpreter's calls and the counter's fires by
function): on Back on 20min.ch nine of ten interpreted calls went to functions whose warm-up was
not done. React's largest functions (3.7 KB of bytecode, 512 fires or about 17000 calls) had fired
507 times after 4 minutes on the page, others of 0.5 to 2.6 KB stood at 40 to 95 % of theirs. The
235 compiles during the 45 s of Back took 0.5 s, and 134 compiled `CodeBlock`s went away. A warm-up
4 times shorter for large functions (a fourth of the size term, at most 128 fires) scored 0.71 in
Speedometer 3.1 (NewsSite-Next and TodoMVC-React-Redux, 5 iterations) against 1.00 with the
current one and 0.97 without the JIT, and did not make the article tap faster; without the JIT
the article was in the DOM 24 to 26 s after the tap, with it 30 to 34 s (2 runs each). Such code
runs once per route: compiled sooner it does not pay back yet, the speed of compiled code itself
is the open part (phase 4). The warm-up's own bookkeeping read the host's clock at every fire:
during blick.ch's tap (2 profiles each) the tier-up took 3.3 to 3.6 % of the engine thread and
the clock 2.5 to 2.8 %, now 2.1 to 2.2 % (the compiles) and 1.5 to 1.7 % (`CodeBlock` creation,
the GC's age checks of `CodeBlock`s, regexps, events). `tests/jsc/jit-warmup-map.js` runs the
same calls with 8000 warm functions 5.7 to 6.8 times as long as with 500 before, 1.0 to 1.1 times
now (without the JIT 1.0).

Arithmetic, comparisons and conditions out of line (#636, 2026-11-20): per statement of the
dispatch in `tests/jsc/jit-size.js` (200 cases, 5 copies against 1) `if (s) t = u` takes 76 bytes
instead of 262, `s = s ^ c` 88 instead of 234, `s = s + j` 108 instead of 203, `if (s < j) t = u`
121 instead of 199; the module of the VM-like function is 0.39 MB instead of 0.61 MB (5.3 times
its bytecode instead of 8.3). peet.ws's managed widget (local, Chromium host at 1280x900, two
rounds of 5 runs interleaved with the engine before, load 2 to 17): on the engine thread 1.09 to
1.37 instructions per cycle instead of 0.98 to 1.16 and 14 to 16 % of the instruction fetches
missing the L1 cache instead of 18.5 % (`perf stat`, windows of 10 s), but the checkbox after
29.1 to 42.1 s (medians 36.3 and 36.8) against 30.3 to 44.5 s (medians 33.0 and 34.4), the longest
step 8.5 to 20.9 s against 7.5 to 15.6 s: within the spread of the runs. `BL_JIT=0` took 43.6 s.
Of that engine thread (CPU profile, 63 s) compiled code is 40 %, the interpreter 15 % (25 to 30 %
from 10 to 30 s, while the VM's functions of 24 to 51 KB of bytecode warm up: they compile 5 to
15 s after the widget's start, a fire every 30 to 50 ms), array literals (`new_array`) 5 %, the
interpreter's `get_by_val` with DOM getters 5 %, calls between compiled and interpreted code 4 %.
A 4 times shorter warm-up for all code (`JSC_thresholdForJITAfterWarmUp=125`) gave 35 and 41 s.
So the size of arithmetic was not what limits the challenge; with the JIT it takes about four
fifths of the time it takes without.

Branch hints (#643, 2026-11-22): on a Moto G71 (BrowserStack) the JS of the host page runs as
fast as on the desktop of the measurements (a loop 247 against 227 ms, optimized 29 against 29),
the engine's interpreter 1.8 to 2.3 times slower, but compiled code of large functions 2.8 to 3.4
times: a page in the engine running the dispatch of `tests/jsc/jit-size.js` (200 cases of a VM's
statements) did 1550 to 1580 statements per ms compiled against 1250 interpreted (desktop 5150
to 5300 against 2300), with 16 cases 3500 to 3800 against 1500, so for large functions the JIT
gave the phone little; its code did not stay in the phone's caches. With the hints the 200 cases
run 2181 per ms on the Moto (1.38 times), 16 cases of 12 statements 269 to 273 against 229, 16
cases and a tight int32 loop as before; on desktop (Chromium host) 6411 against 5155 per ms and
16 cases 8584 to 8678 against 8196 to 8204. In the jsc shell (node 26) the dispatch's module has
10819 hints (0.44 instead of 0.39 MB) and runs 6270 to 6850 against 5550 to 5920 steps per ms once
optimized, with V8's hints switched off (`--no-experimental-wasm-branch-hinting`) 5460 to 5750; the
tight loop 150 to 160 against 152 to 165 thousand iterations per ms (6 runs each, within the
spread). Turnstile's first phase was not measurably shorter: each challenge brings another VM and
its phases vary 4 to 10 times between runs. A 4 times shorter warm-up for all code
(`JSC_thresholdForJITAfterWarmUp=125`, 8 runs at a phone's viewport) compiled the VM's large
functions 5 to 8 s after the challenge's `fo` request instead of 17 to 20 s, but the first phase
took as long (4.3 to 19.5 s against 5.6 to 21.4 s): those functions run little faster compiled.
V8's optimized code of the dispatch's module (0.39 MB) took 0.45 s to compile in node, so it is
not the wait for TurboFan either.

Obfuscated VMs (#646, 2026-11-22). In Turnstile's challenge (CPU profile of the engine thread,
57 s) the module's functions of scope access took 9.4 % (13 to 15 % once the VM's functions were
compiled), `===` of strings made at run time 7 % (the slow path through C++), array literals 4 to
5 %, getters through `GetterSetter::callGetter` and element access through the module's function
most of the rest beside calls and the interpreter. In the jsc shell (node, fastest of 7): reading
three globals or closure variables took 4.3 to 5.1 times as long as three locals, now 1.6 to 1.9
times (`tests/jsc/jit-scope.js`); three element reads 2.0 to 2.1 times the same arithmetic, now 1.3
to 1.5, three writes 3.1 to 3.5 times, now 1.7 to 1.9 (`tests/jsc/jit-elements.js`); a literal of
three values 3.2 to 3.6 times three element writes through the module's function, then 1.0 to
1.2, a getter 4.8 to 5.4 times a method call, now 2.9 to 3.9 (`tests/jsc/jit-literal-speed.js`);
a comparison of a substring with an atom 141 to 162 ns, now 90 to 117. The dispatch of
`tests/jsc/jit-size.js` runs 11800 to 13300 steps per ms instead of 6250 to 7150, its module is
0.57 MB instead of 0.45 MB (7.7 times its bytecode instead of 6.1). peet.ws's managed widget (local,
Chromium host at 1280x900, 5 runs interleaved with the engine before, load 10 to 15): the checkbox
26.1 to 33.7 s after the widget's start (median 29.1) against 33.9 to 57.8 s (median 38.1), the
longest step 6.5 to 10.8 s (median 8.4) against 9.7 to 18.2 s (median 11.1); the invisible
widget's token after 25.9 to 30.8 s against 33.0 to 40.0 s, the non-interactive one's after 31.6
to 41.4 s against 43.8 to 53.8 s. tiktok.com's longest step 3.5 to 4.2 s against 5.2 to 7.1 s (3
runs each). hCaptcha's checkbox at a fourth of a CPU per thread (cgroup) opens the challenge 12.7
to 17.4 s after the tap (median 13.4) against 12.7 to 22.0 s (median 15.0), its longest step 10.0
to 13.6 s as before: `hsw.js` runs mostly once and interpreted. Speedometer 3.1 (NewsSite-Next and
TodoMVC-React-Redux, 5 rounds each) 0.80 to 1.13 (median 1.01) against 0.68 to 1.01 (median 0.98).
What is left in the challenge (profile with scope access inline): the interpreter 15 % (20 to 40 %
while the VM's large functions warm up; a 4 times shorter warm-up gave 28 to 46 s against 34 to
44 s in 4 runs, within the spread), calls between functions 8 % (`compiledCall`, `slow_path_enter`,
`callInFrame`), `===` of strings that are ropes, 16-bit or longer than 64 characters 5 %, keyed
reads 2.3 %, array literals 2.5 %.

Two shapes at one property read (#648, 2026-11-23). The interpreter's cache of a `get_by_id`
held one structure, so a site that sees two shapes (an object literal's and a class instance's,
the props of two components) went to the slow path at every alternation and replaced the other
one; the property cache of compiled code fills from there. Patch 0179 keeps the structure held
before as a second one, which the C loop and compiled code check too, and a string's `length`
skips the slow path. In the engine (a page, 300000 iterations of four reads, fastest of 5, 5
runs each, load 4 to 6) two alternating shapes took 75 to 82 ms interpreted against 22 to 26 ms
for one, now 21 to 25 ms like one; compiled 15 to 16 against 9 to 10 ms, now 10 to 11 ms; a
string's `length` (300000 reads) 31 to 36 ms interpreted, now 23 to 25 ms, compiled 18 to 21,
now 14 to 16 ms. On blick.ch's tap and Back (profiles at a fourth of the CPU) the `get_by_id`
slow path stayed at 2.0 % of the engine thread (1.9 % before): what it does there the cache does
not take (getters, DOM attributes, proxies, sites with more shapes). The routes were not
measurably faster ([status.md](status.md)); what they spend is the interpreter's dispatch (13 to
15 %), its entry `slow_path_enter` (3 %), compiled code, the runtime and parse and bytecode
(11.7 to 12.9 %, of code the page runs for the first time).

Warm-up by time (#654, 2026-11-24). The second phase of Turnstile's challenge (from its `pat` to
its `ci` request) had not been profiled: there the interpreter was 35 to 55 % of the engine thread
(local, Chromium host), all of it in functions that compiled code called through the VM entry of
JSC's generic call. The VM's large functions (19 to 78 KB of bytecode) fired every 100 to 150 ms
and reached their 512 fires 35 to 45 s after their first; in one run a single step took 38 s. Now
such a function compiles once its sampled time in the interpreter reaches its budget: a function
of 10.5 KB whose loop runs 10000 long iterations (20 fires, `tests/engine/pages/jit-warmup.html`)
compiles after 104 to 119 ms, its next call takes 92 to 106 ms instead of 221 to 254 ms (the
first 232 to 254 ms instead of 242 to 293 ms: its rest runs in Liftoff). In one challenge under a
CPU limit 13 of 16 large functions compiled by their time, after 9 to 393 of their 512 fires.
peet.ws's managed widget (local, Chromium host at 1280x800, 10 interleaved runs each, load 4 to
12): `pat` 3.8 to 12.9 s after `fo` (median 7.3) against 4.3 to 16.5 s (median 8.5), the checkbox
20.1 to 36.7 s after the challenge's `rch` request (median 24.7) against 20.5 to 59.3 s (median
26.6), the longest step 5.3 to 16.0 s (median 9.0) against 5.2 to 24.2 s (median 7.5): within
the spread, but for the runs of a heavy VM. With every renderer thread at a third of a CPU (cgroup, the order
of a Moto G71; 5 interleaved runs each) `ci` went out 14.2 to 84.8 s after `fo` (median 28.9, 4
times with 200) against 47.5 to 97.4 s (median 54.4, 3 times with 200), `pat` and the checkbox as
before (medians 18.0 against 17.3 s and 92.8 against 94.7 s after `rch`); a 70 % CPU quota for
the whole browser instead made `pat` slower (median 37.5 against 22.1 s, 4 runs each), likely as
V8's background compiles share that quota with the engine thread. Speedometer 3.1
(NewsSite-Next and TodoMVC-React-Redux, 5 iterations, 6 interleaved runs each) 1.04 to 1.13
(median 1.11) against 0.87 to 1.15 (median 1.05). Sampling functions from 380 bytes with a
budget of at least 50 ms gave the checkbox a median of 23.7 against 27.2 s, but Speedometer
stayed below 1.0 in 6 of 15 runs against 0 of 14, and was not taken; neither was a fire count of 64
for functions from 8 KB (within the spread). A limit of the samples: a safepoint is a loop or a
function's entry, so a function without a loop is credited to its caller, whose loop is the next
safepoint after it returned.

Cold React renders (#656, 2026-11-25). In the profile of 20min.ch's Back at a fourth of the CPU
59 % of the task ran under compiled code (React's work loop), which spent a third of it in C++:
calls of functions not compiled yet with their lazy parse (7 %), the module's call function (5.6 %),
reads by name that missed at sites of many shapes (4.8 %), `===` and `!==` (2.6 %), object literals
and `in`. A React 19 render into a fake DOM in the jsc shell (400 components with code of their
own, 26400 nodes) took 0.9 to 1.5 s cold against 0.17 s in V8; cold components on
a warm React 3.05 to 3.21 s before the megamorphic reads and strict equality above, 2.94 to 3.01 s
after, their update 1.75 to 1.83 against 1.46 to 1.54 s (V8 0.11 and 0.05 s). A call of a compiled
function from compiled code takes about 25 ns there, 1 ns in V8.

Bytecode VMs (#655, 2026-11-24). HUMAN's `auditor.js` on walmart's press and hold decrypts its
bytecode (a `Uint8Array`) page by page with `Math.imul` for every byte and reads its operands with
DataView getters; in the profile of its XHR handler (local, Chromium host, load 21) the module's
element functions, the function that every call with two arguments called to look for
`Math.imul` and the C++ path of host calls were about a quarter. `tests/jsc/jit-intrinsic-speed.js`
against an int32 array's inline elements: a `Uint8Array`'s 2.3 to 2.4 times before, 1.1 to 1.3
now; `getUint16` 7.4 to 8.1, now 1.5 to 1.8; `charCodeAt` 6.5 to 7.2, now 1.5 to 1.7. A copy of
the decryption and of a VM loop in the jsc shell: 1.2 to 1.3 and 1.35 to 1.75 times as fast. The
block page (10 runs each, load 4 to 15): steps over 50 ms in the first 60 s median 14.9 against
16.2 s, the longest step median 3.6 against 4.65 s ([status](status.md)). What is left in the
decryption is a call of the key function per byte (the call from compiled code about 25 ns, a
third of the loop) and the property read of `Math.imul`; V8 inlining the module's call function
(`--wasm-inlining-max-size=1500`) gave nothing measurable.

Hashing code (#424, `tests/jsc/jit-hash.js`, jsc shell): bit operations on uint32 values 5x and
typed array elements 3x the time of their int32 twins before, now 1.8x and 1.3x; `Math.imul` 6.5x
an addition before, 2x now; a host call about 20 % cheaper. In the engine, the loops of
`bench.js` of the LinkedIn report (#424) ran 2 to 4 times faster (murmur 4.4 to 6.0 s against 1.7
to 2.7 s, Chromium 24 to 44 ms).

Coverage and missing fast paths (#663, 2026-11-26, local, Chromium host, load 4 to 12, medians of
3 interleaved rounds against the engine before): Octane 2891 against 2224 (1.30 times, 1.16 times
without zlib), zlib 4652 against 612 (6.4 times `BL_JIT=0`'s 726: it ran 89 % interpreted, its six
hot functions not compiled for `jbelow` and `jbeloweq`, its largest too large), EarleyBoyer 3411
against 2154 (a third of it was the slow path of `instanceof`), Mandreel 1166 against 878. In
profiles the slow paths from compiled code went from 32 % of EarleyBoyer (`instanceof`), 7 % of
JetStream's Air and acorn (`===` of symbols, Air's enumerations) and 1.9 % of a JetStream subset
(`typeof`) to under 0.1 % each. In the jsc shell (2 million each, `tests/jsc` style loops)
`v instanceof C` takes 43 to 78 ms against 206 to 253 ms, with the JIT off 376 against 483 to 524
ms (patch 0187 alone); `===` of two symbols 20 to 29 against 36 to 50 ms, `typeof` 90 to 97 against
115 to 139 ms. Speedometer 3.1 (NewsSite-Next and TodoMVC-React-Redux, 3 interleaved rounds) 0.76
to 1.01 (median 0.97) against 0.78 to 0.97 (median 0.95). peet.ws's managed widget (10 interleaved
runs each, load 3 to 10): the checkbox 21.3 to 24.1 s after `fo` (median 22.3) against 21.8 to
24.1 s (median 23.3) for challenges with three `fo` requests, 30.4 to 57.7 s (median 35.0) against
27.0 to 45.0 s (median 34.3) for those with two; the challenge compiles the same 300 functions into
2.6 MB, none of them beyond 100 KB of bytecode or with an unsigned compare.

Property access inline (#665, 2026-11-26, local, Chromium host, load 3 to 9, medians of
interleaved runs against the build of #664). The module's `getById` took 35 % of Richards and 26 %
of DeltaBlue and 12.3 % of a JetStream subset (Air, Basic, Babylon, cdjs, UniPoker, async-fs,
hash-map, ai-astar, stanford-crypto-aes, json-parse-inspector, base64-SP, tagcloud-SP, acorn-wtb),
1.4 %, 7.5 % and 2.7 % now (with `megamorphicGetById` 1.8 % of DeltaBlue, 1.3 % of the subset: sites
of more shapes than two). Octane (10 runs each): Richards 1793 against 971 (1.85 times), DeltaBlue
1233 against 929 (1.33 times); the JetStream subset's geomean 26.6 against 24.0 (3 runs each,
1.11 times; Babylon 1.33, ai-astar, cdjs and tagcloud 1.22 to 1.23, json-parse-inspector 0.96). In
the `jsc` shell (3 million iterations, fastest of 7): two own properties of one object 28 to 31
against 56 to 62 ms, an array's length 17 to 19 against 33 to 57 ms, an out-of-line property 27 to
30 against 38 to 51 ms, two shapes at one site 25 to 31 against 41 to 48 ms, a prototype's method
32 to 44 against 48 to 57 ms; a write that replaces 23 to 29 against 25 to 30 ms (it was inline).
On the routes at a fourth of the CPU (profiles, one each): `getById` 1.2 % of 20min.ch's Back
instead of 3.0 %, 0.9 % of blick.ch's tap instead of 3.3 % (with `megamorphicGetById` 2.2 against
3.8 % and 1.4 against 4.2 %). peet.ws's managed widget (5 interleaved runs each): the checkbox 25.2
to 30.5 s after the widget's start (median 26.5) against 27.1 to 38.1 s (median 30.4); Speedometer
3.1 (NewsSite-Next and TodoMVC-React-Redux, 3 interleaved rounds) 0.90 to 1.31 (median 1.30) against
0.87 to 1.28 (median 1.16).

Values in WASM locals (#666, 2026-11-26 and 27, local). Per statement of the dispatch in
`tests/jsc/jit-size.js` `s = s ^ c` takes 82 bytes instead of 94, `s = s + j` 112 instead of 123
and `s = o.p` 113 instead of 121 (`if (s) t = u` 76 as before); reads alone gave the same. The
VM-like function's module is 571.5 instead of 568.7 KB (0.5 % larger: a result kept through a slow
branch costs a reload of about 16 bytes there; keeping the results of `get_from_scope` as well made
it 2.2 % larger). In the `jsc` shell at a load of 2 to 12 (7 interleaved rounds against the build
before, fastest chunk of iterations after warm-up, medians of the paired ratios): Crypto 1.09
times (Decrypt 33.3 against 36.4 ms per iteration, Encrypt 2.1 against 2.2), Richards 1.12 (1.84
against 1.94 ms), DeltaBlue 1.03, RayTrace 1.05, NavierStokes 0.99, about 1.05 over the five; the
VM-like dispatch 13.2 against 12.3 thousand steps per ms (1.01 to 1.08 times per round). The same
build with `BL_JIT=4` ran like the build before. Perf samples of the JIT's functions for a fixed
workload: Crypto's `am3` 6 to 21 % fewer instructions in V8's optimized tier, the dispatch 19 %
fewer with only the optimizing compiler and 7 % fewer in Liftoff. Earlier runs at a load of 5 to
40 varied up to 2 times between single timings and showed nothing; so did Octane in the engine (8
interleaved rounds, whole rounds 0.56 to 1.43 times, also CodeLoad, which hardly compiles).
peet.ws's managed widget (5 interleaved runs each, load 3 to 20): from `fo` to the first of `pat`
and `ci` 14.8 s against 9.5 s (medians), from there to the second 9.1 against 9.2 s, the checkbox
45.9 against 38.2 s after `fo`; with every renderer thread at a fourth of a CPU (`slowd`) 21.5
against 29.3 s, 16.2 against 13.2 s and 91.7 against 99.5 s, all within the spread of the
challenges (4 to 10 times between runs). In the profiles of the phase from `pat` to `ci` (2 runs
each) compiled function bodies took 27.9 and 31.3 % of the engine thread against 28.7 and 31.7 %.
Loads of registers were not what limited compiled code most: an L1 hit right after its store costs
little, every instruction still stores its result into the frame, the tags of most results stay
unknown (a bit operation's out-of-line function can return a BigInt, arithmetic a double), so
their checks stay, and NavierStokes and RayTrace compute with doubles, which stay in memory.

Shared modules (#669, 2026-11-27, local, Chromium host, against the build of #666). Speedometer
3.1 loads each suite into a new frame per iteration: of NewsSite-Next and TodoMVC-React-Redux (5
iterations) 72 % of the compiles were of functions compiled in an iteration before, and 82 % of
those now reuse a module (71 % while the callee table still had an address per table); of the
whole default list (2 iterations) 90 %, 585 of 647. The subset (6 interleaved rounds, load 8 to
25): 0.48 to 1.08 against 0.44 to 0.89 for the build before (1.06 to 1.82 times per round, median
1.15) and 0.80 to 1.66 times `BL_JIT=0` (median 0.98, 3 rounds of 6 at least 1.0; the build before
0.56 to 0.97, median 0.87). The whole list (2 iterations) at a load of 3 to 13: 1.54 and 1.48
against 1.35 and 1.17 without the JIT (1.14 and 1.26 times) and 0.92 and 0.74 for the build
before (0.68 and 0.63 times); at a load of 15 to 40 the JIT stayed below `BL_JIT=0` (0.59 to 0.96
times in 5 rounds, the build before 0.70 to 1.21), as the compiles of the first iteration and V8's
optimizing tier wait for CPU. nytimes.com's section pages one after the other: 54 of the second
page's 95 compiles and 89 of the third page's 110 reuse a module (Wikipedia articles compile one
or two functions). The cost is in the code: a function reads `ctx` and the metadata base at its
entry, a call entry its `CodeBlock`, a cell constant comes from memory. In the `jsc` shell (fixed
Octane workloads, instructions counted by perf, 2 rounds) 1.9 to 3.5 % more instructions for
whole runs (Richards 3.4, DeltaBlue 2.9, Crypto 2.0, RayTrace 2.5, NavierStokes 1.9 %); Octane in
the engine at a load of 17 to 30 varied up to 2.7 times between runs of the same build, and the
medians of 4 rounds were 0.72 to 0.98 times the build before (this build first in every round);
a measurement at a low load is open.

Runtime module (#673, 2026-12-03, local, Chromium host, against the build of #672). Median size of
a new module on 20min.ch's Back and blick.ch's tap with the renderer at a fourth of the CPU (logs
of `BL_JIT=2`, 2 runs each): up to 50 bytes of bytecode 689 to 694 and 833 bytes against 1643 and
1820 to 1833, 50 to 100 bytes 1432 to 1480 against 3508 to 3563, 100 to 200 bytes 2407 to 2520
against 4984 to 5915; all new WASM of the route 1.91 and 1.97 MB against 3.42 and 3.54 MB on
20min.ch, 1.57 and 1.74 against 2.76 and 2.82 MB on blick.ch (15 instead of 27 bytes per byte of
bytecode, 40 to 46 % less). `return o.a + i` is 790 bytes (`jit-size.js`). The JIT's compile
category in the profiles of those runs moved little: 1.2 and 1.7 % of 20min.ch's Back against 1.8
and 1.4 %, 2.7 and 2.9 % of blick.ch's tap against 2.9 and 2.4 %, and 1534 and 549 ms against
907 and 940 ms of a Speedometer subset (2 profiles each, the first with 264 against 39 ms in
`new WebAssembly.Instance`, which no other measurement showed). V8 compiles a module's functions lazily, at their first call,
so `new WebAssembly.Module` decodes and validates, at a cost that falls less than the bytes: the
same 43 modules of Octane in Chromium took 95 to 107 against 111 to 122 us each (13 % less for 39 %
fewer bytes, 3 rounds), their instances 6 to 7 us with or without the imports. What the shared
helpers save as well, Liftoff's and TurboFan's compile of every module's copy at its first call,
falls into other categories of the profile. Speed, with the noise of a loaded host: Octane in the
`jsc` shell with both builds running at once on fixed workloads (4 rounds), 15 to 25 % fewer user
cycles for each of Richards, DeltaBlue, Crypto, RayTrace, NavierStokes and EarleyBoyer, whose
wall times at a load of 12 to 19 varied by up to 1.8 times between rounds; `jit-calls.js` 7.8 and
8.4 billion cycles in WASM against 8.6 and 9.9 (perf, the same calls). Octane in the engine (3
interleaved rounds, load 5 to 10) geomean 2915 against 2621; the JetStream subset with both
builds running at once (3 rounds, load 10 to 16) 0.989 to 0.994 times the build before, run one
after the other 0.85 to 1.30 times (6 rounds); the Speedometer subset 0.79 to 1.15
(median 0.93) against 0.80 to 1.08 (median 0.89). peet.ws's managed widget at a load of about 10
(5 interleaved runs, profiled): from `fo` to the checkbox 39.5 to 79.3 s (median 55.4) against
34.2 to 73.1 s (median 64.2), the helpers 15.4 against 15.6 % of the engine thread there. With
every helper imported (an earlier build), NavierStokes took 1.9 times the cycles in compiled code:
V8 had inlined the out-of-line functions of its double arithmetic, so the small helpers stay in
each module.

Warm-up base (#674, 2026-12-03, local, Chromium host, one build with `BL_JIT_WARMUP_BASE`). The
log of `BL_JIT=2` now gives every compile's cost: on the full Speedometer list a new module of up
to 50 bytes of bytecode took (medians) 89 us in our compiler, 204 us in `new WebAssembly.Module`
and 39 us for the instance, of 200 to 500 bytes 214, 250 and 44 us, of 500 to 2000 bytes 390, 285
and 45 us, above that 1.7 and 0.73 ms; a module that was there skips the 0.2 ms (the lookup and
compare 0 to 30 us). So a small function costs about 0.35 ms plus Liftoff's compile at its first
call, a fixed cost that alone would allow a lower base. The full list (2 iterations, 5 interleaved
rounds at a load of 2 to 10) against `BL_JIT=0` (1.84 to 1.91): base 64 0.77 to 1.01 times
(median 0.83), 32 0.62 to 1.05 (0.76), 16 0.91 to 1.02 (0.97), its slowest suites NewsSite-Next
0.75 and NewsSite-Nuxt 0.86, Editor-CodeMirror 1.43 (0.85 with 64); 2149 compiles instead of 1307.
On routes it was slower (4x slowdown of the renderer, 3 profiled runs each, medians): 20min.ch's
Back compiled 1070 functions instead of 443 (2.3 instead of 1.0 s of compile cost by the log), the
interpreted code that compiled code calls fell from 19.8 to 17.2 % of the engine thread, the JIT's
compile category rose from 1.5 to 2.7 %, the article's content came after 56.8 instead of 48.1 s
and the longest task took 30.1 instead of 29.4 s; blick.ch's tap 20.9 instead of 22.7 %
interpreted callees, compiles 4.8 instead of 3.0 %, content after 27.3 instead of 21.3 s, longest
task 8.7 instead of 4.9 s. Loads at 1x (2 rounds, longest task): netflix 1.73 against 1.68 s,
duolingo 2.80 against 2.61 s, coursera 2.14 against 1.96 s, tiktok 2.11 against 3.77 s. The base
stays 64: most of the interpreted time under compiled code is in functions that run too seldom
per route to warm up even at 16 fires (about 900 calls), and the extra compiles cost more than
they save there.

Calls without C++ (#675, 2026-12-03, local, Chromium host, against the build before). In the
`jsc` shell (ns per call, `jit-calls.js`): `Math.max(a, b)` 38 against 111, `String.fromCharCode`
32 against 107, `push` 41 against 106; a compiled callee with missing arguments 35 against 133;
`f.apply(this, arguments)` 180 against 241, a spread call 144 against 199; Octane's RayTrace 1.18
times (paired runs). On routes (4x slowdown, 3 interleaved runs each, medians): 20min.ch's Back
0.6 against 2.8 % of the engine thread in the C++ call path (the calls category 4.4 against 6.6 %),
the article's content after 53.4 against 55.5 s; blick.ch's tap 0.9 against 3.7 % (calls 7.7
against 10.3 %); its content comes after 10 to 13 s or, in runs with a long task of about 8 s that
the site starts in some of them in every build, after 17 to 32 s (17.3 to 20.8 against 25.4 to
31.5 s there). An instrumented build counted the host calls: before the constant callees, 25 to
40 % of them still went through C++, nearly all from constant callees, which their sites never
gave to `compiledCall`; with them 2.0 and 2.3 % (`InternalFunction`s, the builtin
constructors called as functions, about 250000 per route, against 11 to 12.5 million in WASM). Octane in the engine (6
rounds, order alternating; a series without and one with the constant callees): RayTrace 1.09
and 1.11 times (medians of the rounds' ratios), PdfJS 1.10 and 1.16, Box2D 1.10 and 1.07, no test
below 0.97 (DeltaBlue 1.05 and 0.97); single
rounds swing by 25 % for the whole suite at once, so only the medians count. peet.ws's managed
widget at 4x showed its checkbox in 1 of 12 runs (both builds), so the first 100 s after `fo`
were compared: `callFromCompiledCode` 2.2 to 3.6 % self in both, the calls category 13.3 to 14.6 %;
below it, 65 % of the time is JSC's generic call of interpreted callees (the VM's handlers),
which this did not change. A negative cache for `CodeBlock`s without
compiled code in `wasmJITEnter` was not built: its hash lookup is about 21 % of `slow_path_enter`
self time, about 0.7 % of blick.ch's tap, under the 1 % that would pay for it.

The challenge VM's slow paths (#676, 2026-12-04, local, Chromium host, against the build of
#675). In the `jsc` shell (fastest of 7, 3 interleaved rounds, ns per operation): a `switch` of 40
sparse int cases 30 to 32.5 against 65 to 77.5, `===` of two equal 100-character strings that are
no atoms 25 to 27.5 against 80 to 92.5 (8-bit) and 27.5 to 30 against 180 to 190 (16-bit); 10 keys
added to `{}` 300 to 350 against 350 to 750, where the 7th key (the one that needs a butterfly)
costs 40 to 60 instead of 120 to 180 ns and the rest is the same: `new_object` calls C++ and each
cached keyed store is about 25 ns. peet.ws's managed widget at 4x, CPU profiles of the engine
thread (self time, a profile per phase, as V8's profiler keeps about 75 s): in the second phase
(from the first of `pat` and `ci` to the other) `putByValFromCompiledCode` with
`JSObject::putInlineSlow` 0.12 and 0.17 % against 4.68 and 4.94 %, the C++ of `switch_imm` 0.00
against 1.47 and 1.70 %, `JSString::equalSlowCase` with its slow path entries 0.17 and 0.26 %
against 4.40 and 5.35 %; in the first phase (from `fo`) 0.08 against 1.26 %, 0.00 against 0.58 %
and 0.29 against 2.20 %. A build with the reallocating transitions but the old rule for the
prototype chain still had 3.53 % in `putByValFromCompiledCode` (no reallocating transition reached
it): the writes there were by objects whose class has a getter. The time of the phases varies
more between runs than these paths took (8 timed runs each, order alternating, load 1.5 to 5.5):
the first phase 11.5 to 30.0 s (median 14.0) against 12.0 to 46.6 s (median 20.8), the second
3.7 to 56.7 s (median 38.7) against 5.8 to 49.5 s (median 23.2), both together median 52.5
against 50.4 s, from `fo` to the checkbox 63.8 to 86.3 s (median 74.8) against 65.7 to 89.0 s
(median 76.1); the engine thread was busy 48.9 and 34.6 against 61.2 and 59.3 s of the profiled
second phases. The Turnstile A/Bs of #673
and #675 ran the build of #672 for both sides (their demo site linked it whatever engine the
script was given), so their Turnstile numbers compare that build with itself.

Objects and closure scopes without C++ (#677, 2026-12-04, local, Chromium host, against the build
of #676). Octane in the engine, 5 interleaved rounds at a load of 2 to 8, medians: EarleyBoyer
4771 against 4285 (1.11 times, the median of the rounds' ratios 1.12), Splay 5052 against 4515
(1.12, 1.08), RayTrace 2913 against 2695 (1.08, 1.07), the geomean 1.03 times; a build with only
objects measured 1.12, 1.07 and 1.12 for the three, the geomean 1.01. CPU profiles of the engine
thread per benchmark (Octane's marks): the slow paths of `create_this` and `new_object` from
compiled code fell from 11.5 % of EarleyBoyer, 7.6 % of RayTrace and 7.9 + 1.3 % of Splay to
0.56, 0.29 and 0.20 + 0.33 %; what remains is mostly the allocator's slow case (a new block swept, which every
allocation pays) and the C++ trip to the free list's next interval, which JSC's JITs take inline
and this one left to the slow path until #685. `create_lexical_environment` from compiled code fell from
1.2 % of EarleyBoyer to about 0.1 %. 20min.ch's Back at 4x (2 profiles each): `new_object` from
compiled code 0.2 and 0.2 % of the engine thread against 0.6 and 0.8 %, `create_this` under 0.1
against 0.2 and 0.3 %, `create_lexical_environment` 0.2 and 0.1 against 0.6 and 0.4 % (scopes
whose symbol table was still a singleton at the compile keep the slow path). In the `jsc` shell (fastest of 7, 3 interleaved
rounds, ns per operation): `{}` 11 to 13.3 against 28 to 38 (2.6 times), `new E()` of an empty
`E` 31 to 37 against 58 to 75 (1.9 times), `new C(i)` that sets a property 37 to 47 against 61 to
73 (1.6 times: the call of `C` and the property's transition now cost more than the object), a
call that makes a closure's scope 64 to 78 against 80 to 104. `BL_JIT=0` is unchanged. A variant
with the helpers in each module instead of the runtime module made a module with one `{}` 643
instead of 507 bytes (450 before) and was no faster. Left: `create_direct_arguments` (4.8 % of
RayTrace, 1.1 % of EarleyBoyer), `put_by_id` transitions (13 % of Splay) and `new_func_exp`.

Strict equality against constants, double elements and string reads (#678, 2026-12-04, local,
Chromium host, against the build of #677). In the `jsc` shell (fastest of 7, 3 interleaved
rounds, ns per operation): `v === "abc"` over atoms, strings made at run time and objects 2.67
against 7.0 to 7.33 (2.6 times), by kind an atom 6.3 to 6.7 against 9.3 to 11, a string made at
run time of the same text 6.3 against 14.3 to 16, of another text 5.7 against 12 to 13.7;
`a[i] = a[i - 1] * 0.5` over a double array 10.0 to 11.0 against 18.7 to 19.7 (1.8 to 1.9 times:
the element read and write fell from about 14.5 to 4.7 ns, a copy `a[i] = a[i - 1]` 7.7 to 8.0
against 17 to 17.3, the multiply stays about 3 ns out of line); `s[name]` of a string method with
its call 28 to 29 against 81 to 90, `s[i]` 47 to 51 against 73 to 76. A variant that made a read
double of an int32's value an int32 was 1.7 ns slower per element (11.7 against 10.0). Octane in
the engine (3 rounds of both engines at once): NavierStokes 1.76 times (3700 against 2157; 1.50
times the build of #672 in 3 more pairs), its element helper 2.4 instead of 36.5 % of its
profile, PdfJS 1.16 times, the geomean 1.04 times (per round 1.04, 0.99 and 1.05); Richards
measured 0.91 in that series and 1.01 in 4 more pairs of only Richards and DeltaBlue. Turnstile's
managed widget at 4x on a phone profile (2 runs per build, each with its own demo site; V8's
profiler kept 10 to 37 s of each second phase): the out-of-line function of `jstricteq` 0.6,
0.4, 1.7 and 0.4 % of the second phase (two series) against 0.3, 2.4, 2.3 and 1.3 %, the interpreter's
slow path of `get_by_val` 1.8 and 2.2 % of the first phase against 4.9 and 4.5 %; from `fo` to
the checkbox 123, 118, 116 and 123 s against 121, 114, 125 and 110 s (the phases' times vary
more between runs than these paths took: the second phase 10 to 79 s in both builds). A
`BL_JIT=2` run counted why element reads still reached C++: before, 59 % were primitive strings
read by name (`charCodeAt` 58 % and `length` 42 % of those), 36 % objects with string keys the
megamorphic cache missed, 4 % symbols, none a double index (which the design had expected);
with the string reads 0.04 % strings, 85 % objects with string keys, 9.5 % symbols, and half as
many misses in the same time.

Writes by name through the megamorphic cache, arguments objects and `apply(this, arguments)`
(#679, 2026-12-04, local, Chromium host, against the build of #678). Octane in the engine (6
rounds of both engines at once, median of the per-round ratios): Splay 1.24, TypeScript 1.11,
RayTrace 1.23 times, the geomean 1.03; RegExp 0.95 and PdfJS 0.97, which were 1.03 and 0.95 in 4
sequential pairs of only those two (runs of one build vary by up to 20 %) and whose profiles show
none of the changed paths. `llint_slow_path_put_by_id` from compiled code 2.0 % of Splay instead
of 14.9 % (what is left: writes that shadow the prototype's `left` and `right`, in either order)
and 1.0 % of TypeScript instead of 10.4 %; the C++ of varargs calls and arguments objects 1.4 % of
RayTrace. In the `jsc` shell (fastest of 7, ns per operation): the 7th to 10th names added to `{}`
50 against 120 (2.4 times), to `new E()` 70 against 117 (1.7 times), a site that replaces a
property of two shapes 28 to 33 against 102 to 108, `f.apply(this, arguments)` 87 against 155 to
157 (1.8 times), a strict function's tail call with a sloppy function's arguments object 88 to 97
against 210 to 217, a host callee 78 to 100 against 185 to 187, `Function.prototype.apply.call`
113 to 117 against 250 to 253; making an arguments object 93 to 103 against 107 to 113 (the call
around it costs most). The runtime module has 29 functions of 16.6 KB instead of 25 of 15.4 KB.

Callees of compiled code (#680, 2026-12-04, local, Chromium host, slowd at 4x on a phone profile,
against the build of #679). A `BL_JIT=2` counter of the calls through `callInFrame` by reason
sized the design: in Turnstile's challenge 2.1 million by 64 s, 1.66 million of them the typed
array `length` getter of keyed reads (a host function, which `callInFrame` called without the
callee table) and 440000 calls of 297 callees not compiled yet, the VM's handlers of 9 bytes to 35 KB
of bytecode, up to 17000 times each through JSC's generic call while their warm-up ran; on
20min.ch about a million on the engine thread, 832000 of them to 3412 callees not compiled, 203000
not a `JSFunction`. With the credit and the getters from the table: 131000 by 48 s in the challenge
(81 % callees not compiled, 18 % host functions that `Function.prototype.call` reaches, `charCodeAt`
and `push`), under 65536 in the whole 20min.ch run. Turnstile (2 profiled runs per build): the
C++ call path (`callFromCompiledCode`, `callInFrame`, `executeCall`, `vmEntryToJavaScript`,
`slow_path_enter`) 3.3 and 2.5 % of the second phase against 5.4 and 7.1 %, the interpreter's
dispatch 5.9 and 2.0 % against 8.5 and 10.8 % (one second phase lasted only 2.8 s; from `fo` to
`ci` 3.8 and 4.5 against 6.8 and 6.6 %, and 8.2 and 7.3 against 13.4 and 12.8 %); 5 timed runs
in alternating order: from `fo` to the checkbox a median of 61.4 against 64.4 s (54 to 68 against
63 to 74 s), `ci` answered 200 in 5 against 4 runs. Routes (3 profiled runs each, alternating):
on 20min.ch's Back interpreted code called from compiled code 16.9 % of the engine thread against
19.5 % (medians), the JIT's compiles 1.8 against 1.5 %, content after 60.7 against 77.2 s, the
longest task 28.6 against 30.2 s; on blick.ch's tap 15.8 against 19.4 %, compiles 2.8 against 2.2
%, the article's heading after 21.5 against 17.9 s (base 15.8 to 38.1 s in 6 runs, median 25.5)
and the longest task 5.8 against 11.7 s. A credit of one fire per 4 or 2 calls took more
interpreted code away (4: 18 and 32 % less, 2: 42 and 46 % less) but cost more compiles than the
budget of one point (4: 0.7 and 1.2 points more, 2: 1.8 and 2.4) and gave no earlier content;
in the challenge's second phase 4 measured 2.3 and 3.4 % for the call path and 4.5 and 3.2 % for
dispatch. Speedometer (3 rounds of both engines at once): 1.04 times `BL_JIT=0` (per round 1.04, 1.06 and 0.99; 0.99 before). In the `jsc` shell an
interpreted callee entered in place costs about the same as through `JSC::call` (30 to 45 ns, the
VM entry itself), and a table of 64 handlers called 300 times each took 24 to 43 instead of 29
to 113 ms in its first round.

Keyed reads of cold code and of `window` through the megamorphic cache (#681, 2026-12-05, local,
Chromium host, slowd at 4x on a phone profile, against the build of #680; tried and reverted):
the interpreter's slow paths of `get_by_val`, `put_by_val` and `in_by_val` looked up and filled
the cache with the JIT's rules, reads through the realm's own window proxy used its global
object's entries, and the window's interface objects became data properties at their first read.
In the engine at 1x those reads alone got faster (a constructor by its global name 14 times
compiled and 2.7 times interpreted, `window[name]` 2.5 times compiled), but the targets did not:
Turnstile's first phase (`fo` to `pat`) took a median of 24.9 against 15.4 s in 5 runs each (11.7
to 37 s in both builds; its length follows the server's answer to `pat`), the keyed slow paths and
`PropertySlot::customGetter` 4.8 and 5.5 against 4.1 and 6.4 % of it. Their time fell by about
half, but most of the challenge's window reads make interface objects (about 2 s of each first
phase in both builds, once per realm and name in the many frames it makes), and the reads no
cache holds (custom attributes such as `document` and `navigator`, absences and prototype names
through the window) remain. On 20min.ch's Back and blick.ch's tap the inclusive time of the keyed
slow paths stayed within 10 % (the cache's epoch moves at every GC and every change of a
prototype, which route code makes all the time), the interpreter's slow paths category 3.6 to
3.8 against 3.0 to 3.1 % and 4.4 to 5.1 against 4.8 to 5.1 %.

Fewer frame stores (#682, 2026-12-05, local, against the build of #681; tried and reverted): with
JSC's liveness of locals (`BytecodeLivenessAnalysis`), a register a fast path wrote stayed in its
locals of the pool, dirty, and reached the frame only where something reads it: before the calls
that read it (its instruction's slow paths and helpers as an operand, every call for a cell or a
value of unknown tag, for the collector, #60), at exits with a status (exceptions, tail calls, the
exit at a loop hint), before a jump to a block where it is live and at the end of its block. A
register dead or written again before such a point was never stored; one read and written by the
same instruction (`x = x + 1`) kept its old value for the paths that had not written it yet
(path bits that flow along the WASM control flow), else it was stored at the instruction's start.
A block whose only entry is the fall through or one forward jump from an earlier block (an `else`,
the second arm of `?:`) kept the pool. Correct in every test (`tests/jsc/run.sh` with the JIT off
and on, with `BL_JIT=4`, the new `jit-dead-stores.js` with the same digest of results as the
interpreter, also while the GC collects continuously), but no gain where it counts. In the `jsc`
shell a loop of int32 arithmetic with temporaries took 30 instead of 36 ms and an array sum 28
instead of 30 ms; a first version stored a dirty register again at every slow path of the later
instructions until it died: NavierStokes (all doubles, every arithmetic takes its out-of-line
call) 8 to 10 % slower and a VM's module 6.8 % larger, after it once at the instruction's start
instead: NavierStokes equal (3801 to 3828 against 3721 to 3924), the module 1.1 % larger, `s = s ^
c` and `s = s + j` 86.0 and 115.9 bytes per statement against 83.0 and 112.9. Octane in the engine,
both builds at the same time, 5 rounds: a geomean of 1.00 (per round 0.99, 0.98, 1.00, 1.03, 1.01;
Richards 1.06, DeltaBlue 1.01, Crypto 1.08, zlib 1.08, TypeScript 0.96) and, with the carry across
forward jumps, 1.02 (1.00, 1.00, 1.02, 1.02, 1.02; Richards 0.99, DeltaBlue 0.99, Crypto 1.04, zlib
1.07, NavierStokes 0.96, PdfJS 0.95), against the criterion of 1.06 and each of those four at least
1.05. Our compiler took 31 % longer (TypeScript's 421 compiles 203 against 155 ms, the liveness
analysis 32 ms of it). Turnstile at 4x (2 profiled runs each, a token in all 4): compiled bodies
40.7 and 35.6 % of the second phase against 47.7 and 46.8 %, but the phases' lengths differed too
much to compare their time (34.9 and 6.1 s sampled against 29.2 and 2.5 s); from `fo` to the
checkbox 92.2 and 119.2 against 113.0 and 120.5 s. A store of a register is one `i64.store` that
V8 issues next to the work around it; only temporaries that die within a chain of blocks are
saved, and every value live across a block's end is still stored there.

Time warm-up for every warm function (#683, 2026-12-05, not taken; local, Chromium host, phone
profile, every renderer thread at a fourth of the CPU by cgroup). Tried: a function from 512 bytes
of bytecode took part in the sampled time warm-up once it reached the base of its warm-up (64
fires) or got a fire from calls of compiled code (from 2688 bytes from its first fire, as before),
and compiled once its sampled time reached 4 times the estimated cost of its compile, at least
15 ms: the thread's measured cost per byte of bytecode (every compile timed, our compiler, V8's
module and the instance; an average decaying by an eighth per compile over fresh compiles of 512
bytes or more) plus as much again for Liftoff. Correct in every suite (`tests/jsc/run.sh` with the
JIT off and on, the engine and core suites); a 1 KB function that ran about 60 ms in 4 calls
compiled by its time after 80 of its 240 fires, the 2.5 KB handlers of a table called from
compiled code after 170 to 1800 calls instead of about 3000. Turnstile's managed widget (5
alternated timed runs each): `pat` a median 22.2 s after `fo` against 13.7 s, the checkbox after
62.8 against 70.9 s (58.8 to 93.4 against 58.5 to 190.3 s), a token in every run and `ci` with 200
in 4 of 5 for both; factors 2 and 8 (3 runs each) `pat` after 17.3 and 18.3 s, the checkbox after
64.6 and 60.8 s. In 2 profiled runs each the interpreted share of the first phase's JS was 47.9 and
35.6 % against 49.4 and 47.3 % (0.86 times, against a goal of 0.7), the phase took 22.4 and 33.3 s
against 20.4 and 20.2 s, the JIT's compiles 2.3 against 2.2 % of it; 46 functions compiled by
their time in a run. At a fourth of the CPU the measured cost was 2 to 7 us per byte (0.5 to 1 on
a desktop), so the threshold of 16 to 56 us of interpreted time per byte came later than the fixed
9 us per byte before for the large functions; mid-sized handlers compiled by their time at 15 to
80 ms, some 1.5 to 3 times sooner than by their fires (a handler of 1230 bytes after 97 instead of
269 fires), others at about the fires they needed anyway. Most of the interpreted time under
compiled code is where no time warm-up reaches: callees under 512 bytes, functions without a loop
(a sample at a function's entry goes to its caller, a compiled dispatch), code that runs a few
times. Routes stayed open: a first series ran the old engine on both sides, as the demo site's
`engine/` link decides the engine and not the folder handed to the harness, and showed that the
order within a pair moves the result more than the guard of 10 %: 20min.ch's Back 34 to 59 s in
the first run of each pair and 18 to 23 s in the second, blick.ch's tap 12.3 against 15.6 s, with
the same engine; the series with both engines (same order) gave the same pattern (20.1 against
38.5 s and 16.3 against 13.2 s). On 20min.ch that order effect is the site's CDN: a run within
about 100 s of the previous run's Back gets the full home page data for Next's prefetch and
renders Back in one step, a later one fetches it again on Back ([status.md](status.md), routes).

Lean calls between compiled functions and forwarding in WASM (#684, 2026-12-05; local, `jsc`
shell fastest of 7 in 3 interleaved rounds, ns per call, against #683). `f["call"](t, x)` to a
compiled function 55.5 against 95.5, `f.call.call(...)` 50 against 84, a bound function 36
against 65, `charCodeAt["call"](s, i)` 60.5 against 130.5 and `push["call"]` 66 against 136; `f.call`
(the bytecode's shortcut) 33 against 35, a monomorphic call 25.5 against 25.5 (8 to 10 % less in
earlier rounds), a site of 64 callees 47 against 48.5, a bound function with an argument of its own
(C++ as before) 315 against 309. The criteria were 2 times for `call` to a compiled function and
1.15 times for the monomorphic call. The runtime's `compiledCall` is 510 bytes with 15 locals
instead of 1419 with 22, `compiledCallMiss` 1696 and `compiledTailCalls` 531 bytes, the runtime
module 18.0 instead of 16.6 KB. A copy of the common case in every module (so V8 could inline it,
which it does only within a module and up to about 500 bytes) made modules 10 to 21 % larger
(DeltaBlue 152.5 to 178.7 KB) for DeltaBlue 1.03 to 1.06 and Richards 1.00 times and was not
kept (criterion 1.05 for both at most 3 % more bytes). Octane in the engine, both builds at the same
time, 5 rounds: Richards, DeltaBlue and RayTrace a geomean of 1.02 (1.015, 0.993, 1.044) and all
tests 1.01 in quiet rounds, 1.03 while the core suite ran beside them (criterion 1.05). Turnstile at
4x (phone profile, 3 profiled runs each, a token in every run): `compiledCall` with its miss and
tail calls, `callInFrame`, `callTableTarget` and `callFromCompiledCode` were a median 10.5 % of the
first phase against 11.0 % (criterion at least 30 % less) and 10.0 against 10.6 % of the second;
their C++ fell from 5.4 to 1.4 to 2.4 % of the first phase, but `compiledCallMiss` took 3.1 to
5.0 %: the forwarded and host calls that went through C++ now run there, and the common case
stayed at about 5 %.

Closures, ropes and the next interval of a free list in WASM (#685, 2026-12-06; local, against
#684). The `jsc` shell, fastest of 7, ns per iteration: an arrow per iteration 13 against 28 to 29,
a function expression 33 against 49 to 51, an arrow over the loop's `let` 24 against 39 to 42
(criterion 2 times for a closure per iteration), `s = s + c` 18 against 63 to 67 (16-bit 17 against
64 to 65, criterion 2 times), template literals `${a}-${b}` 26 against 94 to 96 and `x${a}` 20
against 80 to 86 (criterion 1.5 times). Octane in the engine, both builds at the same time, 6
rounds: Splay 1.12 (criterion 1.03), all tests 1.02, none below 0.98 (criterion 0.97), and 4 rounds
of the final build beside a test suite: Splay 1.04, all tests 1.01, none below 0.975; JetStream's
subset, 4 rounds: base64-SP 1.33 to 1.40 (criterion 1.15), the geomean 1.04 (criterion 1.02). The
first version made ropes in op_add's own out-of-line function: 36 bytes more, which V8 then inlined
at fewer sites of numbers, NavierStokes 5.5 % more instructions in the `jsc` shell and 0.95 in the
engine, Gameboy 0.95; with the ropes in `StringAdd` the instructions are those of #684 again.
Turnstile at 4x (phone profile, profiled runs; the trace holds about 83 s, so only runs with an
early `ci` show the phase up to the checkbox): `new_func_exp` from compiled code 0.26 and 0.29 % of
that phase in the two runs that hold most of it (23 and 32 s busy), 0.72 % in one with 15 s
(criterion 0.3 %, 2.0 % before), 0.0 to 0.6 % of the first two phases against 0.5 to 2.6 %; what is
left comes from a few compiled functions of the challenge that make closures the compiled path
leaves to C++ (computed names, the end of a block's free list, where C++ sweeps the next block).
20min.ch's Back at 4x: `new_func_exp` from compiled code 0.03 and 0.08 % of the engine thread (0.06
to 0.22 % with the builds before the free list's next interval) against 0.53 and 0.54 % (criterion
0.1 %), what is left mostly the allocator's slow case (sweeping a block). A site made closures in
WASM first from the third closure of its executable (the singleton watchpoint invalidated by the
second); as nothing in this build reads that watchpoint, the compile invalidates it, and the free
list's next interval, which went to C++, is taken in WASM for every allocation.

The remaining out-of-line paths by a reason counter (#686, 2026-12-06; local, against #685).
`BL_JIT=2` on #685: hash-map entered C++ for `switch_string` (35 % of its slow entries), the
out-of-line `===` of two atoms (29.5 %), holes of arrays (22.6 %) and `getById` (11 %); Air the
out-of-line `===` of two symbols (72 %); tagcloud `<` of two atoms in C++ (12.7 %) and scope
reads with var injection checks; async-fs arithmetic of doubles; Turnstile's phase from `ci` to
the checkbox `===` of a string and a substring (46 %) and of a string and `undefined` (9.5 %).
After the change the entries of switches, holes, var injection and symbols are gone; the
string and substring stay (they compare characters), and typed arrays' `length` by key
(5.9 % of the challenge's entries) and Gameboy's `get_length` of a Uint8Array (51 % of its
entries) go through the getter in C++. Engine, both builds at the same time, two series of 4
rounds: JetStream's subset 1.049 and 1.038 (criterion 1.05), hash-map 1.23 and 1.17 (criterion
1.10), tagcloud 1.21 and 1.22, Air 1.12 and 0.99 (0.62 to 1.14 per round in the second),
async-fs 1.00 and 0.99 (criterion two of the three at 1.05), acorn 0.94 and 0.96; Octane 0.99
and 0.99, NavierStokes 0.94 and 0.95, PdfJS 1.02 and 0.90, Gameboy 0.95 and 1.01; 8 more rounds of five tests: NavierStokes 0.99, PdfJS 0.97 (0.66 to 1.29 per round), Gameboy 1.00, Richards 1.02, Splay 0.97
(criterion none below 0.97). In the `jsc` shell NavierStokes runs 1.2 % and PdfJS 0.9 % more
instructions at no slower time. Turnstile at 4x, with a trace buffer of 1 GB that holds the
whole run (the default held 76 to 83 s, so most runs ended before `ci`), the builds alternating:
out-of-line `===` plus element and keyed C++ 5.0 and 4.3 % of the phase from `ci` to the checkbox
in the two runs with 32 and 82 s of it (a third had 7 s) against 4.2, 3.5 and 3.8 % with #685
(criterion half of 3.5 + 3.2 %, measured earlier with the short trace): no change, as the largest
`===` there, a string against a substring, still calls the function.
A shortcut for the typed array `length` getter in C++ (before the call through the callee
table) changed a loop's instructions in the `jsc` shell by about 2 %, not for the better, and
was not kept: the cost is the entry into C++ and the lookup, so the path belongs in WASM. Relational compares of
strings stay in C++.

Small leaf callees inlined (#687, 2026-12-06; local, against #686). Octane in the engine, both
builds at the same time, 5 rounds: Richards 1.13, DeltaBlue 1.27, RayTrace 0.98 (its hot callees
construct objects), all tests 1.04, none below 0.98; bytes of functions compiled in both builds
4.8 % more, DeltaBlue 29 %. With callees up to 256 bytes Richards 1.16 and DeltaBlue 1.11, but
7.6 % more bytes, and JetStream's cdjs 1.10 and ai-astar 1.20. The frame's check and header from
the runtime module instead of a function of the module cost half the gain.

`===` of two strings and typed arrays' `length` in WASM (#688, 2026-12-06; local, the `jsc`
shell against #687, fastest of 12 alternated rounds): `u8["length"]` from 116 to 122 to 21 ns per
iteration (5.7 times), `u8.length` 5.2 times; the compare of two cells of the same atom from about
8 to 3 ns, of a string and a precomputed substring from about 10 to 7.5 ns (1.4 times, criterion
2); with the substring made in the loop the loop is about as fast as before, as making it costs
51 to 56 of its 66 to 71 ns. The four `BL_JIT=2` entries targeted (`===` of a string and a
substring and of two atoms, typed arrays' `length` by key and by `get_length` in C++) are gone.

Calls of host functions and getters without the miss path or C++ (#689, 2026-12-07; local,
against #688). The `jsc` shell, fastest of alternated rounds: `charCodeAt` called through `s[k]`
2.08 times, `String.fromCharCode` through a variable 3.53 times, `push` through a key 1.79 times,
a keyed read of a compiled getter 1.60 times (criteria 2, 1.5, 1.5, 1.5); `Math.max`,
`String.fromCharCode` and `array.push` by name 3.0 to 3.6 times; `f["call"]` and
`charCodeAt["call"]` 0.93 and 0.91 times (the forwarding now passes the host check first), a VM
of 8 handlers 1.02. Turnstile at 4x (phone profile, 4 profiled runs per build, alternated): in
the first phase the miss path fell from 4.1 to 4.6 % of the phase to 0.9 to 2.8 % (median 1.1,
criterion 2.0) and `compiledCallHost` took 0.8 to 2.0 %; all call groups together 11.7 to 14.5 %
against 13.2 to 16.0 % (about 15 % less, criterion 25 %); `callInFrame` stayed at 1.2 to 3.8
against 1.9 to 5.2 % (criterion half): it is mostly interpreted callees that compiled code
enters in place (`CLoop::execute` under it), not getters or host functions. In the second phase
all call groups 7.4 to 12.9 against 9.8 to 12.9 %, no change; `fo` to the checkbox 91.6 to 103.5
against 97.7 to 110.3 s. Engine, both builds at the same time, 4 rounds: JetStream's subset 1.037
(rounds 1.025 to 1.093; ai-astar 1.20, async-fs 1.11, base64 1.09, cdjs 1.06, acorn-wtb 0.91,
which 6 more rounds put at 0.98), Octane 1.011 (PdfJS 1.10, MandreelLatency 1.07; Splay 0.96 and
Box2D 0.97, with 6 more rounds 0.98 and 0.99 over all 10). A compiled getter that the call
compiled once saw the number 0 as `this` (a collection test found it): C++ had written its
frame below the C loop's stack pointer, which an allocation clears.

Doubles in compiled code (#690, 2026-12-07; local, against #689, a machine that other jobs loaded
between 4 and 44). `BL_JIT=2`, entries of the out-of-line functions: Octane's `+`, `-` and `*` of
a double and a number from 185.7 to 1.6 million, `/` from 25.9 million to none, bit operations of
an int32 and a double from 2.6 million to none; Turnstile at 4x (phone profile) `+`, `-` and `*`
of such mixes from 5.75 million to none and `&`, `|` and `^` from 5.39 to 0.22 million (sites
compiled before their profile saw a double). In Turnstile's second phase (5 profiled runs per
build, alternated) the out-of-line functions of arithmetic and bit operations took 0.23 to 0.38 %
of the phase before and 0.00 to 0.01 % now (criterion half): V8 had inlined them, so the time was
small. `fo` to `ci` over 10 alternated runs per build is two groups, 20 to 40 s and 59 to 97 s
(the challenge's own course): medians 51.6 against 36.4 s with 5 against 4 runs in the slow
group, within the groups 24.7 against 26.9 s and 73.1 against 78.0 s; `fo` to the checkbox 96.0
against 92.6 s. Engine, both builds at the same time, 10 rounds: Octane 1.025 (rounds 1.00 to
1.07; criterion 1.03) with NavierStokes 1.29 (every round 1.22 to 1.42, criterion 1.15), Gameboy
1.06, Box2D 1.05, MandreelLatency 0.96 and SplayLatency 0.97 (criterion none below 0.97);
JetStream's subset 1.006 (rounds 0.95 to 1.08; criterion 1.02) with async-fs 1.22 (criterion
1.10) and stanford-crypto-aes 1.08; hash-map 0.95 (rounds 0.71 to 1.27), in the `jsc` shell the
same or faster. Octane's WASM 0.4 % more bytes (criterion 4 %); `s = s + j` 117 bytes instead
of 113, `s = s ^ c` 79 instead of 83, `d = d * h` at a site of doubles 155 instead of 131. The
out-of-line `/` had made an int32 of any integral quotient but 0, also of doubles, and a double
of 0, unlike the interpreter (`tests/jsc/jit-doubles.js` found it).

VM operations in helpers (#691, 2026-12-07; local, against #690, a machine that other jobs loaded
between 7 and 35). `BL_JIT=2`, C++ entries of the 8 operations from compiled code: Speedometer
(20 suites) 1.02 per other C++ entry before, none of them among the 40 largest entries now (each
below 0.5 % of its block), at least 95 % fewer; 20min's Back at 4x 1.98 and 2.26 per other entry
before, 0.016 and 0.010 now (99 % fewer; left: `in` of atoms that miss the megamorphic cache and
`this` of numbers). The profiled Back (2 runs per build): slow paths of element and keyed
operations from compiled code plus their C++ 2.27 and 1.94 % of the engine thread before, 0.23
and 0.20 % now; reads by name that miss to C++ the same in ms (1.12 to 1.92 % of a shorter thread),
so both together 3.49 and 3.07 against 1.60 and 2.12 %, 1.4 points (criterion 2). Content after
Back, 3 alternated runs: 85.1, 88.0 and 58.7 s before, 66.2, 77.1 and 46.5 s now. In the `jsc`
shell for-in over an object of 8 own properties reading `o[k]` 2.1 times as fast (median of 5
processes, fastest 2.6). Speedometer JIT against `BL_JIT=0`, both at the same time: 1.043, 0.993,
1.079, 1.009 and 1.026 (median 1.026 over 5 rounds, 1.043 over the first 3; criterion 1.04)
against 0.995 for #690 over 3 rounds; the build against #690 directly, both with the JIT at the
same time, 0.983 over 5 rounds (0.96 to 1.04); suites that looked slower in those pairs
(NewsSite-Next, CodeMirror) 1.04 and 1.06 over 8 alternated rounds one after the other. Bugs that
the tests found: offsets of a butterfly's length below its pointer given as `i32.load`'s unsigned
offset (an out-of-bounds read), and a mask of the enumerator's mode used as a boolean.

Data access of the long steps (#695, 2026-12-08; local, against #694, alternated runs, a machine
that other jobs loaded between 3 and 20). `BL_JIT=2` on tiktok.com (2 profiled runs per build, 45
s): in the longest step, which runs its bot defence's VM, the self time of `getByVal`, `keyedLoad`,
`putByVal` and `keyedStore` 19.6 and 18.0 % before, 5.1 and 4.6 % now (the step 5.2 and 4.6 s
against 4.2 and 3.5 s with the profiler); keyed C++ entries with a rope as key 765 and 464
thousand before, none now; reads by name of numbers 75 and 38 thousand, none;
`new_array_with_species` 39 and 18 thousand, 10 and 8 thousand (larger arrays);
`get_property_enumerator` 21 and 11 thousand, 10 and 9 thousand (objects with indexed properties,
which have no cached enumerator). 20min's Back at 4x (2 profiled runs per build): ScopedArguments
elements and `length` 479 thousand, reads by name of numbers 323 and 413 thousand,
`new_array_with_species` 705 and 676 thousand, jumps of an int32 and a double 324 and 422
thousand, `get_property_enumerator` 298 and 262 thousand before, none of them now. `+` of a string
and an int32 reached C++ on neither page (in the `jsc` shell it no longer does from compiled
code). The deepmerge of 20min's bundle (`4094-*.js`, line 22) stays at 6.4 to 7.9 % of the
profiled Back (4.2 to 5.0 s): its time is `in`, keyed reads and writes of atoms at sites of many
objects through the megamorphic cache, `Object.keys`, `concat`, `getOwnPropertySymbols` and the
waits of allocation, none of them an entry this step removes. Long steps: tiktok.com at 1x, 6
alternated rounds, median longest step 3.70 s before, 2.89 s now (22 % less). Turnstile at 4x
(slowd, phone, 5 runs each): the longest step of the first phase (from `fo` to `pat`, the VM step
of the challenge) median 9.9 against 10.2 s, the phase 16.4 against 16.3 s: its VM's keys are
atoms that the megamorphic cache already served. 20min's Back at 4x, 3 rounds of each way: the
longest step of the slow CDN way 24.8 s (median of 5 runs) against 24.6 s (4), of the fast way
22.5 against 22.6 s (a navigation). Octane in the engine, 4 alternated rounds on a quiet machine:
the build against #694 1.20, 1.01, 1.01 and 1.25, no test slower; Speedometer's subset 1.03 in
each of 3 rounds. In the `jsc` shell (quiet machine, median of 3): ScopedArguments elements 585
against 254 ms, `n.toFixed` of numbers 238 against 98 ms, a keyed read and write at a site of one
object 57 against 39 ms; a site of many objects pays the check: 20 shapes and one key 37 against
41 to 44 ms, 8 shapes and 16 keys (`jit-keyed.js`) 66 against 79 ms, 2.4 against 2.9 times an
element's access (guarded since by the exit count of `jit-exits.js`). The differential check of #692
(852 programs, 2000 of JSTests): no difference but the times of the speed tests and the GC abort of the shell with agent
threads, which the build before shows as well.

Calls inline at their site (#699, 2026-12-08; local and on the Moto G71, against #696, alternated
runs, a machine that other jobs loaded between 3 and 60; tried and reverted): a call site whose
interpreter call link saw one `JSFunction` with at most the site's arguments compared the callee
with its `CallSiteCache` (cell, epoch, a compiled function, its parameters), a site of several
callees (a VM's dispatch) looked the callee's executable up in the callee table itself; then the
room check, the frame header, the stack pointer, the depth and the `call_indirect` of
`compiledCall` were written at the site, a callee's loop returns and tail calls went on in a new
runtime helper, everything else called `compiledCall` as before. In functions of 16 KB of
bytecode or more only sites within a loop; an inline site was about 260 bytes of WASM more than
the helper's call. Correct in every test (a new test of callees changed at run time, a recompiled
callee, too few and too many arguments, exceptions, tail calls, loops called again, deep
recursion, another realm and the GC during the call, with the JIT off and on; the differential
check over 2000 of JSTests, 853 programs of the round and 260 generated programs of dispatch
sites whose callees change, also with the GC every 50 allocations: no difference). It moved the
cost of a call, but did not shorten the steps. `BL_JIT=2` profiles of Turnstile at a fourth of the
CPU (5 and 3 runs): `compiledCall` and `callInFrame` a median 9.9 against 3.8 % of the steps of at
least 10 s, all call groups 12.6 against 7.5 %. In the `jsc` shell a call 16 to 20 against 23 to
25 ns, a dispatch loop of 16 handlers 1.12 to 1.17 times as fast. Turnstile at a fourth of the CPU
(10 runs each): the longest step 19.1 against 19.5 s, the VM step of the first phase 10.2 against
10.6 s (criterion 8 % shorter), the first phase within 20 s in 7 and 6 of 10 runs (criterion
all); the Moto G71 (6 runs each): the longest step 24.5 against 19.6 s, the first phase within
20 s in 5 and 6 of 6. tiktok.com at 1x (6 rounds): the longest step 2.21 against 2.43 s.
Speedometer's subset 3 to 13 % slower (median ratios of 12 rounds of 6 tests and of 7 rounds of
20 tests, single rounds 0.83 to 1.65): in a logged run of its 20 tests the modules 6 % larger,
our compiler 31 % and V8's module compile 60 % longer, and short-lived code probably runs the
inline path in Liftoff where it called the optimized helper before. Octane within its spread. What the challenge's steps save in the
helper they spend in larger compiled code; the cost of a call stays in `compiledCall`.

The challenge VM's remaining C++ entries (#704, 2026-12-10; local, against #703, alternated runs,
a machine that other jobs loaded between 40 and 115, so steps and benchmarks are compared by the
CPU time of the engine thread and by instructions). `BL_JIT=2` profiles of Turnstile at a fourth
of the CPU (4 runs each): the exits of compiled code 2.1 to 8.4 million before, 0.26 to 1.05
million now. `>>>` of doubles (757 thousand to 2.8 million), ropes of `+` (0.6 to 1.8 million),
names of functions from computed keys (up to 724 thousand), own properties with computed keys (up
to 724 thousand) and unmapped arguments objects (98 to 173 thousand) 95 to 100 % fewer, closures
(3 to 765 thousand) 2 to 24 thousand, array literals 63 to 282 against 28 to 152 thousand, all of
those left at the end of their allocator's free list, `typeof` 71 to 172 thousand, none among the
40 largest entries now. Calls that reach C++ (149 to 551 against 142 to 666 thousand) stay: 95 % of
them are callees that are not compiled yet, the interpreter's warm-up. The C++ slow paths from
compiled code take 1.0 and 1.1 % of the steps between `pat` and `ci` against 1.0 and 1.9 % (criterion
under 1 %), the out-of-line functions were part of the compiled code before.
Unprofiled Turnstile at a fourth of the CPU (6 runs each, alternated): the longest step a median
20.4 against 25.1 s and 5.1 against 6.2 s of CPU (criterion 6 % shorter; single runs 15.5 to 38.5
against 21.6 to 29.2 s), the engine thread's CPU from the challenge's start to the token 22.2
against 22.7 s, `ci` answered with 200 in 4 and 5 of 6 runs: the work is cut into other steps from
run to run, the saved CPU is about 2 %. Octane (15 tests, 2 to 3 rounds in the engine's `jsc`
shell) within its spread: 1.004 times the instructions, 1.000 times the cycles.
Speedometer's subset of 20 tests (8 paired rounds): the engine thread's CPU a median 1.004 times
(0.96 to 1.07), the times 0.76 to 1.36 per round, which says nothing on this machine. tiktok.com
at 1x (7 runs each): the longest step 1.30 against 1.45 s of CPU; 12.7 against 11.8 s of wall
clock, so the criterion of 2.0 s could not be judged. The differential check of #692 found no
difference to the interpreter: 200 generated programs, half of them with a GC every 50
allocations, the 1400 programs of JSTests and of the earlier rounds closest to these paths on the
final code and all 2606 on the code before its last changes, but for the known one of `Intl`
(status.md).
In the `jsc` shell (median of 3): a function named by a computed key 370 against 190 ns, three
computed keys of a literal 267 against 143 ns, an unmapped arguments object 133 against 61 ns, a
hash with `>>>` 30 against 27 ns.

Object walking (#705, 2026-12-11; local, against #704, alternated runs at a fourth of the CPU whose
engine thread runs at its quota, so clock and CPU time agree). What 20min.ch's Back still did in C++:
`BL_JIT=2` with the reason of every read and write by key and by name (two runs before, two after,
at 2,097,152 entries, which the new build reaches about 1.17 times further into the page). Reads by
name 161 and 118 thousand, two thirds of them DOM attributes and the rest sites whose interpreter
cache had given up, now 12 thousand and none among the 40 largest entries; reads with atom keys 95 against
8 to 11 thousand, writes 118 and 137 against 0 to 19 thousand, `in` by name 34 and 43 thousand against
none listed, `in` by value 26 against 9 to 12 thousand (criterion 80 %; `in` together 80 to 87 %:
what is left are absent names that evict each other, deepmerge asks `{}` for every name of a
theme), `== null` as a value 37 and 41 thousand against none.
20min.ch's Back, its longest step, by the way Next's data took through the CDN: 21.0 against 15.1 s
on the slow way (9 runs each, 13.3 to 24.9 against 13.0 to 20.8 s), 15.2 against 15.8 s on the fast way
(7 each, 14.1 to 20.1 against 14.0 to 22.0 s), all runs 17.1 against 15.6 s (criterion 10 % on both ways,
so met on the slow one only). The ads of a run decide how much the step forces style and layout (3.1
to 7.0 s of it in the profiles), which is more than the change saves. Six earlier runs each on a
machine at a load of 60 to 100 (an earlier build of the change) gave 25.0 against 25.4 s. deepmerge
below that step, profiled: 5.7 and 5.9 against 4.4, 4.7 and 5.2 s, under that load 6.5, 6.8 and 7.7
against 4.9 and 5.3 s: 20 to 29 % less (criterion 35 %, which its C++ could not give: `Object.keys`,
`concat`, `toString`, the misses of reads by name were about 15 % of it). The rest is flat: calls of
compiled functions 9 to 11 %, allocation 12 to 15 %, the lookups 20 %, its own code 30 %.
blick.ch's tap (8 runs each) 4.1 against 4.0 s (criterion 8 %: not met, its step is the first run of
an article's code). Loads are the same (the longest step of 20min.ch's 10.1 against 8.9 s in 6, of
blick.ch's 11.8 against 12.6 s in 8 runs each, the CPU of the whole load 9.9 against 9.8 s).
Octane 0.981 times the instructions (15 tests, 3 rounds, each test 0.956 to 0.995), Speedometer's
subset of 20 tests 0.999 times the time and 0.989 times the engine thread's CPU (6 paired rounds).
A deepmerge of small trees in the `jsc` shell 14 to 16 % fewer instructions.
Two costs of the first version, found by the keyed guards and the compile log: an index string tried
again in `getByVal` made every hit of the cache 10 % slower (above), and the C++ compiler had inlined
the emitters of this file into `emitInstruction`: 654 KB of WASM before, 704 KB with the new ones,
which V8's optimizing compiler took 1.2 to 1.9 s of a background thread for in every engine that
compiles anything. They are functions of their own now (562 KB left, 3 % fewer instructions from the
start to the first compiled function than before this change).
The differential check of #692: 500 generated programs (half with a GC every 50 allocations) and the
253 programs of JSTests closest to these paths without a difference to the interpreter.

Cold code (#1040 to #1042, 2026-12-28). In Chromium, constructing 400 functions of three
bodies and calling each six times (`interp`) spent 60 % of the busy engine thread emitting
modules and 16 % installing them. In the shell 79 % of the samples under the C loop were in
`compileWarm`. Waiting for the second fire and counting calls per copy cut the 400
functions' compiles in Chromium from 16441 to 115 over 90 rounds. Both runs reused
modules on all but three compiles. V8 had to make a new instance each time.
Median CPU time per round fell from 20.19 to 3.74 ms
(six alternating measurements, 17 to 21 % of the original time). With 400 distinct bodies
there was no clear saving, nor on `interp` immediately after them.

One fresh function with 800 object initializers and updates (`cold`) spent 42 % parsing
and 28 % generating bytecode in Chromium, 49 and 30 % under the C loop in the shell.
Parsing a nested function with an array of 30000 identifiers took 3.25 ms before, 2.05 ms
after and 3.13 ms with only the JIT changes. Moving a space from after each comma to
before it bypasses #1041 (3.28 and 3.27 ms). The differences on `cold` (8.96 and 8.69 ms)
and Vue initialization (16.21 and 15.76 ms) were within the spread of the runs. Across
12 Octane tests in the shell, the geometric mean of paired median CPU ratios was 0.993
(six rounds ranging from 0.950 to 1.027 on the server, two local series 1.02 and 1.03).
In Chromium, inserting, checking and deleting 100 rows in Vue took 280 and 268 ms
(eight alternating measurements, 256 to 288 and 248 to 288 ms).

### The first two Swiss map modules

[Live checks and task breakdown](status.md#live-applications-and-the-map-module),
2026-12-28. The replay's index and utils modules (2.34 and 2.01 MB UTF-8)
also run in a shell up to the first missing DOM class, HTMLDivElement. The
shell cannot time the rest of the application. Five fresh processes each,
local Linux, thread CPU clocks for JSC's parse and bytecode timers. Wasm is
the test server's prebuilt jsc shell in Node with BL_JIT=1, native is Ubuntu
WebKitGTK 2.52.6 jsc with the JIT off. Medians and ranges in ms.

| Phase | Wasm jsc | Native jsc |
| --- | ---: | ---: |
| Analyze both modules | 607 (546 to 612) | 163 (142 to 199) |
| Parse again at link | 134 (124 to 151) | 66 (45 to 110) |
| Generate module bytecode | 239 (199 to 261) | 84 (60 to 100) |
| Parse functions after that | 67 (47 to 73) | 9 (8 to 15) |
| Generate their bytecode | 18 (14 to 19) | 10 (8 to 17) |
| Import to first statement in utils | 1111 (996 to 1190) | 350 (305 to 492) |
| First statement to exception | 308 (271 to 314) | 45 (29 to 52) |

Last two rows from separate runs with a clock read added to utils. They
include reading local files, decoding, linking and running code, with no
browser resource cache. V8 compiles Wasm lazily in Node too. Do not add
these intervals to the compiler timers or compare totals to a warm browser.

Samples under JSC's microtask dispatch in the shells, percent. One Node
CPU profile (1522 samples), five native thread CPU profiles (2086 samples
with frame pointers). Count the lexer apart from the parser. Inlined code,
truncated stacks and time spent off CPU in Node limit the estimates.

| Work | Wasm | Native |
| --- | ---: | ---: |
| Tokenize across all passes | 14 | 22 |
| Syntax check during analysis | 26 | 23 |
| Other parsing | 13 | 14 |
| Generate bytecode | 20 | 26 |
| Link and prepare code blocks | 10 | 4 |
| Run, including built-ins | 12 | 7 |
| Property and scope slow paths | 1 | 2 |
| GC | <1 | 1 |

The first pass is synchronous in JSModuleLoader. It builds nodes for imports
and exports and checks ordinary statements with SyntaxChecker. At link
CodeCache builds the full tree. Both passes can skip nested bodies whose
boundaries and captures JSC knows. A first call can still parse a body.
There is no separate preload parser here. The earlier experiment with a
second VM for classic scripts is #966. CachedScript keeps the decoded text
and hash and exposes a view, with an ASCII path using the original bytes.
The two map modules used the 16 bit lexer. Its main token loop and the
assignment and member expression parsers led the first pass in the replay.
Their Wasm bodies were large, but compiling them lazily was a small part
of the live trace without CPU sampling. The 53 KB lexer body took 3.9 ms,
the two parser routines (syntax and full versions, 14 to 25 KB each) 4.7 ms
together, and the 23 KB emitBinaryOp 0.8 ms.

Patch 0620 (#1300) asks the first parser for a full module tree. After
successful analysis it generates unlinked bytecode from that tree, without
keeping the arena across network waits. Link uses the normal code cache.
If the cache lost the entry or generation failed, link can compile as before.
A cache hit still needs import and export analysis. Existing bytecode saves
generation, but this pass now builds ordinary statements too.

Local Chromium, four pairs in alternating order, each engine importing the
two recorded modules five times from a local server. Each import had new
URLs and a distinct comment in each source. A conditional throw at the start
of utils stopped execution after linking. Busiest browser thread CPU to the
caught exception, median and range in ms.

| Import | next79 | 0620 |
| --- | ---: | ---: |
| First in each engine (4) | 680 (629 to 728) | 600 (583 to 707) |
| Fresh sources after the first (16) | 457 (266 to 589) | 387 (209 to 413) |

All four paired medians after the first import fell (14 to 25 percent).
Two more pairs with Chromium tracing showed the tradeoff. The first worker
task before requesting utils went from 203 and 209 ms CPU to 327 and 314.
The next went from 377 and 354 to 273 and 239. For the six later imports
the longer task took 234 to 287 ms before and 161 to 214 ms after. The first import's
total CPU in these traces rose from 661 and 653 to 709 and 664 ms.
No clear first visit saving.

### Slow paths during a load

Chromium, 2026-12-28, #1230. Replayed 791 responses recorded from public GETs
on the five home pages. A fresh next75 engine per load after warm-up, until less
than 25 ms of engine CPU in half a second from 1 s after load, or 3 s after load.
The wait for load ended at 30 s (16.5 s for NDTV, which never reached load).
MSN served a shell with 14 scripts and no body text. One run with counters and
one with CPU sampling. The latter also cut off 20min before load. Scripts,
workers and timers ran live, so the runs need not do the same amount of work.

Busy engine thread samples in percent, ranked by estimated total cost across
the five traces (sample fraction times thread CPU). The nearest slow path wins.
Stop at a new interpreter entry, a parser, bytecode generator, GC, WebCore or
a getter call. Charging those frames to the enclosing access put named reads at
6.6 % on GitHub, mostly layout. Sampling misses short calls and inlined code.

| Path | NDTV | 20min | Corriere | GitHub | MSN |
| --- | ---: | ---: | ---: | ---: | ---: |
| get_by_id | 1.41 | 2.13 | 1.34 | 0.45 | 1.07 |
| enter | 0.87 | 1.53 | 0.37 | 0.06 | 0.07 |
| replace | 1.13 | 1.07 | 0.45 | 0.02 | 0 |
| default call | 1.00 | 0.62 | 0.75 | 0.13 | 0.34 |
| put_by_id | 0.49 | 0.95 | 0.54 | 0.25 | 0.46 |
| JSON.parse | 0.20 | 1.02 | 0.49 | 0.49 | 0.83 |
| get_by_val | 0.64 | 0.58 | 0.33 | 0.04 | 0 |
| put_by_val | 0.41 | 0.64 | 0.24 | 0.10 | 0.15 |
| jtrue and jfalse | 0.16 | 0.31 | 0.08 | 0.01 | 0 |

Approximate entries in C++ from interpreter / compiled code. Temporary counters
around slow paths, runtime functions and the JIT helpers used a shared flag
inside `runCompiled`, cleared in `CLoop::execute`. A helper may call another
row. Concurrent workers can affect the split. Calls handled entirely in Wasm
do not appear. The call and apply row counts entries to the builtins, excluding
forwarded calls. Map and Set count prototype functions. Iterator paths include
arrays, destructuring and other iterables. Public fields use ordinary property
operations. Template objects are constants initialized at link time.

| Path | NDTV | 20min | Corriere | GitHub | MSN |
| --- | ---: | ---: | ---: | ---: | ---: |
| enter | 861365/0 | 2616132/0 | 438282/16 | 149001/0 | 5163/0 |
| runCompiled | 161393/7589 | 885500/59473 | 115396/20 | 23764/3 | 0/0 |
| call or construct helper | 0/7729 | 0/226972 | 19/12004 | 0/9603 | 0/0 |
| varargs helper | 0/23841 | 0/149542 | 0/0 | 0/0 | 0/0 |
| link, default | 47799/0 | 61818/0 | 36684/6 | 14188/0 | 1830/0 |
| link, virtual or polymorphic | 2122/0 | 3167/0 | 1856/1 | 957/0 | 43/0 |
| get_by_id | 247263/4 | 544322/324 | 167954/9 | 110143/9 | 3248/0 |
| put_by_id | 103415/0 | 79135/1186 | 47769/358 | 67047/16404 | 1768/0 |
| get_by_val | 159000/398 | 291182/4956 | 176231/1663 | 14250/0 | 695/0 |
| put_by_val | 53885/286 | 116012/1113 | 33881/3 | 7372/0 | 99/0 |
| resolve_scope | 77/0 | 13668/0 | 739/3 | 21/0 | 25/0 |
| get_from_scope | 1820/14 | 19406/158 | 2659/4 | 758/0 | 183/0 |
| jtrue and jfalse | 896241/0 | 896127/0 | 249424/1 | 68903/0 | 878/0 |
| new_func and expressions | 97329/0 | 267255/1015 | 84050/24 | 56773/1 | 1735/0 |
| lexical environment | 50813/0 | 171889/1078 | 34802/79 | 37343/8 | 512/0 |
| new_object | 68772/95 | 317329/1836 | 144871/74 | 35803/3 | 1038/0 |
| create_this | 42660/44 | 39731/297 | 9480/0 | 8145/2267 | 29/0 |
| in_by_id | 330/0 | 17873/0 | 2711/0 | 2119/0 | 5/0 |
| typeof and tests | 53750/0 | 125660/11 | 33687/1 | 2441/0 | 93/0 |
| instanceof | 59686/0 | 76453/0 | 6387/1 | 143/0 | 64/0 |
| spread and array with spread | 1739/0 | 9488/0 | 1435/0 | 666/2 | 26/0 |
| iterator open | 975/0 | 17029/137 | 1021/357 | 10352/1538 | 47/0 |
| iterator next | 2593/0 | 40496/102 | 2155/0 | 19865/1539 | 127/0 |
| strcat | 114721/0 | 31629/606 | 2626/0 | 1059/0 | 208/0 |
| private field writes | 2/0 | 19/0 | 42/0 | 97/0 | 0/0 |
| async functions | 376/0 | 837/0 | 397/0 | 1015/0 | 40/0 |
| microtasks | 1490/0 | 3025/0 | 2410/1 | 874/0 | 17/0 |
| throw | 18/0 | 147/1 | 19/0 | 0/0 | 4/0 |
| catch | 56/0 | 133/0 | 112/0 | 1/0 | 8/0 |
| call and apply | 131/0 | 159/0 | 48/0 | 0/0 | 0/0 |
| bind | 123/0 | 8428/0 | 490/0 | 3024/0 | 9/0 |
| Object.keys | 2345/0 | 14110/2741 | 2585/0 | 396/0 | 10/0 |
| Object.assign | 2198/0 | 15600/10390 | 96967/9157 | 1396/0 | 11/0 |
| Object.defineProperty | 1883/0 | 7945/0 | 2076/4 | 11577/2546 | 68/0 |
| JSON.parse | 237/0 | 1023/0 | 271/0 | 12/0 | 14/0 |
| JSON.stringify | 197/0 | 551/0 | 170/0 | 37/0 | 10/0 |
| RegExp.exec | 11519/789 | 17348/7896 | 590/0 | 1658/0 | 8/0 |
| Map | 68788/64505 | 79153/179978 | 16160/0 | 3378/0 | 119/0 |
| Set | 18834/3341 | 34536/104452 | 20739/47504 | 20679/23364 | 4/0 |

Cache state at slow path entry across both tiers. First means the first miss
seen at a metadata address. A different structure compares two successive
misses there and can overlap either repeat row. The address counts are estimates
because GC can reuse addresses. The default call checks the seen flag before
linking. Block counts include interpreter entries that ran compiled code.

| Path | NDTV | 20min | Corriere | GitHub | MSN |
| --- | ---: | ---: | ---: | ---: | ---: |
| Reads, first | 36065 | 63124 | 34304 | 29389 | 1890 |
| Reads, repeat with cache | 73435 | 231411 | 96173 | 47254 | 138 |
| Reads, repeat without cache | 137767 | 250111 | 37486 | 33509 | 1220 |
| Reads, different structure | 31227 | 119244 | 54923 | 29592 | 133 |
| Writes, first | 88187 | 53229 | 40821 | 23792 | 1580 |
| Writes, repeat with cache | 3846 | 6380 | 3198 | 3726 | 11 |
| Writes, repeat without cache | 11382 | 20712 | 4108 | 55933 | 177 |
| Writes, different structure | 4269 | 8847 | 3522 | 7124 | 17 |
| Writes, property added | 100608 | 70759 | 43091 | 79263 | 1549 |
| Code blocks entered once | 2757 | 1802 | 5289 | 1630 | 280 |
| Code blocks entered twice | 950 | 858 | 1198 | 208 | 60 |
| Code blocks entered more often | 4393 | 6012 | 3648 | 806 | 133 |
| Default call, seen flag clear | 33867 | 44156 | 27270 | 12143 | 1529 |
| Default call, seen flag set | 13932 | 17662 | 9420 | 2045 | 301 |
| VM entry | 50777 | 385823 | 83681 | 40837 | 320 |

A second structure alone would miss much of this work. Among named lookups
including length and iterator helpers, 20min had 224721 accessors and 124953
absences, NDTV had 176764 inherited values. The cache of own values cannot
hold a getter. Prototype caching waits for repeated hits. Of 13668 scope
resolutions on 20min, 12964 were closure variables with var injection checks.
On the other four sites together 696 of 865 were still unresolved.

In the C loop (#1231), `jtrue` and `jfalse` formerly called C++ for every
non-boolean. In the shell with the JIT off, 6.14 million branches in unrolled
pairs after warm-up took 691 and 582 ms of thread CPU on 0 and 2 (before and
after, six alternating local pairs, paired ratios 0.68 to 0.88), 736 and 493
on undefined and an object (0.58 to 0.77), 799 and 492 on null and an array
(0.59 to 0.80). Booleans took 549 and 513 ms (0.83 to 1.02), strings 845 and
723 (0.70 to 1.17). `tests/jsc/llint-branches.js` compares mixed conditions
with booleans and checks values that still need the general conversion.

Entry (#1232). With a compiled function keeping the table alive, an interpreted
dispatcher called 1536 different functions 1280 times each after 128 initial
calls. Thread CPU in the shell fell from 381 to 319 ms (six alternating pairs
on the server, ratios 0.75 to 0.93). With 512 functions it took 211 and 188 ms
(0.67 to 1.54). `tests/jsc/jit-entry.js` also checks the calls after a full GC.

Earlier prototype caching (#1233). In the unchanged shell with the JIT off,
80 new functions each read an inherited or absent property at 500 sites.
Setting `prototypeHitCountForLLIntCaching` to one instead of two moved the cost
of installing watchpoints into the first call. Across six alternating local
pairs, first calls including compilation took 353 and 428 ms of thread CPU for
inherited values (ratios 0.89 to 1.48), 219 and 267 for absent ones (0.88 to
1.41). Second calls fell from 58 to 11 ms and 43 to 7 ms. The paired median
ratios across both calls were 1.07 (0.76 to 1.28) and 1.04 (0.77 to 1.20).
No clear saving.

Combined changes (#1231 and #1232). Alternating next75 and the new build
in both orders, Chromium on the server, engine thread CPU in ms to load
(NDTV to DOMContentLoaded). Medians per build and median and range of paired
changes. For Vue each measurement was the median of five cycles after one
warm-up cycle, inserting, checking and removing 100 rows.

| Work | Pairs | Before | After | Change in % |
| --- | ---: | ---: | ---: | ---: |
| NDTV | 4 | 7382 | 6871 | -1.5 (-18 to +11) |
| 20min | 8 | 6503 | 5986 | -6.8 (-22 to +15) |
| Corriere | 8 | 6031 | 5267 | -5.1 (-40 to +37) |
| GitHub | 4 | 1160 | 1071 | -15.5 (-22 to +12) |
| MSN shell | 4 | 399 | 277 | -30.6 (-65 to +12) |
| Vue | 4 | 44 | 39 | -7.4 (-22 to +11) |

Six of eight pairs on 20min used less CPU. The same responses did not ensure
the same work. One second after load the DOM held 65 to 86 scripts on 20min
and 77 to 86 on Corriere. With the JIT off, 20min changed by +6.7 % in four
pairs (-0.2 to +140 %). The last baseline stopped with 57 scripts and 5856
characters of text instead of 8050. These loads do not isolate a speedup.

In the shell, fixed iterations of 15 Octane benchmarks after warm-up, four
alternating pairs on the server, the geometric mean of median CPU ratios was
0.998 (rounds 0.970 to 1.020). PdfJS and Box2D took more CPU in all four
pairs (median ratios 1.14 and 1.15). Repeating Boyer, PdfJS and Box2D alone
for four passes each, six pairs per machine, did not confirm a consistent loss.
For the four passes together the median ratios were 1.01, 0.99 and 1.01 on
the server (all pairs 0.95 to 1.16), 0.95, 1.00 and 0.97 locally (0.89 to 1.22).

## Phases

1. Infrastructure: emitter, install, entry and tier-up hooks, functions without calls (loops,
   arithmetic, property access), tests in the `jsc` shell and the engine.
2. Calls between compiled and interpreted functions, exceptions, entry into running loops.
3. Coverage of the remaining bytecodes; on by default when the suites and real sites pass.
4. Speed: values in WASM locals between safepoints, type checks folded, inlining of small
   functions; less code per bytecode. Calls of compiled functions run in WASM through the
   callee table (#459). Obfuscated VMs (Cloudflare's Turnstile) bring functions of
   40 to 90 KB of bytecode; the fast paths of property, element, keyed and scope access in
   functions of the module made them 8 to 10 times that in WASM instead of 25 to 31 (#630).
   The double and slow paths of arithmetic, comparisons and conditions are out of line too
   (#636): about 75 to 120 bytes per such statement instead of 200 to 260, no faster on
   Turnstile's challenge. Branch hints keep the code of slow paths out of the instruction cache
   (#643): 1.38 times as fast for a VM's large function on a Moto G71, whose caches did not hold
   its code. Scope access inline for the type a site had when its function compiled, element
   access inline for int32 and contiguous butterflies, array literals and getters without a call
   into C++ or a VM entry, `===` of strings made at run time in WASM (#646): a VM's dispatch 1.8 to
   2 times as fast, Turnstile's managed widget about a quarter sooner. A large function also
   compiles by its sampled time in the interpreter, not only by its fires (#654): the VM's large
   functions had warmed up for up to 45 s. Coverage (#663): unsigned compares, `instanceof`,
   `typeof` and strict equality of other cells without C++, functions up to 256 KB of bytecode:
   Octane 1.3 times. Calls (#664): a compiled callee sets up its own frame at its call entry,
   each call site keeps its compiled callee: `compiledCall` a quarter to a third cheaper,
   Richards and DeltaBlue 1.08 and 1.13 times. Property access by name checks the shapes its site
   had when the function compiled inline (#665): Richards 1.85 and DeltaBlue 1.33 times, a
   JetStream subset 1.11 times. Values of registers in WASM locals within a basic block (#666):
   loaded once where the block reads them again, results kept through their slow branches, known
   tags; Crypto 1.09 and Richards 1.12 times in the `jsc` shell, code of doubles unchanged, about
   the same module size. Modules hold no address of their `CodeBlock` and are shared between the
   `CodeBlock`s of the same code (#669): 82 to 90 % of Speedometer's compiles of functions compiled
   before reuse a module, the whole list 1.14 and 1.26 times `BL_JIT=0` at a low load. The larger
   helpers are one runtime module per thread that every module imports (#673): a small function's
   module 55 % smaller, a route's new WASM 40 to 46 % less, V8's module compile about 13 % cheaper
   (it is not proportional to the bytes). Small functions compiling sooner (a warm-up base of 16
   fires instead of 64) cost more compiles than they saved on routes and stay off (#674). Host
   functions, constant callees (the link time constants of builtins and object spread) and
   compiled callees with too few arguments are called from compiled code without C++, varargs
   calls of callees in the table without the general path (#675): the C++ call path fell from 2.8
   to 0.6 % of the engine thread on 20min.ch's Back and from 3.7 to 0.9 % on blick.ch's tap, 2 %
   of the host calls still go through C++ (`InternalFunction`s), RayTrace 1.18 times in the `jsc`
   shell and about 1.1 times in the engine. The challenge VM's slow paths run in WASM (#676): a
   `switch` on numbers with a sparse table, a keyed store that needs a larger butterfly, `===`
   of strings that are no ropes at any length and width, and keyed writes by objects with
   accessors of other keys are cached: their C++ fell from 10.8 and 11.8 % of the second phase of
   Turnstile's challenge to 0.3 and 0.4 %, the `jsc` shell's sparse switch and long strings 2 to
   7 times as fast. Objects of `{}` and `new F`, and the scopes of closures, come from the
   allocator's free list in WASM (#677): EarleyBoyer, Splay and RayTrace 1.11, 1.12 and 1.08 times
   in the engine, `{}` 2.6 and `new E()` 1.9 times as fast in the `jsc` shell. `===` against a
   constant string is decided at the site, also for strings made at run time of up to 16
   characters, elements of double arrays are inline, and the helper of element reads takes
   characters, `length` and String.prototype's names of primitive strings (#678): NavierStokes
   1.76 times in the engine, `v === "abc"` 2.6 times, Turnstile's string method reads by name
   out of C++. Writes by name that miss the interpreter's cache go through the megamorphic cache,
   also the transitions that need a larger butterfly, and arguments objects and
   `apply(this, arguments)` are made and called in WASM (#679): Splay, TypeScript and RayTrace
   1.24, 1.11 and 1.23 times in the engine. Callees of compiled code warm up by their calls from
   it and interpreted ones are entered in place, getters of keyed reads go through the callee
   table (#680): Turnstile's challenge makes 12 times fewer calls through C++, the C++ call path
   and the interpreter's dispatch about 40 % less of its first two phases, 20min.ch's Back and
   blick.ch's tap run 13 and 19 % less interpreted code under compiled code. The interpreter's
   keyed slow paths through the megamorphic cache and `window[name]` by the global object's
   entries gained nothing on the challenge or on routes and were not taken (#681): the
   challenge's window reads mostly make interface objects, once per realm. Stores of registers
   deferred to where the frame is read (only temporaries that die in a chain of blocks are saved)
   gained nothing in the engine and were not taken either (#682): Octane 1.00 to 1.02, our
   compiler 31 % slower. A time warm-up for every warm function from 512 bytes with a threshold
   from the measured compile cost did not lower the interpreted share of Turnstile's first phase
   enough (0.86 times) and was not taken (#683): what stays interpreted there is small, loop free
   or seldom run. Calls of compiled functions take a straight common case of 510 bytes and
   everything else a miss path, where `Function.prototype.call` and bound functions without
   arguments of their own are forwarded in WASM, also to host functions (#684): such calls 1.7 to
   2.2 times as fast, their C++ about a third of what it was in Turnstile's first phase, Octane
   about 1.02. Closures, the ropes of `+` and template literals of strings and the next interval
   of a free list are made in WASM (#685): a closure per iteration 1.5 to 2.2 times, `s = s + c`
   3.5 times and template literals 3.6 to 4.1 times as fast, Octane 1.02 (Splay 1.12), JetStream's
   base64 1.33 to 1.40 times. `BL_JIT=2` counts the out-of-line and C++ entries of compiled
   code by opcode and operand kinds, and its largest paths run in WASM (#686): `===` decided at
   the site but for numbers, strings and BigInts, `switch` on atoms, holes and reads past the end
   of arrays, scope access with var injection checks; hash-map 1.17 to 1.23 and tagcloud 1.21
   times, JetStream's subset 1.04 to 1.05, Octane 0.99. Small leaf callees run inside their
   caller (#687): Octane 1.04, DeltaBlue 1.27 times. `===` of two strings is decided in WASM
   (atoms by pointer, short 8-bit strings and substrings word by word) and typed arrays' `length`
   by key and by `get_length` read there without the getter (#688): 5.2 to 5.7 times as fast in
   the `jsc` shell. Host functions are called from a call site's cache in WASM, the common ones
   also computed at sites whose interpreter call link saw them, and getters that keyed and
   megamorphic reads find are called from WASM (#689): the miss path's share of Turnstile's first
   phase from about 4.3 to 1.5 %, all its call groups about 15 % less, JetStream's subset 1.04.
   Arithmetic and bit operations whose profile saw doubles take numbers inline, int32 overflow is
   stored as a double inline, and the results of instructions of known numbers stay in f64 locals
   (#690): NavierStokes 1.29 and async-fs 1.22 times, Octane 1.025, JetStream's subset 1.006,
   out-of-line entries of numbers 96 to 100 % fewer.
   The VM operations of for-in, `in`, `typeof` compares, `is_callable`, `this` and own element
   definitions run in helpers of the runtime module (#691): their C++ entries 95 to 99 % fewer on
   Speedometer and 20min's Back, for-in over 8 properties 2.1 times as fast.
   Keyed sites keep a one-entry cache of their last own data property, keys made at run time,
   ropes and symbols find their atom or uid without C++, and ScopedArguments elements, reads by
   name of numbers, arrays of `map` and `filter`, `+` of a string and an int32, jumps of an int32
   and a double and the cached enumerator of for-in run in WASM (#695): the keyed share of
   TikTok's VM step from about 19 to 5 %, its longest step at 1x 22 % shorter, those C++ entries
   gone from 20min's Back; Turnstile's first phase and 20min's longest steps unchanged.
   The interpreter's reads and writes by name get no polymorphic or megamorphic cache (#697):
   the misses such caches would serve are 2.5 to 3 % of 20min.ch's longest Back step and about
   3 % of blick.ch's tap, too little to shorten them.
   Next: reads by name that miss to C++ (1.1 to 1.9 % of 20min's Back),
   `enumerator_has_own_property` (the largest C++ entry of Speedometer's for-in after #691), the check of a keyed site at sites of
   many objects (#695: 10 to 20 % on such sites), keyed writes that add a property and keyed
   accesses of `window` (the largest keyed C++ entries left on 20min's Back and TikTok),
   `in` of atoms that miss the megamorphic cache, interpreted callees entered in place (`callInFrame`, 1 to 4 % of Turnstile's first
   phase), relational compares of strings, writes that shadow a prototype's property, interpreted code that compiled code runs once or a few times (module
   factories, handlers of a page's first events: still 15 to 17 % of a route's engine thread,
   which no warm-up reaches), the cost of a call itself (the common case is still 3 to 5 % of
   Turnstile's first phase, the miss path and host calls together about 3 %; calls inline at
   their site were tried and not taken, #699), doubles across basic blocks and in the frame's loops (known doubles hold within a block), `&` and `|` of booleans and compares of doubles without known operands (the largest out-of-line entries of Octane left), keyed reads of atoms that miss the megamorphic cache
   (in Turnstile's challenge), `===` of ropes, reads by
   name at sites that saw their shapes only after the compile (they call the helper
   until the function compiles again), and the third phase of the challenge (from `ci` to the checkbox, 15 to 25 s of mostly compiled code),
   the C++ entries left in the challenge after #704: array literals and closures at the end of
   their allocator's free list (the next interval is taken in WASM, a new block in C++), and calls
   that reach C++ (callees not compiled yet, host functions after a miss of the callee table,
   which every collection clears).
