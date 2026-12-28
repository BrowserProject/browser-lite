#!/usr/bin/env bash
# Runs the JSC tests with the WASM jsc shell in node.
#   tests/jsc/run.sh [path/to/jsc.js]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
jsc="${1:-$here/../../build/jsc/bin/jsc.js}"
[ -f "$jsc" ] || { echo "jsc.js not found: $jsc" >&2; exit 1; }
jsc="$(realpath "$jsc")"

fail=0
# Second pass with the JIT to WebAssembly (docs/jit.md)
jit=0
run() {
    local name="$1"
    shift
    [ "$jit" = 0 ] || name="$name (jit)"
    local out
    if out="$(BL_JIT=$jit node "$jsc" "$@" 2>&1)" && grep -q "^OK " <<< "$out"; then
        echo "ok    $name"
    else
        echo "FAIL  $name"
        echo "$out" | tail -20 | sed 's/^/      /'
        fail=1
    fi
}

# How often `hot` of jit-recompile.js compiles with these options (the JIT logs its compiles)
compiles() {
    BL_JIT=2 node "$jsc" "$@" "$here/jit-recompile.js" 2>&1 | grep -c '^\[jit\] hot#' || true
}

# The first hash is the module. Calling read parses its own body separately.
if module="$(BL_JIT=0 node "$jsc" --reportParseTimes=1 -m "$here/module-analysis.js" 2>&1)" \
    && grep -q '^OK module' <<< "$module" \
    && awk '/^Parsed #/ { if (!first) first = $2; if ($2 == first) n++ } END { exit n != 1 }' <<< "$module"; then
    echo "ok    module-analysis"
else
    echo "FAIL  module-analysis: expected one parse of the module"
    echo "$module" | tail -20
    fail=1
fi

for jit in 0 1; do
run basics "$here/basics.js"
run primary-expression "$here/primary-expression.js"
run calls "$here/calls.js"
run resizable "$here/resizable.js"
run calls-gc --slowPathAllocsBetweenGCs=10 "$here/calls.js"
run llint-caches "$here/llint-caches.js"
run llint-caches-no-ics --useLLIntICs=false "$here/llint-caches.js"
# Two shapes at one property read: both cached, right after changes and GCs, as fast as one
run llint-two-shapes "$here/llint-two-shapes.js"
if [ "$jit" = 0 ]; then
    run llint-branches "$here/llint-branches.js" -- 1.5
else
    run llint-branches "$here/llint-branches.js"
fi
run gc-stress "$here/gc-stress.js"
# Trigger the GC very often (every few allocations)
run gc-stress-aggressive --slowPathAllocsBetweenGCs=10 "$here/gc-stress.js"
run gc-stress-collect-continuously --collectContinuously=1 "$here/gc-stress.js"
run jit "$here/jit.js"
# Reads by name at sites of many shapes: results everywhere, and compiled through the megamorphic
# cache about as fast as at a site of one shape
if [ "$jit" = 0 ]; then run jit-megamorphic "$here/jit-megamorphic.js"; else run jit-megamorphic "$here/jit-megamorphic.js" -- 2.5; fi
run jit-megamorphic-gc --collectContinuously=1 "$here/jit-megamorphic.js"
# Reads, writes and `in` with string and symbol keys at sites of many shapes, interpreted and
# compiled: getters, setters and read-only properties added later, changed prototypes, frozen
# objects, proxies, index-like strings, the global object through its proxy and another realm's,
# also with the GC every few allocations
run keyed-access "$here/keyed-access.js"
run keyed-access-gc --slowPathAllocsBetweenGCs=10 "$here/keyed-access.js"
# JSON.parse of a string parsed before, from the cache of patch 0189: new objects equal to a parse's,
# other realms, prototype setters, a realm having a bad time, deep nesting; with the GC every few
# allocations and between all of them
run json-parse-cache "$here/json-parse-cache.js"
run json-parse-cache-gc --slowPathAllocsBetweenGCs=10 "$here/json-parse-cache.js" -- 0.001
run json-parse-cache-collect-continuously --collectContinuously=1 "$here/json-parse-cache.js" -- 0.001
# Slices, substrings and concatenations parsed again: the cache's template takes its own copy of a
# substring's text (the engine ended on 20min.ch), also with the GC every few allocations
run json-parse-cache-ropes "$here/json-parse-cache-ropes.js"
run json-parse-cache-ropes-gc --slowPathAllocsBetweenGCs=10 "$here/json-parse-cache-ropes.js"
# Strict equality of every kind of value, and its speed for two tags and atoms (patch 0185)
run strict-equality "$here/strict-equality.js"
if [ "$jit" = 0 ]; then limit=1.3; else limit=3; fi
run strict-equality-speed "$here/strict-equality-speed.js" -- "$limit"
# Unsigned compares of uint32 values, instanceof on its cached path and typeof in WASM: the
# language's results, exceptions and side effects, also with the GC every few allocations
run jit-unsigned-compare "$here/jit-unsigned-compare.js"
run jit-instanceof "$here/jit-instanceof.js"
run jit-instanceof-gc --slowPathAllocsBetweenGCs=10 "$here/jit-instanceof.js"
run jit-typeof "$here/jit-typeof.js"
# for-in, `in` by value, sloppy `this` and own element definitions in WASM helpers against the
# interpreter's results and Reflect.has, also with the GC every few allocations and collecting
# continuously
run jit-forin "$here/jit-forin.js"
run jit-forin-gc --slowPathAllocsBetweenGCs=10 "$here/jit-forin.js"
run jit-forin-gc-continuous --collectContinuously=1 "$here/jit-forin.js"
run jit-in "$here/jit-in.js"
run jit-in-gc --slowPathAllocsBetweenGCs=10 "$here/jit-in.js"
run jit-to-this "$here/jit-to-this.js"
run jit-put-direct "$here/jit-put-direct.js"
run jit-put-direct-gc --slowPathAllocsBetweenGCs=10 "$here/jit-put-direct.js"
# instanceof finds Function.prototype's Symbol.hasInstance in its cache (patch 0187), interpreted
# and compiled
if [ "$jit" = 0 ]; then limit=2; else limit=4.5; fi
run instanceof-speed "$here/instanceof-speed.js" -- "$limit"
# Reads and writes by name checked inline against the shape their site had when its function
# compiled: the language's results after shapes, prototypes, getters and the cache changed, also
# with the GC collecting continuously
run jit-property-inline "$here/jit-property-inline.js"
run jit-property-inline-gc --collectContinuously=1 "$here/jit-property-inline.js"
# Values of registers in WASM locals within a basic block (the register cache): reads after every
# kind of clobber point, also with the GC every few allocations
run jit-locals "$here/jit-locals.js"
run jit-locals-gc --slowPathAllocsBetweenGCs=10 "$here/jit-locals.js"
# Registers written right before a point that reads the frame: exceptions of getters, valueOf and
# proxies, catch blocks, generators, sloppy arguments, eval and with, a GC in a getter, tail calls,
# the exit at a loop hint, Error.stack, also while the GC collects continuously
run jit-dead-stores "$here/jit-dead-stores.js"
run jit-dead-stores-gc --collectContinuously=1 "$here/jit-dead-stores.js"
# One script in several realms, whose CodeBlocks share modules: each realm's own constants, globals,
# structures and caches, also with the GC every few allocations and after compiled code was thrown
# away and compiled again
run jit-shared-code "$here/jit-shared-code.js"
run jit-shared-code-gc --slowPathAllocsBetweenGCs=10 "$here/jit-shared-code.js"
run jit-shared-code-jettison --forceCodeBlockToJettisonDueToOldAge=true "$here/jit-shared-code.js" -- jettison
# The helpers of compiled code in one runtime module per thread: modules of several functions and
# realms call the same helpers, each with its own context, through GCs and after all compiled code
# went away
run jit-runtime "$here/jit-runtime.js"
run jit-runtime-gc --slowPathAllocsBetweenGCs=10 "$here/jit-runtime.js"
run jit-runtime-jettison --forceCodeBlockToJettisonDueToOldAge=true "$here/jit-runtime.js" -- jettison
# Host functions of another realm, builtin constructors among them, run in their realm when compiled
# code calls them
run jit-host-realm "$here/jit-host-realm.js"
# Calls from compiled code without C++: host functions (exceptions, callbacks, gc(), other realms,
# deep recursion, Error.stack), too few arguments, apply and spread, also with the GC every few
# allocations
run jit-host-calls "$here/jit-host-calls.js"
run jit-host-calls-gc --slowPathAllocsBetweenGCs=10 "$here/jit-host-calls.js"
# With the heap about full, functions that warm up stay interpreted instead of a failed allocation
# of the compiler ending the process; every function compiles at its first fire (about 20 s, 1 GB)
run jit-out-of-memory --thresholdForJITAfterWarmUp=1 --thresholdForJITSoon=1 "$here/jit-out-of-memory.js"
# Switches on numbers all in WASM (sparse lists, dense tables, values of every kind), on
# characters and strings through C++ and a search over the targets
run jit-switch "$here/jit-switch.js"
# Keys added by o[key] past the inline capacity, which need a new butterfly: frozen, sealed and
# non-extensible objects, setters, changed prototypes, also with the GC every few allocations
run jit-keyed-transitions "$here/jit-keyed-transitions.js"
run jit-keyed-transitions-gc --slowPathAllocsBetweenGCs=10 "$here/jit-keyed-transitions.js"
# Names added by o.p = v at sites of many shapes and past the inline capacity, through the
# megamorphic cache: shadowed prototype properties, setters and read-only properties added later,
# frozen objects and prototypes, literals, proxies, also with the GC every few allocations
run jit-put-transitions "$here/jit-put-transitions.js"
run jit-put-transitions-gc --slowPathAllocsBetweenGCs=10 "$here/jit-put-transitions.js"
# Arguments objects made in WASM and f.apply(this, arguments) with their frame made in WASM:
# overridden lengths and elements, mapped parameters, many arguments, callees of every kind, stack
# overflow, tail calls, also with the GC every few allocations
run jit-arguments-apply "$here/jit-arguments-apply.js"
run jit-arguments-apply-gc --slowPathAllocsBetweenGCs=10 "$here/jit-arguments-apply.js"
# Equality of strings that are no ropes in WASM, at every length and of both widths
run jit-string-equality "$here/jit-string-equality.js"
# Strict equality of two registers that hold strings: atoms by pointer at the site, strings and
# substrings in the module's stringEquals, ropes, 16-bit and long strings, symbols and BigInts
run strings-substring-eq "$here/strings-substring-eq.js"
# Strict equality against constants inline: atoms, strings made at run time compared word by word,
# ropes, other cells and primitives, the same cell
run jit-strict-equal-constants "$here/jit-strict-equal-constants.js"
# Elements of double arrays inline: holes, NaN and other values written, copy-on-write, frozen and
# sealed arrays, getters for holes, indices that are doubles, also with the GC every few allocations
run jit-double-elements "$here/jit-double-elements.js"
run jit-double-elements-gc --slowPathAllocsBetweenGCs=10 "$here/jit-double-elements.js"
# Numbers beyond int32: profiled double sites, int32 overflow, ToInt32 inline, known doubles (their
# digest against the interpreter's below)
run jit-doubles "$here/jit-doubles.js"
run jit-remainder "$here/jit-remainder.js"
# Reads of strings by a computed key inline: characters, `length`, String.prototype's names through
# the megamorphic cache, its getters, changes and other realms
run jit-string-reads "$here/jit-string-reads.js"
run jit-string-reads-gc --slowPathAllocsBetweenGCs=10 "$here/jit-string-reads.js"
# Callees of compiled code: interpreted ones entered in their caller's frame (arity, `this`,
# generators, functions without a CodeBlock yet, exceptions in try/finally, Function.prototype.call,
# bound functions, getters, tail calls, Error.stack, Function.caller, stack overflow), handlers that
# compile by their calls from compiled code, also with the GC every few allocations
run jit-callee-tierup "$here/jit-callee-tierup.js"
run jit-callee-tierup-gc --slowPathAllocsBetweenGCs=10 "$here/jit-callee-tierup.js"
# Array literals and getters from compiled code, also while the GC collects continuously
run jit-literals "$here/jit-literals.js"
run jit-literals-gc --collectContinuously=1 "$here/jit-literals.js"
# Objects of `{}` and `new F` from compiled code: shapes, prototypes, new.target of every kind,
# classes, also with the GC every few allocations and collecting continuously
run jit-objects "$here/jit-objects.js"
run jit-objects-gc --slowPathAllocsBetweenGCs=10 "$here/jit-objects.js"
run jit-objects-gc-continuous --collectContinuously=1 "$here/jit-objects.js"
# Closures from compiled code: captured variables, arrows, strict and sloppy functions, name,
# length and prototype, methods, the first closures of an executable, class constructors and
# computed names, try and catch, also with the GC every few allocations and collecting continuously
run jit-closures "$here/jit-closures.js"
run jit-closures-gc --slowPathAllocsBetweenGCs=10 "$here/jit-closures.js"
run jit-closures-gc-continuous --collectContinuously=1 "$here/jit-closures.js"
# Ropes of + and template literals from compiled code and their lengths: empty strings, 8-bit and
# 16-bit mixes, the RangeError beyond the maximum length, toString side effects in order, symbols,
# also with the GC every few allocations
run jit-ropes "$here/jit-ropes.js"
run jit-ropes-gc --slowPathAllocsBetweenGCs=10 "$here/jit-ropes.js"
# Calls of small functions inlined into their compiled caller: results, exceptions, Error.stack and
# Function.caller, getters and host functions, allocations, callees that change or whose CodeBlock
# goes away, stack overflow, `this`, too few arguments, other realms, also with the GC every few
# allocations, collecting continuously and throwing old CodeBlocks away
run jit-inline "$here/jit-inline.js"
run jit-inline-gc --slowPathAllocsBetweenGCs=10 "$here/jit-inline.js"
run jit-inline-gc-continuous --collectContinuously=1 "$here/jit-inline.js"
run jit-inline-jettison --forceCodeBlockToJettisonDueToOldAge=true "$here/jit-inline.js"
# The one-entry cache of keyed sites, elements of arguments objects, reads by name of primitives,
# Array.prototype methods' new arrays, + of strings and int32 values and compares of int32 values
# and doubles in WASM: the language's results after every change, also with the GC every few
# allocations
for test in jit-keyed-site jit-scoped-arguments jit-direct-arguments jit-primitive-get jit-species jit-string-add jit-mixed-compare; do
    run "$test" "$here/$test.js"
    run "$test-gc" --slowPathAllocsBetweenGCs=10 "$here/$test.js"
done
# Bit operations of doubles (ToInt32 and ToUint32 inline), names of functions from computed keys,
# unmapped arguments objects and array literals of undefined values and holes from compiled code:
# the language's results, also with the GC every few allocations
for test in jit-urshift-doubles jit-function-names jit-cloned-arguments jit-new-array-holes; do
    run "$test" "$here/$test.js"
    run "$test-gc" --slowPathAllocsBetweenGCs=10 "$here/$test.js"
done
# Host functions answered in WASM at their call site (Object.keys, hasOwnProperty,
# propertyIsEnumerable, Object.prototype.toString, Array.isArray, concat) also replaced, with odd
# arguments and of other realms; sites of many shapes and keys, reads by name of missing and
# inherited properties, names of elements, host accessors (DOM attributes), deepmerge: against
# Reflect and plain twins, also with the GC every few allocations
run jit-host-intrinsics "$here/jit-host-intrinsics.js"
run jit-host-intrinsics-gc --slowPathAllocsBetweenGCs=10 "$here/jit-host-intrinsics.js"
run jit-megamorphic-keyed "$here/jit-megamorphic-keyed.js"
run jit-megamorphic-keyed-gc --slowPathAllocsBetweenGCs=10 "$here/jit-megamorphic-keyed.js" -- short
if [ "$jit" = 0 ]; then run jit-deepmerge "$here/jit-deepmerge.js"; else run jit-deepmerge "$here/jit-deepmerge.js" -- 9; fi
run jit-custom-getters --useDollarVM=1 "$here/jit-custom-getters.js"
run jit-custom-getters-gc --useDollarVM=1 --slowPathAllocsBetweenGCs=10 "$here/jit-custom-getters.js"
# Traps of proxies called from compiled code: what they get, traps of every kind, changed and
# removed ones, the target's invariants, revoked proxies, recursion
run jit-proxy "$here/jit-proxy.js"
run jit-proxy-gc --slowPathAllocsBetweenGCs=10 "$here/jit-proxy.js"
[ "$jit" = 0 ] || run jit-proxy-names "$here/jit-proxy-names.js"
run jit-deepmerge-gc --slowPathAllocsBetweenGCs=200 "$here/jit-deepmerge.js"
# Speed of the JIT's fast paths for hashing code against their int32 twins
[ "$jit" = 0 ] || run jit-hash "$here/jit-hash.js"
# A loop entered once gets V8's optimized code too
[ "$jit" = 0 ] || run jit-tierup "$here/jit-tierup.js"
# Calls: many callees at one site, compiled and host callees in WASM
[ "$jit" = 0 ] || run jit-calls "$here/jit-calls.js"
[ "$jit" = 0 ] || run jit-entry "$here/jit-entry.js"
# Keyed reads of holes and beyond the length, getters found by key, and typed arrays' `length` by key
# and by name (views of every kind, detached and resized buffers, getters redefined)
run jit-keyed "$here/jit-keyed.js"
# Array literals without a call into C++, getters without a VM entry
[ "$jit" = 0 ] || run jit-literal-speed "$here/jit-literal-speed.js"
# Objects without a call into C++
[ "$jit" = 0 ] || run jit-object-speed "$here/jit-object-speed.js"
# A sparse switch, keys that need a new butterfly and long strings against twins without them
[ "$jit" = 0 ] || run jit-vm-paths-speed "$here/jit-vm-paths-speed.js" -- 1.4 2.5 8
# Global and closure variables through the inline fast path of their resolve type; the types
# WithVarInjectionChecks also with the JIT off
if [ "$jit" = 0 ]; then run jit-scope "$here/jit-scope.js" -- correctness; else run jit-scope "$here/jit-scope.js"; fi
# Element reads of int32 and contiguous arrays inline where the site's profile saw only those
[ "$jit" = 0 ] || run jit-elements "$here/jit-elements.js"
# Math.imul, charCodeAt and DataView getters at sites that read them by name, typed array
# elements of the one type a site saw: the host functions' and the interpreter's results
run jit-intrinsics "$here/jit-intrinsics.js"
# ... and their speed against the inline elements of an int32 array
[ "$jit" = 0 ] || run jit-intrinsic-speed "$here/jit-intrinsic-speed.js"
# The warm-up's bookkeeping with thousands of warm functions costs no more than with a few hundred
[ "$jit" = 0 ] || run jit-warmup-map "$here/jit-warmup-map.js"
run jit-warmup-base "$here/jit-warmup-base.js"
done

# The results of jit-dead-stores.js (its digest) with the JIT on, without the register cache
# (BL_JIT=4) and while the GC collects continuously are the interpreter's
digest() {
    # shellcheck disable=SC2086
    env $1 node "$jsc" "${@:2}" "$here/jit-dead-stores.js" 2>&1 | sed -n 's/^OK jit-dead-stores //p'
}
interpreted="$(digest BL_JIT=0)"
mismatch=""
for mode in "BL_JIT=1" "BL_JIT=4"; do
    [ -n "$interpreted" ] && [ "$(digest "$mode")" = "$interpreted" ] || mismatch="$mismatch $mode"
done
[ "$(digest BL_JIT=1 --collectContinuously=1)" = "$interpreted" ] || mismatch="$mismatch collectContinuously"
if [ -z "$mismatch" ]; then
    echo "ok    jit-dead-stores digest (jit): $interpreted"
else
    echo "FAIL  jit-dead-stores digest (jit): other results than BL_JIT=0 ($interpreted) with$mismatch"
    fail=1
fi

# The results of jit-doubles.js (its digest: every result's representation, int32 or the bits of
# the double) with the JIT on, without the register cache (BL_JIT=4) and while the GC collects
# continuously are the interpreter's
doublesDigest() {
    # shellcheck disable=SC2086
    env $1 node "$jsc" "${@:2}" "$here/jit-doubles.js" 2>&1 | sed -n 's/^OK jit-doubles //p'
}
interpreted="$(doublesDigest BL_JIT=0)"
mismatch=""
for mode in "BL_JIT=1" "BL_JIT=4"; do
    [ -n "$interpreted" ] && [ "$(doublesDigest "$mode")" = "$interpreted" ] || mismatch="$mismatch $mode"
done
[ "$(doublesDigest BL_JIT=1 --collectContinuously=1)" = "$interpreted" ] || mismatch="$mismatch collectContinuously"
if [ -z "$mismatch" ]; then
    echo "ok    jit-doubles digest (jit): $interpreted"
else
    echo "FAIL  jit-doubles digest (jit): other results than BL_JIT=0 ($interpreted) with$mismatch"
    fail=1
fi

# The results of jit-inline.js (its digest) with the JIT on, without inlining (BL_JIT=6), while the
# GC collects continuously and with old CodeBlocks thrown away are the interpreter's; the JIT
# inlines calls there (its log), BL_JIT=6 none
inlineDigest() {
    # shellcheck disable=SC2086
    env $1 node "$jsc" "${@:2}" "$here/jit-inline.js" 2>&1 | sed -n 's/^OK jit-inline //p'
}
interpreted="$(inlineDigest BL_JIT=0)"
mismatch=""
for mode in "BL_JIT=1" "BL_JIT=6"; do
    [ -n "$interpreted" ] && [ "$(inlineDigest "$mode")" = "$interpreted" ] || mismatch="$mismatch $mode"
done
[ "$(inlineDigest BL_JIT=1 --collectContinuously=1)" = "$interpreted" ] || mismatch="$mismatch collectContinuously"
[ "$(inlineDigest BL_JIT=1 --forceCodeBlockToJettisonDueToOldAge=true)" = "$interpreted" ] || mismatch="$mismatch jettison"
inlined="$(BL_JIT=2 node "$jsc" "$here/jit-inline.js" 2>&1 | grep -c ' inlined calls, warm after' || true)"
notInlined="$(BL_JIT=6 node "$jsc" "$here/jit-inline.js" 2>&1 | grep -c ' inlined calls' || true)"
if [ -z "$mismatch" ] && [ "$inlined" -ge 8 ] && [ "$notInlined" = 0 ]; then
    echo "ok    jit-inline digest (jit): $interpreted, $inlined functions with inlined calls"
else
    echo "FAIL  jit-inline digest (jit): other results than BL_JIT=0 ($interpreted) with$mismatch; $inlined functions with inlined calls (at least 8), $notInlined with BL_JIT=6 (expected 0)"
    fail=1
fi

# The operations of jit-exits.js (many millions) stay in WASM: the counter of the exits to
# out-of-line functions and C++, logged at powers of two, ends far below them
exits="$(BL_JIT=2 node "$jsc" "$here/jit-exits.js" 2>&1)"
count="$(sed -n 's/^.*slow entries \([0-9]*\).*$/\1/p' <<< "$exits" | tail -1)"
if grep -q '^OK jit-exits' <<< "$exits" && [ -n "$count" ] && [ "$count" -le 65536 ]; then
    echo "ok    jit-exits (jit): at least $count exits"
else
    echo "FAIL  jit-exits (jit): at least ${count:-no} exits logged (at most 65536)"
    grep 'slow entry ' <<< "$exits" | tail -12 | head -6
    fail=1
fi

# The base of the warm-up: a small function called 1500 times stays interpreted with the default
# (64 fires), compiles with BL_JIT_WARMUP_BASE=16; one called 20 times never compiles. Every
# compile logs its cost (our compiler, the shared module lookup, V8's module and instance).
warm() {
    env -u BL_JIT_WARMUP_BASE "$@" BL_JIT=2 node "$jsc" "$here/jit-warmup-base.js" 2>&1
}
default="$(warm)"
low="$(warm BL_JIT_WARMUP_BASE=16)"
if ! grep -q '^\[jit\] \(often\|rare\)#' <<< "$default" && grep -q '^\[jit\] often#.*warm after 1[0-9] fires.*cost in us: compiler [0-9]*, share [0-9]*, module [0-9]*, instance [0-9]*$' <<< "$low" \
    && ! grep -q '^\[jit\] rare#' <<< "$low"; then
    echo "ok    jit-warmup-base (jit)"
else
    echo "FAIL  jit-warmup-base (jit): compiles with the default base: $(grep -c '^\[jit\] \(often\|rare\)#' <<< "$default" || true) (expected 0); with base 16: $(grep '^\[jit\] \(often\|rare\)#' <<< "$low" | head -2)"
    fail=1
fi

# Callees of compiled code warm up faster: the 200 handlers of a table that a compiled loop calls
# 1000 times each compile (every 8 calls from compiled code count as a fire), with
# BL_JIT_CALLEE_CREDIT=0 (only the interpreter's fires, about 30 each) none does
handlers() {
    env -u BL_JIT_CALLEE_CREDIT "$@" BL_JIT=2 node "$jsc" "$here/jit-callee-tierup.js" 2>&1 | grep -c '^\[jit\] h[0-9]*#.* bytes' || true
}
credited="$(handlers)"
uncredited="$(handlers BL_JIT_CALLEE_CREDIT=0)"
if [ "$credited" -ge 190 ] && [ "$uncredited" = 0 ]; then
    echo "ok    jit-callee-tierup compiles (jit): $credited of 200 handlers, $uncredited without the credit"
else
    echo "FAIL  jit-callee-tierup compiles (jit): $credited of 200 handlers compiled (at least 190), $uncredited without the credit (expected 0)"
    fail=1
fi

# The module of a large VM-like function: wasm bytes per byte of bytecode (fast paths of scope
# and element access in functions of the module, not inline at every site)
sizes="$(BL_JIT=2 node "$jsc" "$here/jit-size.js" 2>&1)"
size="$(sed -n 's/^\[jit\] vmDispatch#.*LLIntFunctionCall, \([0-9]*\)\]: \([0-9]*\) bytes.*/\2 \1/p' <<< "$sizes" | head -1)"
if [ -n "$size" ] && [ "$(awk -v s="$size" 'BEGIN { split(s, a, " "); print (a[1] <= 12 * a[2]) }')" = 1 ]; then
    echo "ok    jit-size (jit): $size"
else
    echo "FAIL  jit-size (jit): module and bytecode bytes '$size' (at most 12 times the bytecode)"
    fail=1
fi

# Bytes of WASM per statement (the dispatch with 5 copies of a statement against 1 in its 200
# cases): at most half of what they were with everything inline (about 260 and 230), `s = s ^ c`
# and `s = s + j` below the 94 and 123 they took before the register cache; a read by name at
# most 60 bytes more than the 77 it took without its inline check; a product of doubles whose
# profile saw only doubles (about 125, 155 before #1192) below the old inline path
for kind in ifmov:130 xor:90 add:118 dmul:140 prop:137; do
    name="${kind%%:*}"
    limit="${kind#*:}"
    per="$(sed -n "s/^\[jit\] stmt_${name}_\([15]\)#.*: \([0-9]*\) bytes.*/\1 \2/p" <<< "$sizes" | sort | awk '{ size[$1] = $2 } END { if (size[1] && size[5]) printf "%.0f", (size[5] - size[1]) / 800 }')"
    if [ -n "$per" ] && [ "$per" -le "$limit" ]; then
        echo "ok    jit-size $name (jit): $per bytes per statement"
    else
        echo "FAIL  jit-size $name (jit): '$per' bytes per statement (at most $limit)"
        fail=1
    fi
done

# A tiny function's module: its own code, the helpers it calls imported from the runtime module
# (about 790 bytes, plus the 18 bytes of the slow entry count that BL_JIT=2 adds to its out of
# line function)
tiny="$(sed -n 's/^\[jit\] tiny#.*: \([0-9]*\) bytes.*/\1/p' <<< "$sizes" | head -1)"
if [ -n "$tiny" ] && [ "$tiny" -le 820 ]; then
    echo "ok    jit-size tiny (jit): $tiny bytes"
else
    echo "FAIL  jit-size tiny (jit): '$tiny' bytes (at most 820)"
    fail=1
fi

# The branch hints of the large VM-like function's module (BL_JIT=3 writes the modules into the
# working directory): valid, so V8 keeps the code that rarely runs out of the instruction cache
dump="$(mktemp -d)"
if hints="$(cd "$dump" && BL_JIT=3 node "$jsc" "$here/jit-size.js" > /dev/null 2>&1; node "$here/jit-branch-hints.mjs" "$dump"/jit-*.wasm 2>&1)" && grep -q "^OK " <<< "$hints"; then
    echo "ok    jit-branch-hints (jit): ${hints#OK }"
else
    echo "FAIL  jit-branch-hints (jit): $hints"
    fail=1
fi
rm -rf "$dump"

# How often the JIT probes the machine stack: in Safari from the 8th level on, by a frame, elsewhere
# neither below 64 levels nor for a sort
if probes="$(node "$here/jit-stack-probe.mjs" "$jsc" 2>&1)"; then
    echo "ok    jit-stack-probe (jit)"
else
    echo "FAIL  jit-stack-probe (jit): $probes"
    fail=1
fi

# Two copies run often. The rest run once or a few times from a compiled loop.
for test in jit-cold-copies jit-cold-callers; do
    copies="$(BL_JIT=2 node "$jsc" "$here/$test.js" 2>&1)"
    count="$(grep -c '^\[jit\] anonymous#.* bytes' <<< "$copies" || true)"
    if grep -q "^OK $test" <<< "$copies" && [ "$count" = 2 ]; then
        echo "ok    $test (jit)"
    else
        echo "FAIL  $test (jit): $count compiles (expected 2)"
        fail=1
    fi
done

# The realms of jit-shared-code.js share modules: the second realm's compiles of the script's
# functions reuse the first one's (the JIT logs each reuse)
reused="$(BL_JIT=2 node "$jsc" "$here/jit-shared-code.js" 2>&1 | grep -c '^\[jit\] .*module reused' || true)"
if [ "$reused" -ge 20 ]; then
    echo "ok    jit-shared-code reuse (jit): $reused modules reused"
else
    echo "FAIL  jit-shared-code reuse (jit): $reused modules reused (at least 20)"
    fail=1
fi

# Compiled code stays through a full GC of old code, code thrown away compiles again
kept="$(compiles)"
again="$(compiles --forceCodeBlockToJettisonDueToOldAge=true)"
if [ "$kept" = 1 ] && [ "$again" = 2 ]; then
    echo "ok    jit-recompile (jit)"
else
    echo "FAIL  jit-recompile (jit): compiled $kept times through a GC (expected 1), $again times after the code was thrown away (expected 2)"
    fail=1
fi

exit $fail
