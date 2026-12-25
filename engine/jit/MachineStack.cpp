/*
 * The machine stack (MachineStack.h). The browser stops a WASM thread whose machine stack is full
 * with a RangeError in the middle of the engine's C++, which leaves the engine broken. JSC's
 * limits only see the shadow stack (4 MB per thread), while a Chromium worker has about 500 KB of
 * machine stack left when a page's script runs: deep C++ recursion (chains of proxies, getters,
 * toString, the code of long expressions) filled it first. So JSC's recursion checks
 * (VM::isSafeToRecurse, patch 0075) also probe the machine stack.
 */
#include "config.h"
#include "MachineStack.h"

#include "LentStack.h"
#include "VM.h"

#include <algorithm>
#include <emscripten/em_asm.h>
#include <emscripten/em_js.h>
#include <emscripten/stack.h>
#include <limits>
#include <wtf/MachineStack.h>
#include <wtf/SetForScope.h>
#include <wtf/StackPointer.h>

namespace WTF {
static void enteredVM();
}

namespace JSC {

// Safari: its workers have about 330 KB of machine stack left when a script runs, and its first
// tier takes 16 bytes for each local (Chromium 480 KB and 8 bytes, Firefox 1 MB)
EM_JS(int, isSafari, (), {
    const agent = typeof navigator == 'undefined' ? "" : navigator.userAgent;
    return agent.includes('AppleWebKit') && !agent.includes('Chrom');
});

static bool safari()
{
    static const bool value = isSafari();
    return value;
}

// Whether the machine stack has room for `bytes` more: 0 no, 1 yes (measured by a recursion),
// 2 yes (measured by a frame, which costs nearly nothing). A probe is a WASM function that the
// browser stops with a RangeError where it would not fit, caught right here with nothing of the
// engine between.
// - The recursion: frames of known size (32 values live across each call, about 313 bytes in
//   V8) as deep as `bytes` needs. About 8 us for 94 KB.
// - The frame (only for 94 KB): one function with a frame that large, which holds loaded values
//   across a call on a path it never takes, so it only runs its prologue. That checks the stack
//   pointer minus the frame size against the limit (V8's both tiers do, SpiderMonkey's measured
//   too) without touching the frame. About 0.1 us. It is made at the first probe and trusted once
//   a test in a later task showed that it fails where the recursion fails: other engines or tiers
//   may make a large frame without checking it. The test runs frames like the recursion's as deep
//   as the stack goes, counting them into memory, then again to where the recursion finds no room
//   for 90 % of the frame, and calls the frame there: about 1 ms per thread in Chromium once the
//   page main thread compiled the frame (prepareMachineStackProbes), else about 3 ms. Deeper and
//   deeper JS frames probing every 16 levels took 8 to 11 ms, and 60 to 1000 ms under V8's
//   sampling profiler, which walks the whole stack at every sample. Without WebAssembly SIMD the
//   frame's module fails and the recursion probes. Where 188 KB are asked for it calls itself
//   once. Firefox has one frame of 282 KB instead, for all that ask there: its first tier checks for
//   a whole frame but only takes the room of the values it holds, so two of 94 KB below each other
//   found 188 KB where 100 were left. Only one large function in any case: the optimizing tiers
//   compile it in the background, 1 to 7 s of CPU time.
// - Safari: a frame for every size, trusted from the start: each of its tiers checks the whole
//   frame in the prologue (it failed where real frames of that size failed), in at most 0.1 us.
//   Not the recursion: its optimizing tier makes those frames 84 bytes, so the probe found room
//   where there was none and the stack overflowed (GitHub and Wikipedia on an iPhone 15).
EM_JS(int, probeMachineStack, (int bytes, int safari), {
    // Per thread: the engine's workers keep it as a global (tests read it), the page main thread
    // (prepareMachineStackProbes) in the module, not in the host page's window
    const home = typeof ENVIRONMENT_IS_PTHREAD != 'undefined' && ENVIRONMENT_IS_PTHREAD ? globalThis : Module;
    let stack = home.blMachineStack;
    if (!stack) {
        // Made once: a page may take millions of probes, and Safari collected the functions of all of
        // them only after hundreds of megabytes
        const fits = (probe, argument) => {
            try {
                probe(argument);
                return true;
            } catch (e) {
                return false;
            }
        };
        const leb = (n) => {
            const out = [];
            do {
                const low = n & 0x7f;
                n >>>= 7;
                out.push(n ? low | 0x80 : low);
            } while (n);
            return out;
        };
        const join = (...parts) => {
            const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
            let at = 0;
            for (const part of parts) {
                out.set(part, at);
                at += part.length;
            }
            return out;
        };
        // A module of functions (func (param i32) (result i32)) with these bodies, exported as
        // a, b and so on, and its memory exported as m: one page of its own. In Safari the engine's
        // (e.m), which no probe there touches: Safari has room for few memories (8, some devices 3)
        // and collects all garbage of the thread before it makes another one, for which new
        // threads sometimes waited half a minute (#912)
        const module = (...bodies) => {
            const exports = [bodies.length + 1, 1, 0x6d, 2, 0];
            bodies.forEach((_, k) => exports.push(1, 0x61 + k, 0, k));
            const code = join([bodies.length], ...bodies.flatMap((body) => [leb(body.length), body]));
            const imported = safari ? [2, 11, 1, 1, 0x65, 1, 0x6d, 2, 3, 0, 0x80, 0x80, 4] : [];
            return join([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 6, 1, 0x60, 1, 0x7f, 1, 0x7f, ...imported,
                3, bodies.length + 1, bodies.length, ...bodies.map(() => 0), ...(safari ? [] : [5, 3, 1, 0, 1]),
                7, ...leb(exports.length), ...exports, 10, ...leb(code.length)], code);
        };
        // n nested frames of the function `self`, each with 32 values live across its call, each
        // first with `entry`, the innermost with `bottom`
        const values = 32;
        const nested = (self, entry, bottom) => {
            const body = [1, values, 0x7e, ...entry];
            for (let k = 1; k <= values; k++)
                body.push(0x20, 0, 0xad, 0x42, k, 0x7c, 0x21, k);
            body.push(0x20, 0, 0x45, 0x04, 0x7f, ...bottom, 0x05, 0x20, 0, 0x41, 1, 0x6b, 0x10, self, 0x0b, 0x20, 1);
            for (let k = 2; k <= values; k++)
                body.push(0x20, k, 0x7c);
            body.push(0xa7, 0x6a, 0x0b);
            return body;
        };
        // a(n): n nested frames
        const recursion = nested(0, [], [0x41, 0]);
        // a(n) = 1 from n + 1 nested frames of this size, n below 16: else load the vectors, call a(0)
        // and add them all to it. Vectors of 16 bytes, 6016 for 94 KB: V8 compiles that frame on its first call, in
        // about 2 ms instead of the 3.5 to 7 ms of 12032 values of 8 bytes.
        // Every value has an address of its own, or a compiler would load it once. The step to it,
        // 16, takes 5 bytes instead of 1: Safari leaves functions of more than 100000 bytes to its
        // first tier, its optimizing one took 1.7 s for this frame (in the background).
        const large = (size) => {
            const count = size / 16;
            const repeat = (...bytes) => {
                const out = new Uint8Array(count * bytes.length);
                out.set(bytes);
                for (let filled = bytes.length; filled < out.length; filled *= 2)
                    out.copyWithin(filled, 0, filled);
                return out;
            };
            return join([0, 0x20, 0, 0x41, 16, 0x49, 0x04, 0x7f,
                0x20, 0, 0x45, 0x04, 0x7f, 0x41, 1, 0x05, 0x20, 0, 0x41, 1, 0x6b, 0x10, 0, 0x0b, 0x05],
                repeat(0x20, 0, 0x41, 0x90, 0x80, 0x80, 0x80, 0, 0x6a, 0x22, 0, 0xfd, 0, 4, 0),
                [0x20, 0, 0x10, 0, 0xfd, 0x11],
                repeat(0xfd, 0x6e),
                [0xfd, 0x1b, 0, 0x0b, 0x0b]);
        };
        const compile = (body) =>
            new WebAssembly.Instance(new WebAssembly.Module(module(body)), safari ? { e: { m: wasmMemory } } : {}).exports.a;
        const descend = safari ? null : compile(recursion);
        stack = home.blMachineStack = {
            fits,
            recursion: descend,
            // Firefox's workers have twice the stack of Chromium's
            isLarge: !safari && fits(descend, Math.ceil(700 * 1024 / 313)),
            // 94 KB, not in a large stack
            frame: null,
            // For the functions of the engine: 188 KB, in a large stack 282
            engineFrame: null,
            instance: null,
            // Runs the function of a table index on a machine stack of its own. A promising function
            // starts on a new one (JSPI, 984 KB in V8, 1 MB in SpiderMonkey), and since nothing here
            // suspends it, it returns when the function did. In Safari it shares the caller's.
            onNewStack: null,
            canAddStacks: !safari && typeof WebAssembly.promising == 'function',
            // How long the test of the frame took (tests/core/stack-test.mjs)
            calibrationMs: null,
            // Safari: the frames by their size, each made at its first probe
            frames: {},
            makeFrame: (size) => compile(large(size)),
        };
        const frames = (size) => Math.ceil(size / 313);
        // b(n): n + 1 nested frames like the recursion's, each storing its n at address 0, the
        // innermost calling a(0) of the frame
        const descent = nested(1, [0x41, 0, 0x20, 0, 0x36, 2, 0], [0x41, 0, 0x10, 0]);
        const frameBytes = (stack.isLarge ? 282 : 94) * 1024;
        if (!safari) WebAssembly.instantiate(module(large(frameBytes), descent)).then(({ instance }) => {
            // Kept: the other threads find the code V8 compiled for it (prepareMachineStackProbes)
            stack.instance = instance;
            const { a: probe, b: descend, m: memory } = instance.exports;
            const level = new Int32Array(memory.buffer);
            // As deep as the stack goes, then the frame where the recursion finds no room for
            // 90 % of it. Tried again when the descent did not reach it: a tier of other frame
            // sizes may have taken over in between.
            const failsNearTheEnd = () => {
                const deepest = 0x40000000;
                if (fits(descend, deepest))
                    return false;
                const depth = deepest - level[0] + 1 - frames(0.9 * frameBytes);
                level[0] = -1;
                return depth > 0 && !fits(descend, depth) && level[0] === 0;
            };
            const start = performance.now();
            try {
                if (fits(probe, 0) && (failsNearTheEnd() || failsNearTheEnd() || failsNearTheEnd()))
                    [stack.frame, stack.engineFrame] = stack.isLarge ? [null, probe] : [probe, () => probe(1)];
            } catch (e) {
            }
            stack.calibrationMs = performance.now() - start;
        }, () => {});
    }
    if (safari) {
        stack.frames[bytes] ??= stack.makeFrame(bytes);
        return stack.fits(stack.frames[bytes], 0) ? 2 : 0;
    }
    if (bytes === 94 * 1024 && stack.frame)
        return stack.fits(stack.frame, 0) ? 2 : 0;
    if (bytes === (stack.isLarge ? 282 : 188) * 1024 && stack.engineFrame)
        return stack.fits(stack.engineFrame, 0) ? 2 : 0;
    return stack.fits(stack.recursion, Math.ceil(bytes / 313)) ? 1 : 0;
});

// Calls the function pointer on a new machine stack: 0 when the browser has none or this one has no
// room for the call. The calls to JS that follow run on this stack, each new stack takes 1 to 3 KB
// of it.
EM_JS(int, callOnNewMachineStack, (void* call, void* argument), {
    call >>>= 0;
    argument >>>= 0;
    const stack = globalThis.blMachineStack;
    if (!stack.canAddStacks)
        return 0;
    try {
        stack.recursion(Math.ceil(40 * 1024 / 313));
        stack.onNewStack ??= WebAssembly.promising(wasmTable.get(call));
        // An error ends the engine (callOnAddedStack), here is what it was
        stack.onNewStack(argument).catch((error) => err(`On an added machine stack: ${error?.stack ?? error}`));
    } catch (e) {
        return 0;
    }
    return 1;
});

EM_JS(int, browserAddsMachineStacks, (), { return globalThis.blMachineStack && blMachineStack.canAddStacks ? 1 : 0; });

// -1: this thread had no probe yet
EM_JS(int, machineStackIsLarge, (), { return globalThis.blMachineStack ? +blMachineStack.isLarge : -1; });

// Whether this thread has the stack of Firefox. There scripts leave more of it: a layout they force
// goes on on up to 66 added stacks, each of which takes 4 KB of this one (1 KB in Chromium).
constexpr int largeStackRoom = 282 * 1024;

static bool hasLargeStack()
{
    static thread_local int isLarge = -1;
    if (isLarge < 0) [[unlikely]]
        isLarge = machineStackIsLarge();
    return isLarge > 0;
}

// Whether script runs on the first stack that a recursion on an added one called. There is no more
// room than that recursion left
static thread_local bool calledFromAddedStack;

static int roomForScripts(int bytes)
{
    return hasLargeStack() && !calledFromAddedStack ? largeStackRoom : bytes;
}

// Declared in engine/src/main.cpp, which calls it (MachineStack.h is private to JavaScriptCore).
// Safari's threads share no compiled code.
void prepareMachineStackProbes()
{
    if (!safari())
        MAIN_THREAD_ASYNC_EM_ASM({ probeMachineStack(94 * 1024, 0); });
}

bool machineStackHasRoom()
{
    if (WTF::onAddedMachineStack)
        return false;
    return probeMachineStack(roomForScripts(214 * 1024), safari());
}

// 64 levels take up to 200 KB in Safari (a level that goes through the interpreter 3 KB), which
// left React's recursion a RangeError from the next recursion check (#800)
unsigned unprobedCompiledDepth()
{
    return safari() ? 8 : 64;
}

// Elsewhere the JIT's probe costs about 20 us and 480 KB leave room for the C++ of 64 levels: a
// sort takes more shadow stack than this, so every task with one would probe
intptr_t unprobedShadowStack()
{
    return safari() ? 4 * 1024 : std::numeric_limits<intptr_t>::max();
}

// A probe holds while the shadow stack grows by less than this: deep C++ recursion took 2.5
// (getters calling getters) to 9 times (the code of a long || chain) as much machine stack as
// shadow stack in Chromium, so 10 to 36 KB. Unwound by more than reset, the frames below are new
// ones, which may be larger than those the probe saw (V8 optimized their function in between, the
// || chain then took 140 instead of 102 bytes per level): probe again. With 64 KB a second deep
// recursion in the same task ran past the probe's room and crashed the engine; 16 KB probes as
// often as 64 KB on page loads (weather.com, YouTube, Reddit, Walmart), 8 KB twice as often.
constexpr uintptr_t shadowStep = 4 * 1024;
constexpr uintptr_t reset = 16 * 1024;

// A probe also holds for this many checks at most: some recursions take no shadow stack at all
// (the code of a long chain of === took about 110 bytes of machine stack per level and none of
// the shadow stack, and crashed the engine past 4500 levels), so 7 KB for them after a probe by
// a frame. A probe by the recursion is too costly for that (every 128 checks took 2 to 5 % of a
// page load): 28 KB until the frame is trusted, a few milliseconds after the first probe.
constexpr unsigned checksPerFrameProbe = 64;
constexpr unsigned checksPerRecursionProbe = 256;

// Safari's first tiers take several times as much per level (a nested regular expression 3 KB)
constexpr unsigned checksPerSafariProbe = 16;

// Room a recursion check asks for: for the growth between two probes and the RangeError JSC then
// builds. Measured in Chromium: getters calling getters crashed the engine with 43 KB and were
// safe with 58 KB; 214 KB (the JIT's) stopped Instagram, Twitch and Walmart, whose scripts
// recurse that deep, with a RangeError.
constexpr int reserveBytes = 94 * 1024;

// Where the shadow stack stood when the thread went on on an added stack
static thread_local uintptr_t addedStackStart;

// Shadow stack pointer of the last probe with room since the VM was entered (0: none), the
// checks since and how many it holds for
static thread_local uintptr_t probedAt;
static thread_local unsigned checks;
static thread_local unsigned checksPerProbe;

bool machineStackAllowsRecursion(void* stackPointer)
{
    auto pointer = reinterpret_cast<uintptr_t>(stackPointer);
    // The probe would look at the first stack. No script is compiled or runs there
    // (WTF::onFirstMachineStack in the entries of JSC::Interpreter)
    if (WTF::onAddedMachineStack && !safari()) [[unlikely]]
        return pointer + 64 * 1024 >= addedStackStart;
    if (probedAt && pointer + shadowStep >= probedAt && pointer < probedAt + reset && ++checks < checksPerProbe)
        return true;
    int probe = probeMachineStack(roomForScripts(reserveBytes), safari());
    if (!probe)
        return false;
    probedAt = pointer;
    checks = 0;
    checksPerProbe = safari() ? checksPerSafariProbe : probe == 2 ? checksPerFrameProbe : checksPerRecursionProbe;
    return true;
}

void machineStackEnteredVM()
{
    probedAt = 0;
    WTF::enteredVM();
}

// The VM this thread runs script in. Declared in VMEntryScope.cpp (patch 0227)
static thread_local VM* scriptVM;

void setMachineStackVM(VM* vm)
{
    scriptVM = vm;
}

// Where script called the engine: other calls of script lie between two such places. Null outside
static void* scriptFrame()
{
    return scriptVM ? scriptVM->topCallFrame : nullptr;
}

} // namespace JSC

namespace WTF {

// What recursive functions took of the machine stack (MachineStack.h, tools/stack-guards.mjs, which
// finds the global through machineStackUseGlobal)
asm(R"(
.section .globals,"",@
.globaltype bl_machine_stack_use, i32
.globl bl_machine_stack_use
bl_machine_stack_use:
.text
)");

extern "C" [[gnu::used, gnu::noinline]] int machineStackUseGlobal()
{
    return machineStackUse();
}

// A guard counts its own frame as the interpreter of Safari makes it, not those of the functions
// between it and the next guard, and the optimizing tier of Safari inlines them into larger frames: an
// iPhone took more than eight times what was counted, Chromium and Firefox nearly four times (240 KB
// counted left 73 and 34 KB of an added stack). What counts nothing at all, like text shaping or one
// line of inline layout, comes on top. So a budget is a small part of the room that was found.
constexpr int budgetPart = 6;
constexpr int safariBudget = 4 * 1024;
constexpr int firstStackRoom = 188 * 1024;
constexpr int addedStackBudget = 960 * 1024 / budgetPart;

thread_local constinit bool onAddedMachineStack = false;

// Lets the functions called while it is in scope take bytes before they look for room again
class MachineStackBudget {
public:
    explicit MachineStackBudget(int bytes)
        : m_use(machineStackUse())
    {
        setMachineStackUse(machineStackLimit - bytes);
    }
    ~MachineStackBudget() { setMachineStackUse(m_use); }

private:
    int m_use;
};

struct AddedStackCall {
    void (*function)(void*);
    void* argument;
    bool returned { false };
};

static void runAddedStackCall(void* argument)
{
    MachineStackBudget scope { JSC::safari() ? safariBudget : addedStackBudget };
    auto& call = *static_cast<AddedStackCall*>(argument);
    call.function(call.argument);
    call.returned = true;
}

// The last half of the shadow stack and the last lent stacks are for the functions that must run to
// their end. On them those that can leave out a part of their work find no room (hasRoom).
thread_local constinit bool onReservedMachineStack = false;

// The shadow stack ends without any error, in the memory below it
static bool shadowStackHasRoom()
{
    uintptr_t end = emscripten_stack_get_end();
    uintptr_t size = emscripten_stack_get_base() - end;
    return emscripten_stack_get_current() - end >= size / (onReservedMachineStack ? 8 : 2);
}

static bool browserAddsStacks()
{
    static thread_local int adds = -1;
    if (adds < 0) {
        JSC::probeMachineStack(94 * 1024, JSC::safari());
        adds = JSC::browserAddsMachineStacks();
    }
    return adds;
}

// Where the shadow stack stood when the first stack had no room, 0 since it had some
static thread_local uintptr_t fullAt;

// What functions count more once the first stack was full: all of them look for room then, so the
// outermost one moves to an added stack and not each of the many it calls. More than any budget.
constexpr int fullUse = 1 << 20;

// Looks with room whose functions run, and where the shadow stack stood when a probe found room on the
// first stack since the VM was entered (0: none), in which call from script. No probe again for a
// function that starts no deeper than that, in the same call and not in another budget: the parser of
// a page looked 130000 times for 1 MB of markup. Another call from script may stand on much more
// machine stack with the same shadow stack.
static thread_local int budgetsInUse;
static thread_local uintptr_t roomAt;
static thread_local void* roomInCall;

// Where scripts run JSC leaves 94 KB less what grew since its probe. In Safari that is too little for
// what functions may take before the first look, so they start with a part of it.
static void enteredVM()
{
    roomAt = 0;
    static thread_local bool didEnter;
    if (didEnter) [[likely]]
        return;
    didEnter = true;
    if (JSC::safari())
        setMachineStackUse(machineStackUse() + machineStackLimit - safariBudget);
}

static int probeForBudget()
{
    if (JSC::safari())
        return JSC::probeMachineStack(94 * 1024, true) ? safariBudget : 0;
    if (JSC::probeMachineStack(JSC::hasLargeStack() ? JSC::largeStackRoom : firstStackRoom, false))
        return firstStackRoom / budgetPart;
    // With less room than the first one an added stack is better: calls to JS need this one
    constexpr int smallRoom = 94 * 1024;
    return !browserAddsStacks() && JSC::probeMachineStack(smallRoom, false) ? smallRoom / budgetPart : 0;
}

extern "C" [[gnu::used, gnu::noinline]] int lookForMachineStack()
{
    int use = machineStackUse();
    bool isFirst = !onAddedMachineStack;
    auto here = reinterpret_cast<uintptr_t>(currentStackPointer());
    // Only Safari can probe an added stack. No probe again for those that the outermost one calls, at
    // the same depth.
    if (isFirst ? fullAt && here <= fullAt + 1024 : !JSC::safari())
        return noMachineStack;

    bool isKnown = isFirst && !budgetsInUse && roomAt && here >= roomAt && roomInCall == JSC::scriptFrame();
    int budget = JSC::safari() ? safariBudget : firstStackRoom / budgetPart;
    if (!isKnown) {
        // The functions called for this do not look for room themselves
        setMachineStackUse(-fullUse);
        budget = probeForBudget();
        setMachineStackUse(use);
        if (isFirst) {
            fullAt = budget ? 0 : here;
            roomAt = budget ? here : 0;
            roomInCall = JSC::scriptFrame();
        }
        if (!budget)
            return noMachineStack;
    }
    ++budgetsInUse;
    setMachineStackUse(machineStackLimit - budget);
    // At least 1: 0 means no look
    return std::max(use - (use >= fullUse / 2 ? fullUse : 0) - (machineStackLimit - budget), 1);
}

extern "C" [[gnu::used, gnu::noinline]] void leaveMachineStackBudget()
{
    --budgetsInUse;
}

static bool callOnAddedStack(void (*function)(void*), void* argument)
{
    AddedStackCall call { function, argument };
    SetForScope addedScope { onAddedMachineStack, true };
    SetForScope startScope { JSC::addedStackStart, reinterpret_cast<uintptr_t>(currentStackPointer()) };
    SetForScope probedScope { JSC::probedAt, 0 };
    if (JSC::safari())
        return JSC::callOnLentMachineStack(runAddedStackCall, &call, onReservedMachineStack);
    if (!JSC::callOnNewMachineStack(reinterpret_cast<void*>(runAddedStackCall), &call))
        return false;
    // Its error only rejects a promise: this one ends the engine like any other
    if (!call.returned) [[unlikely]]
        EM_ASM({ throw new RangeError('Maximum call stack size exceeded on a new machine stack'); });
    return true;
}

static bool callWithAddedStack(void (*function)(void*), void* argument)
{
    if (!shadowStackHasRoom())
        return false;
    int use = machineStackUse();
    bool isFirst = !onAddedMachineStack;
    setMachineStackUse(-fullUse);
    bool called = callOnAddedStack(function, argument);
    setMachineStackUse(isFirst && called && use < fullUse / 2 ? use + fullUse : use);
    return called;
}

bool callWithMoreMachineStack(void (*function)(void*), void* argument)
{
    return !onReservedMachineStack && callWithAddedStack(function, argument);
}

// What the guards call where lookForMachineStack finds no room (tools/stack-guards.mjs). It calls the
// function in any case: without another stack it runs on where it is, and what it calls looks no more.
extern "C" [[gnu::used, gnu::noinline]] void guardCallOnAddedStack(void (*function)(void*), void* argument)
{
    if (!onReservedMachineStack && callWithAddedStack(function, argument))
        return;
    SetForScope reservedScope { onReservedMachineStack, true };
    if (callWithAddedStack(function, argument))
        return;
    MachineStackBudget scope { 1 << 30 };
    function(argument);
}

EM_JS(void, callFromJS, (void* call, void* argument), {
    call >>>= 0;
    argument >>>= 0;
    wasmTable.get(call)(argument);
});

void callOnFirstMachineStack(void (*function)(void*), void* argument)
{
    AddedStackCall call { function, argument };
    SetForScope addedScope { onAddedMachineStack, false };
    SetForScope calledScope { JSC::calledFromAddedStack, true };
    SetForScope probedScope { JSC::probedAt, 0 };
    callFromJS(reinterpret_cast<void*>(+[](void* argument) {
        // Another look for room comes first
        MachineStackBudget scope { 0 };
        auto& call = *static_cast<AddedStackCall*>(argument);
        call.function(call.argument);
    }), &call);
}

} // namespace WTF
