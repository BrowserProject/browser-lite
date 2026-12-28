// WebAssembly of the pages, see WasmBridge.h
//
// Values go as "slots" of 16 bytes to the host side (format in
// engine/js/wasm-host.js). On the JSC side they are pairs [tag, value].
//
// Everything belongs to a realm (a global object in JSC). Values from JSC the
// host side holds hang on the global object and are no GC roots. When it dies
// (navigation, end of a worker), the bridge frees the realm's memory and the
// host side its objects. Cycles over both sides (an import calls exports of
// its own instance, like in Emscripten's glue) thus live at most as long as the
// page or the worker.
#include "config.h"
#include "WasmBridge.h"

#include <JavaScriptCore/ArrayBuffer.h>
#include <JavaScriptCore/CallData.h>
#include <JavaScriptCore/Completion.h>
#include <JavaScriptCore/ExceptionHelpers.h>
#include <JavaScriptCore/GetterSetter.h>
#include <JavaScriptCore/JSArray.h>
#include <JavaScriptCore/JSArrayBuffer.h>
#include <JavaScriptCore/JSArrayBufferView.h>
#include <JavaScriptCore/JSBigInt.h>
#include <JavaScriptCore/JSCInlines.h>
#include <JavaScriptCore/JSLock.h>
#include <JavaScriptCore/JSMapInlines.h>
#include <JavaScriptCore/JSNativeStdFunction.h>
#include <JavaScriptCore/ObjectConstructor.h>
#include <JavaScriptCore/PrivateName.h>
#include <JavaScriptCore/SourceCode.h>
#include <JavaScriptCore/TopExceptionScope.h>
#include <JavaScriptCore/TypedArrayController.h>
#include <JavaScriptCore/WeakHandleOwner.h>
#include <JavaScriptCore/WeakInlines.h>
#include <WebCore/WorkerOrWorkletGlobalScope.h>
#include <WebCore/WorkerOrWorkletScriptController.h>
#include <array>
#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <emscripten/emscripten.h>
#include <memory>
#include <mutex>
#include <wtf/HashMap.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/SharedTask.h>
#include <wtf/ThreadSafeRefCounted.h>
#include <wtf/text/StringView.h>
#include <wtf/text/WTFString.h>

using namespace JSC;

// A command for the host side (blWasmHost.dispatch): an import of its own instead of EM_ASM, whose
// arguments every call read back from memory
EM_JS(int, bl_wasm_dispatch, (uint32_t realm, int op, void* args, int count, void* out, int capacity), {
    args >>>= 0; out >>>= 0;
    return blWasmHost.dispatch(realm, op, args, count, out, capacity);
});

namespace BrowserLite {

namespace {

constexpr size_t pageSize = 65536;
// At most 2 GB per memory: the engine itself lives in the same 4 GB memory
constexpr uint32_t maxMemoryPages = 32768;
// Nested calls JS -> WebAssembly -> JS. Every level needs browser stack in
// engine frames (about 8 KB) JSC does not see. Without a limit it overflowed
// in Chrome after about 125 levels, in the middle of the engine (JSC then stays
// half torn down, the engine hangs).
constexpr unsigned maxCallDepth = 64;
// Slots of the shared buffers of a thread. A module with more imports or exports (Pyodide exports
// thousands of functions) gets buffers of its own for the call, up to the limit of Chrome.
constexpr int slotCapacity = 1024;
constexpr int maxSlots = 1000 * 1000 + 2;

struct Slot {
    uint32_t tag;
    uint32_t a;
    union {
        double number;
        struct {
            uint32_t lo;
            uint32_t hi;
        } word;
    };
};
static_assert(sizeof(Slot) == 16);

enum Tag : uint32_t {
    Undefined = 0,
    Null = 1,
    Number = 2,
    BigInt = 3,
    Boolean = 4,
    Guest = 5,
    HostObject = 6,
    GuestOnce = 7,
    HostFunction = 8,
    Bytes = 9,
    Text = 10,
    CachedText = 11,
};

// Unique across all threads: an engine worker gets a new one after a thread
// ended, the host side in it stays the same
std::atomic<uint32_t> nextId { 1 };

// Region in the engine memory. Held by the memory and by the page's
// ArrayBuffer on it, which can outlive the memory (like in the standard).
struct Region : ThreadSafeRefCounted<Region> {
    explicit Region(uint8_t* base)
        : base(base)
    {
    }
    ~Region() { free(base); }
    uint8_t* const base;
    // Resets when the ArrayBuffer is detached or torn down
    ArrayBuffer* buffer { nullptr };
};

struct MemoryRecord {
    uint32_t realm { 0 };
    VM* vm { nullptr };
    RefPtr<Region> region;
    uint32_t pages { 0 };
    uint32_t maxPages { 0 };
    uint32_t capacityPages { 0 };
    // The page's Memory object and every instance on the host side
    int references { 1 };
};

class RealmOwner final : public WeakHandleOwner {
    void finalize(Handle<Unknown>, void* context) final;
};

// Both ends remember the same four strings per realm. A miss names the slot
// to replace in the high word. A hit needs only that slot in either direction.
struct StringCache {
    std::array<String, 4> entries;
    unsigned next { 0 };

    bool encode(Slot& slot, const String& text)
    {
        if (text.length() <= 64 || text.length() > 1024 * 1024 || text.impl()->isSubString())
            return false;
        for (unsigned i = 0; i < entries.size(); ++i) {
            if (entries[i].impl() == text.impl()) {
                slot.tag = CachedText;
                slot.a = i;
                return true;
            }
        }
        entries[next] = text;
        slot.word.hi = next + 1;
        next = (next + 1) % entries.size();
        return false;
    }
};

struct Realm {
    StringCache strings;
    // Values from JSC by id, as an invisible property on the global object
    Weak<JSMap> guests;
    uint32_t nextGuest { 1 };
    // Releases from the host side arrive outside of JSC (from its
    // FinalizationRegistry), done on the next call of the bridge
    Vector<uint32_t> released;
};

RealmOwner& realmOwner()
{
    static NeverDestroyed<RealmOwner> owner;
    return owner;
}

// Per thread (every worker has its own), lives until the end of the thread.
// Never free it earlier: releaseRealm runs in the GC, also in the middle of an
// allocation, while a reference to it is still further up the stack.
struct BridgeState {
    HashMap<uint32_t, std::unique_ptr<Realm>> realms;
    HashMap<int, std::unique_ptr<MemoryRecord>> memories;
    // An import returns to the host before it can read the result strings.
    Vector<Vector<char16_t>> callbackTexts;
    Slot args[slotCapacity];
    Slot out[slotCapacity];
};

thread_local std::unique_ptr<BridgeState> bridgeState;
thread_local unsigned callDepth;

BridgeState& state()
{
    if (!bridgeState)
        bridgeState = std::make_unique<BridgeState>();
    return *bridgeState;
}

Realm* findRealm(uint32_t id)
{
    if (!bridgeState)
        return nullptr;
    auto& realms = bridgeState->realms;
    if (!realms.isValidKey(id))
        return nullptr;
    auto it = realms.find(id);
    return it == realms.end() ? nullptr : it->value.get();
}

uint32_t registerGuest(JSGlobalObject* globalObject, Realm& realm, JSValue value)
{
    uint32_t id = realm.nextGuest++;
    realm.guests->set(globalObject, jsNumber(id), value);
    return id;
}

JSValue guestValue(JSGlobalObject* globalObject, uint32_t realmId, uint32_t id, bool release)
{
    auto* realm = findRealm(realmId);
    auto* guests = realm ? realm->guests.get() : nullptr;
    if (!guests)
        return jsUndefined();
    JSValue key = jsNumber(id);
    JSValue value = guests->get(globalObject, key);
    if (release)
        guests->remove(globalObject, key);
    return value;
}

void dropReleased(JSGlobalObject* globalObject, Realm& realm)
{
    auto* guests = realm.guests.get();
    if (!guests)
        return;
    for (uint32_t id : realm.released)
        guests->remove(globalObject, jsNumber(id));
    realm.released.clear();
}

// UTF-16 preserves embedded zeros and unpaired surrogates in externref strings.
int writePairs(JSGlobalObject* globalObject, uint32_t realmId, JSValue pairsValue, Slot* slots, int capacity, Vector<Vector<char16_t>>& texts)
{
    VM& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto* pairs = dynamicDowncast<JSArray>(pairsValue);
    auto* realm = findRealm(realmId);
    if (!pairs || !realm) {
        throwTypeError(globalObject, scope, "browser-lite: Paare erwartet"_s);
        return -1;
    }
    unsigned length = pairs->length();
    int count = length / 2;
    if (count > capacity) {
        throwRangeError(globalObject, scope, "browser-lite: too many values"_s);
        return -1;
    }
    for (int i = 0; i < count; i++) {
        uint32_t tag = pairs->getIndex(globalObject, 2 * i).toUInt32(globalObject);
        RETURN_IF_EXCEPTION(scope, -1);
        JSValue value = pairs->getIndex(globalObject, 2 * i + 1);
        RETURN_IF_EXCEPTION(scope, -1);
        Slot& slot = slots[i];
        slot = { };
        slot.tag = tag;
        switch (tag) {
        case Undefined:
        case Null:
            break;
        case Number:
            slot.number = value.toNumber(globalObject);
            break;
        case BigInt: {
            uint64_t bits = static_cast<uint64_t>(value.toBigInt64(globalObject));
            slot.word.lo = static_cast<uint32_t>(bits);
            slot.word.hi = static_cast<uint32_t>(bits >> 32);
            break;
        }
        case Boolean:
            slot.word.lo = value.toBoolean(globalObject) ? 1 : 0;
            break;
        case Guest:
            slot.a = realmId;
            slot.word.lo = registerGuest(globalObject, *realm, value);
            break;
        case HostObject:
        case HostFunction:
            slot.word.lo = value.toUInt32(globalObject);
            break;
        case Bytes: {
            auto* view = dynamicDowncast<JSArrayBufferView>(value);
            if (!view) {
                throwTypeError(globalObject, scope, "browser-lite: Bytes erwartet"_s);
                return -1;
            }
            slot.word.lo = static_cast<uint32_t>(reinterpret_cast<uintptr_t>(view->vector()));
            slot.a = static_cast<uint32_t>(view->byteLength());
            break;
        }
        case Text: {
            auto text = value.toWTFString(globalObject);
            RETURN_IF_EXCEPTION(scope, -1);
            if (realm->strings.encode(slot, text))
                break;
            texts.constructAndAppend(text.length());
            auto& copy = texts.last();
            StringView(text).getCharacters(copy.mutableSpan());
            slot.word.lo = static_cast<uint32_t>(reinterpret_cast<uintptr_t>(copy.mutableSpan().data()));
            slot.a = text.length();
            break;
        }
        default:
            throwTypeError(globalObject, scope, "browser-lite: unknown value"_s);
            return -1;
        }
        RETURN_IF_EXCEPTION(scope, -1);
    }
    return count;
}

// Slots into pairs for JSC. Texts from the host side are freed.
JSArray* readPairs(JSGlobalObject* globalObject, uint32_t realmId, const Slot* slots, int count)
{
    VM& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto* realm = findRealm(realmId);
    if (!realm)
        return nullptr;
    JSArray* pairs = constructEmptyArray(globalObject, nullptr, 2 * count);
    RETURN_IF_EXCEPTION(scope, nullptr);
    for (int i = 0; i < count; i++) {
        const Slot& slot = slots[i];
        uint32_t tag = slot.tag;
        JSValue value = jsUndefined();
        switch (tag) {
        case Undefined:
            break;
        case Null:
            value = jsNull();
            break;
        case Number:
            value = jsNumber(slot.number);
            break;
        case BigInt: {
            int64_t bits = static_cast<int64_t>((static_cast<uint64_t>(slot.word.hi) << 32) | slot.word.lo);
            value = JSBigInt::makeHeapBigIntOrBigInt32(globalObject, bits);
            RETURN_IF_EXCEPTION(scope, nullptr);
            break;
        }
        case Boolean:
            value = jsBoolean(slot.word.lo);
            break;
        case Guest:
        case GuestOnce:
            value = guestValue(globalObject, slot.a, slot.word.lo, tag == GuestOnce);
            tag = Guest;
            break;
        case HostObject:
        case HostFunction:
            value = jsNumber(slot.word.lo);
            break;
        case Text: {
            auto* text = reinterpret_cast<char16_t*>(static_cast<uintptr_t>(slot.word.lo));
            String string(std::span<const char16_t> { text, slot.a });
            free(text);
            if (slot.word.hi) {
                realm->strings.entries[slot.word.hi - 1] = string;
                realm->strings.next = slot.word.hi % realm->strings.entries.size();
            }
            value = jsString(vm, WTF::move(string));
            break;
        }
        case CachedText:
            tag = Text;
            value = jsString(vm, realm->strings.entries[slot.a]);
            break;
        default:
            break;
        }
        pairs->putDirectIndex(globalObject, 2 * i, jsNumber(tag));
        RETURN_IF_EXCEPTION(scope, nullptr);
        pairs->putDirectIndex(globalObject, 2 * i + 1, value);
        RETURN_IF_EXCEPTION(scope, nullptr);
    }
    return pairs;
}

// ------------------------------------------------------------ Memory

MemoryRecord* memoryRecord(int id)
{
    if (!bridgeState)
        return nullptr;
    auto& memories = bridgeState->memories;
    if (!memories.isValidKey(id))
        return nullptr;
    auto it = memories.find(id);
    return it == memories.end() ? nullptr : it->value.get();
}

// Memory for calls from JSC: only of the own realm. The ids are easy to guess
// and wasm-guest.js runs with the page's built-ins.
MemoryRecord* ownedMemory(int id, uint32_t realm)
{
    auto* memory = memoryRecord(id);
    return memory && memory->realm == realm ? memory : nullptr;
}

// New region: the first "copied" pages from "from", the rest zero. JSC learns
// the size (like V8 in the browser), otherwise it hardly collects: the Memory
// objects are small, only a full GC finds old ones.
RefPtr<Region> allocateRegion(VM& vm, uint32_t pages, const uint8_t* from = nullptr, uint32_t copied = 0)
{
    if (pages > maxMemoryPages)
        return nullptr;
    size_t bytes = static_cast<size_t>(std::max<uint32_t>(pages, 1)) * pageSize;
    // Not aligned to a page: the block of a memory that is gone then fits the next one of its size
    auto* base = static_cast<uint8_t*>(malloc(bytes));
    if (!base)
        return nullptr;
    size_t copiedBytes = static_cast<size_t>(copied) * pageSize;
    if (copiedBytes)
        memcpy(base, from, copiedBytes);
    memset(base + copiedBytes, 0, bytes - copiedBytes);
    vm.heap.deprecatedReportExtraMemory(bytes);
    return adoptRef(*new Region(base));
}

// Reserve when moving, so not every grow copies: a quarter, at most 96 MB
// (like Emscripten grows itself). While moving, old and new region are in
// memory at the same time, so the reserve stays small.
uint32_t capacityFor(uint64_t pages, uint32_t maxPages)
{
    constexpr uint64_t maxReserve = (96 << 20) / pageSize;
    return static_cast<uint32_t>(std::min<uint64_t>(maxPages, pages + std::min(pages / 4, maxReserve)));
}

void updateHost(int id, uint8_t* base, int pages)
{
    EM_ASM({ blWasmHost.memoryUpdate($0, $1, $2); }, id, reinterpret_cast<uintptr_t>(base), pages);
}

// The old ArrayBuffer is no longer valid after grow (like in the standard)
void detachBuffer(MemoryRecord& memory)
{
    if (auto* buffer = memory.region->buffer)
        buffer->detach(*memory.vm);
}

int growMemory(int id, uint32_t delta)
{
    auto* memory = memoryRecord(id);
    if (!memory)
        return -1;
    uint64_t pages = static_cast<uint64_t>(memory->pages) + delta;
    if (pages > memory->maxPages)
        return -1;
    uint32_t old = memory->pages;
    RefPtr<Region> region = memory->region;
    if (pages > memory->capacityPages) {
        uint32_t capacity = capacityFor(pages, memory->maxPages);
        region = allocateRegion(*memory->vm, capacity, memory->region->base, old);
        if (!region && capacity > pages) {
            capacity = static_cast<uint32_t>(pages);
            region = allocateRegion(*memory->vm, capacity, memory->region->base, old);
        }
        if (!region)
            return -1;
        memory->capacityPages = capacity;
    }
    detachBuffer(*memory);
    memory->region = WTF::move(region);
    memory->pages = static_cast<uint32_t>(pages);
    updateHost(id, memory->region->base, memory->pages);
    return old;
}

// From now on every access traps (size 0). The last holder frees the region
// (maybe an ArrayBuffer of the page).
void dropMemory(int id)
{
    updateHost(id, nullptr, -1);
    state().memories.remove(id);
}

void releaseMemory(int id)
{
    auto* memory = memoryRecord(id);
    if (memory && --memory->references <= 0)
        dropMemory(id);
}

// Runs when the GC tears down the global object (also at the end of a worker's
// VM). Must not use JSC.
void releaseRealm(uint32_t id)
{
    auto& s = state();
    Vector<int> owned;
    for (auto& entry : s.memories) {
        if (entry.value->realm == id)
            owned.append(entry.key);
    }
    for (int memoryId : owned)
        dropMemory(memoryId);
    s.realms.remove(id);
    EM_ASM({ blWasmHost.releaseRealm($0); }, id);
}

void RealmOwner::finalize(Handle<Unknown>, void* context)
{
    releaseRealm(static_cast<uint32_t>(reinterpret_cast<uintptr_t>(context)));
}

// ------------------------------------------------------------ Functions for the API

// The operation of wasm-host.js that compiles a module
constexpr int compileOp = 1;

// Its result with an error, as wasm-guest.js decodes it: status 2, the class and the message
JSArray* compileError(JSGlobalObject* globalObject, const String& message)
{
    VM& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto* pairs = constructEmptyArray(globalObject, nullptr);
    RETURN_IF_EXCEPTION(scope, nullptr);
    JSValue values[] = { jsNumber(static_cast<int>(Number)), jsNumber(2), jsNumber(static_cast<int>(Text)), jsNontrivialString(vm, "CompileError"_s), jsNumber(static_cast<int>(Text)), jsString(vm, message) };
    for (unsigned i = 0; i < std::size(values); ++i) {
        pairs->putDirectIndex(globalObject, i, values[i]);
        RETURN_IF_EXCEPTION(scope, nullptr);
    }
    return pairs;
}

EncodedJSValue bridgeHost(JSGlobalObject* globalObject, CallFrame* callFrame, uint32_t realmId)
{
    VM& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto& s = state();
    if (auto* realm = findRealm(realmId))
        dropReleased(globalObject, *realm);
    int op = callFrame->argument(0).toInt32(globalObject);
    RETURN_IF_EXCEPTION(scope, { });
    // The Content Security Policy of the page wants 'wasm-unsafe-eval' or 'unsafe-eval' to compile
    if (op == compileOp && !globalObject->webAssemblyEnabled())
        RELEASE_AND_RETURN(scope, JSValue::encode(compileError(globalObject, globalObject->webAssemblyDisabledErrorMessage())));
    // Buffers of its own, not bigger shared ones: a call further up the stack may still use those
    auto* pairs = dynamicDowncast<JSArray>(callFrame->argument(1));
    int argCount = pairs ? static_cast<int>(std::min<unsigned>(pairs->length() / 2, maxSlots)) : 0;
    int resultCount = std::clamp(callFrame->argument(2).toInt32(globalObject), 0, maxSlots);
    RETURN_IF_EXCEPTION(scope, { });
    Vector<Slot> ownArgs(argCount > slotCapacity ? argCount : 0);
    Vector<Slot> ownOut(resultCount > slotCapacity ? resultCount : 0);
    Slot* args = ownArgs.isEmpty() ? s.args : ownArgs.mutableSpan().data();
    Slot* out = ownOut.isEmpty() ? s.out : ownOut.mutableSpan().data();
    Vector<Vector<char16_t>> texts;
    int count = writePairs(globalObject, realmId, callFrame->argument(1), args, std::max(argCount, slotCapacity), texts);
    if (count < 0 || scope.exception()) {
        // The host never saw the cache replacements of this aborted write.
        clearWebAssemblyStrings();
        return { };
    }
    int results = bl_wasm_dispatch(realmId, op, args, count, out, std::max(resultCount, slotCapacity));
    s.callbackTexts.clear();
    // indexedFunction requests a scalar result with capacity zero. Errors
    // still take the usual path with their status and exception values.
    if (op == 3 && !resultCount && results && out[0].tag == Number && !out[0].number) {
        if (results == 1)
            return JSValue::encode(jsUndefined());
        if (results == 2 && out[1].tag == Number)
            return JSValue::encode(jsNumber(out[1].number));
    }
    auto* read = readPairs(globalObject, realmId, out, results);
    // An aborted read missed cache replacements of the host.
    if (scope.exception()) [[unlikely]]
        clearWebAssemblyStrings();
    return JSValue::encode(read);
}

EncodedJSValue bridgeMemoryCreate(JSGlobalObject* globalObject, CallFrame* callFrame, uint32_t realmId)
{
    VM& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    uint32_t initial = callFrame->argument(0).toUInt32(globalObject);
    RETURN_IF_EXCEPTION(scope, { });
    int32_t maximum = callFrame->argument(1).toInt32(globalObject);
    RETURN_IF_EXCEPTION(scope, { });
    auto memory = std::make_unique<MemoryRecord>();
    memory->realm = realmId;
    memory->vm = &vm;
    memory->pages = initial;
    memory->maxPages = maximum < 0 ? maxMemoryPages : std::min(static_cast<uint32_t>(maximum), maxMemoryPages);
    memory->capacityPages = std::max<uint32_t>(initial, 1);
    memory->region = allocateRegion(vm, memory->capacityPages);
    if (!memory->region)
        return throwVMRangeError(globalObject, scope, "WebAssembly.Memory(): could not allocate memory"_s);
    int id = static_cast<int>(nextId++);
    uint8_t* base = memory->region->base;
    state().memories.add(id, WTF::move(memory));
    EM_ASM({ blWasmHost.memoryCreate($0, $1, $2, $3); }, id, realmId, reinterpret_cast<uintptr_t>(base), initial);
    return JSValue::encode(jsNumber(id));
}

EncodedJSValue bridgeMemoryBuffer(JSGlobalObject* globalObject, CallFrame* callFrame, uint32_t realmId)
{
    VM& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    int id = callFrame->argument(0).toInt32(globalObject);
    RETURN_IF_EXCEPTION(scope, { });
    auto* memory = ownedMemory(id, realmId);
    if (!memory)
        return throwVMTypeError(globalObject, scope, "WebAssembly.Memory: freigegeben"_s);
    auto& region = *memory->region;
    if (region.buffer) {
        // WebCore caches one wrapper per ArrayBuffer, not per realm
        auto* wrapper = vm.m_typedArrayController->toJS(globalObject, globalObject, *region.buffer);
        if (wrapper->realm() != globalObject)
            return throwVMTypeError(globalObject, scope, "WebAssembly.Memory: buffer of another realm"_s);
        return JSValue::encode(wrapper);
    }
    // Directly on the memory. Not detachable like in the standard: transfer()
    // throws, postMessage copies (otherwise a transferred buffer would point to free memory)
    auto buffer = ArrayBuffer::createFromBytes(std::span<const uint8_t> { region.base, static_cast<size_t>(memory->pages) * pageSize },
        createSharedTask<void(void*)>([region = Ref { region }](void*) { region->buffer = nullptr; }));
    buffer->makeWasmMemory();
    region.buffer = buffer.ptr();
    return JSValue::encode(JSArrayBuffer::create(vm, globalObject->arrayBufferStructure(ArrayBufferSharingMode::Default), WTF::move(buffer)));
}

EncodedJSValue bridgeMemoryGrow(JSGlobalObject* globalObject, CallFrame* callFrame, uint32_t realmId)
{
    VM& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    int id = callFrame->argument(0).toInt32(globalObject);
    RETURN_IF_EXCEPTION(scope, { });
    uint32_t delta = callFrame->argument(1).toUInt32(globalObject);
    RETURN_IF_EXCEPTION(scope, { });
    if (!ownedMemory(id, realmId))
        return throwVMTypeError(globalObject, scope, "WebAssembly.Memory: freigegeben"_s);
    return JSValue::encode(jsNumber(growMemory(id, delta)));
}

EncodedJSValue bridgeMemoryRelease(JSGlobalObject* globalObject, CallFrame* callFrame, uint32_t realmId)
{
    VM& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    int id = callFrame->argument(0).toInt32(globalObject);
    RETURN_IF_EXCEPTION(scope, { });
    if (ownedMemory(id, realmId))
        releaseMemory(id);
    return JSValue::encode(jsUndefined());
}

// A shared ArrayBuffer of its own for a shared Memory of the page, no memory of the host side: the
// bytes of the previous one, the rest zero. null when it is too big.
EncodedJSValue bridgeSharedBuffer(JSGlobalObject* globalObject, CallFrame* callFrame, uint32_t)
{
    VM& vm = globalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    uint32_t pages = callFrame->argument(0).toUInt32(globalObject);
    RETURN_IF_EXCEPTION(scope, { });
    RefPtr buffer = pages > maxMemoryPages ? nullptr : ArrayBuffer::tryCreate(pages, pageSize);
    if (!buffer)
        return JSValue::encode(jsNull());
    if (auto* previous = dynamicDowncast<JSArrayBuffer>(callFrame->argument(1))) {
        auto bytes = previous->impl()->span();
        memcpy(buffer->data(), bytes.data(), std::min(bytes.size(), buffer->byteLength()));
    }
    buffer->makeShared();
    return JSValue::encode(JSArrayBuffer::create(vm, globalObject->arrayBufferStructure(ArrayBufferSharingMode::Shared), WTF::move(buffer)));
}

// ------------------------------------------------------------ Creating "WebAssembly"

// Source of the API: read the bytes once, create the string per thread
// (WTF::String must not be shared between threads)
const String& guestSource()
{
    static std::once_flag once;
    static Vector<char8_t>* bytes;
    std::call_once(once, [] {
        bytes = new Vector<char8_t>;
        FILE* file = fopen("/usr/share/browser-lite/wasm-guest.js", "rb");
        if (!file)
            return;
        char8_t buffer[16384];
        size_t read;
        while ((read = fread(buffer, 1, sizeof(buffer), file)) > 0)
            bytes->append(std::span { buffer, read });
        fclose(file);
    });
    thread_local String source;
    if (source.isNull() && !bytes->isEmpty())
        source = String::fromUTF8(bytes->span());
    return source;
}

// New realm for the global object, its values hang on it
uint32_t createRealm(JSGlobalObject* globalObject)
{
    VM& vm = globalObject->vm();
    uint32_t id = nextId++;
    auto* guests = JSMap::create(vm, globalObject->mapStructure());
    globalObject->putDirect(vm, Identifier::fromUid(PrivateName(PrivateName::PrivateSymbol, "browser-lite wasm"_s)), guests,
        static_cast<unsigned>(PropertyAttribute::DontEnum | PropertyAttribute::DontDelete | PropertyAttribute::ReadOnly));
    auto realm = std::make_unique<Realm>();
    realm->guests = Weak<JSMap>(guests, &realmOwner(), reinterpret_cast<void*>(static_cast<uintptr_t>(id)));
    state().realms.add(id, WTF::move(realm));
    return id;
}

JSObject* createBridge(JSGlobalObject* globalObject)
{
    VM& vm = globalObject->vm();
    uint32_t realm = createRealm(globalObject);
    JSObject* bridge = constructEmptyObject(globalObject);
    auto put = [&](ASCIILiteral name, JSObject* function) {
        bridge->putDirect(vm, Identifier::fromString(vm, name), function);
    };
    auto withRealm = [&](ASCIILiteral name, unsigned length, EncodedJSValue (*function)(JSGlobalObject*, CallFrame*, uint32_t)) {
        put(name, JSNativeStdFunction::create(vm, globalObject, length, String(name), [function, realm](JSGlobalObject* globalObject, CallFrame* callFrame) {
            return function(globalObject, callFrame, realm);
        }));
    };
    withRealm("host"_s, 3, bridgeHost);
    withRealm("memoryCreate"_s, 2, bridgeMemoryCreate);
    withRealm("memoryBuffer"_s, 1, bridgeMemoryBuffer);
    withRealm("memoryGrow"_s, 2, bridgeMemoryGrow);
    withRealm("memoryRelease"_s, 1, bridgeMemoryRelease);
    withRealm("sharedBuffer"_s, 2, bridgeSharedBuffer);
    return bridge;
}

void replaceWithValue(JSGlobalObject* globalObject, JSValue value)
{
    VM& vm = globalObject->vm();
    auto name = Identifier::fromString(vm, "WebAssembly"_s);
    globalObject->JSObject::deleteProperty(globalObject, name);
    globalObject->putDirect(vm, name, value, static_cast<unsigned>(PropertyAttribute::DontEnum));
}

JSC_DEFINE_HOST_FUNCTION(webAssemblyGetter, (JSGlobalObject* callerGlobalObject, CallFrame* callFrame))
{
    auto* globalObject = callFrame->jsCallee()->realm();
    VM& vm = callerGlobalObject->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    const String& source = guestSource();
    if (source.isNull())
        return JSValue::encode(jsUndefined());
    NakedPtr<JSC::Exception> exception;
    // "browser-lite": its functions print as [native code] like engineFunctionSource's
    JSValue factory = JSC::evaluate(globalObject, makeSource(source, SourceOrigin(), SourceTaintedOrigin::Untainted, "browser-lite"_s), JSValue(), exception);
    if (exception) {
        throwException(globalObject, scope, exception.get());
        return { };
    }
    auto callData = JSC::getCallData(factory);
    MarkedArgumentBuffer args;
    args.append(createBridge(globalObject));
    JSValue webAssembly = JSC::call(globalObject, factory, callData, jsUndefined(), args);
    RETURN_IF_EXCEPTION(scope, { });
    replaceWithValue(globalObject, webAssembly);
    return JSValue::encode(webAssembly);
}

JSC_DEFINE_HOST_FUNCTION(webAssemblySetter, (JSGlobalObject*, CallFrame* callFrame))
{
    replaceWithValue(callFrame->jsCallee()->realm(), callFrame->argument(0));
    return JSValue::encode(jsUndefined());
}

} // namespace

void clearWebAssemblyStrings()
{
    if (!bridgeState)
        return;
    for (auto& entry : bridgeState->realms)
        entry.value->strings = { };
    EM_ASM({ blWasmHost.clearStrings(); });
}

void initializeWebAssembly()
{
    WebCore::WorkerOrWorkletScriptController::workerGlobalObjectCreatedHook = [](JSGlobalObject& globalObject) {
        installWebAssembly(globalObject);
    };
}

void installWebAssembly(JSGlobalObject& globalObject)
{
    VM& vm = globalObject.vm();
    JSLockHolder lock(vm);
    auto* getter = JSFunction::create(vm, &globalObject, 0, "get WebAssembly"_s, webAssemblyGetter, ImplementationVisibility::Public);
    auto* setter = JSFunction::create(vm, &globalObject, 1, "set WebAssembly"_s, webAssemblySetter, ImplementationVisibility::Public);
    globalObject.putDirectAccessor(&globalObject, Identifier::fromString(vm, "WebAssembly"_s), GetterSetter::create(vm, &globalObject, getter, setter),
        PropertyAttribute::DontEnum | PropertyAttribute::Accessor);
}

} // namespace BrowserLite

// ------------------------------------------------------------ Calls from the host side

using namespace BrowserLite;

// WebAssembly calls a function from JS (import). The function is a thunk from
// wasm-guest.js that gets pairs and returns pairs.
extern "C" EMSCRIPTEN_KEEPALIVE int bl__wasm_call_guest(uint32_t realmId, uint32_t id, const Slot* args, int count, Slot* out, int capacity)
{
    auto* realm = findRealm(realmId);
    auto* guests = realm ? realm->guests.get() : nullptr;
    if (!guests || capacity < 2)
        return 0;
    VM& vm = guests->vm();
    JSLockHolder lock(vm);
    JSValue function = guestValue(guests->realm(), realmId, id, false);
    auto* object = function.getObject();
    if (!object)
        return 0;
    JSGlobalObject* globalObject = object->realm();
    auto scope = DECLARE_TOP_EXCEPTION_SCOPE(vm);
    JSArray* pairs = readPairs(globalObject, realmId, args, count);
    JSValue result;
    if (callDepth >= maxCallDepth) {
        auto throwScope = DECLARE_THROW_SCOPE(vm);
        throwStackOverflowError(globalObject, throwScope);
    } else if (pairs && !scope.exception()) {
        MarkedArgumentBuffer arguments;
        arguments.append(pairs);
        auto callData = JSC::getCallData(function);
        callDepth++;
        result = JSC::call(globalObject, function, callData, jsUndefined(), arguments);
        // A script that was terminated leaves nothing here, not even its exception (patch 0165)
        if (!result)
            result = jsUndefined();
        callDepth--;
    }
    Vector<Vector<char16_t>> texts;
    int written = -1;
    if (!scope.exception())
        written = writePairs(globalObject, realmId, result, out, capacity, texts);
    if (JSC::Exception* exception = scope.exception()) {
        scope.clearException();
        clearWebAssemblyStrings();
        // Pass the exception on: status 1 and the value. The realm may have
        // been torn down during the call.
        written = 0;
        if (auto* current = findRealm(realmId)) {
            out[0] = { };
            out[0].tag = Number;
            out[0].number = 1;
            out[1] = { };
            out[1].tag = Guest;
            out[1].a = realmId;
            out[1].word.lo = registerGuest(globalObject, *current, exception->value());
            written = 2;
        }
    }
    state().callbackTexts = WTF::move(texts);
    return written;
}

extern "C" EMSCRIPTEN_KEEPALIVE void bl__wasm_release_guest(uint32_t realmId, uint32_t id)
{
    if (auto* realm = findRealm(realmId))
        realm->released.append(id);
}

extern "C" EMSCRIPTEN_KEEPALIVE int bl__wasm_memory_grow(int id, int delta)
{
    if (delta < 0)
        return -1;
    return growMemory(id, static_cast<uint32_t>(delta));
}

// An instance on the host side uses the memory until it is torn down (its
// FinalizationRegistry). Releasing needs no JSC.
extern "C" EMSCRIPTEN_KEEPALIVE void bl__wasm_memory_retain(int id)
{
    if (auto* memory = memoryRecord(id))
        memory->references++;
}

extern "C" EMSCRIPTEN_KEEPALIVE void bl__wasm_memory_release(int id)
{
    releaseMemory(id);
}
