// Event loop of the engine.
//
// WebCore uses the generic WTF RunLoop. Normally a thread would block in
// RunLoop::run(). In a web worker that does not work: the worker has to return
// to the JS event loop again and again, otherwise no messages (network, host
// commands) arrive anymore.
//
// So the RunLoop is driven from outside:
// - RunLoop reports "there is work" through the wake-up callback (from any
//   thread) -> we schedule a pump step on the engine thread (coalesced)
// - after every pump step a timer is set for the next due WebCore timer
//   (RunLoop::nextTimerFireTime, patch 0005)

#include "config.h"
#include "Engine.h"
#include "EngineConfig.h"
#include "ForcedUpdates.h"
#include "FramePause.h"
#include "HiddenViews.h"
#include "MemoryWatch.h"
#include "ThreadStop.h"
#include "UserNavigation.h"
#include "WebView.h"

#include <algorithm>
#include <atomic>
#include <cstdarg>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <emscripten/emscripten.h>
#include <emscripten/proxying.h>
#include <emscripten/stack.h>
#include <emscripten/threading.h>
#include <pthread.h>
#include <JavaScriptCore/ConsoleTypes.h>
#include <JavaScriptCore/DeferGCInlines.h>
#include <JavaScriptCore/HeapInlines.h>
#include <JavaScriptCore/JSLock.h>
#include <JavaScriptCore/TopExceptionScope.h>
#include <JavaScriptCore/VM.h>
#include <JavaScriptCore/Watchdog.h>
#include <WebCore/CommonVM.h>
#include <WebCore/JSDOMGlobalObject.h>
#include <WebCore/ScriptExecutionContext.h>
#include <WebCore/ThreadGlobalData.h>
#include <WebCore/Timer.h>
#include <wtf/Deque.h>
#include <wtf/MonotonicTime.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/RunLoop.h>
#include <wtf/Vector.h>
#include <wtf/text/MakeString.h>

namespace BrowserLite {

static pthread_t s_engineThread;
static std::atomic<bool> s_engineThreadSet { false };

void setEngineThread()
{
    s_engineThread = pthread_self();
    s_engineThreadSet.store(true, std::memory_order_release);
}

pthread_t engineThread()
{
    return s_engineThreadSet.load(std::memory_order_acquire) ? s_engineThread : 0;
}

bool isEngineThread()
{
    return s_engineThreadSet.load(std::memory_order_acquire) && pthread_equal(pthread_self(), s_engineThread);
}

// Detects input without an answer: after an input the host sends a mark, the
// engine thread stores it here after handling the input. The host reads it
// directly in memory; if it stays behind for long, the engine thread hangs
// (script, C++ loop, lock).
static std::atomic<uint32_t> s_inputMark;
static_assert(std::atomic<uint32_t>::is_always_lock_free);

extern "C" EMSCRIPTEN_KEEPALIVE void bl_input_mark(uint32_t mark)
{
    runOnEngineThread([mark] { s_inputMark.store(mark, std::memory_order_release); });
}

extern "C" EMSCRIPTEN_KEEPALIVE uintptr_t bl_input_mark_address()
{
    return reinterpret_cast<uintptr_t>(&s_inputMark);
}

// Whether the host waits for an answer of the engine thread (input or a call): 0 when it waits
// for nothing, otherwise a value that changes each time it starts to wait anew (also when the
// user chose to wait on). The host writes it directly in memory, the script watchdog reads it.
static std::atomic<uint32_t> s_hostWait;

extern "C" EMSCRIPTEN_KEEPALIVE uintptr_t bl_host_wait_address()
{
    return reinterpret_cast<uintptr_t>(&s_hostWait);
}

static Vector<Function<void()>>& topLevelWork()
{
    static NeverDestroyed<Vector<Function<void()>>> work;
    return work;
}

void runAtTopLevel(Function<void()>&& work)
{
    topLevelWork().append(WTF::move(work));
}

// The conservative GC scans the C stack from its own frames up to the base. In WebAssembly JSC
// only zeroes the stack of the interpreter (sanitizeStackForVM with C_LOOP), so frames that do not
// write every slot (the register state of setjmp, buffers, padding) show what earlier calls left
// there: text like "123\n" is an address in a heap of more than 160 MB, and such words kept whole
// pages alive. So the engine zeroes the stack below a work item before its frames grow there and
// again before the GC at its end. A work item's frames take a few KB, the GC's too: zero more
// than that below the caller. Needs no frame of its own on the stack (no address taken), so the
// caller's stack pointer is the current one.
static constexpr size_t clearedStackBytes = 64 * 1024;

NEVER_INLINE void clearStackBelow()
{
    auto top = emscripten_stack_get_current();
    auto end = std::max(emscripten_stack_get_end(), top - std::min(top, clearedStackBytes));
    memset(reinterpret_cast<void*>(end), 0, top - end);
}

// main() runs on the engine thread (PROXY_TO_PTHREAD) and ends with an unwind to the JS event
// loop, which leaves the stack pointer where main was: its frames and those above it stay below
// the base for good, and every GC scans them, so their old words kept the same pages alive in
// every run. Zeroes them from the caller up to the base, right before that unwind (nothing
// reads them afterwards, the unwind runs no destructors).
NEVER_INLINE void clearStackAboveForUnwind()
{
    auto top = emscripten_stack_get_current();
    memset(reinterpret_cast<void*>(top), 0, emscripten_stack_get_base() - top);
}

// Since when the engine thread runs its outermost work item, 0 while it waits for work: the
// scrolling thread does not wait for a thread in a long script (engineThreadInLongScript)
static std::atomic<double> s_workSince { 0 };
static std::atomic<JSC::VM*> s_workVM { nullptr };

bool engineThreadInLongScript(Seconds minimum)
{
    double since = s_workSince.load(std::memory_order_relaxed);
    auto* vm = s_workVM.load(std::memory_order_relaxed);
    if (!since || !vm || WTF::MonotonicTime::now() - WTF::MonotonicTime::fromRawSeconds(since) < minimum)
        return false;
    // Read from another thread: only whether JS is on the engine thread's stack right now (a long
    // rendering update is not a reason to scroll past a listener that may cancel)
    return std::atomic_ref(vm->entryScope).load(std::memory_order_relaxed);
}

EM_JS(void, bl_timers_due_now, (), { blTimersDueNow(); });

// At the end of a step: Safari's worker otherwise stands still for a second after a long one
// (engine/js/overdue-timers.js)
static void keepBrowserTimersFromBeingOverdue(WTF::MonotonicTime now)
{
    static WTF::MonotonicTime last;
    if (now - last < 500_ms)
        return;
    last = now;
    bl_timers_due_now();
}

// A step of the engine thread: one task it takes from its JS event loop (a RunLoop pass, a local
// task, a call of the host such as a navigation) until it returns there, with its GC. A step over
// 50 ms goes into the debug log as "RunLoop step took N ms", naming what ran when it was no
// RunLoop pass (a Back on 20min.ch ran as a navigation for 17 s on a phone without a line).
// Nested work of a step is part of it; the steps of a nested event loop (a dialog, a frame's script
// paused for the user) are their own and not part of it: the line counts them apart
// (", N ms in a nested event loop"). Before, a priority task of 41.7 s on 20min.ch's Back was a
// paused ad frame's script around the page's React task of 35.6 s, which had its own line.
class EngineStep {
public:
    // Inside a step a named one only names that step, if it has no name yet
    EngineStep(const char* kind, bool named)
        : m_outer(s_current)
        , m_kind(kind)
        , m_named(named)
        , m_start(WTF::MonotonicTime::now())
    {
        if (m_outer && named)
            name(kind);
        s_current = this;
    }

    ~EngineStep()
    {
        s_current = m_outer;
        if (m_outer)
            return;
        auto now = WTF::MonotonicTime::now();
        keepBrowserTimersFromBeingOverdue(now);
        auto duration = (now - m_start - m_nested).milliseconds();
        if (duration <= 50) {
            forcedUpdatesStepEnded(false);
            return;
        }
        char nested[64] = "";
        if (m_nested)
            snprintf(nested, sizeof(nested), ", %.0f ms in a nested event loop", m_nested.milliseconds());
        if (!strcmp(m_kind, runLoopKind))
            debugLog("RunLoop step took %.0f ms%s", duration, nested);
        else
            debugLog("RunLoop step took %.0f ms (%s)%s", duration, m_kind, nested);
        forcedUpdatesStepEnded(true);
    }

    // Names the outermost running step
    static void name(const char* kind)
    {
        auto* step = s_current;
        while (step && step->m_outer)
            step = step->m_outer;
        if (step && !step->m_named) {
            step->m_kind = kind;
            step->m_named = true;
        }
    }

    // A nested event loop's steps are steps of their own, its time is not the outer step's
    struct NestedEventLoop {
        EngineStep* outer;
        WTF::MonotonicTime start;
    };
    static NestedEventLoop enterNestedEventLoop() { return { std::exchange(s_current, nullptr), WTF::MonotonicTime::now() }; }
    static void leaveNestedEventLoop(const NestedEventLoop& loop)
    {
        s_current = loop.outer;
        auto* step = loop.outer;
        while (step && step->m_outer)
            step = step->m_outer;
        if (step)
            step->m_nested += WTF::MonotonicTime::now() - loop.start;
    }

    static constexpr const char* runLoopKind = "RunLoop";

private:
    static EngineStep* s_current;
    EngineStep* m_outer;
    const char* m_kind;
    bool m_named;
    WTF::MonotonicTime m_start;
    Seconds m_nested;
};

EngineStep* EngineStep::s_current;

void nameEngineStep(const char* kind)
{
    EngineStep::name(kind);
}

// All work on the engine thread runs under JSLock and a DeferGC. In
// WebAssembly the conservative GC does not see local variables. So it may only
// run when nothing of JSC/WebCore is on the stack: at the end of the outermost
// DeferGC, so here after the work (patch 0012, Heap.cpp). That way there is no
// need for --spill-pointers, which makes everything about 10x slower.
template<typename Work>
static void runWithGCAfterwards(Work&& work)
{
    auto* vm = WebCore::commonVMOrNull();
    if (!vm) {
        work();
        for (auto& next : std::exchange(topLevelWork(), { }))
            next();
        return;
    }
    JSC::JSLockHolder lock(*vm);
    // Already inside a work item (e.g. the run loop pump from
    // runOnEngineThread): no second DeferGC, the GC at safe points (patch
    // 0012) needs exactly one level
    if (vm->heap.isDeferred()) {
        work();
        return;
    }
    clearStackBelow();
    auto gcStart = WTF::MonotonicTime::now();
    s_workVM.store(vm, std::memory_order_relaxed);
    s_workSince.store(gcStart.secondsSinceEpoch().value(), std::memory_order_relaxed);
    {
        JSC::DeferGC deferGC(*vm);
        work();
        gcStart = WTF::MonotonicTime::now();
        clearStackBelow();
    } // a deferred GC runs here
    s_workSince.store(0, std::memory_order_relaxed);
    if (debugEnabled()) {
        // heap.size() walks every block: only after a GC worth logging, not around every work
        // item (with the debug log that was about 5 % of the engine thread and made every work
        // item look longer)
        auto duration = (WTF::MonotonicTime::now() - gcStart).milliseconds();
        if (duration > 5)
            debugLog("GC %.0f ms, Heap %zu kB after", duration, vm->heap.size() / 1024);
    }
    for (auto& next : std::exchange(topLevelWork(), { }))
        next();
    checkMemory();
}

// Emscripten drains the queue of a thread until it is empty, including what
// arrives meanwhile. With a lot of work (animations, plus every frame from the
// UI thread) the engine worker did not return to the JS event loop for
// seconds. An OffscreenCanvas only shows a new frame when the running JS task
// ends (GitHub stayed white for about 10 s). So everything first goes into an
// own list. One pass only handles what was in it at the start and then yields
// to the event loop through a MessageChannel (without the delay of setTimeout).
static Deque<Function<void()>*>& localTasks()
{
    static NeverDestroyed<Deque<Function<void()>*>> tasks;
    return tasks;
}

// Calls of the host (input of the user, commands, frames) and the compositor's answers run in
// their order before the engine's own waiting work: a busy page queues timers, messages and
// network work for seconds (a news page with ads on a weak phone) and a tap waited behind all of
// it, the next rendering update behind the answer for the last one. They keep their order among
// each other (the clipboard is set before the Ctrl+V that pastes it).
static Deque<Function<void()>*>& priorityTasks()
{
    static NeverDestroyed<Deque<Function<void()>*>> tasks;
    return tasks;
}

// Input and the compositor's answers are also counted from the sending thread, so the engine
// thread sees them while they still sit in its mailbox: it takes them in between two of its tasks
// and returns from long work (RunLoop functions, patch 0072) for them.
static std::atomic<int> s_urgentWaiting;
// Of those the compositor's answers (runFrameAnswerOnEngineThread)
static std::atomic<int> s_frameAnswersWaiting;

bool urgentWorkWaiting()
{
    return s_urgentWaiting.load(std::memory_order_relaxed) > 0 && isEngineThread();
}

bool userWorkWaiting()
{
    return s_urgentWaiting.load(std::memory_order_relaxed) > s_frameAnswersWaiting.load(std::memory_order_relaxed) && isEngineThread();
}

// From Emscripten (system/lib/pthread/thread_mailbox.c): runs the work other
// threads sent to this one, what the JS event loop does on a notification
extern "C" void _emscripten_check_mailbox();

static bool s_localDrainScheduled;

EM_JS(void, bl_schedule_local_drain, (), {
    if (!Module.blTaskChannel) {
        Module.blTaskChannel = new MessageChannel();
        Module.blTaskChannel.port2.onmessage = function () { Module._bl__run_local_tasks(); };
    }
    Module.blTaskChannel.port1.postMessage(0);
});

static void scheduleLocalDrain()
{
    if (std::exchange(s_localDrainScheduled, true))
        return;
    bl_schedule_local_drain();
}

static void runPriorityTasks()
{
    auto& tasks = priorityTasks();
    while (!tasks.isEmpty()) {
        auto* function = tasks.takeFirst();
        EngineStep step("priority task", false);
        runWithGCAfterwards([&] {
            (*function)();
        });
        delete function;
    }
}

// Urgent work in the mailbox comes in now with all that waits there (the mailbox only queues work
// here), the priority tasks run first
static void takePriorityTasks()
{
    if (urgentWorkWaiting())
        _emscripten_check_mailbox();
    runPriorityTasks();
}

// One pass: only what was waiting at the start, the priority tasks first
static void runLocalTasks()
{
    auto& tasks = localTasks();
    takePriorityTasks();
    for (size_t count = tasks.size(); count && !tasks.isEmpty(); --count) {
        takePriorityTasks();
        if (tasks.isEmpty())
            break;
        auto* function = tasks.takeFirst();
        EngineStep step("task", false);
        runWithGCAfterwards([&] {
            (*function)();
        });
        delete function;
    }
}

extern "C" EMSCRIPTEN_KEEPALIVE void bl__run_local_tasks()
{
    clearStackBelow();
    s_localDrainScheduled = false;
    runLocalTasks();
    if (!localTasks().isEmpty() || !priorityTasks().isEmpty())
        scheduleLocalDrain();
}

static void runFunction(void* arg)
{
    localTasks().append(static_cast<Function<void()>*>(arg));
    scheduleLocalDrain();
}

static void runPriorityFunction(void* arg)
{
    priorityTasks().append(static_cast<Function<void()>*>(arg));
    scheduleLocalDrain();
}

static void proxyToEngineThread(void (*run)(void*), Function<void()>&& function)
{
    RELEASE_ASSERT(s_engineThreadSet.load(std::memory_order_acquire));
    auto* heapFunction = new Function<void()>(WTF::move(function));
    if (!emscripten_proxy_async(emscripten_proxy_get_system_queue(), s_engineThread, run, heapFunction)) {
        delete heapFunction;
        log("runOnEngineThread: proxy_async failed");
    }
}

// A script that runs on the engine thread goes on to its next safepoint (patch 0149), where a
// hidden view's script pauses for the urgent work (atSafepoint). From the sending thread: the
// trap bits are atomic.
static void requestSafepoint()
{
    auto* vm = s_workVM.load(std::memory_order_relaxed);
    if (vm && s_workSince.load(std::memory_order_relaxed) && std::atomic_ref(vm->entryScope).load(std::memory_order_relaxed))
        vm->traps().fireTrap(JSC::VMTraps::NeedSafepointGC);
}

void requestSafepointAfter(WTF::Seconds delay)
{
    JSC::VMTraps::queue().dispatchAfter(delay, [] {
        requestSafepoint();
    });
}

void runUrgentOnEngineThread(Function<void()>&& function)
{
    // Counted before the queueing and uncounted when it runs: the count never stays above what waits
    s_urgentWaiting.fetch_add(1, std::memory_order_relaxed);
    proxyToEngineThread(runPriorityFunction, [function = WTF::move(function)] {
        s_urgentWaiting.fetch_sub(1, std::memory_order_relaxed);
        function();
    });
    requestSafepoint();
}

void runFrameAnswerOnEngineThread(Function<void()>&& function)
{
    s_frameAnswersWaiting.fetch_add(1, std::memory_order_relaxed);
    s_urgentWaiting.fetch_add(1, std::memory_order_relaxed);
    proxyToEngineThread(runPriorityFunction, [function = WTF::move(function)] {
        s_urgentWaiting.fetch_sub(1, std::memory_order_relaxed);
        s_frameAnswersWaiting.fetch_sub(1, std::memory_order_relaxed);
        function();
    });
    // A hidden view's script pauses for it, not a frame's (atSafepoint)
    requestSafepoint();
}

void runOnEngineThread(Function<void()>&& function)
{
    // Also allowed from the engine thread itself: then it runs on the next pass
    // through the JS event loop (like a setTimeout(0), but without throttling).
    proxyToEngineThread(emscripten_is_main_browser_thread() ? runPriorityFunction : runFunction, WTF::move(function));
}

void runNextOnEngineThread(Function<void()>&& function)
{
    RELEASE_ASSERT(isEngineThread());
    localTasks().prepend(new Function<void()>(WTF::move(function)));
    scheduleLocalDrain();
}

// Set while a pump waits (in the mailbox or the local tasks); only that pump clears it when it
// runs. A RunLoop pass from the timer leaves it set: otherwise every wake-up during such a pass
// queues one more pump behind the waiting one, and a pass of the local tasks runs them all back
// to back (a whole RunLoop cycle of the page's tasks each) without returning to the JS event loop,
// where the host's frames arrive (on blick.ch 11 to 17 pumps, 0.3 to 2 s)
static std::atomic<bool> s_pumpScheduled { false };
static long s_timerId { 0 };
static double s_timerDeadline { 0 };

static void pumpRunLoop();

static void timerFired(void*)
{
    s_timerId = 0;
    s_timerDeadline = 0;
    // The JS event loop may run this timer before the message that brings waiting input from the
    // mailbox: the input comes first here too, like before a local task (a key waited for two
    // tasks of a busy page instead of one)
    takePriorityTasks();
    pumpRunLoop();
}

bool engineThreadIdleFor(Seconds time)
{
    if (!localTasks().isEmpty() || !priorityTasks().isEmpty() || urgentWorkWaiting() || s_pumpScheduled.load(std::memory_order_relaxed))
        return false;
    auto next = WTF::RunLoop::nextTimerFireTime();
    return !next || *next - WTF::MonotonicTime::now() >= time;
}

static void armTimerForNextScheduledTask()
{
    auto next = WTF::RunLoop::nextTimerFireTime();
    if (!next) {
        if (s_timerId) {
            emscripten_clear_timeout(s_timerId);
            s_timerId = 0;
            s_timerDeadline = 0;
        }
        return;
    }
    double deadline = next->secondsSinceEpoch().milliseconds();
    if (s_timerId && s_timerDeadline <= deadline)
        return; // an earlier timer is already running
    if (s_timerId)
        emscripten_clear_timeout(s_timerId);
    double delay = std::max(0.0, deadline - WTF::MonotonicTime::now().secondsSinceEpoch().milliseconds());
    s_timerDeadline = deadline;
    s_timerId = emscripten_set_timeout(timerFired, delay, nullptr);
}

static void pumpRunLoop()
{
    EngineStep step(EngineStep::runLoopKind, true);
    // Run all due timers and waiting tasks once
    runWithGCAfterwards([] {
        WTF::RunLoop::cycle();
    });
    armTimerForNextScheduledTask();
}

void scheduleRunLoopPump()
{
    if (s_pumpScheduled.exchange(true, std::memory_order_acq_rel))
        return;
    auto* heapFunction = new Function<void()>([] {
        s_pumpScheduled.store(false, std::memory_order_release);
        pumpRunLoop();
    });
    if (!emscripten_proxy_async(emscripten_proxy_get_system_queue(), s_engineThread, runFunction, heapFunction)) {
        delete heapFunction;
        s_pumpScheduled.store(false, std::memory_order_release);
    }
}

// All views share the engine thread, an endless loop in one page stops all of
// them. Like Chrome, which asks the user once input goes unanswered and stops
// no script on its own, a script is stopped only when it keeps the host waiting:
// once the host has waited the limit for an answer (bl_host_wait) while an
// entry into JS (a script, an event handler, a timer) runs, the JSC watchdog
// terminates that entry, like a terminated worker (TerminationException, cannot
// be caught). The page gets a console message, its timers and the other views
// keep running. A script nobody waits for runs to its end, such as an anti-bot
// challenge that takes a minute on a slow phone. The same watchdog stops the
// script of a page the user leaves (UserNavigation.h) and tells which script
// runs long (scriptRunsLong). It looks every 100 ms while an entry runs, at the
// trap points of the interpreter and of compiled code; the timer runs in the VM
// traps thread.
// BL_SCRIPT_TIMEOUT: seconds, 0 = off.
static double scriptTimeLimit()
{
    return engineConfig().scriptTimeoutSeconds;
}

// A navigation of the user waits at most this long for the watchdog, and from this long on a
// script runs long
static constexpr WTF::Seconds watchdogInterval = 100_ms;

// The host's wait the watchdog saw last and since when it sees it
static uint32_t s_seenHostWait;
static WTF::MonotonicTime s_seenHostWaitSince;

static void restartHostWait()
{
    s_seenHostWait = s_hostWait.load(std::memory_order_relaxed);
    s_seenHostWaitSince = WTF::MonotonicTime::now();
}

static bool stopScript(JSC::JSGlobalObject*, void*, void*);

// Looks again after the interval. Also from the callback, where JSC's watchdog only starts its
// timer again when the callback does (setTimeLimit)
static void armScriptWatchdog(JSC::VM& vm)
{
    vm.ensureWatchdog().setTimeLimit(watchdogInterval, stopScript);
}

// Whether the host has waited the limit
static bool hostWaitedTooLong()
{
    double limit = scriptTimeLimit();
    if (limit <= 0)
        return false;
    uint32_t wait = s_hostWait.load(std::memory_order_relaxed);
    if (wait != s_seenHostWait)
        restartHostWait();
    return wait && WTF::MonotonicTime::now() - s_seenHostWaitSince >= WTF::Seconds(limit);
}

// Whether the running entry into JS (the outermost) ran for the watchdog's interval, a long task:
// set when the watchdog looks, until the entry ends
static bool s_scriptRunsLong;

bool scriptRunsLong()
{
    return s_scriptRunsLong;
}

static bool stopScript(JSC::JSGlobalObject* entryGlobalObject, void*, void*)
{
    if (!std::exchange(s_scriptRunsLong, true)) {
        entryGlobalObject->vm().whenIdle([] {
            s_scriptRunsLong = false;
        });
    }
    // The running script, also when it runs nested below a dialog (the VM entry is the dialog's)
    auto* globalObject = WebCore::threadGlobalDataSingleton().currentState();
    if (!globalObject)
        globalObject = entryGlobalObject;
    String message;
    if (userNavigationStopsScript(*globalObject))
        message = "Script stopped: the user left the page"_s;
    else if (hostWaitedTooLong()) {
        // The next script that keeps the host waiting gets the whole limit again
        restartHostWait();
        message = makeString("Script terminated: it blocked the engine (all views) while input or a call waited for "_s, scriptTimeLimit(), " s"_s);
        log("%s", message.utf8().data());
    } else {
        armScriptWatchdog(entryGlobalObject->vm());
        return false;
    }
    if (auto* domGlobalObject = dynamicDowncast<WebCore::JSDOMGlobalObject>(globalObject)) {
        if (RefPtr context = domGlobalObject->scriptExecutionContext())
            context->addConsoleMessage(JSC::MessageSource::JS, JSC::MessageLevel::Error, message);
    }
    return true;
}

// A terminated entry ends alone, the VM goes on (patch 0165)
extern "C" void bl_jsc_set_vm_terminating_single_entries(JSC::VM*);

// Also without a limit and with navigationStopsScripts off: it tells which script runs long
static void installScriptWatchdog()
{
    auto& vm = WebCore::commonVM();
    JSC::JSLockHolder lock(vm);
    bl_jsc_set_vm_terminating_single_entries(&vm);
    armScriptWatchdog(vm);
    // Start the timer's thread right away, otherwise the engine thread waits
    // in the first script until a worker is ready for it
    JSC::VMTraps::queue();
}

// In the middle of an entry into JS, setTimeLimit restarts the timer from now; the host's wait
// counts from now too
static void restartScriptWatchdog()
{
    auto& vm = WebCore::commonVM();
    if (vm.watchdog()) {
        JSC::JSLockHolder lock(vm);
        restartHostWait();
        armScriptWatchdog(vm);
    }
}

// A work item of the nested event loop. The script watchdog restarts, so its
// limit applies to each item and not to the dialog's script below. A script
// it stopped leaves a termination request, and a microtask checkpoint its
// TerminationException, until the outermost VM entry ends; both are cleared
// here like there (VM::executeEntryScopeServicesOnExit, patch 0165), so the
// next script of another view runs and the dialog's script goes on.
template<typename Work>
static void runNestedWork(JSC::VM& vm, Work&& work)
{
    restartScriptWatchdog();
    work();
    JSC::JSLockHolder lock(vm);
    if (vm.hasTerminationRequest() && !vm.traps().hasTrapBit(JSC::VMTraps::NeedTermination)) {
        vm.clearHasTerminationRequest();
        auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
        if (vm.hasPendingTerminationException())
            scope.clearException();
    }
}

// A dialog's page waits until the user answered, the other views go on (#258),
// like WebKitLegacy's modal run loop: WebCore defers the page group of the
// dialog (PageGroupLoadDeferrer), the views of that group hold back input and
// commands (WebView::blockForDialog). The worker's JS event loop does not run
// here, so the loop does its work itself:
// - the mailbox (host calls, curl, compositor), then the local tasks it queued
// - due RunLoop timers (WebCore's timers)
// - otherwise it waits with Atomics.wait on the thread's pthread address,
//   where Emscripten notifies a thread that waits with Atomics.waitAsync
//   (thread_mailbox.c); at most 10 ms, for a notification that came right
//   before the wait or a browser without Atomics.waitAsync (postMessage then)
// Script of other views runs inside the VM entry of the waiting script. Its
// JSExecState starts empty, so microtasks run after each script like in a
// task, and it sees no frames of the waiting script, like at the top level:
// their stack traces and callers end at their own entry (another page's
// functions and addresses stay hidden). When idle the GC may run if the waiting
// script is the only JS entry on the stack (Heap::collectAtSafepoint, patch
// 0012), like at a safepoint of the interpreter: the C++ between that script
// and here (the dialog's binding and Chrome) holds no JS values.
// While onlyUrgent() holds, only the urgent work runs (the calls of the host
// and the compositor's answers), not the local tasks and timers.
static unsigned s_nestedEventLoops;

void runNestedEventLoop(const Function<bool()>& done, const Function<bool()>& onlyUrgent)
{
    RELEASE_ASSERT(isEngineThread());
    auto& vm = WebCore::commonVM();
    auto& threadData = WebCore::threadGlobalDataSingleton();
    auto* scriptState = threadData.currentState();
    threadData.setCurrentState(nullptr);
    // A JS entry records the caller's frame here; at the waiting script's frames walks stop
    auto* topCallFrame = std::exchange(vm.topCallFrame, nullptr);
    ++s_nestedEventLoops;
    auto outerStep = EngineStep::enterNestedEventLoop();
    // Called from a timer: WebCore's timers may fire again
    WebCore::TimerBase::fireTimersInNestedEventLoop();
    pthread_t self = pthread_self();
    while (!done()) {
        _emscripten_check_mailbox();
        bool urgentOnly = onlyUrgent && onlyUrgent();
        if (!priorityTasks().isEmpty() || (!urgentOnly && !localTasks().isEmpty())) {
            runNestedWork(vm, [urgentOnly] { urgentOnly ? runPriorityTasks() : runLocalTasks(); });
            continue;
        }
        std::optional<WTF::MonotonicTime> next;
        if (!urgentOnly)
            next = WTF::RunLoop::nextTimerFireTime();
        auto now = WTF::MonotonicTime::now();
        if (next && *next <= now) {
            runNestedWork(vm, [] { pumpRunLoop(); });
            continue;
        }
        {
            JSC::JSLockHolder lock(vm);
            clearStackBelow();
            vm.heap.collectAtSafepoint();
        }
        // Releasing caches is for when no task runs (the dialog's script or
        // navigation is below), the reserve and the pressure report work here too
        checkMemory(ReleaseCaches::No);
        double wait = 10;
        if (next)
            wait = std::min(wait, (*next - now).milliseconds());
        __builtin_wasm_memory_atomic_wait32(reinterpret_cast<int*>(self), static_cast<int>(self), static_cast<int64_t>(wait * 1e6));
        endThreadIfStopping();
    }
    --s_nestedEventLoops;
    EngineStep::leaveNestedEventLoop(outerStep);
    vm.topCallFrame = topCallFrame;
    threadData.setCurrentState(scriptState);
    restartScriptWatchdog();
    // What is left runs from the JS event loop again
    if (!localTasks().isEmpty() || !priorityTasks().isEmpty())
        scheduleLocalDrain();
    armTimerForNextScheduledTask();
}

bool inNestedEventLoop()
{
    return s_nestedEventLoops;
}

// WTF RunLoop (patch 0072), WebCore's loops (patch 0074) and timers (patch 0256): return between two
// of their items while urgent work waits, or for a hidden page's first paint
extern "C" void bl_wtf_set_run_loop_yield_check(bool (*)());

// The JIT's samples of interpreted code (engine/jit/WasmJIT.cpp): while a large function warms up
// it asks for a safepoint of the running script after a few ms and takes the sample there
extern "C" void bl_jsc_set_jit_sample_requester(void (*)(JSC::VM&, double seconds));
extern "C" void bl_jsc_jit_sample(JSC::VM&);

static void requestJITSample(JSC::VM& vm, double seconds)
{
    if (&vm == s_workVM.load(std::memory_order_relaxed))
        requestSafepointAfter(WTF::Seconds(seconds));
}

// At a safepoint of the running script (patch 0149), also one that requestSafepoint or the
// watchdog brought it to: the JIT's sample, then a hidden view's script (HiddenViews.h) or a long
// one of a cross-site frame (FramePause.h) pauses while urgent work waits. Not inside a nested
// event loop, whose work goes on where it was.
extern "C" void bl_jsc_set_safepoint_work(void (*)(JSC::VM&));

static void atSafepoint(JSC::VM& vm)
{
    bl_jsc_jit_sample(vm);
    if (!urgentWorkWaiting() || s_nestedEventLoops || &vm != WebCore::commonVMOrNull())
        return;
    if (!pauseHiddenScriptForUser() && userWorkWaiting())
        pauseFrameScriptForUser();
}

static bool tasksWait()
{
    return urgentWorkWaiting() || (isEngineThread() && WebView::hiddenPageMayShow());
}

void initializeEngineLoop()
{
    RELEASE_ASSERT(isEngineThread());
    installScriptWatchdog();
    bl_wtf_set_run_loop_yield_check(tasksWait);
    bl_jsc_set_safepoint_work(atSafepoint);
    bl_jsc_set_jit_sample_requester(requestJITSample);
    // Called while the RunLoop holds its lock, possibly from another thread:
    // only schedule here, never work directly.
    WTF::RunLoop::setWakeUpCallback([] {
        scheduleRunLoopPump();
    });
    scheduleRunLoopPump();
}

bool debugEnabled()
{
    return engineConfig().debug;
}

void debugLog(const char* format, ...)
{
    if (!debugEnabled())
        return;
    va_list args;
    va_start(args, format);
    char buffer[2048];
    vsnprintf(buffer, sizeof(buffer), format, args);
    va_end(args);
    std::fprintf(stderr, "[engine %.0f] %s\n", WTF::MonotonicTime::now().secondsSinceEpoch().milliseconds(), buffer);
}

void log(const char* format, ...)
{
    va_list args;
    va_start(args, format);
    char buffer[2048];
    vsnprintf(buffer, sizeof(buffer), format, args);
    va_end(args);
    std::fprintf(stderr, "[engine] %s\n", buffer);
}

} // namespace BrowserLite
