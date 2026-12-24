/*
 * A thread of Safari has about 350 KB of machine stack and nothing adds more: WebAssembly.promising
 * runs its function on the caller's stack there. So another thread lends its own. The borrower
 * waits, and the lender runs the call in an instance of the engine whose globals it sets to the
 * borrower's: thread pointer, thread locals and shadow stack. To the engine's code it is the
 * borrower, only its WebAssembly frames nest on the lender's stack.
 *
 * What JavaScript keeps per web worker stays the borrower's: every import of that instance is a
 * message to the borrower, which calls the import and answers (engine/js/lent-stacks.js). Functions
 * that a thread added to its table (the JIT's) are missing there, so page scripts run on the
 * borrower's stack (WTF::onFirstMachineStack).
 */
#include "config.h"
#include "LentStack.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <emscripten/em_js.h>
#include <emscripten/stack.h>
#include <emscripten/emscripten.h>
#include <limits>
#include <pthread.h>
#include <span>
#include <wtf/Scope.h>

extern "C" {
void __set_thread_state(void* thread, int isMainThread, int isRuntimeThread, int supportsWait);
void _emscripten_stack_restore(uintptr_t);
}

namespace BrowserLite {
// engine/src/ThreadStop.h, not in the jsc shell
[[gnu::weak]] void endThreadIfStopping();
}

namespace JSC {

namespace {

enum class LoanState : int32_t {
    None, // No thread
    Starting,
    Idle,
    Taken,
    Running,
    Calling, // The lender waits for an import
    Answered,
    Returned,
    Failed,
};

// The first members are also in engine/js/lent-stacks.js
struct Loan {
    std::atomic<LoanState> state;
    // An import: its index, how many arguments, which of them are 64 bit integers, the kind of its
    // result, and the lender's shadow stack pointer
    int32_t import;
    int32_t argumentCount;
    int32_t wideArguments;
    int32_t resultKind;
    uint32_t stackPointer;
    alignas(16) double values[32];
    char error[2048];

    void (*function)(void*);
    void* argument;
    void* thread;
    void* threadLocals;
    std::atomic<bool> borrowerWaits;
    uintptr_t stackBase;
    uintptr_t stackEnd;
};
static_assert(offsetof(Loan, values) == 32);

// About 280 KB each, 25 levels of nested tables or 60 of flex boxes, and 50 MB of memory for the
// web worker. The last ones are for functions that cannot leave out anything.
std::array<Loan, 8> s_loans;
constexpr size_t lastLoans = 3;

// The last ones go to one thread at a time, until it has returned them all: the engine thread and the
// compositor could each hold some and wait for those of the other. Other threads that need them wait
// for the owner, and the owner never waits for a thread that waits.
std::atomic<void*> s_lastOwner;
// How many of them the owner has
size_t s_lastTaken;

// A lender keeps an instance of the engine, so one nobody needs ends
constexpr double idleMilliseconds = 30'000;
// How long to wait for a stack. Functions that cannot leave out anything end the engine without one,
// and on a busy machine a new web worker may take many seconds
constexpr double startMilliseconds = 5'000;
constexpr double lastMilliseconds = 60'000;

int* address(Loan& loan)
{
    return reinterpret_cast<int*>(&loan.state);
}

void set(Loan& loan, LoanState state)
{
    loan.state.store(state);
    // All: threads that need a stack themselves wait here too (waitForReturn)
    __builtin_wasm_memory_atomic_notify(address(loan), std::numeric_limits<unsigned>::max());
}

// Returns whether the state is another one. Not with Emscripten's waits: they keep what a pthread
// waits for in it and run what others sent to it, while two threads here are the same pthread.
bool waitWhile(Loan& loan, LoanState state, double milliseconds = INFINITY)
{
    // Safari ends a web worker neither in a wait nor in a loop (engine/src/ThreadStop.cpp)
    constexpr int64_t sliceNanoseconds = 200'000'000;
    double end = emscripten_get_now() + milliseconds;
    while (loan.state.load() == state) {
        if (!(emscripten_get_now() < end))
            return false;
        __builtin_wasm_memory_atomic_wait32(address(loan), static_cast<int>(state), sliceNanoseconds);
        if (BrowserLite::endThreadIfStopping)
            BrowserLite::endThreadIfStopping();
    }
    return true;
}

} // namespace

EM_JS(int, canLendMachineStacks, (), { return typeof blLentStacks != 'undefined' && blLentStacks.supported ? 1 : 0; });

// Runs the loan's call in the lender's own instance: 0 when it failed, with the error in the loan
EM_JS(int, runLoan, (void* loan, void* enter), {
    loan >>>= 0;
    enter >>>= 0;
    return blLentStacks.run(loan, enter);
});
EM_JS(void, prepareLender, (void* loan, void* waitForAnswer, void* stackPointer), {
    loan >>>= 0;
    waitForAnswer >>>= 0;
    stackPointer >>>= 0;
    blLentStacks.prepare(loan, waitForAnswer, stackPointer);
});
EM_JS(void, endLender, (), { blLentStacks.end(); });
EM_JS(void, answerLoan, (void* loan), {
    loan >>>= 0;
    blLentStacks.answer(loan);
});
EM_JS(void, throwLoanError, (const char* error), {
    error >>>= 0;
    throw UTF8ToString(error);
});

[[gnu::noinline]] static void runAsBorrower(Loan* loan)
{
    __set_thread_state(loan->thread, 0, 0, 1);
    emscripten_stack_set_limits(reinterpret_cast<void*>(loan->stackBase), reinterpret_cast<void*>(loan->stackEnd));
    loan->function(loan->argument);
}

// Makes the thread locals of another thread those of this instance: __tls_base and, for thread
// locals of other files, a global each, which the linker sets in __wasm_init_tls only.
// tools/stack-guards.mjs replaces this body by that function without its copy of the initial values.
extern "C" [[gnu::used, gnu::noinline]] void useThreadLocalsOf(void* threadLocals)
{
    asm volatile(R"(
        .globaltype __tls_base, i32
        local.get %0
        global.set __tls_base)" :: "r"(threadLocals) : "memory");
}

// Called through this pointer: Binaryen would copy the body before it is replaced
static void (*volatile s_useThreadLocalsOf)(void*) = useThreadLocalsOf;

// The first function in the lender's instance, whose shadow stack pointer is not set yet: it has no
// frame there
[[gnu::noinline]] static void enterLoan(Loan* loan)
{
    asm volatile(R"(
        .globaltype __stack_pointer, i32
        local.get %0
        global.set __stack_pointer)" :: "r"(loan->stackPointer) : "memory");
    s_useThreadLocalsOf(loan->threadLocals);
    runAsBorrower(loan);
}

// In the lender's instance: where its shadow stack stands
static uintptr_t lentStackPointer()
{
    return emscripten_stack_get_current();
}

// On the lending thread, as itself
static void waitForAnswer(Loan* loan)
{
    set(*loan, LoanState::Calling);
    waitWhile(*loan, LoanState::Calling);
    loan->state.store(LoanState::Running);
}

static void* lend(void* argument)
{
    auto& loan = *static_cast<Loan*>(argument);
    prepareLender(&loan, reinterpret_cast<void*>(waitForAnswer), reinterpret_cast<void*>(lentStackPointer));
    set(loan, LoanState::Idle);
    while (true) {
        auto state = loan.state.load();
        if (state == LoanState::Running) {
            bool returned = runLoan(&loan, reinterpret_cast<void*>(enterLoan));
            set(loan, returned ? LoanState::Returned : LoanState::Failed);
            continue;
        }
        if (!waitWhile(loan, state, idleMilliseconds) && state == LoanState::Idle && loan.state.compare_exchange_strong(state, LoanState::None))
            break;
    }
    endLender();
    return nullptr;
}

static void* currentThread()
{
    return reinterpret_cast<void*>(pthread_self());
}

// Makes this thread the owner of the last loans, unless another one is
static bool ownLastLoans()
{
    void* owner = nullptr;
    return s_lastOwner.compare_exchange_strong(owner, currentThread()) || owner == currentThread();
}

static void disownUnusedLastLoans()
{
    if (s_lastOwner.load() == currentThread() && !s_lastTaken)
        s_lastOwner.store(nullptr);
}

static bool isLast(Loan& loan)
{
    return &loan >= s_loans.data() + s_loans.size() - lastLoans;
}

static void setWaits(bool waits)
{
    for (auto& loan : s_loans) {
        if (loan.thread == currentThread())
            loan.borrowerWaits.store(waits);
    }
}

// Waits a moment for loans of other threads. False when none of them returns any
static bool waitForReturn()
{
    void* self = currentThread();
    if (s_lastOwner.load() != self) {
        auto& last = s_loans.back();
        waitWhile(last, last.state.load(), 5);
        return true;
    }
    for (auto& loan : s_loans) {
        auto state = loan.state.load();
        if (state == LoanState::Idle || state == LoanState::None)
            return true;
        // One that was just taken has the thread of the last time
        if (state == LoanState::Taken || state == LoanState::Starting || (state != LoanState::Failed && loan.thread != self && !loan.borrowerWaits.load())) {
            waitWhile(loan, state, 5);
            return true;
        }
    }
    return false;
}

static bool startLender(Loan& loan)
{
    pthread_attr_t attributes;
    pthread_attr_init(&attributes);
    pthread_attr_setdetachstate(&attributes, PTHREAD_CREATE_DETACHED);
    pthread_attr_setstacksize(&attributes, 128 * 1024);
    pthread_t thread;
    int error = pthread_create(&thread, &attributes, lend, &loan);
    pthread_attr_destroy(&attributes);
    if (error) {
        loan.state.store(LoanState::None);
        return false;
    }
    return true;
}

static Loan* takeLoan(bool takesTheLastOnes)
{
    auto take = [](Loan& loan, LoanState from, LoanState to) {
        return loan.state.compare_exchange_strong(from, to);
    };
    bool waits = false;
    auto stopWaiting = makeScopeExit([&] {
        if (waits)
            setWaits(false);
    });
    double end = emscripten_get_now() + (takesTheLastOnes ? lastMilliseconds : startMilliseconds);
    while (true) {
        size_t count = s_loans.size() - (takesTheLastOnes && ownLastLoans() ? 0 : lastLoans);
        auto loans = std::span { s_loans }.first(count);
        auto disown = makeScopeExit(disownUnusedLastLoans);
        for (auto& loan : loans) {
            if (take(loan, LoanState::Idle, LoanState::Taken)) {
                if (isLast(loan))
                    ++s_lastTaken;
                return &loan;
            }
        }
        // Not another one while the browser still owes one, also to another thread
        auto starting = std::ranges::find_if(s_loans, [](auto& loan) { return loan.state.load() == LoanState::Starting; });
        if (starting == s_loans.end()) {
            auto free = std::ranges::find_if(loans, [&](auto& loan) { return take(loan, LoanState::None, LoanState::Starting); });
            if (free == loans.end()) {
                // This thread or others have them all. The functions that ask for the last ones run to
                // their end in any case, so they wait for others first
                if (!takesTheLastOnes || !(emscripten_get_now() < end))
                    return nullptr;
                if (!waits) {
                    waits = true;
                    setWaits(true);
                }
                if (!waitForReturn())
                    return nullptr;
                continue;
            }
            if (!startLender(*free))
                return nullptr;
            starting = s_loans.begin() + (&*free - s_loans.data());
        }
        if (!waitWhile(*starting, LoanState::Starting, end - emscripten_get_now()))
            return nullptr;
    }
}

// The import may call the engine: below the frames of the lender on the shadow stack they share
[[gnu::noinline]] static void answer(Loan& loan)
{
    uintptr_t stackPointer = emscripten_stack_get_current();
    _emscripten_stack_restore(loan.stackPointer);
    answerLoan(&loan);
    _emscripten_stack_restore(stackPointer);
}

bool callOnLentMachineStack(void (*function)(void*), void* argument, bool takesTheLastOnes)
{
    static thread_local const bool canLend = canLendMachineStacks();
    if (!canLend)
        return false;
    auto* loan = takeLoan(takesTheLastOnes);
    if (!loan)
        return false;

    loan->function = function;
    loan->argument = argument;
    loan->thread = currentThread();
    loan->borrowerWaits.store(false);
    loan->threadLocals = __builtin_wasm_tls_base();
    // Below what this function and the waits below use
    loan->stackPointer = (emscripten_stack_get_current() - 1024) & ~15;
    loan->stackBase = emscripten_stack_get_base();
    loan->stackEnd = emscripten_stack_get_end();
    set(*loan, LoanState::Running);
    while (true) {
        auto state = loan->state.load();
        if (state == LoanState::Calling) {
            answer(*loan);
            set(*loan, LoanState::Answered);
        } else if (state == LoanState::Returned) {
            if (isLast(*loan)) {
                --s_lastTaken;
                disownUnusedLastLoans();
            }
            // Its wait for the next call has a limit
            set(*loan, LoanState::Idle);
            return true;
        } else if (state == LoanState::Failed) {
            throwLoanError(loan->error);
            return true;
        } else
            waitWhile(*loan, state);
    }
}

} // namespace JSC
