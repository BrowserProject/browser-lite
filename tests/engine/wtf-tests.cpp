// Native tests of WTF fixes in engine/patches, built with the engine (target
// BrowserLiteWTFTests in engine/engine.cmake) and run in node by wtf-test.mjs.
// Also the main of the other native tests (native-tests.h). A crash aborts the program.
// Like Source/WTF/config.h: the WebCore config.h needs the JavaScriptCore headers
#include "cmakeconfig.h"
#include <wtf/ExportMacros.h>
#include <wtf/FastMalloc.h>
#include <wtf/TZoneMalloc.h>

#include "../../engine/src/QueuedCalls.h"
#include "native-tests.h"

#include <atomic>
#include <cstdio>
#include <emscripten/proxying.h>
#include <wtf/BitSet.h>
#include <wtf/Lock.h>
#include <wtf/MainThread.h>
#include <wtf/MonotonicTime.h>
#include <wtf/RedBlackTree.h>
#include <wtf/RunLoop.h>
#include <wtf/SIMDHelpers.h>
#include <wtf/StdLibExtras.h>
#include <wtf/Threading.h>
#include <wtf/Vector.h>
#include <wtf/text/ASCIIFastPath.h>
#include <wtf/text/FastCharacterComparison.h>
#include <wtf/text/StringCommon.h>
#include <wtf/text/StringHasher.h>
#include <wtf/text/StringHasherInlines.h>
#include <wtf/text/StringImpl.h>
#include <wtf/text/StringView.h>

static int failures = 0;

void report(const char* name, bool ok, const char* reason)
{
    if (ok)
        std::printf("ok %s\n", name);
    else {
        std::printf("FAIL %s: %s\n", name, reason);
        failures++;
    }
    std::fflush(stdout);
}

namespace {

class TestNode final : public WTF::RedBlackTree<TestNode, int>::Node {
    WTF_MAKE_TZONE_ALLOCATED_INLINE(TestNode);
    WTF_OVERRIDE_DELETE_FOR_CHECKED_PTR(TestNode);
public:
    explicit TestNode(int key)
        : m_key(key)
    {
    }
    int key() const { return m_key; }

private:
    int m_key;
};

// #219: RedBlackTree::remove() clears the links of the removed node, so it
// holds no CheckedPtr to its former child (which may be deleted before it is
// inserted again).
void removedNodeKeepsNoLinks()
{
    WTF::RedBlackTree<TestNode, int> tree;
    auto* z = new TestNode(20);
    auto* a = new TestNode(30);
    tree.insert(z);
    tree.insert(a); // right child of z
    tree.remove(z);
    tree.remove(a);
    bool unlinked = !a->checkedPtrCount();
    report("red-black-tree-removed-node-keeps-no-links", unlinked, "the removed node still points to its former child");
    if (!unlinked) {
        // Deleting a first would zero it and crash at the next insert of z
        delete z;
        delete a;
        return;
    }
    delete a;
    tree.insert(z);
    bool reinserted = tree.first() == z && tree.size() == 1;
    tree.remove(z);
    delete z;
    report("red-black-tree-reinsert-after-child-deleted", reinserted, "z is not the only node after inserting it again");
}

// The crash of the field (RunLoop::TimerBase::start -> RedBlackTree::insert ->
// CheckedPtr to a dead object): a stopped timer is started again after the
// timer that was its child in the schedule tree has been destroyed.
void timerRestartsAfterChildDestroyed()
{
    auto& runLoop = WTF::RunLoop::currentSingleton();
    auto z = WTF::makeUnique<WTF::RunLoop::Timer>(runLoop, "Z"_s, [] { });
    auto a = WTF::makeUnique<WTF::RunLoop::Timer>(runLoop, "A"_s, [] { });
    z->startOneShot(20_ms);
    a->startOneShot(30_ms); // right child of z
    z->stop();
    a = nullptr;
    z->startOneShot(20_ms);
    bool active = z->isActive();
    z->stop();
    report("runloop-timer-restarts-after-child-destroyed", active, "z is not active after starting it again");
}

// The engine's MonotonicTime: Emscripten's CLOCK_MONOTONIC (performance.now()) instead of the
// wall clock in whole milliseconds, which made every interval below 1 ms read 0 or 1 ms (the
// regular expressions of patch 0073 measure their calls with it)
void monotonicTimeIsFine()
{
    auto start = WTF::MonotonicTime::now();
    auto previous = start;
    auto smallestStep = WTF::Seconds::infinity();
    bool monotonic = true;
    while (previous - start < 20_ms) {
        auto now = WTF::MonotonicTime::now();
        monotonic = monotonic && now >= previous;
        if (now > previous)
            smallestStep = std::min(smallestStep, now - previous);
        previous = now;
    }
    report("monotonic-time-below-a-millisecond", smallestStep < 100_us, "the smallest step of MonotonicTime::now() is 100 us or more");
    report("monotonic-time-never-goes-back", monotonic, "MonotonicTime::now() went back");
}

// The paths CPU(WASM_SIMD128) turns on give the results of plain loops: set bits, equal strings
// of every length and alignment, the same hash for 8 and 16 bit characters, vector lanes.
void bitAndTextPathsAgreeWithPlainLoops()
{
    unsigned state = 1;
    auto random = [&](unsigned limit) {
        state = state * 1103515245 + 12345;
        return (state >> 16) % limit;
    };

    bool bitsAgree = true;
    for (unsigned round = 0; round < 400; ++round) {
        WTF::BitSet<517> bits;
        for (unsigned i = random(40); i--;)
            bits.set(random(517));
        size_t start = random(517);
        Vector<size_t> expected;
        Vector<size_t> expectedFromStart;
        for (size_t i = 0; i < 517; ++i) {
            if (!bits.get(i))
                continue;
            expected.append(i);
            if (i >= start)
                expectedFromStart.append(i);
        }
        Vector<size_t> found;
        Vector<size_t> foundFromStart;
        bits.forEachSetBit([&](size_t i) { found.append(i); });
        bits.forEachSetBit(start, [&](size_t i) { foundFromStart.append(i); });
        bitsAgree = bitsAgree && found == expected && foundFromStart == expectedFromStart;
        bitsAgree = bitsAgree && bits.findBit(start, true) == (expectedFromStart.isEmpty() ? 517 : expectedFromStart[0]);
        size_t clear = start;
        while (clear < 517 && bits.get(clear))
            ++clear;
        bitsAgree = bitsAgree && bits.findBit(start, false) == clear;
    }
    report("set-bits", bitsAgree, "a set bit was missed or invented");

    bool equalAgrees = true;
    bool ignoringCaseAgrees = true;
    bool orderAgrees = true;
    bool hashAgrees = true;
    bool latin1Agrees = true;
    for (unsigned round = 0; round < 4000; ++round) {
        std::array<Latin1Character, 96> narrow;
        std::array<char16_t, 96> wide;
        std::array<Latin1Character, 96> otherNarrow;
        std::array<char16_t, 96> otherWide;
        size_t offset = random(9);
        size_t otherOffset = random(9);
        size_t length = random(80);
        for (size_t i = 0; i < length; ++i) {
            auto character = static_cast<Latin1Character>(random(8) ? 'A' + random(58) : random(256));
            narrow[offset + i] = character;
            wide[offset + i] = character;
            otherNarrow[otherOffset + i] = character;
            otherWide[otherOffset + i] = character;
        }
        auto a8 = std::span<const Latin1Character> { narrow }.subspan(offset, length);
        auto a16 = std::span<const char16_t> { wide }.subspan(offset, length);
        auto b8 = std::span<const Latin1Character> { otherNarrow }.subspan(otherOffset, length);
        auto b16 = std::span<const char16_t> { otherWide }.subspan(otherOffset, length);
        equalAgrees = equalAgrees && WTF::equal(a8.data(), b8) && WTF::equal(a16.data(), b16);
        hashAgrees = hashAgrees && StringHasher::computeHashAndMaskTop8Bits<Latin1Character>(a8) == StringHasher::computeHashAndMaskTop8Bits<char16_t>(b16);
        latin1Agrees = latin1Agrees && WTF::charactersAreAllLatin1(a16);
        if (!length)
            continue;
        size_t changed = random(length);
        otherNarrow[otherOffset + changed] ^= 0x20;
        otherWide[otherOffset + changed] ^= 0x20;
        bool isLetter = isASCIIAlpha(narrow[offset + changed]);
        equalAgrees = equalAgrees && !WTF::equal(a8.data(), b8) && !WTF::equal(a16.data(), b16);
        ignoringCaseAgrees = ignoringCaseAgrees && WTF::equalIgnoringASCIICase(a8, b8) == isLetter && WTF::equalIgnoringASCIICase(a16, b16) == isLetter;
        orderAgrees = orderAgrees && (WTF::codePointCompare(a16, b16) < 0) == (a16[changed] < b16[changed]) && (WTF::codePointCompare(a8, b8) < 0) == (a8[changed] < b8[changed]);
        orderAgrees = orderAgrees && (WTF::codePointCompare(StringView { a8 }, StringView { b16 }) < 0) == (a8[changed] < b16[changed]);
        wide[offset + changed] = 0x100 + random(0xff00);
        latin1Agrees = latin1Agrees && !WTF::charactersAreAllLatin1(a16);
    }
    report("strings-equal", equalAgrees, "equal() differs from a comparison by character");
    report("strings-equal-ignoring-case", ignoringCaseAgrees, "equalIgnoringASCIICase() differs from a comparison by character");
    report("strings-order", orderAgrees, "codePointCompare() differs from the first different character");
    report("string-hash-of-both-widths", hashAgrees, "an 8 bit string and its 16 bit twin have different hashes");
    report("characters-all-latin1", latin1Agrees, "charactersAreAllLatin1() is wrong");

    bool lanesAgree = true;
    for (unsigned lanes = 0; lanes < 1 << 16; lanes += 1 + random(40)) {
        std::array<uint8_t, 16> bytes;
        for (unsigned i = 0; i < 16; ++i)
            bytes[i] = lanes & (1 << i) ? 0xff : 0;
        auto vector = WTF::SIMD::load(bytes.data());
        auto first = WTF::SIMD::findFirstNonZeroIndex(vector);
        auto last = WTF::SIMD::findLastNonZeroIndex(vector);
        lanesAgree = lanesAgree && WTF::SIMD::isNonZero(vector) == !!lanes && !!first == !!lanes && !!last == !!lanes;
        if (lanes)
            lanesAgree = lanesAgree && *first == std::countr_zero(lanes) && *last == 31 - std::countl_zero(lanes);
    }
    report("vector-lanes", lanesAgree, "a wrong lane was found");

    const Latin1Character text[] = { 'c', 'o', 'n', 't', 'e', 'n', 't' };
    const char16_t wideText[] = { 'c', 'o', 'n', 't', 'e', 'n', 't' };
    report("short-literals", compareCharacters(text, 'c', 'o', 'n', 't', 'e', 'n', 't') && !compareCharacters(text, 'c', 'o', 'n', 't', 'e', 'n', 'd')
        && compareCharacters(wideText, 'c', 'o', 'n', 't', 'e') && !compareCharacters(wideText, 'c', 'o', 'n', 'd', 'e'), "compareCharacters() is wrong");
}

// engine/src/QueuedCalls.cpp: a call another thread queued for this one runs inside none of its waits.
// It may want a lock that this thread holds or waits for: with a call inside the wait the second part
// ends in the assertion of ParkingLot against a wait inside a wait, as two fingers on a page did.
void waitsRunNoQueuedCalls()
{
    static std::atomic<int> calls;
    static WTF::Lock lock;
    auto queueCallFor = [](pthread_t thread) {
        emscripten_proxy_async(emscripten_proxy_get_system_queue(), thread, [](void*) {
            WTF::Locker locker { lock };
            ++calls;
        }, nullptr);
    };

    {
        WTF::Locker locker { lock };
        queueCallFor(pthread_self());
        WTF::sleep(1_ms);
        WTF::Thread::yield();
    }
    report("no-queued-call-in-a-sleep", !calls, "a call ran in a sleep");

    static std::atomic<bool> held;
    auto holder = WTF::Thread::create("holder"_s, [caller = pthread_self(), queueCallFor] {
        WTF::Locker locker { lock };
        held = true;
        for (int i = 0; i < 20; ++i) {
            queueCallFor(caller);
            WTF::sleep(1_ms);
        }
    });
    while (!held)
        WTF::Thread::yield();
    {
        WTF::Locker locker { lock };
    }
    holder->waitForCompletion();
    report("no-queued-call-in-a-wait-for-a-lock", !calls, "a call ran in a wait for a lock");

    {
        BrowserLite::QueuedCallsWhileWaiting takeCalls;
        WTF::sleep(1_ms);
    }
    report("queued-calls-in-a-wait-that-takes-them", calls == 21, "not every call ran");
}

} // namespace

int main()
{
    WTF::initializeMainThread();
    removedNodeKeepsNoLinks();
    timerRestartsAfterChildDestroyed();
    monotonicTimeIsFine();
    bitAndTextPathsAgreeWithPlainLoops();
    waitsRunNoQueuedCalls();
    report("fills-stay-inside-their-path", fillsStayInsideTheirPath(), "a point beside the bounds of a path is drawn");
    report("wide-paths-are-drawn", widePathsAreDrawn(), "a path wider than 32767 vanishes");
    commitLogTests();
    std::printf("%s\n", failures ? "WTF tests failed" : "WTF tests ok");
    return failures ? 1 : 0;
}
