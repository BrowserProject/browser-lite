// The JIT to WebAssembly (docs/jit.md): hooks of the C loop (LLIntWasmJIT.h, patch 0067) and the
// compiler of a CodeBlock's bytecode into one WASM function.
//
// The function runs the CodeBlock from one of its basic blocks: (cfr, block) -> status, block 0
// after op_enter, the one after a loop hint, or callEntry for a call, which does op_enter's work
// first; status 0 when it returned (the value in the frame's `this` slot, an op_ret of the C loop
// takes it from there), 1 on an exception (the C loop unwinds), 2 plus a block to be called again
// from there (runCompiled), -1 at a tail call, which the interpreter or the compiled caller makes
// in its place (finishTailCall). Virtual registers stay in the frame, as tag and payload in linear
// memory, so a safepoint inside sees every value like in the interpreter.
#include "config.h"
#include "LLIntWasmJIT.h"
#include "MachineStack.h"

#include "ArrayAllocationProfile.h"
#include "ArrayConstructorInlines.h"
#include "ArrayProfile.h"
#include "ArrayPrototypeInlines.h"
#include "ArrayStorage.h"
#include "ButterflyInlines.h"
#include "BuiltinExecutables.h"
#include "BytecodeGenerator.h"
#include "BytecodeStructs.h"
#include "BytecodeUseDef.h"
#include "CallData.h"
#include "CellState.h"
#include "ClonedArguments.h"
#include "ConstructData.h"
#include "CodeBlock.h"
#include "CodeSpecializationKind.h"
#include "CommonSlowPaths.h"
#include "DeferGC.h"
#include "DirectArguments.h"
#include "ExceptionHelpers.h"
#include "Fits.h"
#include "FrameTracers.h"
#include "FunctionExecutable.h"
#include "FunctionPrototype.h"
#include "FunctionRareData.h"
#include "GetterSetter.h"
#include "HeapObserver.h"
#include "IndexingHeader.h"
#include "IndexingType.h"
#include "Interpreter.h"
#include "InterpreterInlines.h"
#include "JITCode.h"
#include "JSArrayBufferView.h"
#include "JSBoundFunction.h"
#include "JSCJSValueInlines.h"
#include "JSCellButterfly.h"
#include "JSDataViewPrototype.h"
#include "JSFunction.h"
#include "JSFunctionInlines.h"
#include "JSGlobalLexicalEnvironment.h"
#include "JSInternalFieldObjectImpl.h"
#include "JSLexicalEnvironment.h"
#include "JSObject.h"
#include "JSObjectInlines.h"
#include "JSString.h"
#include "JSTypedArrayViewPrototypeInternal.h"
#include "LLIntData.h"
#include "LLIntSlowPaths.h"
#include "LLIntThunks.h"
#include "LocalAllocator.h"
#include "MathObjectInlines.h"
#include "MegamorphicCache.h"
#include "NativeExecutable.h"
#include "ObjectConstructorInlines.h"
#include "ObjectPrototypeInlines.h"
#include "Options.h"
#include "ScopedArguments.h"
#include "ScopedArgumentsTable.h"
#include "ProtoCallFrameInlines.h"
#include "ProxyObject.h"
#include "SlowPathCall.h"
#include "StringConstructorInlines.h"
#include "StackAlignment.h"
#include "StringPrototypeInlines.h"
#include "StructureChain.h"
#include "StructureRareDataInlines.h"
#include "Symbol.h"
#include "TypedArrayType.h"
#include "VMEntryScopeInlines.h"
#include "VMTraps.h"
#include "VMTrapsInlines.h"
#include "Watchpoint.h"
#include "WasmModule.h"
#include <emscripten.h>
#include <emscripten/stack.h>
#include <bit>
#include <optional>
#include <tuple>
#include <utility>
#include <wtf/HashMap.h>
#include <wtf/HashSet.h>
#include <wtf/Lock.h>
#include <wtf/MonotonicTime.h>
#include <wtf/NeverDestroyed.h>
#include <wtf/UniqueArray.h>

namespace JSC::LLInt {

using namespace WasmJIT;

namespace {

EM_JS(int, nodeEnvironmentNumber, (const char* name, int fallback), {
    name >>>= 0;
    const value = typeof process === 'object' && process.env ? process.env[UTF8ToString(name)] : undefined;
    return value === undefined || value === '' ? fallback : Number(value) || 0;
});

// A number of the engine's environment (engine.env); of node's for the jsc shell, whose getenv
// does not see it
int environmentNumber(const char* name, int fallback)
{
    if (const char* value = getenv(name))
        return atoi(value);
    return nodeEnvironmentNumber(name, fallback);
}

// On by default: BL_JIT=0 turns it off, 2 also logs what it compiles, 3 also writes the modules
// to files (node), 4 logs like 2 without the register cache (Compiler::loadTag), 6 like 2
// without inlining (Compiler::emitInlinedCall), for A/B runs and bisects
int level()
{
    static const int value = environmentNumber("BL_JIT", 1);
    return value;
}

bool enabled()
{
    return level() > 0;
}

bool logsCompiles()
{
    return level() >= 2;
}

bool usesRegisterCache()
{
    return level() != 4;
}

bool inlinesCalls()
{
    return level() != 6;
}

using OffsetMap = HashMap<unsigned, unsigned, WTF::IntHash<unsigned>, WTF::UnsignedWithZeroKeyHashTraits<unsigned>>;

// A callee whose call gives way to the call it makes (unwrapForwardingCall):
// Function.prototype.call, a bound function (with arguments of its own it makes its own call)
enum class Forwarding : uint32_t { None, FunctionPrototypeCall, BoundFunction };

// What a call from compiled code needs of a compiled or host callee, so it neither reads the
// executable and its CodeBlock nor looks up the map. Valid within one GC epoch (a collection may
// throw the code away, and a new executable may take the address of one that went away).
struct CallTarget {
    // The executable, with 1 added for a construct (executables are cells, aligned); 0: empty
    uintptr_t key { 0 };
    uint32_t epoch { 0 };
    CodeBlock* codeBlock { nullptr };
    // The compiled function, 0 for a host function
    uint32_t function { 0 };
    unsigned numParameters { 0 };
    unsigned numCalleeLocals { 0 };
    // A host function (`function` is 0), called without the generic path
    TaggedNativeFunction hostFunction { };
    // Of an entry under CallTargets::forwardingKey: how the callee forwards its call
    Forwarding forwarding { Forwarding::None };
};

constexpr unsigned callTargetCount = 2048;

// The epoch and the entries of the callee table (CallTargets) of this thread. Compiled code reads
// them at their addresses, which therefore stay the same for every table of the thread: a module
// made for the table of before serves the next one too (wasmJITInstall).
struct CallTargetStorage {
    WTF_DEPRECATED_MAKE_STRUCT_FAST_ALLOCATED(CallTargetStorage);
    // Starts above 0, the epoch of empty entries
    uint32_t epoch { 1 };
    CallTarget targets[callTargetCount];
};

CallTargetStorage& threadCallTargetStorage()
{
    static thread_local std::unique_ptr<CallTargetStorage> storage;
    if (!storage)
        storage = makeUnique<CallTargetStorage>();
    return *storage;
}

// The callees of a VM's compiled code, direct mapped by key. One table for all call sites: an
// obfuscated VM's dispatch (handlers[op](state)) calls dozens of functions from one site, which a
// cache per site missed on every call (2.5 times the time of a call that hit). The epoch moves at
// the start and the end of every collection, which empties the table at once. Compiled code
// reads it at fixed addresses (emitCompiledCall): it lives as long as the VM has compiled code,
// in the storage of its thread.
struct CallTargets final : HeapObserver {
    WTF_DEPRECATED_MAKE_STRUCT_FAST_ALLOCATED(CallTargets);
    static constexpr unsigned count = callTargetCount;

    explicit CallTargets(VM& vm)
        : vm(vm)
        , epoch(threadCallTargetStorage().epoch)
        , targets(threadCallTargetStorage().targets)
    {
        // The entries of a table before are of no epoch of this one
        ++epoch;
        vm.heap.addObserver(this);
    }
    ~CallTargets() { vm.heap.removeObserver(this); }
    void clear()
    {
        ++epoch;
        proxyNames.fill(nullptr);
    }
    void willGarbageCollect() final { clear(); }
    void didGarbageCollect(CollectionScope) final { clear(); }

    static uintptr_t key(ExecutableBase* executable, bool isConstruct)
    {
        return reinterpret_cast<uintptr_t>(executable) + isConstruct;
    }
    // The entry of an executable whose calls forward (Forwarding), under a key of its own that no
    // call of a callee matches; in the slot of its executable, which has no other entry
    static uintptr_t forwardingKey(ExecutableBase* executable) { return key(executable, false) + forwardingKeyBit; }
    static constexpr uintptr_t forwardingKeyBit = 2;
    static_assert(forwardingKeyBit + 1 < sizeof(JSCell), "executables are cells, aligned beyond both key bits");
    static unsigned index(uintptr_t key) { return ((key >> 4) ^ (key >> 15)) & (count - 1); }
    CallTarget& slot(uintptr_t key) { return targets[index(key)]; }

    VM& vm;
    uint32_t& epoch;
    CallTarget* const targets;
    // CodeBlocks with compiled code: the table goes with the last one (at the latest when the VM
    // ends, which finalizes every CodeBlock)
    unsigned compiledCodeBlocks { 0 };

    // Most interpreter entries still have no compiled function. A zero count
    // skips both the callee table and the map, even after the first compile.
    unsigned& compiledInBucket(CodeBlock* block) { return compiledByIndex[index(reinterpret_cast<uintptr_t>(block))]; }
    std::array<unsigned, count> compiledByIndex { };

    // Property names passed to proxy traps. Like the callees, valid only until a GC.
    std::array<JSString*, 64> proxyNames { };
};

// Compiled code runs on the thread of its VM (WASM tables are per thread), one VM per thread
// (wasmJITTierUp). A pooled thread may run another VM after the last one ended.
std::unique_ptr<CallTargets>& threadCallTargets()
{
    static thread_local std::unique_ptr<CallTargets> table;
    return table;
}

// The table of a VM that has compiled code on this thread, or null
CallTargets* existingCallTargets(VM& vm)
{
    auto* table = threadCallTargets().get();
    return table && &table->vm == &vm ? table : nullptr;
}

// The table of the VM of the compiled code that runs or compiles
CallTargets& callTargets(VM& vm)
{
    auto* table = existingCallTargets(vm);
    RELEASE_ASSERT(table);
    return *table;
}

// The entry of a callee from this epoch, or null
CallTarget* cachedCallTarget(VM& vm, ExecutableBase* executable, bool isConstruct)
{
    auto& table = callTargets(vm);
    uintptr_t key = CallTargets::key(executable, isConstruct);
    auto& target = table.slot(key);
    if (target.key != key || target.epoch != table.epoch)
        return nullptr;
    return &target;
}

// A get_by_id, get_length or put_by_id site of compiled code. More own properties than the
// interpreter's cache holds (two structures, patch 0179): the structures and offsets it had
// before, valid until the next GC. How often its misses in C++ found nothing for the megamorphic
// cache: a read no getter (getByIdFromCompiledCode), a write nothing it could cache, in a row
// (putByIdFromCompiledCode). And its operands, which the compiler writes and the runtime's getById
// and putById functions read, so a site passes only the frame and this (a write also its values).
struct GetByIdSite {
    WTF_DEPRECATED_MAKE_STRUCT_FAST_ALLOCATED(GetByIdSite);
    static constexpr unsigned size = 4;
    static constexpr uint8_t missesBeforeGivingUp = 4;
    HeapVersion markingVersion { 0 };
    HeapVersion edenVersion { 0 };
    StructureID structures[size] { };
    int32_t offsets[size] { };
    unsigned next { 0 };
    uint8_t misses { 0 };
    // The interpreter's cache (GetByIdModeMetadata, a put_by_id's OpPutById::Metadata), the name,
    // the instruction and its getByIdFromCompiledCode or putByIdFromCompiledCode
    uint32_t metadata { 0 };
    uint32_t uid { 0 };
    uint32_t pc { 0 };
    uint32_t slowPath { 0 };
    // The base at (frame & baseFrameMask) + baseOffset: a register (mask all ones, its offset
    // from the frame in bytes) or a constant (mask 0, the address of constantBase)
    int32_t baseFrameMask { 0 };
    int32_t baseOffset { 0 };
    // The destination's offset from the frame in bytes
    int32_t dstOffset { 0 };
    // Of a read: the call site bits of its instruction and the distance from the frame to the
    // frame of a getter that megamorphicGetById calls (getterFrameDistance)
    uint32_t callSiteBits { 0 };
    uint32_t getterFrameBytes { 0 };
    // The Context of its CodeBlock (a read of a primitive looks in its realm's prototypes)
    uint32_t context { 0 };
    EncodedJSValue constantBase { };
};

// The distance in bytes from a frame of the CodeBlock to the frame of a getter that compiled code
// calls, above all of the frame's registers (callAboveRegisters)
uint32_t getterFrameDistance(CodeBlock* codeBlock, unsigned argumentCount = 1)
{
    return (codeBlock->frameRegisterCount() + WTF::roundUpToMultipleOf(stackAlignmentRegisters(), static_cast<unsigned>(CallFrame::headerSizeInRegisters) + argumentCount)) * sizeof(Register);
}

// A closure made at a new_func or new_func_exp (emitNewFunction): its FunctionExecutable, the
// word of the executable's singleton watchpoint (InferredValue's only field) and the structure the
// global object gives functions of its kind (JSFunction::selectStructureForNewFuncExp)
struct FunctionSite {
    uint32_t singleton { 0 };
    uint32_t executable { 0 };
    uint32_t structure { 0 };
    // For the set_function_name that names the site's functions (computed keys,
    // emitSetFunctionName): what the interpreter's slow path did to such a function last, filled
    // by setFunctionNameFromCompiledCode. The structure that `name` added, the address of its value
    // from the new butterfly, the allocator and size of that butterfly's property storage, and
    // the callee table's epoch of the fill: within one epoch no collection ran, so the structure
    // ID is still that structure.
    uint32_t namedStructureID { 0 };
    int32_t nameDisplacement { 0 };
    uint32_t storageAllocator { 0 };
    uint32_t storageBytes { 0 };
    uint32_t namedEpoch { 0 };
};

// The compiled or host callee of a call site (emitCompiledCallFunction), the first one of the
// current epoch, copied from its entry in the callee table, so the next call of the same function
// needs neither its executable nor the hash. Valid while the epoch is the table's: within one epoch
// no collection ran, so the cell is still the function it was (a cell freed by a collection may
// come back as another function) and its CodeBlock still has the compiled code. The cell is only
// compared with the callee, never read.
struct CallSiteCache {
    uint32_t callee { 0 };
    uint32_t epoch { 0 };
    // The compiled function, 0 for a host function
    uint32_t function { 0 };
    uint32_t numParameters { 0 };
    // numCalleeLocals in bytes: the callee's registers below its frame
    uint32_t localsBytes { 0 };
    uint32_t hostFunction { 0 };
    // Not 0 for Function.prototype.call or a bound function (Forwarding), which forward the call
    uint32_t forwarding { 0 };
    // The site's operands, which the compiler writes: the callee's register (its offset from the
    // frame in bytes), the callee's frame below the caller's (argv in bytes), argc, the call
    // site's bits for the caller's frame, a construct
    int32_t calleeOffset { 0 };
    uint32_t argvBytes { 0 };
    uint32_t argc { 0 };
    uint32_t callSiteBits { 0 };
    uint32_t isConstruct { 0 };
};

// A get_by_val or put_by_val site of compiled code whose profile saw keys of objects (emitKeyedSite):
// the last own data property that keyedLoad found for it, or that keyedStore replaced, through an
// entry of the VM's megamorphic cache. Valid while the callee table's epoch is the one of the fill:
// within it no collection ran, so the structure ID is still that structure (whose own property of
// the key sits at that place for as long as it lives) and the key's uid, which its property table
// holds, still that key. A site that sees many objects or keys stops filling after
// maximumKeyedSiteFills within an epoch, so it costs little more than the helper alone.
struct KeyedSite {
    uint32_t structureID { 0 };
    uint32_t uid { 0 };
    // The property's address from the cell (inline storage), or below 0 from its butterfly
    int32_t displacement { 0 };
    uint32_t epoch { 0 };
    uint32_t fills { 0 };
};

constexpr uint32_t maximumKeyedSiteFills = 16;

struct Context;

// A callee inlined at a call site of compiled code (Compiler::emitInlinedCall): the site runs the
// inlined code while the callee is a function of this executable whose CodeBlock is this one, with
// this context (the callee's own, from its compile). When that CodeBlock goes away, wasmJITForget
// clears all three, so the guard fails and the site makes the call (no stale context, no other
// CodeBlock at the same address).
struct InlinedCallee {
    FunctionExecutable* executable { nullptr };
    CodeBlock* codeBlock { nullptr };
    Context* context { nullptr };
};

// What compiled code reads of its own CodeBlock, addressed from the module's imported global
// `ctx`: the module holds no address of the CodeBlock, so CodeBlocks of the same code (the same
// script in another frame or realm, the CodeBlock that replaces one thrown away) whose compiles
// write the same bytes share one WebAssembly.Module, each with its own instance and context
// (wasmJITInstall). Fields, then the call sites, the sites of reads by name and of closures,
// which the code reads and writes at their offsets, and the callees inlined into it. Holds no
// strong references: the CodeBlock owns its metadata and constants and keeps its global object,
// and the context goes with it (wasmJITForget).
struct Context {
    CodeBlock* codeBlock { nullptr };
    // The start of the CodeBlock's MetadataTable and of its constant registers
    uint8_t* metadata { nullptr };
    const WriteBarrier<Unknown>* constants { nullptr };
    // The first instruction of its bytecode: an instruction's address is its offset from there
    // (the UnlinkedCodeBlock's, which a script compiled again has anew)
    const JSInstruction* instructions { nullptr };
    JSGlobalObject* globalObject { nullptr };
    JSGlobalLexicalEnvironment* globalLexicalEnvironment { nullptr };
    WatchpointSet* havingABadTime { nullptr };
    WatchpointSet* varReadOnly { nullptr };
    // The global object's structures of new arrays at the compile, by arrayIndexFromIndexingType
    // (array literals check havingABadTime first)
    Structure* arrayStructures[NumberOfArrayIndexingModes] { };
    // The structure of its lexical environments (scopes of closures)
    Structure* activationStructure { nullptr };
    // Its realm's String.prototype, where a read by name of a primitive string looks (#678), and
    // Number.prototype and Boolean.prototype, where reads by name of numbers and booleans look
    JSObject* objectPrototype { nullptr };
    JSObject* stringPrototype { nullptr };
    JSObject* numberPrototype { nullptr };
    JSObject* booleanPrototype { nullptr };
    // The structures of its arguments objects (create_direct_arguments, create_cloned_arguments;
    // the cloned ones change when the realm has a bad time, which compiled code checks first)
    Structure* directArgumentsStructure { nullptr };
    Structure* clonedArgumentsStructure { nullptr };
    // The structures of the arrays its realm makes, by arrayIndexFromIndexingType, and the
    // watchpoint that no prototype of their chain has an indexed property: a hole of such an array
    // or an index beyond its length reads undefined (getByValFastPaths)
    StructureID originalArrayStructures[NumberOfArrayIndexingModes] { };
    WatchpointSet* arrayPrototypeChainIsSane { nullptr };
    // Watched while Array.prototype.constructor and Array[Symbol.species] are the original ones
    WatchpointSet* arraySpecies { nullptr };
    // Watched while neither Array.prototype nor Object.prototype has Symbol.isConcatSpreadable
    WatchpointSet* arrayConcatSpreadable { nullptr };
    // Fires when a sloppy eval or `with` may have added a variable to a scope (the resolve types
    // WithVarInjectionChecks)
    WatchpointSet* varInjection { nullptr };
    // The distance from its frame to a getter's that keyedLoad calls (getterFrameDistance)
    uint32_t getterFrameBytes { 0 };
    uint32_t callSiteCount { 0 };
    uint32_t getByIdSiteCount { 0 };
    uint32_t functionSiteCount { 0 };
    uint32_t keyedSiteCount { 0 };
    uint32_t inlinedCount { 0 };

    static constexpr size_t callSitesOffset() { return roundUpToMultipleOf<alignof(GetByIdSite)>(sizeof(Context)); }
    size_t getByIdSitesOffset() const { return roundUpToMultipleOf<alignof(GetByIdSite)>(callSitesOffset() + callSiteCount * sizeof(CallSiteCache)); }
    size_t functionSitesOffset() const { return getByIdSitesOffset() + getByIdSiteCount * sizeof(GetByIdSite); }
    size_t keyedSitesOffset() const { return roundUpToMultipleOf<alignof(KeyedSite)>(functionSitesOffset() + functionSiteCount * sizeof(FunctionSite)); }
    size_t inlinedOffset() const { return roundUpToMultipleOf<alignof(InlinedCallee)>(keyedSitesOffset() + keyedSiteCount * sizeof(KeyedSite)); }
    size_t size() const { return inlinedOffset() + inlinedCount * sizeof(InlinedCallee); }
    CallSiteCache* callSites() { return reinterpret_cast<CallSiteCache*>(reinterpret_cast<uint8_t*>(this) + callSitesOffset()); }
    GetByIdSite* getByIdSites() { return reinterpret_cast<GetByIdSite*>(reinterpret_cast<uint8_t*>(this) + getByIdSitesOffset()); }
    FunctionSite* functionSites() { return reinterpret_cast<FunctionSite*>(reinterpret_cast<uint8_t*>(this) + functionSitesOffset()); }
    KeyedSite* keyedSites() { return reinterpret_cast<KeyedSite*>(reinterpret_cast<uint8_t*>(this) + keyedSitesOffset()); }
    InlinedCallee* inlined() { return reinterpret_cast<InlinedCallee*>(reinterpret_cast<uint8_t*>(this) + inlinedOffset()); }

    struct Deleter {
        void operator()(Context* context) const { fastFree(context); }
    };
    using Pointer = std::unique_ptr<Context, Deleter>;
    static Pointer create(CodeBlock*, unsigned callSiteCount, unsigned getByIdSiteCount, unsigned functionSiteCount, unsigned keyedSiteCount, unsigned inlinedCount);
};
static_assert(std::is_trivially_destructible_v<CallSiteCache> && std::is_trivially_destructible_v<GetByIdSite> && std::is_trivially_destructible_v<FunctionSite> && std::is_trivially_destructible_v<KeyedSite> && std::is_trivially_destructible_v<InlinedCallee>);
static_assert(!(sizeof(GetByIdSite) % alignof(FunctionSite)));

Context::Pointer Context::create(CodeBlock* codeBlock, unsigned callSiteCount, unsigned getByIdSiteCount, unsigned functionSiteCount, unsigned keyedSiteCount, unsigned inlinedCount)
{
    Context header;
    header.callSiteCount = callSiteCount;
    header.getByIdSiteCount = getByIdSiteCount;
    header.functionSiteCount = functionSiteCount;
    header.keyedSiteCount = keyedSiteCount;
    header.inlinedCount = inlinedCount;
    Pointer context { new (NotNull, fastMalloc(header.size())) Context(header) };
    for (unsigned i = 0; i < callSiteCount; ++i)
        new (NotNull, context->callSites() + i) CallSiteCache();
    for (unsigned i = 0; i < getByIdSiteCount; ++i)
        new (NotNull, context->getByIdSites() + i) GetByIdSite();
    for (unsigned i = 0; i < functionSiteCount; ++i)
        new (NotNull, context->functionSites() + i) FunctionSite();
    for (unsigned i = 0; i < keyedSiteCount; ++i)
        new (NotNull, context->keyedSites() + i) KeyedSite();
    for (unsigned i = 0; i < inlinedCount; ++i)
        new (NotNull, context->inlined() + i) InlinedCallee();
    auto* globalObject = codeBlock->globalObject();
    context->codeBlock = codeBlock;
    context->getterFrameBytes = getterFrameDistance(codeBlock);
    context->metadata = reinterpret_cast<uint8_t*>(codeBlock->metadataTable());
    context->constants = codeBlock->constantRegisters().span().data();
    context->instructions = codeBlock->instructions().at(0).ptr();
    context->globalObject = globalObject;
    context->globalLexicalEnvironment = globalObject->globalLexicalEnvironment();
    context->havingABadTime = &globalObject->havingABadTimeWatchpointSet();
    context->varReadOnly = &globalObject->varReadOnlyWatchpointSet();
    for (IndexingType type : { ArrayWithUndecided, ArrayWithInt32, ArrayWithDouble, ArrayWithContiguous, CopyOnWriteArrayWithInt32, CopyOnWriteArrayWithDouble, CopyOnWriteArrayWithContiguous })
        context->arrayStructures[arrayIndexFromIndexingType(type)] = globalObject->arrayStructureForIndexingTypeDuringAllocation(type);
    context->activationStructure = globalObject->activationStructure();
    context->objectPrototype = globalObject->objectPrototype();
    context->stringPrototype = globalObject->stringPrototype();
    context->numberPrototype = globalObject->numberPrototype();
    context->booleanPrototype = globalObject->booleanPrototype();
    context->directArgumentsStructure = globalObject->directArgumentsStructure();
    context->clonedArgumentsStructure = globalObject->clonedArgumentsStructure();
    for (IndexingType type : { ArrayWithUndecided, ArrayWithInt32, ArrayWithDouble, ArrayWithContiguous, CopyOnWriteArrayWithInt32, CopyOnWriteArrayWithDouble, CopyOnWriteArrayWithContiguous })
        context->originalArrayStructures[arrayIndexFromIndexingType(type)] = StructureID::encode(globalObject->originalArrayStructureForIndexingType(type));
    context->arrayPrototypeChainIsSane = globalObject->arrayPrototypeChainIsSaneWatchpointSet().inflate();
    context->arraySpecies = globalObject->arraySpeciesWatchpointSet().inflate();
    context->arrayConcatSpreadable = globalObject->arrayIsConcatSpreadableWatchpointSet().inflate();
    context->varInjection = &globalObject->varInjectionWatchpointSet();
    return context;
}

// A CodeBlock the compiler saw: the table index of its function (0 when it cannot be compiled),
// by bytecode offset the blocks that start after its loop hints, its compiled code's context and
// module
struct SharedModule;
struct Compiled {
    uint32_t function { 0 };
    OffsetMap loops;
    Context::Pointer context;
    SharedModule* module { nullptr };
};

// CodeBlocks of this thread's VM. Tables are per thread, so are the indexes.
HashMap<CodeBlock*, Compiled>& compiledCode()
{
    static thread_local HashMap<CodeBlock*, Compiled> map;
    return map;
}

// The callees inlined into compiled code of this thread, by the callee's CodeBlock, whose
// wasmJITForget clears them
HashMap<CodeBlock*, Vector<InlinedCallee*>>& inlinedCallees()
{
    static thread_local HashMap<CodeBlock*, Vector<InlinedCallee*>> map;
    return map;
}

// CodeBlocks with compiled code of every thread's VM, for the GC's markers on other threads
// (wasmJITHasCompiledCode)
Lock compiledCodeBlocksLock;
HashSet<const CodeBlock*>& compiledCodeBlocks() WTF_REQUIRES_LOCK(compiledCodeBlocksLock)
{
    static NeverDestroyed<HashSet<const CodeBlock*>> set;
    return set;
}

// How often the interpreter's counter must fire (about 50 calls or 500 loop iterations each)
// before a CodeBlock compiles. A compile costs in proportion to the code: V8 compiles the module on
// the engine thread at its first call (Liftoff, about 4 ms for 25 KB in the engine), while code
// fresh from Liftoff runs little faster than the interpreter. So a function warms up the longer the
// larger it is, and compiles only once it ran long enough to pay that back (#566): 64 fires plus
// one per 6 bytes, at most 512 (about 25000 calls or 250000 loop iterations). The module was 25
// to 40 times the bytecode then, one fire per 2 bytes and at most 2048; with the fast paths of
// scope, element and property access in functions of the module it is 8 to 20 times, and the
// large functions of an obfuscated VM (Turnstile's challenge, 4 to 12 KB) ran interpreted for most
// of a minute at a fire every 30 to 50 ms (#630).
constexpr unsigned maximumWarmUpFires = 512;

// The fires of the smallest functions. Their compile costs about 0.35 ms whatever their size (our
// compiler 0.1, `new WebAssembly.Module` 0.2, the instance 0.05; Liftoff's at the first call on
// top), which a lower base would pay back, but 16 fires (about 900 calls) measured slower (#674):
// twice the compiles on a route's tap or Back, its content 15 to 30 % later, while the interpreted
// code that compiled code calls fell by 2 points of 20, as most of it runs too seldom to warm up.
constexpr unsigned defaultWarmUpBase = 64;

// BL_JIT_WARMUP_BASE overrides the base, for A/B runs
unsigned warmUpBase()
{
    static const unsigned value = std::min<unsigned>(std::max(environmentNumber("BL_JIT_WARMUP_BASE", defaultWarmUpBase), 1), maximumWarmUpFires);
    return value;
}

unsigned warmUpFires(CodeBlock* codeBlock)
{
    size_t size = codeBlock->instructions().size();
    return static_cast<unsigned>(std::min<size_t>(warmUpBase() + size / 6, maximumWarmUpFires));
}

// The calls from compiled code through the general path that count as one more fire of an
// interpreted callee (creditCompiledCaller), where a fire of the interpreter's counter stands for
// about 50 calls: a function that hot compiled code calls warms up about 6 times as fast. Only
// such callees: the rest of a route's cold code keeps the base of 64 fires (#674).
constexpr unsigned defaultCompiledCallerCredit = 8;

// BL_JIT_CALLEE_CREDIT overrides it, for A/B runs; 0 turns the credit off
unsigned compiledCallerCredit()
{
    static const unsigned value = std::max(environmentNumber("BL_JIT_CALLEE_CREDIT", defaultCompiledCallerCredit), 0);
    return value;
}

// The fires count calls and loop iterations, not the time they take. An obfuscated VM's large
// functions (Turnstile's challenge: 19 to 78 KB of bytecode) fire every 100 to 150 ms, as one of
// their iterations runs a whole instruction of the VM: their 512 fires took 35 to 45 s, most of a
// step of 38 s in which the interpreter was 35 to 55 % of the engine thread. So for the functions
// whose warm-up is at its maximum with the default base (from 2688 bytes of bytecode) the time
// they run in the interpreter counts too, sampled at the safepoints of the running script
// (bl_jsc_jit_sample): such a function compiles once that time is 30 times the estimated cost of
// its compile (Liftoff compiles about 30 MB of WASM per second on a desktop, the module is about 8
// times the bytecode: some 0.3 us per byte; a phone is slower at both alike), and at least 100 ms.
// Like the fires, by UnlinkedCodeBlock.
bool warmsUpByTime(CodeBlock* codeBlock)
{
    return codeBlock->instructions().size() >= (maximumWarmUpFires - defaultWarmUpBase) * 6;
}

Seconds interpretedTimeBeforeCompile(CodeBlock* codeBlock)
{
    return std::max(100_ms, Seconds::fromMicroseconds(9) * static_cast<double>(codeBlock->instructions().size()));
}

// The interval of the samples while such a function warms up. A sample is a safepoint the
// embedder brings the script to (an atomic flag that the interpreter and compiled code check at
// loops and function entries), so this costs a few safepoints per 10 ms of interpreted code that
// warms up, nothing otherwise.
constexpr Seconds sampleInterval = 5_ms;

// How often the counter fired for the code of CodeBlocks not compiled yet. By UnlinkedCodeBlock,
// like the counter: a full GC throws away a CodeBlock that is not compiled and older than 5 s, and
// the next call makes a new one of the same code. Counted per CodeBlock, the large functions of an
// obfuscated VM (Turnstile's challenge) started their warm-up again at every GC and ran interpreted
// for a minute (#630). The entry stays after a compile, so the next CodeBlock of hot code (another
// frame's, a builtin's in another realm) needs only two fires of its own.
struct WarmUp {
    unsigned fires { 0 };
    // The thread's fire count at this entry's last fire
    uint64_t lastFire { 0 };
    // The time its code ran in the interpreter, by samples (interpretedTimeBeforeCompile)
    Seconds interpreted;
};

// State local to a copy of shared code. In a loop over copies, crediting every
// eighth call across all of them can fire repeatedly on the same few copies.
struct BlockWarmUp {
    // Calls from compiled code through the general path since its last fire by them
    // (creditCompiledCaller)
    unsigned compiledCallerCalls { 0 };
    bool firedOnce { false };
};

// The entries of this thread's VM. Their age counts in fires of the whole thread, not in time: a
// clock read at every fire (the host's performance.now(), about 0.7 us in a worker of Chromium)
// took over 1 % of the engine thread while a news site rendered a route (#632).
struct WarmUps {
    HashMap<UnlinkedCodeBlock*, WarmUp> map;
    HashMap<CodeBlock*, BlockWarmUp> blocks;
    uint64_t fires { 0 };
    size_t pruneAt { 0 };
    // The sample asked for (bl_jsc_jit_sample), when it was asked for
    MonotonicTime sampleRequested;
    bool samplePending { false };
    unsigned sampleChecks { 0 };
    // The code that compiled (compiledCodeKey): another UnlinkedCodeBlock of it (the script
    // compiled again for another document, its code thrown away) skips most of the warm-up, as
    // its module is likely there already (wasmJITInstall)
    HashSet<uint64_t> compiled;
};

// The code of a CodeBlock: the hash of its script's text (computed once per script), its range in
// it and its kind (call or construct)
uint64_t compiledCodeKey(CodeBlock* codeBlock)
{
    const auto& source = codeBlock->ownerExecutable()->source();
    unsigned range = WTF::pairIntHash(source.startOffset(), source.endOffset()) ^ static_cast<unsigned>(codeBlock->specializationKind());
    uint64_t key = static_cast<uint64_t>(source.provider()->hash()) << 32 | range;
    // Neither the empty nor the deleted value of the set
    return key && key != std::numeric_limits<uint64_t>::max() ? key : 1;
}

constexpr size_t maximumCompiledCodeKeys = 16384;
WarmUps& warmUps()
{
    static thread_local WarmUps state;
    return state;
}

BlockWarmUp& blockWarmUpOf(CodeBlock* codeBlock)
{
    return warmUps().blocks.add(codeBlock, BlockWarmUp { }).iterator->value;
}

// The code of entries not fired among the thread's last fires went away or cooled down: dropped
// once the map is large, so a page that runs for hours does not keep one for every function it
// ever warmed up (an UnlinkedCodeBlock that went away may leave its entry to another one at its
// address, which then compiles sooner). A busy page fires a few thousand times per second, a
// React render's largest functions about twice per second. The next pruning waits until the map
// doubled, so a map of live entries is not scanned at every fire.
constexpr size_t warmUpEntriesBeforePruning = 4096;
constexpr uint64_t warmUpEntryLifetime = 65536;

WarmUp& warmUpOf(CodeBlock* codeBlock)
{
    auto& state = warmUps();
    uint64_t now = ++state.fires;
    if (state.map.size() >= std::max(state.pruneAt, warmUpEntriesBeforePruning)) {
        state.map.removeIf([&](auto& entry) {
            return now - entry.value.lastFire > warmUpEntryLifetime;
        });
        state.pruneAt = state.map.size() * 2;
    }
    auto result = state.map.add(codeBlock->unlinkedCodeBlock(), WarmUp { });
    auto& entry = result.iterator->value;
    if (result.isNewEntry && state.compiled.contains(compiledCodeKey(codeBlock)))
        entry.fires = warmUpFires(codeBlock);
    entry.lastFire = now;
    return entry;
}

// Set by the embedder (engine/src/EngineLoop.cpp): brings the running script of the VM to a
// safepoint after the delay, where the embedder calls bl_jsc_jit_sample. Without one (the jsc
// shell) only the fires count.
void (*sampleRequester)(VM&, double seconds);

void requestSample(VM& vm, WarmUps& state)
{
    if (!sampleRequester)
        return;
    // A request whose safepoint never came (the script had ended) is renewed; the clock only at
    // every 8th fire while one waits
    if (state.samplePending && (++state.sampleChecks & 7))
        return;
    auto now = MonotonicTime::now();
    if (state.samplePending && now - state.sampleRequested < sampleInterval * 10)
        return;
    state.samplePending = true;
    state.sampleRequested = now;
    sampleRequester(vm, sampleInterval.seconds());
}

uint32_t compiledFunction(CodeBlock* codeBlock)
{
    auto it = compiledCode().find(codeBlock);
    return it == compiledCode().end() ? 0 : it->value.function;
}

bool isFunctionPrototypeCall(VM& vm, FunctionExecutable* executable)
{
    return executable->isBuiltinFunction() && executable->unlinkedExecutable() == vm.builtinExecutables()->functionPrototypeCallCodeExecutable();
}

// The entry of a callee's CodeBlock with its compiled function, filled now. Not for
// Function.prototype.call, whose calls give way to the call it makes (callInFrame).
CallTarget* fillCallTarget(VM& vm, FunctionExecutable* executable, CodeBlock* codeBlock, uint32_t function, bool isConstruct)
{
    if (isFunctionPrototypeCall(vm, executable))
        return nullptr;
    auto& table = callTargets(vm);
    uintptr_t key = CallTargets::key(executable, isConstruct);
    auto& target = table.slot(key);
    target = { key, table.epoch, codeBlock, function, codeBlock->numParameters(), codeBlock->numCalleeLocals() };
    return &target;
}

// Installs the thread's runtime module (Compiler::compileRuntime): its one instance, whose helpers
// every compiled module imports. 0 when the browser refused it.
EM_JS(int, wasmJITInstallRuntime, (const uint8_t* bytes, uint32_t size, int dump), {
    bytes >>>= 0;
    try {
        const code = HEAPU8.slice(bytes, bytes + size);
        if (dump && typeof require === 'function')
            require('fs').writeFileSync('jit-runtime.wasm', code);
        const instance = new WebAssembly.Instance(new WebAssembly.Module(code), { env: { memory: wasmMemory, table: wasmTable } });
        globalThis.blJitRuntime = instance.exports;
        return 1;
    } catch (e) {
        err('[jit] runtime: ' + e);
        return 0;
    }
});

// Installs compiled code: an instance of the module with the id (compiled from the bytes first when
// `isNew`, then kept in a map of the thread until wasmJITReleaseModule) for the context, with the
// helpers of the thread's runtime, in a slot of the thread's table. 0 when the browser refused the
// module. With `times` (the log of compiles) the ms of the module's compile and of the instance
// go there.
EM_JS(uint32_t, wasmJITInstall, (const uint8_t* bytes, uint32_t size, uint32_t moduleId, int isNew, uint32_t context, int dump, double* times), {
    bytes >>>= 0;
    times >>>= 0;
    try {
        const modules = (globalThis.blJitModules ||= new Map());
        let module = modules.get(moduleId);
        const start = times ? performance.now() : 0;
        if (isNew) {
            const code = HEAPU8.slice(bytes, bytes + size);
            // BL_JIT=3 in node: every new module into the working directory, for wasm-dis
            if (dump && typeof require === 'function')
                require('fs').writeFileSync('jit-' + wasmTable.length + '.wasm', code);
            module = new WebAssembly.Module(code);
            modules.set(moduleId, module);
        }
        const compiled = times ? performance.now() : 0;
        const instance = new WebAssembly.Instance(module, { env: { memory: wasmMemory, table: wasmTable, ctx: context }, rt: globalThis.blJitRuntime });
        // Slots of functions that went away first (tables are per thread, so is this list)
        const free = globalThis.blJitFreeSlots;
        const index = free && free.length ? free.pop() : wasmTable.grow(1);
        wasmTable.set(index, instance.exports.f);
        if (times) {
            HEAPF64[times >> 3] = compiled - start;
            HEAPF64[(times >> 3) + 1] = performance.now() - compiled;
        }
        return index;
    } catch (e) {
        err('[jit] ' + e);
        return 0;
    }
});

// The last CodeBlock of a module went away: V8 collects the module with its last instance
EM_JS(void, wasmJITReleaseModule, (uint32_t moduleId), {
    globalThis.blJitModules.delete(moduleId);
});

// The function's CodeBlock went away: its table slot no longer holds the instance, which V8 then
// collects, and serves the next function
EM_JS(void, wasmJITRelease, (uint32_t index), {
    wasmTable.set(index, null);
    (globalThis.blJitFreeSlots ||= []).push(index);
});

// A module of compiled code and the CodeBlocks of this thread whose compiles wrote its bytes: they
// share it, each with its own instance (Context). The browser's compile of a module is the
// expensive part (V8: Liftoff at the first call, its optimizing compiler in the background, and a
// copy of the module for every instance it would not share), so CodeBlocks of the same code (the
// same script in another frame or document, the builtins of another realm, the CodeBlock that
// replaces one thrown away) compile again only in our compiler, whose bytes find the module here:
// by a hash of the bytes, confirmed by comparing them. A module lives while one of its CodeBlocks
// does (wasmJITForget), and after that among the modules released last, up to a budget of their
// bytes: the next document of a site or code thrown away and compiled again finds it too. V8
// caches modules of the same bytes for as long as it keeps them, Firefox and Safari do not.
struct SharedModule {
    WTF_DEPRECATED_MAKE_STRUCT_FAST_ALLOCATED(SharedModule);
    std::vector<uint8_t> bytes;
    unsigned hash { 0 };
    uint32_t id { 0 };
    unsigned codeBlocks { 0 };
};

// The bytes of the modules without CodeBlocks that stay for the next ones: a few hundred functions
// of a site's bundles; V8 keeps about twice that in machine code
constexpr size_t releasedModuleBytes = 4 << 20;

// Shared modules without CodeBlocks, the oldest first, and their bytes
struct ReleasedModules {
    Vector<SharedModule*> modules;
    size_t bytes { 0 };
};
ReleasedModules& releasedModules()
{
    static thread_local ReleasedModules released;
    return released;
}

// By the hash of the bytes; another module of the same hash is not shared
HashMap<unsigned, std::unique_ptr<SharedModule>, WTF::IntHash<unsigned>, WTF::UnsignedWithZeroKeyHashTraits<unsigned>>& sharedModules()
{
    static thread_local HashMap<unsigned, std::unique_ptr<SharedModule>, WTF::IntHash<unsigned>, WTF::UnsignedWithZeroKeyHashTraits<unsigned>> map;
    return map;
}

unsigned moduleHash(std::span<const uint8_t> bytes)
{
    uint32_t hash = static_cast<uint32_t>(bytes.size());
    size_t words = bytes.size() / 4;
    for (size_t i = 0; i < words; ++i) {
        uint32_t word;
        memcpy(&word, bytes.data() + i * 4, 4);
        hash = std::rotl(hash ^ (word * 0x9e3779b1u), 13) * 5 + 0xe6546b64u;
    }
    for (size_t i = words * 4; i < bytes.size(); ++i)
        hash = (hash ^ bytes[i]) * 0x01000193u;
    // Neither the empty nor the deleted value of the map
    hash ^= hash >> 16;
    return hash == std::numeric_limits<unsigned>::max() || hash == std::numeric_limits<unsigned>::max() - 1 ? 0 : hash;
}

// What a compile took, for the log of compiles (BL_JIT=2): our compiler, the lookup of the module
// of the same bytes (hash and compare), V8's `new WebAssembly.Module` (none when the module was
// there) and `new WebAssembly.Instance` with the table slot
struct CompileCost {
    Seconds compiler;
    Seconds share;
    double hostMilliseconds[2] { };
};

// Installs the bytes for the context (wasmJITInstall) with the module of the same bytes when there
// is one; the table index (0 when the browser refused the module), the module (null when it is
// not shared) and whether it was there. With `cost` (the log of compiles) the times go there.
std::tuple<uint32_t, SharedModule*, bool> installCompiledCode(std::vector<uint8_t>&& bytes, Context* context, CompileCost* cost)
{
    static thread_local uint32_t nextModuleId;
    MonotonicTime start = cost ? MonotonicTime::now() : MonotonicTime();
    unsigned hash = moduleHash(bytes);
    auto& modules = sharedModules();
    auto it = modules.find(hash);
    SharedModule* module = it != modules.end() ? it->value.get() : nullptr;
    bool reused = module && module->bytes == bytes;
    bool shared = reused || !module;
    if (!module || !reused) {
        module = new SharedModule;
        module->bytes = WTF::move(bytes);
        module->hash = hash;
        module->id = ++nextModuleId;
    }
    if (cost)
        cost->share = MonotonicTime::now() - start;
    uint32_t function = wasmJITInstall(module->bytes.data(), module->bytes.size(), module->id, !reused, reinterpret_cast<uintptr_t>(context), level() == 3, cost ? cost->hostMilliseconds : nullptr);
    if (!function) {
        if (!reused) {
            wasmJITReleaseModule(module->id);
            delete module;
        }
        return { 0, nullptr, false };
    }
    if (!shared) {
        // Another module of the same hash: this one serves its CodeBlock alone
        module->codeBlocks = 1;
        return { function, module, false };
    }
    if (!reused)
        modules.add(hash, std::unique_ptr<SharedModule>(module));
    else if (!module->codeBlocks) {
        auto& released = releasedModules();
        released.modules.removeFirst(module);
        released.bytes -= module->bytes.size();
    }
    ++module->codeBlocks;
    return { function, module, reused };
}

// A CodeBlock of the module went away: a shared module stays among the released ones
void releaseModule(SharedModule* module)
{
    if (--module->codeBlocks)
        return;
    auto& modules = sharedModules();
    auto it = modules.find(module->hash);
    if (it == modules.end() || it->value.get() != module) {
        wasmJITReleaseModule(module->id);
        delete module;
        return;
    }
    auto& released = releasedModules();
    released.modules.append(module);
    released.bytes += module->bytes.size();
    while (released.bytes > releasedModuleBytes) {
        auto* oldest = released.modules.first();
        released.modules.removeAt(0);
        released.bytes -= oldest->bytes.size();
        wasmJITReleaseModule(oldest->id);
        modules.remove(oldest->hash);
    }
}

using CompiledFunction = int32_t (*)(CallFrame*, uint32_t block);
using SlowPath = UGPRPair (*)(CallFrame*, const JSInstruction*);

// op_ret of the `this` slot, where compiled code leaves the return value
const JSInstruction* returnInstruction()
{
    static const uint8_t* instruction = [] {
        auto* bytes = new uint8_t[16] { };
        bytes[0] = static_cast<uint8_t>(op_ret);
        bytes[1] = Fits<VirtualRegister, OpcodeSize::Narrow>::convert(virtualRegisterForArgumentIncludingThis(0));
        return bytes;
    }();
    return reinterpret_cast<const JSInstruction*>(instruction);
}

const JSInstruction* instructionAt(const JSInstruction* pc, int offset)
{
    return reinterpret_cast<const JSInstruction*>(reinterpret_cast<const uint8_t*>(pc) + offset);
}

// Instructions the interpreter runs only as a slow path (slowPathOp, llintSlowPathOp in its
// assembly, and some more): compiled code calls the same one
#define BL_JIT_COMMON_SLOW_PATH_OPS(v) \
    v(create_async_generator) v(create_generator) v(create_promise) v(create_rest) \
    v(define_accessor_property) v(define_data_property) v(enumerator_has_own_property) \
    v(get_by_val_with_this) v(is_constructor) \
    v(new_array_with_spread) v(new_async_function_generator) v(new_generator) \
    v(new_promise) v(push_with_scope) v(put_by_id_with_this) v(put_by_val_with_this) v(spread) \
    v(throw_static_error) v(get_prototype_of) v(pow) \
    v(enumerator_in_by_val) v(enumerator_put_by_val)
#define BL_JIT_LLINT_SLOW_PATH_OPS(v) \
    v(create_scoped_arguments) v(del_by_id) v(del_by_val) v(get_by_id_with_this) v(has_private_brand) \
    v(has_private_name) v(has_structure_with_flags) v(new_array_with_size) v(new_async_func) \
    v(new_async_func_exp) v(new_async_generator_func) v(new_async_generator_func_exp) \
    v(new_generator_func) v(new_generator_func_exp) v(new_reg_exp) v(put_getter_by_id) \
    v(put_getter_by_val) v(put_getter_setter_by_id) v(put_setter_by_id) v(put_setter_by_val) \
    v(throw) \
    v(get_private_name) v(put_private_name) v(check_private_brand) v(set_private_brand)

// Compiled code nests on the host's machine stack (every JS call is a WASM call), which is much
// smaller than the JS stack of the C loop and which JSC does not see; V8 stopping it halfway
// leaves the engine broken. Beyond this depth, or with little room left, the interpreter takes
// the calls, which nest only in the JS stack, until JSC's own limit throws a RangeError.
constexpr unsigned maximumDepth = 1000;
thread_local unsigned depth;

// Shallow nesting needs no probe, nor does this much C++ in between (MachineStack.h; set before
// the first code compiles)
thread_local unsigned shallowDepth;
thread_local intptr_t uncountedStack;

// Within one outermost run of compiled code (a script, an event handler): the depth below which
// calls need no probe (the shallow one, or 8 beyond the last one found with room) and the one found
// without room (0: none). Each with the shadow stack pointer there: the C++ that nests between two
// runs of compiled code (getters, a sort's comparator, proxies) does not count as depth, but
// more shadow stack than uncountedStack needs a new probe.
thread_local unsigned trustedDepth;
thread_local uintptr_t trustedStack;
thread_local unsigned crampedDepth;
thread_local uintptr_t crampedStack;

// Room for one more level of compiled code: shallow nesting cannot run out; deeper, within one
// outermost run, depths up to the deepest one with room are trusted and every 8 levels beyond it
// probed, so code that recurses around one depth does not probe on every call
bool roomForCompiledCode()
{
    auto stack = reinterpret_cast<uintptr_t>(currentStackPointer());
    if (!depth) {
        trustedDepth = shallowDepth;
        trustedStack = stack;
        crampedDepth = 0;
        return true;
    }
    if (depth >= maximumDepth)
        return false;
    if (depth < trustedDepth && static_cast<intptr_t>(trustedStack - stack) <= uncountedStack)
        return true;
    if (crampedDepth && depth >= crampedDepth && static_cast<intptr_t>(stack - crampedStack) < uncountedStack)
        return false;
    if (!machineStackHasRoom()) {
        crampedDepth = depth;
        crampedStack = stack;
        return false;
    }
    trustedDepth = std::min(depth + 8, maximumDepth);
    trustedStack = stack;
    return true;
}

// VM entries that compiled code has open through JSC's generic call or construct of a JS function,
// and those of bound functions calling their target (wasmJITGenericEntries, GenericEntry)
thread_local unsigned genericEntries;

// A compiled function returns 0, 1 after an exception, or reenterStatus plus a block: its loops
// return every loopIterationsPerCall iterations and are called again from that block. V8 has no
// on-stack replacement for WebAssembly, a function runs the code it was called with to its end:
// a loop entered once (an obfuscated VM's dispatch, a proof of work) ran in Liftoff, V8's first
// tier, about 2.5x slower than the optimized code that V8 compiles meanwhile in the background
// and that the next call takes.
constexpr int32_t reenterStatus = 2;
constexpr int32_t loopIterationsPerCall = 10000;

// A compiled function returns this at a tail call (op_tail_call, op_tail_call_varargs), the frame's
// bytecode offset at it. The call is made in place of the function's frame, like the interpreter's
// tail calls: the interpreter goes on at that instruction, a compiled caller finishes it with
// finishTailCall. The frame of a strict function that ends in `return f()` is gone before f runs:
// JSC's Function.prototype.call and apply and Reflect.apply (`return this.@apply(...)`) leave no
// frame that a stack walk sees (the incumbent realm of postMessage, Error.stack).
constexpr int32_t tailCallStatus = -1;

// The block a call starts a compiled function at: the work of op_enter and slow_path_enter with
// the constants of its CodeBlock (its frame's CodeBlock slot and the barrier, its variables
// undefined, its scope register from the callee), then block 0. Its callers wrote the rest of the
// frame's header and `this` and the arguments. The interpreter's entries (slow_path_enter, a loop's
// OSR) start at block 0 or a loop's block, op_enter already ran there.
constexpr uint32_t callEntry = UINT32_MAX;

// The call of an op_tail_call that a compiled function returned at, for emitCompiledCallFunction,
// which makes it in WASM for a compiled callee; also of an op_tail_call_varargs whose frame its
// site made (emitVarargsCall), argc 0 at another one
struct PendingTailCall {
    uint32_t calleeTag { 0 };
    uint32_t callee { 0 };
    uint32_t argvBytes { 0 };
    uint32_t argc { 0 };
};
thread_local PendingTailCall pendingTailCall;

int32_t runCompiled(uint32_t function, CallFrame* callFrame, uint32_t block)
{
    ++depth;
    auto compiled = reinterpret_cast<CompiledFunction>(static_cast<uintptr_t>(function));
    auto status = compiled(callFrame, block);
    while (status >= reenterStatus)
        status = compiled(callFrame, status - reenterStatus);
    --depth;
    return status;
}

// Host functions that a call site runs in WASM (Compiler::emitHostIntrinsic) when its callee is
// read by their name (`Math.imul(a, b)`, `s.charCodeAt(i)`, `view.getUint16(i, true)`): hashing
// code and the decoders and VMs of obfuscated scripts call them for nearly every value, each a
// call into C++ like the interpreter's.
// The ones after the DataView getters only where the interpreter's call link saw them
// (linkedHostCall), not by their names.
enum class HostIntrinsic : uint8_t { IMul, CharCodeAt, GetInt8, GetUint8, GetInt16, GetUint16, GetInt32, GetUint32, GetFloat32, GetFloat64,
    FromCharCode, Floor, Abs, Min, Max, Push,
    ObjectKeys, ObjectGetOwnPropertySymbols, ObjectHasOwn, HasOwnProperty, PropertyIsEnumerable, ObjectToString, ArrayIsArray, ArrayConcat };
constexpr ASCIILiteral hostIntrinsicNames[] = { "imul"_s, "charCodeAt"_s, "getInt8"_s, "getUint8"_s, "getInt16"_s, "getUint16"_s,
    "getInt32"_s, "getUint32"_s, "getFloat32"_s, "getFloat64"_s, "fromCharCode"_s, "floor"_s, "abs"_s, "min"_s, "max"_s, "push"_s,
    "keys"_s, "getOwnPropertySymbols"_s, "hasOwn"_s, "hasOwnProperty"_s, "propertyIsEnumerable"_s, "toString"_s, "isArray"_s, "concat"_s };
constexpr size_t hostIntrinsicCount = std::size(hostIntrinsicNames);
constexpr size_t namedHostIntrinsicCount = static_cast<size_t>(HostIntrinsic::FromCharCode);

// The ones that a function of the runtime module computes (emitObjectIntrinsic): what walks over
// objects of many shapes (deepmerge, react-query's keys) calls for every key of every object
constexpr bool isObjectIntrinsic(HostIntrinsic intrinsic) { return intrinsic >= HostIntrinsic::ObjectKeys; }

// A host function that a call site computes: which one, and its NativeExecutable's function, which
// the site compares with its callee's
struct HostCall {
    HostIntrinsic intrinsic;
    uintptr_t function;
};

// Whether the call passes the arguments the site computes the function for (with `this`)
bool hostIntrinsicFits(HostIntrinsic intrinsic, unsigned argumentCountIncludingThis)
{
    unsigned arguments = argumentCountIncludingThis - 1;
    switch (intrinsic) {
    case HostIntrinsic::IMul:
    case HostIntrinsic::Min:
    case HostIntrinsic::Max:
    case HostIntrinsic::ObjectHasOwn:
        return arguments == 2;
    case HostIntrinsic::CharCodeAt:
    case HostIntrinsic::FromCharCode:
    case HostIntrinsic::Floor:
    case HostIntrinsic::Abs:
    case HostIntrinsic::Push:
    case HostIntrinsic::ObjectKeys:
    case HostIntrinsic::ObjectGetOwnPropertySymbols:
    case HostIntrinsic::HasOwnProperty:
    case HostIntrinsic::PropertyIsEnumerable:
    case HostIntrinsic::ArrayIsArray:
    case HostIntrinsic::ArrayConcat:
        return arguments == 1;
    case HostIntrinsic::ObjectToString:
        return true;
    default:
        return arguments == 1 || arguments == 2;
    }
}

// The DataView getters: bytes read, signed, a float
struct DataViewRead {
    unsigned size;
    bool isSigned;
    bool isFloat;
};
constexpr DataViewRead dataViewRead(HostIntrinsic intrinsic)
{
    switch (intrinsic) {
    case HostIntrinsic::GetInt8: return { 1, true, false };
    case HostIntrinsic::GetUint8: return { 1, false, false };
    case HostIntrinsic::GetInt16: return { 2, true, false };
    case HostIntrinsic::GetUint16: return { 2, false, false };
    case HostIntrinsic::GetInt32: return { 4, true, false };
    case HostIntrinsic::GetUint32: return { 4, false, false };
    case HostIntrinsic::GetFloat32: return { 4, true, true };
    case HostIntrinsic::GetFloat64: return { 8, true, true };
    default: return { 0, false, false };
    }
}

// The host function of each, which the site compares with its callee's: static in JSC, so taken
// once from a Math object, the prototypes and constructors of Object, Array and String and a DataView
// prototype of the JIT's own (pages may replace the global ones); 0 when one is missing
uintptr_t hostIntrinsicFunction(JSGlobalObject* globalObject, HostIntrinsic intrinsic)
{
    static const auto functions = [globalObject] {
        std::array<uintptr_t, hostIntrinsicCount> result { };
        VM& vm = globalObject->vm();
        // The compiler runs without collections, also none when these objects are made (a
        // collection they bring about waits for the next allocation)
        DeferGCForAWhile deferGC(vm);
        auto* objectPrototype = globalObject->objectPrototype();
        JSObject* math = MathObject::create(vm, globalObject, MathObject::createStructure(vm, globalObject, objectPrototype));
        auto* stringPrototype = StringPrototype::create(vm, globalObject, StringPrototype::createStructure(vm, globalObject, objectPrototype));
        JSObject* stringConstructor = StringConstructor::create(vm, StringConstructor::createStructure(vm, globalObject, JSValue(globalObject->functionPrototype())), stringPrototype);
        JSObject* array = ArrayPrototype::create(vm, globalObject, ArrayPrototype::createStructure(vm, globalObject, objectPrototype));
        JSObject* arrayConstructor = ArrayConstructor::create(vm, globalObject, ArrayConstructor::createStructure(vm, globalObject, JSValue(globalObject->functionPrototype())), globalObject->arrayPrototype());
        JSObject* object = ObjectPrototype::create(vm, globalObject, ObjectPrototype::createStructure(vm, globalObject, jsNull()));
        JSObject* objectConstructor = ObjectConstructor::create(vm, globalObject, ObjectConstructor::createStructure(vm, globalObject, JSValue(globalObject->functionPrototype())), objectPrototype);
        JSObject* dataView = JSDataViewPrototype::create(vm, globalObject, JSDataViewPrototype::createStructure(vm, globalObject, objectPrototype));
        for (size_t i = 0; i < hostIntrinsicCount; ++i) {
            auto intrinsic = static_cast<HostIntrinsic>(i);
            JSObject* holder = dataView;
            switch (intrinsic) {
            case HostIntrinsic::IMul:
            case HostIntrinsic::Floor:
            case HostIntrinsic::Abs:
            case HostIntrinsic::Min:
            case HostIntrinsic::Max:
                holder = math;
                break;
            case HostIntrinsic::CharCodeAt: holder = stringPrototype; break;
            case HostIntrinsic::FromCharCode: holder = stringConstructor; break;
            case HostIntrinsic::Push:
            case HostIntrinsic::ArrayConcat:
                holder = array;
                break;
            case HostIntrinsic::ArrayIsArray: holder = arrayConstructor; break;
            case HostIntrinsic::ObjectKeys:
            case HostIntrinsic::ObjectGetOwnPropertySymbols:
            case HostIntrinsic::ObjectHasOwn:
                holder = objectConstructor;
                break;
            case HostIntrinsic::HasOwnProperty:
            case HostIntrinsic::PropertyIsEnumerable:
            case HostIntrinsic::ObjectToString:
                holder = object;
                break;
            default: break;
            }
            auto* function = dynamicDowncast<JSFunction>(holder->get(globalObject, Identifier::fromString(vm, hostIntrinsicNames[i])));
            if (function && function->isHostFunction())
                result[i] = reinterpret_cast<uintptr_t>(uncheckedDowncast<NativeExecutable>(function->executable())->function().taggedPtr());
        }
        return result;
    }();
    return functions[static_cast<size_t>(intrinsic)];
}

// The intrinsic a property name stands for at a call with this many arguments (with `this`)
std::optional<HostIntrinsic> hostIntrinsicNamed(const Identifier& name, unsigned argumentCountIncludingThis)
{
    for (size_t i = 0; i < namedHostIntrinsicCount; ++i) {
        if (name.string() != hostIntrinsicNames[i])
            continue;
        auto intrinsic = static_cast<HostIntrinsic>(i);
        return hostIntrinsicFits(intrinsic, argumentCountIncludingThis) ? std::optional { intrinsic } : std::nullopt;
    }
    return std::nullopt;
}

// The interpreter's call link of an op_call, op_call_ignore_result or op_tail_call
CallLinkInfo* callLinkInfoOf(CodeBlock* codeBlock, const JSInstructionStream::Ref& instruction)
{
    switch (instruction->opcodeID()) {
    case op_call: return &instruction->as<OpCall>().metadata(codeBlock).m_callLinkInfo;
    case op_call_ignore_result: return &instruction->as<OpCallIgnoreResult>().metadata(codeBlock).m_callLinkInfo;
    case op_tail_call: return &instruction->as<OpTailCall>().metadata(codeBlock).m_callLinkInfo;
    default: RELEASE_ASSERT_NOT_REACHED();
    }
}

// The host function that a call site's interpreter call link saw as its only callee, when the site
// computes it (s[k](i) of charCodeAt, push and String.fromCharCode through a variable, Math.floor
// read by key): the one whose executable runs the same function (the C loop's executables carry
// no intrinsics). The site compares it with its callee's, which another function a page put in
// its place fails.
std::optional<HostCall> linkedHostCall(JSGlobalObject* globalObject, CallLinkInfo& callLinkInfo, VirtualRegister callee, unsigned argumentCountIncludingThis)
{
    if (callee.isConstant() || callLinkInfo.mode() != CallLinkInfo::Mode::Monomorphic)
        return std::nullopt;
    auto* function = dynamicDowncast<JSFunction>(callLinkInfo.callee());
    if (!function || !function->isHostFunction() || function->inherits<JSBoundFunction>())
        return std::nullopt;
    auto nativeFunction = reinterpret_cast<uintptr_t>(uncheckedDowncast<NativeExecutable>(function->executable())->function().taggedPtr());
    for (size_t i = 0; i < hostIntrinsicCount; ++i) {
        auto intrinsic = static_cast<HostIntrinsic>(i);
        if (hostIntrinsicFunction(globalObject, intrinsic) != nativeFunction)
            continue;
        if (!hostIntrinsicFits(intrinsic, argumentCountIncludingThis))
            return std::nullopt;
        return HostCall { intrinsic, nativeFunction };
    }
    return std::nullopt;
}

// What compiled calls move and check of the C loop's stack (patch 0096)
void* cloopStackPointerAddress(VM& vm)
{
    return reinterpret_cast<char*>(&vm.cloopStack()) + CLoopStack::offsetOfCurrentStackPointer();
}

void* cloopStackLimitAddress(VM& vm)
{
    return reinterpret_cast<char*>(&vm.traps()) + VMTraps::offsetOfStackManager() + StackManager::offsetOfCLoopStackLimit();
}

// A host function's entry, so its next calls skip the generic path. Not for bound functions: all
// of a kind share their executable, and those without arguments of their own give way to the call
// they make (callInFrame).
void cacheHostFunction(VM& vm, JSFunction* function)
{
    if (function->inherits<JSBoundFunction>())
        return;
    auto* executable = uncheckedDowncast<NativeExecutable>(function->executable());
    auto& table = callTargets(vm);
    uintptr_t key = CallTargets::key(executable, false);
    auto& target = table.slot(key);
    target = { };
    target.key = key;
    target.epoch = table.epoch;
    target.hostFunction = executable->function();
}

// The builtin Function.prototype.call (FunctionPrototype.js), which calls its `this` through
// Function.prototype.apply
bool isFunctionPrototypeCall(VM& vm, JSFunction* function)
{
    return !function->isHostFunction() && isFunctionPrototypeCall(vm, function->jsExecutable());
}

// The entry of Function.prototype.call's or a bound function's executable, so the miss path of
// calls from compiled code (compiledCallMiss) makes the call it forwards to in WASM, like
// unwrapForwardingCall. Function.prototype.call is a builtin in JS, linked for every realm;
// compiled code finds it by this entry and not by the builtin's UnlinkedFunctionExecutable,
// which VM::deleteAllCode may make anew at another address.
void cacheForwarding(VM& vm, JSFunction* function, Forwarding forwarding)
{
    auto* table = existingCallTargets(vm);
    if (!table)
        return;
    uintptr_t key = CallTargets::forwardingKey(function->executable());
    auto& target = table->slot(key);
    if (target.key == key && target.epoch == table->epoch)
        return;
    target = { };
    target.key = key;
    target.epoch = table->epoch;
    target.forwarding = forwarding;
}

// The call that Function.prototype.call (fn.call(thisArgument, a, b), which obfuscated code also
// reaches as fn["call"](...)) and bound functions without arguments of their own make, in place
// of theirs: what each of them leaves to a VM entry of the generic call. Moves `this` and the
// arguments in the frame and returns the callee to call instead; unchanged for everything else.
JSValue unwrapForwardingCall(VM& vm, CallFrame* calleeFrame, JSValue callee, unsigned& argumentCount)
{
    auto argument = [&](unsigned index) -> Register& {
        return calleeFrame->uncheckedR(virtualRegisterForArgumentIncludingThis(index));
    };
    // fn.call.call(...) and bound functions of bound functions, a few levels
    for (unsigned level = 0; level < 4 && callee.isCell() && callee.asCell()->type() == JSFunctionType; ++level) {
        auto* function = uncheckedDowncast<JSFunction>(callee.asCell());
        if (auto* bound = dynamicDowncast<JSBoundFunction>(function)) {
            if (bound->boundArgsLength())
                break;
            cacheForwarding(vm, bound, Forwarding::BoundFunction);
            argument(0) = bound->boundThis();
            callee = bound->targetFunction();
            continue;
        }
        if (!isFunctionPrototypeCall(vm, function))
            break;
        // Its `this.@apply(thisArgument, argumentValues)` calls `this` directly (a varargs call);
        // other callees than functions stay with it
        JSValue target = argument(0).jsValue();
        if (!target.isCell() || target.asCell()->type() != JSFunctionType)
            break;
        cacheForwarding(vm, function, Forwarding::FunctionPrototypeCall);
        for (unsigned i = 1; i < argumentCount; ++i)
            argument(i - 1) = argument(i);
        if (argumentCount > 1)
            --argumentCount;
        else
            argument(0) = jsUndefined();
        callee = target;
    }
    return callee;
}

int32_t finishTailCall(CallFrame*);

// Why a call of compiled code takes the general path of callInFrame instead of running its callee
// in WASM: counted at BL_JIT=2 and logged at every power of two from 1024, with the callees not
// compiled yet by UnlinkedCodeBlock (their calls from compiled code and fires so far) and the host
// functions by name
enum class GenericCall : uint8_t { NotCompiled, CompiledMissed, Refused, NotFunction, Host };

struct GenericCallee {
    uint64_t calls { 0 };
    CString name;
};

struct GenericCalls {
    uint64_t counts[5] { };
    uint64_t total { 0 };
    HashMap<UnlinkedCodeBlock*, GenericCallee> callees;
    HashMap<String, uint64_t> hosts;
};

GenericCalls& genericCalls()
{
    static thread_local NeverDestroyed<GenericCalls> calls;
    return calls;
}

void countGenericCall(VM& vm, GenericCall reason, CodeBlock* notCompiled, JSValue callee)
{
    static const char* const names[] = { "callee not compiled", "compiled callee not taken", "nesting or stack refused", "not a JSFunction", "host function" };
    auto& calls = genericCalls();
    calls.counts[static_cast<unsigned>(reason)]++;
    if (notCompiled) {
        auto result = calls.callees.add(notCompiled->unlinkedCodeBlock(), GenericCallee { });
        if (result.isNewEntry)
            result.iterator->value.name = toCString(notCompiled->inferredNameWithHash(), ' ', notCompiled->instructions().size(), 'B');
        result.iterator->value.calls++;
    }
    if (reason == GenericCall::Host)
        calls.hosts.add(uncheckedDowncast<JSFunction>(callee.asCell())->name(vm), 0).iterator->value++;
    uint64_t n = ++calls.total;
    if (n < 1024 || (n & (n - 1)))
        return;
    StringBuilder line;
    line.append("[jit] generic calls "_s, n, ':');
    for (unsigned i = 0; i < std::size(names); ++i) {
        if (calls.counts[i])
            line.append(' ', String::fromLatin1(names[i]), ' ', calls.counts[i]);
    }
    Vector<std::pair<uint64_t, UnlinkedCodeBlock*>> callees;
    for (auto& entry : calls.callees)
        callees.append({ entry.value.calls, entry.key });
    std::ranges::sort(callees, std::greater { }, &std::pair<uint64_t, UnlinkedCodeBlock*>::first);
    line.append("; "_s, callees.size(), " callees not compiled:"_s);
    auto& warm = warmUps().map;
    for (size_t i = 0; i < std::min<size_t>(callees.size(), 20); ++i) {
        line.append(' ', String::fromUTF8(calls.callees.find(callees[i].second)->value.name.data()), ' ', callees[i].first);
        auto it = warm.find(callees[i].second);
        if (it != warm.end())
            line.append(" (fires "_s, it->value.fires, ')');
        line.append(',');
    }
    Vector<std::pair<uint64_t, String>> hosts;
    for (auto& entry : calls.hosts)
        hosts.append({ entry.value, entry.key });
    std::ranges::sort(hosts, std::greater { }, &std::pair<uint64_t, String>::first);
    line.append("; host functions:"_s);
    for (size_t i = 0; i < std::min<size_t>(hosts.size(), 12); ++i)
        line.append(' ', hosts[i].second, ' ', hosts[i].first, ',');
    dataLogLn(line.toString());
}

// The calls from compiled code that went through the general path to a callee before it compiled
// (BL_JIT=2), for the log of compiles
uint64_t genericCallsBeforeCompile(CodeBlock* codeBlock)
{
    auto& callees = genericCalls().callees;
    auto it = callees.find(codeBlock->unlinkedCodeBlock());
    return it == callees.end() ? 0 : it->value.calls;
}

void fireWarmUp(CodeBlock*);

// A call from compiled code that goes through the general path to a callee not compiled yet: every
// compiledCallerCredit()-th such call counts as one more fire of the callee's warm-up (by its
// UnlinkedCodeBlock, like the interpreter's), and the callee compiles at the fire that makes it
// warm, like at the interpreter's. A large function (warmsUpByTime) still compiles by its sampled
// time too, whichever comes first. Returns the callee's compiled function when it compiled now,
// else 0.
uint32_t creditCompiledCaller(CodeBlock* callee)
{
    unsigned credit = compiledCallerCredit();
    if (!credit)
        return 0;
    auto& entry = blockWarmUpOf(callee);
    if (++entry.compiledCallerCalls < credit)
        return 0;
    entry.compiledCallerCalls = 0;
    fireWarmUp(callee);
    return compiledFunction(callee);
}

// A call of an interpreted function in its frame below the caller (callInFrame), like JSC's generic
// call (Interpreter::executeCall), but the VM entry copies `this` and the arguments into the
// callee's frame from where the bytecode put them, instead of from a MarkedArgumentBuffer filled
// from there first. A VM entry like JSC's: the C loop runs the callee in a frame below its entry
// record, which unwinding, stack walks (Error.stack, the incumbent realm) and the GC (GenericEntry)
// see as before. The callee prepared like JSC::call prepares it (its CodeBlock made when it has
// none). Returns the result, empty after an exception. The argument count is within
// Interpreter::maxArguments: a call site's, or one sizeFrameForVarargs checked.
JSValue callInterpreted(VM& vm, ThrowScope& scope, JSObject* callee, const CallData& callData, CallFrame* calleeFrame, unsigned argumentCount)
{
    JSScope* functionScope = callData.js.scope;
    FunctionExecutable* executable = callData.js.functionExecutable;
    JSGlobalObject* calleeGlobalObject = functionScope->realm();
    VMEntryScope entryScope(vm, calleeGlobalObject);
    if (!vm.isSafeToRecurseSoft()) [[unlikely]] {
        throwStackOverflowError(calleeGlobalObject, scope);
        return JSValue();
    }
    if (vm.disallowVMEntryCount) [[unlikely]]
        return VM::checkVMEntryPermission();
    RefPtr<JITCode> jitCode;
    ProtoCallFrame protoCallFrame;
    {
        // The code must not be thrown away before it runs
        DeferTraps deferTraps(vm);
        CodeBlock* codeBlock = nullptr;
        executable->prepareForExecution<FunctionExecutable>(vm, uncheckedDowncast<JSFunction>(callee), functionScope, CodeSpecializationKind::CodeForCall, codeBlock);
        if (scope.exception()) [[unlikely]]
            return JSValue();
        codeBlock->m_shouldAlwaysBeInlined = false;
        jitCode = executable->generatedJITCodeForCall();
        JSValue thisValue = calleeFrame->uncheckedR(virtualRegisterForArgumentIncludingThis(0)).jsValue();
        auto* arguments = reinterpret_cast<EncodedJSValue*>(&calleeFrame->uncheckedR(virtualRegisterForArgumentIncludingThis(1)));
        protoCallFrame.init(codeBlock, calleeGlobalObject, callee, thisValue, nullptr, argumentCount, arguments);
    }
    GenericEntry entry;
    return JSValue::decode(vmEntryToJavaScript(jitCode->addressForCall(), &vm, &protoCallFrame));
}

// Calls the callee in its frame below callFrame, where `this` (new.target for a construct) and
// the arguments already are: a compiled callee directly in that frame, a host function like the
// interpreter calls it, an interpreted function through a VM entry from that frame
// (callInterpreted), everything else through JSC's generic call or construct (constructs, bound
// functions with arguments, proxies, stack overflow). Function.prototype.call and
// bound functions without arguments of their own give way to the call they make. Returns the
// result, empty after an exception.
template<bool isConstruct>
JSValue callInFrame(VM& vm, JSGlobalObject* globalObject, ThrowScope& scope, CallFrame* callFrame, CallFrame* calleeFrame, JSValue callee, unsigned argumentCount)
{
    if constexpr (!isConstruct)
        callee = unwrapForwardingCall(vm, calleeFrame, callee, argumentCount);
    // The header of the callee's frame; a compiled callee's call entry sets its CodeBlock
    auto setUpFrame = [&] {
        calleeFrame->setCallerFrame(callFrame);
        calleeFrame->setReturnPC(nullptr);
        calleeFrame->uncheckedR(VirtualRegister(CallFrameSlot::callee)) = callee;
        calleeFrame->setArgumentCountIncludingThis(argumentCount);
    };

    GenericCall reason = GenericCall::NotFunction;
    CodeBlock* notCompiled = nullptr;
    if (callee.isCell() && callee.asCell()->type() == JSFunctionType)
        reason = GenericCall::Refused;
    if (reason == GenericCall::Refused && vm.isSafeToRecurseSoft() && roomForCompiledCode()) {
        auto* function = uncheckedDowncast<JSFunction>(callee.asCell());
        auto* executable = function->executable();
        auto* cache = cachedCallTarget(vm, executable, isConstruct);
        reason = function->isHostFunction() ? GenericCall::Host : GenericCall::CompiledMissed;
        if (!cache && !function->isHostFunction()) {
            CodeBlock* calleeCodeBlock = function->jsExecutable()->codeBlockFor(isConstruct ? CodeSpecializationKind::CodeForConstruct : CodeSpecializationKind::CodeForCall);
            uint32_t compiled = calleeCodeBlock ? compiledFunction(calleeCodeBlock) : 0;
            if (!compiled && calleeCodeBlock)
                compiled = creditCompiledCaller(calleeCodeBlock);
            if (compiled && !calleeCodeBlock->couldBeTainted())
                cache = fillCallTarget(vm, function->jsExecutable(), calleeCodeBlock, compiled, isConstruct);
            else if (!compiled) {
                reason = GenericCall::NotCompiled;
                notCompiled = calleeCodeBlock;
            }
        }
        if (cache && cache->function) {
            // Too few arguments: like the interpreter's arity fixup, the frame moves down (by a
            // multiple of the stack alignment) and the missing parameters are undefined
            unsigned padding = argumentCount < cache->numParameters ? WTF::roundUpToMultipleOf(stackAlignmentRegisters(), cache->numParameters - argumentCount) : 0;
            auto* shiftedFrame = calleeFrame - padding;
            auto* top = reinterpret_cast<Register*>(shiftedFrame) - cache->numCalleeLocals;
            if (vm.cloopStack().ensureCapacityFor(top)) {
                if (padding) {
                    auto* from = reinterpret_cast<Register*>(calleeFrame);
                    auto* to = reinterpret_cast<Register*>(shiftedFrame);
                    for (unsigned i = 0; i < CallFrame::headerSizeInRegisters + argumentCount; ++i)
                        to[i] = from[i];
                    for (unsigned i = argumentCount; i < cache->numParameters; ++i)
                        shiftedFrame->uncheckedR(virtualRegisterForArgumentIncludingThis(i)) = jsUndefined();
                    calleeFrame = shiftedFrame;
                }
                setUpFrame();
                auto* previous = vm.cloopStack().currentStackPointer();
                vm.cloopStack().setCurrentStackPointer(top);
                auto status = runCompiled(cache->function, calleeFrame, callEntry);
                if (status == tailCallStatus)
                    status = finishTailCall(calleeFrame);
                vm.cloopStack().setCurrentStackPointer(previous);
                vm.topCallFrame = callFrame;
                if (status)
                    return JSValue();
                return calleeFrame->uncheckedR(virtualRegisterForArgumentIncludingThis(0)).jsValue();
            }
        }
    }

    if (logsCompiles())
        countGenericCall(vm, reason, notCompiled, callee);

    MarkedArgumentBuffer arguments;
    auto collectArguments = [&] {
        for (unsigned i = 1; i < argumentCount; ++i)
            arguments.append(calleeFrame->uncheckedR(virtualRegisterForArgumentIncludingThis(i)).jsValue());
        if (arguments.hasOverflowed()) [[unlikely]] {
            throwOutOfMemoryError(globalObject, scope);
            return false;
        }
        return true;
    };
    JSValue thisValue = calleeFrame->uncheckedR(virtualRegisterForArgumentIncludingThis(0)).jsValue();
    if constexpr (isConstruct) {
        auto constructData = JSC::getConstructData(callee);
        if (constructData.type == CallData::Type::None) {
            // The interpreter constructs a host function or an InternalFunction through its native
            // constructor (callHostFunctionAsConstructor), which throws in the callee's realm;
            // other callees throw in the caller's
            JSGlobalObject* errorGlobalObject = globalObject;
            auto* function = dynamicDowncast<JSFunction>(callee);
            if ((function && function->isHostFunction()) || callee.inherits<InternalFunction>())
                errorGlobalObject = asObject(callee)->realm();
            throwException(errorGlobalObject, scope, createNotAConstructorError(errorGlobalObject, callee));
            return JSValue();
        }
        if (!collectArguments())
            return JSValue();
        if (constructData.type != CallData::Type::JS)
            return JSC::construct(globalObject, callee, constructData, arguments, thisValue);
        GenericEntry entry;
        return JSC::construct(globalObject, callee, constructData, arguments, thisValue);
    } else {
        auto callData = JSC::getCallData(callee);
        if (callData.type == CallData::Type::Native && vm.isSafeToRecurseSoft()) {
            // A host function runs in its realm, like the interpreter calls it: also the
            // constructors of another realm's builtins (InternalFunction), whose result objects
            // take their prototypes from it
            JSGlobalObject* calleeGlobalObject = asObject(callee)->realm();
            if (callee.asCell()->type() == JSFunctionType)
                cacheHostFunction(vm, uncheckedDowncast<JSFunction>(callee.asCell()));
            setUpFrame();
            calleeFrame->setCodeBlock(nullptr);
            // The whole frame is in use, its caller and return pc too: a host function that enters
            // the VM again puts its entry frame below
            auto* previous = vm.cloopStack().currentStackPointer();
            vm.cloopStack().setCurrentStackPointer(reinterpret_cast<Register*>(calleeFrame));
            vm.topCallFrame = calleeFrame;
            JSValue result = JSValue::decode(callData.native.function(calleeGlobalObject, calleeFrame));
            vm.cloopStack().setCurrentStackPointer(previous);
            vm.topCallFrame = callFrame;
            return result;
        }
        if (callData.type == CallData::Type::None) {
            throwException(globalObject, scope, createNotAFunctionError(globalObject, callee));
            return JSValue();
        }
        if (callData.type == CallData::Type::JS)
            return callInterpreted(vm, scope, asObject(callee), callData, calleeFrame, argumentCount);
        if (!collectArguments())
            return JSValue();
        return JSC::call(globalObject, callee, callData, thisValue, arguments);
    }
}

// What callTableTarget did: the call, with its result or an exception, or nothing
enum class TableCall : uint8_t { NotMade, Returned, Threw };

// The common case of a call from compiled code, without the tracer and scope of the general path
// (callInFrame): a compiled or host callee in the callee table, enough arguments, shallow nesting,
// room in both stacks. The callee's frame below callFrame holds `this` and the arguments; the
// caller's bytecode offset is set. A compiled callee runs at its call entry, a host function like
// the interpreter calls it. The result is in `result`.
TableCall callTableTarget(VM& vm, CallFrame* callFrame, CallFrame* calleeFrame, JSValue callee, unsigned argumentCount, bool isConstruct, JSValue& result)
{
    if (!callee.isCell() || callee.asCell()->type() != JSFunctionType || depth >= trustedDepth)
        return TableCall::NotMade;
    auto* function = uncheckedDowncast<JSFunction>(callee.asCell());
    auto* cache = cachedCallTarget(vm, function->executable(), isConstruct);
    auto* top = cache ? reinterpret_cast<Register*>(calleeFrame) - cache->numCalleeLocals : nullptr;
    if (!cache || argumentCount < cache->numParameters || top < vm.cloopStackLimit())
        return TableCall::NotMade;
    // The stack check reads the top frame: the one a call or slow path left there may be a frame a
    // tail call replaced, whose header the new frame covers
    vm.topCallFrame = callFrame;
    if (!cache->function && !vm.isSafeToRecurseSoft())
        return TableCall::NotMade;
    calleeFrame->setCallerFrame(callFrame);
    calleeFrame->setReturnPC(nullptr);
    calleeFrame->uncheckedR(VirtualRegister(CallFrameSlot::callee)) = callee;
    calleeFrame->setArgumentCountIncludingThis(argumentCount);
    auto* previous = vm.cloopStack().currentStackPointer();
    if (!cache->function) {
        // The whole frame is in use, its caller and return pc too: a host function that enters
        // the VM again puts its entry frame below
        calleeFrame->setCodeBlock(nullptr);
        auto scope = DECLARE_THROW_SCOPE(vm);
        vm.cloopStack().setCurrentStackPointer(reinterpret_cast<Register*>(calleeFrame));
        vm.topCallFrame = calleeFrame;
        result = JSValue::decode(cache->hostFunction(function->realm(), calleeFrame));
        vm.cloopStack().setCurrentStackPointer(previous);
        vm.topCallFrame = callFrame;
        return scope.exception() ? TableCall::Threw : TableCall::Returned;
    }
    vm.cloopStack().setCurrentStackPointer(top);
    auto status = runCompiled(cache->function, calleeFrame, callEntry);
    if (status == tailCallStatus)
        status = finishTailCall(calleeFrame);
    vm.cloopStack().setCurrentStackPointer(previous);
    vm.topCallFrame = callFrame;
    if (status)
        return TableCall::Threw;
    result = calleeFrame->uncheckedR(virtualRegisterForArgumentIncludingThis(0)).jsValue();
    return TableCall::Returned;
}

// A call from compiled code (op_call, op_call_ignore_result, op_construct, op_super_construct),
// with the signature of a slow path: in the frame the bytecode prepared (argv slots below
// callFrame).
template<typename Bytecode>
UGPRPair callFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc)
{
    constexpr bool isConstruct = std::is_same_v<Bytecode, OpConstruct> || std::is_same_v<Bytecode, OpSuperConstruct>;
    auto bytecode = pc->as<Bytecode>();

    // The common case first (also the callee Function.prototype.call or a bound function calls)
    VM& vm = callFrame->codeBlock()->vm();
    CallFrame* calleeFrame = callFrame - bytecode.m_argv;
    JSValue callee = callFrame->r(bytecode.m_callee).jsValue();
    unsigned argumentCount = bytecode.m_argc;
    if constexpr (!isConstruct)
        callee = unwrapForwardingCall(vm, calleeFrame, callee, argumentCount);
    callFrame->setCurrentVPC(pc);
    JSValue result;
    switch (callTableTarget(vm, callFrame, calleeFrame, callee, argumentCount, isConstruct, result)) {
    case TableCall::Threw:
        return encodeResult(exceptionInstructions(), callFrame);
    case TableCall::Returned:
        if constexpr (requires { bytecode.m_dst; })
            callFrame->uncheckedR(bytecode.m_dst) = result;
        return encodeResult(pc, callFrame);
    case TableCall::NotMade:
        break;
    }

    SlowPathFrameTracer tracer(vm, callFrame);
    auto scope = DECLARE_THROW_SCOPE(vm);
    result = callInFrame<isConstruct>(vm, callFrame->codeBlock()->globalObject(), scope, callFrame, calleeFrame, callee, argumentCount);
    if (scope.exception()) [[unlikely]]
        return encodeResult(exceptionInstructions(), callFrame);
    if constexpr (requires { bytecode.m_dst; })
        callFrame->uncheckedR(bytecode.m_dst) = result;
    return encodeResult(pc, callFrame);
}

// The tail call a compiled function returned at (tailCallStatus), for its compiled caller, like the
// interpreter's op_tail_call and op_tail_call_varargs: the callee and its arguments in a frame
// below the function's registers, checked to be callable while the function is still on the stack,
// then the frame moves into the function's place (prepareForTailCall: it ends where the function's
// arguments ended) and the callee is called from the function's caller, which finds the result in
// the `this` slot of the function's frame. Runs with the stack pointer below the function's
// registers; counts as a level of nesting, so a chain of tail calls stays within the depth of
// compiled code (beyond it the interpreter makes them). Returns 0, or 1 after an exception.
int32_t finishTailCall(CallFrame* frame)
{
    CodeBlock* codeBlock = frame->codeBlock();
    VM& vm = codeBlock->vm();
    JSGlobalObject* globalObject = codeBlock->globalObject();
    CallFrame* caller = frame->callerFrame();
    const JSInstruction* pc = frame->currentVPC();
    SlowPathFrameTracer tracer(vm, frame);
    auto scope = DECLARE_THROW_SCOPE(vm);
    auto* previous = vm.cloopStack().currentStackPointer();
    auto exception = [&] {
        vm.cloopStack().setCurrentStackPointer(previous);
        return 1;
    };

    CallFrame* calleeFrame;
    unsigned argumentCount;
    VirtualRegister calleeRegister;
    if (pc->is<OpTailCall>()) {
        auto bytecode = pc->as<OpTailCall>();
        calleeFrame = frame - bytecode.m_argv;
        argumentCount = bytecode.m_argc;
        calleeRegister = bytecode.m_callee;
    } else {
        auto bytecode = pc->as<OpTailCallVarargs>();
        JSValue source = frame->r(bytecode.m_arguments).jsValue();
        unsigned usedSlots = -bytecode.m_firstFree.offset();
        unsigned length = sizeFrameForVarargs(globalObject, frame, vm, source, usedSlots, bytecode.m_firstVarArg);
        if (scope.exception())
            return exception();
        calleeFrame = calleeFrameForVarargs(frame, usedSlots, length + 1);
        vm.cloopStack().setCurrentStackPointer(reinterpret_cast<Register*>(calleeFrame));
        setupVarargsFrameAndSetThis(globalObject, frame, calleeFrame, frame->r(bytecode.m_thisValue).jsValue(), source, bytecode.m_firstVarArg, length);
        if (scope.exception())
            return exception();
        argumentCount = length + 1;
        calleeRegister = bytecode.m_callee;
    }
    JSValue callee = frame->r(calleeRegister).jsValue();
    if (!callee.isCell() || callee.asCell()->type() != JSFunctionType) {
        if (JSC::getCallData(callee).type == CallData::Type::None) {
            throwException(globalObject, scope, createNotAFunctionError(globalObject, callee));
            return exception();
        }
    }

    unsigned alignment = stackAlignmentRegisters();
    unsigned frameSize = WTF::roundUpToMultipleOf(alignment, CallFrame::headerSizeInRegisters + std::max<unsigned>(frame->argumentCountIncludingThis(), codeBlock->numParameters()));
    unsigned calleeFrameSize = WTF::roundUpToMultipleOf(alignment, CallFrame::headerSizeInRegisters + argumentCount);
    auto* tailFrame = reinterpret_cast<CallFrame*>(reinterpret_cast<Register*>(frame) + frameSize - calleeFrameSize);
    memmove(&tailFrame->uncheckedR(virtualRegisterForArgumentIncludingThis(0)), &calleeFrame->uncheckedR(virtualRegisterForArgumentIncludingThis(0)), argumentCount * sizeof(Register));

    vm.topCallFrame = caller;
    ++depth;
    JSValue result = callInFrame<false>(vm, globalObject, scope, caller, tailFrame, callee, argumentCount);
    --depth;
    vm.cloopStack().setCurrentStackPointer(previous);
    vm.topCallFrame = caller;
    if (scope.exception())
        return 1;
    frame->uncheckedR(virtualRegisterForArgumentIncludingThis(0)) = result;
    return 0;
}

// finishTailCall for the function of emitCompiledCall, with the signature of a slow path
UGPRPair tailCallFromCompiledCode(CallFrame* frame, const JSInstruction*)
{
    return encodeResult(finishTailCall(frame) ? exceptionInstructions() : returnInstruction(), frame);
}

// A host function in the frame that a tail call moved into place (emitCompiledCallFunction), called
// like callFromCompiledCode calls one; the result in the frame's `this` slot
UGPRPair hostTailCallFromCompiledCode(CallFrame* frame, const JSInstruction*)
{
    auto* function = uncheckedDowncast<JSFunction>(frame->jsCallee());
    VM& vm = function->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    CallFrame* caller = frame->callerFrame();
    // The stack check reads the top frame: the tail call's frame, the caller's frame it replaced
    // may be overwritten (its code block slot by this frame's header)
    vm.topCallFrame = frame;
    if (!vm.isSafeToRecurseSoft()) [[unlikely]] {
        // Through JSC's generic call, which throws the RangeError
        JSValue result = callInFrame<false>(vm, caller->codeBlock()->globalObject(), scope, caller, frame, function, frame->argumentCountIncludingThis());
        if (scope.exception())
            return encodeResult(exceptionInstructions(), frame);
        frame->uncheckedR(virtualRegisterForArgumentIncludingThis(0)) = result;
        return encodeResult(returnInstruction(), frame);
    }
    auto* previous = vm.cloopStack().currentStackPointer();
    vm.cloopStack().setCurrentStackPointer(reinterpret_cast<Register*>(frame));
    vm.topCallFrame = frame;
    auto hostFunction = uncheckedDowncast<NativeExecutable>(function->executable())->function();
    JSValue result = JSValue::decode(hostFunction(function->realm(), frame));
    vm.cloopStack().setCurrentStackPointer(previous);
    vm.topCallFrame = caller;
    if (scope.exception()) [[unlikely]]
        return encodeResult(exceptionInstructions(), frame);
    frame->uncheckedR(virtualRegisterForArgumentIncludingThis(0)) = result;
    return encodeResult(returnInstruction(), frame);
}

// op_call_varargs, op_construct_varargs, op_super_construct_varargs
// (f.apply(this, arguments), new F(...args)): like the interpreter, a frame below the caller's
// registers in use with the arguments of the array-like (the stack pointer covers it while they
// load), then the call in that frame: a call of a compiled or host callee in the callee table like
// other calls of compiled code make it, everything else through callInFrame
template<typename Bytecode>
UGPRPair callVarargsFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc)
{
    constexpr bool isConstruct = std::is_same_v<Bytecode, OpConstructVarargs> || std::is_same_v<Bytecode, OpSuperConstructVarargs>;
    auto bytecode = pc->as<Bytecode>();
    CodeBlock* codeBlock = callFrame->codeBlock();
    VM& vm = codeBlock->vm();
    JSGlobalObject* globalObject = codeBlock->globalObject();
    SlowPathFrameTracer tracer(vm, callFrame);
    callFrame->setCurrentVPC(pc);
    auto scope = DECLARE_THROW_SCOPE(vm);

    JSValue source = callFrame->r(bytecode.m_arguments).jsValue();
    unsigned usedSlots = -bytecode.m_firstFree.offset();
    unsigned length = sizeFrameForVarargs(globalObject, callFrame, vm, source, usedSlots, bytecode.m_firstVarArg);
    if (scope.exception())
        return encodeResult(exceptionInstructions(), callFrame);
    CallFrame* calleeFrame = calleeFrameForVarargs(callFrame, usedSlots, length + 1);
    auto* previous = vm.cloopStack().currentStackPointer();
    vm.cloopStack().setCurrentStackPointer(reinterpret_cast<Register*>(calleeFrame));
    setupVarargsFrameAndSetThis(globalObject, callFrame, calleeFrame, callFrame->r(bytecode.m_thisValue).jsValue(), source, bytecode.m_firstVarArg, length);
    JSValue result;
    if (!scope.exception()) {
        JSValue callee = callFrame->r(bytecode.m_callee).jsValue();
        auto call = isConstruct ? TableCall::NotMade : callTableTarget(vm, callFrame, calleeFrame, callee, length + 1, false, result);
        if (call == TableCall::NotMade)
            result = callInFrame<isConstruct>(vm, globalObject, scope, callFrame, calleeFrame, callee, length + 1);
    }
    vm.cloopStack().setCurrentStackPointer(previous);
    if (scope.exception())
        return encodeResult(exceptionInstructions(), callFrame);
    callFrame->uncheckedR(bytecode.m_dst) = result;
    return encodeResult(pc, callFrame);
}

// op_iterator_open, op_iterator_next (for of): the interpreter's fast modes (arrays, maps, sets,
// strings) through its slow paths, else the iteration protocol through JSC's generic call
using IteratorFastPath = UGPRPair (*)(CallFrame*, const JSInstruction*);

IteratorFastPath byWidth(const JSInstruction* pc, IteratorFastPath narrow, IteratorFastPath wide16, IteratorFastPath wide32)
{
    switch (pc->width()) {
    case OpcodeSize::Narrow: return narrow;
    case OpcodeSize::Wide16: return wide16;
    case OpcodeSize::Wide32: return wide32;
    }
    RELEASE_ASSERT_NOT_REACHED();
}

// The iteration mode of an iterator fast path's result, or nullopt after an exception
std::optional<IterationMode> iterationMode(UGPRPair result)
{
    const void* next;
    const void* mode;
    decodeResult(result, next, mode);
    if (!next || next == exceptionInstructions())
        return std::nullopt;
    return static_cast<IterationMode>(reinterpret_cast<uintptr_t>(mode));
}

UGPRPair iteratorOpenFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc)
{
    auto bytecode = pc->as<OpIteratorOpen>();
    CodeBlock* codeBlock = callFrame->codeBlock();
    VM& vm = codeBlock->vm();
    JSGlobalObject* globalObject = codeBlock->globalObject();
    auto exception = [&] { return encodeResult(exceptionInstructions(), callFrame); };
    auto mode = iterationMode(byWidth(pc, iterator_open_try_fast_narrow, iterator_open_try_fast_wide16, iterator_open_try_fast_wide32)(callFrame, pc));
    if (!mode)
        return exception();
    if (*mode != IterationMode::Generic)
        return encodeResult(pc, callFrame);

    SlowPathFrameTracer tracer(vm, callFrame);
    callFrame->setCurrentVPC(pc);
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue symbolIterator = callFrame->r(bytecode.m_symbolIterator).jsValue();
    JSValue iterable = callFrame->r(bytecode.m_iterable).jsValue();
    auto callData = JSC::getCallData(symbolIterator);
    if (callData.type == CallData::Type::None) {
        throwException(globalObject, scope, createNotAFunctionError(globalObject, symbolIterator));
        return exception();
    }
    JSValue iterator = JSC::call(globalObject, symbolIterator, callData, iterable, ArgList());
    if (scope.exception())
        return exception();
    if (!iterator.isObject()) {
        throwException(globalObject, scope, createTypeError(globalObject, "Iterator result interface is not an object."_s));
        return exception();
    }
    callFrame->uncheckedR(bytecode.m_iterator) = iterator;
    JSValue next = iterator.get(globalObject, vm.propertyNames->next);
    if (scope.exception())
        return exception();
    callFrame->uncheckedR(bytecode.m_next) = next;
    return encodeResult(pc, callFrame);
}

UGPRPair iteratorNextFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc)
{
    auto bytecode = pc->as<OpIteratorNext>();
    CodeBlock* codeBlock = callFrame->codeBlock();
    VM& vm = codeBlock->vm();
    JSGlobalObject* globalObject = codeBlock->globalObject();
    auto exception = [&] { return encodeResult(exceptionInstructions(), callFrame); };
    JSValue next = callFrame->r(bytecode.m_next).jsValue();
    if (next.isCell() && next.asCell()->type() == SentinelType) {
        if (!iterationMode(byWidth(pc, iterator_next_try_fast_narrow, iterator_next_try_fast_wide16, iterator_next_try_fast_wide32)(callFrame, pc)))
            return exception();
        return encodeResult(pc, callFrame);
    }

    SlowPathFrameTracer tracer(vm, callFrame);
    callFrame->setCurrentVPC(pc);
    auto scope = DECLARE_THROW_SCOPE(vm);
    JSValue iterator = callFrame->r(bytecode.m_iterator).jsValue();
    auto callData = JSC::getCallData(next);
    if (callData.type == CallData::Type::None) {
        throwException(globalObject, scope, createNotAFunctionError(globalObject, next));
        return exception();
    }
    JSValue result = JSC::call(globalObject, next, callData, iterator, ArgList());
    if (scope.exception())
        return exception();
    if (!result.isObject()) {
        throwException(globalObject, scope, createTypeError(globalObject, "Iterator result interface is not an object."_s));
        return exception();
    }
    JSValue done = result.get(globalObject, vm.propertyNames->done);
    if (scope.exception())
        return exception();
    callFrame->uncheckedR(bytecode.m_done) = done;
    if (!done.toBoolean(globalObject)) {
        JSValue value = result.get(globalObject, vm.propertyNames->value);
        if (scope.exception())
            return exception();
        callFrame->uncheckedR(bytecode.m_value) = value;
    }
    return encodeResult(pc, callFrame);
}

// Reads and writes with a string or symbol key (o[key], an obfuscated VM's handlers for every
// property access of its program) go through JSC's megamorphic cache of the VM, like in JSC's own
// JITs: entries by structure and key, for an own or prototype data property, its absence, a
// replacement and a transition without a new butterfly. Its epoch moves at every GC and every
// change of a prototype chain (VM::invalidateStructureChainIntegrity), which empties it. Compiled
// code looks it up in WASM (emitKeyedLoadFunction, emitKeyedStoreFunction), these fill it.

// Names JSC's megamorphic caches take (canUseMegamorphicGetById and canUseMegamorphicPutById of
// InlineCacheCompiler.h, which needs ENABLE(JIT)): no index, and for reads none of the names that
// functions, arrays and strings answer themselves; a typed array's `length` is its prototype's
// getter like any other
bool keyedReadIsCacheable(VM& vm, JSObject* base, UniquedStringImpl* uid)
{
    if (uid == vm.propertyNames->length.impl())
        return isTypedView(base->type());
    return !parseIndex(PropertyName(uid)) && uid != vm.propertyNames->name.impl()
        && uid != vm.propertyNames->prototype.impl() && uid != vm.propertyNames->underscoreProto.impl();
}

bool keyedWriteIsCacheable(VM& vm, UniquedStringImpl* uid)
{
    return !parseIndex(PropertyName(uid)) && uid != vm.propertyNames->underscoreProto.impl();
}

template<typename Entry>
Entry* megamorphicEntry(MegamorphicCache& cache, ptrdiff_t entriesOffset, uint32_t index)
{
    return reinterpret_cast<Entry*>(reinterpret_cast<uint8_t*>(&cache) + entriesOffset) + index;
}

uint16_t megamorphicEpoch(MegamorphicCache& cache)
{
    return *reinterpret_cast<uint16_t*>(reinterpret_cast<uint8_t*>(&cache) + MegamorphicCache::offsetOfEpoch());
}

// The current load entry of the structure and key, or null (the lookup of JSC's JITs, which
// read the cache at its offsets too)
MegamorphicCache::LoadEntry* findLoadEntry(MegamorphicCache& cache, StructureID structureID, UniquedStringImpl* uid)
{
    using Entry = MegamorphicCache::LoadEntry;
    uint16_t epoch = megamorphicEpoch(cache);
    auto* entry = megamorphicEntry<Entry>(cache, MegamorphicCache::offsetOfLoadCachePrimaryEntries(), MegamorphicCache::primaryHash(structureID, uid) & MegamorphicCache::loadCachePrimaryMask);
    if (entry->m_structureID == structureID && entry->m_uid.get() == uid)
        return entry->m_epoch == epoch ? entry : nullptr;
    entry = megamorphicEntry<Entry>(cache, MegamorphicCache::offsetOfLoadCacheSecondaryEntries(), MegamorphicCache::secondaryHash(structureID, uid) & MegamorphicCache::loadCacheSecondaryMask);
    if (entry->m_structureID == structureID && entry->m_uid.get() == uid && entry->m_epoch == epoch)
        return entry;
    return nullptr;
}

GetterSetter* asGetterSetter(JSValue value)
{
    return value.isCell() && value.asCell()->type() == GetterSetterType ? uncheckedDowncast<GetterSetter>(value.asCell()) : nullptr;
}

// The getter of a DOM attribute (or another host accessor) of a prototype or of the object itself
CustomGetterSetter* asCustomGetter(JSValue value)
{
    return value.isCell() && value.asCell()->type() == CustomGetterSetterType ? uncheckedDowncast<CustomGetterSetter>(value.asCell()) : nullptr;
}

// Like PropertySlot::customGetter of a CustomAccessor for an object whose class getMegamorphic
// checked when it cached the getter (its structure decides it): the holder's realm, no JS frame
JSValue callCustomGetter(CustomGetterSetter* custom, JSObject* holder, JSObject* object, UniquedStringImpl* uid)
{
    return JSValue::decode(custom->getter()(holder->realm(), JSValue::encode(object), uid));
}

// The frame above the caller's registers for a call that a helper of compiled code makes
// (callAboveRegisters), nullptr without room for it
CallFrame* frameAboveRegisters(VM& vm, CallFrame* callFrame, unsigned argumentCount)
{
    auto* calleeFrame = reinterpret_cast<CallFrame*>(reinterpret_cast<uint8_t*>(callFrame) - getterFrameDistance(callFrame->codeBlock(), argumentCount));
    return vm.cloopStack().ensureCapacityFor(reinterpret_cast<Register*>(calleeFrame)) ? calleeFrame : nullptr;
}

// A call that a helper of compiled code makes for a getter or a proxy's trap: in a frame above the
// caller's registers (frameAboveRegisters), so a compiled callee runs directly and a host function
// (a typed array's `length`) like the interpreter calls it, either from the callee table like
// other calls of compiled code (callTableTarget) or through callInFrame. JSC's generic call made a
// VM entry for each, about 200 ns in the jsc shell. Empty after an exception.
JSValue callAboveRegisters(VM& vm, JSGlobalObject* globalObject, ThrowScope& scope, CallFrame* callFrame, CallFrame* calleeFrame, JSValue callee, std::initializer_list<JSValue> thisAndArguments)
{
    // The callee's frame is in use from here on: below the stack pointer, an allocation (also of
    // the compile that callInFrame may start) would clear it (CLoopStack::sanitizeStack)
    auto* previous = vm.cloopStack().currentStackPointer();
    vm.cloopStack().setCurrentStackPointer(std::min(previous, static_cast<void*>(calleeFrame)));
    unsigned argumentCount = 0;
    for (JSValue argument : thisAndArguments)
        calleeFrame->uncheckedR(virtualRegisterForArgumentIncludingThis(argumentCount++)) = argument;
    // A typed array's `length` that an obfuscated VM reads by key made about 90 % of the calls
    // through callInFrame in Turnstile's challenge
    JSValue result;
    switch (callTableTarget(vm, callFrame, calleeFrame, callee, argumentCount, false, result)) {
    case TableCall::Returned:
        break;
    case TableCall::Threw:
        result = JSValue();
        break;
    case TableCall::NotMade:
        result = callInFrame<false>(vm, globalObject, scope, callFrame, calleeFrame, callee, argumentCount);
        break;
    }
    vm.cloopStack().setCurrentStackPointer(previous);
    return result;
}

JSValue callGetterFromCompiledCode(VM& vm, JSGlobalObject* globalObject, ThrowScope& scope, CallFrame* callFrame, GetterSetter* getterSetter, JSValue thisValue)
{
    CallFrame* calleeFrame = frameAboveRegisters(vm, callFrame, 1);
    if (!calleeFrame) [[unlikely]]
        RELEASE_AND_RETURN(scope, getterSetter->callGetter(globalObject, thisValue));
    return callAboveRegisters(vm, globalObject, scope, callFrame, calleeFrame, getterSetter->getter(), { thisValue });
}

// The property of an access to a proxy: a name or an index, and its JS value where the site has it
struct ProxyKey {
    UniquedStringImpl* uid { nullptr };
    unsigned index { 0 };
    JSValue value { };

    Identifier name(VM& vm) const { return uid ? Identifier::fromUid(vm, uid) : Identifier::from(vm, index); }
    JSValue toValue(VM& vm) const
    {
        if (value)
            return value;
        if (!uid)
            return vm.numericStrings.addJSString(vm, static_cast<int>(index));
        if (uid->isSymbol())
            return identifierToSafePublicJSValue(vm, name(vm));
        auto& names = callTargets(vm).proxyNames;
        auto& cached = names[uid->existingHash() % names.size()];
        if (!cached || cached->getValueImpl() != uid)
            cached = jsString(vm, name(vm).string());
        return cached;
    }
    bool isPrivateName() const { return uid && PropertyName(uid).isPrivateName(); }
};

ProxyObject* asProxy(JSObject* object)
{
    return object->type() == ProxyObjectType ? uncheckedDowncast<ProxyObject>(object) : nullptr;
}

enum class MegamorphicWalk : uint8_t { Get, Cache, CacheGetters, Primitive };

JSValue getMegamorphic(VM&, JSGlobalObject*, CallFrame*, JSObject*, UniquedStringImpl*, MegamorphicWalk = MegamorphicWalk::Get);

// A trap of a proxy's handler, null without one. ProxyObject remembers in each proxy where a plain
// object keeps its traps. Vue 3's handlers are instances of classes and each reactive object is a
// proxy of its own, so ask the VM's megamorphic cache by the handler's structure first.
JSObject* proxyTrap(VM& vm, JSGlobalObject* globalObject, CallFrame* callFrame, ProxyObject* proxy, JSObject* handler, const Identifier& name, ProxyObject::HandlerTrap trap)
{
    auto scope = DECLARE_THROW_SCOPE(vm);
    bool cacheable = handler->type() == FinalObjectType && handler->structure()->propertyAccessesAreCacheable();
    if (cacheable) {
        if (auto* entry = findLoadEntry(vm.ensureMegamorphicCache(), handler->structureID(), name.impl())) {
            JSCell* holder = entry->m_holder;
            if (!holder)
                return nullptr;
            JSValue value = asObject(holder == JSCell::seenMultipleCalleeObjects() ? handler : holder)->getDirect(entry->m_offset);
            if (value.isCell() && value.asCell()->type() == JSFunctionType)
                return asObject(value);
            cacheable = false;
        }
    }
    CallData callData;
    JSObject* result = proxy->getHandlerTrap(globalObject, handler, callData, name, trap);
    RETURN_IF_EXCEPTION(scope, nullptr);
    if (cacheable)
        getMegamorphic(vm, globalObject, callFrame, handler, name.impl(), MegamorphicWalk::Cache);
    return result;
}

// A read of a proxy from compiled code like ProxyObject's performProxyGet, whose generic call of
// the trap made a VM entry (every property a Vue component reads goes through one). Nothing when
// the interpreter's slow path has to do it (a revoked proxy, no room in a stack), before anything
// of the page ran; empty after an exception.
std::optional<JSValue> getFromProxy(VM& vm, JSGlobalObject* globalObject, ThrowScope& scope, CallFrame* callFrame, ProxyObject* proxy, const ProxyKey& key)
{
    JSValue handler = proxy->handler();
    CallFrame* calleeFrame = frameAboveRegisters(vm, callFrame, 4);
    if (!handler.isObject() || !calleeFrame || key.isPrivateName() || !vm.isSafeToRecurseSoft()) [[unlikely]]
        return std::nullopt;
    JSObject* target = proxy->target();
    JSObject* trap = proxyTrap(vm, globalObject, callFrame, proxy, asObject(handler), vm.propertyNames->get, ProxyObject::HandlerTrap::Get);
    RETURN_IF_EXCEPTION(scope, JSValue());
    if (!trap) {
        PropertySlot slot(proxy, PropertySlot::InternalMethodType::Get);
        Identifier name = key.name(vm);
        bool found = target->getPropertySlot(globalObject, name, slot);
        RETURN_IF_EXCEPTION(scope, JSValue());
        if (found)
            RELEASE_AND_RETURN(scope, slot.getValue(globalObject, name));
        return jsUndefined();
    }
    JSValue result = callAboveRegisters(vm, globalObject, scope, callFrame, calleeFrame, trap, { handler, target, key.toValue(vm), proxy });
    RETURN_IF_EXCEPTION(scope, JSValue());
    if (target->structure()->hasNonConfigurableReadOnlyOrGetterSetterProperties()) [[unlikely]] {
        ProxyObject::validateGetTrapResult(globalObject, result, target, key.name(vm));
        RETURN_IF_EXCEPTION(scope, JSValue());
    }
    return result;
}

// `key in proxy` from compiled code like ProxyObject's performHasProperty, as getFromProxy reads
std::optional<bool> hasInProxy(VM& vm, JSGlobalObject* globalObject, ThrowScope& scope, CallFrame* callFrame, ProxyObject* proxy, const ProxyKey& key)
{
    JSValue handler = proxy->handler();
    CallFrame* calleeFrame = frameAboveRegisters(vm, callFrame, 3);
    if (!handler.isObject() || !calleeFrame || key.isPrivateName() || !vm.isSafeToRecurseSoft()) [[unlikely]]
        return std::nullopt;
    JSObject* target = proxy->target();
    JSObject* trap = proxyTrap(vm, globalObject, callFrame, proxy, asObject(handler), vm.propertyNames->has, ProxyObject::HandlerTrap::Has);
    RETURN_IF_EXCEPTION(scope, false);
    if (!trap)
        RELEASE_AND_RETURN(scope, target->hasProperty(globalObject, key.name(vm)));
    JSValue result = callAboveRegisters(vm, globalObject, scope, callFrame, calleeFrame, trap, { handler, target, key.toValue(vm) });
    RETURN_IF_EXCEPTION(scope, false);
    bool found = result.toBoolean(globalObject);
    RETURN_IF_EXCEPTION(scope, false);
    if (!found && target->structure()->isNonExtensibleOrHasNonConfigurableProperties()) [[unlikely]] {
        ProxyObject::validateNegativeHasTrapResult(globalObject, target, key.name(vm));
        RETURN_IF_EXCEPTION(scope, false);
    }
    return found;
}

// A write to a proxy from compiled code like ProxyObject's performPut, as getFromProxy reads:
// false when the interpreter's slow path has to do it
bool putToProxy(VM& vm, JSGlobalObject* globalObject, ThrowScope& scope, CallFrame* callFrame, ProxyObject* proxy, const ProxyKey& key, JSValue value, bool isStrict)
{
    JSValue handler = proxy->handler();
    CallFrame* calleeFrame = frameAboveRegisters(vm, callFrame, 5);
    if (!handler.isObject() || !calleeFrame || key.isPrivateName() || !vm.isSafeToRecurseSoft()) [[unlikely]]
        return false;
    JSObject* trap = proxyTrap(vm, globalObject, callFrame, proxy, asObject(handler), vm.propertyNames->set, ProxyObject::HandlerTrap::Set);
    RETURN_IF_EXCEPTION(scope, true);
    JSObject* target = proxy->target();
    if (!trap) {
        PutPropertySlot slot(proxy, isStrict);
        scope.release();
        target->methodTable()->put(target, globalObject, key.name(vm), value, slot);
        return true;
    }
    JSValue result = callAboveRegisters(vm, globalObject, scope, callFrame, calleeFrame, trap, { handler, target, key.toValue(vm), value, proxy });
    RETURN_IF_EXCEPTION(scope, true);
    bool succeeded = result.toBoolean(globalObject);
    RETURN_IF_EXCEPTION(scope, true);
    if (!succeeded) {
        if (isStrict)
            throwTypeError(globalObject, scope, makeString("Proxy object's 'set' trap returned falsy value for property '"_s, StringView(key.name(vm).impl()), '\''));
        return true;
    }
    if (target->structure()->hasNonConfigurableReadOnlyOrGetterSetterProperties()) [[unlikely]] {
        scope.release();
        ProxyObject::validatePositiveSetTrapResult(globalObject, target, key.name(vm), value);
    }
    return true;
}

// A read through a current entry of the megamorphic cache: the property's value, its getter's
// result, or undefined for an absent one; nullopt without an entry. Empty after an exception.
std::optional<JSValue> readMegamorphicEntry(VM& vm, JSGlobalObject* globalObject, ThrowScope& scope, CallFrame* callFrame, JSObject* object, UniquedStringImpl* uid)
{
    auto* entry = findLoadEntry(vm.ensureMegamorphicCache(), object->structureID(), uid);
    if (!entry)
        return std::nullopt;
    JSCell* holder = entry->m_holder;
    if (!holder)
        return jsUndefined();
    JSObject* owner = asObject(holder == JSCell::seenMultipleCalleeObjects() ? object : holder);
    JSValue value = owner->getDirect(entry->m_offset);
    if (auto* getterSetter = asGetterSetter(value))
        return callGetterFromCompiledCode(vm, globalObject, scope, callFrame, getterSetter, object);
    if (auto* custom = asCustomGetter(value))
        RELEASE_AND_RETURN(scope, callCustomGetter(custom, owner, object, uid));
    return value;
}

// Whether the object answers a name by its own lookup, which no cache of its structure knows
// (proxies, exotic objects of WebCore). Typed arrays look up indexes and numeric strings
// themselves, other names like objects; arrays and String.prototype (a String object) only their
// length and indexes, functions the names that keyedReadIsCacheable leaves out.
bool hasOwnLookup(JSGlobalObject* globalObject, JSObject* object, UniquedStringImpl* uid)
{
    return TypeInfo::overridesGetOwnPropertySlot(object->inlineTypeFlags()) && object->type() != ArrayType && object->type() != JSFunctionType && object != globalObject->arrayPrototype()
        && (!isTypedView(object->type()) || isCanonicalNumericIndexString(uid))
        && (object != globalObject->stringPrototype() || uid == globalObject->vm().propertyNames->length.impl());
}

// JSC's megamorphic read (getByValMegamorphic of JITOperations.cpp, which needs ENABLE(JIT)): the
// prototype chain walked like a get, and an own or prototype data property, a getter or the
// property's absence cached; a getter runs in a frame of compiled code, a DOM attribute's (a
// CustomAccessor, which checks the class of its `this`) as the host function it is. Cache only caches, as
// CacheGetters does with getters alone, and reads nothing (an object that answers by its own lookup
// ends the walk); returns whether it did. Primitive reads for a primitive from its prototype, the base: a data property
// or an absence, else the empty value (a getter would get the primitive as this).
JSValue getMegamorphic(VM& vm, JSGlobalObject* globalObject, CallFrame* callFrame, JSObject* baseObject, UniquedStringImpl* uid, MegamorphicWalk walk)
{
    auto scope = DECLARE_THROW_SCOPE(vm);
    PropertySlot slot(baseObject, PropertySlot::InternalMethodType::Get);
    JSObject* object = baseObject;
    bool cacheable = true;
    bool reads = walk == MegamorphicWalk::Get || walk == MegamorphicWalk::Primitive;
    bool getters = walk == MegamorphicWalk::CacheGetters;
    bool primitive = walk == MegamorphicWalk::Primitive;
    while (true) {
        if (hasOwnLookup(globalObject, object, uid)) [[unlikely]] {
            if (!reads)
                return jsBoolean(false);
            if (primitive)
                return JSValue();
            bool found = object->getNonIndexPropertySlot(globalObject, uid, slot);
            RETURN_IF_EXCEPTION(scope, { });
            if (found)
                RELEASE_AND_RETURN(scope, slot.getValue(globalObject, uid));
            return jsUndefined();
        }
        Structure* structure = object->structure();
        bool found = object->getOwnNonIndexPropertySlot(vm, structure, uid, slot);
        // Static property tables may have transitioned it
        structure = object->structure();
        if (!structure->propertyAccessesAreCacheable())
            cacheable = false;
        if (found) {
            bool getter = slot.isCacheableGetter();
            // A custom getter's slot has no offset
            bool custom = !primitive && slot.isCacheableCustom() && (slot.attributes() & PropertyAttribute::CustomAccessor) && (!slot.domAttribute() || baseObject->inherits(slot.domAttribute()->classInfo));
            PropertyOffset offset = custom ? structure->get(vm, uid) : slot.cachedOffset();
            bool cached = cacheable && (getter || custom || (!getters && slot.isCacheableValue())) && isValidOffset(offset) && offset <= MegamorphicCache::maxOffset && (slot.slotBase() == baseObject || !baseObject->structure()->isDictionary());
            if (cached)
                vm.ensureMegamorphicCache().initAsHit(baseObject->structureID(), uid, slot.slotBase(), offset, slot.slotBase() == baseObject);
            if (!reads)
                return jsBoolean(cached);
            if (primitive && !slot.isValue())
                return JSValue();
            if (getter)
                RELEASE_AND_RETURN(scope, callGetterFromCompiledCode(vm, globalObject, scope, callFrame, slot.getterSetter(), baseObject));
            RELEASE_AND_RETURN(scope, slot.getValue(globalObject, uid));
        }
        if (!structure->propertyAccessesAreCacheableForAbsence())
            cacheable = false;
        cacheable &= structure->hasMonoProto();
        JSValue prototype = object->getPrototypeDirect();
        if (!prototype.isObject()) {
            cacheable &= !getters && !baseObject->structure()->isDictionary();
            if (cacheable)
                vm.ensureMegamorphicCache().initAsMiss(baseObject->structureID(), uid);
            return reads ? jsUndefined() : jsBoolean(cacheable);
        }
        object = asObject(prototype);
    }
}

// A read by name of a primitive from compiled code (an obfuscated script's s[name] of string
// methods, `n.toFixed`, `b.toString`): any name but `length`, an index and those JSC's caches
// leave out, which the interpreter looks up in the realm's String.prototype, Number.prototype or
// Boolean.prototype, through the VM's megamorphic cache by that prototype's structure, where
// getByValFastPaths and getById find it in WASM. Only a data property or an absence; nothing for a
// getter (the interpreter's slow path gives it the primitive as this).
static std::optional<JSValue> getPrimitiveProperty(VM& vm, JSGlobalObject* globalObject, CallFrame* callFrame, JSObject* prototype, UniquedStringImpl* uid)
{
    if (!uid || uid == vm.propertyNames->length.impl() || !keyedReadIsCacheable(vm, prototype, uid))
        return std::nullopt;
    if (auto* entry = findLoadEntry(vm.ensureMegamorphicCache(), prototype->structureID(), uid)) {
        JSCell* holder = entry->m_holder;
        if (!holder)
            return jsUndefined();
        JSValue value = asObject(holder == JSCell::seenMultipleCalleeObjects() ? prototype : holder)->getDirect(entry->m_offset);
        if (asGetterSetter(value) || asCustomGetter(value))
            return std::nullopt;
        return value;
    }
    JSValue value = getMegamorphic(vm, globalObject, callFrame, prototype, uid, MegamorphicWalk::Primitive);
    if (!value)
        return std::nullopt;
    return value;
}

// Why element reads and writes of compiled code reach C++ (the helpers in WASM missed), counted per
// kind and logged at BL_JIT=2 at every power of two from 1024: which fast path would pay off next
static NEVER_INLINE void countElementMiss(bool isPut, JSValue base, JSValue subscript)
{
    static const char* const names[] = { "base not cell", "string index of a rope", "string index out of bounds", "string index above 0xFF",
        "string index", "string other key", "base other cell", "int typed array", "int no indexed shape", "int out of bounds", "int hole",
        "double int32 value", "double other", "string key", "symbol key", "other key" };
    static uint64_t counts[2][std::size(names)];
    static uint64_t total[2];
    unsigned reason;
    if (!base.isCell())
        reason = 0;
    else if (base.isString()) {
        JSString* string = asString(base);
        if (!subscript.isInt32())
            reason = 5;
        else if (string->isRope())
            reason = 1;
        else if (static_cast<unsigned>(subscript.asInt32()) >= string->length())
            reason = 2;
        else
            reason = string->tryGetValue()[subscript.asInt32()] > maxSingleCharacterString ? 3 : 4;
    } else if (!base.isObject())
        reason = 6;
    else if (subscript.isInt32()) {
        JSObject* object = asObject(base);
        unsigned index = subscript.asInt32();
        IndexingType shape = object->indexingType() & IndexingShapeMask;
        if (isTypedArrayType(object->type()))
            reason = 7;
        else if (shape == NoIndexingShape || shape == UndecidedShape)
            reason = 8;
        else if (hasAnyArrayStorage(object->indexingType()) ? index >= object->butterfly()->arrayStorage()->vectorLength() : index >= object->butterfly()->publicLength())
            reason = 9;
        else
            reason = 10;
    } else if (subscript.isDouble())
        reason = static_cast<double>(static_cast<int32_t>(subscript.asDouble())) == subscript.asDouble() ? 11 : 12;
    else if (subscript.isString())
        reason = 13;
    else if (subscript.isSymbol())
        reason = 14;
    else
        reason = 15;
    counts[isPut][reason]++;
    uint64_t n = ++total[isPut];
    if (n < 1024 || (n & (n - 1)))
        return;
    StringBuilder line;
    line.append(isPut ? "[jit] put_by_val misses "_s : "[jit] get_by_val misses "_s, n, ':');
    for (unsigned i = 0; i < std::size(names); ++i) {
        if (counts[isPut][i])
            line.append(' ', String::fromLatin1(names[i]), ' ', counts[isPut][i]);
    }
    dataLogLn(line.toString());
}

// Where compiled code leaves its inline code for an instruction, for the reason counter: C++ through
// the module's slow path call, the out-of-line function of an arithmetic, comparison or equality
// (in WASM) and its C++ slow path, the C++ of getById and putById after their helpers missed
enum class SlowEntry : uint8_t { SlowPath, OutOfLine, OutOfLineSlowPath, GetById, PutById };

// The kind of an operand for the reason counter: primitives and strings below 16, other cells
// 256 plus their JSType
static unsigned valueKind(JSValue value)
{
    if (value.isEmpty())
        return 1;
    if (value.isInt32())
        return 2;
    if (value.isDouble())
        return 3;
    if (value.isUndefined())
        return 4;
    if (value.isNull())
        return 5;
    if (value.isBoolean())
        return 6;
    if (!value.isCell())
        return 7;
    if (value.isString()) {
        JSString* string = asString(value);
        if (string->isRope())
            return static_cast<JSRopeString*>(string)->isSubstring() ? 11 : 10;
        return string->tryGetValueImpl()->isAtom() ? 8 : 9;
    }
    return 256 + value.asCell()->type();
}

static String valueKindName(unsigned kind)
{
    static const char* const names[] = { "-", "empty", "int32", "double", "undefined", "null", "boolean", "other", "atom", "string", "rope", "substring" };
    if (kind < std::size(names))
        return String::fromLatin1(names[kind]);
    return String::fromLatin1(toCString(static_cast<JSType>(kind - 256)).data());
}

// Array literals. An obfuscated VM makes one for nearly every instruction it runs (its operands,
// a call's arguments), each a call into the interpreter's slow path, which went through JSC's
// generic allocation and initialization of every element: 4 to 6 % of the engine thread in
// Turnstile's challenge, 50 to 80 ns per array in the jsc shell. Compiled code makes the array
// like JSC's JITs: both cells from the free lists of their allocators (a bump within the current
// interval, else the slow path), the structure of the indexing type the site's allocation profile
// selects, the elements checked against it (an int32 array takes only int32 values, a double array
// numbers but NaN) and the rest of the vector filled with holes. Sizes beyond the allocators of
// small cells and a global object having a bad time stay with the slow path.
constexpr unsigned maximumInlineArrayLiteral = 32;

unsigned newArrayMiss(CallFrame*, const JSInstruction*);
LocalAllocator* arrayCellAllocator(VM&);

// Why a read by name reaches C++: what the property is (read without side effects along the
// prototype chain), and whether the structures on the way can be cached
enum class ReadReason : uint8_t { Primitive, Own, Prototype, Getter, Custom, Absent, OwnLookup, NotCacheable };
static constexpr const char* readReasonNames[] = { "primitive", "own", "prototype", "getter", "custom", "absent", "own lookup", "not cacheable" };

static ReadReason readReason(VM& vm, JSValue base, UniquedStringImpl* uid)
{
    if (!base.isObject())
        return ReadReason::Primitive;
    for (JSObject* object = asObject(base);;) {
        Structure* structure = object->structure();
        unsigned attributes;
        if (isValidOffset(structure->get(vm, uid, attributes))) {
            if (attributes & PropertyAttribute::Accessor)
                return ReadReason::Getter;
            if (attributes & PropertyAttribute::CustomAccessorOrValue)
                return ReadReason::Custom;
            if (!structure->propertyAccessesAreCacheable())
                return ReadReason::NotCacheable;
            return object == asObject(base) ? ReadReason::Own : ReadReason::Prototype;
        }
        if (TypeInfo::overridesGetOwnPropertySlot(object->inlineTypeFlags()) && object->type() != ArrayType && object->type() != JSFunctionType)
            return ReadReason::OwnLookup;
        if (!structure->propertyAccessesAreCacheableForAbsence())
            return ReadReason::NotCacheable;
        JSValue prototype = object->getPrototypeDirect();
        if (!prototype.isObject())
            return ReadReason::Absent;
        object = asObject(prototype);
    }
}

// Why a keyed write of a name reaches C++: what a write of it does (plainWrite needs a transition
// that the structure has or does not have yet)
enum class WriteReason : uint8_t { NotPlain, Uncacheable, Replace, AddNew, Add };
static constexpr const char* writeReasonNames[] = { "not plain", "in prototype", "replace", "add new", "add" };
static WriteReason writeReason(VM&, JSObject*, UniquedStringImpl*);

// Every exit of compiled code to an out-of-line function or to C++ (SlowEntry) by opcode and the
// kinds of its first two operands, and for scope access the resolve type of its metadata, for
// keyed access the indexing type of an object base, for getById the mode of the interpreter's
// cache and why it missed: counted at BL_JIT=2 (the modules call it only then) and logged at every power of two from
// 1024 with the largest entries, which says which slow case would pay off next.
// Out of line (NEVER_INLINE): inlined, its locals made the hot C++ paths that call it slower
static NEVER_INLINE void countSlowEntry(SlowEntry entry, CallFrame* callFrame, const JSInstruction* pc)
{
    static thread_local NeverDestroyed<HashMap<uint64_t, uint64_t>> counts;
    static thread_local NeverDestroyed<HashMap<String, uint64_t>> keys;
    static thread_local uint64_t total;
    CodeBlock* codeBlock = callFrame->codeBlock();
    OpcodeID opcode = pc->opcodeID();
    unsigned kinds[2] = { 0, 0 };
    unsigned operands = 0;
    JSValue values[2];
    computeUsesForBytecodeIndex(codeBlock, pc, 0, [&](VirtualRegister reg) {
        if (operands >= 2)
            return;
        values[operands] = callFrame->r(reg).jsValue();
        kinds[operands] = valueKind(values[operands]);
        ++operands;
    });
    JSValue first = values[0];
    unsigned extra = 0;
    switch (opcode) {
    case op_resolve_scope:
        extra = 1 + pc->as<OpResolveScope>().metadata(codeBlock).m_resolveType;
        break;
    case op_get_from_scope:
        extra = 1 + pc->as<OpGetFromScope>().metadata(codeBlock).m_getPutInfo.resolveType();
        break;
    case op_put_to_scope:
        extra = 1 + pc->as<OpPutToScope>().metadata(codeBlock).m_getPutInfo.resolveType();
        break;
    case op_get_by_id: {
        auto bytecode = pc->as<OpGetById>();
        auto& name = codeBlock->identifier(bytecode.m_property);
        auto reason = readReason(codeBlock->vm(), first, name.impl());
        extra = 1 + static_cast<unsigned>(bytecode.metadata(codeBlock).m_modeMetadata.mode) + (static_cast<unsigned>(reason) << 2);
        keys->add(makeString("get_by_id "_s, name.string().string().left(24), ' ', String::fromLatin1(readReasonNames[static_cast<unsigned>(reason)]), ' ', valueKindName(kinds[0])), 0).iterator->value++;
        break;
    }
    case op_get_by_val:
    case op_put_by_val:
    case op_in_by_val:
        if (first.isObject())
            extra = 1 + asObject(first)->indexingType();
        if (values[1].isString()) {
            auto* impl = asString(values[1])->tryGetValueImpl();
            if (impl && impl->isAtom() && first.isObject()) {
                // Whether the same structure and name missed before: an entry lost since
                static thread_local NeverDestroyed<HashSet<uint64_t, WTF::IntHash<uint64_t>, WTF::UnsignedWithZeroKeyHashTraits<uint64_t>>> missed;
                auto* object = asObject(first);
                auto* uid = static_cast<UniquedStringImpl*>(impl);
                bool again = !missed->add(static_cast<uint64_t>(object->structureID().bits()) << 32 | reinterpret_cast<uintptr_t>(uid)).isNewEntry;
                bool dictionary = object->structure()->isDictionary();
                unsigned reason = opcode == op_put_by_val ? static_cast<unsigned>(writeReason(codeBlock->vm(), object, uid)) : static_cast<unsigned>(readReason(codeBlock->vm(), first, uid));
                extra = 0x80 | again << 4 | dictionary << 3 | reason;
                keys->add(makeString(opcodeNames[opcode], ' ', String(impl).left(24), ' ', String::fromLatin1(opcode == op_put_by_val ? writeReasonNames[reason] : readReasonNames[reason]), dictionary ? " dictionary"_s : ""_s, again ? " again"_s : ""_s), 0).iterator->value++;
            }
        }
        break;
    case op_stricteq:
    case op_nstricteq:
    case op_jstricteq:
    case op_jnstricteq:
    case op_eq:
    case op_neq:
    case op_jeq:
    case op_jneq:
        if (values[0].isString() && values[1].isString())
            extra = 1 + (asString(values[0])->length() == asString(values[1])->length());
        break;
    case op_enumerator_next:
        extra = 1 + callFrame->r(pc->as<OpEnumeratorNext>().m_mode).jsValue().asUInt32();
        break;
    case op_new_array:
        extra = 1 + newArrayMiss(callFrame, pc);
        break;
    case op_enumerator_get_by_val:
        extra = 1 + callFrame->r(pc->as<OpEnumeratorGetByVal>().m_mode).jsValue().asUInt32();
        break;
    default:
        break;
    }
    uint64_t key = 1ull << 63 | static_cast<uint64_t>(entry) << 56 | static_cast<uint64_t>(opcode) << 40 | static_cast<uint64_t>(kinds[0]) << 24 | static_cast<uint64_t>(kinds[1]) << 8 | extra;
    counts->add(key, 0).iterator->value++;
    // At every power of two, and every 2^22 entries beyond, to see a phase of a page
    uint64_t n = ++total;
    if (n < 1024 || ((n & (n - 1)) && (n & ((1u << 22) - 1))))
        return;
    static const char* const entries[] = { "C++", "outOfLine", "outOfLine C++", "getById C++", "putById C++" };
    Vector<std::pair<uint64_t, uint64_t>> sorted;
    for (auto& item : counts.get())
        sorted.append({ item.value, item.key });
    std::ranges::sort(sorted, std::greater { });
    // A line per entry (logs cut long lines)
    dataLogLn("[jit] slow entries "_s, n);
    for (size_t i = 0; i < std::min<size_t>(sorted.size(), 40); ++i) {
        auto [count, key] = sorted[i];
        auto keyOpcode = static_cast<OpcodeID>((key >> 40) & 0xffff);
        unsigned keyExtra = key & 0xff;
        StringBuilder line;
        line.append("[jit] slow entry "_s, n, ' ', count, ' ', FormattedNumber::fixedWidth(100.0 * count / n, 2), "% "_s, String::fromLatin1(entries[(key >> 56) & 0x7f]), ' ', opcodeNames[keyOpcode], ' ', valueKindName((key >> 24) & 0xffff), ',', valueKindName((key >> 8) & 0xffff));
        if (keyExtra) {
            if (keyOpcode == op_resolve_scope || keyOpcode == op_get_from_scope || keyOpcode == op_put_to_scope)
                line.append(',', String::fromLatin1(resolveTypeName(static_cast<ResolveType>(keyExtra - 1))));
            else if (keyOpcode == op_stricteq || keyOpcode == op_nstricteq || keyOpcode == op_jstricteq || keyOpcode == op_jnstricteq || keyOpcode == op_eq || keyOpcode == op_neq || keyOpcode == op_jeq || keyOpcode == op_jneq)
                line.append(keyExtra == 2 ? ",same length"_s : ",other length"_s);
            else if (keyOpcode == op_enumerator_next || keyOpcode == op_enumerator_get_by_val)
                line.append(",mode "_s, keyExtra - 1);
            else if (keyOpcode == op_new_array) {
                static const char* const reasons[] = { "allocator", "elements", "profile changed", "undecided", "other type", "bad time", "too long", "-" };
                line.append(",profile "_s, hex((keyExtra - 1) & 0xf), ' ', String::fromLatin1(reasons[(keyExtra - 1) >> 4 & 7]));
            } else if (keyOpcode == op_get_by_id) {
                static const char* const modes[] = { "ProtoLoad", "Default", "Unset", "ArrayLength" };
                line.append(',', String::fromLatin1(modes[(keyExtra - 1) & 3]), ' ', String::fromLatin1(readReasonNames[(keyExtra - 1) >> 2 & 7]));
            } else if (keyExtra & 0x80)
                line.append(',', String::fromLatin1(keyOpcode == op_put_by_val ? writeReasonNames[keyExtra & 7] : readReasonNames[keyExtra & 7]), keyExtra & 8 ? " dictionary"_s : ""_s, keyExtra & 16 ? " again"_s : ""_s);
            else
                line.append(",indexing "_s, hex(keyExtra - 1));
        }
        dataLogLn(line.toString());
    }
    Vector<std::pair<uint64_t, String>> sortedKeys;
    for (auto& item : keys.get())
        sortedKeys.append({ item.value, item.key });
    std::ranges::sort(sortedKeys, std::greater { }, &std::pair<uint64_t, String>::first);
    for (size_t i = 0; i < std::min<size_t>(sortedKeys.size(), 40); ++i)
        dataLogLn("[jit] slow entry key "_s, n, ' ', sortedKeys[i].first, ' ', sortedKeys[i].second);
}

// The reason counter's entries from compiled code (slowPathType: frame, instruction)
UGPRPair countSlowPathEntry(CallFrame* callFrame, const JSInstruction* pc)
{
    countSlowEntry(SlowEntry::SlowPath, callFrame, pc);
    return makeUGPRPair(0, 0);
}

UGPRPair countOutOfLineEntry(CallFrame* callFrame, const JSInstruction* pc)
{
    countSlowEntry(SlowEntry::OutOfLine, callFrame, pc);
    return makeUGPRPair(0, 0);
}

// op_get_by_val after the fast paths missed: a string or symbol key of an object through the
// megamorphic cache (a string not an atom yet becomes the atom of its text, so the next read with
// it finds the entry in WASM), everything else the interpreter's slow path
UGPRPair getByValFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc)
{
    // A getter that keyedLoad called threw
    if (callFrame->codeBlock()->vm().exceptionForInspection()) [[unlikely]]
        return encodeResult(exceptionInstructions(), callFrame);
    auto bytecode = pc->as<OpGetByVal>();
    JSValue base = callFrame->r(bytecode.m_base).jsValue();
    JSValue subscript = callFrame->r(bytecode.m_property).jsValue();
    if (logsCompiles()) [[unlikely]]
        countElementMiss(false, base, subscript);
    auto* proxy = base.isObject() ? asProxy(asObject(base)) : nullptr;
    bool indexOfProxy = proxy && subscript.isUInt32();
    if (!(base.isObject() || base.isString()) || !(subscript.isString() || subscript.isSymbol() || indexOfProxy))
        return llint_slow_path_get_by_val(callFrame, pc);
    CodeBlock* codeBlock = callFrame->codeBlock();
    VM& vm = codeBlock->vm();
    JSGlobalObject* globalObject = codeBlock->globalObject();
    SlowPathFrameTracer tracer(vm, callFrame);
    callFrame->setCurrentVPC(pc);
    {
        auto scope = DECLARE_THROW_SCOPE(vm);
        if (proxy) {
            Identifier name;
            ProxyKey key;
            if (indexOfProxy)
                key.index = subscript.asUInt32();
            else {
                name = subscript.toPropertyKey(globalObject);
                RETURN_IF_EXCEPTION(scope, encodeResult(exceptionInstructions(), callFrame));
                key.uid = name.impl();
                key.value = subscript;
            }
            if (auto value = getFromProxy(vm, globalObject, scope, callFrame, proxy, key)) {
                RETURN_IF_EXCEPTION(scope, encodeResult(exceptionInstructions(), callFrame));
                callFrame->uncheckedR(bytecode.m_dst) = *value;
                return encodeResult(pc, callFrame);
            }
            return llint_slow_path_get_by_val(callFrame, pc);
        }
        // A rope keeps no reference to the atom of its text, and a getter may run
        RefPtr<UniquedStringImpl> key;
        if (subscript.isSymbol())
            key = &asSymbol(subscript)->uid();
        else {
            key = asString(subscript)->toExistingAtomString(globalObject).data;
            if (scope.exception()) [[unlikely]]
                return encodeResult(exceptionInstructions(), callFrame);
        }
        UniquedStringImpl* uid = key.get();
        if (base.isString()) {
            if (auto value = getPrimitiveProperty(vm, globalObject, callFrame, globalObject->stringPrototype(), uid)) {
                RETURN_IF_EXCEPTION(scope, encodeResult(exceptionInstructions(), callFrame));
                callFrame->uncheckedR(bytecode.m_dst) = *value;
                return encodeResult(pc, callFrame);
            }
            return llint_slow_path_get_by_val(callFrame, pc);
        }
        JSObject* object = asObject(base);
        if (uid && keyedReadIsCacheable(vm, object, uid)) {
            JSValue result;
            if (auto value = readMegamorphicEntry(vm, globalObject, scope, callFrame, object, uid))
                result = *value;
            else
                result = getMegamorphic(vm, globalObject, callFrame, object, uid);
            if (scope.exception()) [[unlikely]]
                return encodeResult(exceptionInstructions(), callFrame);
            callFrame->uncheckedR(bytecode.m_dst) = result;
            return encodeResult(pc, callFrame);
        }
    }
    return llint_slow_path_get_by_val(callFrame, pc);
}

// Whether the interpreter's cache of a get_by_id (or get_length) took the structure
bool interpreterCacheHas(const GetByIdModeMetadata& metadata, StructureID structureID)
{
    switch (metadata.mode) {
    case GetByIdMode::Default: return metadata.defaultMode.structureID == structureID || metadata.defaultMode.secondStructureID == structureID;
    case GetByIdMode::ProtoLoad: return metadata.protoLoadMode.structureID == structureID;
    case GetByIdMode::Unset: return metadata.unsetMode.structureID == structureID;
    case GetByIdMode::ArrayLength: return true;
    }
    return false;
}

// Whether the interpreter's cache of a get_by_id holds all the structures it can: two own
// properties (patch 0179), or a prototype's property or an absence
bool interpreterCacheIsFull(const GetByIdModeMetadata& metadata)
{
    switch (metadata.mode) {
    case GetByIdMode::Default: return metadata.defaultMode.structureID && metadata.defaultMode.secondStructureID;
    case GetByIdMode::ProtoLoad: return !!metadata.protoLoadMode.structureID;
    case GetByIdMode::Unset: return !!metadata.unsetMode.structureID;
    case GetByIdMode::ArrayLength: return false;
    }
    return false;
}

// Whether a miss of a get_by_id goes through the megamorphic cache instead of the interpreter's
// slow path: its cache is full, or it gave up on a property the object does not have itself. It
// tries to cache a prototype's property or an absence once (hitCountForLLIntCaching), and never
// again after an own property, a collection that took its structure or a change on the prototype
// chain emptied its cache: a site like deepmerge's `options.customMerge` or `Object.hasOwnProperty`
// walked the chain in C++ for every read from then on.
bool readsMegamorphic(VM& vm, const GetByIdModeMetadata& metadata, JSObject* object, UniquedStringImpl* uid)
{
    if (interpreterCacheIsFull(metadata))
        return true;
    return metadata.mode == GetByIdMode::Default && !metadata.hitCountForLLIntCaching && !isValidOffset(object->structure()->get(vm, uid));
}

// op_get_by_id and op_get_length after the inline caches missed. The interpreter's caches take
// only data properties: a getter (a class's accessor, a typed array's `length`) is cached in the
// megamorphic cache after the interpreter's slow path read it, and called from there in a frame
// of compiled code. A site whose misses found no getter several times stops looking for one.
// Then the interpreter's slow path, and the structure it cached also into the property cache of
// a get_by_id (more own properties than the interpreter's cache holds).
template<typename Bytecode>
UGPRPair getByIdFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc, GetByIdSite* site)
{
    constexpr bool isGetLength = std::is_same_v<Bytecode, OpGetLength>;
    constexpr SlowPath slowPath = isGetLength ? llint_slow_path_get_length : llint_slow_path_get_by_id;
    // A getter that megamorphicGetById called threw
    if (callFrame->codeBlock()->vm().exceptionForInspection()) [[unlikely]]
        return encodeResult(exceptionInstructions(), callFrame);
    if (logsCompiles()) [[unlikely]]
        countSlowEntry(SlowEntry::GetById, callFrame, pc);
    auto bytecode = pc->as<Bytecode>();
    JSValue base = callFrame->r(bytecode.m_base).jsValue();
    if (!base.isObject()) {
        // A name of a string, a number or a boolean: its realm's prototype through the megamorphic
        // cache, which getById then reads in WASM
        if constexpr (!isGetLength) {
            CodeBlock* codeBlock = callFrame->codeBlock();
            JSGlobalObject* globalObject = codeBlock->globalObject();
            JSObject* prototype = base.isString() ? globalObject->stringPrototype() : base.isNumber() ? globalObject->numberPrototype() : base.isBoolean() ? globalObject->booleanPrototype() : nullptr;
            if (prototype) {
                VM& vm = codeBlock->vm();
                SlowPathFrameTracer tracer(vm, callFrame);
                callFrame->setCurrentVPC(pc);
                auto scope = DECLARE_THROW_SCOPE(vm);
                auto value = getPrimitiveProperty(vm, globalObject, callFrame, prototype, codeBlock->identifier(bytecode.m_property).impl());
                RETURN_IF_EXCEPTION(scope, encodeResult(exceptionInstructions(), callFrame));
                if (value) {
                    callFrame->uncheckedR(bytecode.m_dst) = *value;
                    return encodeResult(pc, callFrame);
                }
            }
        }
        return slowPath(callFrame, pc);
    }
    CodeBlock* codeBlock = callFrame->codeBlock();
    VM& vm = codeBlock->vm();
    auto* object = asObject(base);
    if (auto* proxy = asProxy(object)) {
        JSGlobalObject* globalObject = codeBlock->globalObject();
        SlowPathFrameTracer tracer(vm, callFrame);
        callFrame->setCurrentVPC(pc);
        auto scope = DECLARE_THROW_SCOPE(vm);
        ProxyKey key;
        if constexpr (isGetLength)
            key.uid = vm.propertyNames->length.impl();
        else
            key.uid = codeBlock->identifier(bytecode.m_property).impl();
        if (auto value = getFromProxy(vm, globalObject, scope, callFrame, proxy, key)) {
            RETURN_IF_EXCEPTION(scope, encodeResult(exceptionInstructions(), callFrame));
            callFrame->uncheckedR(bytecode.m_dst) = *value;
            return encodeResult(pc, callFrame);
        }
        return slowPath(callFrame, pc);
    }
    auto& space = vm.heap.objectSpace();
    if constexpr (!isGetLength) {
        if (site->markingVersion == space.markingVersion() && site->edenVersion == space.edenVersion()) {
            for (unsigned i = 0; i < GetByIdSite::size; ++i) {
                if (site->structures[i] == object->structureID()) {
                    callFrame->uncheckedR(bytecode.m_dst) = object->getDirect(site->offsets[i]);
                    return encodeResult(pc, callFrame);
                }
            }
        }
    }
    UniquedStringImpl* uid = vm.propertyNames->length.impl();
    if constexpr (!isGetLength)
        uid = codeBlock->identifier(bytecode.m_property).impl();
    bool getters = keyedReadIsCacheable(vm, object, uid) && site->misses < GetByIdSite::missesBeforeGivingUp;
    if (getters) {
        auto* entry = findLoadEntry(vm.ensureMegamorphicCache(), object->structureID(), uid);
        JSCell* holder = entry ? entry->m_holder : nullptr;
        JSObject* owner = !holder ? nullptr : holder == JSCell::seenMultipleCalleeObjects() ? object : asObject(holder);
        JSValue accessor = owner ? owner->getDirect(entry->m_offset) : JSValue();
        auto* getterSetter = owner ? asGetterSetter(accessor) : nullptr;
        auto* custom = owner ? asCustomGetter(accessor) : nullptr;
        if (getterSetter || custom) {
            JSGlobalObject* globalObject = codeBlock->globalObject();
            SlowPathFrameTracer tracer(vm, callFrame);
            callFrame->setCurrentVPC(pc);
            auto scope = DECLARE_THROW_SCOPE(vm);
            JSValue result = custom ? callCustomGetter(custom, owner, object, uid) : callGetterFromCompiledCode(vm, globalObject, scope, callFrame, getterSetter, object);
            if (scope.exception()) [[unlikely]]
                return encodeResult(exceptionInstructions(), callFrame);
            callFrame->uncheckedR(bytecode.m_dst) = result;
            return encodeResult(pc, callFrame);
        }
    }
    StructureID structureID = object->structureID();
    auto& metadata = pc->as<Bytecode>().metadata(codeBlock).m_modeMetadata;
    // Reads that the interpreter's cache does not take go through the megamorphic cache, which the
    // helper of compiled code looks up in WASM, instead of replacing the interpreter's cache at
    // every miss
    if (!isGetLength && keyedReadIsCacheable(vm, object, uid) && readsMegamorphic(vm, metadata, object, uid)) {
        JSGlobalObject* globalObject = codeBlock->globalObject();
        SlowPathFrameTracer tracer(vm, callFrame);
        callFrame->setCurrentVPC(pc);
        auto scope = DECLARE_THROW_SCOPE(vm);
        JSValue result = getMegamorphic(vm, globalObject, callFrame, object, uid);
        if (scope.exception()) [[unlikely]]
            return encodeResult(exceptionInstructions(), callFrame);
        callFrame->uncheckedR(bytecode.m_dst) = result;
        return encodeResult(pc, callFrame);
    }
    auto result = slowPath(callFrame, pc);
    if (getters && !interpreterCacheHas(metadata, structureID) && !vm.exceptionForInspection()) {
        // An object with its own lookup (the document, whose nodeType the same site reads) ends the
        // walk at once and says nothing about the others
        if (getMegamorphic(vm, codeBlock->globalObject(), callFrame, object, uid, MegamorphicWalk::CacheGetters).asBoolean())
            site->misses = 0;
        else if (!hasOwnLookup(codeBlock->globalObject(), object, uid))
            ++site->misses;
    }
    if constexpr (!isGetLength) {
        if (metadata.mode != GetByIdMode::Default || !metadata.defaultMode.structureID)
            return result;
        if (site->markingVersion != space.markingVersion() || site->edenVersion != space.edenVersion()) {
            std::ranges::fill(site->structures, StructureID());
            std::ranges::fill(site->offsets, 0);
            site->next = 0;
            site->markingVersion = space.markingVersion();
            site->edenVersion = space.edenVersion();
        }
        for (auto structure : site->structures) {
            if (structure == metadata.defaultMode.structureID)
                return result;
        }
        unsigned entry = site->next++ % GetByIdSite::size;
        site->structures[entry] = metadata.defaultMode.structureID;
        site->offsets[entry] = metadata.defaultMode.cachedOffset;
    }
    return result;
}

// How a write of a name to an object goes along its prototype chain, as JSObject::putInlineSlow
// finds it (#676): the base's own writable data property, or a name no object of the chain has, is
// a plain write that putInlineFast does and the megamorphic cache can hold (Replace, Add). A writable
// data property of a prototype that the write shadows is written the same way, but not cached:
// freezing that prototype moves no epoch, and a cached write had gone on adding the property after
// Object.freeze (#604). Accessors, read-only, custom and builtin properties, static ones not
// reified yet and objects with their own prototype or put take putInlineSlow (NotPlain); other
// names of the chain's objects do not matter.
// The base's structure is given: putByIdFromCompiledCode looks after the write, at the structure
// the base had before it.
enum class PlainWrite : uint8_t { NotPlain, Uncacheable, Replace, Add };
PlainWrite plainWrite(VM& vm, JSObject* baseObject, Structure* baseStructure, UniquedStringImpl* uid)
{
    for (JSObject* object = baseObject;;) {
        Structure* structure = object == baseObject ? baseStructure : object->structure();
        if (structure->typeInfo().overridesGetPrototype() || structure->typeInfo().overridesPut() || structure->hasPolyProto() || structure->hasNonReifiedStaticProperties()) [[unlikely]]
            return PlainWrite::NotPlain;
        unsigned attributes;
        if (isValidOffset(structure->get(vm, uid, attributes))) {
            if (attributes & (PropertyAttribute::ReadOnly | PropertyAttribute::AccessorOrCustomAccessorOrValue | PropertyAttribute::BuiltinOrFunctionOrLazyProperty))
                return PlainWrite::NotPlain;
            return object == baseObject ? PlainWrite::Replace : PlainWrite::Uncacheable;
        }
        JSValue prototype = object->getPrototypeDirect();
        if (prototype.isNull())
            return PlainWrite::Add;
        object = asObject(prototype);
    }
}

static WriteReason writeReason(VM& vm, JSObject* object, UniquedStringImpl* uid)
{
    switch (plainWrite(vm, object, object->structure(), uid)) {
    case PlainWrite::NotPlain: return WriteReason::NotPlain;
    case PlainWrite::Uncacheable: return WriteReason::Uncacheable;
    case PlainWrite::Replace: return WriteReason::Replace;
    case PlainWrite::Add: break;
    }
    PropertyOffset offset;
    return Structure::addPropertyTransitionToExistingStructure(object->structure(), uid, 0, offset) ? WriteReason::Add : WriteReason::AddNew;
}

// After a plain write of the name that plainWrite found cacheable (`write`), what
// it did into the VM's megamorphic cache, like JSC's megamorphic writes (putByIdMegamorphic of
// JITOperations.cpp): the replacement of an own property in the same structure, or the transition
// from oldStructure that added the name, also one that needs a larger butterfly. Whether it cached
// the write.
bool cacheMegamorphicStore(VM& vm, PlainWrite write, Structure* oldStructure, JSObject* base, UniquedStringImpl* uid)
{
    Structure* newStructure = base->structure();
    if ((write != PlainWrite::Replace && write != PlainWrite::Add) || !oldStructure->propertyAccessesAreCacheable() || !newStructure->propertyAccessesAreCacheable())
        return false;
    unsigned attributes;
    PropertyOffset offset = newStructure->get(vm, uid, attributes);
    if (!isValidOffset(offset) || offset > MegamorphicCache::maxOffset)
        return false;
    if (write == PlainWrite::Replace) {
        if (newStructure != oldStructure)
            return false;
        oldStructure->didCachePropertyReplacement(vm, offset);
        vm.ensureMegamorphicCache().initAsReplace(StructureID::encode(oldStructure), uid, offset);
        return true;
    }
    // A new property, as a plain write adds it: a dictionary's transition happens once per object
    // (and adds in place)
    if (attributes || oldStructure->isDictionary() || newStructure->isDictionary() || oldStructure->mayBePrototype() || newStructure->previousID() != oldStructure)
        return false;
    bool reallocating = newStructure->outOfLineCapacity() != oldStructure->outOfLineCapacity();
    vm.ensureMegamorphicCache().initAsTransition(StructureID::encode(oldStructure), StructureID::encode(newStructure), uid, offset, reallocating);
    return true;
}

// op_put_by_val after the fast paths missed: a string or symbol key of an object like JSC's
// megamorphic write (putByValMegamorphic of JITOperations.cpp), which caches a replacement or a
// transition; everything else the interpreter's slow path
UGPRPair putByValFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc)
{
    auto bytecode = pc->as<OpPutByVal>();
    JSValue base = callFrame->r(bytecode.m_base).jsValue();
    JSValue subscript = callFrame->r(bytecode.m_property).jsValue();
    if (logsCompiles()) [[unlikely]]
        countElementMiss(true, base, subscript);
    auto* proxy = base.isObject() ? asProxy(asObject(base)) : nullptr;
    bool indexOfProxy = proxy && subscript.isUInt32();
    if (!base.isObject() || !(subscript.isString() || subscript.isSymbol() || indexOfProxy))
        return llint_slow_path_put_by_val(callFrame, pc);
    CodeBlock* codeBlock = callFrame->codeBlock();
    VM& vm = codeBlock->vm();
    JSGlobalObject* globalObject = codeBlock->globalObject();
    SlowPathFrameTracer tracer(vm, callFrame);
    callFrame->setCurrentVPC(pc);
    {
        auto scope = DECLARE_THROW_SCOPE(vm);
        Identifier name;
        if (!indexOfProxy)
            name = subscript.toPropertyKey(globalObject);
        if (scope.exception()) [[unlikely]]
            return encodeResult(exceptionInstructions(), callFrame);
        UniquedStringImpl* uid = name.impl();
        if (proxy) {
            ProxyKey key { uid, indexOfProxy ? subscript.asUInt32() : 0, indexOfProxy ? JSValue() : subscript };
            if (putToProxy(vm, globalObject, scope, callFrame, proxy, key, callFrame->r(bytecode.m_value).jsValue(), bytecode.m_ecmaMode.isStrict()))
                return encodeResult(scope.exception() ? exceptionInstructions() : pc, callFrame);
            return llint_slow_path_put_by_val(callFrame, pc);
        }
        JSObject* baseObject = asObject(base);
        if (keyedWriteIsCacheable(vm, uid) && !baseObject->structure()->typeInfo().overridesPut()) {
            JSValue value = callFrame->r(bytecode.m_value).jsValue();
            PutPropertySlot slot(base, bytecode.m_ecmaMode.isStrict());
            auto write = plainWrite(vm, baseObject, baseObject->structure(), uid);
            if (write == PlainWrite::NotPlain)
                baseObject->putInlineSlow(globalObject, uid, value, slot);
            else {
                Structure* oldStructure = baseObject->structure();
                baseObject->putInlineFast(globalObject, uid, value, slot);
                if (!scope.exception() && slot.isCacheablePut())
                    cacheMegamorphicStore(vm, write, oldStructure, baseObject, uid);
            }
            return encodeResult(scope.exception() ? exceptionInstructions() : pc, callFrame);
        }
        // The name of an element (what Object.keys returns): the write of its index
        if (auto index = parseIndex(name); index && !baseObject->structure()->typeInfo().overridesPut()) {
            JSValue value = callFrame->r(bytecode.m_value).jsValue();
            if (!baseObject->trySetIndexQuickly(vm, *index, value))
                baseObject->methodTable()->putByIndex(baseObject, globalObject, *index, value, bytecode.m_ecmaMode.isStrict());
            return encodeResult(scope.exception() ? exceptionInstructions() : pc, callFrame);
        }
    }
    return llint_slow_path_put_by_val(callFrame, pc);
}

// op_put_by_val_direct after the fast paths missed: the interpreter's slow path, and where it
// defined a string or symbol key that no object of the base's chain had (so a write of it adds the
// same property, PlainWrite::Add), the transition into the VM's megamorphic cache, where
// keyedDefine finds it for the next object of that structure
UGPRPair putByValDirectFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc)
{
    auto bytecode = pc->as<OpPutByValDirect>();
    JSValue base = callFrame->r(bytecode.m_base).jsValue();
    JSValue subscript = callFrame->r(bytecode.m_property).jsValue();
    if (!base.isObject() || !(subscript.isString() || subscript.isSymbol()))
        return llint_slow_path_put_by_val_direct(callFrame, pc);
    CodeBlock* codeBlock = callFrame->codeBlock();
    VM& vm = codeBlock->vm();
    JSObject* baseObject = asObject(base);
    Structure* oldStructure = baseObject->structure();
    Identifier name;
    auto write = PlainWrite::NotPlain;
    {
        SlowPathFrameTracer tracer(vm, callFrame);
        callFrame->setCurrentVPC(pc);
        auto scope = DECLARE_THROW_SCOPE(vm);
        name = subscript.toPropertyKey(codeBlock->globalObject());
        if (scope.exception()) [[unlikely]]
            return encodeResult(exceptionInstructions(), callFrame);
        if (keyedWriteIsCacheable(vm, name.impl()) && !oldStructure->typeInfo().overridesPut())
            write = plainWrite(vm, baseObject, oldStructure, name.impl());
    }
    UGPRPair result = llint_slow_path_put_by_val_direct(callFrame, pc);
    if (write == PlainWrite::Add && !vm.exceptionForInspection())
        cacheMegamorphicStore(vm, write, oldStructure, baseObject, name.impl());
    return result;
}

// What the runtime's inByVal, inById and hasOwn return: unknown (C++ decides), false or true
enum InResult : int32_t { InUnknown, InFalse, InTrue };

// `in` of a name: HasProperty (a proxy's trap too), and the property's place or absence into the
// megamorphic cache of reads, whose entry for the base's structure answers emitInByValFunction the
// next time, as it does a read of the same name. JSC has entries of their own for `in`, a fourth as
// many: merging a theme asks an empty object for thousands of names, and they evicted each other.
// Empty after an exception.
std::optional<bool> hasMegamorphic(VM& vm, JSGlobalObject* globalObject, JSObject* baseObject, UniquedStringImpl* uid)
{
    auto scope = DECLARE_THROW_SCOPE(vm);
    getMegamorphic(vm, globalObject, nullptr, baseObject, uid, MegamorphicWalk::Cache);
    scope.assertNoException();
    PropertySlot slot(baseObject, PropertySlot::InternalMethodType::HasProperty);
    bool found = baseObject->getNonIndexPropertySlot(globalObject, uid, slot);
    RETURN_IF_EXCEPTION(scope, std::nullopt);
    return found;
}

// hasOwnProperty and propertyIsEnumerable of an object and a name that emitHasOwnFunction did not
// know, as InResult: the own property as JSObject's lookup finds it, and the property's place or
// absence into the megamorphic cache of reads, where that function finds it the next time. Unknown
// (the host function answers) for objects with their own lookup and the names
// keyedReadIsCacheable leaves out. Runs no JS; a lazy property it makes starts no collection,
// compiled code calls it without a frame the GC sees.
int32_t hasOwnFromCompiledCode(VM* vm, JSObject* object, UniquedStringImpl* uid, int32_t enumerable)
{
    if (auto index = parseIndex(PropertyName(uid))) {
        // An element of a plain object or an array is enumerable unless its storage is sparse
        if ((object->type() != FinalObjectType && object->type() != ArrayType) || hasAnyArrayStorage(object->indexingType()))
            return InUnknown;
        return object->canGetIndexQuickly(*index) ? InTrue : InFalse;
    }
    JSGlobalObject* globalObject = object->realmMayBeNull();
    if (!globalObject || uid == vm->propertyNames->length.impl() || !keyedReadIsCacheable(*vm, object, uid) || hasOwnLookup(globalObject, object, uid))
        return InUnknown;
    DeferGCForAWhile deferGC(*vm);
    getMegamorphic(*vm, globalObject, nullptr, object, uid, MegamorphicWalk::Cache);
    PropertySlot slot(object, PropertySlot::InternalMethodType::GetOwnProperty);
    bool found = object->getOwnNonIndexPropertySlot(*vm, object->structure(), uid, slot);
    return found && (!enumerable || !(slot.attributes() & PropertyAttribute::DontEnum)) ? InTrue : InFalse;
}

// op_in_by_id after emitInByValFunction (inById) did not know: like inByValFromCompiledCode
UGPRPair inByIdFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc)
{
    auto bytecode = pc->as<OpInById>();
    JSValue base = callFrame->r(bytecode.m_base).jsValue();
    CodeBlock* codeBlock = callFrame->codeBlock();
    VM& vm = codeBlock->vm();
    UniquedStringImpl* uid = codeBlock->identifier(bytecode.m_property).impl();
    if (!base.isObject() || uid == vm.propertyNames->length.impl() || !keyedReadIsCacheable(vm, asObject(base), uid))
        return llint_slow_path_in_by_id(callFrame, pc);
    SlowPathFrameTracer tracer(vm, callFrame);
    callFrame->setCurrentVPC(pc);
    auto found = hasMegamorphic(vm, codeBlock->globalObject(), asObject(base), uid);
    if (!found) [[unlikely]]
        return encodeResult(exceptionInstructions(), callFrame);
    callFrame->uncheckedR(bytecode.m_dst) = jsBoolean(*found);
    return encodeResult(pc, callFrame);
}

// op_in_by_val after emitInByValFunction did not know: a string key of an object through
// hasMegamorphic, which caches the answer for the next time (the names JSC's megamorphic `in`
// takes, canUseMegamorphicInById: no index, `length`, `name`, `prototype` or `__proto__`),
// everything else the interpreter's slow path
UGPRPair inByValFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc)
{
    auto bytecode = pc->as<OpInByVal>();
    JSValue base = callFrame->r(bytecode.m_base).jsValue();
    JSValue subscript = callFrame->r(bytecode.m_property).jsValue();
    auto* proxy = base.isObject() ? asProxy(asObject(base)) : nullptr;
    if (!base.isObject() || !(subscript.isString() || (proxy && subscript.isSymbol())))
        return llint_slow_path_in_by_val(callFrame, pc);
    CodeBlock* codeBlock = callFrame->codeBlock();
    VM& vm = codeBlock->vm();
    JSGlobalObject* globalObject = codeBlock->globalObject();
    SlowPathFrameTracer tracer(vm, callFrame);
    callFrame->setCurrentVPC(pc);
    {
        auto scope = DECLARE_THROW_SCOPE(vm);
        Identifier name = subscript.toPropertyKey(globalObject);
        if (scope.exception()) [[unlikely]]
            return encodeResult(exceptionInstructions(), callFrame);
        UniquedStringImpl* uid = name.impl();
        if (proxy) {
            auto found = hasInProxy(vm, globalObject, scope, callFrame, proxy, { uid, 0, subscript });
            if (!found)
                return llint_slow_path_in_by_val(callFrame, pc);
            RETURN_IF_EXCEPTION(scope, encodeResult(exceptionInstructions(), callFrame));
            callFrame->uncheckedR(bytecode.m_dst) = jsBoolean(*found);
            return encodeResult(pc, callFrame);
        }
        if (keyedReadIsCacheable(vm, asObject(base), uid) && uid != vm.propertyNames->length.impl()) {
            auto found = hasMegamorphic(vm, globalObject, asObject(base), uid);
            if (!found) [[unlikely]]
                return encodeResult(exceptionInstructions(), callFrame);
            callFrame->uncheckedR(bytecode.m_dst) = jsBoolean(*found);
            return encodeResult(pc, callFrame);
        }
    }
    return llint_slow_path_in_by_val(callFrame, pc);
}

// op_enumerator_next after emitEnumeratorNextFunction did not know: the interpreter's slow path,
// and an index's name of the VM's numeric strings (the same text), which the next run of the loop
// finds in WASM
UGPRPair enumeratorNextFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc)
{
    auto result = slow_path_enumerator_next(callFrame, pc);
    VM& vm = callFrame->codeBlock()->vm();
    if (vm.exceptionForInspection()) [[unlikely]]
        return result;
    auto bytecode = pc->as<OpEnumeratorNext>();
    JSValue name = callFrame->r(bytecode.m_propertyName).jsValue();
    uint32_t index = callFrame->r(bytecode.m_index).jsValue().asUInt32();
    if (callFrame->r(bytecode.m_mode).jsValue().asUInt32() == JSPropertyNameEnumerator::IndexedMode && name != vm.smallStrings.sentinelString() && index < NumericStrings::cacheSize) {
        SlowPathFrameTracer tracer(vm, callFrame);
        callFrame->uncheckedR(bytecode.m_propertyName) = vm.numericStrings.addJSString(vm, static_cast<int>(index));
    }
    return result;
}

// op_put_by_id after the interpreter's cache and the megamorphic cache missed (the runtime's
// putById): the interpreter's slow path, which caches what its cache holds (a replacement, a
// transition without a new butterfly, its prototype chain checked). A write its cache cannot hold
// goes into the VM's megamorphic cache like a keyed write (putByValFromCompiledCode): one of a site
// that held another structure (a site of several shapes replaced its one entry at every miss), or
// a transition that needs a larger butterfly (the 7th name added to `{}`, the 11th, the 19th ...).
// A direct put (an object literal's) never looks at the chain but takes the same rule, so an entry
// serves both kinds. The chain is looked at after the write, only for those (the base at its
// structure before it; a write that ran a setter, which could have changed the chain, finds the
// setter still there or adds no property as a plain write does). A site whose misses found nothing
// to cache 4 times in a row stops looking.
UGPRPair putByIdFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc, GetByIdSite* site)
{
    if (logsCompiles()) [[unlikely]]
        countSlowEntry(SlowEntry::PutById, callFrame, pc);
    auto bytecode = pc->as<OpPutById>();
    JSValue base = callFrame->r(bytecode.m_base).jsValue();
    CodeBlock* codeBlock = callFrame->codeBlock();
    VM& vm = codeBlock->vm();
    if (auto* proxy = base.isObject() ? asProxy(asObject(base)) : nullptr; proxy && !bytecode.m_flags.isDirect()) {
        SlowPathFrameTracer tracer(vm, callFrame);
        callFrame->setCurrentVPC(pc);
        auto scope = DECLARE_THROW_SCOPE(vm);
        ProxyKey key { codeBlock->identifier(bytecode.m_property).impl() };
        if (putToProxy(vm, codeBlock->globalObject(), scope, callFrame, proxy, key, callFrame->r(bytecode.m_value).jsValue(), bytecode.m_flags.ecmaMode().isStrict()))
            return encodeResult(scope.exception() ? exceptionInstructions() : pc, callFrame);
        return llint_slow_path_put_by_id(callFrame, pc);
    }
    if (!base.isObject() || site->misses >= GetByIdSite::missesBeforeGivingUp)
        return llint_slow_path_put_by_id(callFrame, pc);
    JSObject* object = asObject(base);
    Structure* oldStructure = object->structure();
    StructureID held = bytecode.metadata(codeBlock).m_oldStructureID;
    auto result = llint_slow_path_put_by_id(callFrame, pc);
    if (vm.exceptionForInspection())
        return result;
    Structure* newStructure = object->structure();
    bool reallocating = newStructure != oldStructure && newStructure->outOfLineCapacity() != oldStructure->outOfLineCapacity();
    if (!reallocating && (!held || held == oldStructure->id()))
        return result;
    UniquedStringImpl* uid = codeBlock->identifier(bytecode.m_property).impl();
    auto write = keyedWriteIsCacheable(vm, uid) ? plainWrite(vm, object, oldStructure, uid) : PlainWrite::NotPlain;
    if (cacheMegamorphicStore(vm, write, oldStructure, object, uid))
        site->misses = 0;
    else
        ++site->misses;
    return result;
}

// A transition of the VM's megamorphic cache that needs a larger butterfly (the 7th key added to
// `{}`), which compiled code does not allocate itself: what JSC's
// operationPutByMegamorphicReallocating does, after the checks of the entry that compiled code
// found (emitKeyedStoreFunction). 1 when stored, with the write barriers; 0 when the base's
// structure or the cache's epoch changed since, then putByValFromCompiledCode does the write.
// Allocating only requests a GC, which runs at the next safepoint (docs/architecture.md).
int32_t putReallocatingFromCompiledCode(CallFrame* callFrame, JSObject* base, const MegamorphicCache::StoreEntry* entry, int32_t tag, int32_t payload)
{
    VM& vm = callFrame->codeBlock()->vm();
    StructureID oldStructureID = entry->m_oldStructureID;
    if (!entry->m_reallocating || entry->m_epoch != megamorphicEpoch(vm.ensureMegamorphicCache()) || base->structureID() != oldStructureID) [[unlikely]]
        return 0;
    SlowPathFrameTracer tracer(vm, callFrame);
    Structure* oldStructure = oldStructureID.decode();
    Structure* newStructure = entry->m_newStructureID.decode();
    PropertyOffset offset = entry->m_offset;
    auto bits = static_cast<uint64_t>(static_cast<uint32_t>(tag)) << 32 | static_cast<uint32_t>(payload);
    Butterfly* butterfly = base->allocateMoreOutOfLineStorage(vm, oldStructure->outOfLineCapacity(), newStructure->outOfLineCapacity());
    base->nukeStructureAndSetButterfly(vm, oldStructureID, butterfly);
    base->putDirectOffset(vm, offset, JSValue::decode(static_cast<EncodedJSValue>(bits)));
    base->setStructure(vm, newStructure);
    ensureStillAliveHere(oldStructure);
    ensureStillAliveHere(newStructure);
    return 1;
}

// A FunctionRareData as reifyName leaves a new one: its fields after the cell's header (the
// executable cleared), copied by setFunctionName in compiled code. Taken from the first such rare
// data of the thread, which a site's fill (setFunctionNameFromCompiledCode) checks before that.
static_assert(!(sizeof(FunctionRareData) % sizeof(uint32_t)));
thread_local std::array<uint32_t, sizeof(FunctionRareData) / sizeof(uint32_t)> functionRareDataTemplate;
thread_local bool hasFunctionRareDataTemplate;

// set_function_name after its site's path in compiled code missed (emitSetFunctionName): the
// interpreter's slow path, then, where it named a function as the site's new_func_exp makes it
// (the site's structure and executable, no rare data, no butterfly) by a transition that added
// only `name` (ReadOnly, DontEnum) to its out-of-line storage, the site keeps what it did for this
// epoch, so the next such function is named in WASM.
UGPRPair setFunctionNameFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc, FunctionSite* site)
{
    if (logsCompiles()) [[unlikely]]
        countSlowEntry(SlowEntry::SlowPath, callFrame, pc);
    auto bytecode = pc->as<OpSetFunctionName>();
    CodeBlock* codeBlock = callFrame->codeBlock();
    VM& vm = codeBlock->vm();
    JSValue functionValue = callFrame->r(bytecode.m_function).jsValue();
    JSValue name = callFrame->r(bytecode.m_name).jsValue();
    auto* function = uncheckedDowncast<JSFunction>(functionValue.asCell());
    Structure* structure = function->structure();
    bool asMade = reinterpret_cast<uintptr_t>(structure) == site->structure && !function->butterfly() && !function->rareData()
        && reinterpret_cast<uintptr_t>(function->executable()) == site->executable && name.isString();
    UGPRPair result = llint_slow_path_set_function_name(callFrame, pc);
    if (!asMade || vm.exceptionForInspection())
        return result;
    Structure* named = function->structure();
    FunctionRareData* rareData = function->rareData();
    unsigned attributes = 0;
    PropertyOffset offset = named->get(vm, vm.propertyNames->name, attributes);
    if (named == structure || named->previousID() != structure || named->isDictionary() || !named->propertyAccessesAreCacheable()
        || !isOutOfLineOffset(offset) || attributes != (PropertyAttribute::ReadOnly | PropertyAttribute::DontEnum)
        || structure->outOfLineCapacity() || !named->outOfLineCapacity() || named->outOfLineSize() != 1
        || !function->butterfly() || !rareData || !rareData->hasReifiedName())
        return result;
    size_t bytes = named->outOfLineCapacity() * sizeof(EncodedJSValue);
    auto* allocator = vm.auxiliarySpace().allocatorFor(bytes, AllocatorForMode::EnsureAllocator).localAllocator();
    if (!allocator)
        return result;
    if (!hasFunctionRareDataTemplate) {
        memcpy(functionRareDataTemplate.data(), static_cast<const void*>(rareData), sizeof(FunctionRareData));
        functionRareDataTemplate[FunctionRareData::offsetOfExecutable() / sizeof(uint32_t)] = 0;
        hasFunctionRareDataTemplate = true;
    }
    auto* butterfly = reinterpret_cast<uint8_t*>(function->butterfly());
    site->namedStructureID = StructureID::encode(named).bits();
    site->nameDisplacement = reinterpret_cast<uint8_t*>(&function->butterfly()->propertyStorage()[offsetInOutOfLineStorage(offset)]) - butterfly;
    site->storageAllocator = reinterpret_cast<uintptr_t>(allocator);
    site->storageBytes = bytes;
    site->namedEpoch = callTargets(vm).epoch;
    return result;
}

bool equalsNull(CodeBlock* codeBlock, JSValue value)
{
    return value.isUndefinedOrNull() || (value.isCell() && value.asCell()->structure()->masqueradesAsUndefined(codeBlock->globalObject()));
}

// op_eq_null, op_neq_null: == null, also for objects that masquerade as undefined
template<typename Bytecode>
UGPRPair equalsNullFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc)
{
    auto bytecode = pc->as<Bytecode>();
    bool isNull = equalsNull(callFrame->codeBlock(), callFrame->r(bytecode.m_operand).jsValue());
    callFrame->uncheckedR(bytecode.m_dst) = jsBoolean(std::is_same_v<Bytecode, OpEqNull> ? isNull : !isNull);
    return encodeResult(pc, callFrame);
}

// op_jeq_null, op_jneq_null of a cell that masquerades as undefined: the target or the next
// instruction
template<typename Bytecode>
UGPRPair jumpIfNullFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc)
{
    auto bytecode = pc->as<Bytecode>();
    CodeBlock* codeBlock = callFrame->codeBlock();
    bool isNull = equalsNull(codeBlock, callFrame->r(bytecode.m_value).jsValue());
    if (isNull != std::is_same_v<Bytecode, OpJeqNull>)
        return encodeResult(instructionAt(pc, pc->size()), callFrame);
    int label = bytecode.m_targetLabel.target();
    return encodeResult(label ? instructionAt(pc, label) : codeBlock->outOfLineJumpTarget(pc), callFrame);
}

// op_typeof_is_undefined of a cell that masquerades as undefined
UGPRPair typeofIsUndefinedFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc)
{
    auto bytecode = pc->as<OpTypeofIsUndefined>();
    JSValue value = callFrame->r(bytecode.m_operand).jsValue();
    callFrame->uncheckedR(bytecode.m_dst) = jsBoolean(value.isUndefined() || (value.isCell() && equalsNull(callFrame->codeBlock(), value)));
    return encodeResult(pc, callFrame);
}

// op_switch_char, op_switch_string: the target, through the interpreter's slow path for
// scrutinees it takes, else the default (op_switch_imm is all in WASM, emitSwitchImm)
template<typename Bytecode>
UGPRPair switchFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc)
{
    auto bytecode = pc->as<Bytecode>();
    JSValue scrutinee = callFrame->r(bytecode.m_scrutinee).jsValue();
    if constexpr (std::is_same_v<Bytecode, OpSwitchString>)
        return llint_slow_path_switch_string(callFrame, pc);
    else {
        if (scrutinee.isString() && asString(scrutinee)->length() == 1)
            return llint_slow_path_switch_char(callFrame, pc);
        auto& table = callFrame->codeBlock()->unlinkedSwitchJumpTable(bytecode.m_tableIndex);
        return encodeResult(instructionAt(pc, table.defaultOffset()), callFrame);
    }
}

// put_by_id's cached transition: the prototypes still have the structures of the cache's chain,
// what the interpreter checks
int32_t structureChainMatches(Structure* structure, StructureChain* chain)
{
    StructureID* expected = chain->head();
    for (JSValue prototype = structure->storedPrototype(); prototype.isCell(); ++expected) {
        if (prototype.asCell()->structureID() != *expected)
            return 0;
        prototype = expected->decode()->storedPrototype();
    }
    return 1;
}

// An exception in a try of compiled code: whether its handler may take it (not a termination)
int32_t exceptionIsCatchable(CallFrame* callFrame, const JSInstruction*)
{
    VM& vm = callFrame->codeBlock()->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    Exception* exception = scope.exception();
    return exception && !vm.isTerminationException(exception);
}

// op_catch: the exception and its value into their registers, like the interpreter
UGPRPair catchFromCompiledCode(CallFrame* callFrame, const JSInstruction* pc)
{
    auto bytecode = pc->as<OpCatch>();
    VM& vm = callFrame->codeBlock()->vm();
    auto scope = DECLARE_THROW_SCOPE(vm);
    Exception* exception = scope.exception();
    if (!scope.tryClearException())
        return encodeResult(exceptionInstructions(), callFrame);
    callFrame->uncheckedR(bytecode.m_exception) = exception;
    callFrame->uncheckedR(bytecode.m_thrownValue) = exception->value();
    return encodeResult(pc, callFrame);
}

// What the out-of-line function of an instruction returns (Compiler::emitOutOfLineFunction): it was
// done, it jumped (a conditional jump), or an exception is pending
constexpr int32_t outOfLineDone = 0;
constexpr int32_t outOfLineJumped = 1;
constexpr int32_t outOfLineException = 2;

// The interpreter's slow path for an out-of-line function: its status instead of the next
// instruction (a value's slow path returns its own instruction, a jump's the target or the next one)
template<SlowPath slowPath, bool isJump>
UGPRPair outOfLineSlowPath(CallFrame* callFrame, const JSInstruction* pc)
{
    const void* next;
    const void* unused;
    if (logsCompiles()) [[unlikely]]
        countSlowEntry(SlowEntry::OutOfLineSlowPath, callFrame, pc);
    decodeResult(slowPath(callFrame, pc), next, unused);
    int32_t status = outOfLineDone;
    if (next == exceptionInstructions())
        status = outOfLineException;
    else if (isJump && next != instructionAt(pc, pc->size()))
        status = outOfLineJumped;
    return makeUGPRPair(status, 0);
}

// The opcodes with an out-of-line function (Compiler::emitOutOfLineFunction)
constexpr OpcodeID outOfLineOpcodes[] = { op_add, op_sub, op_mul, op_div, op_mod, op_bitand, op_bitor, op_bitxor, op_lshift, op_rshift, op_urshift,
    op_less, op_lesseq, op_greater, op_greatereq, op_eq, op_neq, op_stricteq, op_nstricteq, op_jless, op_jlesseq, op_jgreater, op_jgreatereq,
    op_jnless, op_jnlesseq, op_jngreater, op_jngreatereq, op_jeq, op_jneq, op_jstricteq, op_jnstricteq };

// The out-of-line slow path of an opcode that has an out-of-line function
SlowPath outOfLineSlowPathOf(OpcodeID opcode)
{
    switch (opcode) {
#define BL_JIT_VALUE(name, slowPath) case op_##name: return outOfLineSlowPath<slowPath, false>;
#define BL_JIT_JUMP(name) case op_##name: return outOfLineSlowPath<llint_slow_path_##name, true>;
    BL_JIT_VALUE(add, slow_path_add)
    BL_JIT_VALUE(sub, slow_path_sub)
    BL_JIT_VALUE(mul, slow_path_mul)
    BL_JIT_VALUE(div, slow_path_div)
    BL_JIT_VALUE(mod, slow_path_mod)
    BL_JIT_VALUE(bitand, slow_path_bitand)
    BL_JIT_VALUE(bitor, slow_path_bitor)
    BL_JIT_VALUE(bitxor, slow_path_bitxor)
    BL_JIT_VALUE(lshift, slow_path_lshift)
    BL_JIT_VALUE(rshift, slow_path_rshift)
    BL_JIT_VALUE(urshift, slow_path_urshift)
    BL_JIT_VALUE(less, llint_slow_path_less)
    BL_JIT_VALUE(lesseq, llint_slow_path_lesseq)
    BL_JIT_VALUE(greater, llint_slow_path_greater)
    BL_JIT_VALUE(greatereq, llint_slow_path_greatereq)
    BL_JIT_VALUE(eq, slow_path_eq)
    BL_JIT_VALUE(neq, slow_path_neq)
    BL_JIT_VALUE(stricteq, slow_path_stricteq)
    BL_JIT_VALUE(nstricteq, slow_path_nstricteq)
    BL_JIT_JUMP(jless)
    BL_JIT_JUMP(jlesseq)
    BL_JIT_JUMP(jgreater)
    BL_JIT_JUMP(jgreatereq)
    BL_JIT_JUMP(jnless)
    BL_JIT_JUMP(jnlesseq)
    BL_JIT_JUMP(jngreater)
    BL_JIT_JUMP(jngreatereq)
    BL_JIT_JUMP(jeq)
    BL_JIT_JUMP(jneq)
    BL_JIT_JUMP(jstricteq)
    BL_JIT_JUMP(jnstricteq)
#undef BL_JIT_VALUE
#undef BL_JIT_JUMP
    default:
        RELEASE_ASSERT_NOT_REACHED();
    }
}

// ToBoolean of a value that compiled code does not decide itself (BigInts, objects that masquerade
// as undefined), which never throws
int32_t toBooleanFromCompiledCode(JSGlobalObject* globalObject, int32_t tag, int32_t payload)
{
    auto bits = static_cast<uint64_t>(static_cast<uint32_t>(tag)) << 32 | static_cast<uint32_t>(payload);
    return JSValue::decode(static_cast<EncodedJSValue>(bits)).toBoolean(globalObject);
}

// Larger CodeBlocks (whole bundles run once as one function) stay interpreted: their module is 5
// to 8 times their bytecode, so up to about 2 MB of WASM here (Octane zlib's hot function of 130 KB
// of bytecode: 0.79 MB)
constexpr unsigned maximumBytecodeSize = 256000;

constexpr int32_t int32Tag = static_cast<int32_t>(JSValue::Int32Tag);
constexpr int32_t booleanTag = static_cast<int32_t>(JSValue::BooleanTag);
constexpr int32_t cellTag = static_cast<int32_t>(JSValue::CellTag);
constexpr int32_t emptyTag = static_cast<int32_t>(JSValue::EmptyValueTag);
constexpr int32_t lowestTag = static_cast<int32_t>(JSValue::LowestTag);

// The label of a jump (conditional or not), relative to the instruction (0: the out-of-line offset)
std::optional<int> jumpLabel(const JSInstructionStream::Ref& instruction)
{
    switch (instruction->opcodeID()) {
    case op_jundefined_or_null: return instruction->as<OpJundefinedOrNull>().m_targetLabel.target();
    case op_jnundefined_or_null: return instruction->as<OpJnundefinedOrNull>().m_targetLabel.target();
    case op_jeq_null: return instruction->as<OpJeqNull>().m_targetLabel.target();
    case op_jneq_null: return instruction->as<OpJneqNull>().m_targetLabel.target();
    case op_jeq_ptr: return instruction->as<OpJeqPtr>().m_targetLabel.target();
    case op_jneq_ptr: return instruction->as<OpJneqPtr>().m_targetLabel.target();
    case op_jmp: return instruction->as<OpJmp>().m_targetLabel.target();
    case op_jtrue: return instruction->as<OpJtrue>().m_targetLabel.target();
    case op_jfalse: return instruction->as<OpJfalse>().m_targetLabel.target();
    case op_jless: return instruction->as<OpJless>().m_targetLabel.target();
    case op_jlesseq: return instruction->as<OpJlesseq>().m_targetLabel.target();
    case op_jgreater: return instruction->as<OpJgreater>().m_targetLabel.target();
    case op_jgreatereq: return instruction->as<OpJgreatereq>().m_targetLabel.target();
    case op_jnless: return instruction->as<OpJnless>().m_targetLabel.target();
    case op_jnlesseq: return instruction->as<OpJnlesseq>().m_targetLabel.target();
    case op_jngreater: return instruction->as<OpJngreater>().m_targetLabel.target();
    case op_jngreatereq: return instruction->as<OpJngreatereq>().m_targetLabel.target();
    case op_jeq: return instruction->as<OpJeq>().m_targetLabel.target();
    case op_jneq: return instruction->as<OpJneq>().m_targetLabel.target();
    case op_jstricteq: return instruction->as<OpJstricteq>().m_targetLabel.target();
    case op_jnstricteq: return instruction->as<OpJnstricteq>().m_targetLabel.target();
    case op_jbelow: return instruction->as<OpJbelow>().m_targetLabel.target();
    case op_jbeloweq: return instruction->as<OpJbeloweq>().m_targetLabel.target();
    default: return std::nullopt;
    }
}

// The helper functions of compiled code on this thread: one runtime module (Compiler::compileRuntime)
// that every compiled module imports the helpers it calls from, instead of a copy of each in every
// module. Compiled at the thread's first compile, instantiated once (wasmJITInstallRuntime) and
// kept for the thread. Its code holds addresses of the VM and of the thread (the callee table, the
// megamorphic cache, the C loop's stack), so it serves one VM: another VM of the thread (a pooled
// thread, once the last one ended) gets a runtime of its own.
struct Runtime {
    WTF_DEPRECATED_MAKE_STRUCT_FAST_ALLOCATED(Runtime);
    // The VM by its identifier, which another VM at the same address does not have
    std::optional<VMIdentifier> vm;
    // The type of each helper, by its index in the module
    std::vector<Module::Type> types;
};

std::unique_ptr<Runtime>& threadRuntime()
{
    static thread_local std::unique_ptr<Runtime> runtime;
    return runtime;
}

class Compiler {
public:
    explicit Compiler(CodeBlock* codeBlock)
        : m_vm(codeBlock->vm())
    {
        m_outermostFrame.codeBlock = codeBlock;
    }
    // The compiler of the thread's runtime module (compileRuntime)
    explicit Compiler(VM& vm)
        : m_vm(vm)
    {
    }

    std::optional<std::vector<uint8_t>> compile();
    // The runtime module: every helper function of compiled code, exported by its index in
    // runtimeHelpers(), and each one's type into `types`
    std::vector<uint8_t> compileRuntime(std::vector<Module::Type>& types);
    OpcodeID unsupported() const { return m_unsupported; }
    bool tooLarge() const { return m_tooLarge; }
    size_t branchHints() const { return m_module.hintCount(); }
    // Call sites with an inlined callee (emitInlinedCall)
    size_t inlinedCalls() const { return m_inlinedCallees.size(); }
    // The callee of a call instruction that its compiled caller would inline once the callee
    // compiled, with its executable; else null
    static std::pair<FunctionExecutable*, CodeBlock*> inlinableCallee(VM&, CodeBlock* caller, const JSInstructionStream::Ref&);
    // Blocks after loop hints, by bytecode offset
    OffsetMap takeLoops() { return WTF::move(m_loops); }
    // The context of the compiled code, filled by the compile
    Context::Pointer takeContext() { return WTF::move(m_context); }

private:
    bool scan();
    // The first instruction it does not take, for the log
    OpcodeID m_unsupported { op_enter };
    bool m_tooLarge { false };
    void emitInstruction(const JSInstructionStream::Ref&, unsigned block);
    // The instructions of the current frame's basic block, from where its code starts
    void emitBlock(unsigned block);
    void emitTrapCheck(const JSInstructionStream::Ref&);
    // The work of a call at callEntry, in front of block 0
    void emitCallEntry();

    unsigned targetOf(const JSInstructionStream::Ref& instruction, int label) { return targetOf(codeBlock(), instruction, label); }
    static unsigned targetOf(CodeBlock* codeBlock, const JSInstructionStream::Ref& instruction, int label)
    {
        return instruction.offset() + (label ? label : codeBlock->outOfLineJumpOffset(instruction));
    }
    // Bytecode offsets a switch can go to, its default first
    Vector<unsigned> switchTargets(const JSInstructionStream::Ref&);

    static constexpr uint32_t noLocal = UINT32_MAX;
    // An operand of an instruction as its fast paths see it: a register of the frame or a
    // constant, or in a helper function that does the fast paths of all instructions of a
    // kind (emitFastPathFunction) locals with its tag and payload (an input) or with the address
    // of its register (the destination)
    struct Operand {
        Operand(VirtualRegister reg)
            : reg(reg)
        {
        }
        static Operand value(uint32_t tagLocal, uint32_t payloadLocal)
        {
            Operand operand { VirtualRegister() };
            operand.tag = tagLocal;
            operand.payload = payloadLocal;
            return operand;
        }
        static Operand at(uint32_t addressLocal)
        {
            Operand operand { VirtualRegister() };
            operand.address = addressLocal;
            return operand;
        }
        bool inLocals() const { return tag != noLocal; }
        bool isConstant() const { return !inLocals() && address == noLocal && reg.isConstant(); }
        VirtualRegister reg;
        uint32_t tag { noLocal };
        uint32_t payload { noLocal };
        uint32_t address { noLocal };
    };

    // Value of an operand: tag or payload, from the frame, the constant pool or locals; a register
    // of the frame from the register cache when it holds it, else from memory into the cache
    void loadTag(const Operand&);
    void loadPayload(const Operand&);
    // Tag and payload into the locals
    void load(const Operand&, uint32_t tagLocal, uint32_t payloadLocal);
    void storeTagAndPayload(const Operand&, uint32_t tagLocal, uint32_t payloadLocal);
    void storeTag(const Operand&, int32_t tag, uint32_t payloadLocal);
    // The local that keeps the current instruction's result payload for later instructions
    // (beginResult) when the operand is that result, else noLocal: code that computes the payload
    // into it saves a copy
    uint32_t resultPayloadLocal(const Operand&);
    void storeInt32(const Operand& operand, uint32_t payloadLocal) { storeTag(operand, int32Tag, payloadLocal); }
    void storeBoolean(const Operand& operand, uint32_t payloadLocal) { storeTag(operand, booleanTag, payloadLocal); }
    void storeCell(const Operand& operand, uint32_t payloadLocal) { storeTag(operand, cellTag, payloadLocal); }
    // A double in the register's 8 bytes. `reloaded`: the instruction's code loads its result from
    // the frame after this store (resultFromMemory), so the register cache keeps it.
    void storeDouble(const Operand& operand, uint32_t doubleLocal, bool reloaded = false)
    {
        storeDoubleOf(operand, [&] { m_body->localGet(doubleLocal); }, reloaded);
    }
    // The same with the double that `value` pushes
    template<typename Value> void storeDoubleOf(const Operand&, const Value&, bool reloaded = false);
    // The tag and the payload that `payload` pushes
    template<typename Payload> void storeTagWithPayload(const Operand& operand, int32_t tag, const Payload& payload)
    {
        address(operand);
        payload();
        // After `payload`, which may read the register itself
        forgetStored(operand);
        keepStored(operand, false);
        m_body->i32Store(slot(operand) + PayloadOffset);
        address(operand);
        m_body->i32Const(tag);
        keepStored(operand, true, tag);
        m_body->i32Store(slot(operand) + TagOffset);
    }
    void address(const Operand&);
    // Offset of a register from the base (0 for an address in a local)
    uint32_t slot(const Operand&) const;
    // Pushes the address of a register (the destination a fast path function writes)
    void registerAddress(VirtualRegister);

    // The register cache: within a basic block the tag and the payload of a register that the
    // compiled function read are kept in WASM locals of a pool, so further reads take the local
    // instead of memory. Memory stays the truth: every store still writes the frame, so at every
    // safepoint every value is in its register (#60) and frames look like the interpreter's. A
    // value holds only within the WASM scope (FunctionBody::scope) where its local was set, and it
    // is dropped where its register may change otherwise: at every block start, at every store of
    // compiled code to the register, when the register's address goes to a function, after a WASM
    // loop starts and after a call of the current instruction (a slow path, a function of the
    // module, a callee) for the registers that call may write (registerClobbers).
    struct CachedValue {
        int reg { 0 };
        bool isTag { false };
        bool valid { false };
        // Held for the destination of the current instruction (beginResult)
        bool reserved { false };
        // The local, or the tag itself for a known tag (m_knownTags)
        uint32_t local { 0 };
        int32_t tag { 0 };
        FunctionBody::Scope scope;
        uint64_t lastUse { 0 };
    };
    static constexpr unsigned registerCacheSize = 32;
    static constexpr unsigned knownTagCount = 16;
    // The local holding the operand's tag or payload here, if any
    std::optional<uint32_t> cachedValue(const Operand&, bool isTag);
    // The tag a register has here for sure: a constant's, or that of a store of this block (int32
    // results, booleans, cells after a type check)
    std::optional<int32_t> knownTag(VirtualRegister);
    // Known doubles: the f64 local that holds a register's double here for sure (it was stored by
    // the one path of an instruction that makes a double of known numbers). Dropped by the rules of
    // the other cached values; the frame still has every value.
    static constexpr unsigned knownDoubleCount = 8;
    std::optional<uint32_t> knownDouble(VirtualRegister);
    // A local of the pool for the double the current instruction stores into the register on its
    // only path: the caller computes into it, stores it and then calls keepDouble
    std::optional<uint32_t> newDoubleLocal();
    void keepDouble(VirtualRegister, uint32_t local);
    // A constant number, a known int32 or a known double
    bool knownNumber(VirtualRegister reg) { return (reg.isConstant() && codeBlock()->getConstant(reg).isNumber()) || knownTag(reg) == int32Tag || knownDouble(reg); }
    // A known number that is no int32: a known double or a constant double
    bool knownNonInt32Number(VirtualRegister reg) { return (reg.isConstant() && codeBlock()->getConstant(reg).isDouble()) || knownDouble(reg); }
    // May hold a cell: no known tag of another kind and no known double
    bool maybeCell(VirtualRegister reg) { return !knownDouble(reg) && knownTag(reg).value_or(cellTag) == cellTag; }
    // After the value of a store to the operand is pushed: keeps it for later reads of the block,
    // in a local of the pool or (a constant tag) as a known tag
    void keepStored(const Operand&, bool isTag, std::optional<int32_t> constantTag = std::nullopt);
    // The destination of the current instruction in two locals of the pool on every path to its
    // end, when later instructions of the block read it: every store to it in the instruction's
    // branches sets them (keepStored), and after a slow path that wrote it resultFromMemory loads
    // it into them. `slowPathTag` is the tag the instruction's slow path always stores (booleans
    // of comparisons). endResult makes them the register's values at the instruction's end.
    void beginResult(VirtualRegister, std::optional<int32_t> slowPathTag = std::nullopt);
    void resultFromMemory();
    void endResult();
    // beginResult until the emitter returns
    struct ResultScope {
        ResultScope(Compiler& compiler, VirtualRegister reg, std::optional<int32_t> slowPathTag = std::nullopt)
            : compiler(compiler)
        {
            compiler.beginResult(reg, slowPathTag);
        }
        ~ResultScope() { compiler.endResult(); }
        Compiler& compiler;
    };
    struct Result {
        int reg { 0 };
        CachedValue* tag { nullptr };
        CachedValue* payload { nullptr };
        std::optional<int32_t> slowPathTag;
        // The constant tag every path stored, if they agree
        std::optional<int32_t> sameTag;
        bool tagsDiffer { false };
        // A path stored another way (a double): nothing is kept
        bool abandoned { false };
    };
    std::optional<Result> m_result;
    template<typename Function> void forEachCachedValue(const Function& function)
    {
        for (auto& value : m_registerCache)
            function(value);
        for (auto& value : m_knownTags)
            function(value);
        for (auto& value : m_knownDoubles)
            function(value);
    }
    // A slot of the pool for the operand's tag or payload, whose local the caller sets: none that
    // the current instruction used, whose code may read its local again
    CachedValue* newCachedValue(const Operand&, bool isTag, FunctionBody::Scope);
    // A read of a register that later instructions of the block read again: a load of it at the
    // start of the current instruction into a local of the pool, so this read and the next ones
    // take the local (a register read once in a block costs what it did before)
    std::optional<uint32_t> cacheOnRead(const Operand&, bool isTag);
    // Where the current instruction's code starts, and its calls and loops so far
    size_t m_instructionStart { 0 };
    FunctionBody::Scope m_instructionScope;
    uint32_t m_instructionCalls { 0 };
    uint32_t m_instructionLoops { 0 };
    uint64_t m_instructionClock { 0 };
    unsigned m_instructionIndex { 0 };
    // Which registers the instructions of a basic block read again later in it
    struct RegisterReuse {
        // Registers it reads and later instructions of the block read again
        Vector<int, 4> readAgain;
        // Registers it writes and later instructions of the block read
        Vector<int, 2> writtenAndRead;
    };
    void computeRegisterReuse(unsigned start, unsigned end);
    bool isCacheable(const Operand&) const;
    // Drops values that changed or may have changed: the register's, every one (block starts), or
    // after calls of the current instruction those of the registers it may write
    void forgetRegister(const Operand&);
    // At a store to the register: its old values go, but those of the current instruction's result
    // only at its end (endResult), so the instruction's other branches still read them
    void forgetStored(const Operand&);
    void invalidateRegisterCache();
    void syncRegisterCache();
    // The registers that calls of the instruction may change: its definitions (JSC's own analysis
    // of what each bytecode writes), for a call also the frame of the callee, which overlaps the
    // caller's registers from its argv; every register for the rest of calls and eval, iterators,
    // arguments objects, traps and the generic slow paths
    void setRegisterClobbers(const JSInstructionStream::Ref&);
    CachedValue m_registerCache[registerCacheSize];
    CachedValue m_knownTags[knownTagCount];
    unsigned m_nextKnownTag { 0 };
    CachedValue m_knownDoubles[knownDoubleCount];
    bool m_registerCacheOn { false };
    uint64_t m_registerCacheClock { 0 };
    uint32_t m_registerCacheCalls { 0 };
    uint32_t m_registerCacheLoops { 0 };
    Vector<int, 4> m_clobbers;
    // Registers from this offset down also change at a call (its callee's frame)
    std::optional<int> m_clobbersBelow;
    bool m_clobbersAll { false };
    // Pushes whether the tag in the local is a number's (int32 or double)
    void isNumberTag(uint32_t tagLocal);
    // Pushes a number operand as f64, its tag in the local
    void loadNumber(const Operand&, uint32_t tagLocal);
    // Pushes the JSType of the cell in the local
    void cellType(uint32_t cellLocal);
    // The write barrier of the cell in the local, like the interpreter's
    void writeBarrier(uint32_t cellLocal);
    // The interpreter's barrier on a store of `value` into `base`: when both are cells
    void writeBarrierOnOperands(const Operand& base, const Operand& value);
    // The same into a cell known now (the global object)
    // The barrier on the cell in a field of the context (the global object or its lexical environment)
    void writeBarrierOnContextCell(ptrdiff_t field, const Operand& value);

    // Calls a slow path of the interpreter for the instruction; leaves the returned instruction
    // pointer in m_next, and on an exception goes to the instruction's handler (a try around it)
    // or returns 1
    void callSlowPath(SlowPath, const JSInstructionStream::Ref&);
    // The same for a call: compiled callees in WASM (emitCompiledCall), the rest through
    // callFromCompiledCode or callVarargsFromCompiledCode; a tail call leaves the function
    // (emitTailCallExit)
    template<typename Bytecode> void emitCall(const JSInstructionStream::Ref&);
    // A host function in WASM at a call site whose callee a get_by_id read by its name (the
    // names of the current basic block's get_by_id destinations in its frame's calleeNames): sets
    // m_next when the callee was that host function and it did the call
    void emitHostIntrinsic(HostCall, VirtualRegister callee, unsigned argv, unsigned argc, VirtualRegister dst);
    // The intrinsics of objects (isObjectIntrinsic), each a function of the runtime module
    void emitObjectIntrinsic(HostCall, const Operand& callee, const Operand& thisValue, const Operand& first, const Operand& second, VirtualRegister dst);
    // Returns 0 from the function unless the callee is a JSFunction of the host function
    void returnUnlessHostFunction(uint32_t function, uint32_t calleeTag, uint32_t callee, uint32_t scratch);
    // The rare data of the object's structure, or returns 0 without one
    void structureRareData(uint32_t object, uint32_t rareData);
    // A new array of the realm in the context over the copy-on-write butterfly's data
    void newCopyOnWriteArray(uint32_t butterfly);
    // Returns 0 unless the callee's realm is the context's and that has no bad time
    void returnUnlessOwnRealm(uint32_t callee);
    void emitObjectKeysFunction(CachedPropertyNamesKind);
    void emitHasOwnFunction(bool enumerable);
    void emitObjectToStringFunction();
    void emitIsArrayFunction();
    void emitArrayConcatFunction();
    void emitCallCustomGetterFunction();
    void emitKeyIndexFunction();
    void emitDataViewRead(HostIntrinsic, const Operand& view, const Operand& index, std::optional<Operand> littleEndian, VirtualRegister dst);
    std::optional<HostCall> calleeIntrinsic(const JSInstructionStream::Ref&, VirtualRegister callee, unsigned argc);
    void emitCompiledCall(const JSInstructionStream::Ref&, VirtualRegister callee, unsigned argc, unsigned argv, VirtualRegister dst, bool isConstruct);
    void emitTailCallExit(const JSInstructionStream::Ref&);
    static constexpr int32_t compiledCallNotDone = 2;
    // Lookups of the VM's megamorphic cache for string keys (keyed reads and writes)
    void emitKeyedLoadFunction();
    // byUid: the key is a uid (megamorphicPutById); define: only transitions, which add the
    // property as a definition does (put_by_val_direct), no replacement and no keyed site
    void emitKeyedStoreFunction(bool byUid, bool define = false);
    // The helper functions of compiled code: in the thread's runtime module (compileRuntime), which
    // every compiled module imports the ones it calls from, except the small ones that a module
    // calling them holds a copy of (inModule). OutOfLine is one function per opcode, StringAdd that
    // of op_add with the ropes of two strings (sites whose profile saw an operand that is no number).
    enum class Helper : uint8_t { CompiledCall, KeyedLoad, KeyedStore, SlowPathCall, GetById, GetByVal, PutByVal, ResolveScope, GetFromScope, PutToScope, OutOfLine, ToBoolean, NewArray, NewArrayBuffer, MegamorphicGetById, InstanceOf, TypeOf, NewObject, CreateThis, NewLexicalEnvironment, PutById, MegamorphicPutById, NewDirectArguments, VarargsFrame, CompiledCallMiss, CompiledTailCalls, NewFunction, NewRope, StringAdd, InlinedFrame, InlinedLeave, StringEquals, CompiledCallHost, CallGetter, TypeClass, InByVal, EnumeratorNext, EnumeratorGetByVal, PutByValDirect, NewArrayWithSpecies, KeyedDefine, SetFunctionName, NewClonedArguments, InById, ObjectPropertyNames, ObjectPropertySymbols, HasOwn, HasOwnEnumerable, ObjectToString, IsArray, ArrayConcat, CallCustomGetter, KeyIndex };
    static constexpr Helper lastHelper = Helper::KeyIndex;
    // Once the fast paths of getByVal or putByVal missed (m_next): for a string key that is an index
    // the same function again, its operands pushed by the argument with the index in m_b
    // The functions of calls in the runtime module: compiledCall, its miss path and tail calls
    void emitCompiledCallFunction(Helper);
    // The helpers that stay in each module that calls them: the out-of-line functions of
    // arithmetic, bitwise operators and relational comparisons, ToBoolean, the slow path call and
    // the ends of inlined calls, 17 to 200 bytes each. V8 inlines a function of the same module of
    // at most 500 bytes into a hot caller, never one of another instance: imported from the runtime
    // module, the double arithmetic of Octane's NavierStokes took twice the cycles (and an inlined
    // call's frame half its gain). None of the runtime's helpers calls them.
    static bool inModule(Helper, OpcodeID);
    // The helpers of the runtime module, in the order of its functions
    static const Vector<std::pair<Helper, OpcodeID>>& runtimeHelpers();
    static size_t runtimeHelperIndex(Helper, OpcodeID);
    static std::string helperName(Helper, OpcodeID);
    // Calls the helper: in compiled code its import (numbered in the order the sites first need
    // them, so equal code writes equal bytes) or the module's copy (after the compiled function, in
    // the same order), in the runtime module its function there
    void callHelper(Helper, OpcodeID = op_nop);
    void emitHelper(Helper, OpcodeID);
    // The compiled module's imports by their index in runtimeHelpers(), and its own helpers
    Vector<uint32_t> m_imports;
    Vector<std::pair<Helper, OpcodeID>> m_moduleHelpers;
    bool m_hasDoubleArithmetic { false };
    void emitModuleHelpers();
    // In a helper function that takes the context: its parameter (pushContext)
    uint32_t m_helperContext { noLocal };
    // A helper function that does the fast paths of all instructions of a kind, emitted by
    // `emit` with the scratch locals of its own: returns m_next (1 when a fast path did it). One
    // copy for all sites instead of one per site keeps the compiled code small, which large
    // functions need: their code no longer fit the processor's instruction caches (#630).
    template<typename Emit> void emitFastPathFunction(std::span<const ValueType> parameters, const Emit&);
    void addScratchLocals();
    // (frame, instruction, slow path) -> the slow path's result: the call through the table once
    void emitSlowPathCallFunction();
    // The two ends of an inlined call (emitInlinedCall), one copy per module
    void emitInlinedFrameFunction();
    void emitInlinedLeaveFunction();
    void emitGetByIdFunction();
    void emitMegamorphicGetByIdFunction();
    void emitGetByValFunction();
    // In the runtime's getByVal, with the frame and the call site bits of the instruction in locals
    // (for getters that keyedLoad calls)
    void getByValFastPaths(const Operand& dst, const Operand& base, const Operand& property, uint32_t frameLocal, uint32_t bitsLocal, uint32_t siteLocal);
    // An int32 index (m_b) of the DirectArguments in m_d that overrode nothing, from its storage
    void directArgumentsElement(const Operand& dst);
    // An int32 index (m_b) of the ScopedArguments in m_d: a mapped argument (getIndexQuickly) of
    // an object that overrode nothing, from its scope's variable or its overflow storage
    void scopedArgumentsElement(const Operand& dst);
    void emitPutByValFunction();
    void putByValFastPaths(const Operand& base, const Operand& property, const Operand& value, uint32_t siteLocal);
    void emitResolveScopeFunction();
    void emitGetFromScopeFunction();
    // The fast path of one resolve type: the scope's payload and the metadata's address in the
    // locals, fastPathDone() when it stored the destination. A global property's offset is inline
    // or out of line as `outOfLine` says, both when it has no value.
    void resolveScopeFastPath(ResolveType, uint32_t scopeLocal, uint32_t metadataLocal, const Operand& dst);
    void getFromScopeFastPath(ResolveType, uint32_t scopeLocal, uint32_t metadataLocal, const Operand& dst, std::optional<bool> outOfLine = std::nullopt);
    // Pushes whether no sloppy eval or `with` added a variable to a scope yet (the realm's var
    // injection watchpoint): the WithVarInjectionChecks types are then their plain ones, like the
    // interpreter's varInjectionCheck
    void noVarInjection();
    // Whether a site of the global resolve type gets its fast path inline
    static bool inlinesGlobalAccess(ResolveType);
    void emitPutToScopeFunction();
    void closureVariableAddress(const Operand& scope, const void* operand);
    // Pushes the address of the cache entry for the base's structure ID in `structureLocal` and
    // the key in `uidLocal`, or returns 0 from the helper function when neither table has a current
    // one (JSC's lookup: the primary table, then the secondary one)
    void findMegamorphicEntry(uint32_t structureLocal, uint32_t uidLocal, uint32_t hashShift, uint32_t primaryMask, ptrdiff_t primaryOffset, uint32_t secondaryShift, uint32_t secondaryMask, ptrdiff_t secondaryOffset, size_t entrySize, ptrdiff_t structureOffset, ptrdiff_t uidOffset, ptrdiff_t epochOffset, std::optional<uint32_t> missBlock = std::nullopt);
    // The uid of a key into the local: a symbol's, a string's atom (of whose text an atom exists, a
    // rope's if it resolves on the stack), else returns 0 from the helper
    void keyUid(uint32_t keyLocal, uint32_t uidLocal, std::optional<uint32_t> missBlock = std::nullopt);
    void returnMiss(std::optional<uint32_t> missBlock);
    // After a helper's call: its result into m_next, an exception to the handler or out
    void checkException(const JSInstructionStream::Ref&);
    // There is an exception: to the instruction's handler or out
    void exceptionExit(const JSInstructionStream::Ref&);
    // Out of the frame with its exception (no handler of it takes it): the outermost frame returns
    // 1, an inlined callee goes to the exception exit of its call; exceptionOutIf when the value
    // on the stack is not 0
    void exceptionOut();
    void exceptionOutIf();
    // Fast paths mark m_next when they did the instruction; the slow path does it otherwise
    void beginFastPaths();
    void fastPathDone();
    // (and a result of the instruction from memory after the slow path, unless `reload` is false)
    void endFastPaths(SlowPath, const JSInstructionStream::Ref&, bool reload = true);
    // To the block of the bytecode offset, from any depth within the block's code
    void jumpTo(unsigned targetOffset, unsigned fromBlock);
    // Jumps when the slow path (just called) returned the target
    void jumpIfSlowPathReturned(unsigned targetOffset, unsigned fromBlock);

    // Out-of-line functions: what arithmetic, comparisons and equality do beyond two int32 (doubles,
    // ToInt32, cells) and their slow path, one helper function per opcode for all its sites,
    // (frame, instruction, tag and payload of both operands[, destination address]) -> status
    // (outOfLineDone, outOfLineJumped, outOfLineException). The sites keep the int32 path inline:
    // with everything inline such an instruction was 200 to 270 bytes of WASM.
    void emitOutOfLineFunction(OpcodeID, bool strings = false);
    // Calls the opcode's out-of-line function (or StringAdd) with the operands (their tags already
    // in the locals) and handles an exception; a jump's status (whether it jumps) stays on the stack
    // (`reload` false: the caller loads the result from the frame, resultFromMemory)
    void callOutOfLine(const JSInstructionStream::Ref&, VirtualRegister lhs, uint32_t lhsTag, VirtualRegister rhs, uint32_t rhsTag, std::optional<VirtualRegister> dst, Helper = Helper::OutOfLine, bool reload = true);
    // The tag of an operand into a local (nothing for a constant, whose tag is known), and back:
    // returns the local, the given one or the register cache's
    uint32_t tagInto(VirtualRegister, uint32_t tagLocal);
    void pushTag(VirtualRegister, uint32_t tagLocal);
    // Pushes whether both operands are int32, their tags in the locals of tagInto (a constant's or a
    // known tag decides it while compiling)
    void bothInt32(VirtualRegister lhs, uint32_t lhsTag, VirtualRegister rhs, uint32_t rhsTag);
    bool knownInt32(VirtualRegister reg) { return knownTag(reg) == int32Tag; }
    // Whether both operands are int32 as far as the compile knows: true (both known int32), false
    // (one is known to be something else, a double too), or unknown
    std::optional<bool> knownBothInt32(VirtualRegister lhs, VirtualRegister rhs);
    // Pushes whether both operands are numbers (int32 or double), their tags in the locals of
    // tagInto (known numbers need no check); false when both are known numbers
    bool bothNumbers(VirtualRegister lhs, uint32_t lhsTag, VirtualRegister rhs, uint32_t rhsTag);
    // Pushes a number operand as f64: a constant, a known double's local, a known int32's payload
    // converted, else by its tag (in the local of tagInto) the payload converted or the double
    void pushNumber(VirtualRegister, uint32_t tagLocal);
    // Whether the site's profile (BinaryArithProfile, filled by the interpreter before the compile)
    // saw a number that is no int32 among its operands: such a site gets an inline path for numbers
    bool profileSawDouble(const JSInstructionStream::Ref&);
    // add, sub, mul and div of two known numbers of which one is no int32: the double on the one
    // path, kept as a known double. Returns false (nothing emitted) for other operands.
    bool emitKnownDoubleArithmetic(VirtualRegister dst, VirtualRegister lhs, VirtualRegister rhs, uint8_t f64Op);
    // Jumps to the target when the value on the stack is not 0
    void jumpIf(unsigned targetOffset, unsigned fromBlock);
    template<typename Bytecode> void emitArithmetic(const JSInstructionStream::Ref&, uint8_t i64Op);
    void emitDivide(const JSInstructionStream::Ref&);
    // The quotient in the local as the interpreter stores it: of two int32 operands an int32 when it
    // is one (not -0), else (and of other numbers) the double. `int32Operands` pushes whether the
    // operands were int32 when `knownInt32Operands` does not tell.
    template<typename Int32Operands> void storeQuotient(const Operand& dst, uint32_t quotientLocal, std::optional<bool> knownInt32Operands, const Int32Operands&, bool reloaded);
    // ToInt32 of a number register inline: pushes whether it converts, the int32 in `resultLocal`
    void toInt32(const Operand&, uint32_t tagLocal, uint32_t resultLocal, uint32_t doubleLocal);
    template<typename Bytecode> void emitBitOp(const JSInstructionStream::Ref&, uint8_t i32Op);
    template<typename Bytecode> void emitCompare(const JSInstructionStream::Ref&, unsigned block, uint8_t i32Op);
    template<typename Bytecode> void emitEquality(const JSInstructionStream::Ref&, unsigned block, bool negate);
    bool strictEqualsAtom(VirtualRegister constant, VirtualRegister other, uint32_t otherTag);
    void strictEqualsWithoutCall(VirtualRegister lhs, uint32_t lhsTag, VirtualRegister rhs, uint32_t rhsTag);
    // (string, string) -> 0 unequal, 1 equal, 2 unknown, in each module that calls it (V8 inlines
    // it): strings and substrings of another length, the same characters, two 8-bit ones of up to
    // 32 characters in i64 words
    void emitStringEqualsFunction();
    // When the GetterSetter in the local holds JSC's typed array `length` getter and the base is a
    // typed view of a fixed length: emits `found` (which leaves) with the length in the local
    template<typename Found> void typedArrayLengthGetter(uint32_t getterSetterLocal, uint32_t baseLocal, uint32_t scratchLocal, uint32_t lengthLocal, const Found&);
    // Stores a length (an int32, or a double above INT32_MAX like jsNumber) at the address in the local
    void storeLength(uint32_t addressLocal, uint32_t lengthLocal);
    template<typename Bytecode> void emitConditionJump(const JSInstructionStream::Ref&, unsigned block, bool jumpIfTrue);
    // below, beloweq, jbelow, jbeloweq: two uint32 values as their int32 payloads, compared unsigned
    template<typename Bytecode> void emitUnsignedCompare(const JSInstructionStream::Ref&, unsigned block, uint8_t i32Op);
    // instanceof on the interpreter's cached path in the runtime's helper (emitInstanceOfFunction),
    // else its slow path
    void emitInstanceOf(const JSInstructionStream::Ref&);
    void emitInstanceOfFunction();
    // typeof of primitives, functions and plain objects and arrays in the runtime's helper
    // (emitTypeOfFunction), else the slow path
    void emitTypeOf(const JSInstructionStream::Ref&);
    void emitTypeOfFunction();
    // is_callable, typeof_is_object and typeof_is_function by the class of the value
    // (emitTypeClassFunction), the rest through their slow paths
    void emitTypeClassTest(const JSInstructionStream::Ref&, VirtualRegister dst, VirtualRegister operand, SlowPath);
    void emitTypeClassFunction();
    // `in` of an int32 index of an array and of an atom through the megamorphic cache's entries
    // (emitInByValFunction), else inByValFromCompiledCode
    void emitInByVal(const JSInstructionStream::Ref&);
    void emitInByValFunction(bool byUid);
    void emitInById(const JSInstructionStream::Ref&);
    // for-in's next name and its read of the property (emitEnumeratorNextFunction,
    // emitEnumeratorGetByValFunction), like JSC's baseline JIT, else their slow paths
    void emitEnumeratorNext(const JSInstructionStream::Ref&);
    void emitEnumeratorNextFunction();
    void emitEnumeratorGetByVal(const JSInstructionStream::Ref&);
    void emitEnumeratorGetByValFunction();
    // put_by_val_direct of an int32 index into an array's butterfly (emitPutByValDirectFunction)
    void emitPutByValDirect(const JSInstructionStream::Ref&);
    void emitPutByValDirectFunction();
    template<typename Bytecode> void emitIncrement(const JSInstructionStream::Ref&, int32_t delta, SlowPath);
    void emitMod(const JSInstructionStream::Ref&);
    void emitNot(const JSInstructionStream::Ref&);
    // ToBoolean into m_c, and m_e whether it is known: booleans, int32, doubles, undefined, null,
    // strings and objects (not those that masquerade as undefined)
    void emitToBoolean(const Operand&);
    // (tag, payload, context) -> ToBoolean, what emitToBoolean does not know through C++
    void emitToBooleanFunction();
    // Pushes ToBoolean of the register (0 or not): booleans and int32 inline, the rest through the
    // runtime's helper
    void toBoolean(VirtualRegister);
    // The characters of the string in the local, which is no rope or the substring of another
    // string, into the locals: address, length and the 8-bit flag (StringImpl::flagIs8Bit() or 0);
    // for another rope out of the innermost block. Uses m_g.
    void stringCharacters(uint32_t stringLocal, uint32_t dataLocal, uint32_t lengthLocal, uint32_t is8BitLocal);
    template<typename Result> void compareCharacters(uint32_t first, uint32_t firstIs8Bit, uint32_t second, uint32_t secondIs8Bit, uint32_t lengthLocal, const Result&);
    void emitNegate(const JSInstructionStream::Ref&);
    // dst = src when it is a number (`numbers`), any other non-cell (`immediates`) or a cell the
    // condition (pushing a boolean, the cell in m_a) takes; else the slow path
    template<typename CellCondition> void emitCopyIf(const JSInstructionStream::Ref&, VirtualRegister dst, VirtualRegister src, bool numbers, bool immediates, const CellCondition&, SlowPath);
    // dst = a boolean of the operand: `condition` pushes it from the tag in m_t1 and payload in m_a
    template<typename Condition> void emitIs(VirtualRegister dst, VirtualRegister operand, const Condition&);
    void emitToThis(const JSInstructionStream::Ref&);
    template<typename Bytecode> void emitGetById(const JSInstructionStream::Ref&);
    void emitGetByIdDirect(const JSInstructionStream::Ref&);
    void emitPutById(const JSInstructionStream::Ref&);
    // (frame, site, tags and payloads of the base and the value) -> what putByIdFromCompiledCode
    // returns (1 when a cache did it): the interpreter's cache, the VM's megamorphic cache, C++
    void emitPutByIdFunction();
    void emitGetByVal(const JSInstructionStream::Ref&);
    // Which butterflies the site's array profile saw, when it saw no others and stayed within
    // bounds: int32 and contiguous ones, double ones (an array of numbers starts as int32 and
    // becomes double), for writes none that is copy-on-write
    struct ProfiledElements {
        bool contiguous { false };
        bool doubles { false };
        explicit operator bool() const { return contiguous || doubles; }
    };
    ProfiledElements profiledElements(ArrayProfile&, bool writes);
    // The payload of an element access's property into `indexLocal`: pushes whether it is an int32
    void elementIndex(const Operand& property, uint32_t indexLocal);
    // The one typed array type the site's array profile saw, within bounds
    std::optional<JSType> profiledTypedArray(ArrayProfile&);
    // Whether the site's array profile saw objects without indexed properties: keys by name
    bool profiledKeys(ArrayProfile&);
    // Pushes whether the KeyedSite (its address in `siteLocal`) holds the base's structure and the
    // key's uid from this epoch; the base and the key are cells, the base in `baseLocal`
    void keyedSiteMatches(uint32_t baseLocal, const Operand& property, uint32_t siteLocal);
    // The address of the site's property of the base into `addressLocal`
    void keyedSiteAddress(uint32_t baseLocal, uint32_t siteLocal, uint32_t addressLocal);
    // keyedLoad and keyedStore fill the site (0: none) after a hit of an own data property
    void fillKeyedSite(uint32_t siteLocal, uint32_t structureLocal, uint32_t uidLocal, uint32_t offsetLocal);
    void emitPutByVal(const JSInstructionStream::Ref&);
    // `access` of an element of a typed array (of the one type `only` when given)
    template<typename Access> void typedArrayElement(uint32_t viewLocal, uint32_t indexLocal, const Access&, std::optional<JSType> only = std::nullopt);
    void typedArrayLoad(JSType, const Operand& dst);
    void typedArrayStore(JSType);
    // Array literals without a call into C++ (emitNewArrayFunction, emitNewArrayBufferFunction)
    void emitNewArray(const JSInstructionStream::Ref&);
    void emitNewArrayFunction();
    void emitNewArrayBuffer(const JSInstructionStream::Ref&);
    void emitNewArrayBufferFunction();
    // The array of Array.prototype methods (map, filter, slice and others) without a call into
    // C++ when the source is an array of the realm without own `constructor`
    void emitNewArrayWithSpecies(const JSInstructionStream::Ref&);
    void emitNewArrayWithSpeciesFunction();
    void emitGetPropertyEnumerator(const JSInstructionStream::Ref&);
    // Pushes the structure of the global object's arrays of the indexing type in the local (0
    // for other types), those of `types`; returns 0 from the helper while it has a bad time
    void arrayStructure(uint32_t typeLocal, std::span<const IndexingType> types);
    // Pushes the indexing type the profile at the address in the local selects, or 0 when its last
    // array changed its type (selectIndexingType then updates the profile, in C++)
    void profiledIndexingType(uint32_t profileLocal);
    // Allocates a cell of the allocator's size from its free list into the local without a call
    // into C++, else returns 0 from the helper; checkFreeCell only checks that there is one, in the
    // current interval or the next one of the list, which it makes the current one
    void checkFreeCell(LocalAllocator*, uint32_t allocatorLocal);
    void allocateCell(LocalAllocator*, uint32_t allocatorLocal, uint32_t cellLocal);
    // The header of a new cell of the structure in the local: its structure ID and the type info
    void initializeCell(uint32_t cellLocal, uint32_t structureLocal);
    // The header of a new array of the structure in the local, its butterfly in the local
    void initializeArray(uint32_t arrayLocal, uint32_t structureLocal, uint32_t butterflyLocal);
    // Objects of `{}` and `new F` without a call into C++ (emitNewObjectFunction,
    // emitCreateThisFunction), like JSC's baseline JIT: a cell of the allocation profile's
    // allocator and structure, else the slow path
    void emitNewObject(const JSInstructionStream::Ref&);
    void emitNewObjectFunction();
    void emitCreateThis(const JSInstructionStream::Ref&);
    void emitCreateThisFunction();
    // The scope of a closure's variables (create_lexical_environment) without a call into C++,
    // where its symbol table is known (emitNewLexicalEnvironmentFunction)
    void emitCreateLexicalEnvironment(const JSInstructionStream::Ref&);
    void emitNewLexicalEnvironmentFunction();
    // Closures (new_func, new_func_exp) without a call into C++ while their executable's singleton
    // watchpoint is invalidated (emitNewFunctionFunction)
    template<typename Bytecode> void emitNewFunction(const JSInstructionStream::Ref&);
    void emitNewFunctionFunction();
    // The `name` of a function a new_func_exp of the same code block made, from a string (computed
    // keys), like the interpreter's last such naming at the site (emitSetFunctionNameFunction)
    void emitSetFunctionName(const JSInstructionStream::Ref&);
    void emitSetFunctionNameFunction();
    // A rope of two or three strings (op_add of two strings, strcat) without a call into C++
    // (emitNewRopeFunction)
    void emitStrcat(const JSInstructionStream::Ref&);
    void emitNewRopeFunction();
    // The length of the string in the local (a rope's from the rope) and its flags word, whose bit
    // StringImpl::flagIs8Bit() is set for 8-bit characters
    void stringLengthAndFlags(uint32_t stringLocal, uint32_t lengthLocal, uint32_t flagsLocal);
    // The arguments object of a function that reads `arguments` and captures none of its
    // parameters (create_direct_arguments) without a call into C++ (emitNewDirectArgumentsFunction)
    void emitCreateDirectArguments(const JSInstructionStream::Ref&);
    void emitNewDirectArgumentsFunction();
    // The arguments object of strict code and of functions with default, rest or destructured
    // parameters (create_cloned_arguments) without a call into C++ (emitNewClonedArgumentsFunction)
    void emitCreateClonedArguments(const JSInstructionStream::Ref&);
    void emitNewClonedArgumentsFunction();
    // The frame of a varargs call (call_varargs, tail_call_varargs) with the arguments of an
    // arguments object in WASM (emitVarargsFrameFunction), called like other calls of compiled code
    template<typename Bytecode> void emitVarargsCall(const JSInstructionStream::Ref&);
    void emitVarargsFrameFunction();
    // After a helper that returned a new object or 0: the object into the destination, else the
    // slow path (which stores it)
    void storeNewObject(const JSInstructionStream::Ref&, VirtualRegister dst, SlowPath);
    void emitResolveScope(const JSInstructionStream::Ref&);
    void emitGetFromScope(const JSInstructionStream::Ref&);
    void emitPutToScope(const JSInstructionStream::Ref&);
    template<typename Bytecode> void emitJumpIfNull(const JSInstructionStream::Ref&, unsigned block);
    template<typename Bytecode> void emitEqualsNull(const JSInstructionStream::Ref&);
    template<typename Bytecode> void emitSwitchSlowPath(const JSInstructionStream::Ref&, unsigned block);
    // op_switch_string's jumps for values that are no strings and for atoms; ropes and other
    // strings fall through to the slow path after it
    void emitSwitchStringAtoms(const JSInstructionStream::Ref&, unsigned block);
    template<typename Bytecode> void emitSwitch(const JSInstructionStream::Ref&, unsigned block);
    void emitSwitchImm(const JSInstructionStream::Ref&, unsigned block);
    template<typename Jump, typename Otherwise> void searchCases(uint32_t valueLocal, std::span<const std::pair<int32_t, unsigned>> cases, const Jump&, const Otherwise&);
    template<typename Bytecode> void emitGenericJump(const JSInstructionStream::Ref&, unsigned block, SlowPath);
    // Address of a property at the offset in the local, of the object in the local: inline storage
    // or the butterfly's (through the address local, m_c by default)
    void propertyAddress(uint32_t objectLocal, uint32_t offsetLocal) { propertyAddress(objectLocal, offsetLocal, m_c); }
    void propertyAddress(uint32_t objectLocal, uint32_t offsetLocal, uint32_t addressLocal);
    // Loads the property into m_a (tag) and m_b (payload)
    void loadProperty(uint32_t objectLocal, uint32_t offsetLocal);
    // Turns the object in the local into the base address of its property at the offset (known
    // when compiling, checked against the cache at run time): the object itself for inline storage,
    // else below its butterfly; returns the offset from that base to load and store at
    uint32_t propertyBase(uint32_t objectLocal, PropertyOffset);
    // The module holds no address of the CodeBlock (Context): what belongs to it is read through
    // the context, in the compiled function from a local set at its entry, in a function of the
    // module from the global `ctx` itself. Addresses of the VM, of the thread, static ones and
    // those of the UnlinkedCodeBlock (its instructions) are the same for every CodeBlock of the code.
    bool inCompiledFunction() { return m_body == m_mainBody; }
    void pushContext();
    // Pushes a field of the context
    void contextField(ptrdiff_t offset)
    {
        pushContext();
        m_body->i32Load(offset);
    }
    // Pushes the address of a site in the context
    void contextAddress(const void* site);
    // Pushes the address of the instruction at the bytecode offset, or at the offset in the local
    void instructionAddress(unsigned offset);
    void instructionAddressAt(uint32_t offsetLocal);
    // Pushes the base of the CodeBlock's metadata, returns the offset of the address in it (for
    // the immediate of a load or store)
    uint32_t metadataBase(const void* address);
    void metadataAddress(const void* address);
    // Pushes the base of the CodeBlock's constant registers, returns the offset of the register's
    // payload (or tag, with `offset`)
    uint32_t constantBase(VirtualRegister, int32_t offset);

    // The CodeBlock of the frame being compiled: none in the runtime module, whose helpers serve
    // every CodeBlock and so hold nothing of one
    CodeBlock* codeBlock() const
    {
        RELEASE_ASSERT(m_frame->codeBlock);
        return m_frame->codeBlock;
    }
    VM& m_vm;
    Module m_module;
    FunctionBody* m_body { nullptr };
    // The compiled function (none in the runtime module)
    FunctionBody* m_mainBody { nullptr };
    // Types of the module, added at their first use: the compiled function's (type 0) and the
    // functions of the table that compiled code calls
    static constexpr uint32_t functionType = 0;
    uint32_t type(std::initializer_list<ValueType> parameters, std::initializer_list<ValueType> results)
    {
        return m_module.addType(std::span(parameters.begin(), parameters.size()), std::span(results.begin(), results.size()));
    }
    // The types of the C++ functions that compiled code calls through the table, each added at its
    // first use: (frame, instruction) -> instruction pointer in 64 bit, ...
    uint32_t slowPathType() { return cachedType(m_slowPathType, { ValueType::I32, ValueType::I32 }, { ValueType::I64 }); }
    uint32_t barrierType() { return cachedType(m_barrierType, { ValueType::I32, ValueType::I32 }, { }); }
    uint32_t checkType() { return cachedType(m_checkType, { ValueType::I32, ValueType::I32 }, { ValueType::I32 }); }
    uint32_t callType() { return cachedType(m_callType, { ValueType::I32, ValueType::I32, ValueType::I32 }, { ValueType::I64 }); }
    uint32_t toBooleanType() { return cachedType(m_toBooleanType, { ValueType::I32, ValueType::I32, ValueType::I32 }, { ValueType::I32 }); }
    // emscripten_stack_get_current: () -> the C stack pointer
    uint32_t stackPointerType() { return cachedType(m_stackPointerType, { }, { ValueType::I32 }); }
    uint32_t cachedType(std::optional<uint32_t>& index, std::initializer_list<ValueType> parameters, std::initializer_list<ValueType> results)
    {
        if (!index)
            index = type(parameters, results);
        return *index;
    }
    std::optional<uint32_t> m_slowPathType, m_barrierType, m_checkType, m_callType, m_toBooleanType, m_stackPointerType;
    // With one site per emitCompiledCall, emitGetById, emitNewFunction, emitGetByVal and emitPutByVal,
    // counted by scan
    Context::Pointer m_context;
    unsigned m_callSiteCount { 0 };
    unsigned m_getByIdSiteCount { 0 };
    unsigned m_functionSiteCount { 0 };
    unsigned m_keyedSiteCount { 0 };
    // By the offset of a set_function_name, the new_func_exp that last wrote its function's register
    // before it (scan), and by the offset of a new_func_exp its site (emitNewFunction)
    HashMap<unsigned, unsigned, WTF::IntHash<unsigned>, WTF::UnsignedWithZeroKeyHashTraits<unsigned>> m_namedFunctions;
    HashMap<unsigned, FunctionSite*, WTF::IntHash<unsigned>, WTF::UnsignedWithZeroKeyHashTraits<unsigned>> m_functionSitesByOffset;
    // Parameters: the frame and the block to start with
    static constexpr uint32_t cfr = 0;
    static constexpr uint32_t entry = 1;
    uint32_t m_block { 0 }, m_a { 0 }, m_b { 0 }, m_c { 0 }, m_d { 0 }, m_e { 0 }, m_g { 0 }, m_t1 { 0 }, m_t2 { 0 }, m_next { 0 }, m_wide { 0 }, m_x { 0 }, m_y { 0 };
    // Loop iterations left before the function returns to be called again (runCompiled)
    uint32_t m_iterations { 0 };
    OffsetMap m_loops;
    // The frame whose instructions are emitted: what the emission of an instruction reads of its
    // CodeBlock (constants, metadata, profiles, sites) and of its call frame goes through it. The
    // compiled CodeBlock's own frame is the outermost one.
    struct Frame {
        CodeBlock* codeBlock { nullptr };
        // Its context: at compile time for the offsets of its sites and metadata, at run time in a
        // local of the compiled function with the base of its metadata
        Context* context { nullptr };
        uint32_t contextLocal { 0 };
        uint32_t metadataLocal { 0 };
        // The local of its call frame, and of the base below its registers (the frame minus
        // baseBias, below every register, so a register's offset is an immediate)
        uint32_t frameLocal { cfr };
        uint32_t base { 0 };
        uint32_t baseBias { 0 };
        // The next site of each kind in its context, in the order of its instructions
        unsigned nextCallSite { 0 };
        unsigned nextGetByIdSite { 0 };
        unsigned nextFunctionSite { 0 };
        unsigned nextKeyedSite { 0 };
        // Basic blocks: bytecode offset of each start, the block of an offset, the block being
        // compiled and the depth of its code, for branches out of nested blocks
        Vector<unsigned> starts;
        OffsetMap blockAt;
        unsigned blockCount { 0 };
        unsigned currentBlock { 0 };
        uint32_t blockDepth { 0 };
        // The register cache's view of the current block: which registers its instructions read
        // again, and the names of its get_by_id destinations (calleeIntrinsic)
        Vector<RegisterReuse> registerReuse;
        Vector<std::pair<int, Identifier>> calleeNames;
        // An inlined callee's: the depth of the block an exception leaves to (exceptionOut), of
        // the block op_ret leaves to and the locals op_ret puts the result in
        std::optional<uint32_t> exceptionDepth;
        std::optional<uint32_t> returnDepth;
        uint32_t resultTag { 0 };
        uint32_t resultPayload { 0 };
    };
    Frame m_outermostFrame;
    Frame* m_frame { &m_outermostFrame };
    // Pushes the current frame's call frame
    void pushFrame() { m_body->localGet(inCompiledFunction() ? m_frame->frameLocal : cfr); }

    // Small functions inlined at monomorphic call sites (emitInlinedCall). The callee that scan
    // chose at a call site, if any: one JSFunction its interpreter call link saw, compiled, of the
    // same global object, that inlinable takes with this many arguments (with `this`)
    std::optional<InlinedCallee> inlineCandidate(const JSInstructionStream::Ref&);
    static bool inlinable(CodeBlock* callee, unsigned argumentCountIncludingThis);
    // An inlined call writes 0.2 to 1.4 KB of WASM at its site: callees of up to 256 bytes grew
    // the modules of Octane by 7.6 %, those of up to 72 by 4.8 %
    static constexpr unsigned maximumInlinedInstructions = 64;
    static constexpr unsigned maximumInlinedBytes = 72;
    // The callee's code at the call site in a frame of its own, or false when the site has none
    bool emitInlinedCall(const JSInstructionStream::Ref&, VirtualRegister callee, unsigned argc, unsigned argv, VirtualRegister dst);
    // The basic blocks of an inlined callee (no loops, no handlers, no switches)
    void findBlocks(Frame&);
    // The candidate sites by bytecode offset: the index of their InlinedCallee in the context
    OffsetMap m_inlineSites;
    Vector<InlinedCallee> m_inlinedCallees;
    // The locals of inlined frames, added at the first inlined call (one at a time is open)
    struct InlineLocals {
        uint32_t frame { 0 };
        uint32_t base { 0 };
        uint32_t context { 0 };
        uint32_t metadata { 0 };
        uint32_t savedStackPointer { 0 };
        uint32_t resultTag { 0 };
        uint32_t resultPayload { 0 };
    };
    std::optional<InlineLocals> m_inlineLocals;
    // The undefined value of the variables a call entry sets
    uint32_t m_undefinedLocal { noLocal };
    // The next site of each kind of the current frame's context
    CallSiteCache* nextCallSite()
    {
        RELEASE_ASSERT(m_frame->nextCallSite < m_frame->context->callSiteCount);
        return &m_frame->context->callSites()[m_frame->nextCallSite++];
    }
    GetByIdSite* nextGetByIdSite()
    {
        RELEASE_ASSERT(m_frame->nextGetByIdSite < m_frame->context->getByIdSiteCount);
        return &m_frame->context->getByIdSites()[m_frame->nextGetByIdSite++];
    }
    FunctionSite* nextFunctionSite()
    {
        RELEASE_ASSERT(m_frame->nextFunctionSite < m_frame->context->functionSiteCount);
        return &m_frame->context->functionSites()[m_frame->nextFunctionSite++];
    }
    // Every get_by_val and put_by_val has one, used or not (scan does not read profiles)
    KeyedSite* nextKeyedSite()
    {
        RELEASE_ASSERT(m_frame->nextKeyedSite < m_frame->context->keyedSiteCount);
        return &m_frame->context->keyedSites()[m_frame->nextKeyedSite++];
    }
};

// The emitters stay functions of their own: inlined into emitInstruction they made it 700 KB of
// WASM, which the host browser's optimizing compiler took 1.2 to 1.9 s of a thread for once the first
// compiles had made it hot
#pragma clang attribute push(__attribute__((noinline)), apply_to = function(is_member))
void Compiler::pushContext()
{
    if (inCompiledFunction()) {
        m_body->localGet(m_frame->contextLocal);
        return;
    }
    // A helper function of the runtime module, which serves every compiled CodeBlock: their
    // context is a parameter of those that read it
    RELEASE_ASSERT(m_helperContext != noLocal);
    m_body->localGet(m_helperContext);
}

void Compiler::contextAddress(const void* site)
{
    auto* context = m_frame->context;
    RELEASE_ASSERT(context);
    auto offset = reinterpret_cast<const uint8_t*>(site) - reinterpret_cast<const uint8_t*>(context);
    RELEASE_ASSERT(offset > 0 && static_cast<size_t>(offset) < context->size());
    pushContext();
    m_body->i32Const(offset);
    m_body->op(Op::I32Add);
}

void Compiler::instructionAddress(unsigned offset)
{
    contextField(OBJECT_OFFSETOF(Context, instructions));
    if (offset) {
        m_body->i32Const(offset);
        m_body->op(Op::I32Add);
    }
}

void Compiler::instructionAddressAt(uint32_t offsetLocal)
{
    contextField(OBJECT_OFFSETOF(Context, instructions));
    m_body->localGet(offsetLocal);
    m_body->op(Op::I32Add);
}

uint32_t Compiler::metadataBase(const void* address)
{
    RELEASE_ASSERT(m_frame->context);
    auto offset = reinterpret_cast<const uint8_t*>(address) - m_frame->context->metadata;
    // The metadata of all instructions of one CodeBlock, far below this
    RELEASE_ASSERT(offset >= 0 && offset < (1 << 26));
    if (inCompiledFunction())
        m_body->localGet(m_frame->metadataLocal);
    else
        contextField(OBJECT_OFFSETOF(Context, metadata));
    return offset;
}

void Compiler::metadataAddress(const void* address)
{
    if (uint32_t offset = metadataBase(address)) {
        m_body->i32Const(offset);
        m_body->op(Op::I32Add);
    }
}

uint32_t Compiler::constantBase(VirtualRegister reg, int32_t offset)
{
    RELEASE_ASSERT(reg.isConstant());
    contextField(OBJECT_OFFSETOF(Context, constants));
    return reg.toConstantIndex() * sizeof(WriteBarrier<Unknown>) + offset;
}

// Registers are at negative offsets from the frame down to its locals: addressed from a base below
// them, so every access is one load or store with the register's offset as its immediate
void Compiler::address(const Operand& operand)
{
    m_body->localGet(operand.address != noLocal ? operand.address : m_frame->base);
}

uint32_t Compiler::slot(const Operand& operand) const
{
    if (operand.address != noLocal)
        return 0;
    int offset = operand.reg.offset() * static_cast<int>(sizeof(Register)) + static_cast<int>(m_frame->baseBias);
    RELEASE_ASSERT(offset >= 0);
    return offset;
}

void Compiler::registerAddress(VirtualRegister reg)
{
    forgetRegister(reg);
    m_body->localGet(m_frame->base);
    m_body->i32Const(slot(reg));
    m_body->op(Op::I32Add);
}

void Compiler::loadTag(const Operand& operand)
{
    if (operand.inLocals()) {
        m_body->localGet(operand.tag);
        return;
    }
    if (operand.isConstant()) {
        m_body->i32Const(static_cast<int32_t>(codeBlock()->getConstant(operand.reg).tag()));
        return;
    }
    if (isCacheable(operand)) {
        if (auto tag = knownTag(operand.reg)) {
            m_body->i32Const(*tag);
            return;
        }
    }
    auto local = cachedValue(operand, true);
    if (!local)
        local = cacheOnRead(operand, true);
    if (local) {
        m_body->localGet(*local);
        return;
    }
    address(operand);
    m_body->i32Load(slot(operand) + TagOffset);
}

void Compiler::loadPayload(const Operand& operand)
{
    if (operand.inLocals()) {
        m_body->localGet(operand.payload);
        return;
    }
    if (operand.isConstant()) {
        // A cell from the CodeBlock's constant registers, other payloads (numbers, booleans,
        // undefined, null) as they are
        if (codeBlock()->getConstant(operand.reg).isCell())
            m_body->i32Load(constantBase(operand.reg, PayloadOffset));
        else
            m_body->i32Const(codeBlock()->getConstant(operand.reg).payload());
        return;
    }
    auto local = cachedValue(operand, false);
    if (!local)
        local = cacheOnRead(operand, false);
    if (local) {
        m_body->localGet(*local);
        return;
    }
    address(operand);
    m_body->i32Load(slot(operand) + PayloadOffset);
}

bool Compiler::isCacheable(const Operand& operand) const
{
    // Not the frame's header, which calls and trap checks write through the frame pointer
    return m_registerCacheOn && !operand.inLocals() && operand.address == noLocal && !operand.reg.isConstant()
        && (operand.reg.isLocal() || operand.reg.offset() >= static_cast<int>(CallFrameSlot::thisArgument));
}

std::optional<uint32_t> Compiler::cachedValue(const Operand& operand, bool isTag)
{
    if (!isCacheable(operand))
        return std::nullopt;
    syncRegisterCache();
    for (auto& value : m_registerCache) {
        if (value.valid && value.reg == operand.reg.offset() && value.isTag == isTag) {
            if (!m_body->isOpen(value.scope)) {
                value.valid = false;
                return std::nullopt;
            }
            value.lastUse = ++m_registerCacheClock;
            return value.local;
        }
    }
    return std::nullopt;
}

Compiler::CachedValue* Compiler::newCachedValue(const Operand& operand, bool isTag, FunctionBody::Scope scope)
{
    // A free local, else the least recently used one
    CachedValue* victim = nullptr;
    for (auto& value : m_registerCache) {
        if (value.valid && !m_body->isOpen(value.scope))
            value.valid = false;
        if (value.reserved || value.lastUse > m_instructionClock)
            continue;
        if (!victim || (victim->valid && (!value.valid || value.lastUse < victim->lastUse)))
            victim = &value;
    }
    if (!victim)
        return nullptr;
    if (victim->local == noLocal)
        victim->local = m_body->addLocal(ValueType::I32);
    victim->reg = operand.reg.offset();
    victim->isTag = isTag;
    victim->valid = true;
    victim->scope = scope;
    victim->lastUse = ++m_registerCacheClock;
    return victim;
}

std::optional<uint32_t> Compiler::cacheOnRead(const Operand& operand, bool isTag)
{
    if (!isCacheable(operand) || !m_frame->registerReuse[m_instructionIndex].readAgain.contains(operand.reg.offset()))
        return std::nullopt;
    // The load goes to the instruction's start, where the register has the value this read sees:
    // the instruction does not write it, and no call or loop of it ran yet
    syncRegisterCache();
    if (m_body->calls() != m_instructionCalls || m_body->loops() != m_instructionLoops || !m_body->isOpen(m_instructionScope))
        return std::nullopt;
    auto* value = newCachedValue(operand, isTag, m_instructionScope);
    if (!value)
        return std::nullopt;
    size_t start = m_body->code().size();
    address(operand);
    m_body->i32Load(slot(operand) + (isTag ? TagOffset : PayloadOffset));
    m_body->localSet(value->local);
    m_body->moveCodeBack(start, m_instructionStart);
    return value->local;
}

void Compiler::computeRegisterReuse(unsigned start, unsigned end)
{
    auto& instructions = codeBlock()->instructions();
    Vector<unsigned, 32> offsets;
    for (unsigned offset = start; offset < end; offset += instructions.at(offset)->size())
        offsets.append(offset);
    m_frame->registerReuse.clear();
    m_frame->registerReuse.grow(offsets.size());
    // Registers that instructions after the current one read before they write them
    HashSet<int, IntHash<int>, WTF::SignedWithZeroKeyHashTraits<int>> readLater;
    for (size_t i = offsets.size(); i--;) {
        auto instruction = instructions.at(offsets[i]);
        Vector<int, 8> uses;
        Vector<int, 4> defs;
        for (unsigned checkpoint = 0; checkpoint < instruction->numberOfCheckpoints(); ++checkpoint) {
            computeUsesForBytecodeIndex(codeBlock(), instruction.ptr(), checkpoint, [&](VirtualRegister reg) {
                if (!reg.isConstant())
                    uses.append(reg.offset());
            });
            computeDefsForBytecodeIndex(codeBlock(), instruction.ptr(), checkpoint, [&](VirtualRegister reg) {
                defs.append(reg.offset());
            });
        }
        auto& reuse = m_frame->registerReuse[i];
        for (int reg : uses) {
            if (readLater.contains(reg) && !defs.contains(reg) && !reuse.readAgain.contains(reg))
                reuse.readAgain.append(reg);
        }
        for (int reg : defs) {
            if (readLater.contains(reg) && !reuse.writtenAndRead.contains(reg))
                reuse.writtenAndRead.append(reg);
            readLater.remove(reg);
        }
        for (int reg : uses)
            readLater.add(reg);
    }
}

void Compiler::forgetRegister(const Operand& operand)
{
    if (!isCacheable(operand))
        return;
    syncRegisterCache();
    forEachCachedValue([&](CachedValue& value) {
        if (value.reg == operand.reg.offset())
            value.valid = false;
    });
}

std::optional<int32_t> Compiler::knownTag(VirtualRegister reg)
{
    if (reg.isConstant())
        return static_cast<int32_t>(codeBlock()->getConstant(reg).tag());
    if (!isCacheable(reg))
        return std::nullopt;
    syncRegisterCache();
    for (auto& value : m_knownTags) {
        if (value.valid && value.reg == reg.offset()) {
            if (!m_body->isOpen(value.scope)) {
                value.valid = false;
                return std::nullopt;
            }
            return value.tag;
        }
    }
    return std::nullopt;
}

std::optional<uint32_t> Compiler::knownDouble(VirtualRegister reg)
{
    if (!isCacheable(reg))
        return std::nullopt;
    syncRegisterCache();
    for (auto& value : m_knownDoubles) {
        if (value.valid && value.reg == reg.offset()) {
            if (!m_body->isOpen(value.scope)) {
                value.valid = false;
                return std::nullopt;
            }
            value.lastUse = ++m_registerCacheClock;
            return value.local;
        }
    }
    return std::nullopt;
}

std::optional<uint32_t> Compiler::newDoubleLocal()
{
    if (!m_registerCacheOn || m_body->scope().depth != m_instructionScope.depth)
        return std::nullopt;
    syncRegisterCache();
    // A free local, else the least recently used one, but none that the current instruction reads
    CachedValue* victim = nullptr;
    for (auto& value : m_knownDoubles) {
        if (value.valid && !m_body->isOpen(value.scope))
            value.valid = false;
        if (value.valid && value.lastUse > m_instructionClock)
            continue;
        if (!victim || (victim->valid && (!value.valid || value.lastUse < victim->lastUse)))
            victim = &value;
    }
    if (!victim)
        return std::nullopt;
    if (victim->local == noLocal)
        victim->local = m_body->addLocal(ValueType::F64);
    victim->valid = false;
    victim->reserved = true;
    victim->lastUse = ++m_registerCacheClock;
    return victim->local;
}

void Compiler::keepDouble(VirtualRegister reg, uint32_t local)
{
    for (auto& value : m_knownDoubles) {
        if (value.local != local || !value.reserved)
            continue;
        value.reserved = false;
        // Only where the instruction's code is straight, after the store dropped the old values
        if (!isCacheable(reg) || m_body->scope().depth != m_instructionScope.depth)
            return;
        syncRegisterCache();
        value.reg = reg.offset();
        value.valid = true;
        value.scope = m_body->scope();
        value.lastUse = ++m_registerCacheClock;
        return;
    }
}

void Compiler::keepStored(const Operand& operand, bool isTag, std::optional<int32_t> constantTag)
{
    if (!isCacheable(operand))
        return;
    if (m_result && m_result->reg == operand.reg.offset()) {
        m_body->localTee((isTag ? m_result->tag : m_result->payload)->local);
        if (isTag) {
            if (!constantTag || (m_result->sameTag && *m_result->sameTag != *constantTag))
                m_result->tagsDiffer = true;
            m_result->sameTag = constantTag;
        }
        return;
    }
    // Kept only where the instruction's code is straight (a branch's local would not hold after it)
    if (m_body->scope().depth != m_instructionScope.depth)
        return;
    if (isTag && constantTag) {
        auto& value = m_knownTags[m_nextKnownTag++ % knownTagCount];
        value = { operand.reg.offset(), true, true, false, 0, *constantTag, m_body->scope(), 0 };
        return;
    }
    if (!m_frame->registerReuse[m_instructionIndex].writtenAndRead.contains(operand.reg.offset()))
        return;
    if (auto* value = newCachedValue(operand, isTag, m_body->scope()))
        m_body->localTee(value->local);
}

void Compiler::beginResult(VirtualRegister reg, std::optional<int32_t> slowPathTag)
{
    ASSERT(!m_result);
    if (!isCacheable(reg) || !m_frame->registerReuse[m_instructionIndex].writtenAndRead.contains(reg.offset()))
        return;
    syncRegisterCache();
    Result result;
    result.reg = reg.offset();
    result.slowPathTag = slowPathTag;
    for (bool isTag : { true, false }) {
        auto* value = newCachedValue(reg, isTag, m_body->scope());
        if (!value) {
            if (result.tag)
                result.tag->reserved = false;
            return;
        }
        // Held until endResult
        value->valid = false;
        value->reserved = true;
        (isTag ? result.tag : result.payload) = value;
    }
    m_result = result;
}

void Compiler::resultFromMemory()
{
    if (!m_result)
        return;
    VirtualRegister reg(m_result->reg);
    if (m_result->slowPathTag) {
        m_body->i32Const(*m_result->slowPathTag);
        if (m_result->sameTag && *m_result->sameTag != *m_result->slowPathTag)
            m_result->tagsDiffer = true;
        m_result->sameTag = m_result->slowPathTag;
    } else {
        address(reg);
        m_body->i32Load(slot(reg) + TagOffset);
        m_result->tagsDiffer = true;
    }
    m_body->localSet(m_result->tag->local);
    address(reg);
    m_body->i32Load(slot(reg) + PayloadOffset);
    m_body->localSet(m_result->payload->local);
}

void Compiler::endResult()
{
    if (!m_result) {
        // Where beginResult kept nothing, the values of the stores do not hold beyond their branches
        return;
    }
    auto result = *m_result;
    m_result = std::nullopt;
    ASSERT(m_body->scope().depth == m_instructionScope.depth);
    // Calls of the instruction were before: their clobbers must not drop what follows
    syncRegisterCache();
    forgetRegister(VirtualRegister(result.reg));
    for (auto* value : { result.tag, result.payload }) {
        value->reserved = false;
        if (result.abandoned)
            continue;
        value->reg = result.reg;
        value->isTag = value == result.tag;
        value->valid = true;
        value->scope = m_body->scope();
        value->lastUse = ++m_registerCacheClock;
    }
    if (!result.abandoned && !result.tagsDiffer && result.sameTag) {
        auto& value = m_knownTags[m_nextKnownTag++ % knownTagCount];
        value = { result.reg, true, true, false, 0, *result.sameTag, m_body->scope(), 0 };
    }
}

void Compiler::forgetStored(const Operand& operand)
{
    if (m_result && isCacheable(operand) && m_result->reg == operand.reg.offset())
        return;
    forgetRegister(operand);
}

void Compiler::invalidateRegisterCache()
{
    forEachCachedValue([](CachedValue& value) {
        value.valid = false;
    });
}

void Compiler::syncRegisterCache()
{
    if (m_body->loops() != m_registerCacheLoops) {
        // A value read in the loop before a store in it would be stale in its next iteration
        m_registerCacheLoops = m_body->loops();
        invalidateRegisterCache();
    }
    if (m_body->calls() == m_registerCacheCalls)
        return;
    m_registerCacheCalls = m_body->calls();
    if (m_clobbersAll) {
        invalidateRegisterCache();
        return;
    }
    forEachCachedValue([&](CachedValue& value) {
        if (value.valid && ((m_clobbersBelow && value.reg < *m_clobbersBelow) || m_clobbers.contains(value.reg)))
            value.valid = false;
    });
}

void Compiler::setRegisterClobbers(const JSInstructionStream::Ref& instruction)
{
    m_clobbers.shrink(0);
    m_clobbersBelow = std::nullopt;
    m_clobbersAll = false;
    auto callFrameAt = [&](unsigned argv, unsigned argc) {
        // The callee's frame from argv down: its header, `this` and arguments overlap the caller's
        // registers, its locals and a frame moved down for missing arguments lie below them
        m_clobbersBelow = static_cast<int>(CallFrameSlot::thisArgument) + static_cast<int>(argc) - static_cast<int>(argv);
    };
    switch (instruction->opcodeID()) {
    case op_call: callFrameAt(instruction->as<OpCall>().m_argv, instruction->as<OpCall>().m_argc); break;
    case op_call_ignore_result: callFrameAt(instruction->as<OpCallIgnoreResult>().m_argv, instruction->as<OpCallIgnoreResult>().m_argc); break;
    case op_construct: callFrameAt(instruction->as<OpConstruct>().m_argv, instruction->as<OpConstruct>().m_argc); break;
    case op_super_construct: callFrameAt(instruction->as<OpSuperConstruct>().m_argv, instruction->as<OpSuperConstruct>().m_argc); break;
    case op_tail_call: case op_call_varargs: case op_tail_call_varargs: case op_construct_varargs:
    case op_super_construct_varargs: case op_call_direct_eval: case op_iterator_open: case op_iterator_next:
    case op_get_from_arguments: case op_put_to_arguments: case op_check_traps: case op_loop_hint:
    case op_catch: case op_enter:
    // (create_this's slow path may read new.target's prototype through a getter or a proxy, strcat's
    // calls toString of its operands, new_array_with_species's reads `constructor` and its species)
    case op_create_this: case op_strcat: case op_new_array_with_species: case op_get_property_enumerator:
#define BL_JIT_CASE(name) case op_##name:
        BL_JIT_COMMON_SLOW_PATH_OPS(BL_JIT_CASE)
        BL_JIT_LLINT_SLOW_PATH_OPS(BL_JIT_CASE)
#undef BL_JIT_CASE
        m_clobbersAll = true;
        return;
    default:
        break;
    }
    for (unsigned checkpoint = 0; checkpoint < instruction->numberOfCheckpoints(); ++checkpoint) {
        computeDefsForBytecodeIndex(codeBlock(), instruction.ptr(), checkpoint, [&](VirtualRegister reg) {
            m_clobbers.append(reg.offset());
        });
    }
}

void Compiler::load(const Operand& operand, uint32_t tagLocal, uint32_t payloadLocal)
{
    loadTag(operand);
    m_body->localSet(tagLocal);
    loadPayload(operand);
    m_body->localSet(payloadLocal);
}

void Compiler::storeTagAndPayload(const Operand& operand, uint32_t tagLocal, uint32_t payloadLocal)
{
    forgetStored(operand);
    address(operand);
    m_body->localGet(tagLocal);
    keepStored(operand, true);
    m_body->i32Store(slot(operand) + TagOffset);
    address(operand);
    m_body->localGet(payloadLocal);
    keepStored(operand, false);
    m_body->i32Store(slot(operand) + PayloadOffset);
}

void Compiler::storeTag(const Operand& operand, int32_t tag, uint32_t payloadLocal)
{
    forgetStored(operand);
    address(operand);
    m_body->i32Const(tag);
    keepStored(operand, true, tag);
    m_body->i32Store(slot(operand) + TagOffset);
    address(operand);
    m_body->localGet(payloadLocal);
    // (a payload computed into the result's local, resultPayloadLocal, is there already)
    if (payloadLocal != resultPayloadLocal(operand))
        keepStored(operand, false);
    m_body->i32Store(slot(operand) + PayloadOffset);
}

uint32_t Compiler::resultPayloadLocal(const Operand& operand)
{
    if (m_result && isCacheable(operand) && m_result->reg == operand.reg.offset())
        return m_result->payload->local;
    return noLocal;
}

// A double in the register's 8 bytes, as the interpreter stores them (not made int32, the bits of
// the operation's result as they are)
template<typename Value>
void Compiler::storeDoubleOf(const Operand& operand, const Value& value, bool reloaded)
{
    address(operand);
    value();
    // After `value`, which may read the register itself
    forgetStored(operand);
    if (!reloaded && m_result && isCacheable(operand) && m_result->reg == operand.reg.offset())
        m_result->abandoned = true;
    m_body->f64Store(slot(operand));
}

void Compiler::isNumberTag(uint32_t tagLocal)
{
    // An int32's tag or one below the lowest tag: the tag minus the lowest tag (wrapping) is not
    // below the int32 tag's
    static_assert(int32Tag == -1 && lowestTag < 0);
    m_body->localGet(tagLocal);
    m_body->i32Const(-lowestTag);
    m_body->op(Op::I32Add);
    m_body->i32Const(int32Tag - lowestTag);
    m_body->op(Op::I32GeU);
}

void Compiler::loadNumber(const Operand& operand, uint32_t tagLocal)
{
    if (operand.isConstant()) {
        JSValue value = codeBlock()->getConstant(operand.reg);
        m_body->f64Const(value.isNumber() ? value.asNumber() : 0);
        return;
    }
    loadPayload(operand);
    m_body->op(Op::F64ConvertI32S);
    if (operand.inLocals()) {
        // The bits of a double: the tag is its high word
        m_body->localGet(operand.tag);
        m_body->op(Op::I64ExtendI32U);
        m_body->i64Const(32);
        m_body->op(Op::I64Shl);
        m_body->localGet(operand.payload);
        m_body->op(Op::I64ExtendI32U);
        m_body->op(Op::I64Or);
        m_body->op(Op::F64ReinterpretI64);
    } else {
        address(operand);
        m_body->f64Load(slot(operand));
    }
    m_body->localGet(tagLocal);
    m_body->i32Const(int32Tag);
    m_body->op(Op::I32Eq);
    m_body->select();
}

void Compiler::cellType(uint32_t cellLocal)
{
    m_body->localGet(cellLocal);
    m_body->i32Load8U(JSCell::typeInfoTypeOffset());
}

void Compiler::writeBarrier(uint32_t cellLocal)
{
    m_body->localGet(cellLocal);
    m_body->i32Load8U(JSCell::cellStateOffset());
    m_body->i32Const(blackThreshold);
    m_body->op(Op::I32LeU);
    m_body->ifThen();
    pushFrame();
    m_body->localGet(cellLocal);
    m_body->i32Const(reinterpret_cast<uintptr_t>(&llint_write_barrier_slow));
    m_body->callIndirect(barrierType());
    m_body->end();
}

void Compiler::writeBarrierOnOperands(const Operand& base, const Operand& value)
{
    loadTag(value);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    loadTag(base);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32And);
    m_body->ifThen();
    loadPayload(base);
    m_body->localSet(m_e);
    writeBarrier(m_e);
    m_body->end();
}

void Compiler::writeBarrierOnContextCell(ptrdiff_t field, const Operand& value)
{
    loadTag(value);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    contextField(field);
    m_body->localSet(m_e);
    writeBarrier(m_e);
    m_body->end();
}

void Compiler::callSlowPath(SlowPath slowPath, const JSInstructionStream::Ref& instruction)
{
    pushFrame();
    m_body->i32Const(instruction.offset());
    m_body->i32Const(reinterpret_cast<uintptr_t>(slowPath));
    pushContext();
    callHelper(Helper::SlowPathCall);
    checkException(instruction);
}

template<typename Bytecode>
void Compiler::emitCall(const JSInstructionStream::Ref& instruction)
{
    constexpr bool isVarargs = requires(Bytecode bytecode) { bytecode.m_firstVarArg; };
    constexpr bool isTailCall = std::is_same_v<Bytecode, OpTailCall> || std::is_same_v<Bytecode, OpTailCallVarargs>;
    std::optional<HostCall> intrinsic;
    if constexpr (std::is_same_v<Bytecode, OpCall> || std::is_same_v<Bytecode, OpCallIgnoreResult> || std::is_same_v<Bytecode, OpTailCall>) {
        auto bytecode = instruction->as<Bytecode>();
        intrinsic = calleeIntrinsic(instruction, bytecode.m_callee, bytecode.m_argc);
        if (intrinsic) {
            emitHostIntrinsic(*intrinsic, bytecode.m_callee, bytecode.m_argv, bytecode.m_argc, [&] {
                if constexpr (requires { bytecode.m_dst; })
                    return bytecode.m_dst;
                return VirtualRegister();
            }());
            m_body->localGet(m_next);
            m_body->op(Op::I32Eqz);
            m_body->ifThen();
        }
    }
    if constexpr (isTailCall)
        emitTailCallExit(instruction);
    else if constexpr (isVarargs)
        callSlowPath(callVarargsFromCompiledCode<Bytecode>, instruction);
    else {
        constexpr bool isConstruct = std::is_same_v<Bytecode, OpConstruct> || std::is_same_v<Bytecode, OpSuperConstruct>;
        auto bytecode = instruction->as<Bytecode>();
        VirtualRegister dst;
        if constexpr (requires { bytecode.m_dst; })
            dst = bytecode.m_dst;
        bool inlined = false;
        if constexpr (std::is_same_v<Bytecode, OpCall> || std::is_same_v<Bytecode, OpCallIgnoreResult>)
            inlined = emitInlinedCall(instruction, bytecode.m_callee, bytecode.m_argc, bytecode.m_argv, dst);
        if (inlined) {
            // The callee is no longer the inlined one: the call
            m_body->localGet(m_next);
            m_body->op(Op::I32Eqz);
            m_body->ifThen(Hint::Unlikely);
        }
        emitCompiledCall(instruction, bytecode.m_callee, bytecode.m_argc, bytecode.m_argv, dst, isConstruct);
        if (inlined)
            m_body->end();
        endFastPaths(callFromCompiledCode<Bytecode>, instruction);
    }
    if (intrinsic)
        m_body->end();
}

// Out of the function at a tail call, with the frame's bytecode offset at it: the interpreter or
// the compiled caller makes the call in place of this frame (tailCallStatus), an op_tail_call's
// call also in pendingTailCall
void Compiler::emitTailCallExit(const JSInstructionStream::Ref& instruction)
{
    RELEASE_ASSERT(m_frame == &m_outermostFrame);
    auto store = [&](uint32_t* address) {
        m_body->i32Const(reinterpret_cast<uintptr_t>(address));
        m_body->localGet(m_a);
        m_body->i32Store(0);
    };
    if (instruction->is<OpTailCall>()) {
        auto bytecode = instruction->as<OpTailCall>();
        loadTag(bytecode.m_callee);
        m_body->localSet(m_a);
        store(&pendingTailCall.calleeTag);
        loadPayload(bytecode.m_callee);
        m_body->localSet(m_a);
        store(&pendingTailCall.callee);
        m_body->i32Const(bytecode.m_argv * sizeof(Register));
        m_body->localSet(m_a);
        store(&pendingTailCall.argvBytes);
        m_body->i32Const(bytecode.m_argc);
    } else
        m_body->i32Const(0);
    m_body->localSet(m_a);
    store(&pendingTailCall.argc);
    pushFrame();
    m_body->i32Const(CallSiteIndex(BytecodeIndex(instruction.offset())).bits());
    m_body->i32Store(static_cast<uint32_t>(static_cast<int>(CallFrameSlot::argumentCountIncludingThis) * sizeof(Register) + TagOffset));
    m_body->i32Const(tailCallStatus);
    m_body->returnValue();
}

// A call of a compiled or host callee in the callee table, in WASM: what callFromCompiledCode does
// for it without the call into C++, which took about a third of the time of a call. The work is in
// a helper function (emitCompiledCallFunction), so a site costs a few instructions: with the work
// at every site, compiled code grew by 20 to 40 % and a large VM function ran slower, also once V8
// had optimized it. Sets m_next when it did the call; everything else (other callees, deep
// nesting, a full stack) is left to callFromCompiledCode.
void Compiler::emitCompiledCall(const JSInstructionStream::Ref& instruction, VirtualRegister callee, unsigned argc, unsigned argv, VirtualRegister dst, bool isConstruct)
{
    CallSiteCache* site = nextCallSite();
    beginFastPaths();
    if (callee.isConstant()) {
        // A constant callee (the link time constants that builtins call, like @toObject): into
        // the callee slot of the callee's frame, which the call writes anyway, for compiledCall to
        // read it there
        VirtualRegister slot(static_cast<int>(CallFrameSlot::callee) - static_cast<int>(argv));
        load(callee, m_t1, m_t2);
        storeTagAndPayload(slot, m_t1, m_t2);
        callee = slot;
    }
    site->calleeOffset = callee.offset() * static_cast<int>(sizeof(Register));
    site->argvBytes = argv * sizeof(Register);
    site->argc = argc;
    site->callSiteBits = CallSiteIndex(BytecodeIndex(instruction.offset())).bits();
    site->isConstruct = isConstruct;
    pushFrame();
    contextAddress(site);
    callHelper(Helper::CompiledCall);
    m_body->localTee(m_g);
    m_body->i32Const(compiledCallNotDone);
    m_body->op(Op::I32Ne);
    m_body->ifThen();
    m_body->localGet(m_g);
    m_body->ifThen();
    exceptionExit(instruction);
    m_body->end();
    if (dst.isValid()) {
        // The result in the `this` slot of the callee's frame
        load(VirtualRegister(static_cast<int>(CallFrameSlot::thisArgument) - static_cast<int>(argv)), m_t1, m_t2);
        storeTagAndPayload(dst, m_t1, m_t2);
    }
    fastPathDone();
    m_body->end();
}

std::optional<InlinedCallee> Compiler::inlineCandidate(const JSInstructionStream::Ref& instruction)
{
    if (!inlinesCalls())
        return std::nullopt;
    auto [executable, calleeCodeBlock] = inlinableCallee(m_vm, codeBlock(), instruction);
    if (!calleeCodeBlock)
        return std::nullopt;
    auto compiled = compiledCode().find(calleeCodeBlock);
    if (compiled == compiledCode().end() || !compiled->value.function || !compiled->value.context)
        return std::nullopt;
    return InlinedCallee { executable, calleeCodeBlock, compiled->value.context.get() };
}

// The call site's only callee as the interpreter's call link saw it, when it is a leaf of the
// caller's realm (inlinable), compiled or not
std::pair<FunctionExecutable*, CodeBlock*> Compiler::inlinableCallee(VM& vm, CodeBlock* caller, const JSInstructionStream::Ref& instruction)
{
    auto [calleeRegister, argc] = instruction->is<OpCall>() ? std::pair { instruction->as<OpCall>().m_callee, instruction->as<OpCall>().m_argc }
        : std::pair { instruction->as<OpCallIgnoreResult>().m_callee, instruction->as<OpCallIgnoreResult>().m_argc };
    auto* callLinkInfo = callLinkInfoOf(caller, instruction);
    if (calleeRegister.isConstant() || callLinkInfo->mode() != CallLinkInfo::Mode::Monomorphic)
        return { };
    // Not a bound function (a host function's executable), Function.prototype.call or another
    // builtin
    auto* callee = dynamicDowncast<JSFunction>(callLinkInfo->callee());
    auto* executable = callee ? dynamicDowncast<FunctionExecutable>(callee->executable()) : nullptr;
    if (!executable || executable->isBuiltinFunction() || isFunctionPrototypeCall(vm, executable))
        return { };
    CodeBlock* calleeCodeBlock = executable->codeBlockForCall();
    if (!calleeCodeBlock || calleeCodeBlock == caller || calleeCodeBlock->couldBeTainted())
        return { };
    // The incumbent realm: the caller's
    if (calleeCodeBlock->globalObject() != caller->globalObject() || !inlinable(calleeCodeBlock, argc))
        return { };
    return { executable, calleeCodeBlock };
}

// A leaf: at most 64 instructions in 72 bytes of bytecode, every parameter passed, no loops,
// handlers, switches or calls (but of the host functions emitHostIntrinsic does at their site), no
// arguments object, rest parameter, closure, eval, `with`, generator, async function or tail call.
// Only instructions whose emission reads nothing but the frame it emits for (Frame).
bool Compiler::inlinable(CodeBlock* callee, unsigned argumentCountIncludingThis)
{
    auto& instructions = callee->instructions();
    if (instructions.size() > maximumInlinedBytes || callee->numParameters() > argumentCountIncludingThis || callee->numberOfExceptionHandlers()
        || callee->codeType() != FunctionCode || isGeneratorOrAsyncFunctionBodyParseMode(callee->unlinkedCodeBlock()->parseMode()))
        return false;
    auto first = instructions.begin();
    if (first == instructions.end() || (*first)->opcodeID() != op_enter)
        return false;
    // Jumps only forward, and their targets (where calleeIntrinsic forgets the names)
    HashSet<unsigned, WTF::IntHash<unsigned>, WTF::UnsignedWithZeroKeyHashTraits<unsigned>> targets;
    unsigned count = 0;
    for (auto it = ++instructions.begin(); it != instructions.end(); ++it) {
        auto& instruction = *it;
        if (++count > maximumInlinedInstructions)
            return false;
        if (auto label = jumpLabel(instruction)) {
            unsigned target = targetOf(callee, instruction, *label);
            if (target <= instruction.offset())
                return false;
            targets.add(target);
        }
    }
    Vector<std::pair<int, Identifier>> names;
    for (auto it = ++instructions.begin(); it != instructions.end(); ++it) {
        auto& instruction = *it;
        if (targets.contains(instruction.offset()))
            names.clear();
        auto opcode = instruction->opcodeID();
        switch (opcode) {
        case op_mov: case op_nop: case op_add: case op_sub: case op_mul: case op_div: case op_mod: case op_inc: case op_dec:
        case op_negate: case op_less: case op_lesseq: case op_greater: case op_greatereq: case op_eq: case op_neq:
        case op_stricteq: case op_nstricteq: case op_bitand: case op_bitor: case op_bitxor: case op_lshift: case op_rshift:
        case op_urshift: case op_bitnot: case op_not: case op_unsigned: case op_below: case op_beloweq: case op_to_number:
        case op_to_numeric: case op_get_by_id_direct: case op_get_length: case op_put_by_id: case op_get_by_val:
        case op_put_by_val: case op_get_from_scope: case op_put_to_scope: case op_resolve_scope: case op_get_scope:
        case op_typeof: case op_typeof_is_undefined: case op_is_empty: case op_is_undefined_or_null: case op_is_boolean:
        case op_is_number: case op_is_cell_with_type: case op_is_object: case op_eq_null: case op_neq_null:
        case op_instanceof: case op_check_tdz: case op_to_this: case op_new_object: case op_new_array:
        case op_new_array_buffer: case op_argument_count: case op_get_argument: case op_ret:
            break;
        case op_get_by_id: {
            auto bytecode = instruction->as<OpGetById>();
            names.removeFirstMatching([&](auto& entry) { return entry.first == bytecode.m_dst.offset(); });
            names.append({ bytecode.m_dst.offset(), callee->identifier(bytecode.m_property) });
            break;
        }
        case op_call: case op_call_ignore_result: {
            // Only of a host function computed at the site (calleeIntrinsic)
            auto [calleeRegister, argc] = opcode == op_call ? std::pair { instruction->as<OpCall>().m_callee, instruction->as<OpCall>().m_argc }
                : std::pair { instruction->as<OpCallIgnoreResult>().m_callee, instruction->as<OpCallIgnoreResult>().m_argc };
            auto name = names.findIf([&](auto& entry) { return entry.first == calleeRegister.offset(); });
            auto intrinsic = name == notFound ? std::nullopt : hostIntrinsicNamed(names[name].second, argc);
            if (intrinsic && hostIntrinsicFunction(callee->globalObject(), *intrinsic))
                break;
            if (!linkedHostCall(callee->globalObject(), *callLinkInfoOf(callee, instruction), calleeRegister, argc))
                return false;
            break;
        }
        default:
            if (!jumpLabel(instruction))
                return false;
            break;
        }
        // The next instruction starts a block
        if (jumpLabel(instruction) || opcode == op_ret)
            names.clear();
    }
    return true;
}

void Compiler::findBlocks(Frame& frame)
{
    auto& instructions = frame.codeBlock->instructions();
    auto it = instructions.begin();
    HashSet<unsigned, WTF::IntHash<unsigned>, WTF::UnsignedWithZeroKeyHashTraits<unsigned>> starts;
    starts.add((*it).offset() + (*it)->size());
    for (++it; it != instructions.end(); ++it) {
        auto& instruction = *it;
        unsigned next = instruction.offset() + instruction->size();
        if (auto label = jumpLabel(instruction)) {
            starts.add(targetOf(frame.codeBlock, instruction, *label));
            starts.add(next);
        } else if (instruction->opcodeID() == op_ret)
            starts.add(next);
    }
    for (auto start : starts) {
        if (start < instructions.size())
            frame.starts.append(start);
    }
    std::sort(frame.starts.begin(), frame.starts.end());
    for (unsigned i = 0; i < frame.starts.size(); ++i)
        frame.blockAt.add(frame.starts[i], i);
    frame.blockCount = frame.starts.size();
}

// The callee that scan chose for the call site, inlined: while the callee is a function of its
// executable with its CodeBlock (the caller's context's InlinedCallee, cleared when that CodeBlock
// goes away), the site writes the callee's frame exactly as compiledCall and the callee's call
// entry write it (the header, the caller's bytecode offset and the C loop's stack pointer below the
// callee's registers after the room check in the module's inlinedFrame, then the CodeBlock with its
// write barrier, the variables, the scope), checks traps like a compiled entry and runs the
// callee's instructions in that frame, with the callee's own context (its metadata, constants and
// sites). The register cache starts empty at both edges, so the frame is the truth at every
// safepoint and the slow paths inside see the callee's frame on top, as with a call. op_ret puts
// the result into the caller's destination; an exception leaves like a compiledCall that returned
// 1: to the call's handler or out. Sets m_next when the inlined code made the call; else (another
// callee, no room in the JS stack) the site makes the call as before.
bool Compiler::emitInlinedCall(const JSInstructionStream::Ref& instruction, VirtualRegister callee, unsigned argc, unsigned argv, VirtualRegister dst)
{
    if (m_frame != &m_outermostFrame)
        return false;
    auto site = m_inlineSites.find(instruction.offset());
    if (site == m_inlineSites.end())
        return false;
    InlinedCallee* inlined = &m_context->inlined()[site->value];
    CodeBlock* calleeCodeBlock = inlined->codeBlock;
    if (!m_inlineLocals) {
        m_inlineLocals = InlineLocals { };
        for (auto* local : { &m_inlineLocals->frame, &m_inlineLocals->base, &m_inlineLocals->context, &m_inlineLocals->metadata, &m_inlineLocals->savedStackPointer, &m_inlineLocals->resultTag, &m_inlineLocals->resultPayload })
            *local = m_body->addLocal(ValueType::I32);
    }
    auto& locals = *m_inlineLocals;
    auto inlinedField = [&](const void* field) {
        contextField(reinterpret_cast<const uint8_t*>(field) - reinterpret_cast<const uint8_t*>(m_context.get()));
    };
    uint32_t localsBytes = calleeCodeBlock->numCalleeLocals() * sizeof(Register);

    beginFastPaths();
    m_body->block();
    uint32_t notInlined = m_body->depth();
    m_body->i32Const(reinterpret_cast<uintptr_t>(cloopStackPointerAddress(m_vm)));
    m_body->i32Load(0);
    m_body->localSet(locals.savedStackPointer);
    pushFrame();
    loadTag(callee);
    loadPayload(callee);
    inlinedField(&inlined->executable);
    inlinedField(&inlined->codeBlock);
    m_body->i32Const(argv * sizeof(Register) + localsBytes);
    m_body->i32Const(argv * sizeof(Register));
    m_body->i32Const(argc);
    m_body->i32Const(CallSiteIndex(BytecodeIndex(instruction.offset())).bits());
    callHelper(Helper::InlinedFrame);
    m_body->localTee(locals.frame);
    m_body->op(Op::I32Eqz);
    m_body->brIf(m_body->depth() - notInlined, Hint::Unlikely);

    // The callee's frame for its instructions
    Frame frame;
    frame.codeBlock = calleeCodeBlock;
    frame.context = inlined->context;
    frame.contextLocal = locals.context;
    frame.metadataLocal = locals.metadata;
    frame.frameLocal = locals.frame;
    frame.base = locals.base;
    frame.baseBias = (calleeCodeBlock->numCalleeLocals() + 16) * sizeof(Register);
    frame.resultTag = locals.resultTag;
    frame.resultPayload = locals.resultPayload;
    findBlocks(frame);
    m_body->localGet(locals.frame);
    m_body->i32Const(frame.baseBias);
    m_body->op(Op::I32Sub);
    m_body->localSet(locals.base);
    inlinedField(&inlined->context);
    m_body->localTee(locals.context);
    m_body->i32Load(OBJECT_OFFSETOF(Context, metadata));
    m_body->localSet(locals.metadata);

    // The caller's state of its current instruction, which the callee's instructions set
    auto instructionIndex = m_instructionIndex;
    auto instructionStart = m_instructionStart;
    auto instructionScope = m_instructionScope;
    auto instructionCalls = m_instructionCalls;
    auto instructionLoops = m_instructionLoops;
    auto instructionClock = m_instructionClock;
    auto clobbers = m_clobbers;
    auto clobbersBelow = m_clobbersBelow;
    auto clobbersAll = m_clobbersAll;
    bool registerCacheOn = m_registerCacheOn;
    invalidateRegisterCache();

    m_body->block();
    frame.exceptionDepth = m_body->depth();
    m_body->block();
    frame.returnDepth = m_body->depth();
    Frame* caller = m_frame;
    m_frame = &frame;
    emitCallEntry();
    emitTrapCheck(calleeCodeBlock->instructions().at(frame.starts[0]));
    // Only jumps forward: the code of block i after the end of the i-th of the blocks around it
    for (unsigned i = 0; i + 1 < frame.blockCount; ++i)
        m_body->block();
    for (unsigned block = 0; block < frame.blockCount; ++block) {
        if (block)
            m_body->end();
        emitBlock(block);
    }
    m_body->unreachable();
    m_frame = caller;
    m_instructionIndex = instructionIndex;
    m_instructionStart = instructionStart;
    m_instructionScope = instructionScope;
    m_instructionCalls = instructionCalls;
    m_instructionLoops = instructionLoops;
    m_instructionClock = instructionClock;
    m_clobbers = WTF::move(clobbers);
    m_clobbersBelow = clobbersBelow;
    m_clobbersAll = clobbersAll;
    m_registerCacheOn = registerCacheOn;
    invalidateRegisterCache();
    m_body->end();

    // Back in the caller's frame, like compiledCall after the call: its stack pointer and top frame
    auto leave = [&] {
        m_body->localGet(locals.savedStackPointer);
        pushFrame();
        callHelper(Helper::InlinedLeave);
    };
    // op_ret
    leave();
    if (dst.isValid())
        storeTagAndPayload(dst, locals.resultTag, locals.resultPayload);
    fastPathDone();
    m_body->br(m_body->depth() - notInlined);
    m_body->end();
    // An exception
    leave();
    exceptionExit(instruction);
    m_body->end();
    return true;
}

// The functions of emitCompiledCall in the runtime module. compiledCall: (cfr, the site's
// CallSiteCache) -> 0 when it called (the result in the `this` slot of the callee's frame), 1
// after an exception, compiledCallNotDone when the callee is neither a compiled nor a host function
// in the table or the call needs C++. It is the common case only, straight and with few locals: the
// site's compiled callee of this epoch with enough arguments, shallow nesting and room in the JS
// stack. It writes the header of the callee's frame that the call makes (caller, return pc,
// callee, argument count) and calls the callee at callEntry, which does the rest of op_enter's work
// with its own constants; a host function of the site's cache or the table goes to
// compiledCallHost. compiledCallMiss, with the same parameters and results, takes the rest: the
// site's cache filled at the first callee of an epoch, too few arguments, and the calls
// Function.prototype.call and bound functions make. compiledTailCalls: (cfr, the frame of the call,
// the frame it moved to, its extent) -> status, the tail calls a callee returned at. The site's
// operands are in its cache, so a site passes two values. compiledCallHost: (cfr, the callee's
// frame, the callee, argument count, host function) -> status, the call of a host function, from
// compiledCall, compiledCallMiss and callGetter. callGetter: (cfr, the getter's frame, the
// GetterSetter, `this`, the caller's call site bits) -> status, a getter that keyedLoad or
// megamorphicGetById found.
void Compiler::emitCompiledCallFunction(Helper kind)
{
    VM& vm = m_vm;
    auto& table = callTargets(vm);
    const ValueType callParameters[] = { ValueType::I32, ValueType::I32 };
    const ValueType tailParameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType hostParameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType getterParameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType status[] = { ValueType::I32 };
    std::span<const ValueType> parameters = callParameters;
    if (kind == Helper::CompiledTailCalls)
        parameters = tailParameters;
    else if (kind == Helper::CompiledCallHost)
        parameters = hostParameters;
    else if (kind == Helper::CallGetter)
        parameters = getterParameters;
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, status), parameters.size());
    // The parameters: compiledCall and compiledCallMiss take the site, compiledTailCalls the frames
    // and the extent, compiledCallHost the callee's frame, the callee, the argument count and the
    // host function, callGetter the getter's frame, the GetterSetter, `this` and the caller's
    // bytecode offset (its call site bits)
    constexpr uint32_t site = 1;
    uint32_t first = 1;
    uint32_t frame = 2;
    uint32_t extent = 3;
    auto local = [&] { return m_body->addLocal(ValueType::I32); };
    uint32_t calleeTag = 0, callee = 0, argc = 0, isConstruct = 0, key = 0, entry = 0, function = 0, top = 0, saved = 0, result = 0,
        temporary = 0, end = 0, moved = 0, level = 0, localsBytes = 0, numParameters = 0, hostFunction = 0, hostResult = 0, shift = 0,
        override = 0, hasOverride = 0, steps = 0, value = 0;
    auto field = [](ptrdiff_t offset) { return static_cast<uint32_t>(offset); };
    auto header = [](CallFrameSlot slot, int32_t part) { return static_cast<uint32_t>(static_cast<int>(slot) * sizeof(Register) + part); };
    auto loadAddress = [&](const void* address) {
        m_body->i32Const(reinterpret_cast<uintptr_t>(address));
        m_body->i32Load(0);
    };
    auto storeAddress = [&](const void* address, uint32_t local) {
        m_body->i32Const(reinterpret_cast<uintptr_t>(address));
        m_body->localGet(local);
        m_body->i32Store(0);
    };
    auto notDoneIf = [&] {
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(compiledCallNotDone);
        m_body->returnValue();
        m_body->end();
    };
    auto loadSite = [&](ptrdiff_t offset) {
        m_body->localGet(site);
        m_body->i32Load(field(offset));
    };
    auto storeSite = [&](ptrdiff_t offset, const auto& value) {
        m_body->localGet(site);
        value();
        m_body->i32Store(field(offset));
    };
    // The callee's executable (also through its rare data) into key
    auto loadExecutable = [&] {
        m_body->localGet(callee);
        m_body->i32Load(JSFunction::offsetOfExecutableOrRareData());
        m_body->localTee(key);
        m_body->i32Const(JSFunction::rareDataTag);
        m_body->op(Op::I32And);
        m_body->ifThen();
        m_body->localGet(key);
        m_body->i32Load(FunctionRareData::offsetOfExecutable() - JSFunction::rareDataTag);
        m_body->localSet(key);
        m_body->end();
    };
    // The slot of the key in the table (CallTargets::index) into entry
    auto slotOf = [&] {
        m_body->localGet(key);
        m_body->i32Const(4);
        m_body->op(Op::I32ShrU);
        m_body->localGet(key);
        m_body->i32Const(15);
        m_body->op(Op::I32ShrU);
        m_body->op(Op::I32Xor);
        m_body->i32Const(CallTargets::count - 1);
        m_body->op(Op::I32And);
        m_body->i32Const(sizeof(CallTarget));
        m_body->op(Op::I32Mul);
        m_body->i32Const(reinterpret_cast<uintptr_t>(&table.targets[0]));
        m_body->op(Op::I32Add);
        m_body->localSet(entry);
    };
    // The entry of the key into entry; failIf leaves unless it is the key's from this epoch
    auto findEntry = [&](const auto& failIf) {
        slotOf();
        m_body->localGet(entry);
        m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, key)));
        m_body->localGet(key);
        m_body->op(Op::I32Ne);
        failIf();
        m_body->localGet(entry);
        m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, epoch)));
        loadAddress(&table.epoch);
        m_body->op(Op::I32Ne);
        failIf();
    };
    // Leaves (failIf) unless the callee is a JSFunction
    auto functionIf = [&](const auto& failIf) {
        m_body->localGet(calleeTag);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Ne);
        failIf();
        m_body->localGet(callee);
        m_body->i32Load8U(JSCell::typeInfoTypeOffset());
        m_body->i32Const(JSFunctionType);
        m_body->op(Op::I32Ne);
        failIf();
    };
    // The callee: a JSFunction, its entry in the table from this epoch with a compiled function, or
    // with a host function (function 0); with `arity`, a compiled function also needs enough
    // arguments. failIf leaves when the value on the stack is true.
    auto lookUp = [&](const auto& failIf, bool arity) {
        functionIf(failIf);
        loadExecutable();
        m_body->localGet(key);
        m_body->localGet(isConstruct);
        m_body->op(Op::I32Add);
        m_body->localSet(key);
        findEntry(failIf);
        m_body->localGet(entry);
        m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, function)));
        m_body->localTee(function);
        if (!arity) {
            m_body->drop();
            return;
        }
        m_body->ifThen();
        m_body->localGet(entry);
        m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, numParameters)));
        m_body->localGet(argc);
        m_body->op(Op::I32GtU);
        failIf();
        m_body->end();
    };
    // Room in the JS stack below the frame in the local for the callee's locals (their size in
    // bytes pushed by localsBytes): their end into top
    auto roomIf = [&](uint32_t frameLocal, const auto& localsBytes, const auto& failIf) {
        m_body->localGet(frameLocal);
        localsBytes();
        m_body->op(Op::I32Sub);
        m_body->localTee(top);
        loadAddress(cloopStackLimitAddress(vm));
        m_body->op(Op::I32LtU);
        failIf();
    };
    auto entryLocalsBytes = [&] {
        m_body->localGet(entry);
        m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, numCalleeLocals)));
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
    };
    // The header of the callee's frame that the caller writes (caller, return pc, callee, argument
    // count)
    auto storeHeader = [&] {
        m_body->localGet(frame);
        m_body->localGet(cfr);
        m_body->i32Store(field(CallFrame::callerFrameOffset()));
        m_body->localGet(frame);
        m_body->i32Const(0);
        m_body->i32Store(field(CallFrame::returnPCOffset()));
        m_body->localGet(frame);
        m_body->i32Const(cellTag);
        m_body->i32Store(header(CallFrameSlot::callee, TagOffset));
        m_body->localGet(frame);
        m_body->localGet(callee);
        m_body->i32Store(header(CallFrameSlot::callee, PayloadOffset));
        m_body->localGet(frame);
        m_body->localGet(argc);
        m_body->i32Store(header(CallFrameSlot::argumentCountIncludingThis, PayloadOffset));
    };
    // The call in the frame: the header of the callee's frame, the callee at its call entry with
    // the stack pointer below its registers (runCompiled), the status into result
    auto runInFrame = [&] {
        storeHeader();
        storeAddress(cloopStackPointerAddress(vm), top);
        loadAddress(&depth);
        m_body->localTee(level);
        m_body->i32Const(1);
        m_body->op(Op::I32Add);
        m_body->localSet(temporary);
        storeAddress(&depth, temporary);
        m_body->localGet(frame);
        m_body->i32Const(static_cast<int32_t>(callEntry));
        m_body->localGet(function);
        m_body->callIndirect(functionType);
        m_body->localSet(result);
        // Its loops return to be called again (the loop out of the common path: V8 checks for
        // interrupts at every loop header it passes)
        m_body->localGet(result);
        m_body->i32Const(reenterStatus);
        m_body->op(Op::I32GeS);
        m_body->ifThen(Hint::Unlikely);
        m_body->loop();
        m_body->localGet(frame);
        m_body->localGet(result);
        m_body->i32Const(reenterStatus);
        m_body->op(Op::I32Sub);
        m_body->localGet(function);
        m_body->callIndirect(functionType);
        m_body->localTee(result);
        m_body->i32Const(reenterStatus);
        m_body->op(Op::I32GeS);
        m_body->brIf(0);
        m_body->end();
        m_body->end();
        storeAddress(&depth, level);
    };
    // The end of a frame's arguments (the count in the local), aligned: where the frame of its tail
    // call ends (the interpreter's prepareForTailCall)
    auto alignedFrameSize = [&](uint32_t count) {
        const int32_t alignment = stackAlignmentRegisters();
        m_body->localGet(count);
        m_body->i32Const(CallFrame::headerSizeInRegisters + alignment - 1);
        m_body->op(Op::I32Add);
        m_body->i32Const(-alignment);
        m_body->op(Op::I32And);
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
    };
    // A loop over the registers from `this` on up to the count in the local, `body` with the
    // offset of each from the frame's `this` in bytes in temporary
    auto forEachArgument = [&](uint32_t from, uint32_t to, const auto& body) {
        m_body->localGet(from);
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
        m_body->localSet(temporary);
        m_body->block();
        m_body->loop();
        m_body->localGet(temporary);
        m_body->localGet(to);
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32GeU);
        m_body->brIf(1);
        body();
        m_body->localGet(temporary);
        m_body->i32Const(sizeof(Register));
        m_body->op(Op::I32Add);
        m_body->localSet(temporary);
        m_body->br(0);
        m_body->end();
        m_body->end();
    };
    // The result of the last call where the caller reads it: the `this` slot of the first frame
    // (the frame moved for missing arguments or by tail calls)
    auto resultToFirst = [&] {
        m_body->localGet(frame);
        m_body->localGet(first);
        m_body->op(Op::I32Ne);
        m_body->ifThen(Hint::Unlikely);
        m_body->localGet(first);
        m_body->localGet(frame);
        m_body->i64Load(header(CallFrameSlot::thisArgument, 0));
        m_body->i64Store(header(CallFrameSlot::thisArgument, 0));
        m_body->end();
    };
    auto tailCalls = [&] {
        m_body->localGet(cfr);
        m_body->localGet(first);
        m_body->localGet(frame);
        m_body->localGet(extent);
        callHelper(Helper::CompiledTailCalls);
        m_body->localSet(result);
    };

    if (kind == Helper::CompiledCall) {
        calleeTag = local();
        callee = local();
        argc = local();
        isConstruct = local();
        key = local();
        entry = local();
        function = local();
        numParameters = local();
        localsBytes = local();
        frame = local();
        top = local();
        saved = local();
        level = local();
        temporary = local();
        result = local();
        hostFunction = local();
        auto missIf = [&] {
            m_body->ifThen(Hint::Unlikely);
            m_body->localGet(cfr);
            m_body->localGet(site);
            callHelper(Helper::CompiledCallMiss);
            m_body->returnValue();
            m_body->end();
        };
        // The callee from its register: the site's callee of this epoch, else (a site of many
        // callees, like an obfuscated VM's dispatch) its entry in the table. A site whose cache is of
        // another epoch fills it in compiledCallMiss.
        m_body->localGet(cfr);
        loadSite(OBJECT_OFFSETOF(CallSiteCache, calleeOffset));
        m_body->op(Op::I32Add);
        m_body->localTee(temporary);
        m_body->i32Load(TagOffset);
        m_body->localSet(calleeTag);
        m_body->localGet(temporary);
        m_body->i32Load(PayloadOffset);
        m_body->localSet(callee);
        loadSite(OBJECT_OFFSETOF(CallSiteCache, epoch));
        loadAddress(&table.epoch);
        m_body->op(Op::I32Ne);
        missIf();
        m_body->localGet(callee);
        loadSite(OBJECT_OFFSETOF(CallSiteCache, callee));
        m_body->op(Op::I32Eq);
        m_body->localGet(calleeTag);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
        m_body->ifThen(Hint::Likely);
        loadSite(OBJECT_OFFSETOF(CallSiteCache, function));
        m_body->localSet(function);
        loadSite(OBJECT_OFFSETOF(CallSiteCache, numParameters));
        m_body->localSet(numParameters);
        loadSite(OBJECT_OFFSETOF(CallSiteCache, localsBytes));
        m_body->localSet(localsBytes);
        m_body->elseThen();
        loadSite(OBJECT_OFFSETOF(CallSiteCache, isConstruct));
        m_body->localSet(isConstruct);
        lookUp(missIf, false);
        m_body->localGet(entry);
        m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, numParameters)));
        m_body->localSet(numParameters);
        entryLocalsBytes();
        m_body->localSet(localsBytes);
        m_body->end();
        // A compiled function with enough arguments (a varargs call writes its count into the
        // site), at a nesting without a probe (roomForCompiledCode); else a host function (function
        // 0) leaves for compiledCallHost with its function from the table's entry or the site's
        // cache (entry 0), and the rest for the miss path
        m_body->localGet(numParameters);
        loadSite(OBJECT_OFFSETOF(CallSiteCache, argc));
        m_body->localTee(argc);
        m_body->op(Op::I32GtU);
        loadAddress(&depth);
        loadAddress(&trustedDepth);
        m_body->op(Op::I32GeU);
        m_body->op(Op::I32Or);
        m_body->localGet(function);
        m_body->op(Op::I32Eqz);
        m_body->op(Op::I32Or);
        m_body->ifThen(Hint::Unlikely);
        m_body->localGet(function);
        missIf();
        // (with entry 0 the first load reads low memory, which the select drops)
        m_body->localGet(entry);
        m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, hostFunction)));
        loadSite(OBJECT_OFFSETOF(CallSiteCache, hostFunction));
        m_body->localGet(entry);
        m_body->select();
        m_body->localTee(hostFunction);
        // Not the entry of a forwarding callee (host function 0), which the miss path takes
        m_body->op(Op::I32Eqz);
        missIf();
        m_body->localGet(cfr);
        loadSite(OBJECT_OFFSETOF(CallSiteCache, callSiteBits));
        m_body->i32Store(header(CallFrameSlot::argumentCountIncludingThis, TagOffset));
        m_body->localGet(cfr);
        m_body->localGet(cfr);
        loadSite(OBJECT_OFFSETOF(CallSiteCache, argvBytes));
        m_body->op(Op::I32Sub);
        m_body->localGet(callee);
        m_body->localGet(argc);
        m_body->localGet(hostFunction);
        callHelper(Helper::CompiledCallHost);
        m_body->returnValue();
        m_body->end();
        // Room in the JS stack
        m_body->localGet(cfr);
        loadSite(OBJECT_OFFSETOF(CallSiteCache, argvBytes));
        m_body->op(Op::I32Sub);
        m_body->localSet(frame);
        roomIf(frame, [&] { m_body->localGet(localsBytes); }, missIf);
        // The caller's bytecode offset, the call
        m_body->localGet(cfr);
        loadSite(OBJECT_OFFSETOF(CallSiteCache, callSiteBits));
        m_body->i32Store(header(CallFrameSlot::argumentCountIncludingThis, TagOffset));
        loadAddress(cloopStackPointerAddress(vm));
        m_body->localSet(saved);
        runInFrame();
        m_body->localGet(result);
        m_body->i32Const(tailCallStatus);
        m_body->op(Op::I32Eq);
        m_body->ifThen(Hint::Unlikely);
        m_body->localGet(cfr);
        m_body->localGet(frame);
        m_body->localGet(frame);
        m_body->localGet(argc);
        callHelper(Helper::CompiledTailCalls);
        m_body->localSet(result);
        m_body->end();
        storeAddress(cloopStackPointerAddress(vm), saved);
        storeAddress(&vm.topCallFrame, cfr);
        m_body->localGet(result);
        m_body = main;
        return;
    }

    // A host function, like the interpreter calls one: the frame in the JS stack and room in the C
    // stack (VM::isSafeToRecurseSoft; the machine stack has room at a depth below the trusted one),
    // the whole frame in use (a host function that enters the VM again puts its entry frame below),
    // the callee's frame as the top frame during the call, the function with its realm, the global
    // object of its structure (JSObject::realm). Its result in the `this` slot like a compiled
    // callee's; an exception is in the VM. The caller's bytecode offset is set.
    if (kind == Helper::CompiledCallHost) {
        frame = 1;
        callee = 2;
        argc = 3;
        hostFunction = 4;
        top = local();
        saved = local();
        hostResult = m_body->addLocal(ValueType::I64);
        loadAddress(&depth);
        loadAddress(&trustedDepth);
        m_body->op(Op::I32GeU);
        notDoneIf();
        roomIf(frame, [&] { m_body->i32Const(0); }, notDoneIf);
        m_body->i32Const(reinterpret_cast<uintptr_t>(&emscripten_stack_get_current));
        m_body->callIndirect(stackPointerType());
        loadAddress(reinterpret_cast<uint8_t*>(&vm) + VM::offsetOfSoftStackLimit());
        m_body->op(Op::I32LtU);
        notDoneIf();
        storeHeader();
        m_body->localGet(frame);
        m_body->i32Const(0);
        m_body->i32Store(header(CallFrameSlot::codeBlock, 0));
        loadAddress(cloopStackPointerAddress(vm));
        m_body->localSet(saved);
        storeAddress(cloopStackPointerAddress(vm), frame);
        storeAddress(&vm.topCallFrame, frame);
        m_body->localGet(callee);
        m_body->i32Load(JSCell::structureIDOffset());
        m_body->i32Const(~static_cast<int32_t>(StructureID::nukedStructureIDBit));
        m_body->op(Op::I32And);
        m_body->i32Load(Structure::realmOffset());
        m_body->localGet(frame);
        m_body->localGet(hostFunction);
        m_body->callIndirect(slowPathType());
        m_body->localSet(hostResult);
        storeAddress(cloopStackPointerAddress(vm), saved);
        storeAddress(&vm.topCallFrame, cfr);
        loadAddress(reinterpret_cast<uint8_t*>(&vm) + VM::exceptionOffset());
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(1);
        m_body->returnValue();
        m_body->end();
        m_body->localGet(frame);
        m_body->localGet(hostResult);
        m_body->i64Store(header(CallFrameSlot::thisArgument, 0));
        m_body->i32Const(0);
        m_body = main;
        return;
    }

    // A getter of a property that keyedLoad or megamorphicGetById found, `this` its only argument,
    // in a frame above the caller's registers: a compiled getter in the callee table at its call
    // entry like compiledCall calls it, a host getter in the table through compiledCallHost. Other
    // getters, too many parameters, deep nesting and a full stack: compiledCallNotDone before
    // anything changed (but the frame's `this` and the caller's bytecode offset, which C++ writes
    // again).
    if (kind == Helper::CallGetter) {
        frame = 1;
        uint32_t getterSetter = 2, thisCell = 3, bits = 4;
        callee = local();
        argc = local();
        isConstruct = local();
        key = local();
        entry = local();
        function = local();
        top = local();
        saved = local();
        level = local();
        temporary = local();
        result = local();
        m_body->localGet(getterSetter);
        m_body->i32Load(GetterSetter::offsetOfGetter());
        m_body->localTee(callee);
        m_body->i32Load8U(JSCell::typeInfoTypeOffset());
        m_body->i32Const(JSFunctionType);
        m_body->op(Op::I32Ne);
        notDoneIf();
        loadExecutable();
        findEntry(notDoneIf);
        roomIf(frame, [&] { m_body->i32Const(0); }, notDoneIf);
        m_body->localGet(frame);
        m_body->i32Const(cellTag);
        m_body->i32Store(header(CallFrameSlot::thisArgument, TagOffset));
        m_body->localGet(frame);
        m_body->localGet(thisCell);
        m_body->i32Store(header(CallFrameSlot::thisArgument, PayloadOffset));
        m_body->i32Const(1);
        m_body->localSet(argc);
        m_body->localGet(cfr);
        m_body->localGet(bits);
        m_body->i32Store(header(CallFrameSlot::argumentCountIncludingThis, TagOffset));
        m_body->localGet(entry);
        m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, function)));
        m_body->localTee(function);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        m_body->localGet(cfr);
        m_body->localGet(frame);
        m_body->localGet(callee);
        m_body->localGet(argc);
        m_body->localGet(entry);
        m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, hostFunction)));
        callHelper(Helper::CompiledCallHost);
        m_body->returnValue();
        m_body->end();
        m_body->localGet(entry);
        m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, numParameters)));
        m_body->i32Const(1);
        m_body->op(Op::I32GtU);
        loadAddress(&depth);
        loadAddress(&trustedDepth);
        m_body->op(Op::I32GeU);
        m_body->op(Op::I32Or);
        notDoneIf();
        roomIf(frame, entryLocalsBytes, notDoneIf);
        loadAddress(cloopStackPointerAddress(vm));
        m_body->localSet(saved);
        runInFrame();
        m_body->localGet(result);
        m_body->i32Const(tailCallStatus);
        m_body->op(Op::I32Eq);
        m_body->ifThen(Hint::Unlikely);
        m_body->localGet(cfr);
        m_body->localGet(frame);
        m_body->localGet(frame);
        m_body->localGet(argc);
        callHelper(Helper::CompiledTailCalls);
        m_body->localSet(result);
        m_body->end();
        storeAddress(cloopStackPointerAddress(vm), saved);
        storeAddress(&vm.topCallFrame, cfr);
        m_body->localGet(result);
        m_body = main;
        return;
    }

    if (kind == Helper::CompiledTailCalls) {
        calleeTag = local();
        callee = local();
        argc = local();
        isConstruct = local();
        key = local();
        entry = local();
        function = local();
        top = local();
        result = local();
        temporary = local();
        end = local();
        moved = local();
        level = local();
        // The frame of each tail call takes the place of the frame that made it, like the
        // interpreter's prepareForTailCall, and a compiled callee in the table is called here
        // again (a chain of them neither nests nor grows the JS stack); else finishTailCall makes
        // the call
        m_body->i32Const(tailCallStatus);
        m_body->localSet(result);
        m_body->block();
        m_body->loop();
        m_body->localGet(result);
        m_body->i32Const(tailCallStatus);
        m_body->op(Op::I32Ne);
        m_body->brIf(1);
        m_body->block();
        uint32_t viaFinishTailCall = m_body->depth();
        auto finishIf = [&] { m_body->brIf(m_body->depth() - viaFinishTailCall); };
        // The end of the frame (its arguments, at least its parameters), then the call it made: the
        // callee, argv (a frame below the frame's registers) and argc, argc 0 for a varargs call
        m_body->localGet(frame);
        alignedFrameSize(extent);
        m_body->op(Op::I32Add);
        m_body->localSet(end);
        loadAddress(&pendingTailCall.argc);
        m_body->localTee(argc);
        m_body->op(Op::I32Eqz);
        finishIf();
        loadAddress(&pendingTailCall.calleeTag);
        m_body->localSet(calleeTag);
        loadAddress(&pendingTailCall.callee);
        m_body->localSet(callee);
        m_body->i32Const(0);
        m_body->localSet(isConstruct);
        lookUp(finishIf, true);
        // The arguments (`this` first) from below the frame's registers to their place, from the
        // last down: the place is above them
        m_body->localGet(frame);
        loadAddress(&pendingTailCall.argvBytes);
        m_body->op(Op::I32Sub);
        m_body->localSet(key);
        m_body->localGet(end);
        alignedFrameSize(argc);
        m_body->op(Op::I32Sub);
        m_body->localTee(moved);
        m_body->localGet(key);
        m_body->op(Op::I32LtU);
        finishIf();
        roomIf(moved, entryLocalsBytes, finishIf);
        m_body->localGet(moved);
        m_body->localSet(frame);
        m_body->localGet(argc);
        m_body->localSet(extent);
        m_body->localGet(argc);
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
        m_body->localSet(temporary);
        m_body->block();
        m_body->loop();
        m_body->localGet(temporary);
        m_body->op(Op::I32Eqz);
        m_body->brIf(1);
        m_body->localGet(temporary);
        m_body->i32Const(4);
        m_body->op(Op::I32Sub);
        m_body->localSet(temporary);
        m_body->localGet(frame);
        m_body->localGet(temporary);
        m_body->op(Op::I32Add);
        m_body->localGet(key);
        m_body->localGet(temporary);
        m_body->op(Op::I32Add);
        m_body->i32Load(header(CallFrameSlot::thisArgument, 0));
        m_body->i32Store(header(CallFrameSlot::thisArgument, 0));
        m_body->br(0);
        m_body->end();
        m_body->end();
        m_body->localGet(function);
        m_body->ifThen();
        runInFrame();
        m_body->elseThen();
        // A host function, like callFromCompiledCode calls one
        storeHeader();
        m_body->localGet(frame);
        m_body->i32Const(0);
        m_body->i32Store(header(CallFrameSlot::codeBlock, 0));
        m_body->localGet(frame);
        m_body->i32Const(0);
        m_body->i32Const(reinterpret_cast<uintptr_t>(hostTailCallFromCompiledCode));
        m_body->callIndirect(slowPathType());
        m_body->op(Op::I32WrapI64);
        m_body->i32Const(reinterpret_cast<uintptr_t>(exceptionInstructions()));
        m_body->op(Op::I32Eq);
        m_body->localSet(result);
        m_body->end();
        m_body->br(1);
        m_body->end();
        m_body->localGet(frame);
        m_body->i32Const(0);
        m_body->i32Const(reinterpret_cast<uintptr_t>(tailCallFromCompiledCode));
        m_body->callIndirect(slowPathType());
        m_body->op(Op::I32WrapI64);
        m_body->i32Const(reinterpret_cast<uintptr_t>(exceptionInstructions()));
        m_body->op(Op::I32Eq);
        m_body->localSet(result);
        m_body->end();
        m_body->end();
        resultToFirst();
        m_body->localGet(result);
        m_body = main;
        return;
    }

    RELEASE_ASSERT(kind == Helper::CompiledCallMiss);
    first = local();
    frame = local();
    extent = local();
    calleeTag = local();
    callee = local();
    argc = local();
    isConstruct = local();
    key = local();
    entry = local();
    function = local();
    top = local();
    saved = local();
    result = local();
    temporary = local();
    level = local();
    localsBytes = local();
    numParameters = local();
    hostFunction = local();
    shift = local();
    hasOverride = local();
    steps = local();
    override = m_body->addLocal(ValueType::I64);
    value = m_body->addLocal(ValueType::I64);
    // The callee's numbers from its entry in the table
    auto fromEntry = [&] {
        m_body->localGet(entry);
        m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, numParameters)));
        m_body->localSet(numParameters);
        entryLocalsBytes();
        m_body->localSet(localsBytes);
        static_assert(sizeof(TaggedNativeFunction) == sizeof(uint32_t));
        m_body->localGet(entry);
        m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, hostFunction)));
        m_body->localSet(hostFunction);
    };
    // After a forwarding (steps), once every check passed: `this` and the arguments down by the
    // shift in the frame of the call, and `this` of the last bound function; like
    // unwrapForwardingCall
    auto applyForwarding = [&] {
        m_body->localGet(steps);
        m_body->ifThen();
        m_body->localGet(shift);
        m_body->ifThen();
        // Upwards: each register is read before the move writes it
        m_body->i32Const(0);
        m_body->localSet(key);
        forEachArgument(key, argc, [&] {
            m_body->localGet(first);
            m_body->localGet(temporary);
            m_body->op(Op::I32Add);
            m_body->localGet(first);
            m_body->localGet(temporary);
            m_body->op(Op::I32Add);
            m_body->localGet(shift);
            m_body->i32Const(3);
            m_body->op(Op::I32Shl);
            m_body->op(Op::I32Add);
            m_body->i64Load(header(CallFrameSlot::thisArgument, 0));
            m_body->i64Store(header(CallFrameSlot::thisArgument, 0));
        });
        m_body->end();
        m_body->localGet(hasOverride);
        m_body->ifThen();
        m_body->localGet(first);
        m_body->localGet(override);
        m_body->i64Store(header(CallFrameSlot::thisArgument, 0));
        m_body->end();
        m_body->end();
    };

    // The callee from its register
    m_body->localGet(cfr);
    loadSite(OBJECT_OFFSETOF(CallSiteCache, calleeOffset));
    m_body->op(Op::I32Add);
    m_body->localTee(temporary);
    m_body->i32Load(TagOffset);
    m_body->localSet(calleeTag);
    m_body->localGet(temporary);
    m_body->i32Load(PayloadOffset);
    m_body->localSet(callee);
    loadSite(OBJECT_OFFSETOF(CallSiteCache, argc));
    m_body->localSet(argc);
    m_body->localGet(calleeTag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    notDoneIf();
    // Nesting without a probe (roomForCompiledCode)
    loadAddress(&depth);
    loadAddress(&trustedDepth);
    m_body->op(Op::I32GeU);
    notDoneIf();
    m_body->localGet(cfr);
    loadSite(OBJECT_OFFSETOF(CallSiteCache, argvBytes));
    m_body->op(Op::I32Sub);
    m_body->localTee(frame);
    m_body->localSet(first);

    // The site's callee of this epoch: what its cache holds, else the callee table. The first
    // callee of an epoch fills the cache, so a site of many callees (an obfuscated VM's dispatch)
    // does not write it at every call. A callee that forwards its call (Function.prototype.call,
    // a bound function: their entries under CallTargets::forwardingKey, in the same slot) goes on
    // below, and the site's cache keeps it too.
    auto fillSite = [&](uint32_t forwarding) {
        loadSite(OBJECT_OFFSETOF(CallSiteCache, epoch));
        loadAddress(&table.epoch);
        m_body->op(Op::I32Ne);
        m_body->ifThen();
        storeSite(OBJECT_OFFSETOF(CallSiteCache, callee), [&] { m_body->localGet(callee); });
        storeSite(OBJECT_OFFSETOF(CallSiteCache, epoch), [&] { loadAddress(&table.epoch); });
        storeSite(OBJECT_OFFSETOF(CallSiteCache, function), [&] { m_body->localGet(function); });
        storeSite(OBJECT_OFFSETOF(CallSiteCache, numParameters), [&] { m_body->localGet(numParameters); });
        storeSite(OBJECT_OFFSETOF(CallSiteCache, localsBytes), [&] { m_body->localGet(localsBytes); });
        storeSite(OBJECT_OFFSETOF(CallSiteCache, hostFunction), [&] { m_body->localGet(hostFunction); });
        storeSite(OBJECT_OFFSETOF(CallSiteCache, forwarding), [&] { m_body->i32Const(forwarding); });
        m_body->end();
    };
    m_body->block();
    uint32_t found = m_body->depth();
    auto toFound = [&] { m_body->br(m_body->depth() - found); };
    m_body->block();
    uint32_t forwards = m_body->depth();
    m_body->localGet(callee);
    loadSite(OBJECT_OFFSETOF(CallSiteCache, callee));
    m_body->op(Op::I32Eq);
    loadSite(OBJECT_OFFSETOF(CallSiteCache, epoch));
    loadAddress(&table.epoch);
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32And);
    m_body->ifThen(Hint::Likely);
    loadSite(OBJECT_OFFSETOF(CallSiteCache, forwarding));
    m_body->brIf(m_body->depth() - forwards);
    loadSite(OBJECT_OFFSETOF(CallSiteCache, function));
    m_body->localSet(function);
    loadSite(OBJECT_OFFSETOF(CallSiteCache, numParameters));
    m_body->localSet(numParameters);
    loadSite(OBJECT_OFFSETOF(CallSiteCache, localsBytes));
    m_body->localSet(localsBytes);
    loadSite(OBJECT_OFFSETOF(CallSiteCache, hostFunction));
    m_body->localSet(hostFunction);
    toFound();
    m_body->end();
    loadSite(OBJECT_OFFSETOF(CallSiteCache, isConstruct));
    m_body->localSet(isConstruct);
    functionIf(notDoneIf);
    loadExecutable();
    slotOf();
    m_body->localGet(entry);
    m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, epoch)));
    loadAddress(&table.epoch);
    m_body->op(Op::I32Ne);
    notDoneIf();
    m_body->localGet(entry);
    m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, key)));
    m_body->localGet(key);
    m_body->localGet(isConstruct);
    m_body->op(Op::I32Add);
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    m_body->localGet(entry);
    m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, function)));
    m_body->localSet(function);
    fromEntry();
    fillSite(0);
    toFound();
    m_body->end();
    m_body->localGet(isConstruct);
    notDoneIf();
    m_body->localGet(entry);
    m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, key)));
    m_body->localGet(key);
    m_body->i32Const(CallTargets::forwardingKeyBit);
    m_body->op(Op::I32Add);
    m_body->op(Op::I32Ne);
    notDoneIf();
    m_body->i32Const(0);
    m_body->localSet(function);
    m_body->i32Const(0);
    m_body->localSet(hostFunction);
    fillSite(1);
    m_body->end();

    // Not in the table: Function.prototype.call and bound functions without arguments of their own
    // (their entries under CallTargets::forwardingKey) give way to the call they make, up to 4
    // levels (fn.call.call(...), bound functions of bound functions), like unwrapForwardingCall.
    // Read first, the frame changed only once the call is sure to be made here (applyForwarding),
    // so C++ finds it as it was: `this` and the arguments are the frame's from the shift on, `this`
    // the last bound function's (override) instead, the argument count shrinks by the shift.
    // Never for a construct.
    m_body->i32Const(0);
    m_body->localSet(shift);
    m_body->i32Const(0);
    m_body->localSet(hasOverride);
    m_body->i32Const(0);
    m_body->localSet(steps);
    m_body->block();
    uint32_t unwrapped = m_body->depth();
    auto unwrappedIf = [&] { m_body->brIf(m_body->depth() - unwrapped); };
    m_body->loop();
    m_body->localGet(steps);
    m_body->i32Const(4);
    m_body->op(Op::I32GeU);
    unwrappedIf();
    functionIf(unwrappedIf);
    loadExecutable();
    m_body->localGet(key);
    m_body->i32Const(CallTargets::forwardingKeyBit);
    m_body->op(Op::I32Add);
    m_body->localSet(key);
    findEntry(unwrappedIf);
    m_body->localGet(entry);
    m_body->i32Load(field(OBJECT_OFFSETOF(CallTarget, forwarding)));
    m_body->i32Const(static_cast<int32_t>(Forwarding::BoundFunction));
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    {
        // A bound function: its `this` and its target
        m_body->localGet(callee);
        m_body->i32Load(field(JSBoundFunction::offsetOfBoundArgsLength()));
        unwrappedIf();
        m_body->localGet(callee);
        m_body->i64Load(field(JSBoundFunction::offsetOfBoundThis()));
        m_body->localSet(override);
        m_body->i32Const(1);
        m_body->localSet(hasOverride);
        m_body->localGet(callee);
        m_body->i32Load(field(JSBoundFunction::offsetOfTargetFunction()));
        m_body->localSet(callee);
    }
    m_body->elseThen();
    {
        // Function.prototype.call: its `this`, a JSFunction, is the callee, the arguments move down
        // by one, or `this` is undefined without arguments
        m_body->localGet(hasOverride);
        m_body->ifThen(ValueType::I64);
        m_body->localGet(override);
        m_body->elseThen();
        m_body->localGet(first);
        m_body->localGet(shift);
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Add);
        m_body->i64Load(header(CallFrameSlot::thisArgument, 0));
        m_body->end();
        m_body->localTee(value);
        m_body->i64Const(32);
        m_body->op(Op::I64ShrU);
        m_body->op(Op::I32WrapI64);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Ne);
        unwrappedIf();
        m_body->localGet(value);
        m_body->op(Op::I32WrapI64);
        m_body->i32Load8U(JSCell::typeInfoTypeOffset());
        m_body->i32Const(JSFunctionType);
        m_body->op(Op::I32Ne);
        unwrappedIf();
        m_body->localGet(argc);
        m_body->i32Const(1);
        m_body->op(Op::I32GtU);
        m_body->ifThen();
        m_body->localGet(shift);
        m_body->i32Const(1);
        m_body->op(Op::I32Add);
        m_body->localSet(shift);
        m_body->localGet(argc);
        m_body->i32Const(1);
        m_body->op(Op::I32Sub);
        m_body->localSet(argc);
        m_body->i32Const(0);
        m_body->localSet(hasOverride);
        m_body->elseThen();
        m_body->i64Const(JSValue::encode(jsUndefined()));
        m_body->localSet(override);
        m_body->i32Const(1);
        m_body->localSet(hasOverride);
        m_body->end();
        m_body->localGet(value);
        m_body->op(Op::I32WrapI64);
        m_body->localSet(callee);
    }
    m_body->end();
    m_body->i32Const(cellTag);
    m_body->localSet(calleeTag);
    m_body->localGet(steps);
    m_body->i32Const(1);
    m_body->op(Op::I32Add);
    m_body->localSet(steps);
    m_body->br(0);
    m_body->end();
    m_body->end();
    // The callee it forwards to, from the table
    m_body->localGet(steps);
    m_body->op(Op::I32Eqz);
    notDoneIf();
    lookUp(notDoneIf, false);
    fromEntry();
    m_body->end();

    // A host function through compiledCallHost, its stack checks first: after a forwarding, which
    // changes the frame, they cannot refuse it there (the same checks, the same stacks)
    m_body->localGet(function);
    m_body->op(Op::I32Eqz);
    m_body->ifThen();
    roomIf(frame, [&] { m_body->i32Const(0); }, notDoneIf);
    m_body->i32Const(reinterpret_cast<uintptr_t>(&emscripten_stack_get_current));
    m_body->callIndirect(stackPointerType());
    loadAddress(reinterpret_cast<uint8_t*>(&vm) + VM::offsetOfSoftStackLimit());
    m_body->op(Op::I32LtU);
    notDoneIf();
    applyForwarding();
    m_body->localGet(cfr);
    loadSite(OBJECT_OFFSETOF(CallSiteCache, callSiteBits));
    m_body->i32Store(header(CallFrameSlot::argumentCountIncludingThis, TagOffset));
    m_body->localGet(cfr);
    m_body->localGet(frame);
    m_body->localGet(callee);
    m_body->localGet(argc);
    m_body->localGet(hostFunction);
    callHelper(Helper::CompiledCallHost);
    m_body->returnValue();
    m_body->end();

    // Too few arguments: like the interpreter's arity fixup (and callInFrame), the frame moves down
    // by the missing parameters rounded up to the stack alignment, its `this` and arguments with it,
    // and the missing ones are undefined; the caller finds the result where it moved
    m_body->localGet(argc);
    m_body->localSet(extent);
    m_body->localGet(numParameters);
    m_body->localGet(argc);
    m_body->op(Op::I32GtU);
    m_body->ifThen(Hint::Unlikely);
    {
        const int32_t alignment = stackAlignmentRegisters();
        m_body->localGet(numParameters);
        m_body->localSet(extent);
        m_body->localGet(frame);
        m_body->localGet(numParameters);
        m_body->localGet(argc);
        m_body->op(Op::I32Sub);
        m_body->i32Const(alignment - 1);
        m_body->op(Op::I32Add);
        m_body->i32Const(-alignment);
        m_body->op(Op::I32And);
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Sub);
        m_body->localSet(frame);
        roomIf(frame, [&] { m_body->localGet(localsBytes); }, notDoneIf);
        applyForwarding();
        // Upwards: the frame moves down, so a register is read before the move writes it
        m_body->i32Const(0);
        m_body->localSet(key);
        forEachArgument(key, argc, [&] {
            m_body->localGet(frame);
            m_body->localGet(temporary);
            m_body->op(Op::I32Add);
            m_body->localGet(first);
            m_body->localGet(temporary);
            m_body->op(Op::I32Add);
            m_body->i64Load(header(CallFrameSlot::thisArgument, 0));
            m_body->i64Store(header(CallFrameSlot::thisArgument, 0));
        });
        forEachArgument(argc, numParameters, [&] {
            m_body->localGet(frame);
            m_body->localGet(temporary);
            m_body->op(Op::I32Add);
            m_body->i64Const(JSValue::encode(jsUndefined()));
            m_body->i64Store(header(CallFrameSlot::thisArgument, 0));
        });
    }
    m_body->elseThen();
    roomIf(frame, [&] { m_body->localGet(localsBytes); }, notDoneIf);
    applyForwarding();
    m_body->end();

    // The caller's bytecode offset, the call, its tail calls
    m_body->localGet(cfr);
    loadSite(OBJECT_OFFSETOF(CallSiteCache, callSiteBits));
    m_body->i32Store(header(CallFrameSlot::argumentCountIncludingThis, TagOffset));
    loadAddress(cloopStackPointerAddress(vm));
    m_body->localSet(saved);
    runInFrame();
    m_body->localGet(result);
    m_body->i32Const(tailCallStatus);
    m_body->op(Op::I32Eq);
    m_body->ifThen(Hint::Unlikely);
    tailCalls();
    m_body->elseThen();
    resultToFirst();
    m_body->end();
    storeAddress(cloopStackPointerAddress(vm), saved);
    storeAddress(&vm.topCallFrame, cfr);
    m_body->localGet(result);
    m_body = main;
}

bool Compiler::inModule(Helper kind, OpcodeID opcode)
{
    switch (kind) {
    case Helper::SlowPathCall:
    case Helper::ToBoolean:
    case Helper::StringAdd:
    case Helper::InlinedFrame:
    case Helper::InlinedLeave:
    case Helper::StringEquals:
    case Helper::TypeClass:
        return true;
    case Helper::OutOfLine:
        // Not equality, whose functions (cells, strings, other types) are 550 to 700 bytes
        switch (opcode) {
        case op_eq: case op_neq: case op_stricteq: case op_nstricteq: case op_jeq: case op_jneq: case op_jstricteq: case op_jnstricteq:
            return false;
        default:
            return true;
        }
    default:
        return false;
    }
}

const Vector<std::pair<Compiler::Helper, OpcodeID>>& Compiler::runtimeHelpers()
{
    static NeverDestroyed<Vector<std::pair<Helper, OpcodeID>>> helpers = [] {
        Vector<std::pair<Helper, OpcodeID>> list;
        for (uint8_t value = 0; value <= static_cast<uint8_t>(lastHelper); ++value) {
            auto kind = static_cast<Helper>(value);
            if (kind != Helper::OutOfLine) {
                if (!inModule(kind, op_nop))
                    list.append({ kind, op_nop });
                continue;
            }
            for (auto opcode : outOfLineOpcodes) {
                if (!inModule(kind, opcode))
                    list.append({ kind, opcode });
            }
        }
        return list;
    }();
    return helpers.get();
}

size_t Compiler::runtimeHelperIndex(Helper kind, OpcodeID opcode)
{
    auto index = runtimeHelpers().find(std::pair { kind, kind == Helper::OutOfLine ? opcode : op_nop });
    RELEASE_ASSERT(index != notFound);
    return index;
}

std::string Compiler::helperName(Helper kind, OpcodeID opcode)
{
    // Profiles show the helpers by name (wasm-function[n] otherwise)
    static constexpr const char* names[] = { "compiledCall", "keyedLoad", "keyedStore", "slowPathCall", "getById", "getByVal", "putByVal", "resolveScope", "getFromScope", "putToScope", "outOfLine ", "toBoolean", "newArray", "newArrayBuffer", "megamorphicGetById", "instanceOf", "typeOf", "newObject", "createThis", "newLexicalEnvironment", "putById", "megamorphicPutById", "newDirectArguments", "varargsFrame", "compiledCallMiss", "compiledTailCalls", "newFunction", "newRope", "outOfLine op_add with strings", "inlinedFrame", "inlinedLeave", "stringEquals", "compiledCallHost", "callGetter", "typeClass", "inByVal", "enumeratorNext", "enumeratorGetByVal", "putByValDirect", "newArrayWithSpecies", "keyedDefine", "setFunctionName", "newClonedArguments", "inById", "objectKeys", "objectSymbols", "hasOwn", "hasOwnEnumerable", "objectToString", "isArray", "arrayConcat", "callCustomGetter", "keyIndex" };
    static_assert(std::size(names) == static_cast<size_t>(lastHelper) + 1);
    std::string name = names[static_cast<size_t>(kind)];
    if (kind == Helper::OutOfLine)
        name += opcodeNames[opcode];
    return name;
}

void Compiler::callHelper(Helper kind, OpcodeID opcode)
{
    if (kind != Helper::OutOfLine)
        opcode = op_nop;
    if (!m_mainBody) {
        m_body->call(runtimeHelperIndex(kind, opcode));
        return;
    }
    if (inModule(kind, opcode)) {
        auto position = m_moduleHelpers.find(std::pair { kind, opcode });
        if (position == notFound) {
            m_moduleHelpers.append({ kind, opcode });
            position = m_moduleHelpers.size() - 1;
        }
        // After the compiled function
        m_body->callFunctionAt(position + 1);
        return;
    }
    uint32_t index = runtimeHelperIndex(kind, opcode);
    auto import = m_imports.find(index);
    if (import == notFound) {
        auto& helperType = threadRuntime()->types[index];
        m_module.importFunction(std::to_string(index), m_module.addType(helperType.parameters, helperType.results));
        m_imports.append(index);
        import = m_imports.size() - 1;
    }
    m_body->call(import);
}

void Compiler::emitHelper(Helper kind, OpcodeID opcode)
{
    size_t position = m_module.functionCount();
    m_helperContext = noLocal;
    switch (kind) {
    case Helper::CompiledCall:
    case Helper::CompiledCallMiss:
    case Helper::CompiledTailCalls:
    case Helper::CompiledCallHost:
    case Helper::CallGetter:
        emitCompiledCallFunction(kind);
        break;
    case Helper::KeyedLoad: emitKeyedLoadFunction(); break;
    case Helper::KeyedStore: emitKeyedStoreFunction(false); break;
    case Helper::SlowPathCall: emitSlowPathCallFunction(); break;
    case Helper::GetById: emitGetByIdFunction(); break;
    case Helper::GetByVal: emitGetByValFunction(); break;
    case Helper::PutByVal: emitPutByValFunction(); break;
    case Helper::ResolveScope: emitResolveScopeFunction(); break;
    case Helper::GetFromScope: emitGetFromScopeFunction(); break;
    case Helper::PutToScope: emitPutToScopeFunction(); break;
    case Helper::OutOfLine: emitOutOfLineFunction(opcode); break;
    case Helper::ToBoolean: emitToBooleanFunction(); break;
    case Helper::NewArray: emitNewArrayFunction(); break;
    case Helper::NewArrayBuffer: emitNewArrayBufferFunction(); break;
    case Helper::NewArrayWithSpecies: emitNewArrayWithSpeciesFunction(); break;
    case Helper::MegamorphicGetById: emitMegamorphicGetByIdFunction(); break;
    case Helper::InstanceOf: emitInstanceOfFunction(); break;
    case Helper::TypeOf: emitTypeOfFunction(); break;
    case Helper::NewObject: emitNewObjectFunction(); break;
    case Helper::CreateThis: emitCreateThisFunction(); break;
    case Helper::NewLexicalEnvironment: emitNewLexicalEnvironmentFunction(); break;
    case Helper::PutById: emitPutByIdFunction(); break;
    case Helper::MegamorphicPutById: emitKeyedStoreFunction(true); break;
    case Helper::NewDirectArguments: emitNewDirectArgumentsFunction(); break;
    case Helper::VarargsFrame: emitVarargsFrameFunction(); break;
    case Helper::NewFunction: emitNewFunctionFunction(); break;
    case Helper::NewRope: emitNewRopeFunction(); break;
    case Helper::StringAdd: emitOutOfLineFunction(op_add, true); break;
    case Helper::InlinedFrame: emitInlinedFrameFunction(); break;
    case Helper::InlinedLeave: emitInlinedLeaveFunction(); break;
    case Helper::StringEquals: emitStringEqualsFunction(); break;
    case Helper::TypeClass: emitTypeClassFunction(); break;
    case Helper::InByVal: emitInByValFunction(false); break;
    case Helper::InById: emitInByValFunction(true); break;
    case Helper::ObjectPropertyNames: emitObjectKeysFunction(CachedPropertyNamesKind::EnumerableStrings); break;
    case Helper::ObjectPropertySymbols: emitObjectKeysFunction(CachedPropertyNamesKind::Symbols); break;
    case Helper::HasOwn: emitHasOwnFunction(false); break;
    case Helper::HasOwnEnumerable: emitHasOwnFunction(true); break;
    case Helper::ObjectToString: emitObjectToStringFunction(); break;
    case Helper::IsArray: emitIsArrayFunction(); break;
    case Helper::ArrayConcat: emitArrayConcatFunction(); break;
    case Helper::CallCustomGetter: emitCallCustomGetterFunction(); break;
    case Helper::KeyIndex: emitKeyIndexFunction(); break;
    case Helper::EnumeratorNext: emitEnumeratorNextFunction(); break;
    case Helper::EnumeratorGetByVal: emitEnumeratorGetByValFunction(); break;
    case Helper::PutByValDirect: emitPutByValDirectFunction(); break;
    case Helper::KeyedDefine: emitKeyedStoreFunction(false, true); break;
    case Helper::SetFunctionName: emitSetFunctionNameFunction(); break;
    case Helper::NewClonedArguments: emitNewClonedArgumentsFunction(); break;
    }
    m_helperContext = noLocal;
    // One function per helper
    RELEASE_ASSERT(m_module.functionCount() == position + 1);
    m_module.functionAt(position).setName((m_mainBody ? "" : "rt:") + helperName(kind, opcode));
}

void Compiler::emitModuleHelpers()
{
    // A helper may need others, which come after it
    for (size_t i = 0; i < m_moduleHelpers.size(); ++i)
        emitHelper(m_moduleHelpers[i].first, m_moduleHelpers[i].second);
}

void Compiler::addScratchLocals()
{
    m_a = m_body->addLocal(ValueType::I32);
    m_b = m_body->addLocal(ValueType::I32);
    m_c = m_body->addLocal(ValueType::I32);
    m_d = m_body->addLocal(ValueType::I32);
    m_e = m_body->addLocal(ValueType::I32);
    m_g = m_body->addLocal(ValueType::I32);
    m_t1 = m_body->addLocal(ValueType::I32);
    m_t2 = m_body->addLocal(ValueType::I32);
    m_next = m_body->addLocal(ValueType::I32);
    m_wide = m_body->addLocal(ValueType::I64);
    m_x = m_body->addLocal(ValueType::F64);
    m_y = m_body->addLocal(ValueType::F64);
}

template<typename Emit>
void Compiler::emitFastPathFunction(std::span<const ValueType> parameters, const Emit& emit)
{
    const ValueType status[] = { ValueType::I32 };
    auto* main = m_body;
    auto locals = std::tuple { m_a, m_b, m_c, m_d, m_e, m_g, m_t1, m_t2, m_next, m_wide, m_x, m_y };
    m_body = &m_module.addFunction(m_module.addType(parameters, status), parameters.size());
    addScratchLocals();
    beginFastPaths();
    emit();
    m_body->localGet(m_next);
    m_body = main;
    std::tie(m_a, m_b, m_c, m_d, m_e, m_g, m_t1, m_t2, m_next, m_wide, m_x, m_y) = locals;
}

void Compiler::emitSlowPathCallFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I64 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    // (frame, the instruction's bytecode offset, slow path, context)
    m_helperContext = 3;
    if (logsCompiles()) {
        m_body->localGet(0);
        instructionAddressAt(1);
        m_body->i32Const(reinterpret_cast<uintptr_t>(&countSlowPathEntry));
        m_body->callIndirect(slowPathType());
        m_body->drop();
    }
    m_body->localGet(0);
    instructionAddressAt(1);
    m_body->localGet(2);
    m_body->callIndirect(slowPathType());
    m_body = main;
}

// (frame, callee tag, callee payload, executable, CodeBlock, bytes of the callee's frame and
// registers below the caller's frame, bytes of its arguments and header, argument count, the
// caller's call site bits) -> the callee's frame, or 0 when the callee is not a JSFunction of the
// executable whose CodeBlock for calls is the inlined one, or the JS stack has no room for it.
// Writes the header like compiledCall (caller, return pc, callee, argument count), the caller's
// bytecode offset and the C loop's stack pointer below the callee's registers.
void Compiler::emitInlinedFrameFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t frame = 0, calleeTag = 1, callee = 2, executable = 3, calleeCodeBlock = 4, extent = 5, argumentBytes = 6, argc = 7, callSiteBits = 8;
    uint32_t value = m_body->addLocal(ValueType::I32);
    uint32_t newFrame = m_body->addLocal(ValueType::I32);
    auto notInlinedIf = [&] {
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
    };
    auto header = [](CallFrameSlot slot, int32_t part) { return static_cast<uint32_t>(static_cast<int>(slot) * sizeof(Register) + part); };
    m_body->localGet(calleeTag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    notInlinedIf();
    cellType(callee);
    m_body->i32Const(JSFunctionType);
    m_body->op(Op::I32Ne);
    notInlinedIf();
    m_body->localGet(callee);
    m_body->i32Load(JSFunction::offsetOfExecutableOrRareData());
    m_body->localTee(value);
    m_body->i32Const(JSFunction::rareDataTag);
    m_body->op(Op::I32And);
    m_body->ifThen();
    m_body->localGet(value);
    m_body->i32Load(FunctionRareData::offsetOfExecutable() - JSFunction::rareDataTag);
    m_body->localSet(value);
    m_body->end();
    m_body->localGet(value);
    m_body->localGet(executable);
    m_body->op(Op::I32Ne);
    notInlinedIf();
    m_body->localGet(value);
    m_body->i32Load(FunctionExecutable::offsetOfCodeBlockForCall());
    m_body->localGet(calleeCodeBlock);
    m_body->op(Op::I32Ne);
    notInlinedIf();
    // Room in the JS stack for the callee's registers, like compiledCall
    m_body->localGet(frame);
    m_body->localGet(extent);
    m_body->op(Op::I32Sub);
    m_body->localTee(value);
    m_body->i32Const(reinterpret_cast<uintptr_t>(cloopStackLimitAddress(m_vm)));
    m_body->i32Load(0);
    m_body->op(Op::I32LtU);
    notInlinedIf();
    m_body->localGet(frame);
    m_body->localGet(argumentBytes);
    m_body->op(Op::I32Sub);
    m_body->localTee(newFrame);
    m_body->localGet(frame);
    m_body->i32Store(static_cast<uint32_t>(CallFrame::callerFrameOffset()));
    m_body->localGet(newFrame);
    m_body->i32Const(0);
    m_body->i32Store(static_cast<uint32_t>(CallFrame::returnPCOffset()));
    m_body->localGet(newFrame);
    m_body->i32Const(cellTag);
    m_body->i32Store(header(CallFrameSlot::callee, TagOffset));
    m_body->localGet(newFrame);
    m_body->localGet(callee);
    m_body->i32Store(header(CallFrameSlot::callee, PayloadOffset));
    m_body->localGet(newFrame);
    m_body->localGet(argc);
    m_body->i32Store(header(CallFrameSlot::argumentCountIncludingThis, PayloadOffset));
    m_body->localGet(frame);
    m_body->localGet(callSiteBits);
    m_body->i32Store(header(CallFrameSlot::argumentCountIncludingThis, TagOffset));
    m_body->i32Const(reinterpret_cast<uintptr_t>(cloopStackPointerAddress(m_vm)));
    m_body->localGet(value);
    m_body->i32Store(0);
    m_body->localGet(newFrame);
    m_body = main;
}

// (the caller's C loop stack pointer, the caller's frame): back in the caller's frame, like
// compiledCall after its call, its stack pointer and top frame
void Compiler::emitInlinedLeaveFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, { }), std::size(parameters));
    m_body->i32Const(reinterpret_cast<uintptr_t>(cloopStackPointerAddress(m_vm)));
    m_body->localGet(0);
    m_body->i32Store(0);
    m_body->i32Const(reinterpret_cast<uintptr_t>(&m_vm.topCallFrame));
    m_body->localGet(1);
    m_body->i32Store(0);
    m_body = main;
}

// The atom of a key's text where one exists, else null: no property has a name without one, so the
// caller leaves such a key to C++ (the interpreter's slow path, which finds no property or an
// index). No allocation, no GC: the atom lives on, its holders keep it.
UniquedStringImpl* existingAtomFromCompiledCode(StringImpl* impl)
{
    RefPtr<AtomStringImpl> atom = AtomStringImpl::lookUp(impl);
    UniquedStringImpl* uid = atom.get();
    return uid;
}

// The atom of a rope key's text where one exists, else null; the rope then holds that atom, like
// the interpreter's resolution of a key. Only ropes that resolve in a buffer on the stack: no
// allocation, no GC, no exception (longer ones the caller leaves to C++).
UniquedStringImpl* ropeAtomFromCompiledCode(VM* vm, JSString* rope)
{
    if (rope->length() > JSString::maxLengthForOnStackResolve || !vm->entryScope)
        return nullptr;
    AtomStringImpl* atom = rope->toExistingAtomString(vm->entryScope->globalObject());
    return atom;
}

// The string of an int32 from the VM's numeric strings, made there when they have none
// (JSValue::toString's). Without a collection: compiled code calls it without a frame the GC sees,
// the next safepoint collects.
JSString* int32StringFromCompiledCode(VM* vm, int32_t value)
{
    DeferGCForAWhile deferGC(*vm);
    return vm->numericStrings.addJSString(*vm, value);
}

// (key cell) -> the index that a string of up to nine digits names (Object.keys gives the names of
// elements, the ids of a map), as JSC's parseIndex reads it, or -1: such a key means the element, so
// keyedLoad, keyedStore and inByVal take it as its int32 once their lookup missed
void Compiler::emitKeyIndexFunction()
{
    const ValueType parameters[] = { ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t key = 0;
    uint32_t impl = m_body->addLocal(ValueType::I32);
    uint32_t length = m_body->addLocal(ValueType::I32);
    uint32_t digit = m_body->addLocal(ValueType::I32);
    uint32_t index = m_body->addLocal(ValueType::I32);
    auto noIndexIf = [&](Hint hint = Hint::Likely) {
        m_body->ifThen(hint);
        m_body->i32Const(-1);
        m_body->returnValue();
        m_body->end();
    };
    auto nextDigit = [&] {
        m_body->localGet(impl);
        m_body->i32Load8U(0);
        m_body->i32Const('0');
        m_body->op(Op::I32Sub);
        m_body->localTee(digit);
        m_body->i32Const(9);
        m_body->op(Op::I32GtU);
        noIndexIf();
    };
    cellType(key);
    m_body->i32Const(StringType);
    m_body->op(Op::I32Ne);
    noIndexIf(Hint::Unlikely);
    m_body->localGet(key);
    m_body->i32Load(JSString::offsetOfValue());
    m_body->localTee(impl);
    m_body->i32Const(JSString::isRopeInPointer);
    m_body->op(Op::I32And);
    noIndexIf(Hint::Unlikely);
    m_body->localGet(impl);
    m_body->i32Load(StringImpl::flagsOffset());
    m_body->i32Const(StringImpl::flagIs8Bit());
    m_body->op(Op::I32And);
    m_body->op(Op::I32Eqz);
    m_body->localGet(impl);
    m_body->i32Load(StringImpl::lengthMemoryOffset());
    m_body->localTee(length);
    m_body->i32Const(1);
    m_body->op(Op::I32Sub);
    m_body->i32Const(8);
    m_body->op(Op::I32GtU);
    m_body->op(Op::I32Or);
    noIndexIf(Hint::Unlikely);
    m_body->localGet(impl);
    m_body->i32Load(StringImpl::dataOffset());
    m_body->localSet(impl);
    nextDigit();
    // No leading zero
    m_body->localGet(digit);
    m_body->op(Op::I32Eqz);
    m_body->localGet(length);
    m_body->i32Const(1);
    m_body->op(Op::I32Ne);
    m_body->op(Op::I32And);
    noIndexIf(Hint::Unlikely);
    m_body->localGet(digit);
    m_body->localSet(index);
    m_body->block();
    m_body->loop();
    m_body->localGet(length);
    m_body->i32Const(1);
    m_body->op(Op::I32Sub);
    m_body->localTee(length);
    m_body->op(Op::I32Eqz);
    m_body->brIf(1);
    m_body->localGet(impl);
    m_body->i32Const(1);
    m_body->op(Op::I32Add);
    m_body->localSet(impl);
    nextDigit();
    m_body->localGet(index);
    m_body->i32Const(10);
    m_body->op(Op::I32Mul);
    m_body->localGet(digit);
    m_body->op(Op::I32Add);
    m_body->localSet(index);
    m_body->br(0);
    m_body->end();
    m_body->end();
    m_body->localGet(index);
    m_body = main;
}

// What a lookup in the megamorphic cache does without an entry: 0 to the caller, or on behind the
// block of this depth, the function's code for misses
void Compiler::returnMiss(std::optional<uint32_t> missBlock)
{
    if (missBlock) {
        m_body->br(m_body->depth() - *missBlock);
        return;
    }
    m_body->i32Const(0);
    m_body->returnValue();
}

void Compiler::keyUid(uint32_t keyLocal, uint32_t uidLocal, std::optional<uint32_t> missBlock)
{
    static_assert(Symbol::offsetOfSymbolImpl() == JSString::offsetOfValue());
    m_body->localGet(keyLocal);
    m_body->i32Load(JSString::offsetOfValue());
    m_body->localSet(uidLocal);
    // A symbol: its uid, like JSC's getByValMegamorphic
    cellType(keyLocal);
    m_body->i32Const(SymbolType);
    m_body->op(Op::I32Ne);
    m_body->ifThen();
    {
        cellType(keyLocal);
        m_body->i32Const(StringType);
        m_body->op(Op::I32Ne);
        m_body->ifThen();
        returnMiss(missBlock);
        m_body->end();
        // A rope (a key made by concatenation): the atom of its text, which it then holds
        m_body->localGet(uidLocal);
        m_body->i32Const(JSString::isRopeInPointer);
        m_body->op(Op::I32And);
        m_body->ifThen();
        m_body->i32Const(reinterpret_cast<uintptr_t>(&m_vm));
        m_body->localGet(keyLocal);
        m_body->i32Const(reinterpret_cast<uintptr_t>(&ropeAtomFromCompiledCode));
        m_body->callIndirect(type({ ValueType::I32, ValueType::I32 }, { ValueType::I32 }));
        m_body->localSet(uidLocal);
        m_body->elseThen();
        // A string that is no atom (made at run time): the atom of its text
        m_body->localGet(uidLocal);
        m_body->i32Load(StringImpl::flagsOffset());
        m_body->i32Const(StringImpl::flagIsAtom());
        m_body->op(Op::I32And);
        m_body->op(Op::I32Eqz);
        m_body->ifThen(Hint::Unlikely);
        m_body->localGet(uidLocal);
        m_body->i32Const(reinterpret_cast<uintptr_t>(&existingAtomFromCompiledCode));
        m_body->callIndirect(type({ ValueType::I32 }, { ValueType::I32 }));
        m_body->localSet(uidLocal);
        m_body->end();
        m_body->end();
        m_body->localGet(uidLocal);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        returnMiss(missBlock);
        m_body->end();
    }
    m_body->end();
}

void Compiler::findMegamorphicEntry(uint32_t structureLocal, uint32_t uidLocal, uint32_t hashShift, uint32_t primaryMask, ptrdiff_t primaryOffset, uint32_t secondaryShift, uint32_t secondaryMask, ptrdiff_t secondaryOffset, size_t entrySize, ptrdiff_t structureOffset, ptrdiff_t uidOffset, ptrdiff_t epochOffset, std::optional<uint32_t> missBlock)
{
    auto missed = [&] { returnMiss(missBlock); };
    auto* cache = reinterpret_cast<uint8_t*>(&m_vm.ensureMegamorphicCache());
    uint32_t epoch = m_body->addLocal(ValueType::I32);
    uint32_t entry = m_body->addLocal(ValueType::I32);
    uint32_t key = m_body->addLocal(ValueType::I32);
    auto matches = [&] {
        m_body->localGet(entry);
        m_body->i32Load(structureOffset);
        m_body->localGet(structureLocal);
        m_body->op(Op::I32Eq);
        m_body->localGet(entry);
        m_body->i32Load(uidOffset);
        m_body->localGet(uidLocal);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
    };
    auto epochDiffers = [&] {
        m_body->localGet(entry);
        m_body->i32Load16U(epochOffset);
        m_body->localGet(epoch);
        m_body->op(Op::I32Ne);
    };
    auto entryAt = [&](uint32_t mask, ptrdiff_t offset) {
        m_body->i32Const(mask);
        m_body->op(Op::I32And);
        m_body->i32Const(entrySize);
        m_body->op(Op::I32Mul);
        m_body->i32Const(reinterpret_cast<uintptr_t>(cache + offset));
        m_body->op(Op::I32Add);
        m_body->localSet(entry);
    };
    m_body->i32Const(reinterpret_cast<uintptr_t>(cache + MegamorphicCache::offsetOfEpoch()));
    m_body->i32Load16U(0);
    m_body->localSet(epoch);
    // ((structure >> shift1) ^ (structure >> shift)) + the key's hash
    m_body->localGet(structureLocal);
    m_body->i32Const(MegamorphicCache::structureIDHashShift1);
    m_body->op(Op::I32ShrU);
    m_body->localGet(structureLocal);
    m_body->i32Const(hashShift);
    m_body->op(Op::I32ShrU);
    m_body->op(Op::I32Xor);
    m_body->localGet(uidLocal);
    m_body->i32Load(StringImpl::flagsOffset());
    m_body->i32Const(StringImpl::s_flagCount);
    m_body->op(Op::I32ShrU);
    m_body->op(Op::I32Add);
    entryAt(primaryMask, primaryOffset);
    m_body->block();
    m_body->block();
    matches();
    m_body->op(Op::I32Eqz);
    m_body->brIf(0);
    // An entry of the structure and key from an older epoch: the secondary table has none newer
    epochDiffers();
    m_body->ifThen();
    missed();
    m_body->end();
    m_body->br(1);
    m_body->end();
    // key = structure + uid, key + (key >> shift)
    m_body->localGet(structureLocal);
    m_body->localGet(uidLocal);
    m_body->op(Op::I32Add);
    m_body->localTee(key);
    m_body->localGet(key);
    m_body->i32Const(secondaryShift);
    m_body->op(Op::I32ShrU);
    m_body->op(Op::I32Add);
    entryAt(secondaryMask, secondaryOffset);
    matches();
    m_body->op(Op::I32Eqz);
    epochDiffers();
    m_body->op(Op::I32Or);
    m_body->ifThen();
    missed();
    m_body->end();
    m_body->end();
    m_body->localGet(entry);
}

// The value of a typed array's `length` that keyedLoad found through its getter, or a custom
// getter's result, at this address, which the runtime of the thread bakes into keyedLoad and
// callCustomGetter; their callers read it right after the return
thread_local EncodedJSValue getterValue;

// (frame, holder, its CustomGetterSetter, base cell, the name's uid, the caller's bytecode offset)
// -> the address of the getter's result (getterValue), or 0 after an exception, which it leaves in
// the VM: callCustomGetter in WASM, the frame as the top frame
void Compiler::emitCallCustomGetterFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t frame = 0, holder = 1, custom = 2, base = 3, uid = 4, bits = 5;
    // m_getter, private, comes first (its setter is the only other field)
    static_assert(sizeof(CustomGetterSetter) == sizeof(JSCell) + 2 * sizeof(uint32_t));
    static_assert(sizeof(PropertyName) == sizeof(uint32_t) && sizeof(GetValueFunc) == sizeof(uint32_t));
    m_body->localGet(frame);
    m_body->localGet(bits);
    m_body->i32Store(static_cast<int>(CallFrameSlot::argumentCountIncludingThis) * sizeof(Register) + TagOffset);
    m_body->i32Const(reinterpret_cast<uintptr_t>(&m_vm.topCallFrame));
    m_body->localGet(frame);
    m_body->i32Store(0);
    m_body->i32Const(reinterpret_cast<uintptr_t>(&getterValue));
    m_body->localGet(holder);
    m_body->i32Load(JSCell::structureIDOffset());
    m_body->i32Load(Structure::realmOffset());
    m_body->localGet(base);
    m_body->op(Op::I64ExtendI32U);
    m_body->i64Const(static_cast<int64_t>(cellTag) << 32);
    m_body->op(Op::I64Or);
    m_body->localGet(uid);
    m_body->localGet(custom);
    m_body->i32Load(sizeof(JSCell));
    m_body->callIndirect(type({ ValueType::I32, ValueType::I64, ValueType::I32 }, { ValueType::I64 }));
    m_body->i64Store(0);
    m_body->i32Const(reinterpret_cast<uintptr_t>(reinterpret_cast<uint8_t*>(&m_vm) + VM::exceptionOffset()));
    m_body->i32Load(0);
    m_body->ifThen(Hint::Unlikely);
    m_body->i32Const(0);
    m_body->returnValue();
    m_body->end();
    m_body->i32Const(reinterpret_cast<uintptr_t>(&getterValue));
    m_body = main;
}

// JSC's getter of %TypedArray%.prototype.length returns jsNumber(length()), which is m_length for a
// view of a fixed length (also a detached one, whose m_length is 0); others, a getter that is not
// that host function and receivers that are no typed views (it throws) are left to C++. The getter
// comes from the property the lookup found, so a page that redefines `length` (on a prototype, which
// moves the megamorphic cache's epoch, or on the instance, another structure) gets its own getter
// called. No allocation and no call.
template<typename Found>
void Compiler::typedArrayLengthGetter(uint32_t getterSetterLocal, uint32_t baseLocal, uint32_t scratchLocal, uint32_t lengthLocal, const Found& found)
{
    m_body->block();
    m_body->localGet(getterSetterLocal);
    m_body->i32Load(GetterSetter::offsetOfGetter());
    m_body->localTee(scratchLocal);
    m_body->i32Load8U(JSCell::typeInfoTypeOffset());
    m_body->i32Const(JSFunctionType);
    m_body->op(Op::I32Ne);
    m_body->brIf(0);
    m_body->localGet(scratchLocal);
    m_body->i32Load(JSFunction::offsetOfExecutableOrRareData());
    m_body->localTee(scratchLocal);
    m_body->i32Const(JSFunction::rareDataTag);
    m_body->op(Op::I32And);
    m_body->ifThen();
    m_body->localGet(scratchLocal);
    m_body->i32Load(FunctionRareData::offsetOfExecutable() - JSFunction::rareDataTag);
    m_body->localSet(scratchLocal);
    m_body->end();
    m_body->localGet(scratchLocal);
    m_body->i32Load8U(JSCell::typeInfoTypeOffset());
    m_body->i32Const(NativeExecutableType);
    m_body->op(Op::I32Ne);
    m_body->brIf(0);
    m_body->localGet(scratchLocal);
    m_body->i32Load(NativeExecutable::offsetOfNativeFunctionFor(CodeSpecializationKind::CodeForCall));
    m_body->i32Const(reinterpret_cast<uintptr_t>(&typedArrayViewProtoGetterFuncLength));
    m_body->op(Op::I32Ne);
    m_body->brIf(0);
    cellType(baseLocal);
    m_body->i32Const(FirstTypedArrayType);
    m_body->op(Op::I32Sub);
    m_body->i32Const(NumberOfTypedArrayTypesExcludingDataView);
    m_body->op(Op::I32GeU);
    m_body->brIf(0);
    m_body->localGet(baseLocal);
    m_body->i32Load8U(JSArrayBufferView::offsetOfMode());
    m_body->i32Const(isResizableOrGrowableSharedMode);
    m_body->op(Op::I32And);
    m_body->brIf(0);
    m_body->localGet(baseLocal);
    m_body->i32Load(JSArrayBufferView::offsetOfLength());
    m_body->localSet(lengthLocal);
    found();
    m_body->end();
}

void Compiler::storeLength(uint32_t addressLocal, uint32_t lengthLocal)
{
    static_assert(sizeof(size_t) == sizeof(uint32_t));
    m_body->localGet(lengthLocal);
    m_body->i32Const(0);
    m_body->op(Op::I32GeS);
    m_body->ifThen();
    m_body->localGet(addressLocal);
    m_body->i32Const(int32Tag);
    m_body->i32Store(TagOffset);
    m_body->localGet(addressLocal);
    m_body->localGet(lengthLocal);
    m_body->i32Store(PayloadOffset);
    m_body->elseThen();
    m_body->localGet(addressLocal);
    m_body->localGet(lengthLocal);
    m_body->op(Op::F64ConvertI32U);
    m_body->f64Store(0);
    m_body->end();
}

// (base, key, frame, context, call site bits, KeyedSite or 0) -> the address of the value for a
// string key that is no rope, from the VM's megamorphic cache (an own or prototype property, a
// constant undefined for an absent one, or the result of a getter that callGetter called with the
// base as `this`, in a frame above the caller's, whose bytecode offset the bits give), or 0. Frame
// 0 calls no getter. The base is a cell: only objects have entries. A getter's exception is left in
// the VM, which getByValFromCompiledCode returns. An own data property goes into the site. Without
// an entry a key that names an index (keyIndex) reads the element through getByVal: here, as the
// last thing this function does, since getByVal would keep its operands over the lookup for it.
void Compiler::emitKeyedLoadFunction()
{
    using Entry = MegamorphicCache::LoadEntry;
    static const EncodedJSValue undefinedValue = JSValue::encode(jsUndefined());
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t base = 0, key = 1, frame = 2, context = 3, bits = 4, site = 5;
    uint32_t uid = m_body->addLocal(ValueType::I32);
    uint32_t structure = m_body->addLocal(ValueType::I32);
    uint32_t entry = m_body->addLocal(ValueType::I32);
    uint32_t holder = m_body->addLocal(ValueType::I32);
    uint32_t offset = m_body->addLocal(ValueType::I32);
    uint32_t cell = m_body->addLocal(ValueType::I32);
    uint32_t type = m_body->addLocal(ValueType::I32);
    uint32_t address = m_body->addLocal(ValueType::I32);
    auto returnZeroIf = [&] {
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
    };
    m_body->block();
    uint32_t miss = m_body->depth();
    keyUid(key, uid, miss);
    m_body->localGet(base);
    m_body->i32Load(JSCell::structureIDOffset());
    m_body->localSet(structure);
    findMegamorphicEntry(structure, uid, MegamorphicCache::structureIDHashShift2,
        MegamorphicCache::loadCachePrimaryMask, MegamorphicCache::offsetOfLoadCachePrimaryEntries(),
        MegamorphicCache::structureIDHashShift3, MegamorphicCache::loadCacheSecondaryMask, MegamorphicCache::offsetOfLoadCacheSecondaryEntries(),
        sizeof(Entry), Entry::offsetOfStructureID(), Entry::offsetOfUid(), Entry::offsetOfEpoch(), miss);
    m_body->localTee(entry);
    m_body->i32Load(Entry::offsetOfHolder());
    m_body->localTee(holder);
    m_body->op(Op::I32Eqz);
    m_body->ifThen();
    m_body->i32Const(reinterpret_cast<uintptr_t>(&undefinedValue));
    m_body->returnValue();
    m_body->end();
    // An own property: the base itself; the site keeps only those
    m_body->localGet(holder);
    m_body->i32Const(reinterpret_cast<uintptr_t>(JSCell::seenMultipleCalleeObjects()));
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    m_body->localGet(base);
    m_body->localSet(holder);
    m_body->elseThen();
    m_body->i32Const(0);
    m_body->localSet(site);
    m_body->end();
    m_body->localGet(entry);
    m_body->i32Load16U(Entry::offsetOfOffset());
    m_body->localSet(offset);
    propertyAddress(holder, offset, address);
    // A getter: a typed array's `length` here, others getByValFromCompiledCode calls
    m_body->i32Load(TagOffset);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->ifThen(Hint::Unlikely);
    m_body->localGet(address);
    m_body->i32Load(PayloadOffset);
    m_body->localSet(cell);
    cellType(cell);
    m_body->localTee(type);
    m_body->i32Const(GetterSetterType);
    m_body->op(Op::I32Eq);
    m_body->ifThen(Hint::Unlikely);
    typedArrayLengthGetter(cell, base, entry, offset, [&] {
        m_body->i32Const(reinterpret_cast<uintptr_t>(&getterValue));
        m_body->localSet(address);
        storeLength(address, offset);
        m_body->localGet(address);
        m_body->returnValue();
    });
    // The getter's frame above the caller's registers, the result in its `this` slot
    m_body->localGet(frame);
    m_body->ifThen();
    m_body->localGet(frame);
    m_body->localGet(frame);
    m_body->localGet(context);
    m_body->i32Load(OBJECT_OFFSETOF(Context, getterFrameBytes));
    m_body->op(Op::I32Sub);
    m_body->localTee(address);
    m_body->localGet(cell);
    m_body->localGet(base);
    m_body->localGet(bits);
    callHelper(Helper::CallGetter);
    m_body->op(Op::I32Eqz);
    m_body->ifThen();
    m_body->localGet(address);
    m_body->i32Const(static_cast<int>(CallFrameSlot::thisArgument) * sizeof(Register));
    m_body->op(Op::I32Add);
    m_body->returnValue();
    m_body->end();
    m_body->end();
    m_body->i32Const(0);
    m_body->returnValue();
    m_body->end();
    m_body->localGet(type);
    m_body->i32Const(CustomGetterSetterType);
    m_body->op(Op::I32Eq);
    m_body->ifThen(Hint::Unlikely);
    m_body->localGet(frame);
    m_body->ifThen();
    for (uint32_t argument : { frame, holder, cell, base, uid, bits })
        m_body->localGet(argument);
    callHelper(Helper::CallCustomGetter);
    m_body->returnValue();
    m_body->end();
    m_body->i32Const(0);
    m_body->returnValue();
    m_body->end();
    m_body->end();
    // A data property (a cell that is no accessor, or no cell)
    fillKeyedSite(site, structure, uid, offset);
    m_body->localGet(address);
    m_body->returnValue();
    m_body->end();
    // No entry: a string that names an index means the element (never with frame 0, where the base
    // is the prototype of a primitive string)
    m_body->localGet(frame);
    m_body->op(Op::I32Eqz);
    returnZeroIf();
    m_body->localGet(key);
    callHelper(Helper::KeyIndex);
    m_body->localTee(offset);
    m_body->i32Const(0);
    m_body->op(Op::I32LtS);
    returnZeroIf();
    m_body->i32Const(cellTag);
    m_body->localGet(base);
    m_body->i32Const(int32Tag);
    m_body->localGet(offset);
    m_body->i32Const(reinterpret_cast<uintptr_t>(&getterValue));
    for (uint32_t argument : { context, frame, bits })
        m_body->localGet(argument);
    m_body->i32Const(0);
    callHelper(Helper::GetByVal);
    m_body->ifThen(ValueType::I32);
    m_body->i32Const(reinterpret_cast<uintptr_t>(&getterValue));
    m_body->elseThen();
    m_body->i32Const(0);
    m_body->end();
    m_body = main;
}

// (frame, base, key, tag, payload, KeyedSite or 0) -> 1 when it stored the value for a string key
// that is no rope as an entry of the VM's megamorphic cache says (a replacement, a transition, one
// with a new butterfly through putReallocatingFromCompiledCode), 2 after a transition without a new
// butterfly (the base needs the write barrier), 0 when not. With `byUid` the key is the uid of a
// name (a put_by_id's, megamorphicPutById). A replacement goes into the site. With `define` (keyedDefine,
// put_by_val_direct) only a transition stores: its entry adds a property that no object of the
// chain had, as the definition of a new own data property does. Without an entry a key that names
// an index writes the element through putByVal, like keyedLoad.
void Compiler::emitKeyedStoreFunction(bool byUid, bool define)
{
    using Entry = MegamorphicCache::StoreEntry;
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType status[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, status), std::size(parameters));
    constexpr uint32_t frame = 0, base = 1, key = 2, tag = 3, payload = 4, site = 5;
    uint32_t uid = byUid ? key : m_body->addLocal(ValueType::I32);
    uint32_t structure = m_body->addLocal(ValueType::I32);
    uint32_t entry = m_body->addLocal(ValueType::I32);
    uint32_t newStructure = m_body->addLocal(ValueType::I32);
    uint32_t offset = m_body->addLocal(ValueType::I32);
    uint32_t address = m_body->addLocal(ValueType::I32);
    // A string that names an index: the element, behind the block of the lookup
    bool byIndex = !byUid && !define;
    m_body->block();
    std::optional<uint32_t> miss;
    if (byIndex)
        miss = m_body->depth();
    if (!byUid)
        keyUid(key, uid, miss);
    m_body->localGet(base);
    m_body->i32Load(JSCell::structureIDOffset());
    m_body->localSet(structure);
    findMegamorphicEntry(structure, uid, MegamorphicCache::structureIDHashShift4,
        MegamorphicCache::storeCachePrimaryMask, MegamorphicCache::offsetOfStoreCachePrimaryEntries(),
        MegamorphicCache::structureIDHashShift5, MegamorphicCache::storeCacheSecondaryMask, MegamorphicCache::offsetOfStoreCacheSecondaryEntries(),
        sizeof(Entry), Entry::offsetOfOldStructureID(), Entry::offsetOfUid(), Entry::offsetOfEpoch(), miss);
    m_body->localTee(entry);
    m_body->i32Load8U(Entry::offsetOfReallocating());
    m_body->ifThen(Hint::Unlikely);
    m_body->localGet(frame);
    m_body->localGet(base);
    m_body->localGet(entry);
    m_body->localGet(tag);
    m_body->localGet(payload);
    m_body->i32Const(reinterpret_cast<uintptr_t>(&putReallocatingFromCompiledCode));
    m_body->callIndirect(type({ ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 }, { ValueType::I32 }));
    m_body->returnValue();
    m_body->end();
    m_body->localGet(entry);
    m_body->i32Load16U(Entry::offsetOfOffset());
    m_body->localSet(offset);
    m_body->localGet(entry);
    m_body->i32Load(Entry::offsetOfNewStructureID());
    m_body->localTee(newStructure);
    m_body->localGet(structure);
    m_body->op(Op::I32Ne);
    m_body->ifThen();
    m_body->localGet(base);
    m_body->localGet(newStructure);
    m_body->i32Store(JSCell::structureIDOffset());
    m_body->elseThen();
    if (define) {
        // A replacement keeps the property's attributes, which a definition would change (or
        // reject for a property that cannot be configured): C++
        m_body->i32Const(0);
        m_body->returnValue();
    } else
        fillKeyedSite(site, structure, uid, offset);
    m_body->end();
    propertyAddress(base, offset, address);
    m_body->localTee(address);
    m_body->localGet(tag);
    m_body->i32Store(TagOffset);
    m_body->localGet(address);
    m_body->localGet(payload);
    m_body->i32Store(PayloadOffset);
    m_body->i32Const(1);
    m_body->localGet(newStructure);
    m_body->localGet(structure);
    m_body->op(Op::I32Ne);
    m_body->op(Op::I32Add);
    m_body->returnValue();
    m_body->end();
    if (byIndex) {
        m_body->localGet(key);
        callHelper(Helper::KeyIndex);
        m_body->localTee(offset);
        m_body->i32Const(0);
        m_body->op(Op::I32GeS);
        m_body->ifThen();
        m_body->localGet(frame);
        m_body->i32Const(cellTag);
        m_body->localGet(base);
        m_body->i32Const(int32Tag);
        for (uint32_t argument : { offset, tag, payload })
            m_body->localGet(argument);
        m_body->i32Const(0);
        callHelper(Helper::PutByVal);
        m_body->returnValue();
        m_body->end();
    }
    m_body->i32Const(0);
    m_body = main;
}

// The host function a call computes at its site: one read by name in the same block, else the
// one its interpreter call link saw
std::optional<HostCall> Compiler::calleeIntrinsic(const JSInstructionStream::Ref& instruction, VirtualRegister callee, unsigned argc)
{
    for (auto& [offset, name] : m_frame->calleeNames) {
        if (offset != callee.offset())
            continue;
        auto intrinsic = hostIntrinsicNamed(name, argc);
        if (!intrinsic)
            break;
        if (uintptr_t function = hostIntrinsicFunction(codeBlock()->globalObject(), *intrinsic))
            return HostCall { *intrinsic, function };
        break;
    }
    return linkedHostCall(codeBlock()->globalObject(), *callLinkInfoOf(codeBlock(), instruction), callee, argc);
}

// Math.imul, floor, abs, min and max, String.prototype.charCodeAt, String.fromCharCode,
// Array.prototype.push and the DataView getters in WASM, with the results of the host functions;
// anything else (another callee, `this` of another kind, an index beyond the end, arguments that are
// no numbers or booleans, an array without room) makes the call
void Compiler::emitHostIntrinsic(HostCall hostCall, VirtualRegister callee, unsigned argv, unsigned argc, VirtualRegister dst)
{
    HostIntrinsic intrinsic = hostCall.intrinsic;
    auto argument = [&](unsigned index) {
        return Operand(virtualRegisterForArgumentIncludingThis(index, -static_cast<int>(argv)));
    };
    if (isObjectIntrinsic(intrinsic)) {
        emitObjectIntrinsic(hostCall, callee, argument(0), argument(1), argument(2), dst);
        return;
    }
    auto failUnlessTag = [&](const Operand& operand, int32_t tag) {
        loadTag(operand);
        m_body->i32Const(tag);
        m_body->op(Op::I32Ne);
        m_body->brIf(0);
    };
    beginFastPaths();
    m_body->block();
    // The callee: a JSFunction whose executable (also through its rare data) is a NativeExecutable
    // of the host function
    failUnlessTag(callee, cellTag);
    loadPayload(callee);
    m_body->localTee(m_d);
    m_body->i32Load8U(JSCell::typeInfoTypeOffset());
    m_body->i32Const(JSFunctionType);
    m_body->op(Op::I32Ne);
    m_body->brIf(0);
    m_body->localGet(m_d);
    m_body->i32Load(JSFunction::offsetOfExecutableOrRareData());
    m_body->localTee(m_e);
    m_body->i32Const(JSFunction::rareDataTag);
    m_body->op(Op::I32And);
    m_body->ifThen();
    m_body->localGet(m_e);
    m_body->i32Load(FunctionRareData::offsetOfExecutable() - JSFunction::rareDataTag);
    m_body->localSet(m_e);
    m_body->end();
    m_body->localGet(m_e);
    m_body->i32Load8U(JSCell::typeInfoTypeOffset());
    m_body->i32Const(NativeExecutableType);
    m_body->op(Op::I32Ne);
    m_body->brIf(0);
    m_body->localGet(m_e);
    m_body->i32Load(NativeExecutable::offsetOfNativeFunctionFor(CodeSpecializationKind::CodeForCall));
    m_body->i32Const(hostCall.function);
    m_body->op(Op::I32Ne);
    m_body->brIf(0);
    uint32_t notComputed = m_body->depth();
    auto failIf = [&] { m_body->brIf(m_body->depth() - notComputed); };
    // The number in m_x as jsNumber makes it: an int32 when it is one (not -0), else the double
    // (a NaN of other bits could look like a tag)
    auto storeNumber = [&] {
        m_body->localGet(m_x);
        m_body->prefixedOp(Op::I32TruncSatF64S);
        m_body->localTee(m_c);
        m_body->op(Op::F64ConvertI32S);
        m_body->localGet(m_x);
        m_body->op(Op::F64Eq);
        m_body->localGet(m_c);
        m_body->i32Const(0);
        m_body->op(Op::I32Ne);
        m_body->localGet(m_x);
        m_body->op(Op::I64ReinterpretF64);
        m_body->i64Const(0);
        m_body->op(Op::I64GeS);
        m_body->op(Op::I32Or);
        m_body->op(Op::I32And);
        m_body->ifThen();
        if (dst.isValid())
            storeInt32(dst, m_c);
        m_body->elseThen();
        m_body->localGet(m_x);
        m_body->f64Const(PNaN);
        m_body->localGet(m_x);
        m_body->localGet(m_x);
        m_body->op(Op::F64Eq);
        m_body->select();
        m_body->localSet(m_x);
        if (dst.isValid())
            storeDouble(dst, m_x);
        m_body->end();
    };
    switch (intrinsic) {
    case HostIntrinsic::IMul: {
        // Numbers through ToInt32, hashes multiply uint32 values above 2^31
        auto first = argument(1), second = argument(2);
        loadTag(first);
        m_body->localSet(m_t1);
        loadTag(second);
        m_body->localSet(m_t2);
        toInt32(first, m_t1, m_a, m_x);
        toInt32(second, m_t2, m_b, m_y);
        m_body->op(Op::I32And);
        m_body->op(Op::I32Eqz);
        m_body->brIf(0);
        m_body->localGet(m_a);
        m_body->localGet(m_b);
        m_body->op(Op::I32Mul);
        m_body->localSet(m_c);
        if (dst.isValid())
            storeInt32(dst, m_c);
        fastPathDone();
        break;
    }
    case HostIntrinsic::CharCodeAt:
        // A string's character at an int32 index within its length: of a string or a substring (a
        // part of another string), other ropes the call resolves
        failUnlessTag(argument(0), cellTag);
        failUnlessTag(argument(1), int32Tag);
        loadPayload(argument(0));
        m_body->localSet(m_d);
        cellType(m_d);
        m_body->i32Const(StringType);
        m_body->op(Op::I32Ne);
        m_body->brIf(0);
        stringCharacters(m_d, m_a, m_c, m_t1);
        loadPayload(argument(1));
        m_body->localTee(m_b);
        m_body->localGet(m_c);
        m_body->op(Op::I32GeU);
        m_body->brIf(0);
        m_body->localGet(m_t1);
        m_body->ifThen(ValueType::I32);
        m_body->localGet(m_a);
        m_body->localGet(m_b);
        m_body->op(Op::I32Add);
        m_body->i32Load8U(0);
        m_body->elseThen();
        m_body->localGet(m_a);
        m_body->localGet(m_b);
        m_body->i32Const(1);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Add);
        m_body->i32Load16U(0);
        m_body->end();
        m_body->localSet(m_c);
        if (dst.isValid())
            storeInt32(dst, m_c);
        fastPathDone();
        break;
    case HostIntrinsic::FromCharCode:
        // The VM's string of a character code up to 0xFF (all made when the VM starts), which
        // jsSingleCharacterString returns for an int32 there
        failUnlessTag(argument(1), int32Tag);
        loadPayload(argument(1));
        m_body->localTee(m_c);
        m_body->i32Const(maxSingleCharacterString);
        m_body->op(Op::I32GtU);
        failIf();
        m_body->localGet(m_c);
        m_body->i32Const(2);
        m_body->op(Op::I32Shl);
        m_body->i32Load(reinterpret_cast<uintptr_t>(m_vm.smallStrings.singleCharacterStrings()));
        m_body->localSet(m_c);
        if (dst.isValid())
            storeCell(dst, m_c);
        fastPathDone();
        break;
    case HostIntrinsic::Floor:
    case HostIntrinsic::Abs: {
        // An int32 (abs of INT32_MIN is a double: the call) or a double through f64.floor or
        // f64.abs, which round like C's floor and abs
        auto operand = argument(1);
        loadTag(operand);
        m_body->localTee(m_t1);
        m_body->i32Const(int32Tag);
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        loadPayload(operand);
        m_body->localSet(m_c);
        if (intrinsic == HostIntrinsic::Abs) {
            m_body->localGet(m_c);
            m_body->i32Const(std::numeric_limits<int32_t>::min());
            m_body->op(Op::I32Eq);
            failIf();
            m_body->i32Const(0);
            m_body->localGet(m_c);
            m_body->op(Op::I32Sub);
            m_body->localGet(m_c);
            m_body->localGet(m_c);
            m_body->i32Const(0);
            m_body->op(Op::I32LtS);
            m_body->select();
            m_body->localSet(m_c);
        }
        if (dst.isValid())
            storeInt32(dst, m_c);
        m_body->elseThen();
        m_body->localGet(m_t1);
        m_body->i32Const(lowestTag);
        m_body->op(Op::I32GeU);
        failIf();
        loadNumber(operand, m_t1);
        m_body->op(intrinsic == HostIntrinsic::Floor ? Op::F64Floor : Op::F64Abs);
        m_body->localSet(m_x);
        storeNumber();
        m_body->end();
        fastPathDone();
        break;
    }
    case HostIntrinsic::Min:
    case HostIntrinsic::Max:
        // Two int32 (doubles need the order of -0 and NaN: the call)
        failUnlessTag(argument(1), int32Tag);
        failUnlessTag(argument(2), int32Tag);
        loadPayload(argument(1));
        loadPayload(argument(2));
        loadPayload(argument(1));
        loadPayload(argument(2));
        m_body->op(intrinsic == HostIntrinsic::Min ? Op::I32LtS : Op::I32GtS);
        m_body->select();
        m_body->localSet(m_c);
        if (dst.isValid())
            storeInt32(dst, m_c);
        fastPathDone();
        break;
    case HostIntrinsic::Push: {
        // One value onto an array of int32 (an int32) or of values within its vector, like
        // JSArray::pushInline: its indexing mode is exactly one of these two (not copy on write;
        // freezing, sealing, preventExtensions, a read only length and indexed accessors on a
        // prototype make it another), so nothing on its prototype chain is asked; the length after
        auto array = argument(0), value = argument(1);
        failUnlessTag(array, cellTag);
        loadPayload(array);
        m_body->localTee(m_d);
        m_body->i32Load8U(JSCell::typeInfoTypeOffset());
        m_body->i32Const(ArrayType);
        m_body->op(Op::I32Ne);
        failIf();
        m_body->localGet(m_d);
        m_body->i32Load8U(JSCell::indexingTypeAndMiscOffset());
        m_body->i32Const(AllArrayTypes);
        m_body->op(Op::I32And);
        m_body->localTee(m_t2);
        m_body->i32Const(ArrayWithContiguous);
        m_body->op(Op::I32Ne);
        m_body->ifThen();
        m_body->localGet(m_t2);
        m_body->i32Const(ArrayWithInt32);
        m_body->op(Op::I32Ne);
        failIf();
        loadTag(value);
        m_body->i32Const(int32Tag);
        m_body->op(Op::I32Ne);
        failIf();
        m_body->end();
        // The butterfly's lengths are below its address
        m_body->localGet(m_d);
        m_body->i32Load(JSObject::butterflyOffset());
        m_body->localTee(m_a);
        m_body->i32Const(Butterfly::offsetOfPublicLength());
        m_body->op(Op::I32Add);
        m_body->localTee(m_e);
        m_body->i32Load(0);
        m_body->localTee(m_c);
        m_body->localGet(m_a);
        m_body->i32Const(Butterfly::offsetOfVectorLength());
        m_body->op(Op::I32Add);
        m_body->i32Load(0);
        m_body->op(Op::I32GeU);
        failIf();
        m_body->localGet(m_a);
        m_body->localGet(m_c);
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Add);
        m_body->localTee(m_b);
        loadTag(value);
        m_body->i32Store(TagOffset);
        m_body->localGet(m_b);
        loadPayload(value);
        m_body->i32Store(PayloadOffset);
        m_body->localGet(m_e);
        m_body->localGet(m_c);
        m_body->i32Const(1);
        m_body->op(Op::I32Add);
        m_body->localTee(m_c);
        m_body->i32Store(0);
        // A cell stored into an array of values
        loadTag(value);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        writeBarrier(m_d);
        m_body->end();
        if (dst.isValid())
            storeInt32(dst, m_c);
        fastPathDone();
        break;
    }
    default:
        emitDataViewRead(intrinsic, argument(0), argument(1), argc > 2 ? std::optional { argument(2) } : std::nullopt, dst);
        break;
    }
    m_body->end();
}

// Object.keys, getOwnPropertySymbols and hasOwn, hasOwnProperty, propertyIsEnumerable and toString
// of Object.prototype, Array.isArray and Array.prototype.concat: a function of the runtime module
// checks the callee and computes the result from what the structures cache, or returns 0, then the
// site makes the call. All of them read their operands from the call's frame, so `f.call(x, k)`,
// which the bytecode generator turns into a call of f with `this` x, is one of them.
void Compiler::emitObjectIntrinsic(HostCall hostCall, const Operand& callee, const Operand& thisValue, const Operand& first, const Operand& second, VirtualRegister dst)
{
    beginFastPaths();
    auto call = [&](Helper helper, std::initializer_list<const Operand*> operands, bool context) {
        m_body->i32Const(hostCall.function);
        loadTag(callee);
        loadPayload(callee);
        for (auto* operand : operands) {
            loadTag(*operand);
            loadPayload(*operand);
        }
        if (context)
            pushContext();
        callHelper(helper);
    };
    bool isCell = false;
    switch (hostCall.intrinsic) {
    case HostIntrinsic::ObjectKeys:
        call(Helper::ObjectPropertyNames, { &first }, true);
        isCell = true;
        break;
    case HostIntrinsic::ObjectGetOwnPropertySymbols:
        call(Helper::ObjectPropertySymbols, { &first }, true);
        isCell = true;
        break;
    case HostIntrinsic::ObjectHasOwn:
        call(Helper::HasOwn, { &first, &second }, false);
        break;
    case HostIntrinsic::HasOwnProperty:
        call(Helper::HasOwn, { &thisValue, &first }, false);
        break;
    case HostIntrinsic::PropertyIsEnumerable:
        call(Helper::HasOwnEnumerable, { &thisValue, &first }, false);
        break;
    case HostIntrinsic::ObjectToString:
        call(Helper::ObjectToString, { &thisValue }, false);
        isCell = true;
        break;
    case HostIntrinsic::ArrayIsArray:
        call(Helper::IsArray, { &first }, false);
        break;
    case HostIntrinsic::ArrayConcat:
        call(Helper::ArrayConcat, { &thisValue, &first }, true);
        isCell = true;
        break;
    default:
        RELEASE_ASSERT_NOT_REACHED();
    }
    m_body->localTee(m_c);
    m_body->ifThen(Hint::Likely);
    if (dst.isValid()) {
        if (isCell)
            storeCell(dst, m_c);
        else {
            storeTagWithPayload(dst, booleanTag, [&] {
                m_body->localGet(m_c);
                m_body->i32Const(InTrue);
                m_body->op(Op::I32Eq);
            });
        }
    }
    fastPathDone();
    m_body->end();
}

void Compiler::returnUnlessHostFunction(uint32_t function, uint32_t calleeTag, uint32_t callee, uint32_t scratch)
{
    auto returnIf = [&] {
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
    };
    m_body->localGet(calleeTag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    returnIf();
    cellType(callee);
    m_body->i32Const(JSFunctionType);
    m_body->op(Op::I32Ne);
    returnIf();
    m_body->localGet(callee);
    m_body->i32Load(JSFunction::offsetOfExecutableOrRareData());
    m_body->localTee(scratch);
    m_body->i32Const(JSFunction::rareDataTag);
    m_body->op(Op::I32And);
    m_body->ifThen(Hint::Unlikely);
    m_body->localGet(scratch);
    m_body->i32Load(FunctionRareData::offsetOfExecutable() - JSFunction::rareDataTag);
    m_body->localSet(scratch);
    m_body->end();
    cellType(scratch);
    m_body->i32Const(NativeExecutableType);
    m_body->op(Op::I32Ne);
    returnIf();
    m_body->localGet(scratch);
    m_body->i32Load(NativeExecutable::offsetOfNativeFunctionFor(CodeSpecializationKind::CodeForCall));
    m_body->localGet(function);
    m_body->op(Op::I32Ne);
    returnIf();
}

void Compiler::structureRareData(uint32_t object, uint32_t rareData)
{
    static_assert(sizeof(StructureID) == sizeof(Structure*));
    auto returnIf = [&] {
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
    };
    m_body->localGet(object);
    m_body->i32Load(JSCell::structureIDOffset());
    m_body->i32Load(Structure::previousOrRareDataOffset());
    m_body->localTee(rareData);
    m_body->op(Op::I32Eqz);
    returnIf();
    // The previous structure, no rare data
    cellType(rareData);
    m_body->i32Const(StructureType);
    m_body->op(Op::I32Eq);
    returnIf();
}

void Compiler::returnUnlessOwnRealm(uint32_t callee)
{
    m_body->localGet(callee);
    m_body->i32Load(JSCell::structureIDOffset());
    m_body->i32Load(Structure::realmOffset());
    contextField(OBJECT_OFFSETOF(Context, globalObject));
    m_body->op(Op::I32Ne);
    contextField(OBJECT_OFFSETOF(Context, havingABadTime));
    m_body->i32Load8U(WatchpointSet::offsetOfState());
    m_body->i32Const(IsInvalidated);
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32Or);
    m_body->ifThen(Hint::Unlikely);
    m_body->i32Const(0);
    m_body->returnValue();
    m_body->end();
}

// Leaves the array on the stack; returns 0 when its allocator needs C++
void Compiler::newCopyOnWriteArray(uint32_t butterfly)
{
    auto* cellAllocator = arrayCellAllocator(m_vm);
    uint32_t allocator = m_body->addLocal(ValueType::I32);
    uint32_t structure = m_body->addLocal(ValueType::I32);
    uint32_t array = m_body->addLocal(ValueType::I32);
    if (!cellAllocator) {
        m_body->i32Const(0);
        return;
    }
    contextField(OBJECT_OFFSETOF(Context, originalArrayStructures) + arrayIndexFromIndexingType(CopyOnWriteArrayWithContiguous) * sizeof(StructureID));
    m_body->localSet(structure);
    m_body->i32Const(reinterpret_cast<uintptr_t>(cellAllocator));
    m_body->localSet(allocator);
    checkFreeCell(cellAllocator, allocator);
    allocateCell(cellAllocator, allocator, array);
    initializeArray(array, structure, butterfly);
    m_body->localGet(array);
}

// (host function, callee tag and payload, argument tag and payload, context) -> the array of
// Object.keys or Object.getOwnPropertySymbols, or 0: an array over the names that the object's
// structure caches (Structure::cachedPropertyNames, from its third call on), as ownPropertyKeys
// makes it. A structure has them only when they depend on it alone (no dictionary, no indexed
// properties, no object with its own names such as a proxy). No cached names, a primitive and a
// callee of another realm, whose arrays have its structures, to C++.
void Compiler::emitObjectKeysFunction(CachedPropertyNamesKind kind)
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t function = 0, calleeTag = 1, callee = 2, tag = 3, object = 4;
    m_helperContext = 5;
    uint32_t scratch = m_body->addLocal(ValueType::I32);
    auto returnIf = [&] {
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
    };
    returnUnlessHostFunction(function, calleeTag, callee, scratch);
    returnUnlessOwnRealm(callee);
    m_body->localGet(tag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    returnIf();
    cellType(object);
    m_body->i32Const(ObjectType);
    m_body->op(Op::I32LtU);
    returnIf();
    structureRareData(object, scratch);
    // Null, or the sentinel of one call so far
    static_assert(sizeof(WriteBarrier<JSCellButterfly>) == sizeof(uint32_t));
    m_body->localGet(scratch);
    m_body->i32Load(StructureRareData::offsetOfCachedPropertyNames(kind));
    m_body->localTee(scratch);
    m_body->i32Const(reinterpret_cast<uintptr_t>(StructureRareData::cachedPropertyNamesSentinel()));
    m_body->op(Op::I32LeU);
    returnIf();
    m_body->localGet(scratch);
    m_body->i32Const(JSCellButterfly::offsetOfData());
    m_body->op(Op::I32Add);
    m_body->localSet(scratch);
    newCopyOnWriteArray(scratch);
    m_body = main;
}

// (host function, callee tag and payload, object tag and payload, key tag and payload) ->
// InResult of hasOwnProperty, Object.hasOwn or (enumerable) propertyIsEnumerable. The entry of the
// megamorphic cache of reads for the object's structure and the key says whether the property is
// the object's own, a prototype's or absent; an own one is enumerable when its structure has no
// property that is not. Without an entry hasOwnFromCompiledCode answers and fills it. Keys other
// than strings and symbols, primitives, scopes (toThis makes another `this` of them) and objects
// with their own lookup are unknown.
void Compiler::emitHasOwnFunction(bool enumerable)
{
    using Entry = MegamorphicCache::LoadEntry;
    static_assert(!InUnknown);
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t function = 0, calleeTag = 1, callee = 2, tag = 3, object = 4, keyTag = 5, key = 6;
    uint32_t scratch = m_body->addLocal(ValueType::I32);
    uint32_t uid = m_body->addLocal(ValueType::I32);
    uint32_t structure = m_body->addLocal(ValueType::I32);
    returnUnlessHostFunction(function, calleeTag, callee, scratch);
    m_body->localGet(tag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    m_body->localGet(keyTag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    m_body->op(Op::I32Or);
    m_body->ifThen(Hint::Unlikely);
    m_body->i32Const(InUnknown);
    m_body->returnValue();
    m_body->end();
    cellType(object);
    m_body->localTee(scratch);
    m_body->i32Const(ObjectType);
    m_body->op(Op::I32LtU);
    m_body->localGet(scratch);
    m_body->i32Const(FirstScopeType);
    m_body->op(Op::I32Sub);
    m_body->i32Const(LastScopeType - FirstScopeType);
    m_body->op(Op::I32LeU);
    m_body->op(Op::I32Or);
    m_body->ifThen(Hint::Unlikely);
    m_body->i32Const(InUnknown);
    m_body->returnValue();
    m_body->end();
    keyUid(key, uid);
    m_body->localGet(object);
    m_body->i32Load(JSCell::structureIDOffset());
    m_body->localSet(structure);
    m_body->block();
    uint32_t miss = m_body->depth();
    findMegamorphicEntry(structure, uid, MegamorphicCache::structureIDHashShift2,
        MegamorphicCache::loadCachePrimaryMask, MegamorphicCache::offsetOfLoadCachePrimaryEntries(),
        MegamorphicCache::structureIDHashShift3, MegamorphicCache::loadCacheSecondaryMask, MegamorphicCache::offsetOfLoadCacheSecondaryEntries(),
        sizeof(Entry), Entry::offsetOfStructureID(), Entry::offsetOfUid(), Entry::offsetOfEpoch(), miss);
    m_body->i32Load(Entry::offsetOfHolder());
    m_body->i32Const(reinterpret_cast<uintptr_t>(JSCell::seenMultipleCalleeObjects()));
    m_body->op(Op::I32Ne);
    m_body->ifThen();
    m_body->i32Const(InFalse);
    m_body->returnValue();
    m_body->end();
    if (enumerable) {
        m_body->localGet(structure);
        m_body->i32Load(Structure::bitFieldOffset());
        m_body->i32Const(Structure::s_hasNonEnumerablePropertiesBits);
        m_body->op(Op::I32And);
        m_body->brIf(m_body->depth() - miss);
    }
    m_body->i32Const(InTrue);
    m_body->returnValue();
    m_body->end();
    m_body->i32Const(reinterpret_cast<uintptr_t>(&m_vm));
    m_body->localGet(object);
    m_body->localGet(uid);
    m_body->i32Const(enumerable);
    m_body->i32Const(reinterpret_cast<uintptr_t>(&hasOwnFromCompiledCode));
    m_body->callIndirect(type({ ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 }, { ValueType::I32 }));
    m_body = main;
}

// (host function, callee tag and payload, `this` tag and payload) -> the string of
// Object.prototype.toString, or 0: the VM's of undefined and null, else the one that the
// structure caches after its first call while nothing changes its Symbol.toStringTag. A scope as
// `this` (toThis makes undefined or the window of it) is never the object the string was cached
// for: their structures have none.
void Compiler::emitObjectToStringFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t function = 0, calleeTag = 1, callee = 2, tag = 3, object = 4;
    uint32_t scratch = m_body->addLocal(ValueType::I32);
    uint32_t value = m_body->addLocal(ValueType::I32);
    auto returnIf = [&] {
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
    };
    returnUnlessHostFunction(function, calleeTag, callee, scratch);
    for (auto [constantTag, string] : { std::pair { JSValue::UndefinedTag, m_vm.smallStrings.objectUndefinedString() }, std::pair { JSValue::NullTag, m_vm.smallStrings.objectNullString() } }) {
        m_body->localGet(tag);
        m_body->i32Const(static_cast<int32_t>(constantTag));
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        m_body->i32Const(reinterpret_cast<uintptr_t>(string));
        m_body->returnValue();
        m_body->end();
    }
    m_body->localGet(tag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    returnIf();
    cellType(object);
    m_body->i32Const(ObjectType);
    m_body->op(Op::I32LtU);
    returnIf();
    structureRareData(object, scratch);
    static_assert(sizeof(std::unique_ptr<SpecialPropertyCache>) == sizeof(uint32_t));
    m_body->localGet(scratch);
    m_body->i32Load(StructureRareData::offsetOfSpecialPropertyCache());
    m_body->localTee(scratch);
    m_body->op(Op::I32Eqz);
    returnIf();
    constexpr ptrdiff_t cached = SpecialPropertyCache::offsetOfCache(CachedSpecialPropertyKey::ToStringTag) + SpecialPropertyCacheEntry::offsetOfValue();
    m_body->localGet(scratch);
    m_body->i32Load(cached + TagOffset);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    m_body->localGet(scratch);
    m_body->i32Load(cached + PayloadOffset);
    m_body->localTee(value);
    m_body->i32Const(reinterpret_cast<uintptr_t>(JSCell::seenMultipleCalleeObjects()));
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32Or);
    returnIf();
    m_body->localGet(value);
    m_body = main;
}

// (host function, callee tag and payload, argument tag and payload) -> InResult of Array.isArray,
// unknown for a proxy (its target, or a TypeError once revoked)
void Compiler::emitIsArrayFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t function = 0, calleeTag = 1, callee = 2, tag = 3, object = 4;
    uint32_t scratch = m_body->addLocal(ValueType::I32);
    returnUnlessHostFunction(function, calleeTag, callee, scratch);
    m_body->localGet(tag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    m_body->ifThen();
    m_body->i32Const(InFalse);
    m_body->returnValue();
    m_body->end();
    cellType(object);
    m_body->localTee(scratch);
    m_body->i32Const(ProxyObjectType);
    m_body->op(Op::I32Eq);
    m_body->ifThen(Hint::Unlikely);
    m_body->i32Const(InUnknown);
    m_body->returnValue();
    m_body->end();
    static_assert(InTrue == InFalse + 1);
    m_body->localGet(scratch);
    m_body->i32Const(ArrayType);
    m_body->op(Op::I32Eq);
    m_body->localGet(scratch);
    m_body->i32Const(DerivedArrayType);
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32Or);
    m_body->i32Const(InFalse);
    m_body->op(Op::I32Add);
    m_body = main;
}

// (host function, callee tag and payload, `this` tag and payload, argument tag and payload,
// context) -> the array of a.concat(b), or 0: for an array over copy-on-write values (what
// Object.keys returns) and an empty array, both of the realm's original structures, a new array
// over the same values. While the realm's species and isConcatSpreadable watchpoints hold, neither
// array can have a constructor or the symbol that changes the result, and while its array
// prototype chain is sane a hole stays a hole. Everything else copies, in C++.
void Compiler::emitArrayConcatFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t function = 0, calleeTag = 1, callee = 2, tag = 3, array = 4, otherTag = 5, other = 6;
    m_helperContext = 7;
    uint32_t scratch = m_body->addLocal(ValueType::I32);
    auto returnUnless = [&] {
        m_body->op(Op::I32Eqz);
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
    };
    auto originalStructure = [&](IndexingType type) {
        contextField(OBJECT_OFFSETOF(Context, originalArrayStructures) + arrayIndexFromIndexingType(type) * sizeof(StructureID));
    };
    m_body->localGet(tag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->localGet(otherTag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32And);
    returnUnless();
    m_body->localGet(array);
    m_body->i32Load(JSCell::structureIDOffset());
    originalStructure(CopyOnWriteArrayWithContiguous);
    m_body->op(Op::I32Eq);
    returnUnless();
    m_body->localGet(other);
    m_body->i32Load(JSCell::structureIDOffset());
    m_body->localSet(scratch);
    m_body->i32Const(0);
    for (IndexingType type : { ArrayWithUndecided, ArrayWithInt32, ArrayWithDouble, ArrayWithContiguous, CopyOnWriteArrayWithInt32, CopyOnWriteArrayWithDouble, CopyOnWriteArrayWithContiguous }) {
        m_body->localGet(scratch);
        originalStructure(type);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32Or);
    }
    returnUnless();
    // Arrays of these structures have a butterfly
    m_body->localGet(other);
    m_body->i32Load(JSObject::butterflyOffset());
    m_body->i32Const(Butterfly::offsetOfPublicLength());
    m_body->op(Op::I32Add);
    m_body->i32Load(0);
    m_body->op(Op::I32Eqz);
    returnUnless();
    returnUnlessHostFunction(function, calleeTag, callee, scratch);
    returnUnlessOwnRealm(callee);
    for (ptrdiff_t watchpoint : { OBJECT_OFFSETOF(Context, arraySpecies), OBJECT_OFFSETOF(Context, arrayConcatSpreadable) }) {
        contextField(watchpoint);
        m_body->i32Load8U(WatchpointSet::offsetOfState());
        m_body->i32Const(IsWatched);
        m_body->op(Op::I32Eq);
    }
    contextField(OBJECT_OFFSETOF(Context, arrayPrototypeChainIsSane));
    m_body->i32Load8U(WatchpointSet::offsetOfState());
    m_body->i32Const(IsInvalidated);
    m_body->op(Op::I32Ne);
    m_body->op(Op::I32And);
    m_body->op(Op::I32And);
    returnUnless();
    m_body->localGet(array);
    m_body->i32Load(JSObject::butterflyOffset());
    m_body->localSet(scratch);
    newCopyOnWriteArray(scratch);
    m_body = main;
}

// DataView.prototype.getInt8 ... getFloat64 at an int32 offset whose bytes are within a view of a
// fixed length (a detached one has none), the byte order from a boolean (big endian without one)
void Compiler::emitDataViewRead(HostIntrinsic intrinsic, const Operand& view, const Operand& index, std::optional<Operand> littleEndian, VirtualRegister dst)
{
    auto read = dataViewRead(intrinsic);
    auto failUnlessTag = [&](const Operand& operand, int32_t tag) {
        loadTag(operand);
        m_body->i32Const(tag);
        m_body->op(Op::I32Ne);
        m_body->brIf(0);
    };
    // The bytes of the int32 in the local in the other order
    auto swap32 = [&](uint32_t local) {
        m_body->localGet(local);
        m_body->i32Const(8);
        m_body->op(Op::I32Rotl);
        m_body->i32Const(0x00ff00ff);
        m_body->op(Op::I32And);
        m_body->localGet(local);
        m_body->i32Const(8);
        m_body->op(Op::I32Rotr);
        m_body->i32Const(static_cast<int32_t>(0xff00ff00));
        m_body->op(Op::I32And);
        m_body->op(Op::I32Or);
        m_body->localSet(local);
    };
    auto storeNumber = [&] {
        // A NaN of other bits could look like a tag
        m_body->localTee(m_x);
        m_body->f64Const(PNaN);
        m_body->localGet(m_x);
        m_body->localGet(m_x);
        m_body->op(Op::F64Eq);
        m_body->select();
        m_body->localSet(m_x);
        if (dst.isValid())
            storeDouble(dst, m_x);
    };
    bool ordered = read.size > 1 && littleEndian;
    failUnlessTag(view, cellTag);
    failUnlessTag(index, int32Tag);
    if (ordered)
        failUnlessTag(*littleEndian, booleanTag);
    loadPayload(view);
    m_body->localSet(m_d);
    cellType(m_d);
    m_body->i32Const(DataViewType);
    m_body->op(Op::I32Ne);
    m_body->brIf(0);
    m_body->localGet(m_d);
    m_body->i32Load8U(JSArrayBufferView::offsetOfMode());
    m_body->i32Const(isResizableOrGrowableSharedMode);
    m_body->op(Op::I32And);
    m_body->brIf(0);
    // offset + size <= length, unsigned
    m_body->localGet(m_d);
    m_body->i32Load(JSArrayBufferView::offsetOfLength());
    m_body->localTee(m_c);
    m_body->i32Const(read.size);
    m_body->op(Op::I32LtU);
    m_body->brIf(0);
    loadPayload(index);
    m_body->localGet(m_c);
    m_body->i32Const(read.size);
    m_body->op(Op::I32Sub);
    m_body->op(Op::I32GtU);
    m_body->brIf(0);
    m_body->localGet(m_d);
    m_body->i32Load(JSArrayBufferView::offsetOfVector());
    loadPayload(index);
    m_body->op(Op::I32Add);
    m_body->localSet(m_a);
    if (ordered) {
        loadPayload(*littleEndian);
        m_body->localSet(m_e);
    } else {
        m_body->i32Const(0);
        m_body->localSet(m_e);
    }
    // WASM's memory is little endian: the other order swaps the bytes
    auto loadWord = [&](uint32_t offset) {
        m_body->localGet(m_a);
        m_body->i32Load(offset);
        m_body->localSet(m_c);
        m_body->localGet(m_e);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        swap32(m_c);
        m_body->end();
    };
    switch (read.size) {
    case 1:
        m_body->localGet(m_a);
        if (read.isSigned)
            m_body->i32Load8S(0);
        else
            m_body->i32Load8U(0);
        m_body->localSet(m_c);
        if (dst.isValid())
            storeInt32(dst, m_c);
        break;
    case 2:
        m_body->localGet(m_a);
        m_body->i32Load16U(0);
        m_body->localSet(m_c);
        m_body->localGet(m_e);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        m_body->localGet(m_c);
        m_body->i32Const(8);
        m_body->op(Op::I32Shl);
        m_body->localGet(m_c);
        m_body->i32Const(8);
        m_body->op(Op::I32ShrU);
        m_body->op(Op::I32Or);
        m_body->i32Const(0xffff);
        m_body->op(Op::I32And);
        m_body->localSet(m_c);
        m_body->end();
        if (read.isSigned) {
            m_body->localGet(m_c);
            m_body->op(Op::I32Extend16S);
            m_body->localSet(m_c);
        }
        if (dst.isValid())
            storeInt32(dst, m_c);
        break;
    case 4:
        loadWord(0);
        if (read.isFloat) {
            m_body->localGet(m_c);
            m_body->op(Op::F32ReinterpretI32);
            m_body->op(Op::F64PromoteF32);
            storeNumber();
        } else if (!read.isSigned) {
            // A Uint32 above 2^31 is a double
            m_body->localGet(m_c);
            m_body->i32Const(0);
            m_body->op(Op::I32LtS);
            m_body->ifThen();
            m_body->localGet(m_c);
            m_body->op(Op::F64ConvertI32U);
            m_body->localSet(m_x);
            if (dst.isValid())
                storeDouble(dst, m_x);
            m_body->elseThen();
            if (dst.isValid())
                storeInt32(dst, m_c);
            m_body->end();
        } else if (dst.isValid())
            storeInt32(dst, m_c);
        break;
    case 8:
        // The low word first in little endian, the high one in big endian
        loadWord(0);
        m_body->localGet(m_c);
        m_body->localSet(m_b);
        loadWord(4);
        m_body->localGet(m_e);
        m_body->ifThen();
        m_body->localGet(m_c);
        m_body->localGet(m_b);
        m_body->localSet(m_c);
        m_body->localSet(m_b);
        m_body->end();
        // m_b the high word, m_c the low one
        m_body->localGet(m_b);
        m_body->op(Op::I64ExtendI32U);
        m_body->i64Const(32);
        m_body->op(Op::I64Shl);
        m_body->localGet(m_c);
        m_body->op(Op::I64ExtendI32U);
        m_body->op(Op::I64Or);
        m_body->op(Op::F64ReinterpretI64);
        storeNumber();
        break;
    default:
        RELEASE_ASSERT_NOT_REACHED();
    }
    fastPathDone();
}

void Compiler::checkException(const JSInstructionStream::Ref& instruction)
{
    m_body->op(Op::I32WrapI64);
    m_body->localTee(m_next);
    m_body->i32Const(reinterpret_cast<uintptr_t>(exceptionInstructions()));
    m_body->op(Op::I32Eq);
    if (!codeBlock()->handlerForBytecodeIndex(BytecodeIndex(instruction.offset()))) {
        exceptionOutIf();
        return;
    }
    m_body->ifThen(Hint::Unlikely);
    exceptionExit(instruction);
    m_body->end();
}

void Compiler::exceptionOut()
{
    if (m_frame->exceptionDepth) {
        m_body->br(m_body->depth() - *m_frame->exceptionDepth);
        return;
    }
    m_body->i32Const(1);
    m_body->returnValue();
}

void Compiler::exceptionOutIf()
{
    // The outermost frame out through the block around everything, which returns 1
    m_body->brIf(m_body->depth() - m_frame->exceptionDepth.value_or(1), Hint::Unlikely);
}

void Compiler::exceptionExit(const JSInstructionStream::Ref& instruction)
{
    if (auto* handler = codeBlock()->handlerForBytecodeIndex(BytecodeIndex(instruction.offset()))) {
        pushFrame();
        m_body->i32Const(0);
        m_body->i32Const(reinterpret_cast<uintptr_t>(&exceptionIsCatchable));
        m_body->callIndirect(checkType());
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        exceptionOut();
        m_body->end();
        jumpTo(handler->target, m_frame->currentBlock);
    } else
        exceptionOut();
}

void Compiler::beginFastPaths()
{
    m_body->i32Const(0);
    m_body->localSet(m_next);
}

void Compiler::fastPathDone()
{
    m_body->i32Const(1);
    m_body->localSet(m_next);
}

void Compiler::endFastPaths(SlowPath slowPath, const JSInstructionStream::Ref& instruction, bool reload)
{
    m_body->localGet(m_next);
    m_body->op(Op::I32Eqz);
    m_body->ifThen(Hint::Unlikely);
    callSlowPath(slowPath, instruction);
    if (reload)
        resultFromMemory();
    m_body->end();
}

// The code of block i sits after the end of the i-th of the blocks nested in the dispatch loop,
// within the blocks i + 1 ... n - 1: a jump forward is a branch out to the end of the target's
// block, a jump back goes through the loop's br_table with the block of the target
void Compiler::jumpTo(unsigned targetOffset, unsigned fromBlock)
{
    unsigned target = m_frame->blockAt.get(targetOffset);
    if (target > fromBlock) {
        m_body->br(m_body->depth() - m_frame->blockDepth + target - fromBlock - 1);
        return;
    }
    // Back through the dispatch loop, which only the outermost frame has
    RELEASE_ASSERT(m_frame == &m_outermostFrame);
    m_body->i32Const(target);
    m_body->localSet(m_block);
    m_body->br(m_body->depth() - m_frame->blockDepth + m_frame->blockCount - 1 - fromBlock);
}

void Compiler::jumpIfSlowPathReturned(unsigned targetOffset, unsigned fromBlock)
{
    m_body->localGet(m_next);
    instructionAddress(targetOffset);
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    jumpTo(targetOffset, fromBlock);
    m_body->end();
}

void Compiler::propertyAddress(uint32_t objectLocal, uint32_t offsetLocal, uint32_t addressLocal)
{
    m_body->localGet(offsetLocal);
    m_body->i32Const(firstOutOfLineOffset);
    m_body->op(Op::I32LtS);
    m_body->ifThen();
    {
        m_body->localGet(objectLocal);
        m_body->i32Const(sizeof(JSObjectWithButterfly));
        m_body->op(Op::I32Add);
        m_body->localGet(offsetLocal);
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Add);
        m_body->localSet(addressLocal);
    }
    m_body->elseThen();
    {
        // below the butterfly: (offset minus firstOutOfLineOffset plus 2) * 8
        m_body->localGet(objectLocal);
        m_body->i32Load(JSObject::butterflyOffset());
        m_body->localGet(offsetLocal);
        m_body->i32Const(firstOutOfLineOffset - 2);
        m_body->op(Op::I32Sub);
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Sub);
        m_body->localSet(addressLocal);
    }
    m_body->end();
    m_body->localGet(addressLocal);
}

void Compiler::loadProperty(uint32_t objectLocal, uint32_t offsetLocal)
{
    propertyAddress(objectLocal, offsetLocal);
    m_body->localTee(m_c);
    m_body->i32Load(TagOffset);
    m_body->localSet(m_a);
    m_body->localGet(m_c);
    m_body->i32Load(PayloadOffset);
    m_body->localSet(m_b);
}

uint32_t Compiler::propertyBase(uint32_t objectLocal, PropertyOffset offset)
{
    if (offset < firstOutOfLineOffset)
        return sizeof(JSObjectWithButterfly) + offset * sizeof(EncodedJSValue);
    // (offset minus firstOutOfLineOffset plus 2) * 8 below the butterfly
    m_body->localGet(objectLocal);
    m_body->i32Load(JSObject::butterflyOffset());
    m_body->i32Const((offset - firstOutOfLineOffset + 2) * sizeof(EncodedJSValue));
    m_body->op(Op::I32Sub);
    m_body->localSet(objectLocal);
    return 0;
}

// The interpreter's inline cache (metadata) in its modes: own property, prototype's property,
// array length, unset (undefined). A site that had an own or a prototype's property (Default or
// ProtoLoad) or array lengths when its function compiled checks that case inline first, against
// the metadata read at run time: its mode, its first structure and the offset it had then (so the
// address is a constant; another offset is a miss). Array lengths need no metadata. A miss and
// every other site call the runtime's getById with the site's operands.
template<typename Bytecode>
void Compiler::emitGetById(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<Bytecode>();
    auto& modeMetadata = bytecode.metadata(codeBlock()).m_modeMetadata;
    GetByIdSite* site = nextGetByIdSite();
    UniquedStringImpl* uid = m_vm.propertyNames->length.impl();
    if constexpr (std::is_same_v<Bytecode, OpGetById>)
        uid = codeBlock()->identifier(bytecode.m_property).impl();
    site->metadata = reinterpret_cast<uintptr_t>(&modeMetadata);
    site->uid = reinterpret_cast<uintptr_t>(uid);
    site->pc = reinterpret_cast<uintptr_t>(instruction.ptr());
    site->slowPath = reinterpret_cast<uintptr_t>(&getByIdFromCompiledCode<Bytecode>);
    site->callSiteBits = CallSiteIndex(BytecodeIndex(instruction.offset())).bits();
    site->getterFrameBytes = getterFrameDistance(codeBlock());
    site->context = reinterpret_cast<uintptr_t>(m_frame->context);
    if (bytecode.m_base.isConstant()) {
        site->constantBase = JSValue::encode(codeBlock()->getConstant(bytecode.m_base));
        site->baseOffset = reinterpret_cast<uintptr_t>(&site->constantBase);
    } else {
        site->baseFrameMask = -1;
        site->baseOffset = bytecode.m_base.offset() * static_cast<int>(sizeof(Register));
    }
    site->dstOffset = bytecode.m_dst.offset() * static_cast<int>(sizeof(Register));
    GetByIdMode mode = modeMetadata.mode;
    ResultScope result(*this, bytecode.m_dst);
    bool inlineProperty = (mode == GetByIdMode::Default && modeMetadata.defaultMode.structureID) || (mode == GetByIdMode::ProtoLoad && modeMetadata.protoLoadMode.structureID);
    bool inlineLength = mode == GetByIdMode::ArrayLength && uid == m_vm.propertyNames->length.impl();
    // A string's length (the interpreter's slow path leaves the cache of a site of strings empty):
    // a rope's from the rope, without resolving it
    bool inlineStringLength = std::is_same_v<Bytecode, OpGetLength> && !inlineProperty && !inlineLength;
    if (inlineProperty || inlineLength || inlineStringLength) {
        m_body->block();
        uint32_t done = m_body->depth();
        loadTag(bytecode.m_base);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        m_body->ifThen(Hint::Likely);
        loadPayload(bytecode.m_base);
        m_body->localSet(m_d);
        if (inlineStringLength) {
            cellType(m_d);
            m_body->i32Const(StringType);
            m_body->op(Op::I32Eq);
            m_body->ifThen(Hint::Likely);
            stringLengthAndFlags(m_d, m_b, m_t2);
            storeInt32(bytecode.m_dst, m_b);
            m_body->br(m_body->depth() - done);
            m_body->end();
        } else if (inlineLength) {
            // A JSArray with a butterfly: its length is the public length, unless above INT32_MAX
            m_body->localGet(m_d);
            m_body->i32Load8U(JSCell::indexingTypeAndMiscOffset());
            m_body->localTee(m_t2);
            m_body->i32Const(IsArray);
            m_body->op(Op::I32And);
            m_body->localGet(m_t2);
            m_body->i32Const(IndexingShapeMask);
            m_body->op(Op::I32And);
            m_body->i32Const(0);
            m_body->op(Op::I32Ne);
            m_body->op(Op::I32And);
            m_body->ifThen(Hint::Likely);
            m_body->localGet(m_d);
            m_body->i32Load(JSObject::butterflyOffset());
            m_body->i32Const(Butterfly::offsetOfPublicLength());
            m_body->op(Op::I32Add);
            m_body->i32Load(0);
            m_body->localTee(m_b);
            m_body->i32Const(0);
            m_body->op(Op::I32GeS);
            m_body->ifThen(Hint::Likely);
            storeInt32(bytecode.m_dst, m_b);
            m_body->br(m_body->depth() - done);
            m_body->end();
            m_body->end();
        } else {
            // ProtoLoad's structure and offset overlay Default's (and Unset's structure): the mode first
            static_assert(OBJECT_OFFSETOF(GetByIdModeMetadata, protoLoadMode.structureID) == OBJECT_OFFSETOF(GetByIdModeMetadata, defaultMode.structureID));
            static_assert(OBJECT_OFFSETOF(GetByIdModeMetadata, protoLoadMode.cachedOffset) == OBJECT_OFFSETOF(GetByIdModeMetadata, defaultMode.cachedOffset));
            bool protoLoad = mode == GetByIdMode::ProtoLoad;
            // One structure of the cache with its offset: the mode, the structure, the offset
            auto shape = [&](ptrdiff_t structureField, bool secondOffset, PropertyOffset offset) {
                m_body->localGet(m_d);
                m_body->i32Load(JSCell::structureIDOffset());
                m_body->localGet(m_t1);
                m_body->i32Load(structureField);
                m_body->op(Op::I32Eq);
                m_body->localGet(m_t1);
                m_body->i32Load8U(OBJECT_OFFSETOF(GetByIdModeMetadata, mode));
                m_body->i32Const(static_cast<int32_t>(mode));
                m_body->op(Op::I32Eq);
                m_body->op(Op::I32And);
                m_body->localGet(m_t1);
                if (secondOffset)
                    m_body->i32Load16S(OBJECT_OFFSETOF(GetByIdModeMetadata, secondCachedOffset));
                else
                    m_body->i32Load(OBJECT_OFFSETOF(GetByIdModeMetadata, defaultMode.cachedOffset));
                m_body->i32Const(offset);
                m_body->op(Op::I32Eq);
                m_body->op(Op::I32And);
                m_body->ifThen(Hint::Likely);
                if (protoLoad) {
                    m_body->localGet(m_t1);
                    m_body->i32Load(OBJECT_OFFSETOF(GetByIdModeMetadata, protoLoadMode.cachedSlot));
                    m_body->localSet(m_d);
                }
                uint32_t bias = propertyBase(m_d, offset);
                forgetStored(bytecode.m_dst);
                address(bytecode.m_dst);
                m_body->localGet(m_d);
                m_body->i32Load(bias + TagOffset);
                keepStored(bytecode.m_dst, true);
                m_body->i32Store(slot(bytecode.m_dst) + TagOffset);
                address(bytecode.m_dst);
                m_body->localGet(m_d);
                m_body->i32Load(bias + PayloadOffset);
                keepStored(bytecode.m_dst, false);
                m_body->i32Store(slot(bytecode.m_dst) + PayloadOffset);
                m_body->br(m_body->depth() - done);
                m_body->end();
            };
            metadataAddress(&modeMetadata);
            m_body->localSet(m_t1);
            shape(OBJECT_OFFSETOF(GetByIdModeMetadata, defaultMode.structureID), false, protoLoad ? modeMetadata.protoLoadMode.cachedOffset : modeMetadata.defaultMode.cachedOffset);
            // A site of two shapes (patch 0179) checks its second one too
            if (!protoLoad && modeMetadata.defaultMode.secondStructureID)
                shape(OBJECT_OFFSETOF(GetByIdModeMetadata, defaultMode.secondStructureID), true, modeMetadata.secondCachedOffset);
        }
        m_body->end();
    }
    pushFrame();
    contextAddress(site);
    callHelper(Helper::GetById);
    checkException(instruction);
    resultFromMemory();
    if (inlineProperty || inlineLength || inlineStringLength)
        m_body->end();
}

// (frame, site) -> what getByIdFromCompiledCode returns (1 when a fast path did it): the
// interpreter's cache, then the VM's megamorphic cache, which the misses of a site that saw more
// structures than the interpreter's cache holds fill (getByIdFromCompiledCode), then C++
void Compiler::emitGetByIdFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I64 };
    constexpr uint32_t frame = 0, site = 1, baseTag = 2, basePayload = 3, cache = 4, dstAddress = 5, uid = 6;
    const Operand dst = Operand::at(dstAddress);
    auto mode = [&](GetByIdMode value) {
        m_body->localGet(m_t1);
        m_body->i32Const(static_cast<int32_t>(value));
        m_body->op(Op::I32Eq);
    };
    auto loadCached = [&](ptrdiff_t offset) {
        m_body->localGet(cache);
        m_body->i32Load(offset);
    };
    auto structureIs = [&](ptrdiff_t offset) {
        m_body->localGet(m_d);
        m_body->i32Load(JSCell::structureIDOffset());
        loadCached(offset);
        m_body->op(Op::I32Eq);
    };
    auto siteField = [&](ptrdiff_t offset) {
        m_body->localGet(site);
        m_body->i32Load(offset);
    };
    auto* main = m_body;
    auto locals = std::tuple { m_a, m_b, m_c, m_d, m_e, m_g, m_t1, m_t2, m_next, m_wide, m_x, m_y };
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    for (uint32_t local = baseTag; local <= uid; ++local)
        m_body->addLocal(ValueType::I32);
    addScratchLocals();
    m_body->localGet(frame);
    siteField(OBJECT_OFFSETOF(GetByIdSite, baseFrameMask));
    m_body->op(Op::I32And);
    siteField(OBJECT_OFFSETOF(GetByIdSite, baseOffset));
    m_body->op(Op::I32Add);
    m_body->localTee(baseTag);
    m_body->i32Load(PayloadOffset);
    m_body->localSet(basePayload);
    m_body->localGet(baseTag);
    m_body->i32Load(TagOffset);
    m_body->localSet(baseTag);
    siteField(OBJECT_OFFSETOF(GetByIdSite, metadata));
    m_body->localSet(cache);
    m_body->localGet(frame);
    siteField(OBJECT_OFFSETOF(GetByIdSite, dstOffset));
    m_body->op(Op::I32Add);
    m_body->localSet(dstAddress);
    siteField(OBJECT_OFFSETOF(GetByIdSite, uid));
    m_body->localSet(uid);
    beginFastPaths();
    {
        m_body->localGet(baseTag);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        {
            m_body->localGet(basePayload);
            m_body->localSet(m_d);
            // A string's `length` (sites of strings and other cells), a rope's from the rope
            m_body->localGet(uid);
            m_body->i32Const(reinterpret_cast<uintptr_t>(m_vm.propertyNames->length.impl()));
            m_body->op(Op::I32Eq);
            m_body->ifThen();
            cellType(m_d);
            m_body->localTee(m_t1);
            m_body->i32Const(StringType);
            m_body->op(Op::I32Eq);
            m_body->ifThen();
            stringLengthAndFlags(m_d, m_b, m_t2);
            storeInt32(dst, m_b);
            m_body->i64Const(1);
            m_body->returnValue();
            m_body->end();
            // A ScopedArguments that overrode nothing: its length (GenericArgumentsImpl's
            // getOwnPropertySlot), the number of arguments
            m_body->localGet(m_t1);
            m_body->i32Const(ScopedArgumentsType);
            m_body->op(Op::I32Eq);
            m_body->ifThen();
            m_body->localGet(m_d);
            m_body->i32Load8U(ScopedArguments::offsetOfOverrodeThings());
            m_body->op(Op::I32Eqz);
            m_body->localGet(m_d);
            m_body->i32Load(ScopedArguments::offsetOfTotalLength());
            m_body->localTee(m_b);
            m_body->i32Const(0);
            m_body->op(Op::I32GeS);
            m_body->op(Op::I32And);
            m_body->ifThen();
            storeInt32(dst, m_b);
            m_body->i64Const(1);
            m_body->returnValue();
            m_body->end();
            m_body->end();
            // The same for a DirectArguments (its overrides make m_mappedArguments)
            m_body->localGet(m_t1);
            m_body->i32Const(DirectArgumentsType);
            m_body->op(Op::I32Eq);
            m_body->ifThen();
            m_body->localGet(m_d);
            m_body->i32Load(DirectArguments::offsetOfMappedArguments());
            m_body->op(Op::I32Eqz);
            m_body->ifThen();
            m_body->localGet(m_d);
            m_body->i32Load(DirectArguments::offsetOfLength());
            m_body->localSet(m_b);
            storeInt32(dst, m_b);
            m_body->i64Const(1);
            m_body->returnValue();
            m_body->end();
            m_body->end();
            m_body->end();
            m_body->localGet(cache);
            m_body->i32Load8U(OBJECT_OFFSETOF(GetByIdModeMetadata, mode));
            m_body->localSet(m_t1);

            mode(GetByIdMode::Default);
            structureIs(OBJECT_OFFSETOF(GetByIdModeMetadata, defaultMode.structureID));
            m_body->op(Op::I32And);
            m_body->ifThen();
            loadCached(OBJECT_OFFSETOF(GetByIdModeMetadata, defaultMode.cachedOffset));
            m_body->localSet(m_t2);
            loadProperty(m_d, m_t2);
            storeTagAndPayload(dst, m_a, m_b);
            fastPathDone();
            m_body->end();

            // The site's second structure, like the interpreter's fast path (patch 0179)
            mode(GetByIdMode::Default);
            structureIs(OBJECT_OFFSETOF(GetByIdModeMetadata, defaultMode.secondStructureID));
            m_body->op(Op::I32And);
            m_body->ifThen();
            m_body->localGet(cache);
            m_body->i32Load16S(OBJECT_OFFSETOF(GetByIdModeMetadata, secondCachedOffset));
            m_body->localSet(m_t2);
            loadProperty(m_d, m_t2);
            storeTagAndPayload(dst, m_a, m_b);
            fastPathDone();
            m_body->end();

            mode(GetByIdMode::ProtoLoad);
            structureIs(OBJECT_OFFSETOF(GetByIdModeMetadata, protoLoadMode.structureID));
            m_body->op(Op::I32And);
            m_body->ifThen();
            loadCached(OBJECT_OFFSETOF(GetByIdModeMetadata, protoLoadMode.cachedOffset));
            m_body->localSet(m_t2);
            loadCached(OBJECT_OFFSETOF(GetByIdModeMetadata, protoLoadMode.cachedSlot));
            m_body->localSet(m_d);
            loadProperty(m_d, m_t2);
            storeTagAndPayload(dst, m_a, m_b);
            fastPathDone();
            m_body->end();

            // An array's length: a public length that is an int32
            mode(GetByIdMode::ArrayLength);
            m_body->ifThen();
            m_body->localGet(m_d);
            m_body->i32Load8U(JSCell::indexingTypeAndMiscOffset());
            m_body->localTee(m_t2);
            m_body->i32Const(IsArray);
            m_body->op(Op::I32And);
            m_body->i32Const(0);
            m_body->op(Op::I32Ne);
            m_body->localGet(m_t2);
            m_body->i32Const(IndexingShapeMask);
            m_body->op(Op::I32And);
            m_body->i32Const(0);
            m_body->op(Op::I32Ne);
            m_body->op(Op::I32And);
            m_body->ifThen();
            m_body->localGet(m_d);
            m_body->i32Load(JSObject::butterflyOffset());
            m_body->i32Const(Butterfly::offsetOfPublicLength());
            m_body->op(Op::I32Add);
            m_body->i32Load(0);
            m_body->localTee(m_b);
            m_body->i32Const(0);
            m_body->op(Op::I32GeS);
            m_body->ifThen();
            storeInt32(dst, m_b);
            fastPathDone();
            m_body->end();
            m_body->end();
            m_body->end();

            mode(GetByIdMode::Unset);
            structureIs(OBJECT_OFFSETOF(GetByIdModeMetadata, unsetMode.structureID));
            m_body->op(Op::I32And);
            m_body->ifThen();
            m_body->i32Const(0);
            m_body->localSet(m_b);
            storeTag(dst, static_cast<int32_t>(JSValue::UndefinedTag), m_b);
            fastPathDone();
            m_body->end();

            // Then the megamorphic cache, in a function of its own: this one stays small, it runs
            // for every read by name
            m_body->localGet(m_next);
            m_body->op(Op::I32Eqz);
            m_body->ifThen();
            m_body->localGet(basePayload);
            m_body->localGet(uid);
            m_body->localGet(dstAddress);
            m_body->localGet(frame);
            m_body->localGet(site);
            callHelper(Helper::MegamorphicGetById);
            m_body->localSet(m_next);
            m_body->end();
        }
        m_body->end();

        // A primitive (a string, a number, a boolean): a data property or an absence that the
        // megamorphic cache has for its realm's prototype (getByIdFromCompiledCode fills it). No
        // getter (frame 0): a sloppy getter gets the primitive boxed as `this`, C++ calls it.
        // Undefined and null throw in C++.
        m_body->localGet(m_next);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        {
            auto prototype = [&](ptrdiff_t field) {
                siteField(OBJECT_OFFSETOF(GetByIdSite, context));
                m_body->i32Load(field);
                m_body->localSet(m_d);
            };
            m_body->i32Const(0);
            m_body->localSet(m_d);
            m_body->localGet(baseTag);
            m_body->i32Const(cellTag);
            m_body->op(Op::I32Eq);
            m_body->ifThen();
            cellType(basePayload);
            m_body->i32Const(StringType);
            m_body->op(Op::I32Eq);
            m_body->ifThen();
            prototype(OBJECT_OFFSETOF(Context, stringPrototype));
            m_body->end();
            m_body->elseThen();
            m_body->localGet(baseTag);
            m_body->i32Const(booleanTag);
            m_body->op(Op::I32Eq);
            m_body->ifThen();
            prototype(OBJECT_OFFSETOF(Context, booleanPrototype));
            m_body->end();
            isNumberTag(baseTag);
            m_body->ifThen();
            prototype(OBJECT_OFFSETOF(Context, numberPrototype));
            m_body->end();
            m_body->end();
            m_body->localGet(m_d);
            m_body->ifThen();
            m_body->localGet(m_d);
            m_body->localGet(uid);
            m_body->localGet(dstAddress);
            m_body->i32Const(0);
            m_body->localGet(site);
            callHelper(Helper::MegamorphicGetById);
            m_body->localSet(m_next);
            m_body->end();
        }
        m_body->end();
    }
    m_body->localGet(m_next);
    m_body->ifThen();
    m_body->i64Const(1);
    m_body->returnValue();
    m_body->end();
    m_body->localGet(frame);
    siteField(OBJECT_OFFSETOF(GetByIdSite, pc));
    m_body->localGet(site);
    siteField(OBJECT_OFFSETOF(GetByIdSite, slowPath));
    m_body->callIndirect(callType());
    m_body = main;
    std::tie(m_a, m_b, m_c, m_d, m_e, m_g, m_t1, m_t2, m_next, m_wide, m_x, m_y) = locals;
}

// (base cell, the name's uid, destination address, frame, the GetByIdSite) -> 1 when the VM's
// megamorphic cache had the structure and name: an own or prototype data property, an absence,
// or a getter that callGetter called (not with frame 0). Only objects have entries; other getters
// are left to C++ (as is a getter's exception, which getByIdFromCompiledCode returns).
void Compiler::emitMegamorphicGetByIdFunction()
{
    using Entry = MegamorphicCache::LoadEntry;
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    constexpr uint32_t base = 0, uid = 1, frame = 3, site = 4;
    const Operand dst = Operand::at(2);
    emitFastPathFunction(parameters, [&] {
        m_body->localGet(base);
        m_body->i32Load(JSCell::structureIDOffset());
        m_body->localSet(m_e);
        findMegamorphicEntry(m_e, uid, MegamorphicCache::structureIDHashShift2,
            MegamorphicCache::loadCachePrimaryMask, MegamorphicCache::offsetOfLoadCachePrimaryEntries(),
            MegamorphicCache::structureIDHashShift3, MegamorphicCache::loadCacheSecondaryMask, MegamorphicCache::offsetOfLoadCacheSecondaryEntries(),
            sizeof(Entry), Entry::offsetOfStructureID(), Entry::offsetOfUid(), Entry::offsetOfEpoch());
        m_body->localTee(m_g);
        m_body->i32Load(Entry::offsetOfHolder());
        m_body->localTee(m_d);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        m_body->i32Const(0);
        m_body->localSet(m_b);
        storeTag(dst, static_cast<int32_t>(JSValue::UndefinedTag), m_b);
        m_body->i32Const(1);
        m_body->returnValue();
        m_body->end();
        // An own property: the base itself
        m_body->localGet(m_d);
        m_body->i32Const(reinterpret_cast<uintptr_t>(JSCell::seenMultipleCalleeObjects()));
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        m_body->localGet(base);
        m_body->localSet(m_d);
        m_body->end();
        m_body->localGet(m_g);
        m_body->i32Load16U(Entry::offsetOfOffset());
        m_body->localSet(m_t2);
        loadProperty(m_d, m_t2);
        m_body->localGet(m_a);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        m_body->ifThen(Hint::Unlikely);
        cellType(m_b);
        m_body->localTee(m_c);
        m_body->i32Const(CustomGetterSetterType);
        m_body->op(Op::I32Eq);
        m_body->ifThen(Hint::Unlikely);
        m_body->localGet(frame);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
        m_body->localGet(frame);
        m_body->localGet(m_d);
        m_body->localGet(m_b);
        m_body->localGet(base);
        m_body->localGet(uid);
        m_body->localGet(site);
        m_body->i32Load(OBJECT_OFFSETOF(GetByIdSite, callSiteBits));
        callHelper(Helper::CallCustomGetter);
        m_body->localTee(m_d);
        m_body->ifThen(Hint::Likely);
        m_body->localGet(2);
        m_body->localGet(m_d);
        m_body->i64Load(0);
        m_body->i64Store(0);
        m_body->i32Const(1);
        m_body->returnValue();
        m_body->end();
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
        m_body->localGet(m_c);
        m_body->i32Const(GetterSetterType);
        m_body->op(Op::I32Eq);
        m_body->ifThen(Hint::Unlikely);
        // A typed array's `length` (get_length and .length at sites of typed arrays), other getters
        // in C++
        typedArrayLengthGetter(m_b, base, m_d, m_c, [&] {
            m_body->localGet(2);
            m_body->localSet(m_d);
            storeLength(m_d, m_c);
            m_body->i32Const(1);
            m_body->returnValue();
        });
        // The getter's frame above the caller's registers, its result from its `this` slot; frame
        // 0 (a primitive's prototype) leaves the getter to C++
        m_body->localGet(frame);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
        m_body->localGet(frame);
        m_body->localGet(frame);
        m_body->localGet(site);
        m_body->i32Load(OBJECT_OFFSETOF(GetByIdSite, getterFrameBytes));
        m_body->op(Op::I32Sub);
        m_body->localTee(m_d);
        m_body->localGet(m_b);
        m_body->localGet(base);
        m_body->localGet(site);
        m_body->i32Load(OBJECT_OFFSETOF(GetByIdSite, callSiteBits));
        callHelper(Helper::CallGetter);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        m_body->localGet(2);
        m_body->localGet(m_d);
        m_body->i64Load(static_cast<int>(CallFrameSlot::thisArgument) * sizeof(Register));
        m_body->i64Store(0);
        m_body->i32Const(1);
        m_body->returnValue();
        m_body->end();
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
        m_body->end();
        storeTagAndPayload(dst, m_a, m_b);
        fastPathDone();
    });
}

// An own property: same structure, value at the offset
void Compiler::emitGetByIdDirect(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpGetByIdDirect>();
    auto& cache = bytecode.metadata(codeBlock());
    beginFastPaths();
    loadTag(bytecode.m_base);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    {
        loadPayload(bytecode.m_base);
        m_body->localTee(m_d);
        m_body->i32Load(JSCell::structureIDOffset());
        m_body->i32Load(metadataBase(&cache.m_structureID));
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        m_body->i32Load(metadataBase(&cache.m_offset));
        m_body->localSet(m_t2);
        loadProperty(m_d, m_t2);
        storeTagAndPayload(bytecode.m_dst, m_a, m_b);
        fastPathDone();
        m_body->end();
    }
    m_body->end();
    endFastPaths(llint_slow_path_get_by_id_direct, instruction);
}

// The interpreter's cache inline where it held a structure when the function compiled: a site
// that replaced a property stores only that (the cache's structure, no transition cached since and
// the offset it had then), a site of a transition checks the cache as it is (a store into an
// existing property, or a transition without a new butterfly, its prototype chain checked when
// the cache has one); the write barrier first. A miss, and every other site, calls the runtime's
// putById with the site's operands (emitPutByIdFunction): the interpreter's cache, the VM's
// megamorphic cache (also transitions with a new butterfly), then C++.
void Compiler::emitPutById(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpPutById>();
    auto& cache = bytecode.metadata(codeBlock());
    GetByIdSite* site = nextGetByIdSite();
    site->metadata = reinterpret_cast<uintptr_t>(&cache);
    site->uid = reinterpret_cast<uintptr_t>(codeBlock()->identifier(bytecode.m_property).impl());
    site->pc = reinterpret_cast<uintptr_t>(instruction.ptr());
    site->slowPath = reinterpret_cast<uintptr_t>(&putByIdFromCompiledCode);
    writeBarrierOnOperands(bytecode.m_base, bytecode.m_value);
    bool inlineCache = !!cache.m_oldStructureID;
    if (inlineCache && !cache.m_newStructureID) {
        PropertyOffset offset = cache.m_offset;
        beginFastPaths();
        loadTag(bytecode.m_base);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        m_body->ifThen(Hint::Likely);
        loadPayload(bytecode.m_base);
        m_body->localTee(m_d);
        m_body->i32Load(JSCell::structureIDOffset());
        metadataAddress(&cache);
        m_body->localTee(m_t1);
        m_body->i32Load(OBJECT_OFFSETOF(OpPutById::Metadata, m_oldStructureID));
        m_body->op(Op::I32Eq);
        m_body->localGet(m_t1);
        m_body->i32Load(OBJECT_OFFSETOF(OpPutById::Metadata, m_newStructureID));
        m_body->op(Op::I32Eqz);
        m_body->op(Op::I32And);
        m_body->localGet(m_t1);
        m_body->i32Load(OBJECT_OFFSETOF(OpPutById::Metadata, m_offset));
        m_body->i32Const(offset);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
        m_body->ifThen(Hint::Likely);
        uint32_t bias = propertyBase(m_d, offset);
        m_body->localGet(m_d);
        loadTag(bytecode.m_value);
        m_body->i32Store(bias + TagOffset);
        m_body->localGet(m_d);
        loadPayload(bytecode.m_value);
        m_body->i32Store(bias + PayloadOffset);
        fastPathDone();
        m_body->end();
        m_body->end();
    } else if (inlineCache) {
        auto storeValue = [&] {
            m_body->i32Load(metadataBase(&cache.m_offset));
            m_body->localSet(m_t2);
            propertyAddress(m_d, m_t2);
            m_body->localSet(m_t2);
            m_body->localGet(m_t2);
            loadTag(bytecode.m_value);
            m_body->i32Store(TagOffset);
            m_body->localGet(m_t2);
            loadPayload(bytecode.m_value);
            m_body->i32Store(PayloadOffset);
            fastPathDone();
        };
        beginFastPaths();
        loadTag(bytecode.m_base);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        {
            loadPayload(bytecode.m_base);
            m_body->localTee(m_d);
            m_body->i32Load(JSCell::structureIDOffset());
            m_body->i32Load(metadataBase(&cache.m_oldStructureID));
            m_body->op(Op::I32Eq);
            m_body->ifThen();
            {
                m_body->i32Load(metadataBase(&cache.m_newStructureID));
                m_body->localTee(m_t1);
                m_body->op(Op::I32Eqz);
                m_body->ifThen();
                storeValue();
                m_body->elseThen();
                {
                    // Transition: the chain, if any, still matches
                    m_body->i32Const(1);
                    m_body->localSet(m_e);
                    m_body->i32Load(metadataBase(&cache.m_structureChain));
                    m_body->localTee(m_t2);
                    m_body->ifThen();
                    m_body->i32Load(metadataBase(&cache.m_oldStructureID));
                    m_body->localGet(m_t2);
                    m_body->i32Const(reinterpret_cast<uintptr_t>(&structureChainMatches));
                    m_body->callIndirect(checkType());
                    m_body->localSet(m_e);
                    m_body->end();
                    m_body->localGet(m_e);
                    m_body->ifThen();
                    m_body->localGet(m_d);
                    m_body->localGet(m_t1);
                    m_body->i32Store(JSCell::structureIDOffset());
                    storeValue();
                    writeBarrier(m_d);
                    m_body->end();
                }
                m_body->end();
            }
            m_body->end();
        }
        m_body->end();
    }
    if (inlineCache) {
        m_body->localGet(m_next);
        m_body->op(Op::I32Eqz);
        m_body->ifThen(Hint::Unlikely);
    }
    pushFrame();
    contextAddress(site);
    loadTag(bytecode.m_base);
    loadPayload(bytecode.m_base);
    loadTag(bytecode.m_value);
    loadPayload(bytecode.m_value);
    callHelper(Helper::PutById);
    checkException(instruction);
    if (inlineCache)
        m_body->end();
}

// The function of the sites of put_by_id (emitPutById), for all of them: the interpreter's cache as
// the site's inline code checks it, then the VM's megamorphic cache by the site's name in a
// function of its own (emitKeyedStoreFunction, which also makes the transitions that need a larger
// butterfly), then putByIdFromCompiledCode, which fills the caches. The write barrier for the value
// is the site's; a transition stores a structure, which needs it again.
void Compiler::emitPutByIdFunction()
{
    using Metadata = OpPutById::Metadata;
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I64 };
    constexpr uint32_t frame = 0, site = 1, baseTag = 2, basePayload = 3, valueTag = 4, valuePayload = 5;
    auto* main = m_body;
    auto locals = std::tuple { m_a, m_b, m_c, m_d, m_e, m_g, m_t1, m_t2, m_next, m_wide, m_x, m_y };
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    addScratchLocals();
    auto siteField = [&](ptrdiff_t offset) {
        m_body->localGet(site);
        m_body->i32Load(offset);
    };
    auto store = [&] {
        m_body->localGet(m_t1);
        m_body->i32Load(OBJECT_OFFSETOF(Metadata, m_offset));
        m_body->localSet(m_t2);
        propertyAddress(m_d, m_t2);
        m_body->localTee(m_t2);
        m_body->localGet(valueTag);
        m_body->i32Store(TagOffset);
        m_body->localGet(m_t2);
        m_body->localGet(valuePayload);
        m_body->i32Store(PayloadOffset);
        fastPathDone();
    };
    beginFastPaths();
    m_body->localGet(baseTag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    {
        m_body->localGet(basePayload);
        m_body->localSet(m_d);
        siteField(OBJECT_OFFSETOF(GetByIdSite, metadata));
        m_body->localSet(m_t1);
        m_body->localGet(m_d);
        m_body->i32Load(JSCell::structureIDOffset());
        m_body->localGet(m_t1);
        m_body->i32Load(OBJECT_OFFSETOF(Metadata, m_oldStructureID));
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        {
            m_body->localGet(m_t1);
            m_body->i32Load(OBJECT_OFFSETOF(Metadata, m_newStructureID));
            m_body->localTee(m_g);
            m_body->op(Op::I32Eqz);
            m_body->ifThen();
            store();
            m_body->elseThen();
            {
                // A transition: the chain, if any, still matches
                m_body->i32Const(1);
                m_body->localSet(m_e);
                m_body->localGet(m_t1);
                m_body->i32Load(OBJECT_OFFSETOF(Metadata, m_structureChain));
                m_body->localTee(m_b);
                m_body->ifThen();
                m_body->localGet(m_t1);
                m_body->i32Load(OBJECT_OFFSETOF(Metadata, m_oldStructureID));
                m_body->localGet(m_b);
                m_body->i32Const(reinterpret_cast<uintptr_t>(&structureChainMatches));
                m_body->callIndirect(checkType());
                m_body->localSet(m_e);
                m_body->end();
                m_body->localGet(m_e);
                m_body->ifThen();
                m_body->localGet(m_d);
                m_body->localGet(m_g);
                m_body->i32Store(JSCell::structureIDOffset());
                store();
                writeBarrier(m_d);
                m_body->end();
            }
            m_body->end();
        }
        m_body->end();
        // Then the megamorphic cache
        m_body->localGet(m_next);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        m_body->localGet(frame);
        m_body->localGet(m_d);
        siteField(OBJECT_OFFSETOF(GetByIdSite, uid));
        m_body->localGet(valueTag);
        m_body->localGet(valuePayload);
        m_body->i32Const(0);
        callHelper(Helper::MegamorphicPutById);
        m_body->localTee(m_e);
        m_body->ifThen();
        m_body->localGet(m_e);
        m_body->i32Const(2);
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        writeBarrier(m_d);
        m_body->end();
        fastPathDone();
        m_body->end();
        m_body->end();
    }
    m_body->end();
    m_body->localGet(m_next);
    m_body->ifThen();
    m_body->i64Const(1);
    m_body->returnValue();
    m_body->end();
    m_body->localGet(frame);
    siteField(OBJECT_OFFSETOF(GetByIdSite, pc));
    m_body->localGet(site);
    siteField(OBJECT_OFFSETOF(GetByIdSite, slowPath));
    m_body->callIndirect(callType());
    m_body = main;
    std::tie(m_a, m_b, m_c, m_d, m_e, m_g, m_t1, m_t2, m_next, m_wide, m_x, m_y) = locals;
}

// Like the interpreter: an int32 index into an int32, double, contiguous or array storage
// butterfly, within its length and not a hole
// The fast paths of get_by_val, in a helper function that all its sites call (they made
// compiled code 20 to 40 times its bytecode, too much code for the processor's caches: an
// obfuscated VM's function of 50 KB ran little faster than the interpreter, #630)
Compiler::ProfiledElements Compiler::profiledElements(ArrayProfile& profile, bool writes)
{
    ConcurrentJSLocker locker(codeBlock()->m_lock);
    profile.computeUpdatedPrediction(codeBlock());
    constexpr ArrayModes contiguous = asArrayModesIgnoringTypedArrays(NonArrayWithInt32) | asArrayModesIgnoringTypedArrays(NonArrayWithContiguous)
        | asArrayModesIgnoringTypedArrays(ArrayWithInt32) | asArrayModesIgnoringTypedArrays(ArrayWithContiguous);
    constexpr ArrayModes doubles = asArrayModesIgnoringTypedArrays(NonArrayWithDouble) | asArrayModesIgnoringTypedArrays(ArrayWithDouble);
    constexpr ArrayModes copyOnWrite = asArrayModesIgnoringTypedArrays(CopyOnWriteArrayWithInt32) | asArrayModesIgnoringTypedArrays(CopyOnWriteArrayWithContiguous);
    constexpr ArrayModes copyOnWriteDoubles = asArrayModesIgnoringTypedArrays(CopyOnWriteArrayWithDouble);
    ArrayModes modes = profile.observedArrayModes(locker);
    ArrayModes allowed = writes ? contiguous | doubles : contiguous | doubles | copyOnWrite | copyOnWriteDoubles;
    if (!modes || (modes & ~allowed) || profile.outOfBounds(locker))
        return { };
    return { !!(modes & (contiguous | copyOnWrite)), !!(modes & (doubles | copyOnWriteDoubles)) };
}

void Compiler::elementIndex(const Operand& property, uint32_t indexLocal)
{
    loadPayload(property);
    m_body->localSet(indexLocal);
    loadTag(property);
    m_body->i32Const(int32Tag);
    m_body->op(Op::I32Eq);
}

// An obfuscated script's bytecode and the buffers of hashing code are typed arrays of one type
// (Uint8Array): such a site reads and writes the element inline like an int32 or contiguous one
std::optional<JSType> Compiler::profiledTypedArray(ArrayProfile& profile)
{
    ConcurrentJSLocker locker(codeBlock()->m_lock);
    profile.computeUpdatedPrediction(codeBlock());
    ArrayModes modes = profile.observedArrayModes(locker);
    if (profile.outOfBounds(locker))
        return std::nullopt;
    for (JSType type : { Int8ArrayType, Uint8ArrayType, Uint8ClampedArrayType, Int16ArrayType, Uint16ArrayType, Int32ArrayType, Uint32ArrayType, Float32ArrayType, Float64ArrayType }) {
        if (modes == typedArrayModes[type - FirstTypedArrayType])
            return type;
    }
    return std::nullopt;
}

// An obfuscated VM reads and writes its state object by key at every instruction (`A[e[1511]]`): one
// site, one object, one key. Its array profile then saw an object without indexed properties.
bool Compiler::profiledKeys(ArrayProfile& profile)
{
    ConcurrentJSLocker locker(codeBlock()->m_lock);
    profile.computeUpdatedPrediction(codeBlock());
    return profile.observedArrayModes(locker) & asArrayModesIgnoringTypedArrays(NonArray);
}

// A string or a symbol key (a BigInt has its length there, which is no uid) whose uid is the
// site's, the base's structure and the callee table's epoch the site's
void Compiler::keyedSiteMatches(uint32_t baseLocal, const Operand& property, uint32_t siteLocal)
{
    static_assert(Symbol::offsetOfSymbolImpl() == JSString::offsetOfValue());
    static_assert(HeapBigIntType == StringType + 1 && SymbolType == StringType + 2);
    auto& table = callTargets(m_vm);
    // The structure first: at a site of many objects the only check that runs
    m_body->localGet(baseLocal);
    m_body->i32Load(JSCell::structureIDOffset());
    m_body->localGet(siteLocal);
    m_body->i32Load(OBJECT_OFFSETOF(KeyedSite, structureID));
    m_body->op(Op::I32Eq);
    m_body->ifThen(ValueType::I32, Hint::Likely);
    loadPayload(property);
    m_body->localTee(m_a);
    m_body->i32Load8U(JSCell::typeInfoTypeOffset());
    m_body->i32Const(StringType);
    m_body->op(Op::I32Sub);
    m_body->i32Const(SymbolType - StringType);
    m_body->op(Op::I32LeU);
    m_body->localGet(m_a);
    m_body->i32Load(JSString::offsetOfValue());
    m_body->localGet(siteLocal);
    m_body->i32Load(OBJECT_OFFSETOF(KeyedSite, uid));
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32And);
    m_body->localGet(siteLocal);
    m_body->i32Load(OBJECT_OFFSETOF(KeyedSite, epoch));
    m_body->i32Const(reinterpret_cast<uintptr_t>(&table.epoch));
    m_body->i32Load(0);
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32And);
    m_body->elseThen();
    m_body->i32Const(0);
    m_body->end();
}

void Compiler::keyedSiteAddress(uint32_t baseLocal, uint32_t siteLocal, uint32_t addressLocal)
{
    m_body->localGet(siteLocal);
    m_body->i32Load(OBJECT_OFFSETOF(KeyedSite, displacement));
    m_body->localTee(addressLocal);
    m_body->i32Const(0);
    m_body->op(Op::I32LtS);
    m_body->ifThen(ValueType::I32);
    m_body->localGet(baseLocal);
    m_body->i32Load(JSObject::butterflyOffset());
    m_body->elseThen();
    m_body->localGet(baseLocal);
    m_body->end();
    m_body->localGet(addressLocal);
    m_body->op(Op::I32Add);
    m_body->localSet(addressLocal);
}

// The displacement of keyedSiteAddress: inline storage from the cell, out of line (offset minus
// firstOutOfLineOffset plus 2) * 8 below the butterfly, like propertyAddress
void Compiler::fillKeyedSite(uint32_t siteLocal, uint32_t structureLocal, uint32_t uidLocal, uint32_t offsetLocal)
{
    auto& table = callTargets(m_vm);
    uint32_t fills = m_body->addLocal(ValueType::I32);
    m_body->localGet(siteLocal);
    m_body->ifThen();
    // The fills of this epoch (none after a collection), up to maximumKeyedSiteFills
    m_body->localGet(siteLocal);
    m_body->i32Load(OBJECT_OFFSETOF(KeyedSite, fills));
    m_body->i32Const(0);
    m_body->localGet(siteLocal);
    m_body->i32Load(OBJECT_OFFSETOF(KeyedSite, epoch));
    m_body->i32Const(reinterpret_cast<uintptr_t>(&table.epoch));
    m_body->i32Load(0);
    m_body->op(Op::I32Eq);
    m_body->select();
    m_body->localTee(fills);
    m_body->i32Const(maximumKeyedSiteFills);
    m_body->op(Op::I32LtU);
    m_body->ifThen();
    m_body->localGet(siteLocal);
    m_body->localGet(fills);
    m_body->i32Const(1);
    m_body->op(Op::I32Add);
    m_body->i32Store(OBJECT_OFFSETOF(KeyedSite, fills));
    m_body->localGet(siteLocal);
    m_body->localGet(structureLocal);
    m_body->i32Store(OBJECT_OFFSETOF(KeyedSite, structureID));
    m_body->localGet(siteLocal);
    m_body->localGet(uidLocal);
    m_body->i32Store(OBJECT_OFFSETOF(KeyedSite, uid));
    m_body->localGet(siteLocal);
    m_body->localGet(offsetLocal);
    m_body->i32Const(firstOutOfLineOffset);
    m_body->op(Op::I32LtS);
    m_body->ifThen(ValueType::I32);
    m_body->localGet(offsetLocal);
    m_body->i32Const(3);
    m_body->op(Op::I32Shl);
    m_body->i32Const(sizeof(JSObjectWithButterfly));
    m_body->op(Op::I32Add);
    m_body->elseThen();
    m_body->i32Const((firstOutOfLineOffset - 2) * static_cast<int32_t>(sizeof(EncodedJSValue)));
    m_body->localGet(offsetLocal);
    m_body->i32Const(3);
    m_body->op(Op::I32Shl);
    m_body->op(Op::I32Sub);
    m_body->end();
    m_body->i32Store(OBJECT_OFFSETOF(KeyedSite, displacement));
    m_body->localGet(siteLocal);
    m_body->i32Const(reinterpret_cast<uintptr_t>(&table.epoch));
    m_body->i32Load(0);
    m_body->i32Store(OBJECT_OFFSETOF(KeyedSite, epoch));
    m_body->end();
    m_body->end();
}

// A site whose profile saw only int32 and contiguous butterflies within bounds (an obfuscated VM's
// stack, registers and operands), or only double ones (numeric code), reads the element inline,
// like JSC's baseline JIT for its array mode; anything else, and that site after a miss, calls the
// runtime's helper
void Compiler::emitGetByVal(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpGetByVal>();
    auto& profile = bytecode.metadata(codeBlock()).m_arrayProfile;
    KeyedSite* site = nextKeyedSite();
    ProfiledElements elements = profiledElements(profile, false);
    std::optional<JSType> typedArray = elements ? std::nullopt : profiledTypedArray(profile);
    bool inlineElement = elements || typedArray;
    bool keyed = !inlineElement && profiledKeys(profile);
    // The element in locals after the inline paths and the runtime's helper or the slow path
    std::optional<ResultScope> result;
    if (inlineElement || keyed)
        result.emplace(*this, bytecode.m_dst);
    if (inlineElement) {
        beginFastPaths();
        loadTag(bytecode.m_base);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        elementIndex(bytecode.m_property, m_b);
        m_body->op(Op::I32And);
        m_body->ifThen(Hint::Likely);
        loadPayload(bytecode.m_base);
        m_body->localSet(m_d);
    }
    if (typedArray)
        typedArrayElement(m_d, m_b, [&](JSType type) { typedArrayLoad(type, bytecode.m_dst); }, typedArray);
    if (elements) {
        m_body->localGet(m_d);
        m_body->i32Load8U(JSCell::indexingTypeAndMiscOffset());
        m_body->i32Const(IndexingShapeMask);
        m_body->op(Op::I32And);
        m_body->localSet(m_t1);
    }
    // The element's address in m_c when the index is within the public length
    auto withinLength = [&](const auto& emitElement) {
        m_body->localGet(m_b);
        m_body->localGet(m_d);
        m_body->i32Load(JSObject::butterflyOffset());
        m_body->localTee(m_t2);
        m_body->i32Const(Butterfly::offsetOfPublicLength());
        m_body->op(Op::I32Add);
        m_body->i32Load(0);
        m_body->op(Op::I32LtU);
        m_body->ifThen(Hint::Likely);
        m_body->localGet(m_t2);
        m_body->localGet(m_b);
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Add);
        m_body->localSet(m_c);
        emitElement();
        m_body->end();
    };
    if (elements.contiguous) {
        m_body->localGet(m_t1);
        m_body->i32Const(Int32Shape);
        m_body->op(Op::I32Eq);
        m_body->localGet(m_t1);
        m_body->i32Const(ContiguousShape);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32Or);
        m_body->ifThen(Hint::Likely);
        withinLength([&] {
            // Not a hole
            m_body->localGet(m_c);
            m_body->i32Load(TagOffset);
            m_body->localTee(m_a);
            m_body->i32Const(emptyTag);
            m_body->op(Op::I32Ne);
            m_body->ifThen(Hint::Likely);
            m_body->localGet(m_c);
            m_body->i32Load(PayloadOffset);
            m_body->localSet(m_e);
            storeTagAndPayload(bytecode.m_dst, m_a, m_e);
            fastPathDone();
            m_body->end();
        });
        m_body->end();
    }
    if (elements.doubles) {
        m_body->localGet(m_t1);
        m_body->i32Const(DoubleShape);
        m_body->op(Op::I32Eq);
        m_body->ifThen(Hint::Likely);
        withinLength([&] {
            // Not a hole (NaN): the double as the interpreter stores it (also one of an int32's
            // value; making that an int32 cost more than later int32 paths saved), which the
            // register cache does not keep
            m_body->localGet(m_c);
            m_body->f64Load(0);
            m_body->localTee(m_x);
            m_body->localGet(m_x);
            m_body->op(Op::F64Eq);
            m_body->ifThen(Hint::Likely);
            storeDouble(bytecode.m_dst, m_x);
            fastPathDone();
            m_body->end();
        });
        m_body->end();
    }
    if (inlineElement) {
        m_body->end();
        m_body->localGet(m_next);
        m_body->op(Op::I32Eqz);
        m_body->ifThen(Hint::Unlikely);
    }
    // The site's own data property of the last base and key (KeyedSite), else the helper, which
    // fills it
    if (keyed) {
        beginFastPaths();
        loadTag(bytecode.m_base);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        loadTag(bytecode.m_property);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
        m_body->ifThen(Hint::Likely);
        loadPayload(bytecode.m_base);
        m_body->localSet(m_d);
        contextAddress(site);
        m_body->localSet(m_t1);
        keyedSiteMatches(m_d, bytecode.m_property, m_t1);
        m_body->ifThen(Hint::Likely);
        keyedSiteAddress(m_d, m_t1, m_c);
        m_body->localGet(m_c);
        m_body->i32Load(TagOffset);
        m_body->localSet(m_a);
        m_body->localGet(m_c);
        m_body->i32Load(PayloadOffset);
        m_body->localSet(m_b);
        storeTagAndPayload(bytecode.m_dst, m_a, m_b);
        fastPathDone();
        m_body->end();
        m_body->end();
        m_body->localGet(m_next);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
    }
    loadTag(bytecode.m_base);
    loadPayload(bytecode.m_base);
    loadTag(bytecode.m_property);
    loadPayload(bytecode.m_property);
    registerAddress(bytecode.m_dst);
    pushContext();
    pushFrame();
    m_body->i32Const(CallSiteIndex(BytecodeIndex(instruction.offset())).bits());
    if (keyed)
        contextAddress(site);
    else
        m_body->i32Const(0);
    callHelper(Helper::GetByVal);
    m_body->localSet(m_next);
    endFastPaths(getByValFromCompiledCode, instruction, false);
    if (inlineElement || keyed) {
        resultFromMemory();
        m_body->end();
    }
}

// (base tag, base payload, property tag, property payload, destination address, context, frame,
// call site bits, KeyedSite or 0) -> 1 when done
void Compiler::emitGetByValFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    m_helperContext = 5;
    emitFastPathFunction(parameters, [&] {
        getByValFastPaths(Operand::at(4), Operand::value(0, 1), Operand::value(2, 3), 6, 7, 8);
    });
}

void Compiler::getByValFastPaths(const Operand& dst, const Operand& base, const Operand& property, uint32_t frameLocal, uint32_t bitsLocal, uint32_t siteLocal)
{
    auto shapeIs = [&](int32_t shape) {
        m_body->localGet(m_t1);
        m_body->i32Const(shape);
        m_body->op(Op::I32Eq);
    };
    auto below = [&](ptrdiff_t lengthOffset) {
        m_body->localGet(m_b);
        m_body->localGet(m_t2);
        m_body->i32Const(lengthOffset);
        m_body->op(Op::I32Add);
        m_body->i32Load(0);
        m_body->op(Op::I32LtU);
    };
    auto element = [&](int32_t base) {
        m_body->localGet(m_t2);
        m_body->localGet(m_b);
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Add);
        if (base) {
            m_body->i32Const(base);
            m_body->op(Op::I32Add);
        }
        m_body->localSet(m_c);
    };
    auto storeUnlessHole = [&] {
        m_body->localGet(m_c);
        m_body->i32Load(TagOffset);
        m_body->localTee(m_a);
        m_body->i32Const(emptyTag);
        m_body->op(Op::I32Ne);
        m_body->ifThen();
        m_body->localGet(m_c);
        m_body->i32Load(PayloadOffset);
        m_body->localSet(m_e);
        storeTagAndPayload(dst, m_a, m_e);
        fastPathDone();
        m_body->end();
    };
    loadTag(base);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    elementIndex(property, m_b);
    m_body->op(Op::I32And);
    m_body->ifThen();
    {
        loadPayload(base);
        m_body->localTee(m_d);
        m_body->i32Load8U(JSCell::indexingTypeAndMiscOffset());
        m_body->i32Const(IndexingShapeMask);
        m_body->op(Op::I32And);
        m_body->localSet(m_t1);
        m_body->localGet(m_d);
        m_body->i32Load(JSObject::butterflyOffset());
        m_body->localSet(m_t2);

        // The shape first: without one there may be no butterfly
        shapeIs(Int32Shape);
        shapeIs(ContiguousShape);
        m_body->op(Op::I32Or);
        m_body->ifThen();
        below(Butterfly::offsetOfPublicLength());
        m_body->ifThen();
        element(0);
        storeUnlessHole();
        m_body->end();
        m_body->end();

        // A hole of a double butterfly is NaN
        shapeIs(DoubleShape);
        m_body->ifThen();
        below(Butterfly::offsetOfPublicLength());
        m_body->ifThen();
        element(0);
        m_body->localGet(m_c);
        m_body->f64Load(0);
        m_body->localTee(m_x);
        m_body->localGet(m_x);
        m_body->op(Op::F64Eq);
        m_body->ifThen();
        storeDouble(dst, m_x);
        fastPathDone();
        m_body->end();
        m_body->end();
        m_body->end();

        m_body->localGet(m_t1);
        m_body->i32Const(ArrayStorageShape);
        m_body->op(Op::I32Sub);
        m_body->i32Const(SlowPutArrayStorageShape - ArrayStorageShape);
        m_body->op(Op::I32LeU);
        m_body->ifThen();
        below(Butterfly::offsetOfVectorLength());
        m_body->ifThen();
        element(ArrayStorage::vectorOffset());
        storeUnlessHole();
        m_body->end();
        m_body->end();

        // A hole of an array of an original structure of this realm, or an index beyond its
        // length, reads undefined while the realm's watchpoint says that no prototype of its
        // chain (Array.prototype, Object.prototype) has an indexed property and the realm is not
        // having a bad time: there the interpreter's slow path (JSObject::get) finds nothing. A
        // negative index is a name, which goes to C++.
        m_body->localGet(m_next);
        m_body->op(Op::I32Eqz);
        m_body->localGet(m_b);
        m_body->i32Const(0);
        m_body->op(Op::I32GeS);
        m_body->op(Op::I32And);
        m_body->localGet(m_t1);
        m_body->i32Const(Int32Shape);
        m_body->op(Op::I32Sub);
        m_body->i32Const(ContiguousShape - Int32Shape);
        m_body->op(Op::I32LeU);
        m_body->op(Op::I32And);
        m_body->ifThen();
        {
            m_body->localGet(m_d);
            m_body->i32Load(JSCell::structureIDOffset());
            m_body->localSet(m_e);
            m_body->i32Const(0);
            for (IndexingType type : { ArrayWithInt32, ArrayWithDouble, ArrayWithContiguous, CopyOnWriteArrayWithInt32, CopyOnWriteArrayWithDouble, CopyOnWriteArrayWithContiguous }) {
                m_body->localGet(m_e);
                contextField(OBJECT_OFFSETOF(Context, originalArrayStructures) + arrayIndexFromIndexingType(type) * sizeof(StructureID));
                m_body->op(Op::I32Eq);
                m_body->op(Op::I32Or);
            }
            for (ptrdiff_t watchpoint : { OBJECT_OFFSETOF(Context, arrayPrototypeChainIsSane), OBJECT_OFFSETOF(Context, havingABadTime) }) {
                contextField(watchpoint);
                m_body->i32Load8U(WatchpointSet::offsetOfState());
                m_body->i32Const(IsInvalidated);
                m_body->op(Op::I32Ne);
                m_body->op(Op::I32And);
            }
            m_body->ifThen();
            m_body->i32Const(JSValue::UndefinedTag);
            m_body->localSet(m_a);
            m_body->i32Const(0);
            m_body->localSet(m_e);
            storeTagAndPayload(dst, m_a, m_e);
            fastPathDone();
            m_body->end();
        }
        m_body->end();

        // A character of a string or a substring within its length, like the interpreter's slow
        // path: the VM's string of a character up to 0xFF (all made when the VM starts), others
        // and other ropes in C++ (an obfuscated script reads its encoded program like this)
        cellType(m_d);
        m_body->i32Const(StringType);
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        m_body->block();
        {
            stringCharacters(m_d, m_a, m_c, m_e);
            m_body->localGet(m_b);
            m_body->localGet(m_c);
            m_body->op(Op::I32GeU);
            m_body->brIf(0);
            m_body->localGet(m_e);
            m_body->ifThen(ValueType::I32);
            m_body->localGet(m_a);
            m_body->localGet(m_b);
            m_body->op(Op::I32Add);
            m_body->i32Load8U(0);
            m_body->elseThen();
            m_body->localGet(m_a);
            m_body->localGet(m_b);
            m_body->i32Const(1);
            m_body->op(Op::I32Shl);
            m_body->op(Op::I32Add);
            m_body->i32Load16U(0);
            m_body->end();
            m_body->localTee(m_c);
            m_body->i32Const(maxSingleCharacterString);
            m_body->op(Op::I32GtU);
            m_body->brIf(0);
            m_body->localGet(m_c);
            m_body->i32Const(2);
            m_body->op(Op::I32Shl);
            m_body->i32Load(reinterpret_cast<uintptr_t>(m_vm.smallStrings.singleCharacterStrings()));
            m_body->localSet(m_c);
            storeCell(dst, m_c);
            fastPathDone();
        }
        m_body->end();
        m_body->end();

        // Typed arrays like the interpreter, also a Uint32 above 2^31 (a double) and Float32
        typedArrayElement(m_d, m_b, [&](JSType type) { typedArrayLoad(type, dst); });

        directArgumentsElement(dst);
        scopedArgumentsElement(dst);
    }
    m_body->end();

    // A string key: the VM's megamorphic cache (emitKeyedLoadFunction) for the object in m_d
    // A getter gets the object in m_d as `this` (never the String.prototype of a primitive)
    auto keyedLoad = [&](bool callsGetters) {
        m_body->localGet(m_d);
        loadPayload(property);
        if (callsGetters)
            m_body->localGet(frameLocal);
        else
            m_body->i32Const(0);
        pushContext();
        m_body->localGet(bitsLocal);
        // The site's cache holds properties of the base itself, never String.prototype's
        if (callsGetters)
            m_body->localGet(siteLocal);
        else
            m_body->i32Const(0);
        callHelper(Helper::KeyedLoad);
        m_body->localTee(m_c);
        m_body->ifThen();
        m_body->localGet(m_c);
        m_body->i32Load(TagOffset);
        m_body->localSet(m_a);
        m_body->localGet(m_c);
        m_body->i32Load(PayloadOffset);
        m_body->localSet(m_b);
        storeTagAndPayload(dst, m_a, m_b);
        fastPathDone();
        m_body->end();
    };
    loadTag(base);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    loadTag(property);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32And);
    m_body->ifThen();
    loadPayload(base);
    m_body->localSet(m_d);
    cellType(m_d);
    m_body->i32Const(StringType);
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    {
        // A primitive string (an obfuscated script's s[name] of string methods): its `length` (the
        // atom as the key, which C++ makes of a key with its text), else the entry of its realm's
        // String.prototype, where the interpreter looks up any other name but an index (C++
        // makes no entry for those; a getter would get the string as this, so C++ calls it)
        loadPayload(property);
        m_body->localSet(m_a);
        cellType(m_a);
        m_body->i32Const(StringType);
        m_body->op(Op::I32Eq);
        m_body->localGet(m_a);
        m_body->i32Load(JSString::offsetOfValue());
        m_body->i32Const(reinterpret_cast<uintptr_t>(m_vm.propertyNames->length.impl()));
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
        m_body->ifThen();
        {
            m_body->localGet(m_d);
            m_body->i32Load(JSString::offsetOfValue());
            m_body->localTee(m_g);
            m_body->i32Const(JSString::isRopeInPointer);
            m_body->op(Op::I32And);
            m_body->ifThen(ValueType::I32);
            m_body->localGet(m_d);
            m_body->i32Load(JSRopeString::offsetOfLength());
            m_body->elseThen();
            m_body->localGet(m_g);
            m_body->i32Load(StringImpl::lengthMemoryOffset());
            m_body->end();
            m_body->localSet(m_c);
            storeInt32(dst, m_c);
            fastPathDone();
        }
        m_body->elseThen();
        contextField(OBJECT_OFFSETOF(Context, stringPrototype));
        m_body->localSet(m_d);
        keyedLoad(false);
        m_body->end();
    }
    m_body->elseThen();
    {
        // `length` of a JSArray with a butterfly (an obfuscated VM's a["length"]): its own
        // property, which no accessor can replace, is the public length, unless above INT32_MAX
        loadPayload(property);
        m_body->localSet(m_a);
        cellType(m_a);
        m_body->i32Const(StringType);
        m_body->op(Op::I32Eq);
        m_body->localGet(m_a);
        m_body->i32Load(JSString::offsetOfValue());
        m_body->i32Const(reinterpret_cast<uintptr_t>(m_vm.propertyNames->length.impl()));
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
        m_body->localGet(m_d);
        m_body->i32Load8U(JSCell::indexingTypeAndMiscOffset());
        m_body->localTee(m_t1);
        m_body->i32Const(IsArray);
        m_body->op(Op::I32And);
        m_body->op(Op::I32And);
        m_body->localGet(m_t1);
        m_body->i32Const(IndexingShapeMask);
        m_body->op(Op::I32And);
        m_body->i32Const(0);
        m_body->op(Op::I32Ne);
        m_body->op(Op::I32And);
        m_body->ifThen();
        m_body->localGet(m_d);
        m_body->i32Load(JSObject::butterflyOffset());
        m_body->i32Const(Butterfly::offsetOfPublicLength());
        m_body->op(Op::I32Add);
        m_body->i32Load(0);
        m_body->localTee(m_c);
        m_body->i32Const(0);
        m_body->op(Op::I32GeS);
        m_body->ifThen();
        storeInt32(dst, m_c);
        fastPathDone();
        m_body->end();
        m_body->end();
        m_body->localGet(m_next);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        keyedLoad(true);
        m_body->end();
    }
    m_body->end();
    m_body->end();
}

// Like JSC's IndexedDirectArgumentsLoad: an argument of a sloppy function without a closure over its
// parameters is in the object itself while none was deleted or redefined
void Compiler::directArgumentsElement(const Operand& dst)
{
    m_body->localGet(m_next);
    m_body->op(Op::I32Eqz);
    cellType(m_d);
    m_body->i32Const(DirectArgumentsType);
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32And);
    m_body->ifThen(Hint::Unlikely);
    m_body->localGet(m_d);
    m_body->i32Load(DirectArguments::offsetOfMappedArguments());
    m_body->op(Op::I32Eqz);
    m_body->localGet(m_b);
    m_body->localGet(m_d);
    m_body->i32Load(DirectArguments::offsetOfLength());
    m_body->op(Op::I32LtU);
    m_body->op(Op::I32And);
    m_body->ifThen();
    m_body->localGet(m_d);
    m_body->localGet(m_b);
    m_body->i32Const(3);
    m_body->op(Op::I32Shl);
    m_body->op(Op::I32Add);
    m_body->i32Const(DirectArguments::storageOffset());
    m_body->op(Op::I32Add);
    m_body->localTee(m_c);
    m_body->i32Load(TagOffset);
    m_body->localSet(m_a);
    m_body->localGet(m_c);
    m_body->i32Load(PayloadOffset);
    m_body->localSet(m_e);
    storeTagAndPayload(dst, m_a, m_e);
    fastPathDone();
    m_body->end();
    m_body->end();
}

// Like JSC's IndexedScopedArgumentsLoad: an argument a sloppy function's closure captured lives in
// its scope (ScopedArgumentsTable names the variable), the arguments beyond its parameters in the
// object's overflow storage. An argument that is unmapped (deleted, or defined as an accessor or
// read-only: the table's entry invalid, the storage's slot empty) and indexes beyond the length
// take C++, which also reads the object's own indexed properties.
void Compiler::scopedArgumentsElement(const Operand& dst)
{
    static_assert(sizeof(ScopeOffset) == sizeof(uint32_t));
    m_body->localGet(m_next);
    m_body->op(Op::I32Eqz);
    cellType(m_d);
    m_body->i32Const(ScopedArgumentsType);
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32And);
    m_body->ifThen(Hint::Unlikely);
    m_body->localGet(m_d);
    m_body->i32Load8U(ScopedArguments::offsetOfOverrodeThings());
    m_body->op(Op::I32Eqz);
    m_body->localGet(m_b);
    m_body->localGet(m_d);
    m_body->i32Load(ScopedArguments::offsetOfTotalLength());
    m_body->op(Op::I32LtU);
    m_body->op(Op::I32And);
    m_body->ifThen();
    {
        m_body->localGet(m_d);
        m_body->i32Load(ScopedArguments::offsetOfTable());
        m_body->localTee(m_t1);
        m_body->i32Load(ScopedArgumentsTable::offsetOfLength());
        m_body->localSet(m_t2);
        m_body->localGet(m_b);
        m_body->localGet(m_t2);
        m_body->op(Op::I32LtU);
        m_body->ifThen();
        {
            // A parameter: its variable in the scope, unless unmapped
            m_body->localGet(m_t1);
            m_body->i32Load(ScopedArgumentsTable::offsetOfArguments());
            m_body->localGet(m_b);
            m_body->i32Const(2);
            m_body->op(Op::I32Shl);
            m_body->op(Op::I32Add);
            m_body->i32Load(0);
            m_body->localTee(m_c);
            m_body->i32Const(static_cast<int32_t>(ScopeOffset::invalidOffset));
            m_body->op(Op::I32Ne);
            m_body->ifThen();
            m_body->localGet(m_d);
            m_body->i32Load(ScopedArguments::offsetOfScope());
            m_body->localGet(m_c);
            m_body->i32Const(3);
            m_body->op(Op::I32Shl);
            m_body->op(Op::I32Add);
            m_body->i32Const(JSLexicalEnvironment::offsetOfVariables());
            m_body->op(Op::I32Add);
            m_body->localSet(m_c);
            m_body->end();
        }
        m_body->elseThen();
        {
            // Beyond the parameters: the overflow storage, unless deleted (empty)
            m_body->localGet(m_d);
            m_body->i32Load(ScopedArguments::offsetOfStorage());
            m_body->localGet(m_b);
            m_body->localGet(m_t2);
            m_body->op(Op::I32Sub);
            m_body->i32Const(3);
            m_body->op(Op::I32Shl);
            m_body->op(Op::I32Add);
            m_body->localSet(m_c);
        }
        m_body->end();
        // m_c is the value's address, or the invalid offset
        m_body->localGet(m_c);
        m_body->i32Const(static_cast<int32_t>(ScopeOffset::invalidOffset));
        m_body->op(Op::I32Ne);
        m_body->ifThen();
        m_body->localGet(m_c);
        m_body->i32Load(TagOffset);
        m_body->localTee(m_a);
        m_body->i32Const(emptyTag);
        m_body->op(Op::I32Ne);
        m_body->ifThen();
        m_body->localGet(m_c);
        m_body->i32Load(PayloadOffset);
        m_body->localSet(m_e);
        storeTagAndPayload(dst, m_a, m_e);
        fastPathDone();
        m_body->end();
        m_body->end();
    }
    m_body->end();
    m_body->end();
}

// The element of a typed array of the type (its address on the stack) into dst, like the
// interpreter reads it
void Compiler::typedArrayLoad(JSType type, const Operand& dst)
{
    switch (type) {
    case Int8ArrayType: m_body->i32Load8S(0); break;
    case Uint8ArrayType: case Uint8ClampedArrayType: m_body->i32Load8U(0); break;
    case Int16ArrayType: m_body->i32Load16S(0); break;
    case Uint16ArrayType: m_body->i32Load16U(0); break;
    case Int32ArrayType: case Uint32ArrayType: m_body->i32Load(0); break;
    case Float32ArrayType:
        m_body->f32Load(0);
        m_body->op(Op::F64PromoteF32);
        break;
    case Float64ArrayType: m_body->f64Load(0); break;
    default: RELEASE_ASSERT_NOT_REACHED();
    }
    if (type == Float32ArrayType || type == Float64ArrayType) {
        // A NaN of other bits could look like a tag
        m_body->localTee(m_x);
        m_body->f64Const(PNaN);
        m_body->localGet(m_x);
        m_body->localGet(m_x);
        m_body->op(Op::F64Eq);
        m_body->select();
        m_body->localSet(m_x);
        storeDouble(dst, m_x);
        return;
    }
    m_body->localSet(m_c);
    if (type == Uint32ArrayType) {
        m_body->localGet(m_c);
        m_body->i32Const(0);
        m_body->op(Op::I32LtS);
        m_body->ifThen();
        m_body->localGet(m_c);
        m_body->op(Op::F64ConvertI32U);
        m_body->localSet(m_x);
        storeDouble(dst, m_x);
        m_body->elseThen();
        storeInt32(dst, m_c);
        m_body->end();
        return;
    }
    storeInt32(dst, m_c);
}

// A number into the element of a typed array of the type (its address on the stack), converted
// like the interpreter does: the number as f64 in m_x, its ToInt32 in m_e and whether that
// converted in m_c. Leaves the enclosing block without storing when the type needs the int32 and
// it did not convert.
void Compiler::typedArrayStore(JSType type)
{
    m_body->localSet(m_t2);
    switch (type) {
    case Float32ArrayType:
        m_body->localGet(m_t2);
        m_body->localGet(m_x);
        m_body->op(Op::F32DemoteF64);
        m_body->f32Store(0);
        return;
    case Float64ArrayType:
        m_body->localGet(m_t2);
        m_body->localGet(m_x);
        m_body->f64Store(0);
        return;
    case Uint8ClampedArrayType:
        m_body->localGet(m_t2);
        m_body->localGet(m_x);
        m_body->op(Op::F64Nearest);
        m_body->prefixedOp(Op::I32TruncSatF64U);
        m_body->localTee(m_e);
        m_body->i32Const(255);
        m_body->localGet(m_e);
        m_body->i32Const(255);
        m_body->op(Op::I32LeU);
        m_body->select();
        m_body->i32Store8(0);
        return;
    default:
        break;
    }
    // The other conversions need the int32, else the slow path
    m_body->localGet(m_c);
    m_body->op(Op::I32Eqz);
    m_body->brIf(0);
    m_body->localGet(m_t2);
    m_body->localGet(m_e);
    switch (type) {
    case Int8ArrayType: case Uint8ArrayType: m_body->i32Store8(0); break;
    case Int16ArrayType: case Uint16ArrayType: m_body->i32Store16(0); break;
    case Int32ArrayType: case Uint32ArrayType: m_body->i32Store(0); break;
    default: RELEASE_ASSERT_NOT_REACHED();
    }
}

// For an element of a typed array (not Float16, BigInt or resizable) at an index within its
// length: `access(type)` with the element's address pushed, then the fast path is done. Uses m_t1.
template<typename Access>
void Compiler::typedArrayElement(uint32_t viewLocal, uint32_t indexLocal, const Access& access, std::optional<JSType> only)
{
    cellType(viewLocal);
    m_body->i32Const(FirstTypedArrayType);
    m_body->op(Op::I32Sub);
    m_body->localTee(m_t1);
    if (only) {
        m_body->i32Const(*only - FirstTypedArrayType);
        m_body->op(Op::I32Eq);
    } else {
        m_body->i32Const(NumberOfTypedArrayTypesExcludingBigIntArraysAndDataView);
        m_body->op(Op::I32LtU);
    }
    m_body->ifThen();
    m_body->localGet(viewLocal);
    m_body->i32Load8U(JSArrayBufferView::offsetOfMode());
    m_body->i32Const(isResizableOrGrowableSharedMode);
    m_body->op(Op::I32And);
    m_body->op(Op::I32Eqz);
    m_body->localGet(indexLocal);
    m_body->localGet(viewLocal);
    m_body->i32Load(JSArrayBufferView::offsetOfLength());
    m_body->op(Op::I32LtU);
    m_body->op(Op::I32And);
    m_body->ifThen();
    static constexpr JSType types[] = { Uint8ArrayType, Int32ArrayType, Float64ArrayType, Uint32ArrayType, Float32ArrayType, Int8ArrayType,
        Uint8ClampedArrayType, Int16ArrayType, Uint16ArrayType };
    for (JSType type : types) {
        if (only && type != *only)
            continue;
        if (only)
            m_body->block();
        else {
            m_body->localGet(m_t1);
            m_body->i32Const(type - FirstTypedArrayType);
            m_body->op(Op::I32Eq);
            m_body->ifThen();
        }
        m_body->localGet(viewLocal);
        m_body->i32Load(JSArrayBufferView::offsetOfVector());
        m_body->localGet(indexLocal);
        m_body->i32Const(WTF::fastLog2(static_cast<unsigned>(elementSize(typedArrayType(type)))));
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Add);
        access(type);
        fastPathDone();
        m_body->end();
    }
    m_body->end();
    m_body->end();
}

// Like the interpreter: an int32 index into an int32 (an int32 value), double (a number, not
// NaN) or contiguous butterfly that is not copy on write, within its vector (growing the public
// length) ; the write barrier first
// Like reads: a site whose profile saw only int32 and contiguous butterflies within bounds writes
// an element within the public length inline (into an int32 one an int32 value), with the write
// barrier; one that saw only double butterflies a number but NaN; anything else, and that site
// after a miss, calls the runtime's helper
void Compiler::emitPutByVal(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpPutByVal>();
    auto& profile = bytecode.metadata(codeBlock()).m_arrayProfile;
    KeyedSite* site = nextKeyedSite();
    ProfiledElements elements = profiledElements(profile, true);
    std::optional<JSType> typedArray = elements ? std::nullopt : profiledTypedArray(profile);
    bool inlineElement = elements || typedArray;
    bool keyed = !inlineElement && profiledKeys(profile);
    if (inlineElement) {
        beginFastPaths();
        loadTag(bytecode.m_base);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        elementIndex(bytecode.m_property, m_b);
        m_body->op(Op::I32And);
        m_body->ifThen(Hint::Likely);
        loadPayload(bytecode.m_base);
        m_body->localSet(m_d);
    }
    if (typedArray) {
        // A number at an int32 index of a typed array of the site's type: no cell, no write barrier
        loadTag(bytecode.m_value);
        m_body->localSet(m_a);
        isNumberTag(m_a);
        m_body->ifThen(Hint::Likely);
        toInt32(bytecode.m_value, m_a, m_e, m_x);
        m_body->localSet(m_c);
        typedArrayElement(m_d, m_b, [&](JSType type) { typedArrayStore(type); }, typedArray);
        m_body->end();
    }
    if (elements) {
        m_body->localGet(m_d);
        m_body->i32Load8U(JSCell::indexingTypeAndMiscOffset());
        m_body->i32Const(IndexingShapeMask | CopyOnWrite);
        m_body->op(Op::I32And);
        m_body->localSet(m_t1);
    }
    if (elements.contiguous) {
        // An int32 butterfly and an int32 value, or a contiguous one; not copy-on-write
        m_body->localGet(m_t1);
        m_body->i32Const(Int32Shape);
        m_body->op(Op::I32Eq);
        loadTag(bytecode.m_value);
        m_body->i32Const(int32Tag);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
        m_body->localGet(m_t1);
        m_body->i32Const(ContiguousShape);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32Or);
        m_body->ifThen(Hint::Likely);
        {
            m_body->localGet(m_b);
            m_body->localGet(m_d);
            m_body->i32Load(JSObject::butterflyOffset());
            m_body->localTee(m_t2);
            m_body->i32Const(Butterfly::offsetOfPublicLength());
            m_body->op(Op::I32Add);
            m_body->i32Load(0);
            m_body->op(Op::I32LtU);
            m_body->ifThen(Hint::Likely);
            {
                writeBarrierOnOperands(bytecode.m_base, bytecode.m_value);
                m_body->localGet(m_t2);
                m_body->localGet(m_b);
                m_body->i32Const(3);
                m_body->op(Op::I32Shl);
                m_body->op(Op::I32Add);
                m_body->localTee(m_c);
                loadTag(bytecode.m_value);
                m_body->i32Store(TagOffset);
                m_body->localGet(m_c);
                loadPayload(bytecode.m_value);
                m_body->i32Store(PayloadOffset);
                fastPathDone();
            }
            m_body->end();
        }
        m_body->end();
    }
    if (elements.doubles) {
        // A double butterfly, not copy-on-write, and a number that is no NaN (its hole): an int32
        // as a double. No cell, so no write barrier.
        m_body->localGet(m_t1);
        m_body->i32Const(DoubleShape);
        m_body->op(Op::I32Eq);
        m_body->ifThen(Hint::Likely);
        {
            loadTag(bytecode.m_value);
            m_body->localSet(m_a);
            loadNumber(bytecode.m_value, m_a);
            m_body->localTee(m_x);
            m_body->localGet(m_x);
            m_body->op(Op::F64Eq);
            isNumberTag(m_a);
            m_body->op(Op::I32And);
            m_body->localGet(m_b);
            m_body->localGet(m_d);
            m_body->i32Load(JSObject::butterflyOffset());
            m_body->localTee(m_t2);
            m_body->i32Const(Butterfly::offsetOfPublicLength());
            m_body->op(Op::I32Add);
            m_body->i32Load(0);
            m_body->op(Op::I32LtU);
            m_body->op(Op::I32And);
            m_body->ifThen(Hint::Likely);
            m_body->localGet(m_t2);
            m_body->localGet(m_b);
            m_body->i32Const(3);
            m_body->op(Op::I32Shl);
            m_body->op(Op::I32Add);
            m_body->localGet(m_x);
            m_body->f64Store(0);
            fastPathDone();
            m_body->end();
        }
        m_body->end();
    }
    if (inlineElement) {
        m_body->end();
        m_body->localGet(m_next);
        m_body->op(Op::I32Eqz);
        m_body->ifThen(Hint::Unlikely);
    }
    // A replacement of the site's own data property of the last base and key (KeyedSite), else
    // the helper, which fills it
    if (keyed) {
        beginFastPaths();
        loadTag(bytecode.m_base);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        loadTag(bytecode.m_property);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
        m_body->ifThen(Hint::Likely);
        loadPayload(bytecode.m_base);
        m_body->localSet(m_d);
        contextAddress(site);
        m_body->localSet(m_t1);
        keyedSiteMatches(m_d, bytecode.m_property, m_t1);
        m_body->ifThen(Hint::Likely);
        writeBarrierOnOperands(bytecode.m_base, bytecode.m_value);
        keyedSiteAddress(m_d, m_t1, m_c);
        m_body->localGet(m_c);
        loadTag(bytecode.m_value);
        m_body->i32Store(TagOffset);
        m_body->localGet(m_c);
        loadPayload(bytecode.m_value);
        m_body->i32Store(PayloadOffset);
        fastPathDone();
        m_body->end();
        m_body->end();
        m_body->localGet(m_next);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
    }
    pushFrame();
    loadTag(bytecode.m_base);
    loadPayload(bytecode.m_base);
    loadTag(bytecode.m_property);
    loadPayload(bytecode.m_property);
    loadTag(bytecode.m_value);
    loadPayload(bytecode.m_value);
    if (keyed)
        contextAddress(site);
    else
        m_body->i32Const(0);
    callHelper(Helper::PutByVal);
    m_body->localSet(m_next);
    endFastPaths(putByValFromCompiledCode, instruction);
    if (keyed)
        m_body->end();
    if (inlineElement)
        m_body->end();
}

// (frame, base tag and payload, property tag and payload, value tag and payload, KeyedSite or 0)
// -> 1 when done
void Compiler::emitPutByValFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    emitFastPathFunction(parameters, [&] {
        putByValFastPaths(Operand::value(1, 2), Operand::value(3, 4), Operand::value(5, 6), 7);
    });
}

void Compiler::putByValFastPaths(const Operand& base, const Operand& property, const Operand& value, uint32_t siteLocal)
{
    auto shapeIs = [&](int32_t shape) {
        m_body->localGet(m_t1);
        m_body->i32Const(shape);
        m_body->op(Op::I32Eq);
    };
    auto length = [&](ptrdiff_t offset) {
        m_body->localGet(m_t2);
        m_body->i32Const(offset);
        m_body->op(Op::I32Add);
    };
    writeBarrierOnOperands(base, value);
    loadTag(base);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    elementIndex(property, m_b);
    m_body->op(Op::I32And);
    m_body->ifThen();
    {
        loadPayload(base);
        m_body->localTee(m_d);
        m_body->i32Load8U(JSCell::indexingTypeAndMiscOffset());
        m_body->localTee(m_t1);
        m_body->i32Const(CopyOnWrite);
        m_body->op(Op::I32And);
        m_body->op(Op::I32Eqz);
        m_body->localGet(m_t1);
        m_body->i32Const(IndexingShapeMask);
        m_body->op(Op::I32And);
        m_body->localSet(m_t1);
        loadTag(value);
        m_body->localSet(m_a);
        loadNumber(value, m_a);
        m_body->localSet(m_x);
        // The value fits the shape
        shapeIs(Int32Shape);
        m_body->localGet(m_a);
        m_body->i32Const(int32Tag);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
        shapeIs(DoubleShape);
        isNumberTag(m_a);
        m_body->op(Op::I32And);
        m_body->localGet(m_x);
        m_body->localGet(m_x);
        m_body->op(Op::F64Eq);
        m_body->op(Op::I32And);
        m_body->op(Op::I32Or);
        shapeIs(ContiguousShape);
        m_body->op(Op::I32Or);
        m_body->op(Op::I32And);
        m_body->localSet(m_e);
        m_body->localGet(m_e);
        m_body->ifThen();
        {
            m_body->localGet(m_d);
            m_body->i32Load(JSObject::butterflyOffset());
            m_body->localSet(m_t2);
            m_body->localGet(m_b);
            length(Butterfly::offsetOfPublicLength());
            m_body->i32Load(0);
            m_body->op(Op::I32GeU);
            m_body->ifThen();
            {
                // Past the public length but within the vector: the length grows
                m_body->localGet(m_b);
                length(Butterfly::offsetOfVectorLength());
                m_body->i32Load(0);
                m_body->op(Op::I32LtU);
                m_body->localTee(m_e);
                m_body->ifThen();
                length(Butterfly::offsetOfPublicLength());
                m_body->localGet(m_b);
                m_body->i32Const(1);
                m_body->op(Op::I32Add);
                m_body->i32Store(0);
                m_body->end();
            }
            m_body->end();
            m_body->localGet(m_e);
            m_body->ifThen();
            {
                m_body->localGet(m_t2);
                m_body->localGet(m_b);
                m_body->i32Const(3);
                m_body->op(Op::I32Shl);
                m_body->op(Op::I32Add);
                m_body->localSet(m_c);
                shapeIs(DoubleShape);
                m_body->ifThen();
                m_body->localGet(m_c);
                m_body->localGet(m_x);
                m_body->f64Store(0);
                m_body->elseThen();
                m_body->localGet(m_c);
                m_body->localGet(m_a);
                m_body->i32Store(TagOffset);
                m_body->localGet(m_c);
                loadPayload(value);
                m_body->i32Store(PayloadOffset);
                m_body->end();
                fastPathDone();
            }
            m_body->end();
        }
        m_body->end();

        // A number into a typed array, converted like the interpreter does: ToInt32 (inline when
        // it converts), clamped and rounded to even for Uint8Clamped, rounded for Float32
        m_body->localGet(m_next);
        m_body->op(Op::I32Eqz);
        isNumberTag(m_a);
        m_body->op(Op::I32And);
        m_body->ifThen();
        toInt32(value, m_a, m_e, m_x);
        m_body->localSet(m_c);
        typedArrayElement(m_d, m_b, [&](JSType type) { typedArrayStore(type); });
        m_body->end();
    }
    m_body->end();

    // A string key: the VM's megamorphic cache (emitKeyedStoreFunction), the write barrier again
    // after a transition
    loadTag(base);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    loadTag(property);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32And);
    m_body->ifThen();
    pushFrame();
    loadPayload(base);
    m_body->localTee(m_d);
    loadPayload(property);
    loadTag(value);
    loadPayload(value);
    m_body->localGet(siteLocal);
    callHelper(Helper::KeyedStore);
    m_body->localTee(m_e);
    m_body->ifThen();
    m_body->localGet(m_e);
    m_body->i32Const(2);
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    writeBarrier(m_d);
    m_body->end();
    fastPathDone();
    m_body->end();
    m_body->end();
}

uint32_t Compiler::tagInto(VirtualRegister reg, uint32_t tagLocal)
{
    if (reg.isConstant())
        return tagLocal;
    // The register cache's local, which the instruction's later code may read (newCachedValue gives
    // no local it used to another value)
    if (!knownTag(reg)) {
        auto local = cachedValue(reg, true);
        if (!local)
            local = cacheOnRead(reg, true);
        if (local)
            return *local;
    }
    loadTag(reg);
    m_body->localSet(tagLocal);
    return tagLocal;
}

void Compiler::pushTag(VirtualRegister reg, uint32_t tagLocal)
{
    if (reg.isConstant())
        loadTag(reg);
    else
        m_body->localGet(tagLocal);
}

void Compiler::bothInt32(VirtualRegister lhs, uint32_t lhsTag, VirtualRegister rhs, uint32_t rhsTag)
{
    // The int32 tag has every bit set
    static_assert(int32Tag == -1);
    if (knownDouble(lhs) || knownDouble(rhs)) {
        m_body->i32Const(0);
        return;
    }
    unsigned unknown = 0;
    for (auto reg : { lhs, rhs }) {
        auto tag = knownTag(reg);
        if (!tag)
            ++unknown;
        else if (*tag != int32Tag) {
            m_body->i32Const(0);
            return;
        }
    }
    if (!unknown) {
        m_body->i32Const(1);
        return;
    }
    if (!knownTag(lhs))
        m_body->localGet(lhsTag);
    if (!knownTag(rhs))
        m_body->localGet(rhsTag);
    if (unknown == 2)
        m_body->op(Op::I32And);
    m_body->i32Const(int32Tag);
    m_body->op(Op::I32Eq);
}

std::optional<bool> Compiler::knownBothInt32(VirtualRegister lhs, VirtualRegister rhs)
{
    bool both = true;
    for (auto reg : { lhs, rhs }) {
        auto tag = knownTag(reg);
        if ((tag && *tag != int32Tag) || knownDouble(reg))
            return false;
        both = both && tag;
    }
    if (both)
        return true;
    return std::nullopt;
}

bool Compiler::bothNumbers(VirtualRegister lhs, uint32_t lhsTag, VirtualRegister rhs, uint32_t rhsTag)
{
    unsigned checks = 0;
    for (auto [reg, tagLocal] : { std::pair { lhs, lhsTag }, std::pair { rhs, rhsTag } }) {
        if (knownNumber(reg))
            continue;
        if (knownTag(reg))
            m_body->i32Const(0);
        else
            isNumberTag(tagLocal);
        if (++checks == 2)
            m_body->op(Op::I32And);
    }
    return checks;
}

void Compiler::pushNumber(VirtualRegister reg, uint32_t tagLocal)
{
    if (reg.isConstant()) {
        JSValue value = codeBlock()->getConstant(reg);
        if (value.isInt32()) {
            m_body->i32Const(value.asInt32());
            m_body->op(Op::F64ConvertI32S);
        } else
            m_body->f64Const(value.isNumber() ? value.asNumber() : 0);
        return;
    }
    if (auto local = knownDouble(reg)) {
        m_body->localGet(*local);
        return;
    }
    if (knownInt32(reg)) {
        loadPayload(reg);
        m_body->op(Op::F64ConvertI32S);
        return;
    }
    loadNumber(reg, tagLocal);
}

bool Compiler::profileSawDouble(const JSInstructionStream::Ref& instruction)
{
    auto* profile = codeBlock()->binaryArithProfileForPC(instruction.ptr());
    return profile && (profile->lhsObservedType().sawNumber() || profile->rhsObservedType().sawNumber());
}

bool Compiler::emitKnownDoubleArithmetic(VirtualRegister dst, VirtualRegister lhs, VirtualRegister rhs, uint8_t f64Op)
{
    if (!knownNumber(lhs) || !knownNumber(rhs) || !(knownNonInt32Number(lhs) || knownNonInt32Number(rhs)))
        return false;
    std::optional<uint32_t> local;
    storeDoubleOf(dst, [&] {
        pushNumber(lhs, noLocal);
        pushNumber(rhs, noLocal);
        m_body->op(f64Op);
        // After the operands' reads, so the pool gives none of their locals
        local = newDoubleLocal();
        if (local)
            m_body->localTee(*local);
    });
    if (local)
        keepDouble(dst, *local);
    return true;
}

void Compiler::jumpIf(unsigned targetOffset, unsigned fromBlock)
{
    unsigned target = m_frame->blockAt.get(targetOffset);
    if (target > fromBlock) {
        m_body->brIf(m_body->depth() - m_frame->blockDepth + target - fromBlock - 1);
        return;
    }
    m_body->ifThen();
    jumpTo(targetOffset, fromBlock);
    m_body->end();
}

void Compiler::callOutOfLine(const JSInstructionStream::Ref& instruction, VirtualRegister lhs, uint32_t lhsTag, VirtualRegister rhs, uint32_t rhsTag, std::optional<VirtualRegister> dst, Helper helper, bool reload)
{
    bool isJump = !dst;
    pushFrame();
    m_body->i32Const(instruction.offset());
    pushTag(lhs, lhsTag);
    loadPayload(lhs);
    pushTag(rhs, rhsTag);
    loadPayload(rhs);
    if (dst) {
        forgetRegister(*dst);
        m_body->i32Const(dst->offset());
    }
    pushContext();
    callHelper(helper, instruction->opcodeID());
    // A value's status is not 0 only after an exception
    if (isJump) {
        m_body->localTee(m_next);
        m_body->i32Const(outOfLineException);
        m_body->op(Op::I32Eq);
    }
    if (codeBlock()->handlerForBytecodeIndex(BytecodeIndex(instruction.offset()))) {
        m_body->ifThen(Hint::Unlikely);
        exceptionExit(instruction);
        m_body->end();
    } else
        exceptionOutIf();
    if (isJump)
        m_body->localGet(m_next);
    else if (reload)
        resultFromMemory();
}

void Compiler::stringCharacters(uint32_t stringLocal, uint32_t dataLocal, uint32_t lengthLocal, uint32_t is8BitLocal)
{
    static_assert(JSRopeString::is8BitInPointer == StringImpl::flagIs8Bit());
    m_body->localGet(stringLocal);
    m_body->i32Load(JSString::offsetOfValue());
    m_body->localTee(m_g);
    m_body->i32Const(JSString::isRopeInPointer);
    m_body->op(Op::I32And);
    m_body->ifThen();
    {
        // A substring: the characters of its base (no rope) from its offset
        m_body->localGet(m_g);
        m_body->i32Const(JSRopeString::isSubstringInPointer);
        m_body->op(Op::I32And);
        m_body->op(Op::I32Eqz);
        m_body->brIf(1);
        m_body->localGet(m_g);
        m_body->i32Const(JSRopeString::is8BitInPointer);
        m_body->op(Op::I32And);
        m_body->localSet(is8BitLocal);
        m_body->localGet(stringLocal);
        m_body->i32Load(JSRopeString::offsetOfLength());
        m_body->localSet(lengthLocal);
        m_body->localGet(stringLocal);
        m_body->i32Load(JSRopeString::offsetOfFiber1());
        m_body->i32Load(JSString::offsetOfValue());
        m_body->i32Load(StringImpl::dataOffset());
        m_body->localGet(stringLocal);
        m_body->i32Load(JSRopeString::offsetOfFiber2());
        m_body->localGet(is8BitLocal);
        m_body->op(Op::I32Eqz);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Add);
        m_body->localSet(dataLocal);
    }
    m_body->elseThen();
    {
        m_body->localGet(m_g);
        m_body->i32Load(StringImpl::lengthMemoryOffset());
        m_body->localSet(lengthLocal);
        m_body->localGet(m_g);
        m_body->i32Load(StringImpl::flagsOffset());
        m_body->i32Const(StringImpl::flagIs8Bit());
        m_body->op(Op::I32And);
        m_body->localSet(is8BitLocal);
        m_body->localGet(m_g);
        m_body->i32Load(StringImpl::dataOffset());
        m_body->localSet(dataLocal);
    }
    m_body->end();
}

// The characters of two strings of the same length (StringImpl data, from stringCharacters):
// two of the same width in i64 words from the end, then the bytes left one by one, an 8-bit one
// against a 16-bit one character by character. `result` emits the code for equal or unequal, which
// leaves the function. Clobbers the locals.
template<typename Result>
void Compiler::compareCharacters(uint32_t first, uint32_t firstIs8Bit, uint32_t second, uint32_t secondIs8Bit, uint32_t lengthLocal, const Result& result)
{
    // From the end down to 0 by `step` bytes while at least `step` are left: the loads at the
    // position of each string differ
    auto compareDown = [&](uint32_t step, const auto& differ) {
        m_body->block();
        m_body->loop();
        m_body->localGet(lengthLocal);
        m_body->i32Const(step);
        m_body->op(Op::I32LtU);
        m_body->brIf(1);
        m_body->localGet(lengthLocal);
        m_body->i32Const(step);
        m_body->op(Op::I32Sub);
        m_body->localSet(lengthLocal);
        differ();
        m_body->ifThen();
        result(false);
        m_body->end();
        m_body->br(0);
        m_body->end();
        m_body->end();
    };
    auto at = [&](uint32_t data, uint32_t shift) {
        m_body->localGet(data);
        m_body->localGet(lengthLocal);
        if (shift) {
            m_body->i32Const(shift);
            m_body->op(Op::I32Shl);
        }
        m_body->op(Op::I32Add);
    };
    m_body->localGet(firstIs8Bit);
    m_body->localGet(secondIs8Bit);
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    {
        // The same width: the length in bytes
        m_body->localGet(lengthLocal);
        m_body->localGet(firstIs8Bit);
        m_body->op(Op::I32Eqz);
        m_body->op(Op::I32Shl);
        m_body->localSet(lengthLocal);
        compareDown(8, [&] {
            at(first, 0);
            m_body->i64Load(0);
            at(second, 0);
            m_body->i64Load(0);
            m_body->op(Op::I64Ne);
        });
        compareDown(1, [&] {
            at(first, 0);
            m_body->i32Load8U(0);
            at(second, 0);
            m_body->i32Load8U(0);
            m_body->op(Op::I32Ne);
        });
        result(true);
    }
    m_body->end();
    // An 8-bit one against a 16-bit one: the 8-bit one first
    m_body->localGet(secondIs8Bit);
    m_body->ifThen();
    m_body->localGet(first);
    m_body->localGet(second);
    m_body->localSet(first);
    m_body->localSet(second);
    m_body->end();
    compareDown(1, [&] {
        at(first, 0);
        m_body->i32Load8U(0);
        at(second, 1);
        m_body->i32Load16U(0);
        m_body->op(Op::I32Ne);
    });
    result(true);
}

// Up to this many characters of 8 bits stringEquals compares, longer ones the out-of-line function
constexpr int32_t maxStringEqualsLength = 32;

void Compiler::emitStringEqualsFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    constexpr uint32_t lhs = 0, rhs = 1;
    auto* main = m_body;
    auto locals = std::tuple { m_a, m_b, m_c, m_d, m_e, m_g, m_t1, m_t2, m_next, m_wide, m_x, m_y };
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    addScratchLocals();
    auto returnConstant = [&](int32_t value) {
        m_body->i32Const(value);
        m_body->returnValue();
    };
    m_body->block();
    {
        // Other ropes leave the block: unknown
        stringCharacters(lhs, m_a, m_d, m_t1);
        stringCharacters(rhs, m_b, m_e, m_t2);
        m_body->localGet(m_d);
        m_body->localGet(m_e);
        m_body->op(Op::I32Ne);
        m_body->ifThen();
        returnConstant(0);
        m_body->end();
        m_body->localGet(m_a);
        m_body->localGet(m_b);
        m_body->op(Op::I32Eq);
        m_body->localGet(m_t1);
        m_body->localGet(m_t2);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
        m_body->ifThen();
        returnConstant(1);
        m_body->end();
        // Two of 8 bits up to the limit
        m_body->localGet(m_t1);
        m_body->localGet(m_t2);
        m_body->op(Op::I32And);
        m_body->op(Op::I32Eqz);
        m_body->localGet(m_d);
        m_body->i32Const(maxStringEqualsLength);
        m_body->op(Op::I32GtU);
        m_body->op(Op::I32Or);
        m_body->brIf(0);
        // Words that may overlap: from the end in i64 words for 8 bytes and more (the last at 0),
        // the first and the last 4 bytes for 4 to 7, 2 bytes for 2 and 3, else the byte
        auto differAt = [&](uint32_t positionLocal, unsigned size) {
            for (uint32_t data : { m_a, m_b }) {
                m_body->localGet(data);
                if (positionLocal != noLocal) {
                    m_body->localGet(positionLocal);
                    m_body->op(Op::I32Add);
                }
                switch (size) {
                case 8: m_body->i64Load(0); break;
                case 4: m_body->i32Load(0); break;
                case 2: m_body->i32Load16U(0); break;
                default: m_body->i32Load8U(0); break;
                }
            }
            m_body->op(size == 8 ? Op::I64Ne : Op::I32Ne);
        };
        m_body->localGet(m_d);
        m_body->i32Const(8);
        m_body->op(Op::I32GeU);
        m_body->ifThen();
        {
            m_body->loop();
            m_body->localGet(m_d);
            m_body->i32Const(8);
            m_body->op(Op::I32Sub);
            m_body->i32Const(0);
            m_body->localGet(m_d);
            m_body->i32Const(8);
            m_body->op(Op::I32GtU);
            m_body->select();
            m_body->localSet(m_d);
            differAt(m_d, 8);
            m_body->ifThen();
            returnConstant(0);
            m_body->end();
            m_body->localGet(m_d);
            m_body->brIf(0);
            m_body->end();
            returnConstant(1);
        }
        m_body->end();
        // Below 8: the words at 0 and at the end (at the length minus the size)
        auto firstAndLast = [&](int32_t size) {
            m_body->localGet(m_d);
            m_body->i32Const(size);
            m_body->op(Op::I32Sub);
            m_body->localSet(m_e);
            differAt(noLocal, size);
            differAt(m_e, size);
            m_body->op(Op::I32Or);
            m_body->op(Op::I32Eqz);
            m_body->returnValue();
        };
        m_body->localGet(m_d);
        m_body->i32Const(4);
        m_body->op(Op::I32GeU);
        m_body->ifThen();
        firstAndLast(4);
        m_body->end();
        m_body->localGet(m_d);
        m_body->i32Const(2);
        m_body->op(Op::I32GeU);
        m_body->ifThen();
        firstAndLast(2);
        m_body->end();
        // One byte or none
        m_body->localGet(m_d);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        returnConstant(1);
        m_body->end();
        differAt(noLocal, 1);
        m_body->op(Op::I32Eqz);
        m_body->returnValue();
    }
    m_body->end();
    returnConstant(2);
    m_body = main;
    std::tie(m_a, m_b, m_c, m_d, m_e, m_g, m_t1, m_t2, m_next, m_wide, m_x, m_y) = locals;
}

void Compiler::emitOutOfLineFunction(OpcodeID opcode, bool strings)
{
    RELEASE_ASSERT(!strings || opcode == op_add);
    enum class Kind : uint8_t { Arithmetic, Divide, Remainder, Bits, Compare, Equality };
    Kind kind = Kind::Compare;
    bool isJump = false, negate = false, strict = false;
    uint8_t f64Op = 0, i32Op = 0;
    switch (opcode) {
    case op_add: kind = Kind::Arithmetic; f64Op = Op::F64Add; break;
    case op_sub: kind = Kind::Arithmetic; f64Op = Op::F64Sub; break;
    case op_mul: kind = Kind::Arithmetic; f64Op = Op::F64Mul; break;
    case op_div: kind = Kind::Divide; break;
    case op_mod: kind = Kind::Remainder; break;
    case op_bitand: kind = Kind::Bits; i32Op = Op::I32And; break;
    case op_bitor: kind = Kind::Bits; i32Op = Op::I32Or; break;
    case op_bitxor: kind = Kind::Bits; i32Op = Op::I32Xor; break;
    case op_lshift: kind = Kind::Bits; i32Op = Op::I32Shl; break;
    case op_rshift: kind = Kind::Bits; i32Op = Op::I32ShrS; break;
    case op_urshift: kind = Kind::Bits; i32Op = Op::I32ShrU; break;
    case op_jless: isJump = true; [[fallthrough]];
    case op_less: f64Op = Op::F64Lt; break;
    case op_jlesseq: isJump = true; [[fallthrough]];
    case op_lesseq: f64Op = Op::F64Le; break;
    case op_jgreater: isJump = true; [[fallthrough]];
    case op_greater: f64Op = Op::F64Gt; break;
    case op_jgreatereq: isJump = true; [[fallthrough]];
    case op_greatereq: f64Op = Op::F64Ge; break;
    case op_jnless: isJump = negate = true; f64Op = Op::F64Lt; break;
    case op_jnlesseq: isJump = negate = true; f64Op = Op::F64Le; break;
    case op_jngreater: isJump = negate = true; f64Op = Op::F64Gt; break;
    case op_jngreatereq: isJump = negate = true; f64Op = Op::F64Ge; break;
    case op_jeq: isJump = true; [[fallthrough]];
    case op_eq: kind = Kind::Equality; break;
    case op_jneq: isJump = true; [[fallthrough]];
    case op_neq: kind = Kind::Equality; negate = true; break;
    case op_jstricteq: isJump = true; [[fallthrough]];
    case op_stricteq: kind = Kind::Equality; strict = true; break;
    case op_jnstricteq: isJump = true; [[fallthrough]];
    case op_nstricteq: kind = Kind::Equality; strict = negate = true; break;
    default: RELEASE_ASSERT_NOT_REACHED();
    }
    // A value's function has the destination's register (its offset in registers from the frame,
    // the address once the function starts) after the operands, the context last (an inlined
    // callee's is not the module's)
    constexpr uint32_t frame = 0, instructionLocal = 1, lhsTag = 2, lhsPayload = 3, rhsTag = 4, rhsPayload = 5;
    const Operand lhs = Operand::value(lhsTag, lhsPayload), rhs = Operand::value(rhsTag, rhsPayload), dst = Operand::at(6);
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    m_helperContext = isJump ? 6 : 7;
    emitFastPathFunction(std::span(parameters).first(m_helperContext + 1), [&] {
        if (!isJump) {
            static_assert(sizeof(Register) == 8);
            m_body->localGet(dst.address);
            m_body->i32Const(3);
            m_body->op(Op::I32Shl);
            m_body->localGet(frame);
            m_body->op(Op::I32Add);
            m_body->localSet(dst.address);
        }
        if (logsCompiles()) {
            m_body->localGet(frame);
            instructionAddressAt(instructionLocal);
            m_body->i32Const(reinterpret_cast<uintptr_t>(&countOutOfLineEntry));
            m_body->callIndirect(slowPathType());
            m_body->drop();
        }
        auto done = [&] {
            m_body->i32Const(outOfLineDone);
            m_body->returnValue();
        };
        // The boolean in m_c: a jump's status or the value of the destination
        auto finish = [&] {
            if (isJump) {
                m_body->localGet(m_c);
                m_body->returnValue();
                return;
            }
            storeBoolean(dst, m_c);
            done();
        };
        auto bothNumbers = [&] {
            isNumberTag(lhsTag);
            isNumberTag(rhsTag);
            m_body->op(Op::I32And);
        };
        auto numbers = [&](uint8_t op) {
            loadNumber(lhs, lhsTag);
            loadNumber(rhs, rhsTag);
            m_body->op(op);
        };
        switch (kind) {
        case Kind::Arithmetic:
            bothNumbers();
            if (m_hasDoubleArithmetic && !strings) {
                // A site specialized for doubles can miss on two int32. Let the
                // slow path box their result, and keep mixed pairs as doubles.
                m_body->localGet(lhsTag);
                m_body->localGet(rhsTag);
                m_body->op(Op::I32And);
                m_body->i32Const(int32Tag);
                m_body->op(Op::I32Ne);
                m_body->op(Op::I32And);
            }
            m_body->ifThen();
            numbers(f64Op);
            m_body->localSet(m_x);
            storeDouble(dst, m_x);
            done();
            m_body->end();
            if (strings) {
                // Two strings: their rope (the runtime's newRope, which checks that both are
                // strings), else the slow path (a sum beyond the maximum length throws there)
                m_body->localGet(lhsTag);
                m_body->localGet(lhsPayload);
                m_body->localGet(rhsTag);
                m_body->localGet(rhsPayload);
                m_body->i32Const(cellTag);
                m_body->i32Const(0);
                callHelper(Helper::NewRope);
                m_body->localTee(m_a);
                m_body->ifThen(Hint::Likely);
                storeCell(dst, m_a);
                done();
                m_body->end();
                // A string and an int32: the rope with the int32's string (the VM's numeric
                // strings keep the strings of int32 values they made)
                m_body->localGet(lhsTag);
                m_body->i32Const(int32Tag);
                m_body->op(Op::I32Eq);
                m_body->localTee(m_b);
                m_body->localGet(rhsTag);
                m_body->i32Const(cellTag);
                m_body->op(Op::I32Eq);
                m_body->op(Op::I32And);
                m_body->localGet(rhsTag);
                m_body->i32Const(int32Tag);
                m_body->op(Op::I32Eq);
                m_body->localGet(lhsTag);
                m_body->i32Const(cellTag);
                m_body->op(Op::I32Eq);
                m_body->op(Op::I32And);
                m_body->op(Op::I32Or);
                m_body->ifThen();
                {
                    m_body->i32Const(reinterpret_cast<uintptr_t>(&m_vm));
                    m_body->localGet(lhsPayload);
                    m_body->localGet(rhsPayload);
                    m_body->localGet(m_b);
                    m_body->select();
                    m_body->i32Const(reinterpret_cast<uintptr_t>(&int32StringFromCompiledCode));
                    m_body->callIndirect(type({ ValueType::I32, ValueType::I32 }, { ValueType::I32 }));
                    m_body->localTee(m_c);
                    m_body->ifThen(Hint::Likely);
                    // The int32's side is the string's (select by m_b, the left one is the int32)
                    auto side = [&](uint32_t tag, uint32_t payload, bool left) {
                        m_body->i32Const(cellTag);
                        m_body->localGet(tag);
                        m_body->localGet(m_b);
                        if (!left)
                            m_body->op(Op::I32Eqz);
                        m_body->select();
                        m_body->localGet(m_c);
                        m_body->localGet(payload);
                        m_body->localGet(m_b);
                        if (!left)
                            m_body->op(Op::I32Eqz);
                        m_body->select();
                    };
                    side(lhsTag, lhsPayload, true);
                    side(rhsTag, rhsPayload, false);
                    m_body->i32Const(cellTag);
                    m_body->i32Const(0);
                    callHelper(Helper::NewRope);
                    m_body->localTee(m_a);
                    m_body->ifThen(Hint::Likely);
                    storeCell(dst, m_a);
                    done();
                    m_body->end();
                    m_body->end();
                }
                m_body->end();
            }
            break;
        case Kind::Divide:
            // Of two int32 an int32 result (not -0) as one, else the double, like the interpreter
            bothNumbers();
            m_body->ifThen();
            numbers(Op::F64Div);
            m_body->localSet(m_x);
            storeQuotient(dst, m_x, std::nullopt, [&] {
                m_body->localGet(lhsTag);
                m_body->localGet(rhsTag);
                m_body->op(Op::I32And);
                m_body->i32Const(int32Tag);
                m_body->op(Op::I32Eq);
            }, false);
            done();
            m_body->end();
            break;
        case Kind::Remainder:
            // x % y of a finite x >= +0: x minus floor(x / y) * y, which is exact for a power of two
            // y from 1 to 2^63 (every operation only moves the exponent or drops low bits) and for
            // integers below 2^52: there the rounded quotient is at most 1 too large, and no product
            // reaches 2^53. The rest calls fmod in the slow path.
            bothNumbers();
            m_body->ifThen();
            loadNumber(lhs, lhsTag);
            m_body->localTee(m_x);
            m_body->op(Op::I64ReinterpretF64);
            m_body->i64Const(0);
            m_body->op(Op::I64GeS);
            m_body->localGet(m_x);
            m_body->f64Const(std::numeric_limits<double>::infinity());
            m_body->op(Op::F64Lt);
            m_body->op(Op::I32And);
            loadNumber(rhs, rhsTag);
            m_body->localTee(m_y);
            m_body->f64Const(1);
            m_body->op(Op::F64Ge);
            m_body->op(Op::I32And);
            {
                // A power of two: no bit in the mantissa
                m_body->localGet(m_y);
                m_body->op(Op::I64ReinterpretF64);
                m_body->i64Const(12);
                m_body->op(Op::I64Shl);
                m_body->op(Op::I64Eqz);
                m_body->localGet(m_y);
                m_body->f64Const(0x1p63);
                m_body->op(Op::F64Le);
                m_body->op(Op::I32And);
                for (uint32_t number : { m_x, m_y }) {
                    m_body->localGet(number);
                    m_body->f64Const(0x1p52);
                    m_body->op(Op::F64Lt);
                    m_body->localGet(number);
                    m_body->op(Op::F64Floor);
                    m_body->localGet(number);
                    m_body->op(Op::F64Eq);
                    m_body->op(Op::I32And);
                }
                m_body->op(Op::I32And);
                m_body->op(Op::I32Or);
            }
            m_body->op(Op::I32And);
            m_body->ifThen(Hint::Likely);
            m_body->localGet(m_x);
            m_body->localGet(m_x);
            m_body->localGet(m_y);
            m_body->op(Op::F64Div);
            m_body->op(Op::F64Floor);
            m_body->localGet(m_y);
            m_body->op(Op::F64Mul);
            m_body->op(Op::F64Sub);
            m_body->localTee(m_x);
            m_body->f64Const(0);
            m_body->op(Op::F64Lt);
            m_body->ifThen(Hint::Unlikely);
            m_body->localGet(m_x);
            m_body->localGet(m_y);
            m_body->op(Op::F64Add);
            m_body->localSet(m_x);
            m_body->end();
            // Like jsNumber: an int32's value as one
            storeQuotient(dst, m_x, true, [] { }, false);
            done();
            m_body->end();
            m_body->end();
            break;
        case Kind::Bits:
            toInt32(lhs, lhsTag, m_a, m_x);
            toInt32(rhs, rhsTag, m_b, m_y);
            m_body->op(Op::I32And);
            m_body->ifThen();
            m_body->localGet(m_a);
            m_body->localGet(m_b);
            m_body->op(i32Op);
            m_body->localSet(m_c);
            storeInt32(dst, m_c);
            done();
            m_body->end();
            break;
        case Kind::Compare:
            bothNumbers();
            m_body->ifThen();
            numbers(f64Op);
            if (negate)
                m_body->op(Op::I32Eqz);
            m_body->localSet(m_c);
            finish();
            m_body->end();
            break;
        case Kind::Equality: {
            auto known = [&](bool equal) {
                m_body->i32Const(equal != negate);
                m_body->localSet(m_c);
                finish();
            };
            auto compare = [&](uint32_t first, uint32_t second) {
                m_body->localGet(first);
                m_body->localGet(second);
                m_body->op(negate ? Op::I32Ne : Op::I32Eq);
                m_body->localSet(m_c);
                finish();
            };
            // The same tag, no double
            m_body->localGet(lhsTag);
            m_body->localGet(rhsTag);
            m_body->op(Op::I32Eq);
            m_body->localGet(lhsTag);
            m_body->i32Const(lowestTag);
            m_body->op(Op::I32GeU);
            m_body->op(Op::I32And);
            m_body->ifThen();
            {
                m_body->localGet(lhsTag);
                m_body->i32Const(cellTag);
                m_body->op(Op::I32Ne);
                m_body->ifThen();
                compare(lhsPayload, rhsPayload);
                m_body->end();
                // Two cells: one is equal to itself (a string, a symbol or a BigInt too)
                m_body->localGet(lhsPayload);
                m_body->localGet(rhsPayload);
                m_body->op(Op::I32Eq);
                m_body->ifThen();
                known(true);
                m_body->end();
                if (strict) {
                    // Two other cells are strictly equal only as two strings or two BigInts of the
                    // same value; any other cell (an object, a symbol) only to itself
                    cellType(lhsPayload);
                    m_body->localTee(m_a);
                    cellType(rhsPayload);
                    m_body->op(Op::I32Ne);
                    m_body->localGet(m_a);
                    m_body->i32Const(StringType);
                    m_body->op(Op::I32Ne);
                    m_body->localGet(m_a);
                    m_body->i32Const(HeapBigIntType);
                    m_body->op(Op::I32Ne);
                    m_body->op(Op::I32And);
                    m_body->op(Op::I32Or);
                    m_body->ifThen();
                    known(false);
                    m_body->end();
                } else {
                    // An object only to itself when both are objects, a symbol to itself when both
                    // are symbols
                    cellType(lhsPayload);
                    m_body->i32Const(ObjectType);
                    m_body->op(Op::I32GeU);
                    cellType(rhsPayload);
                    m_body->i32Const(ObjectType);
                    m_body->op(Op::I32GeU);
                    m_body->op(Op::I32And);
                    cellType(lhsPayload);
                    m_body->i32Const(SymbolType);
                    m_body->op(Op::I32Eq);
                    cellType(rhsPayload);
                    m_body->i32Const(SymbolType);
                    m_body->op(Op::I32Eq);
                    m_body->op(Op::I32And);
                    m_body->op(Op::I32Or);
                    m_body->ifThen();
                    known(false);
                    m_body->end();
                }
                // Two strings: no ropes of the same text or two atoms compare as pointers
                cellType(lhsPayload);
                m_body->i32Const(StringType);
                m_body->op(Op::I32Eq);
                cellType(rhsPayload);
                m_body->i32Const(StringType);
                m_body->op(Op::I32Eq);
                m_body->op(Op::I32And);
                m_body->ifThen();
                {
                    m_body->localGet(lhsPayload);
                    m_body->i32Load(JSString::offsetOfValue());
                    m_body->localTee(m_a);
                    m_body->localGet(rhsPayload);
                    m_body->i32Load(JSString::offsetOfValue());
                    m_body->localTee(m_b);
                    m_body->op(Op::I32Or);
                    m_body->i32Const(JSString::isRopeInPointer);
                    m_body->op(Op::I32And);
                    m_body->op(Op::I32Eqz);
                    m_body->ifThen();
                    {
                        m_body->localGet(m_a);
                        m_body->localGet(m_b);
                        m_body->op(Op::I32Eq);
                        m_body->localGet(m_a);
                        m_body->i32Load(StringImpl::flagsOffset());
                        m_body->localGet(m_b);
                        m_body->i32Load(StringImpl::flagsOffset());
                        m_body->op(Op::I32And);
                        m_body->i32Const(StringImpl::flagIsAtom());
                        m_body->op(Op::I32And);
                        m_body->op(Op::I32Or);
                        m_body->ifThen();
                        compare(m_a, m_b);
                        m_body->end();
                    }
                    m_body->end();
                    // Strings made at run time (decoded text, substrings, which are ropes of a
                    // part of another string) against atoms: of another length unequal, the same
                    // characters equal, else compared here; other ropes go to C++, which resolves
                    // them (an allocation)
                    m_body->block();
                    stringCharacters(lhsPayload, m_a, m_d, m_t1);
                    stringCharacters(rhsPayload, m_b, m_e, m_t2);
                    m_body->localGet(m_d);
                    m_body->localGet(m_e);
                    m_body->op(Op::I32Ne);
                    m_body->ifThen();
                    known(false);
                    m_body->end();
                    m_body->localGet(m_a);
                    m_body->localGet(m_b);
                    m_body->op(Op::I32Eq);
                    m_body->localGet(m_t1);
                    m_body->localGet(m_t2);
                    m_body->op(Op::I32Eq);
                    m_body->op(Op::I32And);
                    m_body->ifThen();
                    known(true);
                    m_body->end();
                    compareCharacters(m_a, m_t1, m_b, m_t2, m_d, [&](bool equal) { known(equal); });
                    m_body->end();
                }
                m_body->end();
            }
            m_body->end();
            bothNumbers();
            m_body->ifThen();
            numbers(negate ? Op::F64Ne : Op::F64Eq);
            m_body->localSet(m_c);
            finish();
            m_body->end();
            // Of two tags, strictly equal only as two numbers: `x === undefined` of an object
            if (strict) {
                m_body->localGet(lhsTag);
                m_body->localGet(rhsTag);
                m_body->op(Op::I32Ne);
                m_body->ifThen();
                known(false);
                m_body->end();
            }
            break;
        }
        }
        m_body->localGet(frame);
        instructionAddressAt(instructionLocal);
        m_body->i32Const(reinterpret_cast<uintptr_t>(outOfLineSlowPathOf(opcode)));
        m_body->callIndirect(slowPathType());
        m_body->op(Op::I32WrapI64);
        m_body->localSet(m_next);
    });
}

// add, sub, mul: two int32 in 64 bit, the result back if it fits (and is no -0 for mul), else the
// double of the exact result like the interpreter's slow path; where the profile saw doubles, other
// numbers as doubles inline; the rest (and doubles elsewhere) out of line
template<typename Bytecode>
void Compiler::emitArithmetic(const JSInstructionStream::Ref& instruction, uint8_t i64Op)
{
    auto bytecode = instruction->as<Bytecode>();
    bool isMul = i64Op == Op::I64Mul;
    uint8_t f64Op = isMul ? Op::F64Mul : i64Op == Op::I64Add ? Op::F64Add : Op::F64Sub;
    if (emitKnownDoubleArithmetic(bytecode.m_dst, bytecode.m_lhs, bytecode.m_rhs, f64Op))
        return;
    // The ropes of strings only where the profile saw an operand that is no number: the bytes they
    // add to op_add's function cost the inlining of the function at sites of numbers
    auto* profile = codeBlock()->binaryArithProfileForPC(instruction.ptr());
    Helper helper = Helper::OutOfLine;
    if constexpr (std::is_same_v<Bytecode, OpAdd>) {
        if (profile && (profile->lhsObservedType().sawNonNumber() || profile->rhsObservedType().sawNonNumber()))
            helper = Helper::StringAdd;
    }
    bool numbers = profileSawDouble(instruction) || knownNonInt32Number(bytecode.m_lhs) || knownNonInt32Number(bytecode.m_rhs);
    ResultScope result(*this, bytecode.m_dst);
    uint32_t lhsTag = tagInto(bytecode.m_lhs, m_t1);
    uint32_t rhsTag = tagInto(bytecode.m_rhs, m_t2);
    // A product or sum of matrix elements: the frame already holds both doubles.
    // Check their tags and leave any other operands to the shared helper.
    auto onlyDouble = [](ObservedType type) {
        return type.sawNumber() && !type.sawInt32() && !type.sawNonNumber();
    };
    if (profile && onlyDouble(profile->lhsObservedType()) && onlyDouble(profile->rhsObservedType())
        && !bytecode.m_lhs.isConstant() && !bytecode.m_rhs.isConstant()) {
        m_hasDoubleArithmetic = true;
        for (auto tag : { lhsTag, rhsTag }) {
            m_body->localGet(tag);
            m_body->i32Const(lowestTag);
            m_body->op(Op::I32LtU);
        }
        m_body->op(Op::I32And);
        m_body->ifThen(Hint::Likely);
        storeDoubleOf(bytecode.m_dst, [&] {
            for (auto reg : { bytecode.m_lhs, bytecode.m_rhs }) {
                address(reg);
                m_body->f64Load(slot(reg));
            }
            m_body->op(f64Op);
        }, true);
        m_body->elseThen();
        callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, bytecode.m_dst, helper, false);
        m_body->end();
        resultFromMemory();
        return;
    }
    // Every path but an int32 result leaves the result in the frame only (resultFromMemory below)
    auto otherwise = [&] {
        bool check = numbers && bothNumbers(bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag);
        if (numbers) {
            if (check)
                m_body->ifThen(Hint::Likely);
            storeDoubleOf(bytecode.m_dst, [&] {
                pushNumber(bytecode.m_lhs, lhsTag);
                pushNumber(bytecode.m_rhs, rhsTag);
                m_body->op(f64Op);
            }, true);
            if (!check)
                return;
            m_body->elseThen();
        }
        // Two cells: their rope right from the site (newRope, which checks that both are strings
        // within the maximum length and takes the cell from the free list), so only numbers and
        // the rest enter the out-of-line function
        bool ropes = helper == Helper::StringAdd && maybeCell(bytecode.m_lhs) && maybeCell(bytecode.m_rhs);
        if (ropes) {
            m_body->block();
            pushTag(bytecode.m_lhs, lhsTag);
            m_body->i32Const(cellTag);
            m_body->op(Op::I32Eq);
            pushTag(bytecode.m_rhs, rhsTag);
            m_body->i32Const(cellTag);
            m_body->op(Op::I32Eq);
            m_body->op(Op::I32And);
            m_body->ifThen(Hint::Likely);
            pushTag(bytecode.m_lhs, lhsTag);
            loadPayload(bytecode.m_lhs);
            pushTag(bytecode.m_rhs, rhsTag);
            loadPayload(bytecode.m_rhs);
            m_body->i32Const(cellTag);
            m_body->i32Const(0);
            callHelper(Helper::NewRope);
            m_body->localTee(m_a);
            m_body->ifThen(Hint::Likely);
            storeTag(bytecode.m_dst, cellTag, m_a);
            m_body->br(2);
            m_body->end();
            m_body->end();
        }
        callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, bytecode.m_dst, helper, false);
        if (ropes)
            m_body->end();
        if (check)
            m_body->end();
    };
    auto int32 = knownBothInt32(bytecode.m_lhs, bytecode.m_rhs);
    // The int32 result right into the local that keeps it, if any
    uint32_t sum = resultPayloadLocal(bytecode.m_dst);
    if (sum == noLocal)
        sum = m_c;
    m_body->block();
    if (int32 == false)
        otherwise();
    else {
        if (!int32) {
            bothInt32(bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag);
            m_body->ifThen(Hint::Likely);
        }
        loadPayload(bytecode.m_lhs);
        if (isMul)
            m_body->localTee(m_a);
        m_body->op(Op::I64ExtendI32S);
        loadPayload(bytecode.m_rhs);
        if (isMul)
            m_body->localTee(m_b);
        m_body->op(Op::I64ExtendI32S);
        m_body->op(i64Op);
        m_body->localTee(m_wide);
        m_body->op(Op::I32WrapI64);
        m_body->localTee(sum);
        // fits: sign extension of the low 32 bits is the whole result
        m_body->op(Op::I64ExtendI32S);
        m_body->localGet(m_wide);
        m_body->op(Op::I64Eq);
        if (isMul) {
            // and no -0: a zero result from a negative factor
            m_body->localGet(sum);
            m_body->op(Op::I32Eqz);
            m_body->localGet(m_a);
            m_body->localGet(m_b);
            m_body->op(Op::I32Or);
            m_body->i32Const(0);
            m_body->op(Op::I32LtS);
            m_body->op(Op::I32And);
            m_body->op(Op::I32Eqz);
            m_body->op(Op::I32And);
        }
        m_body->ifThen(Hint::Likely);
        storeInt32(bytecode.m_dst, sum);
        // Past the result from the frame
        m_body->br(int32 ? 1 : 2);
        m_body->end();
        // The double of the exact result (no int32, or -0), as the interpreter's slow path makes
        // it: a sum or difference is exact, a product the f64 product of the two int32
        storeDoubleOf(bytecode.m_dst, [&] {
            if (isMul) {
                m_body->localGet(m_a);
                m_body->op(Op::F64ConvertI32S);
                m_body->localGet(m_b);
                m_body->op(Op::F64ConvertI32S);
                m_body->op(Op::F64Mul);
            } else {
                m_body->localGet(m_wide);
                m_body->op(Op::F64ConvertI64S);
            }
        }, true);
        if (!int32) {
            m_body->elseThen();
            otherwise();
            m_body->end();
        }
    }
    resultFromMemory();
    m_body->end();
}

// Numbers as doubles, inline where the profile saw numbers (with the interpreter's int32 result of
// two int32), else and for the rest out of line
void Compiler::emitDivide(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpDiv>();
    if (emitKnownDoubleArithmetic(bytecode.m_dst, bytecode.m_lhs, bytecode.m_rhs, Op::F64Div))
        return;
    auto* profile = codeBlock()->binaryArithProfileForPC(instruction.ptr());
    auto sawNumbers = [](ObservedType type) { return type.sawInt32() || type.sawNumber(); };
    bool numbers = (profile && sawNumbers(profile->lhsObservedType()) && sawNumbers(profile->rhsObservedType()))
        || knownNonInt32Number(bytecode.m_lhs) || knownNonInt32Number(bytecode.m_rhs);
    if (!numbers) {
        uint32_t lhsTag = tagInto(bytecode.m_lhs, m_t1);
        uint32_t rhsTag = tagInto(bytecode.m_rhs, m_t2);
        callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, bytecode.m_dst);
        return;
    }
    ResultScope result(*this, bytecode.m_dst);
    uint32_t lhsTag = tagInto(bytecode.m_lhs, m_t1);
    uint32_t rhsTag = tagInto(bytecode.m_rhs, m_t2);
    bool check = bothNumbers(bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag);
    if (check)
        m_body->ifThen(Hint::Likely);
    pushNumber(bytecode.m_lhs, lhsTag);
    pushNumber(bytecode.m_rhs, rhsTag);
    m_body->op(Op::F64Div);
    m_body->localSet(m_x);
    storeQuotient(bytecode.m_dst, m_x, knownBothInt32(bytecode.m_lhs, bytecode.m_rhs), [&] {
        bothInt32(bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag);
    }, true);
    if (check) {
        m_body->elseThen();
        callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, bytecode.m_dst, Helper::OutOfLine, false);
        m_body->end();
    }
    resultFromMemory();
}

template<typename Int32Operands>
void Compiler::storeQuotient(const Operand& dst, uint32_t quotientLocal, std::optional<bool> knownInt32Operands, const Int32Operands& int32Operands, bool reloaded)
{
    if (knownInt32Operands == false) {
        storeDouble(dst, quotientLocal, reloaded);
        return;
    }
    // Like the interpreter's bcd2i: the same value as an int32, and +0 (no bit set) but not -0
    m_body->localGet(quotientLocal);
    m_body->prefixedOp(Op::I32TruncSatF64S);
    m_body->localTee(m_c);
    m_body->op(Op::F64ConvertI32S);
    m_body->localGet(quotientLocal);
    m_body->op(Op::F64Eq);
    m_body->localGet(m_c);
    m_body->i32Const(0);
    m_body->op(Op::I32Ne);
    m_body->localGet(quotientLocal);
    m_body->op(Op::I64ReinterpretF64);
    m_body->op(Op::I64Eqz);
    m_body->op(Op::I32Or);
    m_body->op(Op::I32And);
    if (!knownInt32Operands) {
        int32Operands();
        m_body->op(Op::I32And);
    }
    m_body->ifThen();
    storeInt32(dst, m_c);
    m_body->elseThen();
    storeDouble(dst, quotientLocal, reloaded);
    m_body->end();
}

// ToInt32 of a number register (its tag in the local): pushes whether it converts inline (an int32,
// NaN or a double of less than 2^63 in magnitude, which i64.trunc_sat makes exact), the int32 into
// `resultLocal`, the register as f64 through `doubleLocal`
void Compiler::toInt32(const Operand& operand, uint32_t tagLocal, uint32_t resultLocal, uint32_t doubleLocal)
{
    if (operand.isConstant() && codeBlock()->getConstant(operand.reg).isNumber()) {
        double value = codeBlock()->getConstant(operand.reg).asNumber();
        m_body->f64Const(value);
        m_body->localSet(doubleLocal);
        m_body->i32Const(JSC::toInt32(value));
        m_body->localSet(resultLocal);
        m_body->i32Const(1);
        return;
    }
    loadNumber(operand, tagLocal);
    m_body->localTee(doubleLocal);
    m_body->prefixedOp(Op::I64TruncSatF64S);
    m_body->op(Op::I32WrapI64);
    m_body->localSet(resultLocal);
    isNumberTag(tagLocal);
    m_body->localGet(doubleLocal);
    m_body->op(Op::F64Abs);
    m_body->f64Const(0x1p63);
    m_body->op(Op::F64Ge);
    m_body->op(Op::I32Eqz);
    m_body->op(Op::I32And);
}

// bitand, bitor, bitxor, lshift, rshift, urshift: two int32, other numbers through ToInt32 out of
// line (hashes mix in uint32 values above 2^31, which are doubles). urshift's result is the int32
// of its bits like in the interpreter, op_unsigned after it makes the number.
template<typename Bytecode>
void Compiler::emitBitOp(const JSInstructionStream::Ref& instruction, uint8_t i32Op)
{
    auto bytecode = instruction->as<Bytecode>();
    auto store = [&] {
        storeTagWithPayload(bytecode.m_dst, int32Tag, [&] {
            loadPayload(bytecode.m_lhs);
            loadPayload(bytecode.m_rhs);
            m_body->op(i32Op);
        });
    };
    // Two int32 need no other path
    if (knownInt32(bytecode.m_lhs) && knownInt32(bytecode.m_rhs)) {
        store();
        return;
    }
    ResultScope result(*this, bytecode.m_dst);
    uint32_t lhsTag = tagInto(bytecode.m_lhs, m_t1);
    uint32_t rhsTag = tagInto(bytecode.m_rhs, m_t2);
    // Where the profile saw doubles, ToInt32 of numbers inline: a double of less than 2^63 in
    // magnitude (or NaN) by i64.trunc_sat, like the out-of-line function. urshift has no profile
    // and takes it at every site: its operands are the uint32 values of hashes, above 2^31 doubles
    // (ToUint32 has the same bits as ToInt32)
    bool numbers = std::is_same_v<Bytecode, OpUrshift> || profileSawDouble(instruction) || knownDouble(bytecode.m_lhs) || knownDouble(bytecode.m_rhs);
    auto otherwise = [&] {
        if (numbers) {
            auto toInt32Of = [&](VirtualRegister reg, uint32_t tagLocal, uint32_t resultLocal, uint32_t doubleLocal) {
                if (auto local = knownDouble(reg)) {
                    // ToInt32 of the double in its local
                    m_body->localGet(*local);
                    m_body->localTee(doubleLocal);
                    m_body->prefixedOp(Op::I64TruncSatF64S);
                    m_body->op(Op::I32WrapI64);
                    m_body->localSet(resultLocal);
                    m_body->localGet(doubleLocal);
                    m_body->op(Op::F64Abs);
                    m_body->f64Const(0x1p63);
                    m_body->op(Op::F64Lt);
                    return;
                }
                if (knownInt32(reg)) {
                    loadPayload(reg);
                    m_body->localSet(resultLocal);
                    m_body->i32Const(1);
                    return;
                }
                if (reg.isConstant() && !codeBlock()->getConstant(reg).isNumber()) {
                    m_body->i32Const(0);
                    return;
                }
                toInt32(reg, tagLocal, resultLocal, doubleLocal);
            };
            toInt32Of(bytecode.m_lhs, lhsTag, m_a, m_x);
            toInt32Of(bytecode.m_rhs, rhsTag, m_b, m_y);
            m_body->op(Op::I32And);
            m_body->ifThen(Hint::Likely);
            storeTagWithPayload(bytecode.m_dst, int32Tag, [&] {
                m_body->localGet(m_a);
                m_body->localGet(m_b);
                m_body->op(i32Op);
            });
            m_body->elseThen();
        }
        callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, bytecode.m_dst);
        if (numbers)
            m_body->end();
    };
    if (knownBothInt32(bytecode.m_lhs, bytecode.m_rhs) == false) {
        otherwise();
        return;
    }
    bothInt32(bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag);
    m_body->ifThen();
    store();
    m_body->elseThen();
    otherwise();
    m_body->end();
}

// less, lesseq, ... into a boolean or a jump (negated for jnless and the like, which jump also
// for NaN): int32 inline, doubles and the rest out of line
template<typename Bytecode>
void Compiler::emitCompare(const JSInstructionStream::Ref& instruction, unsigned block, uint8_t i32Op)
{
    auto bytecode = instruction->as<Bytecode>();
    constexpr bool isJump = requires { bytecode.m_targetLabel; };
    constexpr bool negate = std::is_same_v<Bytecode, OpJnless> || std::is_same_v<Bytecode, OpJnlesseq> || std::is_same_v<Bytecode, OpJngreater> || std::is_same_v<Bytecode, OpJngreatereq>;
    auto compare = [&] {
        loadPayload(bytecode.m_lhs);
        loadPayload(bytecode.m_rhs);
        m_body->op(i32Op);
        if (negate)
            m_body->op(Op::I32Eqz);
    };
    // Two known numbers of which one is a double (a known double or a constant) compare as doubles
    // (false with NaN, so the negated jumps jump), no other path
    if (knownNumber(bytecode.m_lhs) && knownNumber(bytecode.m_rhs) && (knownNonInt32Number(bytecode.m_lhs) || knownNonInt32Number(bytecode.m_rhs))) {
        auto compareNumbers = [&] {
            pushNumber(bytecode.m_lhs, noLocal);
            pushNumber(bytecode.m_rhs, noLocal);
            m_body->op(i32Op == Op::I32LtS ? Op::F64Lt : i32Op == Op::I32LeS ? Op::F64Le : i32Op == Op::I32GtS ? Op::F64Gt : Op::F64Ge);
            if (negate)
                m_body->op(Op::I32Eqz);
        };
        if constexpr (isJump) {
            compareNumbers();
            jumpIf(targetOf(instruction, bytecode.m_targetLabel.target()), block);
        } else
            storeTagWithPayload(bytecode.m_dst, booleanTag, compareNumbers);
        return;
    }
    // Two int32 need no other path
    if (knownInt32(bytecode.m_lhs) && knownInt32(bytecode.m_rhs)) {
        if constexpr (isJump) {
            compare();
            jumpIf(targetOf(instruction, bytecode.m_targetLabel.target()), block);
        } else
            storeTagWithPayload(bytecode.m_dst, booleanTag, compare);
        return;
    }
    std::optional<ResultScope> result;
    if constexpr (!isJump)
        result.emplace(*this, bytecode.m_dst, booleanTag);
    uint32_t lhsTag = tagInto(bytecode.m_lhs, m_t1);
    uint32_t rhsTag = tagInto(bytecode.m_rhs, m_t2);
    bothInt32(bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag);
    if constexpr (isJump) {
        m_body->ifThen(ValueType::I32, Hint::Likely);
        compare();
        m_body->elseThen();
        // Other numbers (an int32 and a double) as doubles inline (false with NaN, so the negated
        // jumps jump), the rest out of line
        if (!bothNumbers(bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag))
            m_body->i32Const(1);
        m_body->ifThen(ValueType::I32, Hint::Likely);
        pushNumber(bytecode.m_lhs, lhsTag);
        pushNumber(bytecode.m_rhs, rhsTag);
        m_body->op(i32Op == Op::I32LtS ? Op::F64Lt : i32Op == Op::I32LeS ? Op::F64Le : i32Op == Op::I32GtS ? Op::F64Gt : Op::F64Ge);
        if (negate)
            m_body->op(Op::I32Eqz);
        m_body->elseThen();
        callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, std::nullopt);
        m_body->end();
        m_body->end();
        jumpIf(targetOf(instruction, bytecode.m_targetLabel.target()), block);
    } else {
        m_body->ifThen(Hint::Likely);
        storeTagWithPayload(bytecode.m_dst, booleanTag, compare);
        m_body->elseThen();
        callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, bytecode.m_dst);
        m_body->end();
    }
}

// eq, neq, stricteq, nstricteq into a boolean or a jump: two int32, booleans, undefined or null
// compare their payloads inline, the rest (cells, doubles, mixed tags) out of line. Strictly, the
// same cell is equal inline too, and a value against a constant string that is an atom is decided
// inline but for ropes and strings that are no atoms.
template<typename Bytecode>
void Compiler::emitEquality(const JSInstructionStream::Ref& instruction, unsigned block, bool negate)
{
    auto bytecode = instruction->as<Bytecode>();
    constexpr bool isJump = requires { bytecode.m_targetLabel; };
    constexpr bool strict = std::is_same_v<Bytecode, OpStricteq> || std::is_same_v<Bytecode, OpNstricteq> || std::is_same_v<Bytecode, OpJstricteq> || std::is_same_v<Bytecode, OpJnstricteq>;
    static_assert(JSValue::UndefinedTag < JSValue::NullTag && JSValue::NullTag < JSValue::BooleanTag && JSValue::BooleanTag < JSValue::Int32Tag && JSValue::CellTag < JSValue::UndefinedTag);
    constexpr int32_t lowestPayloadTag = static_cast<int32_t>(JSValue::UndefinedTag);
    std::optional<ResultScope> result;
    if constexpr (!isJump)
        result.emplace(*this, bytecode.m_dst, booleanTag);
    uint32_t lhsTag = tagInto(bytecode.m_lhs, m_t1);
    uint32_t rhsTag = tagInto(bytecode.m_rhs, m_t2);
    auto callOutOfLineAndJump = [&] {
        if constexpr (isJump) {
            callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, std::nullopt);
            jumpIf(targetOf(instruction, bytecode.m_targetLabel.target()), block);
        } else
            callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, bytecode.m_dst);
    };
    // Whether the inline path takes them: the same tag of a value that is its payload
    std::optional<int32_t> constantTag;
    for (auto reg : { bytecode.m_lhs, bytecode.m_rhs }) {
        if (reg.isConstant())
            constantTag = static_cast<int32_t>(codeBlock()->getConstant(reg).tag());
    }
    if (bytecode.m_lhs.isConstant() && bytecode.m_rhs.isConstant()) {
        callOutOfLineAndJump();
        return;
    }
    if (constantTag) {
        if (strict && *constantTag == cellTag) {
            bool lhsIsConstant = bytecode.m_lhs.isConstant();
            if (strictEqualsAtom(lhsIsConstant ? bytecode.m_lhs : bytecode.m_rhs, lhsIsConstant ? bytecode.m_rhs : bytecode.m_lhs, lhsIsConstant ? rhsTag : lhsTag)) {
                // m_c: 0 unequal, 1 equal, 2 unknown (the out-of-line function decides)
                m_body->localGet(m_c);
                m_body->i32Const(2);
                m_body->op(Op::I32Eq);
                auto known = [&] {
                    m_body->localGet(m_c);
                    if (negate)
                        m_body->op(Op::I32Eqz);
                };
                if constexpr (isJump) {
                    m_body->ifThen(ValueType::I32);
                    callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, std::nullopt);
                    m_body->elseThen();
                    known();
                    m_body->end();
                    jumpIf(targetOf(instruction, bytecode.m_targetLabel.target()), block);
                } else {
                    m_body->ifThen();
                    callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, bytecode.m_dst);
                    m_body->elseThen();
                    storeTagWithPayload(bytecode.m_dst, booleanTag, known);
                    m_body->end();
                }
                return;
            }
        }
        if (static_cast<uint32_t>(*constantTag) < static_cast<uint32_t>(lowestPayloadTag)) {
            callOutOfLineAndJump();
            return;
        }
        if (strict && (*constantTag == static_cast<int32_t>(JSValue::UndefinedTag) || *constantTag == static_cast<int32_t>(JSValue::NullTag) || *constantTag == static_cast<int32_t>(JSValue::BooleanTag))) {
            // undefined, null or a boolean is strictly equal only to a value of its tag and
            // payload (`x === undefined`): no out-of-line function for any other value
            auto decide = [&] {
                m_body->localGet(bytecode.m_lhs.isConstant() ? rhsTag : lhsTag);
                m_body->i32Const(*constantTag);
                m_body->op(Op::I32Eq);
                loadPayload(bytecode.m_lhs);
                loadPayload(bytecode.m_rhs);
                m_body->op(Op::I32Eq);
                m_body->op(Op::I32And);
                if (negate)
                    m_body->op(Op::I32Eqz);
            };
            if constexpr (isJump) {
                decide();
                jumpIf(targetOf(instruction, bytecode.m_targetLabel.target()), block);
            } else
                storeTagWithPayload(bytecode.m_dst, booleanTag, decide);
            return;
        }
        m_body->localGet(bytecode.m_lhs.isConstant() ? rhsTag : lhsTag);
        m_body->i32Const(*constantTag);
        m_body->op(Op::I32Eq);
    } else {
        m_body->localGet(lhsTag);
        m_body->localGet(rhsTag);
        m_body->op(Op::I32Eq);
        m_body->localGet(lhsTag);
        m_body->i32Const(lowestPayloadTag);
        m_body->op(Op::I32GeU);
        if (strict) {
            // Or the same cell (a cell never has the tag of a double, and NaN is no cell)
            m_body->localGet(lhsTag);
            m_body->i32Const(cellTag);
            m_body->op(Op::I32Eq);
            loadPayload(bytecode.m_lhs);
            loadPayload(bytecode.m_rhs);
            m_body->op(Op::I32Eq);
            m_body->op(Op::I32And);
            m_body->op(Op::I32Or);
        }
        m_body->op(Op::I32And);
    }
    auto compare = [&] {
        loadPayload(bytecode.m_lhs);
        loadPayload(bytecode.m_rhs);
        m_body->op(negate ? Op::I32Ne : Op::I32Eq);
    };
    // Where the inline compare does not decide, what the site still knows before the out-of-line
    // call (on that side only, so the common case runs no more code), for `==` the same cell, which
    // equals itself (no conversion runs). Pushes whether it knows; the result is true.
    auto knownWithoutCall = [&] {
        m_body->localGet(lhsTag);
        m_body->localGet(rhsTag);
        m_body->op(Op::I32Eq);
        m_body->localGet(lhsTag);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
        loadPayload(bytecode.m_lhs);
        loadPayload(bytecode.m_rhs);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
    };
    // For `===` into m_c: 0 unequal, 1 equal, 2 unknown (the out-of-line function decides)
    auto strictWithoutCall = [&] {
        strictEqualsWithoutCall(bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag);
        m_body->localGet(m_c);
        m_body->i32Const(2);
        m_body->op(Op::I32Eq);
    };
    auto knownStrict = [&] {
        m_body->localGet(m_c);
        if (negate)
            m_body->op(Op::I32Eqz);
    };
    auto known = [&] {
        m_body->i32Const(!negate);
    };
    if constexpr (isJump) {
        m_body->ifThen(ValueType::I32);
        compare();
        m_body->elseThen();
        if (constantTag)
            callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, std::nullopt);
        else if (strict) {
            strictWithoutCall();
            m_body->ifThen(ValueType::I32);
            callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, std::nullopt);
            m_body->elseThen();
            knownStrict();
            m_body->end();
        } else {
            knownWithoutCall();
            m_body->ifThen(ValueType::I32);
            known();
            m_body->elseThen();
            callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, std::nullopt);
            m_body->end();
        }
        m_body->end();
        jumpIf(targetOf(instruction, bytecode.m_targetLabel.target()), block);
    } else {
        m_body->ifThen();
        storeTagWithPayload(bytecode.m_dst, booleanTag, compare);
        m_body->elseThen();
        if (constantTag)
            callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, bytecode.m_dst);
        else if (strict) {
            strictWithoutCall();
            m_body->ifThen();
            callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, bytecode.m_dst);
            m_body->elseThen();
            storeTagWithPayload(bytecode.m_dst, booleanTag, knownStrict);
            m_body->end();
        } else {
            knownWithoutCall();
            m_body->ifThen();
            storeTagWithPayload(bytecode.m_dst, booleanTag, known);
            m_body->elseThen();
            callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, bytecode.m_dst);
            m_body->end();
        }
        m_body->end();
    }
}

// Strict equality of two registers where the inline compare did not decide (not the same cell, not
// two values of one tag that is their payload), into m_c: 0 unequal, 1 equal, 2 unknown. Two tags of
// which one is no number (a cell, undefined, null, a boolean) are unequal, and so are two cells whose
// first is no string or BigInt (an object or a symbol equals only itself, #686). Two strings whose
// texts are atoms are equal exactly when they are the same atom, since two atoms never hold the same
// text (an obfuscated VM compares its keys, which o[key] made atoms); other strings go to the
// module's stringEquals, which compares strings and substrings of the same length up to 32
// characters of 8 bits. Only numbers of two tags, BigInts, other ropes and longer or 16-bit strings
// stay unknown. No call but stringEquals, which allocates nothing.
void Compiler::strictEqualsWithoutCall(VirtualRegister lhs, uint32_t lhsTag, VirtualRegister rhs, uint32_t rhsTag)
{
    auto noNumber = [&](uint32_t tag) {
        m_body->localGet(tag);
        m_body->i32Const(-cellTag);
        m_body->op(Op::I32Add);
        m_body->i32Const(int32Tag - cellTag);
        m_body->op(Op::I32LtU);
    };
    auto set = [&](int32_t value) {
        m_body->i32Const(value);
        m_body->localSet(m_c);
    };
    set(2);
    m_body->localGet(lhsTag);
    m_body->localGet(rhsTag);
    m_body->op(Op::I32Ne);
    m_body->ifThen();
    {
        noNumber(lhsTag);
        noNumber(rhsTag);
        m_body->op(Op::I32Or);
        m_body->ifThen();
        set(0);
        m_body->end();
    }
    m_body->elseThen();
    {
        m_body->localGet(lhsTag);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        {
            loadPayload(lhs);
            m_body->localTee(m_a);
            m_body->i32Load8U(JSCell::typeInfoTypeOffset());
            m_body->localTee(m_e);
            m_body->i32Const(LastValueCompareCellType);
            m_body->op(Op::I32GtU);
            m_body->ifThen();
            set(0);
            m_body->elseThen();
            {
                m_body->localGet(m_e);
                m_body->i32Const(StringType);
                m_body->op(Op::I32Eq);
                loadPayload(rhs);
                m_body->localTee(m_b);
                m_body->i32Load8U(JSCell::typeInfoTypeOffset());
                m_body->i32Const(StringType);
                m_body->op(Op::I32Eq);
                m_body->op(Op::I32And);
                m_body->ifThen();
                {
                    m_body->localGet(m_a);
                    m_body->i32Load(JSString::offsetOfValue());
                    m_body->localTee(m_d);
                    m_body->localGet(m_b);
                    m_body->i32Load(JSString::offsetOfValue());
                    m_body->localTee(m_e);
                    m_body->op(Op::I32Or);
                    m_body->i32Const(JSString::isRopeInPointer);
                    m_body->op(Op::I32And);
                    m_body->ifThen(ValueType::I32);
                    m_body->i32Const(0);
                    m_body->elseThen();
                    m_body->localGet(m_d);
                    m_body->i32Load(StringImpl::flagsOffset());
                    m_body->localGet(m_e);
                    m_body->i32Load(StringImpl::flagsOffset());
                    m_body->op(Op::I32And);
                    m_body->i32Const(StringImpl::flagIsAtom());
                    m_body->op(Op::I32And);
                    m_body->end();
                    m_body->ifThen();
                    m_body->localGet(m_d);
                    m_body->localGet(m_e);
                    m_body->op(Op::I32Eq);
                    m_body->localSet(m_c);
                    m_body->elseThen();
                    m_body->localGet(m_a);
                    m_body->localGet(m_b);
                    callHelper(Helper::StringEquals);
                    m_body->localSet(m_c);
                    m_body->end();
                }
                m_body->end();
            }
            m_body->end();
        }
        m_body->end();
    }
    m_body->end();
}

// Strict equality of a value with a constant string that is an atom (bytecode string constants
// are identifiers), into m_c: 0 unequal, 1 equal, 2 unknown. The same cell is equal; another tag
// (a cell is never strictly equal to a non-cell) or a cell that is no string is unequal; a string
// whose text is an atom is equal exactly when it is the same atom, since two atoms never hold the
// same text; a string of another length (a rope's is in the rope) is unequal. Of the same length,
// a string made at run time (decoded text) compares with a constant of up to 16 characters of 8
// bits here, word by word against the constant's characters. Only ropes, 16-bit strings and longer
// constants of that length stay unknown. Returns false, emitting nothing, for other constants.
bool Compiler::strictEqualsAtom(VirtualRegister constant, VirtualRegister other, uint32_t otherTag)
{
    JSValue value = codeBlock()->getConstant(constant);
    if (!value.isString())
        return false;
    StringImpl* impl = asString(value)->tryGetValueImpl();
    if (!impl || !impl->isAtom())
        return false;
    constexpr unsigned maxInlineCharacters = 16;
    auto setUnknownUnless = [&](uint32_t equalLengthLocal) {
        // 2 for the same length, else 0
        m_body->localGet(equalLengthLocal);
        m_body->i32Const(1);
        m_body->op(Op::I32Shl);
        m_body->localSet(m_c);
    };
    m_body->i32Const(0);
    m_body->localSet(m_c);
    m_body->localGet(otherTag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    {
        loadPayload(other);
        m_body->localTee(m_a);
        loadPayload(constant);
        m_body->localTee(m_d);
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        m_body->i32Const(1);
        m_body->localSet(m_c);
        m_body->elseThen();
        {
            cellType(m_a);
            m_body->i32Const(StringType);
            m_body->op(Op::I32Eq);
            m_body->ifThen();
            {
                m_body->localGet(m_a);
                m_body->i32Load(JSString::offsetOfValue());
                m_body->localTee(m_b);
                m_body->i32Const(JSString::isRopeInPointer);
                m_body->op(Op::I32And);
                m_body->ifThen();
                {
                    m_body->localGet(m_a);
                    m_body->i32Load(JSRopeString::offsetOfLength());
                    m_body->i32Const(impl->length());
                    m_body->op(Op::I32Eq);
                    m_body->localSet(m_e);
                    setUnknownUnless(m_e);
                }
                m_body->elseThen();
                {
                    m_body->localGet(m_b);
                    m_body->i32Load(StringImpl::flagsOffset());
                    m_body->localTee(m_e);
                    m_body->i32Const(StringImpl::flagIsAtom());
                    m_body->op(Op::I32And);
                    m_body->ifThen();
                    m_body->localGet(m_b);
                    m_body->localGet(m_d);
                    m_body->i32Load(JSString::offsetOfValue());
                    m_body->op(Op::I32Eq);
                    m_body->localSet(m_c);
                    m_body->elseThen();
                    {
                        m_body->localGet(m_b);
                        m_body->i32Load(StringImpl::lengthMemoryOffset());
                        m_body->i32Const(impl->length());
                        m_body->op(Op::I32Eq);
                        m_body->localSet(m_g);
                        setUnknownUnless(m_g);
                        if (impl->is8Bit() && impl->length() <= maxInlineCharacters) {
                            // The same length and 8 bits: the characters
                            m_body->localGet(m_e);
                            m_body->i32Const(StringImpl::flagIs8Bit());
                            m_body->op(Op::I32And);
                            m_body->i32Const(0);
                            m_body->op(Op::I32Ne);
                            m_body->localGet(m_g);
                            m_body->op(Op::I32And);
                            m_body->ifThen();
                            m_body->localGet(m_b);
                            m_body->i32Load(StringImpl::dataOffset());
                            m_body->localSet(m_b);
                            m_body->i32Const(1);
                            auto characters = impl->span8();
                            for (unsigned offset = 0; offset < characters.size();) {
                                unsigned size = std::min<unsigned>(characters.size() - offset, 8);
                                size = size >= 8 ? 8 : size >= 4 ? 4 : size >= 2 ? 2 : 1;
                                uint64_t bits = 0;
                                for (unsigned i = 0; i < size; ++i)
                                    bits |= static_cast<uint64_t>(characters[offset + i]) << (8 * i);
                                m_body->localGet(m_b);
                                if (size == 8) {
                                    m_body->i64Load(offset);
                                    m_body->i64Const(static_cast<int64_t>(bits));
                                    m_body->op(Op::I64Eq);
                                } else {
                                    if (size == 4)
                                        m_body->i32Load(offset);
                                    else if (size == 2)
                                        m_body->i32Load16U(offset);
                                    else
                                        m_body->i32Load8U(offset);
                                    m_body->i32Const(static_cast<int32_t>(bits));
                                    m_body->op(Op::I32Eq);
                                }
                                m_body->op(Op::I32And);
                                offset += size;
                            }
                            m_body->localSet(m_c);
                            m_body->end();
                        }
                    }
                    m_body->end();
                }
                m_body->end();
            }
            m_body->end();
        }
        m_body->end();
    }
    m_body->end();
    return true;
}

void Compiler::emitToBoolean(const Operand& operand)
{
    auto tagIs = [&](int32_t tag) {
        m_body->localGet(m_t1);
        m_body->i32Const(tag);
        m_body->op(Op::I32Eq);
    };
    load(operand, m_t1, m_a);
    m_body->localGet(m_a);
    m_body->i32Const(0);
    m_body->op(Op::I32Ne);
    m_body->localSet(m_c);
    tagIs(int32Tag);
    tagIs(booleanTag);
    m_body->op(Op::I32Or);
    m_body->localSet(m_e);
    m_body->localGet(m_t1);
    m_body->i32Const(1);
    m_body->op(Op::I32Or);
    m_body->i32Const(static_cast<int32_t>(JSValue::NullTag));
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    m_body->i32Const(0);
    m_body->localSet(m_c);
    m_body->i32Const(1);
    m_body->localSet(m_e);
    m_body->end();
    tagIs(cellTag);
    m_body->ifThen();
    cellType(m_a);
    m_body->i32Const(ObjectType);
    m_body->op(Op::I32GeU);
    m_body->localGet(m_a);
    m_body->i32Load8U(JSCell::typeInfoFlagsOffset());
    m_body->i32Const(MasqueradesAsUndefined);
    m_body->op(Op::I32And);
    m_body->op(Op::I32Eqz);
    m_body->op(Op::I32And);
    m_body->localTee(m_e);
    m_body->localSet(m_c);
    // Only the empty string is false, and every empty string is the VM's one (which JSC's own
    // JITs rely on too)
    cellType(m_a);
    m_body->i32Const(StringType);
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    m_body->localGet(m_a);
    m_body->i32Const(static_cast<int32_t>(reinterpret_cast<uintptr_t>(jsEmptyString(m_vm))));
    m_body->op(Op::I32Ne);
    m_body->localSet(m_c);
    m_body->i32Const(1);
    m_body->localSet(m_e);
    m_body->end();
    m_body->end();
    // A double: neither 0, -0 nor NaN
    m_body->localGet(m_t1);
    m_body->i32Const(lowestTag);
    m_body->op(Op::I32LtU);
    m_body->ifThen();
    loadNumber(operand, m_t1);
    m_body->localTee(m_x);
    m_body->f64Const(0);
    m_body->op(Op::F64Lt);
    m_body->localGet(m_x);
    m_body->f64Const(0);
    m_body->op(Op::F64Gt);
    m_body->op(Op::I32Or);
    m_body->localSet(m_c);
    m_body->i32Const(1);
    m_body->localSet(m_e);
    m_body->end();
}

void Compiler::emitToBooleanFunction()
{
    // (tag, payload, context)
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32 };
    m_helperContext = 2;
    emitFastPathFunction(parameters, [&] {
        emitToBoolean(Operand::value(0, 1));
        m_body->localGet(m_e);
        m_body->ifThen(ValueType::I32);
        m_body->localGet(m_c);
        m_body->elseThen();
        contextField(OBJECT_OFFSETOF(Context, globalObject));
        m_body->localGet(0);
        m_body->localGet(1);
        m_body->i32Const(reinterpret_cast<uintptr_t>(&toBooleanFromCompiledCode));
        m_body->callIndirect(toBooleanType());
        m_body->end();
        m_body->localSet(m_next);
    });
}

void Compiler::toBoolean(VirtualRegister reg)
{
    if (reg.isConstant()) {
        TriState known = codeBlock()->getConstant(reg).pureToBoolean();
        if (known != TriState::Indeterminate) {
            m_body->i32Const(known == TriState::True);
            return;
        }
    }
    // An int32 or a boolean: the payload
    static_assert(booleanTag == int32Tag - 1);
    if (auto tag = knownTag(reg); tag == int32Tag || tag == booleanTag) {
        loadPayload(reg);
        return;
    }
    loadTag(reg);
    m_body->localTee(m_t1);
    m_body->i32Const(booleanTag);
    m_body->op(Op::I32GeU);
    m_body->ifThen(ValueType::I32);
    loadPayload(reg);
    m_body->elseThen();
    m_body->localGet(m_t1);
    loadPayload(reg);
    pushContext();
    callHelper(Helper::ToBoolean);
    m_body->end();
}

// The bytecode generator emits these only when both operands are uint32 (`a >>> b` without its
// op_unsigned, or a constant int32 of at least 0): their payloads compare unsigned without a tag
// check, like the interpreter's compareUnsignedOp and compareUnsignedJumpOp
template<typename Bytecode>
void Compiler::emitUnsignedCompare(const JSInstructionStream::Ref& instruction, unsigned block, uint8_t i32Op)
{
    auto bytecode = instruction->as<Bytecode>();
    auto compare = [&] {
        loadPayload(bytecode.m_lhs);
        loadPayload(bytecode.m_rhs);
        m_body->op(i32Op);
    };
    if constexpr (requires { bytecode.m_targetLabel; }) {
        compare();
        jumpIf(targetOf(instruction, bytecode.m_targetLabel.target()), block);
    } else
        storeTagWithPayload(bytecode.m_dst, booleanTag, compare);
}

void Compiler::emitInstanceOf(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpInstanceof>();
    loadTag(bytecode.m_value);
    loadPayload(bytecode.m_value);
    loadTag(bytecode.m_constructor);
    loadPayload(bytecode.m_constructor);
    metadataAddress(&bytecode.metadata(codeBlock()));
    registerAddress(bytecode.m_dst);
    pushContext();
    callHelper(Helper::InstanceOf);
    m_body->localSet(m_next);
    endFastPaths(llint_slow_path_instanceof, instruction);
}

// Links of a prototype chain the runtime's instanceOf walks before it leaves the rest to C++
constexpr int32_t maximumInstanceOfWalk = 64;

// (value tag and payload, constructor tag and payload, the metadata, destination address, context) -> 1
// when done: slow_path_instanceof on its cached path, else 0 and the site calls it. Symbol.hasInstance
// and prototype come from the instruction's two caches, which hold only data properties, so no
// getter is skipped; a constructor that is no object (a TypeError), a custom Symbol.hasInstance, a
// prototype that is no object, any cache miss and a chain with an object that overrides
// [[GetPrototypeOf]] (Proxy) or has a poly proto structure are left to C++. No allocation and no
// call, so no safepoint.
void Compiler::emitInstanceOfFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    constexpr uint32_t valueTag = 0, valuePayload = 1, constructorTag = 2, constructorPayload = 3, metadata = 4, dstAddress = 5;
    m_helperContext = 6;
    const Operand dst = Operand::at(dstAddress);
    auto fail = [&] {
        m_body->i32Const(0);
        m_body->returnValue();
    };
    auto failIf = [&] {
        m_body->ifThen(Hint::Unlikely);
        fail();
        m_body->end();
    };
    auto result = [&](bool value) {
        m_body->i32Const(value);
        m_body->localSet(m_c);
        storeBoolean(dst, m_c);
        m_body->i32Const(1);
        m_body->returnValue();
    };
    auto isObject = [&](uint32_t cellLocal) {
        cellType(cellLocal);
        m_body->i32Const(ObjectType);
        m_body->op(Op::I32GeU);
    };
    auto flagSet = [&](uint32_t cellLocal, unsigned flag) {
        m_body->localGet(cellLocal);
        m_body->i32Load8U(JSCell::typeInfoFlagsOffset());
        m_body->i32Const(flag);
        m_body->op(Op::I32And);
    };
    // The constructor's property through the cache at `cache` in the metadata into m_a (tag) and
    // m_b (payload), like tryCachedGetByID: an own property of either structure or a prototype's.
    // Unset gives undefined, which neither access takes, so it fails like every other mode or miss.
    auto cachedRead = [&](ptrdiff_t cache) {
        auto mode = [&](GetByIdMode value) {
            m_body->localGet(m_t1);
            m_body->i32Const(static_cast<int32_t>(value));
            m_body->op(Op::I32Eq);
        };
        auto structureIs = [&](ptrdiff_t offset) {
            m_body->localGet(m_e);
            m_body->localGet(metadata);
            m_body->i32Load(cache + offset);
            m_body->op(Op::I32Eq);
        };
        m_body->localGet(constructorPayload);
        m_body->i32Load(JSCell::structureIDOffset());
        m_body->localSet(m_e);
        m_body->localGet(metadata);
        m_body->i32Load8U(cache + OBJECT_OFFSETOF(GetByIdModeMetadata, mode));
        m_body->localSet(m_t1);
        m_body->block();
        mode(GetByIdMode::Default);
        structureIs(OBJECT_OFFSETOF(GetByIdModeMetadata, defaultMode.structureID));
        m_body->op(Op::I32And);
        m_body->ifThen();
        m_body->localGet(metadata);
        m_body->i32Load(cache + OBJECT_OFFSETOF(GetByIdModeMetadata, defaultMode.cachedOffset));
        m_body->localSet(m_t2);
        loadProperty(constructorPayload, m_t2);
        m_body->br(1);
        m_body->end();
        mode(GetByIdMode::Default);
        structureIs(OBJECT_OFFSETOF(GetByIdModeMetadata, defaultMode.secondStructureID));
        m_body->op(Op::I32And);
        m_body->ifThen();
        m_body->localGet(metadata);
        m_body->i32Load16S(cache + OBJECT_OFFSETOF(GetByIdModeMetadata, secondCachedOffset));
        m_body->localSet(m_t2);
        loadProperty(constructorPayload, m_t2);
        m_body->br(1);
        m_body->end();
        mode(GetByIdMode::ProtoLoad);
        structureIs(OBJECT_OFFSETOF(GetByIdModeMetadata, protoLoadMode.structureID));
        m_body->op(Op::I32And);
        m_body->ifThen();
        m_body->localGet(metadata);
        m_body->i32Load(cache + OBJECT_OFFSETOF(GetByIdModeMetadata, protoLoadMode.cachedOffset));
        m_body->localSet(m_t2);
        m_body->localGet(metadata);
        m_body->i32Load(cache + OBJECT_OFFSETOF(GetByIdModeMetadata, protoLoadMode.cachedSlot));
        m_body->localSet(m_d);
        loadProperty(m_d, m_t2);
        m_body->br(1);
        m_body->end();
        fail();
        m_body->end();
    };
    emitFastPathFunction(parameters, [&] {
        m_body->localGet(constructorTag);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Ne);
        failIf();
        isObject(constructorPayload);
        m_body->op(Op::I32Eqz);
        failIf();

        // Symbol.hasInstance is Function.prototype's of the global object, which takes the
        // constructor's prototype when its structure says so (not a bound function's)
        cachedRead(OBJECT_OFFSETOF(OpInstanceof::Metadata, m_hasInstanceModeMetadata));
        m_body->localGet(m_a);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Ne);
        m_body->localGet(m_b);
        contextField(OBJECT_OFFSETOF(Context, globalObject));
        m_body->i32Load(JSGlobalObject::offsetOfFunctionProtoHasInstanceSymbolFunction());
        m_body->op(Op::I32Ne);
        m_body->op(Op::I32Or);
        flagSet(constructorPayload, ImplementsDefaultHasInstance);
        m_body->op(Op::I32Eqz);
        m_body->op(Op::I32Or);
        failIf();

        // A value that is no object is no instance, before prototype is read
        m_body->localGet(valueTag);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Ne);
        m_body->ifThen();
        result(false);
        m_body->end();
        isObject(valuePayload);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        result(false);
        m_body->end();

        cachedRead(OBJECT_OFFSETOF(OpInstanceof::Metadata, m_prototypeModeMetadata));
        m_body->localGet(m_a);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Ne);
        failIf();
        isObject(m_b);
        m_body->op(Op::I32Eqz);
        failIf();

        // The value's prototypes as JSObject::getPrototype gives them: the structure's stored one
        m_body->localGet(valuePayload);
        m_body->localSet(m_d);
        m_body->i32Const(maximumInstanceOfWalk);
        m_body->localSet(m_e);
        m_body->loop();
        {
            flagSet(m_d, OverridesGetPrototype);
            failIf();
            m_body->localGet(m_d);
            m_body->i32Load(JSCell::structureIDOffset());
            m_body->i32Const(~static_cast<int32_t>(StructureID::nukedStructureIDBit));
            m_body->op(Op::I32And);
            m_body->localTee(m_g);
            m_body->i32Load(Structure::prototypeOffset() + PayloadOffset);
            m_body->localSet(m_d);
            m_body->localGet(m_g);
            m_body->i32Load(Structure::prototypeOffset() + TagOffset);
            m_body->localTee(m_t1);
            m_body->i32Const(static_cast<int32_t>(JSValue::NullTag));
            m_body->op(Op::I32Eq);
            m_body->ifThen();
            result(false);
            m_body->end();
            // A poly proto structure stores the empty value
            m_body->localGet(m_t1);
            m_body->i32Const(cellTag);
            m_body->op(Op::I32Ne);
            failIf();
            m_body->localGet(m_d);
            m_body->localGet(m_b);
            m_body->op(Op::I32Eq);
            m_body->ifThen();
            result(true);
            m_body->end();
            m_body->localGet(m_e);
            m_body->i32Const(1);
            m_body->op(Op::I32Sub);
            m_body->localTee(m_e);
            m_body->brIf(0);
        }
        m_body->end();
    });
}

void Compiler::emitTypeOf(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpTypeof>();
    loadTag(bytecode.m_value);
    loadPayload(bytecode.m_value);
    registerAddress(bytecode.m_dst);
    callHelper(Helper::TypeOf);
    m_body->localSet(m_next);
    endFastPaths(slow_path_typeof, instruction);
}

// (tag, payload, destination address) -> 1 when it stored the VM's type string, like
// jsTypeStringForValue: of every value but the objects that masquerade as undefined or whose class
// may make them callable, whose answer depends on the realm or the class, else 0 and the site
// calls slow_path_typeof
void Compiler::emitTypeOfFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32 };
    constexpr uint32_t tag = 0, payload = 1, dstAddress = 2;
    const Operand dst = Operand::at(dstAddress);
    auto& strings = m_vm.smallStrings;
    auto store = [&](JSString* string) {
        m_body->i32Const(reinterpret_cast<uintptr_t>(string));
        m_body->localSet(m_c);
        storeCell(dst, m_c);
        m_body->i32Const(1);
        m_body->returnValue();
    };
    auto storeIf = [&](JSString* string) {
        m_body->ifThen();
        store(string);
        m_body->end();
    };
    auto tagIs = [&](int32_t value) {
        m_body->localGet(tag);
        m_body->i32Const(value);
        m_body->op(Op::I32Eq);
    };
    auto typeIs = [&](JSType type) {
        m_body->localGet(m_a);
        m_body->i32Const(type);
        m_body->op(Op::I32Eq);
    };
    emitFastPathFunction(parameters, [&] {
        tagIs(static_cast<int32_t>(JSValue::UndefinedTag));
        storeIf(strings.undefinedString());
        tagIs(static_cast<int32_t>(JSValue::NullTag));
        storeIf(strings.objectString());
        tagIs(booleanTag);
        storeIf(strings.booleanString());
        isNumberTag(tag);
        storeIf(strings.numberString());
        tagIs(cellTag);
        m_body->ifThen();
        {
            cellType(payload);
            m_body->localSet(m_a);
            typeIs(StringType);
            storeIf(strings.stringString());
            typeIs(SymbolType);
            storeIf(strings.symbolString());
            typeIs(HeapBigIntType);
            storeIf(strings.bigintString());
            m_body->localGet(payload);
            m_body->i32Load8U(JSCell::typeInfoFlagsOffset());
            m_body->localSet(m_b);
            // Callable without a call into its class (isCallable), unless it masquerades
            typeIs(JSFunctionType);
            typeIs(InternalFunctionType);
            m_body->op(Op::I32Or);
            m_body->localGet(m_b);
            m_body->i32Const(MasqueradesAsUndefined);
            m_body->op(Op::I32And);
            m_body->op(Op::I32Eqz);
            m_body->op(Op::I32And);
            storeIf(strings.functionString());
            // Any other object whose class leaves getCallData alone (masquerading functions have
            // the flag tested here)
            m_body->localGet(m_a);
            m_body->i32Const(ObjectType);
            m_body->op(Op::I32GeU);
            m_body->localGet(m_b);
            m_body->i32Const(MasqueradesAsUndefined | OverridesGetCallData);
            m_body->op(Op::I32And);
            m_body->op(Op::I32Eqz);
            m_body->op(Op::I32And);
            storeIf(strings.objectString());
        }
        m_body->end();
    });
}

// The class of a value for is_callable, typeof_is_object and typeof_is_function (JSValue::isCallable,
// jsTypeofIsObject, jsTypeofIsFunction): a primitive but null (strings, symbols and BigInts too, no
// objects), null, an object that is not callable, a callable one (JSFunction, InternalFunction), or
// unknown: an object that masquerades as undefined (its answer depends on the realm) or whose class
// may make it callable (OverridesGetCallData: proxies, callable objects of WebCore), which C++ asks
enum TypeClass : int32_t { PrimitiveClass, NullClass, ObjectClass, CallableClass, UnknownClass };

template<typename Value>
static void pushTypeClassTest(FunctionBody& body, OpcodeID opcode, const Value& typeClass)
{
    switch (opcode) {
    case op_typeof_is_object:
        // NullClass or ObjectClass
        typeClass();
        body.i32Const(NullClass);
        body.op(Op::I32Sub);
        body.i32Const(ObjectClass - NullClass);
        body.op(Op::I32LeU);
        return;
    case op_is_callable:
    case op_typeof_is_function:
        typeClass();
        body.i32Const(CallableClass);
        body.op(Op::I32Eq);
        return;
    default:
        RELEASE_ASSERT_NOT_REACHED();
    }
}

void Compiler::emitTypeClassTest(const JSInstructionStream::Ref& instruction, VirtualRegister dst, VirtualRegister operand, SlowPath slowPath)
{
    ResultScope result(*this, dst, booleanTag);
    loadTag(operand);
    loadPayload(operand);
    callHelper(Helper::TypeClass);
    m_body->localTee(m_c);
    m_body->i32Const(UnknownClass);
    m_body->op(Op::I32Ne);
    m_body->ifThen(Hint::Likely);
    storeTagWithPayload(dst, booleanTag, [&] {
        pushTypeClassTest(*m_body, instruction->opcodeID(), [&] { m_body->localGet(m_c); });
    });
    m_body->elseThen();
    callSlowPath(slowPath, instruction);
    resultFromMemory();
    m_body->end();
}

// (tag, payload) -> its TypeClass, in each module that calls it (V8 inlines it)
void Compiler::emitTypeClassFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t tag = 0, payload = 1;
    uint32_t type = m_body->addLocal(ValueType::I32);
    uint32_t flags = m_body->addLocal(ValueType::I32);
    auto returnClass = [&](TypeClass typeClass) {
        m_body->i32Const(typeClass);
        m_body->returnValue();
    };
    m_body->localGet(tag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    m_body->ifThen();
    m_body->localGet(tag);
    m_body->i32Const(static_cast<int32_t>(JSValue::NullTag));
    m_body->op(Op::I32Eq);
    m_body->returnValue();
    m_body->end();
    static_assert(PrimitiveClass == 0 && NullClass == 1);
    cellType(payload);
    m_body->localTee(type);
    m_body->i32Const(ObjectType);
    m_body->op(Op::I32LtU);
    m_body->ifThen();
    returnClass(PrimitiveClass);
    m_body->end();
    m_body->localGet(payload);
    m_body->i32Load8U(JSCell::typeInfoFlagsOffset());
    m_body->localTee(flags);
    m_body->i32Const(MasqueradesAsUndefined);
    m_body->op(Op::I32And);
    m_body->ifThen();
    returnClass(UnknownClass);
    m_body->end();
    m_body->localGet(type);
    m_body->i32Const(JSFunctionType);
    m_body->op(Op::I32Eq);
    m_body->localGet(type);
    m_body->i32Const(InternalFunctionType);
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32Or);
    m_body->ifThen();
    returnClass(CallableClass);
    m_body->end();
    m_body->localGet(flags);
    m_body->i32Const(OverridesGetCallData);
    m_body->op(Op::I32And);
    m_body->ifThen();
    returnClass(UnknownClass);
    m_body->end();
    m_body->i32Const(ObjectClass);
    m_body = main;
}

void Compiler::emitInByVal(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpInByVal>();
    ResultScope result(*this, bytecode.m_dst, booleanTag);
    loadTag(bytecode.m_base);
    loadPayload(bytecode.m_base);
    loadTag(bytecode.m_property);
    loadPayload(bytecode.m_property);
    pushContext();
    callHelper(Helper::InByVal);
    m_body->localTee(m_c);
    m_body->ifThen(Hint::Likely);
    storeTagWithPayload(bytecode.m_dst, booleanTag, [&] {
        m_body->localGet(m_c);
        m_body->i32Const(InTrue);
        m_body->op(Op::I32Eq);
    });
    m_body->elseThen();
    callSlowPath(inByValFromCompiledCode, instruction);
    resultFromMemory();
    m_body->end();
}

void Compiler::emitInById(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpInById>();
    ResultScope result(*this, bytecode.m_dst, booleanTag);
    loadTag(bytecode.m_base);
    loadPayload(bytecode.m_base);
    m_body->i32Const(reinterpret_cast<uintptr_t>(codeBlock()->identifier(bytecode.m_property).impl()));
    callHelper(Helper::InById);
    m_body->localTee(m_c);
    m_body->ifThen(Hint::Likely);
    storeTagWithPayload(bytecode.m_dst, booleanTag, [&] {
        m_body->localGet(m_c);
        m_body->i32Const(InTrue);
        m_body->op(Op::I32Eq);
    });
    m_body->elseThen();
    callSlowPath(inByIdFromCompiledCode, instruction);
    resultFromMemory();
    m_body->end();
}

// With `byUid` (inById) (base tag, base payload, uid of a name) -> InResult, else
// (base tag, base payload, key tag, key payload, context) -> InResult, without a call or an
// allocation. Of an object only:
// - an int32 index of an array or a plain object with an int32, double or contiguous butterfly
//   within its public length and no hole: true;
// - a hole or an index beyond the length of an array of one of the realm's original structures:
//   false while the realm's array prototype chain is sane and it has no bad time (both in the
//   context, as for the holes that getByValFastPaths reads), the chain then has no indexed
//   property; the same for a plain object whose prototype is the realm's Object.prototype;
// - a string key: the entry of the VM's megamorphic cache of reads for the base's structure
//   and the key's atom in this epoch, which hasMegamorphic fills (no object with its own lookup or
//   proxy in the chain): a holder or none; without one a key that names an index (keyIndex) as
//   the int32.
// Everything else is unknown: negative indices (names), doubles, symbols, other objects, primitives
// as the base (a TypeError).
void Compiler::emitInByValFunction(bool byUid)
{
    using Entry = MegamorphicCache::LoadEntry;
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    auto taken = std::span { parameters }.first(byUid ? 3 : std::size(parameters));
    m_body = &m_module.addFunction(m_module.addType(taken, result), taken.size());
    constexpr uint32_t baseTag = 0, base = 1, keyTag = 2, key = 3, context = 4;
    m_helperContext = byUid ? noLocal : context;
    uint32_t type = m_body->addLocal(ValueType::I32);
    uint32_t shape = m_body->addLocal(ValueType::I32);
    uint32_t butterfly = m_body->addLocal(ValueType::I32);
    uint32_t element = m_body->addLocal(ValueType::I32);
    uint32_t structure = m_body->addLocal(ValueType::I32);
    uint32_t uid = byUid ? 2 : m_body->addLocal(ValueType::I32);
    auto returnResult = [&](InResult inResult) {
        m_body->i32Const(inResult);
        m_body->returnValue();
    };
    m_body->localGet(baseTag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    m_body->ifThen();
    returnResult(InUnknown);
    m_body->end();
    cellType(base);
    m_body->localTee(type);
    m_body->i32Const(ObjectType);
    m_body->op(Op::I32LtU);
    m_body->ifThen();
    returnResult(InUnknown);
    m_body->end();
    m_body->localGet(base);
    m_body->i32Load(JSCell::structureIDOffset());
    m_body->localSet(structure);

    if (!byUid) {
        m_body->localGet(keyTag);
        m_body->i32Const(int32Tag);
        m_body->op(Op::I32Eq);
        m_body->localGet(key);
        m_body->i32Const(0);
        m_body->op(Op::I32GeS);
        m_body->op(Op::I32And);
        m_body->ifThen();
        {
            m_body->localGet(base);
            m_body->i32Load8U(JSCell::indexingTypeAndMiscOffset());
            m_body->i32Const(IndexingShapeMask);
            m_body->op(Op::I32And);
            m_body->localTee(shape);
            // Int32Shape, DoubleShape or ContiguousShape
            m_body->i32Const(Int32Shape);
            m_body->op(Op::I32Sub);
            m_body->i32Const(ContiguousShape - Int32Shape);
            m_body->op(Op::I32GtU);
            m_body->ifThen();
            // No elements at all: of a plain object still the answer below, its chain's elements
            m_body->localGet(shape);
            m_body->localGet(type);
            m_body->i32Const(FinalObjectType);
            m_body->op(Op::I32Ne);
            m_body->op(Op::I32Or);
            m_body->ifThen();
            returnResult(InUnknown);
            m_body->end();
            m_body->elseThen();
            m_body->localGet(base);
            m_body->i32Load(JSObject::butterflyOffset());
            m_body->localTee(butterfly);
            m_body->i32Const(Butterfly::offsetOfPublicLength());
            m_body->op(Op::I32Add);
            m_body->i32Load(0);
            m_body->localGet(key);
            m_body->op(Op::I32GtU);
            m_body->ifThen();
            {
                // Within the length: an own element unless a hole, of an object without its own lookup
                m_body->localGet(butterfly);
                m_body->localGet(key);
                m_body->i32Const(3);
                m_body->op(Op::I32Shl);
                m_body->op(Op::I32Add);
                m_body->localSet(element);
                m_body->localGet(shape);
                m_body->i32Const(DoubleShape);
                m_body->op(Op::I32Eq);
                m_body->ifThen(ValueType::I32);
                m_body->localGet(element);
                m_body->f64Load(0);
                m_body->localGet(element);
                m_body->f64Load(0);
                m_body->op(Op::F64Eq);
                m_body->elseThen();
                m_body->localGet(element);
                m_body->i32Load(TagOffset);
                m_body->i32Const(emptyTag);
                m_body->op(Op::I32Ne);
                m_body->end();
                m_body->localGet(type);
                m_body->i32Const(ArrayType);
                m_body->op(Op::I32Eq);
                m_body->localGet(type);
                m_body->i32Const(DerivedArrayType);
                m_body->op(Op::I32Eq);
                m_body->op(Op::I32Or);
                m_body->localGet(type);
                m_body->i32Const(FinalObjectType);
                m_body->op(Op::I32Eq);
                m_body->op(Op::I32Or);
                m_body->op(Op::I32And);
                m_body->ifThen();
                returnResult(InTrue);
                m_body->end();
            }
            m_body->end();
            m_body->end();
            // A hole or beyond the length: false only for the realm's own arrays and for plain
            // objects whose prototype is its Object.prototype, with a sane chain
            m_body->localGet(type);
            m_body->i32Const(FinalObjectType);
            m_body->op(Op::I32Eq);
            m_body->localGet(structure);
            m_body->i32Load(Structure::prototypeOffset() + TagOffset);
            m_body->i32Const(cellTag);
            m_body->op(Op::I32Eq);
            m_body->localGet(structure);
            m_body->i32Load(Structure::prototypeOffset() + PayloadOffset);
            contextField(OBJECT_OFFSETOF(Context, objectPrototype));
            m_body->op(Op::I32Eq);
            m_body->op(Op::I32And);
            m_body->op(Op::I32And);
            for (IndexingType indexingType : { ArrayWithInt32, ArrayWithDouble, ArrayWithContiguous, CopyOnWriteArrayWithInt32, CopyOnWriteArrayWithDouble, CopyOnWriteArrayWithContiguous }) {
                m_body->localGet(structure);
                contextField(OBJECT_OFFSETOF(Context, originalArrayStructures) + arrayIndexFromIndexingType(indexingType) * sizeof(StructureID));
                m_body->op(Op::I32Eq);
                m_body->op(Op::I32Or);
            }
            for (ptrdiff_t watchpoint : { OBJECT_OFFSETOF(Context, arrayPrototypeChainIsSane), OBJECT_OFFSETOF(Context, havingABadTime) }) {
                contextField(watchpoint);
                m_body->i32Load8U(WatchpointSet::offsetOfState());
                m_body->i32Const(IsInvalidated);
                m_body->op(Op::I32Ne);
                m_body->op(Op::I32And);
            }
            m_body->ifThen();
            returnResult(InFalse);
            m_body->end();
            returnResult(InUnknown);
        }
        m_body->end();

        m_body->localGet(keyTag);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Ne);
        m_body->ifThen();
        returnResult(InUnknown);
        m_body->end();
    }
    // InUnknown for other keys and without an entry
    static_assert(InUnknown == 0);
    m_body->block();
    std::optional<uint32_t> miss;
    if (!byUid) {
        miss = m_body->depth();
        keyUid(key, uid, miss);
    }
    findMegamorphicEntry(structure, uid, MegamorphicCache::structureIDHashShift2,
        MegamorphicCache::loadCachePrimaryMask, MegamorphicCache::offsetOfLoadCachePrimaryEntries(),
        MegamorphicCache::structureIDHashShift3, MegamorphicCache::loadCacheSecondaryMask, MegamorphicCache::offsetOfLoadCacheSecondaryEntries(),
        sizeof(Entry), Entry::offsetOfStructureID(), Entry::offsetOfUid(), Entry::offsetOfEpoch(), miss);
    // No holder: absent
    m_body->i32Load(Entry::offsetOfHolder());
    m_body->op(Op::I32Eqz);
    m_body->ifThen(ValueType::I32);
    m_body->i32Const(InFalse);
    m_body->elseThen();
    m_body->i32Const(InTrue);
    m_body->end();
    m_body->returnValue();
    m_body->end();
    if (!byUid) {
        // A string that names an index: the element
        m_body->localGet(key);
        callHelper(Helper::KeyIndex);
        m_body->localTee(element);
        m_body->i32Const(0);
        m_body->op(Op::I32GeS);
        m_body->ifThen();
        m_body->localGet(baseTag);
        m_body->localGet(base);
        m_body->i32Const(int32Tag);
        m_body->localGet(element);
        m_body->localGet(context);
        callHelper(Helper::InByVal);
        m_body->returnValue();
        m_body->end();
    }
    m_body->i32Const(InUnknown);
    m_body = main;
}

// The enumerator its structure caches, like the LLInt's fast path: a cell without indexed
// properties whose structure's rare data holds an enumerator that is valid without a walk of the
// prototype chain (the rare data drops it on changes that would make it stale); anything else
// (undefined and null, primitives, indexed properties, no or a chain checked enumerator) to C++
void Compiler::emitGetPropertyEnumerator(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpGetPropertyEnumerator>();
    ResultScope result(*this, bytecode.m_dst, cellTag);
    beginFastPaths();
    loadTag(bytecode.m_base);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->ifThen(Hint::Likely);
    {
        loadPayload(bytecode.m_base);
        m_body->localTee(m_a);
        m_body->i32Load8U(JSCell::indexingTypeAndMiscOffset());
        m_body->i32Const(IndexingTypeMask);
        m_body->op(Op::I32And);
        m_body->i32Const(ArrayWithUndecided);
        m_body->op(Op::I32LeU);
        m_body->ifThen(Hint::Likely);
        static_assert(sizeof(StructureID) == sizeof(Structure*));
        m_body->localGet(m_a);
        m_body->i32Load(JSCell::structureIDOffset());
        m_body->i32Load(Structure::previousOrRareDataOffset());
        m_body->localTee(m_b);
        m_body->ifThen(Hint::Likely);
        // Rare data, not the previous structure
        m_body->localGet(m_b);
        m_body->i32Load8U(JSCell::typeInfoTypeOffset());
        m_body->i32Const(StructureType);
        m_body->op(Op::I32Ne);
        m_body->ifThen(Hint::Likely);
        m_body->localGet(m_b);
        m_body->i32Load(StructureRareData::offsetOfCachedPropertyNameEnumeratorAndFlag());
        m_body->localTee(m_c);
        m_body->i32Const(StructureRareData::cachedPropertyNameEnumeratorIsValidatedViaTraversingFlag);
        m_body->op(Op::I32And);
        m_body->localGet(m_c);
        m_body->op(Op::I32Eqz);
        m_body->op(Op::I32Or);
        m_body->op(Op::I32Eqz);
        m_body->ifThen(Hint::Likely);
        storeCell(bytecode.m_dst, m_c);
        fastPathDone();
        m_body->end();
        m_body->end();
        m_body->end();
        m_body->end();
    }
    m_body->end();
    endFastPaths(slow_path_get_property_enumerator, instruction);
}

void Compiler::emitEnumeratorNext(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpEnumeratorNext>();
    loadPayload(bytecode.m_mode);
    loadPayload(bytecode.m_index);
    loadTag(bytecode.m_base);
    loadPayload(bytecode.m_base);
    loadPayload(bytecode.m_enumerator);
    metadataAddress(&bytecode.metadata(codeBlock()).m_enumeratorMetadata);
    registerAddress(bytecode.m_propertyName);
    registerAddress(bytecode.m_mode);
    registerAddress(bytecode.m_index);
    callHelper(Helper::EnumeratorNext);
    m_body->localSet(m_next);
    endFastPaths(enumeratorNextFromCompiledCode, instruction);
}

// (mode, index, base tag, base payload, enumerator, address of the metadata's enumerator flags,
// addresses of the name, mode and index registers) -> 1 when it stored the next name, mode and
// index like JSPropertyNameEnumerator::computeNext, for an object base:
// - IndexedMode (from InitMode at index 0): an index within the enumerator's indexed length that is
//   an element of the base's int32, double or contiguous butterfly within its public length and no
//   hole (an own enumerable property of an array or plain object) whose name the VM's numeric
//   strings hold (NumericStrings::smallIntCache, below 1024, which enumeratorNextFromCompiledCode
//   fills); past the indexed length the structure's names follow from index 0, or the end;
// - OwnStructureMode: the next of the structure's names while the base still has the enumerator's
//   structure (its cached names are then its own enumerable properties);
// - the end of the names in any mode: the sentinel string.
// The rest (holes, other objects, a changed structure, GenericMode's checks) is the slow path's.
void Compiler::emitEnumeratorNextFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    constexpr uint32_t modeParameter = 0, indexParameter = 1, baseTag = 2, base = 3, enumerator = 4, flags = 5, nameAddress = 6, modeAddress = 7, indexAddress = 8;
    emitFastPathFunction(parameters, [&] {
        uint32_t mode = m_t1, index = m_b, name = m_c, type = m_a;
        auto fail = [&] {
            m_body->i32Const(0);
            m_body->returnValue();
        };
        auto enumeratorField = [&](ptrdiff_t offset) {
            m_body->localGet(enumerator);
            m_body->i32Load(offset);
        };
        auto sentinel = [&] {
            m_body->i32Const(reinterpret_cast<uintptr_t>(m_vm.smallStrings.sentinelString()));
            m_body->localSet(name);
        };
        m_body->localGet(baseTag);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Ne);
        m_body->ifThen();
        fail();
        m_body->end();
        cellType(base);
        m_body->localTee(type);
        m_body->i32Const(ObjectType);
        m_body->op(Op::I32LtU);
        m_body->ifThen();
        fail();
        m_body->end();
        m_body->localGet(modeParameter);
        m_body->localSet(mode);
        m_body->localGet(indexParameter);
        m_body->i32Const(1);
        m_body->op(Op::I32Add);
        m_body->localSet(index);
        m_body->localGet(mode);
        m_body->i32Const(JSPropertyNameEnumerator::InitMode);
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        m_body->i32Const(JSPropertyNameEnumerator::IndexedMode);
        m_body->localSet(mode);
        m_body->i32Const(0);
        m_body->localSet(index);
        m_body->end();

        // Branched to with the name, mode and index in their locals
        m_body->block();
        uint32_t storeDepth = m_body->depth();
        m_body->localGet(mode);
        m_body->i32Const(JSPropertyNameEnumerator::IndexedMode);
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        {
            m_body->localGet(index);
            enumeratorField(JSPropertyNameEnumerator::indexedLengthOffset());
            m_body->op(Op::I32LtU);
            m_body->ifThen();
            {
                // An element of an array or a plain object (no class of its own lookup)
                m_body->localGet(type);
                m_body->i32Const(ArrayType);
                m_body->op(Op::I32Eq);
                m_body->localGet(type);
                m_body->i32Const(DerivedArrayType);
                m_body->op(Op::I32Eq);
                m_body->op(Op::I32Or);
                m_body->localGet(type);
                m_body->i32Const(FinalObjectType);
                m_body->op(Op::I32Eq);
                m_body->op(Op::I32Or);
                m_body->op(Op::I32Eqz);
                m_body->ifThen();
                fail();
                m_body->end();
                m_body->localGet(base);
                m_body->i32Load8U(JSCell::indexingTypeAndMiscOffset());
                m_body->i32Const(IndexingShapeMask);
                m_body->op(Op::I32And);
                m_body->localTee(m_d);
                m_body->i32Const(Int32Shape);
                m_body->op(Op::I32Sub);
                m_body->i32Const(ContiguousShape - Int32Shape);
                m_body->op(Op::I32GtU);
                m_body->ifThen();
                fail();
                m_body->end();
                m_body->localGet(base);
                m_body->i32Load(JSObject::butterflyOffset());
                m_body->localTee(m_e);
                m_body->i32Const(Butterfly::offsetOfPublicLength());
                m_body->op(Op::I32Add);
                m_body->i32Load(0);
                m_body->localGet(index);
                m_body->op(Op::I32LeU);
                m_body->ifThen();
                fail();
                m_body->end();
                m_body->localGet(m_e);
                m_body->localGet(index);
                m_body->i32Const(3);
                m_body->op(Op::I32Shl);
                m_body->op(Op::I32Add);
                m_body->localSet(m_e);
                m_body->localGet(m_d);
                m_body->i32Const(DoubleShape);
                m_body->op(Op::I32Eq);
                m_body->ifThen(ValueType::I32);
                m_body->localGet(m_e);
                m_body->f64Load(0);
                m_body->localGet(m_e);
                m_body->f64Load(0);
                m_body->op(Op::F64Ne);
                m_body->elseThen();
                m_body->localGet(m_e);
                m_body->i32Load(TagOffset);
                m_body->i32Const(emptyTag);
                m_body->op(Op::I32Eq);
                m_body->end();
                m_body->ifThen();
                fail();
                m_body->end();
                // Its name, if the VM made the string already
                m_body->localGet(index);
                m_body->i32Const(NumericStrings::cacheSize);
                m_body->op(Op::I32GeU);
                m_body->ifThen();
                fail();
                m_body->end();
                m_body->localGet(index);
                m_body->i32Const(sizeof(NumericStrings::StringWithJSString));
                m_body->op(Op::I32Mul);
                m_body->i32Load(reinterpret_cast<uintptr_t>(m_vm.numericStrings.smallIntCache()) + NumericStrings::StringWithJSString::offsetOfJSString());
                m_body->localTee(name);
                m_body->op(Op::I32Eqz);
                m_body->ifThen();
                fail();
                m_body->end();
                m_body->br(m_body->depth() - storeDepth);
            }
            m_body->end();
            // Past the indexes: the end, or the structure's names
            sentinel();
            enumeratorField(JSPropertyNameEnumerator::endGenericPropertyIndexOffset());
            m_body->op(Op::I32Eqz);
            m_body->brIf(m_body->depth() - storeDepth);
            m_body->i32Const(JSPropertyNameEnumerator::OwnStructureMode);
            m_body->localSet(mode);
            m_body->i32Const(0);
            m_body->localSet(index);
        }
        m_body->end();
        // The end of the names
        sentinel();
        m_body->localGet(index);
        enumeratorField(JSPropertyNameEnumerator::endGenericPropertyIndexOffset());
        m_body->op(Op::I32GeU);
        m_body->localGet(mode);
        m_body->i32Const(JSPropertyNameEnumerator::OwnStructureMode | JSPropertyNameEnumerator::GenericMode);
        m_body->op(Op::I32And);
        m_body->i32Const(0);
        m_body->op(Op::I32Ne);
        m_body->op(Op::I32And);
        m_body->brIf(m_body->depth() - storeDepth);
        // A name of the structure the base still has
        m_body->localGet(mode);
        m_body->i32Const(JSPropertyNameEnumerator::OwnStructureMode);
        m_body->op(Op::I32Ne);
        m_body->localGet(index);
        enumeratorField(JSPropertyNameEnumerator::endStructurePropertyIndexOffset());
        m_body->op(Op::I32GeU);
        m_body->op(Op::I32Or);
        m_body->localGet(base);
        m_body->i32Load(JSCell::structureIDOffset());
        enumeratorField(JSPropertyNameEnumerator::cachedStructureIDOffset());
        m_body->op(Op::I32Ne);
        m_body->op(Op::I32Or);
        m_body->ifThen();
        fail();
        m_body->end();
        enumeratorField(JSPropertyNameEnumerator::cachedPropertyNamesVectorOffset());
        m_body->localGet(index);
        m_body->i32Const(2);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Add);
        m_body->i32Load(0);
        m_body->localTee(name);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        fail();
        m_body->end();
        m_body->end();

        storeCell(Operand::at(nameAddress), name);
        storeInt32(Operand::at(modeAddress), mode);
        storeInt32(Operand::at(indexAddress), index);
        m_body->localGet(flags);
        m_body->localGet(flags);
        m_body->i32Load8U(0);
        m_body->localGet(mode);
        m_body->op(Op::I32Or);
        m_body->i32Store8(0);
        fastPathDone();
    });
}

void Compiler::emitEnumeratorGetByVal(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpEnumeratorGetByVal>();
    loadTag(bytecode.m_base);
    loadPayload(bytecode.m_base);
    loadPayload(bytecode.m_mode);
    loadPayload(bytecode.m_index);
    loadPayload(bytecode.m_enumerator);
    metadataAddress(&bytecode.metadata(codeBlock()).m_enumeratorMetadata);
    registerAddress(bytecode.m_dst);
    pushContext();
    callHelper(Helper::EnumeratorGetByVal);
    m_body->localSet(m_next);
    endFastPaths(slow_path_enumerator_get_by_val, instruction);
}

// (base tag, base payload, mode, index, enumerator, address of the metadata's enumerator flags,
// destination address, context) -> 1 when it stored the property like
// CommonSlowPaths::opEnumeratorGetByVal: in OwnStructureMode while the base has the enumerator's
// structure the property at the index's offset (inline storage, then out of line), in IndexedMode
// the element through the runtime's getByVal (int32, double and contiguous butterflies, holes of
// sane arrays, typed arrays, characters of strings); else 0. Records the mode in the metadata like
// the slow path.
void Compiler::emitEnumeratorGetByValFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    constexpr uint32_t baseTag = 0, base = 1, mode = 2, index = 3, enumerator = 4, flags = 5, dstAddress = 6, context = 7;
    m_helperContext = context;
    emitFastPathFunction(parameters, [&] {
        m_body->localGet(flags);
        m_body->localGet(flags);
        m_body->i32Load8U(0);
        m_body->localGet(mode);
        m_body->op(Op::I32Or);
        m_body->i32Store8(0);
        m_body->localGet(mode);
        m_body->i32Const(JSPropertyNameEnumerator::IndexedMode);
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        m_body->localGet(baseTag);
        m_body->localGet(base);
        m_body->i32Const(int32Tag);
        m_body->localGet(index);
        m_body->localGet(dstAddress);
        m_body->localGet(context);
        // No frame and call site: an int32 key calls no getter; no KeyedSite
        m_body->i32Const(0);
        m_body->i32Const(0);
        m_body->i32Const(0);
        callHelper(Helper::GetByVal);
        m_body->returnValue();
        m_body->end();
        m_body->localGet(mode);
        m_body->i32Const(JSPropertyNameEnumerator::OwnStructureMode);
        m_body->op(Op::I32Eq);
        m_body->localGet(baseTag);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
        m_body->ifThen();
        m_body->localGet(base);
        m_body->i32Load(JSCell::structureIDOffset());
        m_body->localGet(enumerator);
        m_body->i32Load(JSPropertyNameEnumerator::cachedStructureIDOffset());
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        {
            // The offset of the index's property: inline below the cached inline capacity, then
            // out of line from firstOutOfLineOffset
            m_body->localGet(index);
            m_body->localGet(enumerator);
            m_body->i32Load(JSPropertyNameEnumerator::cachedInlineCapacityOffset());
            m_body->localTee(m_d);
            m_body->op(Op::I32GeU);
            m_body->ifThen(ValueType::I32);
            m_body->localGet(index);
            m_body->localGet(m_d);
            m_body->op(Op::I32Sub);
            m_body->i32Const(firstOutOfLineOffset);
            m_body->op(Op::I32Add);
            m_body->elseThen();
            m_body->localGet(index);
            m_body->end();
            m_body->localSet(m_d);
            m_body->localGet(base);
            m_body->localSet(m_e);
            loadProperty(m_e, m_d);
            storeTagAndPayload(Operand::at(dstAddress), m_a, m_b);
            fastPathDone();
        }
        m_body->end();
        m_body->end();
    });
}

void Compiler::emitPutByValDirect(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpPutByValDirect>();
    pushFrame();
    loadTag(bytecode.m_base);
    loadPayload(bytecode.m_base);
    loadTag(bytecode.m_property);
    loadPayload(bytecode.m_property);
    loadTag(bytecode.m_value);
    loadPayload(bytecode.m_value);
    callHelper(Helper::PutByValDirect);
    m_body->localSet(m_next);
    endFastPaths(putByValDirectFromCompiledCode, instruction);
}

// (frame, base tag and payload, index tag and payload, value tag and payload) -> 1 when it stored the
// value: a string or symbol key of an object by a transition of the megamorphic cache (keyedDefine),
// an index like the fast path of JSObject::putDirectIndex, which the slow path calls and which never
// looks at the prototype chain: an int32 index within the vector of an object's writable int32
// (an int32 value), double (a number but NaN) or contiguous butterfly, a hole or beyond the public
// length too, which then grows to the index, with the write barrier. Other values (a conversion of
// the butterfly), copy-on-write and other butterflies (array storage, which frozen, sealed and
// non-extensible arrays and those of a read-only length have), indices beyond the vector and other
// keys are the slow path's.
void Compiler::emitPutByValDirectFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    constexpr uint32_t baseTag = 1, base = 2, indexTag = 3, index = 4, valueTag = 5, value = 6;
    static_assert(cfr == 0, "the write barrier's frame");
    emitFastPathFunction(parameters, [&] {
        uint32_t shape = m_t1, butterfly = m_t2, element = m_c;
        auto shapeIs = [&](int32_t expected) {
            m_body->localGet(shape);
            m_body->i32Const(expected);
            m_body->op(Op::I32Eq);
        };
        auto fail = [&] {
            m_body->i32Const(0);
            m_body->returnValue();
        };
        // A string or symbol key of an object (computed keys of literals and classes): a
        // transition of the VM's megamorphic cache (keyedDefine), with the write barrier
        m_body->localGet(baseTag);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        m_body->localGet(indexTag);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
        m_body->ifThen();
        {
            cellType(base);
            m_body->i32Const(ObjectType);
            m_body->op(Op::I32GeU);
            m_body->ifThen();
            m_body->localGet(cfr);
            m_body->localGet(base);
            m_body->localGet(index);
            m_body->localGet(valueTag);
            m_body->localGet(value);
            m_body->i32Const(0);
            callHelper(Helper::KeyedDefine);
            m_body->ifThen();
            writeBarrier(base);
            m_body->i32Const(1);
            m_body->returnValue();
            m_body->end();
            m_body->end();
            fail();
        }
        m_body->end();
        m_body->localGet(baseTag);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        m_body->localGet(indexTag);
        m_body->i32Const(int32Tag);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
        m_body->localGet(index);
        m_body->i32Const(0);
        m_body->op(Op::I32GeS);
        m_body->op(Op::I32And);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        fail();
        m_body->end();
        // The shape with the copy-on-write bit: only writable butterflies match
        m_body->localGet(base);
        m_body->i32Load8U(JSCell::indexingTypeAndMiscOffset());
        m_body->i32Const(IndexingShapeMask | CopyOnWrite);
        m_body->op(Op::I32And);
        m_body->localSet(shape);
        // The value fits the shape: the double into m_x
        loadNumber(Operand::value(valueTag, value), valueTag);
        m_body->localSet(m_x);
        shapeIs(Int32Shape);
        m_body->localGet(valueTag);
        m_body->i32Const(int32Tag);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
        shapeIs(DoubleShape);
        isNumberTag(valueTag);
        m_body->op(Op::I32And);
        m_body->localGet(m_x);
        m_body->localGet(m_x);
        m_body->op(Op::F64Eq);
        m_body->op(Op::I32And);
        m_body->op(Op::I32Or);
        shapeIs(ContiguousShape);
        m_body->op(Op::I32Or);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        fail();
        m_body->end();
        // Within the vector; beyond the public length it grows to the index
        m_body->localGet(base);
        m_body->i32Load(JSObject::butterflyOffset());
        m_body->localTee(butterfly);
        m_body->i32Const(Butterfly::offsetOfVectorLength());
        m_body->op(Op::I32Add);
        m_body->i32Load(0);
        m_body->localGet(index);
        m_body->op(Op::I32LeU);
        m_body->ifThen();
        fail();
        m_body->end();
        m_body->localGet(butterfly);
        m_body->i32Const(Butterfly::offsetOfPublicLength());
        m_body->op(Op::I32Add);
        m_body->localTee(element);
        m_body->i32Load(0);
        m_body->localGet(index);
        m_body->op(Op::I32LeU);
        m_body->ifThen();
        m_body->localGet(element);
        m_body->localGet(index);
        m_body->i32Const(1);
        m_body->op(Op::I32Add);
        m_body->i32Store(0);
        m_body->end();
        m_body->localGet(butterfly);
        m_body->localGet(index);
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Add);
        m_body->localSet(element);
        shapeIs(DoubleShape);
        m_body->ifThen();
        m_body->localGet(element);
        m_body->localGet(m_x);
        m_body->f64Store(0);
        m_body->elseThen();
        m_body->localGet(element);
        m_body->localGet(valueTag);
        m_body->i32Store(TagOffset);
        m_body->localGet(element);
        m_body->localGet(value);
        m_body->i32Store(PayloadOffset);
        m_body->end();
        writeBarrierOnOperands(Operand::value(baseTag, base), Operand::value(valueTag, value));
        fastPathDone();
    });
}

// jtrue, jfalse: booleans and int32 inline, other values out of line, without a slow path
template<typename Bytecode>
void Compiler::emitConditionJump(const JSInstructionStream::Ref& instruction, unsigned block, bool jumpIfTrue)
{
    auto bytecode = instruction->as<Bytecode>();
    toBoolean(bytecode.m_condition);
    if (!jumpIfTrue)
        m_body->op(Op::I32Eqz);
    jumpIf(targetOf(instruction, bytecode.m_targetLabel.target()), block);
}

// inc, dec of an int32 that does not overflow
template<typename Bytecode>
void Compiler::emitIncrement(const JSInstructionStream::Ref& instruction, int32_t delta, SlowPath slowPath)
{
    auto bytecode = instruction->as<Bytecode>();
    ResultScope result(*this, bytecode.m_srcDst);
    loadTag(bytecode.m_srcDst);
    m_body->i32Const(int32Tag);
    m_body->op(Op::I32Eq);
    loadPayload(bytecode.m_srcDst);
    m_body->localTee(m_a);
    m_body->i32Const(delta > 0 ? std::numeric_limits<int32_t>::max() : std::numeric_limits<int32_t>::min());
    m_body->op(Op::I32Ne);
    m_body->op(Op::I32And);
    m_body->ifThen();
    m_body->localGet(m_a);
    m_body->i32Const(delta);
    m_body->op(Op::I32Add);
    m_body->localSet(m_c);
    storeInt32(bytecode.m_srcDst, m_c);
    m_body->elseThen();
    callSlowPath(slowPath, instruction);
    resultFromMemory();
    m_body->end();
}

// int32 % int32 inline unless the divisor is 0, INT_MIN % -1, or the result is -0; numbers and the
// rest out of line
void Compiler::emitMod(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpMod>();
    ResultScope result(*this, bytecode.m_dst);
    uint32_t lhsTag = tagInto(bytecode.m_lhs, m_t1);
    uint32_t rhsTag = tagInto(bytecode.m_rhs, m_t2);
    if (knownBothInt32(bytecode.m_lhs, bytecode.m_rhs) == false) {
        callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, bytecode.m_dst);
        return;
    }
    bothInt32(bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag);
    // divisor > 0 (then no INT_MIN % -1), dividend >= 0 (then no -0)
    loadPayload(bytecode.m_rhs);
    m_body->localTee(m_b);
    m_body->i32Const(0);
    m_body->op(Op::I32GtS);
    m_body->op(Op::I32And);
    loadPayload(bytecode.m_lhs);
    m_body->localTee(m_a);
    m_body->i32Const(0);
    m_body->op(Op::I32GeS);
    m_body->op(Op::I32And);
    m_body->ifThen();
    storeTagWithPayload(bytecode.m_dst, int32Tag, [&] {
        m_body->localGet(m_a);
        m_body->localGet(m_b);
        m_body->op(Op::I32RemS);
    });
    m_body->elseThen();
    callOutOfLine(instruction, bytecode.m_lhs, lhsTag, bytecode.m_rhs, rhsTag, bytecode.m_dst);
    m_body->end();
}

// !x (obfuscated code writes true and false as !0 and !1)
void Compiler::emitNot(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpNot>();
    storeTagWithPayload(bytecode.m_dst, booleanTag, [&] {
        toBoolean(bytecode.m_operand);
        m_body->op(Op::I32Eqz);
    });
}

// An int32 other than 0 and INT_MIN, a double by its sign bit
void Compiler::emitNegate(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpNegate>();
    load(bytecode.m_operand, m_t1, m_a);
    beginFastPaths();
    m_body->localGet(m_t1);
    m_body->i32Const(int32Tag);
    m_body->op(Op::I32Eq);
    m_body->localGet(m_a);
    m_body->i32Const(0x7fffffff);
    m_body->op(Op::I32And);
    m_body->i32Const(0);
    m_body->op(Op::I32Ne);
    m_body->op(Op::I32And);
    m_body->ifThen();
    m_body->i32Const(0);
    m_body->localGet(m_a);
    m_body->op(Op::I32Sub);
    m_body->localSet(m_c);
    storeInt32(bytecode.m_dst, m_c);
    fastPathDone();
    m_body->end();
    m_body->localGet(m_t1);
    m_body->i32Const(lowestTag);
    m_body->op(Op::I32LtU);
    m_body->ifThen();
    m_body->localGet(m_t1);
    m_body->i32Const(static_cast<int32_t>(0x80000000));
    m_body->op(Op::I32Xor);
    m_body->localSet(m_t1);
    storeTagAndPayload(bytecode.m_dst, m_t1, m_a);
    fastPathDone();
    m_body->end();
    endFastPaths(slow_path_negate, instruction);
}

template<typename CellCondition>
void Compiler::emitCopyIf(const JSInstructionStream::Ref& instruction, VirtualRegister dst, VirtualRegister src, bool numbers, bool immediates, const CellCondition& cellCondition, SlowPath slowPath)
{
    ResultScope result(*this, dst);
    load(src, m_t1, m_a);
    m_body->localGet(m_t1);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    cellCondition();
    m_body->localSet(m_c);
    m_body->elseThen();
    if (immediates)
        m_body->i32Const(1);
    else if (numbers)
        isNumberTag(m_t1);
    else
        m_body->i32Const(0);
    m_body->localSet(m_c);
    m_body->end();
    m_body->localGet(m_c);
    m_body->ifThen();
    storeTagAndPayload(dst, m_t1, m_a);
    m_body->elseThen();
    callSlowPath(slowPath, instruction);
    resultFromMemory();
    m_body->end();
}

template<typename Condition>
void Compiler::emitIs(VirtualRegister dst, VirtualRegister operand, const Condition& condition)
{
    load(operand, m_t1, m_a);
    condition();
    m_body->localSet(m_c);
    storeBoolean(dst, m_c);
}

// Nothing to do for an object whose toThis is itself, in sloppy and strict code alike
// (JSValue::toThis: every object but a scope, a global object among them), by its type: plain
// objects, arrays, functions, iterators, proxies and host objects. Scopes and primitives take the
// slow path, which also updates the metadata (the cached structure, ToThisConflicted).
void Compiler::emitToThis(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpToThis>();
    beginFastPaths();
    load(bytecode.m_srcDst, m_t1, m_a);
    m_body->localGet(m_t1);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->ifThen(Hint::Likely);
    // An object that is no scope (JSValue::toThis; JSCast's JSScope is this range of types)
    cellType(m_a);
    m_body->localTee(m_c);
    m_body->i32Const(ObjectType);
    m_body->op(Op::I32GeU);
    m_body->localGet(m_c);
    m_body->i32Const(FirstScopeType);
    m_body->op(Op::I32Sub);
    m_body->i32Const(LastScopeType - FirstScopeType);
    m_body->op(Op::I32GtU);
    m_body->op(Op::I32And);
    m_body->localSet(m_next);
    m_body->end();
    endFastPaths(slow_path_to_this, instruction);
}

// Like the interpreter: by the resolve type in the cache, the constant scope or the scope some
// levels up; dynamic cases and the ones with var injection checks in the slow path. The scope
// operations of an obfuscated VM (its strings and state in global variables) were half its
// instructions: their fast paths, which dispatch on the type in the metadata at run time, are
// helper functions that the sites call with the metadata (#630).

// ArrayAllocationProfile keeps the last array and the indexing type in a private CompactPointerTuple,
// on 32 bits the pointer and then the type (indexing type << 8 | vector length)
constexpr ptrdiff_t profileLastArrayOffset = 0;
constexpr ptrdiff_t profileTypeOffset = sizeof(void*);
static_assert(sizeof(ArrayAllocationProfile) == 2 * sizeof(void*));

bool arrayProfileLayoutMatches()
{
    static const bool matches = [] {
        ArrayAllocationProfile profile(ArrayWithDouble);
        auto* fake = reinterpret_cast<JSArray*>(static_cast<uintptr_t>(0x12340));
        profile.updateLastAllocation(fake);
        auto* bytes = reinterpret_cast<const uint8_t*>(&profile);
        return *reinterpret_cast<JSArray* const*>(bytes + profileLastArrayOffset) == fake
            && (*reinterpret_cast<const uint16_t*>(bytes + profileTypeOffset) >> 8) == ArrayWithDouble;
    }();
    return matches;
}

// Why new_array's compiled path missed, for the counter of slow entries (BL_JIT=2): the profile's
// indexing type (its low four bits) and the reason (above them) in the order emitNewArrayFunction
// checks, "allocator" when the elements fit and only the free list can have been empty
unsigned newArrayMiss(CallFrame* callFrame, const JSInstruction* pc)
{
    enum Reason : unsigned { Allocator, Elements, ProfileChanged, Undecided, OtherType, BadTime, TooLong };
    auto bytecode = pc->as<OpNewArray>();
    auto& profile = bytecode.metadata(callFrame->codeBlock()).m_arrayAllocationProfile;
    auto* bytes = reinterpret_cast<const uint8_t*>(&profile);
    auto* lastArray = *reinterpret_cast<JSArray* const*>(bytes + profileLastArrayOffset);
    IndexingType type = *reinterpret_cast<const uint16_t*>(bytes + profileTypeOffset) >> 8;
    auto reason = [&] {
        if (bytecode.m_argc > maximumInlineArrayLiteral)
            return TooLong;
        if (callFrame->codeBlock()->globalObject()->isHavingABadTime())
            return BadTime;
        if (lastArray && (lastArray->indexingType() & AllWritableArrayTypes) != (type & AllWritableArrayTypes))
            return ProfileChanged;
        if (type == ArrayWithUndecided)
            return bytecode.m_argc ? Undecided : Allocator;
        if (type != ArrayWithInt32 && type != ArrayWithDouble && type != ArrayWithContiguous)
            return OtherType;
        for (unsigned i = 0; i < bytecode.m_argc; ++i) {
            JSValue value = callFrame->r(VirtualRegister(bytecode.m_argv.offset() - static_cast<int>(i))).jsValue();
            if ((type == ArrayWithInt32 && !value.isInt32()) || (type == ArrayWithDouble && (!value.isNumber() || std::isnan(value.asNumber()))))
                return Elements;
        }
        return Allocator;
    }();
    return (type & 0xf) | reason << 4;
}

LocalAllocator* arrayCellAllocator(VM& vm)
{
    return JSArray::subspaceFor<JSArray, SubspaceAccess::OnMainThread>(vm)->allocatorFor(WTF::roundUpToMultipleOf<JSCell::atomSize>(sizeof(JSArray)), AllocatorForMode::EnsureAllocator).localAllocator();
}

// The butterfly's allocator and vector length of an empty array by its length, like
// JSArray::tryCreate (new_array_with_species); null when one is missing
constexpr unsigned maximumSpeciesArrayLength = 128;
struct EmptyArrayButterfly {
    LocalAllocator* allocator;
    uint32_t vectorLength;
};
static_assert(sizeof(EmptyArrayButterfly) == 8);

const EmptyArrayButterfly* emptyArrayButterflies(VM& vm)
{
    static thread_local std::array<EmptyArrayButterfly, maximumSpeciesArrayLength + 1> table;
    static thread_local bool complete = [&] {
        for (unsigned length = 0; length <= maximumSpeciesArrayLength; ++length) {
            unsigned vectorLength = Butterfly::optimalContiguousVectorLength(static_cast<size_t>(0), length);
            size_t size = Butterfly::totalSize(0, 0, true, vectorLength * sizeof(EncodedJSValue));
            table[length] = { vm.auxiliarySpace().allocatorFor(size, AllocatorForMode::EnsureAllocator).localAllocator(), vectorLength };
            if (!table[length].allocator)
                return false;
        }
        return true;
    }();
    return complete ? table.data() : nullptr;
}

void Compiler::profiledIndexingType(uint32_t profileLocal)
{
    // The last array's type differs: 0
    m_body->localGet(profileLocal);
    m_body->i32Load(profileLastArrayOffset);
    m_body->localTee(m_t2);
    m_body->ifThen(ValueType::I32);
    m_body->localGet(m_t2);
    m_body->i32Load8U(JSCell::indexingTypeAndMiscOffset());
    m_body->i32Const(AllWritableArrayTypes);
    m_body->op(Op::I32And);
    m_body->elseThen();
    m_body->i32Const(-1);
    m_body->end();
    m_body->localSet(m_t2);
    m_body->localGet(profileLocal);
    m_body->i32Load16U(profileTypeOffset);
    m_body->i32Const(8);
    m_body->op(Op::I32ShrU);
    m_body->localTee(m_t1);
    m_body->i32Const(0);
    m_body->localGet(m_t2);
    m_body->i32Const(-1);
    m_body->op(Op::I32Eq);
    m_body->localGet(m_t2);
    m_body->localGet(m_t1);
    m_body->i32Const(AllWritableArrayTypes);
    m_body->op(Op::I32And);
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32Or);
    m_body->select();
}

void Compiler::arrayStructure(uint32_t typeLocal, std::span<const IndexingType> types)
{
    // Having a bad time: other structures (array storage), from the slow path
    contextField(OBJECT_OFFSETOF(Context, havingABadTime));
    m_body->i32Load8U(WatchpointSet::offsetOfState());
    m_body->i32Const(IsInvalidated);
    m_body->op(Op::I32Eq);
    m_body->ifThen(Hint::Unlikely);
    m_body->i32Const(0);
    m_body->returnValue();
    m_body->end();
    m_body->i32Const(0);
    for (auto type : types) {
        m_body->localSet(m_t1);
        contextField(OBJECT_OFFSETOF(Context, arrayStructures) + arrayIndexFromIndexingType(type) * sizeof(Structure*));
        m_body->localGet(m_t1);
        m_body->localGet(typeLocal);
        m_body->i32Const(type);
        m_body->op(Op::I32Eq);
        m_body->select();
    }
}

void Compiler::checkFreeCell(LocalAllocator*, uint32_t allocatorLocal)
{
    // The current interval used up: the next one like FreeList::allocateWithCellSize (and the
    // allocation fast path of JSC's JITs), whose cell holds the offset to the one after it and its
    // length in bytes, scrambled with the list's secret; the list's end (a sentinel with the low
    // bit set) to the slow path, which takes another block
    static_assert(sizeof(FreeCell*) == sizeof(uint32_t));
    constexpr int32_t freeList = LocalAllocator::offsetOfFreeList();
    uint32_t next = m_body->addLocal(ValueType::I32);
    uint32_t bits = m_body->addLocal(ValueType::I64);
    m_body->localGet(allocatorLocal);
    m_body->i32Load(freeList + FreeList::offsetOfIntervalStart());
    m_body->localGet(allocatorLocal);
    m_body->i32Load(freeList + FreeList::offsetOfIntervalEnd());
    m_body->op(Op::I32GeU);
    m_body->ifThen(Hint::Unlikely);
    {
        m_body->localGet(allocatorLocal);
        m_body->i32Load(freeList + FreeList::offsetOfNextInterval());
        m_body->localTee(next);
        m_body->i32Const(1);
        m_body->op(Op::I32And);
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
        m_body->localGet(next);
        m_body->i64Load(FreeCell::offsetOfScrambledBits());
        m_body->localGet(allocatorLocal);
        m_body->i64Load(freeList + FreeList::offsetOfSecret());
        m_body->op(Op::I64Xor);
        m_body->localSet(bits);
        m_body->localGet(allocatorLocal);
        m_body->localGet(next);
        m_body->i32Store(freeList + FreeList::offsetOfIntervalStart());
        m_body->localGet(allocatorLocal);
        m_body->localGet(next);
        m_body->localGet(bits);
        m_body->i64Const(32);
        m_body->op(Op::I64ShrU);
        m_body->op(Op::I32WrapI64);
        m_body->op(Op::I32Add);
        m_body->i32Store(freeList + FreeList::offsetOfIntervalEnd());
        m_body->localGet(allocatorLocal);
        m_body->localGet(next);
        m_body->localGet(bits);
        m_body->op(Op::I32WrapI64);
        m_body->op(Op::I32Add);
        m_body->i32Store(freeList + FreeList::offsetOfNextInterval());
    }
    m_body->end();
}

void Compiler::allocateCell(LocalAllocator*, uint32_t allocatorLocal, uint32_t cellLocal)
{
    m_body->localGet(allocatorLocal);
    m_body->i32Load(LocalAllocator::offsetOfFreeList() + FreeList::offsetOfIntervalStart());
    m_body->localSet(cellLocal);
    m_body->localGet(allocatorLocal);
    m_body->localGet(cellLocal);
    m_body->localGet(allocatorLocal);
    m_body->i32Load(LocalAllocator::offsetOfCellSize());
    m_body->op(Op::I32Add);
    m_body->i32Store(LocalAllocator::offsetOfFreeList() + FreeList::offsetOfIntervalStart());
}

void Compiler::initializeCell(uint32_t cellLocal, uint32_t structureLocal)
{
    // The structure ID (its pointer on 32 bits) and the type info of the structure in one store,
    // like JSC's JITs (emitStoreStructureWithTypeInfo): indexing type, type, flags and the cell
    // state of a new cell
    static_assert(sizeof(StructureID) == sizeof(Structure*));
    m_body->localGet(cellLocal);
    m_body->localGet(structureLocal);
    m_body->i32Store(JSCell::structureIDOffset());
    m_body->localGet(cellLocal);
    m_body->localGet(structureLocal);
    m_body->i32Load(Structure::indexingModeIncludingHistoryOffset());
    m_body->i32Store(JSCell::indexingTypeAndMiscOffset());
}

void Compiler::initializeArray(uint32_t arrayLocal, uint32_t structureLocal, uint32_t butterflyLocal)
{
    initializeCell(arrayLocal, structureLocal);
    m_body->localGet(arrayLocal);
    m_body->localGet(butterflyLocal);
    m_body->i32Store(JSObject::butterflyOffset());
}

// The elements are the registers below `argv` (constructArrayNegativeIndexed)
void Compiler::emitNewArray(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpNewArray>();
    unsigned count = bytecode.m_argc;
    VM& vm = m_vm;
    LocalAllocator* butterflyAllocator = nullptr;
    unsigned vectorLength = Butterfly::optimalContiguousVectorLength(static_cast<size_t>(0), count);
    if (count <= maximumInlineArrayLiteral && arrayProfileLayoutMatches()) {
        size_t size = Butterfly::totalSize(0, 0, true, vectorLength * sizeof(EncodedJSValue));
        butterflyAllocator = vm.auxiliarySpace().allocatorFor(size, AllocatorForMode::EnsureAllocator).localAllocator();
    }
    if (!butterflyAllocator || !arrayCellAllocator(vm)) {
        callSlowPath(llint_slow_path_new_array, instruction);
        return;
    }
    registerAddress(bytecode.m_argv);
    m_body->i32Const(count);
    metadataAddress(&bytecode.metadata(codeBlock()).m_arrayAllocationProfile);
    m_body->i32Const(reinterpret_cast<uintptr_t>(butterflyAllocator));
    m_body->i32Const(vectorLength);
    registerAddress(bytecode.m_dst);
    pushContext();
    callHelper(Helper::NewArray);
    m_body->localSet(m_next);
    endFastPaths(llint_slow_path_new_array, instruction);
}

// (address of the first element's register, count, profile, the butterfly's allocator, vector
// length, destination address, context) -> 1 when it made the array
void Compiler::emitNewArrayFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType status[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, status), std::size(parameters));
    constexpr uint32_t values = 0, count = 1, profile = 2, butterflyAllocator = 3, vectorLength = 4, dst = 5;
    m_helperContext = 6;
    auto temporaries = std::tuple { m_t1, m_t2 };
    m_t1 = m_body->addLocal(ValueType::I32);
    m_t2 = m_body->addLocal(ValueType::I32);
    uint32_t zero = m_body->addLocal(ValueType::I32);
    uint32_t type = m_body->addLocal(ValueType::I32);
    uint32_t structure = m_body->addLocal(ValueType::I32);
    uint32_t index = m_body->addLocal(ValueType::I32);
    uint32_t address = m_body->addLocal(ValueType::I32);
    uint32_t tag = m_body->addLocal(ValueType::I32);
    uint32_t butterfly = m_body->addLocal(ValueType::I32);
    uint32_t array = m_body->addLocal(ValueType::I32);
    uint32_t arrayAllocator = m_body->addLocal(ValueType::I32);
    auto* cellAllocator = arrayCellAllocator(m_vm);
    auto fail = [&] {
        m_body->i32Const(0);
        m_body->returnValue();
    };
    // for (index = from; index < limit; ++index) body
    auto forEach = [&](uint32_t from, uint32_t limit, const auto& body) {
        m_body->localGet(from);
        m_body->localSet(index);
        m_body->block();
        m_body->loop();
        m_body->localGet(index);
        m_body->localGet(limit);
        m_body->op(Op::I32GeU);
        m_body->brIf(1);
        body();
        m_body->localGet(index);
        m_body->i32Const(1);
        m_body->op(Op::I32Add);
        m_body->localSet(index);
        m_body->br(0);
        m_body->end();
        m_body->end();
    };
    // The element's register
    auto elementAddress = [&] {
        m_body->localGet(values);
        m_body->localGet(index);
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Sub);
        m_body->localTee(address);
        m_body->i32Load(TagOffset);
        m_body->localSet(tag);
    };
    auto typeIs = [&](IndexingType indexingType) {
        m_body->localGet(type);
        m_body->i32Const(indexingType);
        m_body->op(Op::I32Eq);
    };

    profiledIndexingType(profile);
    m_body->localSet(type);
    static constexpr IndexingType types[] = { ArrayWithUndecided, ArrayWithInt32, ArrayWithDouble, ArrayWithContiguous };
    arrayStructure(type, types);
    m_body->localTee(structure);
    m_body->op(Op::I32Eqz);
    // An undecided array is an empty one
    typeIs(ArrayWithUndecided);
    m_body->localGet(count);
    m_body->i32Const(0);
    m_body->op(Op::I32Ne);
    m_body->op(Op::I32And);
    m_body->op(Op::I32Or);
    m_body->ifThen(Hint::Unlikely);
    fail();
    m_body->end();
    // The elements fit the type
    typeIs(ArrayWithInt32);
    m_body->ifThen();
    forEach(zero, count, [&] {
        elementAddress();
        m_body->localGet(tag);
        m_body->i32Const(int32Tag);
        m_body->op(Op::I32Ne);
        m_body->ifThen(Hint::Unlikely);
        fail();
        m_body->end();
    });
    m_body->end();
    typeIs(ArrayWithDouble);
    m_body->ifThen();
    forEach(zero, count, [&] {
        elementAddress();
        // Not a number, or NaN (a double array's hole)
        m_body->localGet(tag);
        m_body->i32Const(int32Tag);
        m_body->op(Op::I32Ne);
        m_body->ifThen();
        m_body->localGet(tag);
        m_body->i32Const(lowestTag);
        m_body->op(Op::I32GeU);
        m_body->localGet(address);
        m_body->f64Load(0);
        m_body->localGet(address);
        m_body->f64Load(0);
        m_body->op(Op::F64Ne);
        m_body->op(Op::I32Or);
        m_body->ifThen(Hint::Unlikely);
        fail();
        m_body->end();
        m_body->end();
    });
    m_body->end();

    // Both cells, without a call between them (a collection would not see the first)
    m_body->i32Const(reinterpret_cast<uintptr_t>(cellAllocator));
    m_body->localSet(arrayAllocator);
    checkFreeCell(nullptr, butterflyAllocator);
    checkFreeCell(cellAllocator, arrayAllocator);
    allocateCell(nullptr, butterflyAllocator, butterfly);
    allocateCell(cellAllocator, arrayAllocator, array);
    // The indexing header, then the butterfly's address after it
    m_body->localGet(butterfly);
    m_body->localGet(count);
    m_body->i32Store(IndexingHeader::offsetOfPublicLength());
    m_body->localGet(butterfly);
    m_body->localGet(vectorLength);
    m_body->i32Store(IndexingHeader::offsetOfVectorLength());
    m_body->localGet(butterfly);
    m_body->i32Const(sizeof(IndexingHeader));
    m_body->op(Op::I32Add);
    m_body->localSet(butterfly);
    // The elements and the holes after them
    auto slot = [&] {
        m_body->localGet(butterfly);
        m_body->localGet(index);
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Add);
    };
    uint64_t pureNaN = std::bit_cast<uint64_t>(PNaN);
    EncodedJSValue empty = JSValue::encode(JSValue());
    typeIs(ArrayWithDouble);
    m_body->ifThen();
    {
        forEach(zero, count, [&] {
            elementAddress();
            slot();
            m_body->localGet(tag);
            m_body->i32Const(int32Tag);
            m_body->op(Op::I32Eq);
            m_body->ifThen(ValueType::F64);
            m_body->localGet(address);
            m_body->i32Load(PayloadOffset);
            m_body->op(Op::F64ConvertI32S);
            m_body->elseThen();
            m_body->localGet(address);
            m_body->f64Load(0);
            m_body->end();
            m_body->f64Store(0);
        });
        forEach(count, vectorLength, [&] {
            slot();
            m_body->localTee(address);
            m_body->i32Const(static_cast<int32_t>(pureNaN));
            m_body->i32Store(0);
            m_body->localGet(address);
            m_body->i32Const(static_cast<int32_t>(pureNaN >> 32));
            m_body->i32Store(4);
        });
    }
    m_body->elseThen();
    {
        forEach(zero, count, [&] {
            slot();
            m_body->localGet(values);
            m_body->localGet(index);
            m_body->i32Const(3);
            m_body->op(Op::I32Shl);
            m_body->op(Op::I32Sub);
            m_body->f64Load(0);
            m_body->f64Store(0);
        });
        forEach(count, vectorLength, [&] {
            slot();
            m_body->localTee(address);
            m_body->i32Const(static_cast<int32_t>(JSValue::decode(empty).tag()));
            m_body->i32Store(TagOffset);
            m_body->localGet(address);
            m_body->i32Const(JSValue::decode(empty).payload());
            m_body->i32Store(PayloadOffset);
        });
    }
    m_body->end();
    initializeArray(array, structure, butterfly);
    // ArrayAllocationProfile::updateLastAllocationFor
    m_body->localGet(profile);
    m_body->localGet(array);
    m_body->i32Store(profileLastArrayOffset);
    m_body->localGet(dst);
    m_body->i32Const(cellTag);
    m_body->i32Store(TagOffset);
    m_body->localGet(dst);
    m_body->localGet(array);
    m_body->i32Store(PayloadOffset);
    m_body->i32Const(1);
    m_body = main;
    std::tie(m_t1, m_t2) = temporaries;
}

void Compiler::emitNewArrayWithSpecies(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpNewArrayWithSpecies>();
    if (!arrayProfileLayoutMatches() || !arrayCellAllocator(m_vm) || !emptyArrayButterflies(m_vm)) {
        callSlowPath(slow_path_new_array_with_species, instruction);
        return;
    }
    auto& metadata = bytecode.metadata(codeBlock());
    loadTag(bytecode.m_length);
    loadPayload(bytecode.m_length);
    loadTag(bytecode.m_array);
    loadPayload(bytecode.m_array);
    metadataAddress(&metadata.m_arrayAllocationProfile);
    metadataAddress(&metadata.m_arrayProfile);
    registerAddress(bytecode.m_dst);
    pushContext();
    callHelper(Helper::NewArrayWithSpecies);
    m_body->localSet(m_next);
    endFastPaths(slow_path_new_array_with_species, instruction);
}

// (length tag and payload, source tag and payload, allocation profile, array profile, destination
// address, context) -> 1 when it made the array: slow_path_new_array_with_species's fast path
// (speciesConstructArray, then constructEmptyArray) for an int32 length up to
// maximumSpeciesArrayLength and a source with one of the realm's original array structures, whose
// prototype is the realm's Array.prototype and which has no own `constructor`, while the realm's
// species watchpoint is watched. Anything else, a collection due or a realm having a bad time, to
// C++, which may call `constructor` and its species.
void Compiler::emitNewArrayWithSpeciesFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType status[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, status), std::size(parameters));
    constexpr uint32_t lengthTag = 0, length = 1, sourceTag = 2, source = 3, profile = 4, arrayProfile = 5, dst = 6;
    m_helperContext = 7;
    auto temporaries = std::tuple { m_t1, m_t2 };
    m_t1 = m_body->addLocal(ValueType::I32);
    m_t2 = m_body->addLocal(ValueType::I32);
    uint32_t structureID = m_body->addLocal(ValueType::I32);
    uint32_t type = m_body->addLocal(ValueType::I32);
    uint32_t structure = m_body->addLocal(ValueType::I32);
    uint32_t butterflyAllocator = m_body->addLocal(ValueType::I32);
    uint32_t vectorLength = m_body->addLocal(ValueType::I32);
    uint32_t butterfly = m_body->addLocal(ValueType::I32);
    uint32_t array = m_body->addLocal(ValueType::I32);
    uint32_t arrayAllocator = m_body->addLocal(ValueType::I32);
    uint32_t address = m_body->addLocal(ValueType::I32);
    uint32_t end = m_body->addLocal(ValueType::I32);
    auto* cellAllocator = arrayCellAllocator(m_vm);
    auto failUnless = [&] {
        m_body->op(Op::I32Eqz);
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
    };

    m_body->localGet(lengthTag);
    m_body->i32Const(int32Tag);
    m_body->op(Op::I32Eq);
    m_body->localGet(length);
    m_body->i32Const(maximumSpeciesArrayLength);
    m_body->op(Op::I32LeU);
    m_body->op(Op::I32And);
    m_body->localGet(sourceTag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32And);
    failUnless();
    m_body->localGet(source);
    m_body->i32Load(JSCell::structureIDOffset());
    m_body->localSet(structureID);
    m_body->i32Const(0);
    for (IndexingType indexingType : { ArrayWithUndecided, ArrayWithInt32, ArrayWithDouble, ArrayWithContiguous, CopyOnWriteArrayWithInt32, CopyOnWriteArrayWithDouble, CopyOnWriteArrayWithContiguous }) {
        m_body->localGet(structureID);
        contextField(OBJECT_OFFSETOF(Context, originalArrayStructures) + arrayIndexFromIndexingType(indexingType) * sizeof(StructureID));
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32Or);
    }
    contextField(OBJECT_OFFSETOF(Context, arraySpecies));
    m_body->i32Load8U(WatchpointSet::offsetOfState());
    m_body->i32Const(IsWatched);
    m_body->op(Op::I32Eq);
    m_body->op(Op::I32And);
    failUnless();

    profiledIndexingType(profile);
    m_body->localSet(type);
    static constexpr IndexingType types[] = { ArrayWithUndecided, ArrayWithInt32, ArrayWithDouble, ArrayWithContiguous };
    arrayStructure(type, types);
    m_body->localTee(structure);
    failUnless();
    m_body->i32Const(reinterpret_cast<uintptr_t>(emptyArrayButterflies(m_vm)));
    m_body->localGet(length);
    m_body->i32Const(3);
    m_body->op(Op::I32Shl);
    m_body->op(Op::I32Add);
    m_body->localTee(address);
    m_body->i32Load(OBJECT_OFFSETOF(EmptyArrayButterfly, allocator));
    m_body->localSet(butterflyAllocator);
    m_body->localGet(address);
    m_body->i32Load(OBJECT_OFFSETOF(EmptyArrayButterfly, vectorLength));
    m_body->localSet(vectorLength);

    // Both cells, without a call between them (a collection would not see the first)
    m_body->i32Const(reinterpret_cast<uintptr_t>(cellAllocator));
    m_body->localSet(arrayAllocator);
    checkFreeCell(nullptr, butterflyAllocator);
    checkFreeCell(cellAllocator, arrayAllocator);
    allocateCell(nullptr, butterflyAllocator, butterfly);
    allocateCell(cellAllocator, arrayAllocator, array);
    m_body->localGet(butterfly);
    m_body->localGet(length);
    m_body->i32Store(IndexingHeader::offsetOfPublicLength());
    m_body->localGet(butterfly);
    m_body->localGet(vectorLength);
    m_body->i32Store(IndexingHeader::offsetOfVectorLength());
    m_body->localGet(butterfly);
    m_body->i32Const(sizeof(IndexingHeader));
    m_body->op(Op::I32Add);
    m_body->localTee(butterfly);
    m_body->localSet(address);
    m_body->localGet(butterfly);
    m_body->localGet(vectorLength);
    m_body->i32Const(3);
    m_body->op(Op::I32Shl);
    m_body->op(Op::I32Add);
    m_body->localSet(end);
    // Holes in the whole vector (Butterfly::clearRange): NaN in a double array, else the empty value
    uint64_t pureNaN = std::bit_cast<uint64_t>(PNaN);
    EncodedJSValue empty = JSValue::encode(JSValue());
    m_body->localGet(type);
    m_body->i32Const(ArrayWithDouble);
    m_body->op(Op::I32Eq);
    m_body->ifThen(ValueType::I64);
    m_body->i64Const(static_cast<int64_t>(pureNaN));
    m_body->elseThen();
    m_body->i64Const(static_cast<int64_t>(static_cast<uint64_t>(static_cast<uint32_t>(JSValue::decode(empty).tag())) << 32 | static_cast<uint32_t>(JSValue::decode(empty).payload())));
    m_body->end();
    uint32_t hole = m_body->addLocal(ValueType::I64);
    m_body->localSet(hole);
    m_body->block();
    m_body->loop();
    m_body->localGet(address);
    m_body->localGet(end);
    m_body->op(Op::I32GeU);
    m_body->brIf(1);
    m_body->localGet(address);
    m_body->localGet(hole);
    m_body->i64Store(0);
    m_body->localGet(address);
    m_body->i32Const(sizeof(EncodedJSValue));
    m_body->op(Op::I32Add);
    m_body->localSet(address);
    m_body->br(0);
    m_body->end();
    m_body->end();
    initializeArray(array, structure, butterfly);
    // ArrayProfile::observeStructureID, ArrayAllocationProfile::updateLastAllocationFor
    m_body->localGet(arrayProfile);
    m_body->localGet(structureID);
    m_body->i32Store(ArrayProfile::offsetOfLastSeenStructureID());
    m_body->localGet(profile);
    m_body->localGet(array);
    m_body->i32Store(profileLastArrayOffset);
    m_body->localGet(dst);
    m_body->i32Const(cellTag);
    m_body->i32Store(TagOffset);
    m_body->localGet(dst);
    m_body->localGet(array);
    m_body->i32Store(PayloadOffset);
    m_body->i32Const(1);
    m_body = main;
    std::tie(m_t1, m_t2) = temporaries;
}

// A literal of constants: an array of the constant's copy-on-write butterfly, which the slow path
// replaces by one of another indexing type when the profile selects another (so it is read at
// run time)
void Compiler::emitNewArrayBuffer(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpNewArrayBuffer>();
    if (!arrayProfileLayoutMatches() || !arrayCellAllocator(m_vm) || !bytecode.m_immutableButterfly.isConstant()) {
        callSlowPath(slow_path_new_array_buffer, instruction);
        return;
    }
    if (uint32_t offset = constantBase(bytecode.m_immutableButterfly, 0)) {
        m_body->i32Const(offset);
        m_body->op(Op::I32Add);
    }
    metadataAddress(&bytecode.metadata(codeBlock()).m_arrayAllocationProfile);
    registerAddress(bytecode.m_dst);
    pushContext();
    callHelper(Helper::NewArrayBuffer);
    m_body->localSet(m_next);
    endFastPaths(slow_path_new_array_buffer, instruction);
}

// (address of the constant register of the butterfly, profile, destination address, context) -> 1 when it
// made the array
void Compiler::emitNewArrayBufferFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType status[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, status), std::size(parameters));
    constexpr uint32_t constant = 0, profile = 1, dst = 2;
    m_helperContext = 3;
    auto temporaries = std::tuple { m_t1, m_t2 };
    m_t1 = m_body->addLocal(ValueType::I32);
    m_t2 = m_body->addLocal(ValueType::I32);
    uint32_t type = m_body->addLocal(ValueType::I32);
    uint32_t structure = m_body->addLocal(ValueType::I32);
    uint32_t immutableButterfly = m_body->addLocal(ValueType::I32);
    uint32_t butterfly = m_body->addLocal(ValueType::I32);
    uint32_t array = m_body->addLocal(ValueType::I32);
    uint32_t arrayAllocator = m_body->addLocal(ValueType::I32);
    auto* cellAllocator = arrayCellAllocator(m_vm);
    profiledIndexingType(profile);
    m_body->localSet(type);
    static constexpr IndexingType types[] = { CopyOnWriteArrayWithInt32, CopyOnWriteArrayWithDouble, CopyOnWriteArrayWithContiguous };
    arrayStructure(type, types);
    m_body->localSet(structure);
    m_body->localGet(constant);
    m_body->i32Load(PayloadOffset);
    m_body->localSet(immutableButterfly);
    // The butterfly of the selected type (else the slow path makes one)
    m_body->localGet(structure);
    m_body->op(Op::I32Eqz);
    m_body->localGet(immutableButterfly);
    m_body->i32Load8U(JSCell::indexingTypeAndMiscOffset());
    m_body->i32Const(AllArrayTypes);
    m_body->op(Op::I32And);
    m_body->localGet(type);
    m_body->op(Op::I32Ne);
    m_body->op(Op::I32Or);
    m_body->ifThen(Hint::Unlikely);
    m_body->i32Const(0);
    m_body->returnValue();
    m_body->end();
    m_body->i32Const(reinterpret_cast<uintptr_t>(cellAllocator));
    m_body->localSet(arrayAllocator);
    checkFreeCell(cellAllocator, arrayAllocator);
    allocateCell(cellAllocator, arrayAllocator, array);
    m_body->localGet(immutableButterfly);
    m_body->i32Const(JSCellButterfly::offsetOfData());
    m_body->op(Op::I32Add);
    m_body->localSet(butterfly);
    initializeArray(array, structure, butterfly);
    m_body->localGet(profile);
    m_body->localGet(array);
    m_body->i32Store(profileLastArrayOffset);
    m_body->localGet(dst);
    m_body->i32Const(cellTag);
    m_body->i32Store(TagOffset);
    m_body->localGet(dst);
    m_body->localGet(array);
    m_body->i32Store(PayloadOffset);
    m_body->i32Const(1);
    m_body = main;
    std::tie(m_t1, m_t2) = temporaries;
}

// Objects of `{}` (new_object) and the `this` of a constructor (create_this) without a call into
// C++, like JSC's baseline JIT (emit_op_new_object, emit_op_create_this): a cell from the free list
// of the allocation profile's allocator (within the current interval, else the slow path, which
// takes the next one), the header of the profile's structure, no butterfly and the inline storage
// zeroed up to the structure's capacity like JSFinalObject's constructor. The profile is read at
// run time: a new_object's is the CodeBlock's, a create_this's the one of the callee's
// FunctionRareData, which the slow path makes and a write of `prototype` clears. Before, each
// object was a call of the interpreter's slow path (EarleyBoyer, RayTrace and Splay spent 7 to 11 %
// of their time there).
void Compiler::emitNewObject(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpNewObject>();
    auto& profile = bytecode.metadata(codeBlock()).m_objectAllocationProfile;
    ResultScope result(*this, bytecode.m_dst, cellTag);
    uint32_t offset = metadataBase(&profile);
    m_body->i32Load(offset + ObjectAllocationProfile::offsetOfAllocator());
    offset = metadataBase(&profile);
    m_body->i32Load(offset + ObjectAllocationProfile::offsetOfStructure());
    callHelper(Helper::NewObject);
    storeNewObject(instruction, bytecode.m_dst, llint_slow_path_new_object);
}

// Like the slow path's cases with a profile: the callee (new.target) a JSFunction, the site's
// cached callee that one or many (the slow path caches the first and marks a second), the
// function's rare data with a profile that has an allocator (none for poly proto structures, none
// after `prototype` was written until the slow path makes it again). Everything else, derived
// classes' constructors have no create_this, takes the slow path.
void Compiler::emitCreateThis(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpCreateThis>();
    ResultScope result(*this, bytecode.m_dst, cellTag);
    loadTag(bytecode.m_callee);
    loadPayload(bytecode.m_callee);
    metadataAddress(&bytecode.metadata(codeBlock()).m_cachedCallee);
    callHelper(Helper::CreateThis);
    storeNewObject(instruction, bytecode.m_dst, slow_path_create_this);
}

void Compiler::storeNewObject(const JSInstructionStream::Ref& instruction, VirtualRegister dst, SlowPath slowPath)
{
    // Stored before any call, so the object is in the frame at the next safepoint
    m_body->localTee(m_a);
    m_body->op(Op::I32Eqz);
    m_body->ifThen(Hint::Unlikely);
    callSlowPath(slowPath, instruction);
    resultFromMemory();
    m_body->elseThen();
    storeCell(dst, m_a);
    m_body->end();
}

// (allocator, structure) -> the new object, or 0 when there is no allocator or no free cell in the
// current interval of its free list. Nothing between taking the cell and writing its header calls
// out, so no collection sees a cell half made.
void Compiler::emitNewObjectFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t allocator = 0, structure = 1;
    uint32_t object = m_body->addLocal(ValueType::I32);
    uint32_t slot = m_body->addLocal(ValueType::I32);
    uint32_t end = m_body->addLocal(ValueType::I32);
    m_body->localGet(allocator);
    m_body->op(Op::I32Eqz);
    m_body->ifThen(Hint::Unlikely);
    m_body->i32Const(0);
    m_body->returnValue();
    m_body->end();
    checkFreeCell(nullptr, allocator);
    allocateCell(nullptr, allocator, object);
    initializeCell(object, structure);
    m_body->localGet(object);
    m_body->i32Const(0);
    m_body->i32Store(JSObject::butterflyOffset());
    static_assert(!(JSObject::offsetOfInlineStorage() % sizeof(EncodedJSValue)));
    m_body->localGet(object);
    m_body->i32Const(JSObject::offsetOfInlineStorage());
    m_body->op(Op::I32Add);
    m_body->localTee(slot);
    m_body->localGet(structure);
    m_body->i32Load8U(Structure::inlineCapacityOffset());
    m_body->i32Const(3);
    m_body->op(Op::I32Shl);
    m_body->op(Op::I32Add);
    m_body->localSet(end);
    m_body->block();
    m_body->loop();
    m_body->localGet(slot);
    m_body->localGet(end);
    m_body->op(Op::I32GeU);
    m_body->brIf(1);
    m_body->localGet(slot);
    m_body->i64Const(0);
    m_body->i64Store(0);
    m_body->localGet(slot);
    m_body->i32Const(sizeof(EncodedJSValue));
    m_body->op(Op::I32Add);
    m_body->localSet(slot);
    m_body->br(0);
    m_body->end();
    m_body->end();
    m_body->localGet(object);
    m_body = main;
}

// (callee's tag, callee, address of the site's cached callee) -> the new object, or 0 for the
// slow path
void Compiler::emitCreateThisFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t tag = 0, callee = 1, cachedCallee = 2;
    uint32_t value = m_body->addLocal(ValueType::I32);
    auto failIf = [&] {
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
    };
    m_body->localGet(tag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    failIf();
    // A JSFunction, the site's cached callee or one of many
    m_body->localGet(callee);
    m_body->i32Load8U(JSCell::typeInfoTypeOffset());
    m_body->i32Const(JSFunctionType);
    m_body->op(Op::I32Ne);
    m_body->localGet(cachedCallee);
    m_body->i32Load(0);
    m_body->localTee(value);
    m_body->localGet(callee);
    m_body->op(Op::I32Ne);
    m_body->localGet(value);
    m_body->i32Const(reinterpret_cast<uintptr_t>(JSCell::seenMultipleCalleeObjects()));
    m_body->op(Op::I32Ne);
    m_body->op(Op::I32And);
    m_body->op(Op::I32Or);
    failIf();
    // Its rare data, whose profile's allocator the object helper checks
    m_body->localGet(callee);
    m_body->i32Load(JSFunction::offsetOfExecutableOrRareData());
    m_body->localTee(value);
    m_body->i32Const(JSFunction::rareDataTag);
    m_body->op(Op::I32And);
    m_body->op(Op::I32Eqz);
    failIf();
    constexpr ptrdiff_t profile = FunctionRareData::offsetOfObjectAllocationProfile() - JSFunction::rareDataTag;
    m_body->localGet(value);
    m_body->i32Load(profile + ObjectAllocationProfileWithPrototype::offsetOfAllocator());
    m_body->localGet(value);
    m_body->i32Load(profile + ObjectAllocationProfileWithPrototype::offsetOfStructure());
    callHelper(Helper::NewObject);
    m_body = main;
}

// The scope of a function's captured variables, made at every call of it (a closure's
// environment), like the slow path's JSLexicalEnvironment::create: a cell of the size its symbol
// table asks for from the allocator of that size (within the current interval of its free list,
// else the slow path), the header of the global object's activation structure, the next scope, the
// symbol table and every variable set to the initial value (undefined, or empty for `let` before
// its declaration). The constructor also tells the symbol table of the scope it made, which
// records it as the only one until a second one invalidates that for good; only DFG and FTL read
// it. So the site takes this path only when the table of the CodeBlock was invalidated by the time
// its function compiled (after its first two scopes), and the slow path otherwise.
void Compiler::emitCreateLexicalEnvironment(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpCreateLexicalEnvironment>();
    SymbolTable* symbolTable = nullptr;
    if (bytecode.m_symbolTable.isConstant() && bytecode.m_initialValue.isConstant())
        symbolTable = dynamicDowncast<SymbolTable>(codeBlock()->getConstant(bytecode.m_symbolTable));
    LocalAllocator* allocator = nullptr;
    if (symbolTable && symbolTable->singleton().hasBeenInvalidated()) {
        size_t size = JSLexicalEnvironment::allocationSize(symbolTable);
        allocator = JSLexicalEnvironment::subspaceFor<JSLexicalEnvironment, SubspaceAccess::OnMainThread>(m_vm)->allocatorFor(size, AllocatorForMode::EnsureAllocator).localAllocator();
    }
    if (!allocator) {
        callSlowPath(llint_slow_path_create_lexical_environment, instruction);
        return;
    }
    ResultScope result(*this, bytecode.m_dst, cellTag);
    m_body->i32Const(reinterpret_cast<uintptr_t>(allocator));
    m_body->i32Const(symbolTable->scopeSize());
    loadPayload(bytecode.m_scope);
    loadPayload(bytecode.m_symbolTable);
    loadTag(bytecode.m_initialValue);
    loadPayload(bytecode.m_initialValue);
    pushContext();
    callHelper(Helper::NewLexicalEnvironment);
    storeNewObject(instruction, bytecode.m_dst, llint_slow_path_create_lexical_environment);
}

// (allocator, number of variables, next scope, symbol table, tag and payload of the initial value,
// context) -> the new scope, or 0 when the allocator has no free cell in its current interval
void Compiler::emitNewLexicalEnvironmentFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t allocator = 0, count = 1, next = 2, symbolTable = 3, tag = 4, payload = 5;
    m_helperContext = 6;
    uint32_t scope = m_body->addLocal(ValueType::I32);
    uint32_t structure = m_body->addLocal(ValueType::I32);
    uint32_t slot = m_body->addLocal(ValueType::I32);
    uint32_t end = m_body->addLocal(ValueType::I32);
    checkFreeCell(nullptr, allocator);
    allocateCell(nullptr, allocator, scope);
    contextField(OBJECT_OFFSETOF(Context, activationStructure));
    m_body->localSet(structure);
    initializeCell(scope, structure);
    m_body->localGet(scope);
    m_body->i32Const(0);
    m_body->i32Store(JSObject::butterflyOffset());
    m_body->localGet(scope);
    m_body->localGet(next);
    m_body->i32Store(JSScope::offsetOfNext());
    m_body->localGet(scope);
    m_body->localGet(symbolTable);
    m_body->i32Store(JSSymbolTableObject::offsetOfSymbolTable());
    m_body->localGet(scope);
    m_body->i32Const(JSLexicalEnvironment::offsetOfVariables());
    m_body->op(Op::I32Add);
    m_body->localTee(slot);
    m_body->localGet(count);
    m_body->i32Const(3);
    m_body->op(Op::I32Shl);
    m_body->op(Op::I32Add);
    m_body->localSet(end);
    m_body->block();
    m_body->loop();
    m_body->localGet(slot);
    m_body->localGet(end);
    m_body->op(Op::I32GeU);
    m_body->brIf(1);
    m_body->localGet(slot);
    m_body->localGet(tag);
    m_body->i32Store(TagOffset);
    m_body->localGet(slot);
    m_body->localGet(payload);
    m_body->i32Store(PayloadOffset);
    m_body->localGet(slot);
    m_body->i32Const(sizeof(EncodedJSValue));
    m_body->op(Op::I32Add);
    m_body->localSet(slot);
    m_body->br(0);
    m_body->end();
    m_body->end();
    m_body->localGet(scope);
    m_body = main;
}

// The encoding of InferredValue's word when it is thin and invalidated, the state in which
// FunctionExecutable::notifyCreation does nothing more (checked at the runtime's compile)
constexpr uint32_t invalidatedSingleton = (static_cast<uint32_t>(IsInvalidated) << 1) | 1;

// A closure (new_func, new_func_exp) like the slow path's JSFunction::create, like the FTL makes
// one (compileNewFunction): a cell from the allocator of JSFunction's subspace, the header of the
// structure the global object gives functions of the executable's kind (arrow, strict or sloppy,
// with or without `prototype`, builtin), no butterfly, the scope operand and the executable.
// JSFunction::create also tells the executable's singleton watchpoint (an InferredValue) about the
// function, which records the first one until a second invalidates it for good; only DFG and FTL
// read the function it records, and this build has neither. So a site takes this path while that
// watchpoint is invalidated (checked at run time) and the compile invalidates it, so that the first
// closures of a compiled site need no slow path either. Class constructors and functions that a
// set_function_name names (computed keys) keep the slow path; generators and async functions have
// opcodes of their own.
template<typename Bytecode>
void Compiler::emitNewFunction(const JSInstructionStream::Ref& instruction)
{
    constexpr bool isDeclaration = std::is_same_v<Bytecode, OpNewFunc>;
    constexpr SlowPath slowPath = isDeclaration ? llint_slow_path_new_func : llint_slow_path_new_func_exp;
    auto bytecode = instruction->as<Bytecode>();
    FunctionSite* site = nextFunctionSite();
    FunctionExecutable* executable = isDeclaration ? codeBlock()->functionDecl(bytecode.m_functionDecl) : codeBlock()->functionExpr(bytecode.m_functionDecl);
    if (executable->isClassConstructorFunction()) {
        callSlowPath(slowPath, instruction);
        return;
    }
    static_assert(sizeof(InferredValue<JSFunction>) == sizeof(uint32_t));
#if ENABLE(DFG_JIT)
#error "Compiled closures invalidate the singleton watchpoint that the DFG reads"
#endif
    if (!executable->singleton().hasBeenInvalidated())
        executable->singleton().invalidate(m_vm, StringFireDetail("Closures made by compiled code"));
    site->singleton = reinterpret_cast<uintptr_t>(&executable->singleton());
    site->executable = reinterpret_cast<uintptr_t>(executable);
    site->structure = reinterpret_cast<uintptr_t>(JSFunction::selectStructureForNewFuncExp(codeBlock()->globalObject(), executable));
    m_functionSitesByOffset.set(instruction.offset(), site);
    ResultScope result(*this, bytecode.m_dst, cellTag);
    contextAddress(site);
    loadPayload(bytecode.m_scope);
    callHelper(Helper::NewFunction);
    storeNewObject(instruction, bytecode.m_dst, slowPath);
}

// (FunctionSite, scope) -> the new function, or 0 while the executable's singleton watchpoint is
// not invalidated or the allocator has no free cell in its current interval. Nothing between
// taking the cell and writing its fields calls out, so no collection sees it half made.
void Compiler::emitNewFunctionFunction()
{
    // Every word of the cell: the header, the butterfly and the padding after it (to 16 bytes),
    // JSCallee's scope, the executable
    static_assert(JSFunction::offsetOfScopeChain() > JSObject::butterflyOffset());
    static_assert(JSFunction::offsetOfExecutableOrRareData() == JSFunction::offsetOfScopeChain() + sizeof(uint32_t));
    static_assert(sizeof(JSFunction) == JSFunction::offsetOfExecutableOrRareData() + sizeof(uint32_t));
    const ValueType parameters[] = { ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t site = 0, scope = 1;
    uint32_t allocator = m_body->addLocal(ValueType::I32);
    uint32_t function = m_body->addLocal(ValueType::I32);
    uint32_t structure = m_body->addLocal(ValueType::I32);
    m_body->localGet(site);
    m_body->i32Load(OBJECT_OFFSETOF(FunctionSite, singleton));
    m_body->i32Load(0);
    m_body->i32Const(invalidatedSingleton);
    m_body->op(Op::I32Ne);
    m_body->ifThen(Hint::Unlikely);
    m_body->i32Const(0);
    m_body->returnValue();
    m_body->end();
    auto* localAllocator = JSFunction::subspaceFor<JSFunction, SubspaceAccess::OnMainThread>(m_vm)->allocatorFor(sizeof(JSFunction), AllocatorForMode::EnsureAllocator).localAllocator();
    m_body->i32Const(reinterpret_cast<uintptr_t>(localAllocator));
    m_body->localSet(allocator);
    checkFreeCell(nullptr, allocator);
    allocateCell(nullptr, allocator, function);
    m_body->localGet(site);
    m_body->i32Load(OBJECT_OFFSETOF(FunctionSite, structure));
    m_body->localSet(structure);
    initializeCell(function, structure);
    for (uint32_t offset = JSObject::butterflyOffset(); offset < JSFunction::offsetOfScopeChain(); offset += sizeof(uint32_t)) {
        m_body->localGet(function);
        m_body->i32Const(0);
        m_body->i32Store(offset);
    }
    m_body->localGet(function);
    m_body->localGet(scope);
    m_body->i32Store(JSFunction::offsetOfScopeChain());
    m_body->localGet(function);
    m_body->localGet(site);
    m_body->i32Load(OBJECT_OFFSETOF(FunctionSite, executable));
    m_body->i32Store(JSFunction::offsetOfExecutableOrRareData());
    m_body->localGet(function);
    m_body = main;
}

// set_function_name names a function from a computed key: `{ [key]: function () {} }`, class
// fields and methods with computed keys. Where scan found the new_func_exp that made the function
// and its site makes it in WASM (no class constructor, getter or setter, whose names differ), a
// helper of the runtime names a function as that site made it (its structure and executable, no
// rare data, no butterfly) from a string like the interpreter's last naming there did, else
// setFunctionNameFromCompiledCode runs the interpreter's slow path and keeps what it did in the
// site. Symbols (their name is made from the description) and everything else take C++.
void Compiler::emitSetFunctionName(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpSetFunctionName>();
    FunctionSite* site = nullptr;
    auto named = m_namedFunctions.find(instruction.offset());
    if (named != m_namedFunctions.end())
        site = m_functionSitesByOffset.get(named->value);
    auto* executable = site ? reinterpret_cast<FunctionExecutable*>(site->executable) : nullptr;
    if (!executable || executable->isGetter() || executable->isSetter() || executable->isClassConstructorFunction()) {
        callSlowPath(llint_slow_path_set_function_name, instruction);
        return;
    }
    pushFrame();
    contextAddress(site);
    loadTag(bytecode.m_function);
    loadPayload(bytecode.m_function);
    loadTag(bytecode.m_name);
    loadPayload(bytecode.m_name);
    callHelper(Helper::SetFunctionName);
    m_body->op(Op::I32Eqz);
    m_body->ifThen(Hint::Unlikely);
    pushFrame();
    instructionAddress(instruction.offset());
    contextAddress(site);
    m_body->i32Const(reinterpret_cast<uintptr_t>(&setFunctionNameFromCompiledCode));
    m_body->callIndirect(callType());
    checkException(instruction);
    m_body->end();
}

// (frame, FunctionSite, function tag and payload, name tag and payload) -> 1 when it named the
// function like reifyName: a FunctionRareData from its allocator (the template's fields, the
// executable, the name reified), cleared out-of-line storage of the size the site's structure with
// `name` has, the name's string at its place (the key's own cell when it is no rope: a string's
// identity is not observable, the interpreter makes a new cell of the same text), then the
// butterfly, the rare data and that structure into the function, with the write barrier. 0 for
// anything else, or when an allocator has no free cell in its current interval; nothing between
// taking the cells and writing them calls out.
void Compiler::emitSetFunctionNameFunction()
{
    static_assert(JSFunction::rareDataTag == 1);
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t frame = 0, site = 1, functionTag = 2, function = 3, nameTag = 4, name = 5;
    static_assert(cfr == frame, "the write barrier's frame");
    uint32_t rareAllocator = m_body->addLocal(ValueType::I32);
    uint32_t storageAllocator = m_body->addLocal(ValueType::I32);
    uint32_t rareData = m_body->addLocal(ValueType::I32);
    uint32_t butterfly = m_body->addLocal(ValueType::I32);
    uint32_t structure = m_body->addLocal(ValueType::I32);
    auto returnZeroIf = [&] {
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
    };
    auto siteField = [&](ptrdiff_t offset) {
        m_body->localGet(site);
        m_body->i32Load(offset);
    };
    // A function and a string
    m_body->localGet(functionTag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    m_body->localGet(nameTag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    m_body->op(Op::I32Or);
    returnZeroIf();
    cellType(name);
    m_body->i32Const(StringType);
    m_body->op(Op::I32Ne);
    returnZeroIf();
    // No rope: the interpreter resolves it first (which can throw for lack of memory)
    m_body->localGet(name);
    m_body->i32Load(JSString::offsetOfValue());
    m_body->i32Const(JSString::isRopeInPointer);
    m_body->op(Op::I32And);
    returnZeroIf();
    // The site's fill of this epoch, and the function as the site made it
    siteField(OBJECT_OFFSETOF(FunctionSite, namedEpoch));
    m_body->i32Const(reinterpret_cast<uintptr_t>(&callTargets(m_vm).epoch));
    m_body->i32Load(0);
    m_body->op(Op::I32Ne);
    m_body->localGet(function);
    m_body->i32Load(JSCell::structureIDOffset());
    siteField(OBJECT_OFFSETOF(FunctionSite, structure));
    m_body->op(Op::I32Ne);
    m_body->op(Op::I32Or);
    m_body->localGet(function);
    m_body->i32Load(JSFunction::offsetOfExecutableOrRareData());
    siteField(OBJECT_OFFSETOF(FunctionSite, executable));
    m_body->op(Op::I32Ne);
    m_body->op(Op::I32Or);
    m_body->localGet(function);
    m_body->i32Load(JSObject::butterflyOffset());
    m_body->op(Op::I32Or);
    returnZeroIf();
    // Both cells, without a call between them
    auto* rareDataAllocator = FunctionRareData::subspaceFor<FunctionRareData, SubspaceAccess::OnMainThread>(m_vm)->allocatorFor(sizeof(FunctionRareData), AllocatorForMode::EnsureAllocator).localAllocator();
    m_body->i32Const(reinterpret_cast<uintptr_t>(rareDataAllocator));
    m_body->localSet(rareAllocator);
    siteField(OBJECT_OFFSETOF(FunctionSite, storageAllocator));
    m_body->localSet(storageAllocator);
    checkFreeCell(nullptr, rareAllocator);
    checkFreeCell(nullptr, storageAllocator);
    allocateCell(nullptr, rareAllocator, rareData);
    allocateCell(nullptr, storageAllocator, butterfly);
    m_body->i32Const(reinterpret_cast<uintptr_t>(m_vm.functionRareDataStructure.get()));
    m_body->localSet(structure);
    initializeCell(rareData, structure);
    for (uint32_t offset = sizeof(JSCell); offset < sizeof(FunctionRareData); offset += sizeof(uint32_t)) {
        m_body->localGet(rareData);
        if (offset == FunctionRareData::offsetOfExecutable())
            siteField(OBJECT_OFFSETOF(FunctionSite, executable));
        else {
            m_body->i32Const(reinterpret_cast<uintptr_t>(functionRareDataTemplate.data()) + offset);
            m_body->i32Load(0);
        }
        m_body->i32Store(offset);
    }
    // The storage cleared like Butterfly::createOrGrowPropertyStorage clears it (the slots
    // beyond `name` stay empty until a property takes them)
    m_body->i32Const(0);
    m_body->localSet(structure);
    m_body->block();
    m_body->loop();
    m_body->localGet(structure);
    siteField(OBJECT_OFFSETOF(FunctionSite, storageBytes));
    m_body->op(Op::I32GeU);
    m_body->brIf(1);
    m_body->localGet(butterfly);
    m_body->localGet(structure);
    m_body->op(Op::I32Add);
    m_body->i64Const(0);
    m_body->i64Store(0);
    m_body->localGet(structure);
    m_body->i32Const(sizeof(EncodedJSValue));
    m_body->op(Op::I32Add);
    m_body->localSet(structure);
    m_body->br(0);
    m_body->end();
    m_body->end();
    // The butterfly after the storage (Butterfly::fromBase without an indexing header), the name
    m_body->localGet(butterfly);
    siteField(OBJECT_OFFSETOF(FunctionSite, storageBytes));
    m_body->op(Op::I32Add);
    m_body->i32Const(sizeof(IndexingHeader));
    m_body->op(Op::I32Add);
    m_body->localTee(butterfly);
    siteField(OBJECT_OFFSETOF(FunctionSite, nameDisplacement));
    m_body->op(Op::I32Add);
    m_body->localTee(structure);
    m_body->i32Const(cellTag);
    m_body->i32Store(TagOffset);
    m_body->localGet(structure);
    m_body->localGet(name);
    m_body->i32Store(PayloadOffset);
    m_body->localGet(function);
    m_body->localGet(butterfly);
    m_body->i32Store(JSObject::butterflyOffset());
    m_body->localGet(function);
    m_body->localGet(rareData);
    m_body->i32Const(JSFunction::rareDataTag);
    m_body->op(Op::I32Or);
    m_body->i32Store(JSFunction::offsetOfExecutableOrRareData());
    m_body->localGet(function);
    siteField(OBJECT_OFFSETOF(FunctionSite, namedStructureID));
    m_body->i32Store(JSCell::structureIDOffset());
    writeBarrier(function);
    m_body->i32Const(1);
    m_body = main;
}

// Template literals and string concatenations the bytecode generator knows to be of strings: two or
// three operands, `${a}-${b}` after the to_string of each part. Strings make a rope in WASM
// (emitNewRopeFunction); anything else (an object, a symbol, a number) takes the slow path, which
// runs toString of each operand in order with its side effects and throws for a symbol.
void Compiler::emitStrcat(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpStrcat>();
    if (bytecode.m_count != 2 && bytecode.m_count != 3) {
        callSlowPath(slow_path_strcat, instruction);
        return;
    }
    ResultScope result(*this, bytecode.m_dst, cellTag);
    // The operands from m_src down (jsStringFromRegisterArray)
    for (int i = 0; i < 3; ++i) {
        if (i < bytecode.m_count) {
            VirtualRegister operand(bytecode.m_src.offset() - i);
            loadTag(operand);
            loadPayload(operand);
        } else {
            m_body->i32Const(cellTag);
            m_body->i32Const(0);
        }
    }
    callHelper(Helper::NewRope);
    storeNewObject(instruction, bytecode.m_dst, slow_path_strcat);
}

void Compiler::stringLengthAndFlags(uint32_t stringLocal, uint32_t lengthLocal, uint32_t flagsLocal)
{
    static_assert(JSRopeString::is8BitInPointer == StringImpl::flagIs8Bit());
    m_body->localGet(stringLocal);
    m_body->i32Load(JSString::offsetOfValue());
    m_body->localTee(flagsLocal);
    m_body->i32Const(JSString::isRopeInPointer);
    m_body->op(Op::I32And);
    m_body->ifThen();
    m_body->localGet(stringLocal);
    m_body->i32Load(JSRopeString::offsetOfLength());
    m_body->localSet(lengthLocal);
    m_body->elseThen();
    m_body->localGet(flagsLocal);
    m_body->i32Load(StringImpl::lengthMemoryOffset());
    m_body->localGet(flagsLocal);
    m_body->i32Load(StringImpl::flagsOffset());
    m_body->localSet(flagsLocal);
    m_body->localSet(lengthLocal);
    m_body->end();
}

// (tag and payload of three operands, the third a cell tag and 0 when there are two) -> the rope
// of the strings, or 0 for the slow path: an operand that is no string, a length beyond
// JSString::MaxLength (the slow path throws the RangeError), no free cell in the current interval
// of the allocator. Like RopeBuilder and jsString(globalObject, s1, s2): empty strings are left
// out, one string left is the result itself, none the empty string (every empty string is the VM's
// one, so the first operand), else a JSRopeString of two or three fibers like
// JSRopeString::create: the first fiber with the rope bit and the 8-bit flag of all of them, the
// length, the other fibers (the third null for two). Every empty string is 8-bit, so the flag of
// all operands is that of the fibers. Nothing between taking the cell and writing its fields calls
// out.
void Compiler::emitNewRopeFunction()
{
    // The 32-bit layout: the first fiber in JSString's value, then the length and two fibers
    static_assert(JSRopeString::offsetOfFiber0() == JSString::offsetOfValue());
    static_assert(JSRopeString::offsetOfLength() == JSString::offsetOfValue() + sizeof(uint32_t));
    static_assert(JSRopeString::offsetOfFiber1() == JSRopeString::offsetOfLength() + sizeof(uint32_t));
    static_assert(JSRopeString::offsetOfFiber2() == JSRopeString::offsetOfFiber1() + sizeof(uint32_t));
    static_assert(sizeof(JSRopeString) == JSRopeString::offsetOfFiber2() + sizeof(uint32_t));
    static_assert(JSString::MaxLength == static_cast<unsigned>(std::numeric_limits<int32_t>::max()));
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t aTag = 0, a = 1, bTag = 2, b = 3, cTag = 4, c = 5;
    uint32_t aLength = m_body->addLocal(ValueType::I32);
    uint32_t bLength = m_body->addLocal(ValueType::I32);
    uint32_t cLength = m_body->addLocal(ValueType::I32);
    uint32_t aFlags = m_body->addLocal(ValueType::I32);
    uint32_t bFlags = m_body->addLocal(ValueType::I32);
    uint32_t cFlags = m_body->addLocal(ValueType::I32);
    uint32_t length = m_body->addLocal(ValueType::I32);
    uint32_t allocator = m_body->addLocal(ValueType::I32);
    uint32_t rope = m_body->addLocal(ValueType::I32);
    uint32_t structure = m_body->addLocal(ValueType::I32);
    auto returnZeroIf = [&] {
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
    };
    auto notString = [&](uint32_t cell) {
        cellType(cell);
        m_body->i32Const(StringType);
        m_body->op(Op::I32Ne);
    };
    // Three cells (the third may be absent), then strings
    for (uint32_t tag : { aTag, bTag, cTag }) {
        m_body->localGet(tag);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Ne);
        if (tag != aTag)
            m_body->op(Op::I32Or);
    }
    returnZeroIf();
    notString(a);
    notString(b);
    m_body->op(Op::I32Or);
    returnZeroIf();
    stringLengthAndFlags(a, aLength, aFlags);
    stringLengthAndFlags(b, bLength, bFlags);
    m_body->i32Const(StringImpl::flagIs8Bit());
    m_body->localSet(cFlags);
    m_body->localGet(c);
    m_body->ifThen();
    notString(c);
    returnZeroIf();
    stringLengthAndFlags(c, cLength, cFlags);
    m_body->end();
    // Empty strings left out, from the last
    m_body->localGet(cLength);
    m_body->op(Op::I32Eqz);
    m_body->ifThen();
    m_body->i32Const(0);
    m_body->localSet(c);
    m_body->end();
    m_body->localGet(bLength);
    m_body->op(Op::I32Eqz);
    m_body->ifThen();
    m_body->localGet(c);
    m_body->localSet(b);
    m_body->localGet(cLength);
    m_body->localSet(bLength);
    m_body->i32Const(0);
    m_body->localSet(c);
    m_body->i32Const(0);
    m_body->localSet(cLength);
    m_body->end();
    m_body->localGet(aLength);
    m_body->op(Op::I32Eqz);
    m_body->localGet(b);
    m_body->i32Const(0);
    m_body->op(Op::I32Ne);
    m_body->op(Op::I32And);
    m_body->ifThen();
    m_body->localGet(b);
    m_body->localSet(a);
    m_body->localGet(bLength);
    m_body->localSet(aLength);
    m_body->localGet(c);
    m_body->localSet(b);
    m_body->localGet(cLength);
    m_body->localSet(bLength);
    m_body->i32Const(0);
    m_body->localSet(c);
    m_body->i32Const(0);
    m_body->localSet(cLength);
    m_body->end();
    // One string (or none but the empty one): itself
    m_body->localGet(b);
    m_body->op(Op::I32Eqz);
    m_body->ifThen();
    m_body->localGet(a);
    m_body->returnValue();
    m_body->end();
    // The sum within MaxLength, unsigned (each length is at most MaxLength)
    m_body->localGet(aLength);
    m_body->localGet(bLength);
    m_body->op(Op::I32Add);
    m_body->localTee(length);
    m_body->i32Const(std::numeric_limits<int32_t>::max());
    m_body->op(Op::I32GtU);
    returnZeroIf();
    m_body->localGet(length);
    m_body->localGet(cLength);
    m_body->op(Op::I32Add);
    m_body->localTee(length);
    m_body->i32Const(std::numeric_limits<int32_t>::max());
    m_body->op(Op::I32GtU);
    returnZeroIf();
    auto* localAllocator = JSRopeString::subspaceFor<JSRopeString, SubspaceAccess::OnMainThread>(m_vm)->allocatorFor(sizeof(JSRopeString), AllocatorForMode::EnsureAllocator).localAllocator();
    m_body->i32Const(reinterpret_cast<uintptr_t>(localAllocator));
    m_body->localSet(allocator);
    checkFreeCell(nullptr, allocator);
    allocateCell(nullptr, allocator, rope);
    m_body->i32Const(reinterpret_cast<uintptr_t>(m_vm.stringStructure.get()));
    m_body->localSet(structure);
    initializeCell(rope, structure);
    m_body->localGet(rope);
    m_body->localGet(a);
    m_body->i32Const(JSString::isRopeInPointer);
    m_body->op(Op::I32Or);
    m_body->localGet(aFlags);
    m_body->localGet(bFlags);
    m_body->op(Op::I32And);
    m_body->localGet(cFlags);
    m_body->op(Op::I32And);
    m_body->i32Const(JSRopeString::is8BitInPointer);
    m_body->op(Op::I32And);
    m_body->op(Op::I32Or);
    m_body->i32Store(JSRopeString::offsetOfFiber0());
    m_body->localGet(rope);
    m_body->localGet(length);
    m_body->i32Store(JSRopeString::offsetOfLength());
    m_body->localGet(rope);
    m_body->localGet(b);
    m_body->i32Store(JSRopeString::offsetOfFiber1());
    m_body->localGet(rope);
    m_body->localGet(c);
    m_body->i32Store(JSRopeString::offsetOfFiber2());
    m_body->localGet(rope);
    m_body = main;
}

// An arguments object like DirectArguments::createByCopying (the interpreter's
// slow_path_create_direct_arguments): its cell from the allocator of its size class, as JSC's JITs
// allocate one of a variable size, the realm's structure of arguments objects, the frame's
// arguments copied (also those of missing parameters, undefined since the arity fixup)
void Compiler::emitCreateDirectArguments(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpCreateDirectArguments>();
    ResultScope result(*this, bytecode.m_dst, cellTag);
    pushFrame();
    m_body->i32Const(codeBlock()->numParameters() - 1);
    pushContext();
    callHelper(Helper::NewDirectArguments);
    storeNewObject(instruction, bytecode.m_dst, llint_slow_path_create_direct_arguments);
}

// (frame, number of parameters without `this`, context) -> the new DirectArguments, or 0 when the
// size class has no allocator yet or its free list no cell in the current interval. Its length is
// the frame's argument count, its capacity at least the parameters; the overrides
// (m_mappedArguments, m_modifiedArgumentsDescriptor) and the butterfly are null. Nothing between
// taking the cell and writing its fields calls out, so no collection sees it half made.
void Compiler::emitNewDirectArgumentsFunction()
{
    static_assert(sizeof(Allocator) == sizeof(uint32_t) && sizeof(WriteBarrier<JSFunction>) == sizeof(uint32_t));
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t frame = 0, minimumCapacity = 1;
    m_helperContext = 2;
    uint32_t length = m_body->addLocal(ValueType::I32);
    uint32_t capacity = m_body->addLocal(ValueType::I32);
    uint32_t size = m_body->addLocal(ValueType::I32);
    uint32_t allocator = m_body->addLocal(ValueType::I32);
    uint32_t arguments = m_body->addLocal(ValueType::I32);
    uint32_t structure = m_body->addLocal(ValueType::I32);
    uint32_t index = m_body->addLocal(ValueType::I32);
    const uint32_t storage = DirectArguments::storageOffset();
    auto header = [](CallFrameSlot slot, int32_t part) { return static_cast<uint32_t>(static_cast<int>(slot) * sizeof(Register) + part); };
    auto returnZeroIf = [&] {
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
    };
    m_body->localGet(frame);
    m_body->i32Load(header(CallFrameSlot::argumentCountIncludingThis, PayloadOffset));
    m_body->i32Const(1);
    m_body->op(Op::I32Sub);
    m_body->localTee(length);
    m_body->localGet(minimumCapacity);
    m_body->localGet(length);
    m_body->localGet(minimumCapacity);
    m_body->op(Op::I32GtU);
    m_body->select();
    m_body->localTee(capacity);
    m_body->i32Const(3);
    m_body->op(Op::I32Shl);
    m_body->i32Const(storage);
    m_body->op(Op::I32Add);
    m_body->localTee(size);
    m_body->i32Const(MarkedSpace::largeCutoff);
    m_body->op(Op::I32GtU);
    returnZeroIf();
    // The allocator of the size class (CompleteSubspace::allocatorFor)
    m_body->localGet(size);
    m_body->i32Const(MarkedSpace::sizeStep - 1);
    m_body->op(Op::I32Add);
    m_body->i32Const(WTF::fastLog2(static_cast<unsigned>(MarkedSpace::sizeStep)));
    m_body->op(Op::I32ShrU);
    m_body->i32Const(2);
    m_body->op(Op::I32Shl);
    m_body->i32Load(reinterpret_cast<uintptr_t>(&m_vm.heap.cellSpace) + CompleteSubspace::offsetOfAllocatorForSizeStep());
    m_body->localTee(allocator);
    m_body->op(Op::I32Eqz);
    returnZeroIf();
    checkFreeCell(nullptr, allocator);
    allocateCell(nullptr, allocator, arguments);
    contextField(OBJECT_OFFSETOF(Context, directArgumentsStructure));
    m_body->localSet(structure);
    initializeCell(arguments, structure);
    // The butterfly and every field null, then the callee, length and capacity
    for (uint32_t offset = JSObject::butterflyOffset(); offset < storage; offset += sizeof(uint32_t)) {
        m_body->localGet(arguments);
        m_body->i32Const(0);
        m_body->i32Store(offset);
    }
    m_body->localGet(arguments);
    m_body->localGet(frame);
    m_body->i32Load(header(CallFrameSlot::callee, PayloadOffset));
    m_body->i32Store(DirectArguments::offsetOfCallee());
    m_body->localGet(arguments);
    m_body->localGet(length);
    m_body->i32Store(DirectArguments::offsetOfLength());
    m_body->localGet(arguments);
    m_body->localGet(capacity);
    m_body->i32Store(DirectArguments::offsetOfMinCapacity());
    // The arguments, `this` not
    m_body->i32Const(0);
    m_body->localSet(index);
    m_body->block();
    m_body->loop();
    m_body->localGet(index);
    m_body->localGet(capacity);
    m_body->op(Op::I32GeU);
    m_body->brIf(1);
    m_body->localGet(arguments);
    m_body->localGet(index);
    m_body->i32Const(3);
    m_body->op(Op::I32Shl);
    m_body->localTee(size);
    m_body->op(Op::I32Add);
    m_body->localGet(frame);
    m_body->localGet(size);
    m_body->op(Op::I32Add);
    m_body->i64Load(header(CallFrameSlot::thisArgument, 0) + sizeof(Register));
    m_body->i64Store(storage);
    m_body->localGet(index);
    m_body->i32Const(1);
    m_body->op(Op::I32Add);
    m_body->localSet(index);
    m_body->br(0);
    m_body->end();
    m_body->end();
    m_body->localGet(arguments);
    m_body = main;
}

// The arguments object of strict code and of functions whose parameters are not simple
// (create_cloned_arguments), like ClonedArguments::createWithMachineFrame: where the realm's
// structure of them is the contiguous one with `length` its only property, out of line (no bad
// time, checked at run time), a runtime helper makes it, else the interpreter's slow path
void Compiler::emitCreateClonedArguments(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpCreateClonedArguments>();
    Structure* structure = codeBlock()->globalObject()->clonedArgumentsStructure();
    unsigned attributes = 0;
    if (!hasContiguous(structure->indexingType()) || structure->mayInterceptIndexedAccesses() || structure->storedPrototypeObject()->needsSlowPutIndexing()
        || structure->outOfLineCapacity() != initialOutOfLineCapacity || structure->outOfLineSize() != 1
        || structure->get(m_vm, m_vm.propertyNames->length, attributes) != clonedArgumentsLengthPropertyOffset) {
        callSlowPath(llint_slow_path_create_cloned_arguments, instruction);
        return;
    }
    ResultScope result(*this, bytecode.m_dst, cellTag);
    pushFrame();
    pushContext();
    callHelper(Helper::NewClonedArguments);
    storeNewObject(instruction, bytecode.m_dst, llint_slow_path_create_cloned_arguments);
}

// (frame, context) -> the new ClonedArguments, or 0 while the realm has a bad time, for a size
// beyond the small cells and when an allocator is missing or has no free cell in its current
// interval. Like ClonedArguments::createEmpty and createWithInlineFrame: the cell from its
// allocator, a butterfly of the structure's out-of-line capacity (cleared) and a vector of exactly
// the frame's arguments (copied, `this` not), `length` the argument count at its out-of-line place,
// the callee. Nothing between taking the cells and writing them calls out.
void Compiler::emitNewClonedArgumentsFunction()
{
    static_assert(sizeof(ClonedArguments) == ClonedArguments::offsetOfCallee() + sizeof(uint32_t));
    const ValueType parameters[] = { ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t frame = 0;
    m_helperContext = 1;
    uint32_t length = m_body->addLocal(ValueType::I32);
    uint32_t size = m_body->addLocal(ValueType::I32);
    uint32_t cellAllocator = m_body->addLocal(ValueType::I32);
    uint32_t storageAllocator = m_body->addLocal(ValueType::I32);
    uint32_t arguments = m_body->addLocal(ValueType::I32);
    uint32_t butterfly = m_body->addLocal(ValueType::I32);
    uint32_t structure = m_body->addLocal(ValueType::I32);
    uint32_t index = m_body->addLocal(ValueType::I32);
    constexpr uint32_t propertyBytes = initialOutOfLineCapacity * sizeof(EncodedJSValue);
    auto header = [](CallFrameSlot slot, int32_t part) { return static_cast<uint32_t>(static_cast<int>(slot) * sizeof(Register) + part); };
    auto returnZeroIf = [&] {
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
    };
    // Having a bad time: the slow put structure
    contextField(OBJECT_OFFSETOF(Context, havingABadTime));
    m_body->i32Load8U(WatchpointSet::offsetOfState());
    m_body->i32Const(IsInvalidated);
    m_body->op(Op::I32Eq);
    returnZeroIf();
    // The butterfly's size: the properties, the indexing header, the arguments
    m_body->localGet(frame);
    m_body->i32Load(header(CallFrameSlot::argumentCountIncludingThis, PayloadOffset));
    m_body->i32Const(1);
    m_body->op(Op::I32Sub);
    m_body->localTee(length);
    m_body->i32Const(3);
    m_body->op(Op::I32Shl);
    m_body->i32Const(propertyBytes + sizeof(IndexingHeader));
    m_body->op(Op::I32Add);
    m_body->localTee(size);
    m_body->i32Const(MarkedSpace::largeCutoff);
    m_body->op(Op::I32GtU);
    returnZeroIf();
    // The allocator of the size class (CompleteSubspace::allocatorFor)
    m_body->localGet(size);
    m_body->i32Const(MarkedSpace::sizeStep - 1);
    m_body->op(Op::I32Add);
    m_body->i32Const(WTF::fastLog2(static_cast<unsigned>(MarkedSpace::sizeStep)));
    m_body->op(Op::I32ShrU);
    m_body->i32Const(2);
    m_body->op(Op::I32Shl);
    m_body->i32Load(reinterpret_cast<uintptr_t>(&m_vm.heap.auxiliarySpace) + CompleteSubspace::offsetOfAllocatorForSizeStep());
    m_body->localTee(storageAllocator);
    m_body->op(Op::I32Eqz);
    returnZeroIf();
    auto* localAllocator = ClonedArguments::subspaceFor<ClonedArguments, SubspaceAccess::OnMainThread>(m_vm)->allocatorFor(sizeof(ClonedArguments), AllocatorForMode::EnsureAllocator).localAllocator();
    m_body->i32Const(reinterpret_cast<uintptr_t>(localAllocator));
    m_body->localSet(cellAllocator);
    checkFreeCell(nullptr, cellAllocator);
    checkFreeCell(nullptr, storageAllocator);
    allocateCell(nullptr, cellAllocator, arguments);
    allocateCell(nullptr, storageAllocator, butterfly);
    contextField(OBJECT_OFFSETOF(Context, clonedArgumentsStructure));
    m_body->localSet(structure);
    initializeCell(arguments, structure);
    // The properties cleared like Butterfly::tryCreate clears them, the indexing header after
    // them, the butterfly after it (Butterfly::fromBase)
    for (uint32_t offset = 0; offset < propertyBytes; offset += sizeof(EncodedJSValue)) {
        m_body->localGet(butterfly);
        m_body->i64Const(0);
        m_body->i64Store(offset);
    }
    m_body->localGet(butterfly);
    m_body->i32Const(propertyBytes);
    m_body->op(Op::I32Add);
    m_body->localTee(butterfly);
    m_body->localGet(length);
    m_body->i32Store(IndexingHeader::offsetOfPublicLength());
    m_body->localGet(butterfly);
    m_body->localGet(length);
    m_body->i32Store(IndexingHeader::offsetOfVectorLength());
    m_body->localGet(butterfly);
    m_body->i32Const(sizeof(IndexingHeader));
    m_body->op(Op::I32Add);
    m_body->localSet(butterfly);
    // `length`, an int32
    constexpr int32_t lengthPlace = -static_cast<int32_t>(sizeof(IndexingHeader)) + static_cast<int32_t>(offsetInOutOfLineStorage(clonedArgumentsLengthPropertyOffset)) * static_cast<int32_t>(sizeof(EncodedJSValue));
    static_assert(lengthPlace < 0);
    m_body->localGet(butterfly);
    m_body->i32Const(lengthPlace);
    m_body->op(Op::I32Add);
    m_body->localTee(size);
    m_body->i32Const(int32Tag);
    m_body->i32Store(TagOffset);
    m_body->localGet(size);
    m_body->localGet(length);
    m_body->i32Store(PayloadOffset);
    // The arguments, `this` not
    m_body->i32Const(0);
    m_body->localSet(index);
    m_body->block();
    m_body->loop();
    m_body->localGet(index);
    m_body->localGet(length);
    m_body->op(Op::I32GeU);
    m_body->brIf(1);
    m_body->localGet(butterfly);
    m_body->localGet(index);
    m_body->i32Const(3);
    m_body->op(Op::I32Shl);
    m_body->localTee(size);
    m_body->op(Op::I32Add);
    m_body->localGet(frame);
    m_body->localGet(size);
    m_body->op(Op::I32Add);
    m_body->i64Load(header(CallFrameSlot::thisArgument, 0) + sizeof(Register));
    m_body->i64Store(0);
    m_body->localGet(index);
    m_body->i32Const(1);
    m_body->op(Op::I32Add);
    m_body->localSet(index);
    m_body->br(0);
    m_body->end();
    m_body->end();
    m_body->localGet(arguments);
    m_body->localGet(butterfly);
    m_body->i32Store(JSObject::butterflyOffset());
    m_body->localGet(arguments);
    m_body->localGet(frame);
    m_body->i32Load(header(CallFrameSlot::callee, PayloadOffset));
    m_body->i32Store(ClonedArguments::offsetOfCallee());
    m_body->localGet(arguments);
    m_body = main;
}

// call_varargs and tail_call_varargs of an arguments object (`f.apply(this, arguments)`): its
// frame in WASM (emitVarargsFrameFunction), then a call like other calls of compiled code make it
// (compiledCall, with this call's argument count and frame in the site's cache), or the tail call
// leaves the function like op_tail_call's (pendingTailCall). Any other value, more than 64
// arguments, a frame without room, a callee not in the callee table: the frame again through
// callVarargsFromCompiledCode, or finishTailCall and the interpreter for a tail call.
template<typename Bytecode>
void Compiler::emitVarargsCall(const JSInstructionStream::Ref& instruction)
{
    constexpr bool isTailCall = std::is_same_v<Bytecode, OpTailCallVarargs>;
    auto bytecode = instruction->as<Bytecode>();
    CallSiteCache* site = nullptr;
    if constexpr (!isTailCall) {
        site = nextCallSite();
    }
    if (bytecode.m_callee.isConstant()) {
        if constexpr (isTailCall)
            emitTailCallExit(instruction);
        else
            callSlowPath(callVarargsFromCompiledCode<Bytecode>, instruction);
        return;
    }
    auto header = [](CallFrameSlot slot, int32_t part) { return static_cast<uint32_t>(static_cast<int>(slot) * sizeof(Register) + part); };
    pushFrame();
    loadTag(bytecode.m_arguments);
    loadPayload(bytecode.m_arguments);
    loadTag(bytecode.m_thisValue);
    loadPayload(bytecode.m_thisValue);
    m_body->i32Const(-bytecode.m_firstFree.offset());
    m_body->i32Const(bytecode.m_firstVarArg);
    callHelper(Helper::VarargsFrame);
    m_body->localSet(m_g);
    if constexpr (isTailCall) {
        auto store = [&](uint32_t* address, const auto& value) {
            m_body->i32Const(reinterpret_cast<uintptr_t>(address));
            value();
            m_body->i32Store(0);
        };
        m_body->localGet(m_g);
        m_body->ifThen();
        store(&pendingTailCall.calleeTag, [&] { loadTag(bytecode.m_callee); });
        store(&pendingTailCall.callee, [&] { loadPayload(bytecode.m_callee); });
        store(&pendingTailCall.argvBytes, [&] {
            pushFrame();
            m_body->localGet(m_g);
            m_body->op(Op::I32Sub);
        });
        store(&pendingTailCall.argc, [&] {
            m_body->localGet(m_g);
            m_body->i32Load(header(CallFrameSlot::argumentCountIncludingThis, PayloadOffset));
        });
        pushFrame();
        m_body->i32Const(CallSiteIndex(BytecodeIndex(instruction.offset())).bits());
        m_body->i32Store(header(CallFrameSlot::argumentCountIncludingThis, TagOffset));
        m_body->i32Const(tailCallStatus);
        m_body->returnValue();
        m_body->end();
        emitTailCallExit(instruction);
    } else {
        site->calleeOffset = bytecode.m_callee.offset() * static_cast<int>(sizeof(Register));
        site->callSiteBits = CallSiteIndex(BytecodeIndex(instruction.offset())).bits();
        site->isConstruct = 0;
        beginFastPaths();
        m_body->localGet(m_g);
        m_body->ifThen();
        {
            // This call's frame and argument count, which compiledCall reads before the call
            contextAddress(site);
            pushFrame();
            m_body->localGet(m_g);
            m_body->op(Op::I32Sub);
            m_body->i32Store(OBJECT_OFFSETOF(CallSiteCache, argvBytes));
            contextAddress(site);
            m_body->localGet(m_g);
            m_body->i32Load(header(CallFrameSlot::argumentCountIncludingThis, PayloadOffset));
            m_body->i32Store(OBJECT_OFFSETOF(CallSiteCache, argc));
            pushFrame();
            contextAddress(site);
            callHelper(Helper::CompiledCall);
            m_body->localTee(m_e);
            m_body->i32Const(compiledCallNotDone);
            m_body->op(Op::I32Ne);
            m_body->ifThen();
            m_body->localGet(m_e);
            m_body->ifThen();
            exceptionExit(instruction);
            m_body->end();
            // The result in the `this` slot of the callee's frame
            m_body->localGet(m_g);
            m_body->i32Load(header(CallFrameSlot::thisArgument, TagOffset));
            m_body->localSet(m_t1);
            m_body->localGet(m_g);
            m_body->i32Load(header(CallFrameSlot::thisArgument, PayloadOffset));
            m_body->localSet(m_t2);
            storeTagAndPayload(bytecode.m_dst, m_t1, m_t2);
            fastPathDone();
            m_body->end();
        }
        m_body->end();
        endFastPaths(callVarargsFromCompiledCode<Bytecode>, instruction);
    }
}

// (frame, tag and payload of the arguments value and of `this`, the caller's used registers, the
// first argument taken) -> the frame of a varargs call with `this`, its argument count and the
// arguments of a DirectArguments that nothing overrode (DirectArguments::copyToArguments: no
// m_mappedArguments, so its length and elements are its own), where calleeFrameForVarargs puts it
// below the caller's registers, or 0: another value, more than 64 arguments, no room for the frame
// in the C loop's stack (sizeFrameForVarargs grows it or throws the RangeError)
void Compiler::emitVarargsFrameFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    const ValueType result[] = { ValueType::I32 };
    auto* main = m_body;
    m_body = &m_module.addFunction(m_module.addType(parameters, result), std::size(parameters));
    constexpr uint32_t frame = 0, tag = 1, payload = 2, thisTag = 3, thisPayload = 4, usedSlots = 5, firstVarArg = 6;
    constexpr int32_t maximumArguments = 64;
    const int32_t alignment = stackAlignmentRegisters();
    uint32_t length = m_body->addLocal(ValueType::I32);
    uint32_t calleeFrame = m_body->addLocal(ValueType::I32);
    uint32_t offset = m_body->addLocal(ValueType::I32);
    auto header = [](CallFrameSlot slot, int32_t part) { return static_cast<uint32_t>(static_cast<int>(slot) * sizeof(Register) + part); };
    auto returnZeroIf = [&] {
        m_body->ifThen(Hint::Unlikely);
        m_body->i32Const(0);
        m_body->returnValue();
        m_body->end();
    };
    m_body->localGet(tag);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    returnZeroIf();
    cellType(payload);
    m_body->i32Const(DirectArgumentsType);
    m_body->op(Op::I32Ne);
    returnZeroIf();
    m_body->localGet(payload);
    m_body->i32Load(DirectArguments::offsetOfMappedArguments());
    returnZeroIf();
    // Its length from the first argument taken on (sizeOfVarargs)
    m_body->localGet(payload);
    m_body->i32Load(DirectArguments::offsetOfLength());
    m_body->localTee(length);
    m_body->localGet(firstVarArg);
    m_body->op(Op::I32Sub);
    m_body->i32Const(0);
    m_body->localGet(length);
    m_body->localGet(firstVarArg);
    m_body->op(Op::I32GtU);
    m_body->select();
    m_body->localTee(length);
    m_body->i32Const(maximumArguments);
    m_body->op(Op::I32GtU);
    returnZeroIf();
    // calleeFrameForVarargs: the frame's size aligned, below the used registers, aligned
    m_body->localGet(frame);
    m_body->localGet(usedSlots);
    m_body->localGet(length);
    m_body->i32Const(1 + CallFrame::headerSizeInRegisters + alignment - 1);
    m_body->op(Op::I32Add);
    m_body->i32Const(-alignment);
    m_body->op(Op::I32And);
    m_body->op(Op::I32Add);
    m_body->i32Const(alignment - 1);
    m_body->op(Op::I32Add);
    m_body->i32Const(-alignment);
    m_body->op(Op::I32And);
    m_body->i32Const(3);
    m_body->op(Op::I32Shl);
    m_body->op(Op::I32Sub);
    m_body->localTee(calleeFrame);
    m_body->i32Const(reinterpret_cast<uintptr_t>(cloopStackLimitAddress(m_vm)));
    m_body->i32Load(0);
    m_body->op(Op::I32LtU);
    returnZeroIf();
    m_body->localGet(calleeFrame);
    m_body->localGet(thisTag);
    m_body->i32Store(header(CallFrameSlot::thisArgument, TagOffset));
    m_body->localGet(calleeFrame);
    m_body->localGet(thisPayload);
    m_body->i32Store(header(CallFrameSlot::thisArgument, PayloadOffset));
    m_body->localGet(calleeFrame);
    m_body->localGet(length);
    m_body->i32Const(1);
    m_body->op(Op::I32Add);
    m_body->i32Store(header(CallFrameSlot::argumentCountIncludingThis, PayloadOffset));
    // The elements from the first taken on, after `this`
    m_body->localGet(payload);
    m_body->localGet(firstVarArg);
    m_body->i32Const(3);
    m_body->op(Op::I32Shl);
    m_body->op(Op::I32Add);
    m_body->localSet(payload);
    m_body->localGet(length);
    m_body->i32Const(3);
    m_body->op(Op::I32Shl);
    m_body->localSet(length);
    m_body->i32Const(0);
    m_body->localSet(offset);
    m_body->block();
    m_body->loop();
    m_body->localGet(offset);
    m_body->localGet(length);
    m_body->op(Op::I32GeU);
    m_body->brIf(1);
    m_body->localGet(calleeFrame);
    m_body->localGet(offset);
    m_body->op(Op::I32Add);
    m_body->localGet(payload);
    m_body->localGet(offset);
    m_body->op(Op::I32Add);
    m_body->i64Load(DirectArguments::storageOffset());
    m_body->i64Store(header(CallFrameSlot::thisArgument, 0) + sizeof(Register));
    m_body->localGet(offset);
    m_body->i32Const(sizeof(Register));
    m_body->op(Op::I32Add);
    m_body->localSet(offset);
    m_body->br(0);
    m_body->end();
    m_body->end();
    m_body->localGet(calleeFrame);
    m_body = main;
}

// Scope access inline, like JSC's baseline JIT before it shared its code: a closure variable that
// linking resolved (ClosureVar, for good like ResolvedClosureVar) at its depth and offset, a global
// variable or property behind a check that the metadata still has the type it had when the
// function compiled (only an unresolved one changes after its first runs: those keep calling the
// runtime's helper, which dispatches on the type), the slow path otherwise. Calls of that
// function at every access to a global or a free variable of a closure were 13 to 15 % of the
// engine thread in Turnstile's challenge.
// The plain resolve type of one WithVarInjectionChecks, which the interpreter takes like it after
// varInjectionCheck
static ResolveType withoutVarInjectionChecks(ResolveType type)
{
    switch (type) {
    case GlobalPropertyWithVarInjectionChecks: return GlobalProperty;
    case GlobalVarWithVarInjectionChecks: return GlobalVar;
    case GlobalLexicalVarWithVarInjectionChecks: return GlobalLexicalVar;
    case ClosureVarWithVarInjectionChecks: return ClosureVar;
    default: RELEASE_ASSERT_NOT_REACHED();
    }
}

bool Compiler::inlinesGlobalAccess(ResolveType type)
{
    return type == GlobalProperty || type == GlobalVar || type == GlobalLexicalVar;
}

void Compiler::emitResolveScope(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpResolveScope>();
    auto& metadata = bytecode.metadata(codeBlock());
    ResolveType type = metadata.m_resolveType;
    if (type == ClosureVar) {
        loadPayload(bytecode.m_scope);
        for (unsigned depth = 0; depth < metadata.m_localScopeDepth; ++depth)
            m_body->i32Load(JSScope::offsetOfNext());
        m_body->localSet(m_a);
        storeCell(bytecode.m_dst, m_a);
        return;
    }
    if (inlinesGlobalAccess(type)) {
        beginFastPaths();
        metadataAddress(&metadata);
        m_body->localTee(m_e);
        m_body->i32Load(OBJECT_OFFSETOF(OpResolveScope::Metadata, m_resolveType));
        m_body->i32Const(type);
        m_body->op(Op::I32Eq);
        m_body->ifThen(Hint::Likely);
        resolveScopeFastPath(type, noLocal, m_e, bytecode.m_dst);
        m_body->end();
        endFastPaths(slow_path_resolve_scope, instruction);
        return;
    }
    loadPayload(bytecode.m_scope);
    metadataAddress(&metadata);
    registerAddress(bytecode.m_dst);
    pushContext();
    callHelper(Helper::ResolveScope);
    m_body->localSet(m_next);
    endFastPaths(slow_path_resolve_scope, instruction);
}

void Compiler::resolveScopeFastPath(ResolveType type, uint32_t scope, uint32_t metadata, const Operand& dst)
{
    using Metadata = OpResolveScope::Metadata;
    auto field = [&](ptrdiff_t offset) {
        m_body->localGet(metadata);
        m_body->i32Load(offset);
    };
    switch (type) {
    case GlobalProperty:
        // The global lexical bindings did not change since the cache was made
        field(OBJECT_OFFSETOF(Metadata, m_constantScope));
        m_body->localTee(m_a);
        m_body->i32Load(JSGlobalObject::offsetOfGlobalLexicalBindingEpoch());
        field(OBJECT_OFFSETOF(Metadata, m_globalLexicalBindingEpoch));
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        storeCell(dst, m_a);
        fastPathDone();
        m_body->end();
        return;
    case GlobalVar:
    case GlobalLexicalVar:
    case ModuleVar:
        field(OBJECT_OFFSETOF(Metadata, m_constantScope));
        m_body->localSet(m_a);
        storeCell(dst, m_a);
        fastPathDone();
        return;
    case ClosureVar:
        m_body->localGet(scope);
        m_body->localSet(m_a);
        field(OBJECT_OFFSETOF(Metadata, m_localScopeDepth));
        m_body->localSet(m_b);
        m_body->block();
        m_body->loop();
        m_body->localGet(m_b);
        m_body->op(Op::I32Eqz);
        m_body->brIf(1);
        m_body->localGet(m_a);
        m_body->i32Load(JSScope::offsetOfNext());
        m_body->localSet(m_a);
        m_body->localGet(m_b);
        m_body->i32Const(1);
        m_body->op(Op::I32Sub);
        m_body->localSet(m_b);
        m_body->br(0);
        m_body->end();
        m_body->end();
        storeCell(dst, m_a);
        fastPathDone();
        return;
    case GlobalPropertyWithVarInjectionChecks:
    case GlobalVarWithVarInjectionChecks:
    case GlobalLexicalVarWithVarInjectionChecks:
    case ClosureVarWithVarInjectionChecks:
        noVarInjection();
        m_body->ifThen();
        resolveScopeFastPath(withoutVarInjectionChecks(type), scope, metadata, dst);
        m_body->end();
        return;
    default:
        RELEASE_ASSERT_NOT_REACHED();
    }
}

void Compiler::noVarInjection()
{
    contextField(OBJECT_OFFSETOF(Context, varInjection));
    m_body->i32Load8U(WatchpointSet::offsetOfState());
    m_body->i32Const(IsInvalidated);
    m_body->op(Op::I32Ne);
}

// (scope, metadata, destination address, context) -> 1 when done
void Compiler::emitResolveScopeFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    constexpr uint32_t scope = 0, metadata = 1;
    m_helperContext = 3;
    emitFastPathFunction(parameters, [&] {
        for (auto type : { GlobalProperty, GlobalVar, GlobalLexicalVar, ModuleVar, ClosureVar, GlobalPropertyWithVarInjectionChecks, GlobalVarWithVarInjectionChecks, GlobalLexicalVarWithVarInjectionChecks, ClosureVarWithVarInjectionChecks }) {
            m_body->localGet(metadata);
            m_body->i32Load(OBJECT_OFFSETOF(OpResolveScope::Metadata, m_resolveType));
            m_body->i32Const(type);
            m_body->op(Op::I32Eq);
            m_body->ifThen();
            resolveScopeFastPath(type, scope, metadata, Operand::at(2));
            m_body->end();
        }
    });
}

// Like the interpreter: a global property behind a structure check, a global variable through its
// pointer (a lexical one not before its initialization), a closure variable in its environment
void Compiler::emitGetFromScope(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpGetFromScope>();
    auto& cache = bytecode.metadata(codeBlock());
    ResolveType type = cache.m_getPutInfo.resolveType();
    // A variable the bytecode generator or linking resolved in a closure: a ClosureVar for good
    // (CodeBlock::finishCreation), at its offset in the environment, which the interpreter reads
    // without a slow path
    if (bytecode.m_getPutInfo.resolveType() == ResolvedClosureVar || type == ClosureVar) {
        closureVariableAddress(bytecode.m_scope, &cache.m_operand);
        m_body->localTee(m_c);
        m_body->i32Load(TagOffset);
        m_body->localSet(m_a);
        m_body->localGet(m_c);
        m_body->i32Load(PayloadOffset);
        m_body->localSet(m_b);
        storeTagAndPayload(bytecode.m_dst, m_a, m_b);
        return;
    }
    if (inlinesGlobalAccess(type)) {
        beginFastPaths();
        metadataAddress(&cache);
        m_body->localTee(m_e);
        m_body->i32Load(OBJECT_OFFSETOF(OpGetFromScope::Metadata, m_getPutInfo));
        m_body->i32Const(GetPutInfo::typeBits);
        m_body->op(Op::I32And);
        m_body->i32Const(type);
        m_body->op(Op::I32Eq);
        m_body->ifThen(Hint::Likely);
        if (type == GlobalProperty) {
            loadPayload(bytecode.m_scope);
            m_body->localSet(m_g);
        }
        getFromScopeFastPath(type, m_g, m_e, bytecode.m_dst, static_cast<PropertyOffset>(cache.m_operand) >= firstOutOfLineOffset);
        m_body->end();
        endFastPaths(llint_slow_path_get_from_scope, instruction);
        return;
    }
    loadPayload(bytecode.m_scope);
    metadataAddress(&cache);
    registerAddress(bytecode.m_dst);
    pushContext();
    callHelper(Helper::GetFromScope);
    m_body->localSet(m_next);
    endFastPaths(llint_slow_path_get_from_scope, instruction);
}

// Pushes the address of the closure variable at the offset in `operand` (the metadata's) in the
// scope's environment
void Compiler::closureVariableAddress(const Operand& scope, const void* operand)
{
    loadPayload(scope);
    m_body->i32Const(JSLexicalEnvironment::offsetOfVariables());
    m_body->op(Op::I32Add);
    m_body->i32Load(metadataBase(operand));
    m_body->i32Const(3);
    m_body->op(Op::I32Shl);
    m_body->op(Op::I32Add);
}

void Compiler::getFromScopeFastPath(ResolveType type, uint32_t scope, uint32_t metadata, const Operand& dst, std::optional<bool> outOfLine)
{
    using Metadata = OpGetFromScope::Metadata;
    auto operand = [&] {
        m_body->localGet(metadata);
        m_body->i32Load(OBJECT_OFFSETOF(Metadata, m_operand));
    };
    // The value at the pushed address plus the bias
    auto loadValue = [&](int32_t bias = 0) {
        if (bias) {
            m_body->i32Const(bias);
            m_body->op(Op::I32Add);
        }
        m_body->localTee(m_c);
        m_body->i32Load(TagOffset);
        m_body->localSet(m_a);
        m_body->localGet(m_c);
        m_body->i32Load(PayloadOffset);
        m_body->localSet(m_b);
    };
    auto finish = [&] {
        storeTagAndPayload(dst, m_a, m_b);
        fastPathDone();
    };
    switch (type) {
    case GlobalProperty:
        // The cached structure; at a site, also the kind of offset it had when its function compiled
        m_body->localGet(scope);
        m_body->localTee(m_d);
        m_body->i32Load(JSCell::structureIDOffset());
        m_body->localGet(metadata);
        m_body->i32Load(OBJECT_OFFSETOF(Metadata, m_structureID));
        m_body->op(Op::I32Eq);
        if (outOfLine) {
            operand();
            m_body->localTee(m_t2);
            m_body->i32Const(firstOutOfLineOffset);
            m_body->op(*outOfLine ? Op::I32GeS : Op::I32LtS);
            m_body->op(Op::I32And);
        }
        m_body->ifThen();
        if (!outOfLine) {
            operand();
            m_body->localSet(m_t2);
            loadProperty(m_d, m_t2);
        } else {
            // Inline: after the object's header; out of line: (offset minus firstOutOfLineOffset
            // plus 2) * 8 below the butterfly
            m_body->localGet(m_d);
            if (*outOfLine)
                m_body->i32Load(JSObject::butterflyOffset());
            m_body->localGet(m_t2);
            m_body->i32Const(3);
            m_body->op(Op::I32Shl);
            m_body->op(*outOfLine ? Op::I32Sub : Op::I32Add);
            loadValue(static_cast<int32_t>(*outOfLine ? (firstOutOfLineOffset - 2) * sizeof(EncodedJSValue) : sizeof(JSObjectWithButterfly)));
        }
        finish();
        m_body->end();
        return;
    case GlobalVar:
        operand();
        loadValue();
        finish();
        return;
    case GlobalLexicalVar:
        // Not before its initialization (TDZ): the slow path throws
        operand();
        loadValue();
        m_body->localGet(m_a);
        m_body->i32Const(emptyTag);
        m_body->op(Op::I32Ne);
        m_body->ifThen();
        finish();
        m_body->end();
        return;
    case ClosureVar:
        m_body->localGet(scope);
        m_body->i32Const(JSLexicalEnvironment::offsetOfVariables());
        m_body->op(Op::I32Add);
        operand();
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Add);
        loadValue();
        finish();
        return;
    case GlobalPropertyWithVarInjectionChecks:
    case GlobalVarWithVarInjectionChecks:
    case GlobalLexicalVarWithVarInjectionChecks:
    case ClosureVarWithVarInjectionChecks:
        noVarInjection();
        m_body->ifThen();
        getFromScopeFastPath(withoutVarInjectionChecks(type), scope, metadata, dst, outOfLine);
        m_body->end();
        return;
    default:
        RELEASE_ASSERT_NOT_REACHED();
    }
}

// (scope, metadata, destination address, context) -> 1 when done
void Compiler::emitGetFromScopeFunction()
{
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    constexpr uint32_t scope = 0, metadata = 1;
    m_helperContext = 3;
    emitFastPathFunction(parameters, [&] {
        for (auto type : { GlobalProperty, GlobalVar, GlobalLexicalVar, ClosureVar, GlobalPropertyWithVarInjectionChecks, GlobalVarWithVarInjectionChecks, GlobalLexicalVarWithVarInjectionChecks, ClosureVarWithVarInjectionChecks }) {
            m_body->localGet(metadata);
            m_body->i32Load(OBJECT_OFFSETOF(OpGetFromScope::Metadata, m_getPutInfo));
            m_body->i32Const(GetPutInfo::typeBits);
            m_body->op(Op::I32And);
            m_body->i32Const(type);
            m_body->op(Op::I32Eq);
            m_body->ifThen();
            getFromScopeFastPath(type, scope, metadata, Operand::at(2));
            m_body->end();
        }
    });
}

// Like the interpreter: a closure variable (one with a watchpoint set only when that is already
// invalidated), a global property behind a structure check, a global variable (writable, no
// watchpoint to fire, a lexical one initialized); with the write barrier after the store
void Compiler::emitPutToScope(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<OpPutToScope>();
    auto& cache = bytecode.metadata(codeBlock());
    ResolveType type = cache.m_getPutInfo.resolveType();
    // A closure variable for good (linking resolved it, like get_from_scope's) whose write fires no
    // watchpoint: none, or one already invalidated, which stays so. An obfuscated VM's handlers
    // write its state (`M += 2`) in the closure of its interpreter for nearly every instruction.
    if (type == ClosureVar || (type == ResolvedClosureVar && (!cache.m_watchpointSet || cache.m_watchpointSet->state() == IsInvalidated))) {
        closureVariableAddress(bytecode.m_scope, &cache.m_operand);
        m_body->localTee(m_c);
        loadTag(bytecode.m_value);
        m_body->i32Store(TagOffset);
        m_body->localGet(m_c);
        loadPayload(bytecode.m_value);
        m_body->i32Store(PayloadOffset);
        writeBarrierOnOperands(bytecode.m_scope, bytecode.m_value);
        return;
    }
    pushFrame();
    loadTag(bytecode.m_scope);
    loadPayload(bytecode.m_scope);
    loadTag(bytecode.m_value);
    loadPayload(bytecode.m_value);
    metadataAddress(&bytecode.metadata(codeBlock()));
    pushContext();
    callHelper(Helper::PutToScope);
    m_body->localSet(m_next);
    endFastPaths(llint_slow_path_put_to_scope, instruction);
}

// (frame, scope tag and payload, value tag and payload, metadata, context) -> 1 when done
void Compiler::emitPutToScopeFunction()
{
    using Metadata = OpPutToScope::Metadata;
    const ValueType parameters[] = { ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32, ValueType::I32 };
    m_helperContext = 6;
    const Operand scope = Operand::value(1, 2);
    const Operand value = Operand::value(3, 4);
    constexpr uint32_t metadata = 5;
    auto field = [&](ptrdiff_t offset) {
        m_body->localGet(metadata);
        m_body->i32Load(offset);
    };
    auto resolveType = [&](ResolveType type) {
        field(OBJECT_OFFSETOF(Metadata, m_getPutInfo));
        m_body->i32Const(GetPutInfo::typeBits);
        m_body->op(Op::I32And);
        m_body->i32Const(type);
        m_body->op(Op::I32Eq);
    };
    auto operand = [&] {
        field(OBJECT_OFFSETOF(Metadata, m_operand));
    };
    // No watchpoint set, or an invalidated one (a write fires nothing)
    auto watchpointFree = [&] {
        field(OBJECT_OFFSETOF(Metadata, m_watchpointSet));
        m_body->localTee(m_e);
        m_body->op(Op::I32Eqz);
        m_body->localGet(m_e);
        m_body->i32Load8U(WatchpointSet::offsetOfState());
        m_body->i32Const(IsInvalidated);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32Or);
    };
    // The value at the address on the stack
    auto store = [&] {
        m_body->localTee(m_c);
        loadTag(value);
        m_body->i32Store(TagOffset);
        m_body->localGet(m_c);
        loadPayload(value);
        m_body->i32Store(PayloadOffset);
        fastPathDone();
    };
    auto closureVariable = [&] {
        loadPayload(scope);
        m_body->i32Const(JSLexicalEnvironment::offsetOfVariables());
        m_body->op(Op::I32Add);
        operand();
        m_body->i32Const(3);
        m_body->op(Op::I32Shl);
        m_body->op(Op::I32Add);
        store();
        writeBarrierOnOperands(scope, value);
    };
    emitFastPathFunction(parameters, [&] {
        resolveType(ClosureVar);
        m_body->ifThen();
        closureVariable();
        m_body->end();

        resolveType(ResolvedClosureVar);
        m_body->ifThen();
        watchpointFree();
        m_body->ifThen();
        closureVariable();
        m_body->end();
        m_body->end();

        resolveType(GlobalProperty);
        m_body->ifThen();
        {
            loadPayload(scope);
            m_body->localTee(m_d);
            m_body->i32Load(JSCell::structureIDOffset());
            field(OBJECT_OFFSETOF(Metadata, m_structureID));
            m_body->op(Op::I32Eq);
            m_body->ifThen();
            operand();
            m_body->localSet(m_t2);
            propertyAddress(m_d, m_t2);
            store();
            writeBarrierOnOperands(scope, value);
            m_body->end();
        }
        m_body->end();

        // A global var while no var is read only
        resolveType(GlobalVar);
        m_body->ifThen();
        contextField(OBJECT_OFFSETOF(Context, varReadOnly));
        m_body->i32Load8U(WatchpointSet::offsetOfState());
        m_body->i32Const(IsInvalidated);
        m_body->op(Op::I32Ne);
        watchpointFree();
        m_body->op(Op::I32And);
        m_body->ifThen();
        operand();
        store();
        writeBarrierOnContextCell(OBJECT_OFFSETOF(Context, globalObject), value);
        m_body->end();
        m_body->end();

        // A global let or const: an assignment (not the initialization) only after the initialization
        resolveType(GlobalLexicalVar);
        m_body->ifThen();
        watchpointFree();
        m_body->ifThen();
        {
            field(OBJECT_OFFSETOF(Metadata, m_getPutInfo));
            m_body->i32Const(GetPutInfo::initializationBits);
            m_body->op(Op::I32And);
            m_body->i32Const(static_cast<int32_t>(InitializationMode::NotInitialization) << GetPutInfo::initializationShift);
            m_body->op(Op::I32LtU);
            operand();
            m_body->i32Load(TagOffset);
            m_body->i32Const(emptyTag);
            m_body->op(Op::I32Ne);
            m_body->op(Op::I32Or);
            m_body->ifThen();
            operand();
            store();
            writeBarrierOnContextCell(OBJECT_OFFSETOF(Context, globalLexicalEnvironment), value);
            m_body->end();
        }
        m_body->end();
        m_body->end();
    });
}

// `x == null` as a value: a cell only when it may masquerade as undefined (document.all), then C++
template<typename Bytecode>
void Compiler::emitEqualsNull(const JSInstructionStream::Ref& instruction)
{
    auto bytecode = instruction->as<Bytecode>();
    constexpr bool ifNull = std::is_same_v<Bytecode, OpEqNull>;
    ResultScope result(*this, bytecode.m_dst, booleanTag);
    load(bytecode.m_operand, m_t1, m_a);
    m_body->localGet(m_t1);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->ifThen(ValueType::I32);
    m_body->localGet(m_a);
    m_body->i32Load8U(JSCell::typeInfoFlagsOffset());
    m_body->i32Const(MasqueradesAsUndefined);
    m_body->op(Op::I32And);
    m_body->elseThen();
    m_body->i32Const(0);
    m_body->end();
    m_body->ifThen(Hint::Unlikely);
    callSlowPath(equalsNullFromCompiledCode<Bytecode>, instruction);
    resultFromMemory();
    m_body->elseThen();
    storeTagWithPayload(bytecode.m_dst, booleanTag, [&] {
        // Undefined and null differ only in the lowest bit of the tag
        m_body->localGet(m_t1);
        m_body->i32Const(1);
        m_body->op(Op::I32Or);
        m_body->i32Const(static_cast<int32_t>(JSValue::NullTag));
        m_body->op(ifNull ? Op::I32Eq : Op::I32Ne);
    });
    m_body->end();
}

// == null jumps: undefined and null inline, a cell that masquerades as undefined (document.all)
// in C++
template<typename Bytecode>
void Compiler::emitJumpIfNull(const JSInstructionStream::Ref& instruction, unsigned block)
{
    auto bytecode = instruction->as<Bytecode>();
    constexpr bool jumpIfNull = std::is_same_v<Bytecode, OpJeqNull>;
    unsigned target = targetOf(instruction, bytecode.m_targetLabel.target());
    load(bytecode.m_value, m_t1, m_a);
    m_body->localGet(m_t1);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    {
        m_body->localGet(m_a);
        m_body->i32Load8U(JSCell::typeInfoFlagsOffset());
        m_body->i32Const(MasqueradesAsUndefined);
        m_body->op(Op::I32And);
        m_body->ifThen();
        callSlowPath(jumpIfNullFromCompiledCode<Bytecode>, instruction);
        m_body->localGet(m_next);
        instructionAddress(target);
        m_body->op(Op::I32Eq);
        m_body->localSet(m_c);
        m_body->elseThen();
        m_body->i32Const(!jumpIfNull);
        m_body->localSet(m_c);
        m_body->end();
    }
    m_body->elseThen();
    {
        // Undefined and null differ only in the lowest bit of the tag
        m_body->localGet(m_t1);
        m_body->i32Const(1);
        m_body->op(Op::I32Or);
        m_body->i32Const(static_cast<int32_t>(JSValue::NullTag));
        m_body->op(jumpIfNull ? Op::I32Eq : Op::I32Ne);
        m_body->localSet(m_c);
    }
    m_body->end();
    m_body->localGet(m_c);
    m_body->ifThen();
    jumpTo(target, block);
    m_body->end();
}

Vector<unsigned> Compiler::switchTargets(const JSInstructionStream::Ref& instruction)
{
    Vector<unsigned> targets;
    auto simple = [&](const UnlinkedSimpleJumpTable& table) {
        targets.append(instruction.offset() + table.defaultOffset());
        for (unsigned i = table.isList() ? 1 : 0; i < table.m_branchOffsets.size(); i += table.isList() ? 2 : 1) {
            if (table.m_branchOffsets[i])
                targets.append(instruction.offset() + table.m_branchOffsets[i]);
        }
    };
    switch (instruction->opcodeID()) {
    case op_switch_imm:
        simple(codeBlock()->unlinkedSwitchJumpTable(instruction->as<OpSwitchImm>().m_tableIndex));
        break;
    case op_switch_char:
        simple(codeBlock()->unlinkedSwitchJumpTable(instruction->as<OpSwitchChar>().m_tableIndex));
        break;
    default: {
        auto& table = codeBlock()->unlinkedStringSwitchJumpTable(instruction->as<OpSwitchString>().m_tableIndex);
        targets.append(instruction.offset() + table.defaultOffset());
        for (auto& entry : table.m_offsetTable)
            targets.append(instruction.offset() + entry.value.m_branchOffset);
        break;
    }
    }
    return targets;
}

template<typename Bytecode>
void Compiler::emitSwitch(const JSInstructionStream::Ref& instruction, unsigned block)
{
    if constexpr (std::is_same_v<Bytecode, OpSwitchImm>)
        emitSwitchImm(instruction, block);
    else
        emitSwitchSlowPath<Bytecode>(instruction, block);
}

// Nested ifs over the values of `cases` (sorted by value): `jump` for the case whose value the
// local holds, `otherwise` when none has it. A compare chain up to 8 cases, a binary search above,
// so a sparse switch of an obfuscated VM's opcodes costs about log2(cases) compares.
template<typename Jump, typename Otherwise>
void Compiler::searchCases(uint32_t valueLocal, std::span<const std::pair<int32_t, unsigned>> cases, const Jump& jump, const Otherwise& otherwise)
{
    constexpr size_t maximumCompareChain = 8;
    if (cases.size() <= maximumCompareChain) {
        for (auto& [value, target] : cases) {
            m_body->localGet(valueLocal);
            m_body->i32Const(value);
            m_body->op(Op::I32Eq);
            m_body->ifThen();
            jump(target);
            m_body->end();
        }
        otherwise();
        return;
    }
    size_t middle = cases.size() / 2;
    m_body->localGet(valueLocal);
    m_body->i32Const(cases[middle].first);
    m_body->op(Op::I32LtS);
    m_body->ifThen();
    searchCases(valueLocal, cases.first(middle), jump, otherwise);
    m_body->elseThen();
    searchCases(valueLocal, cases.subspan(middle), jump, otherwise);
    m_body->end();
}

// op_switch_imm without C++: an int32, or a double of an int32's value (an obfuscated VM's
// opcodes after `>>> 0` or a division), goes to its case, -0 to case 0 like 0 === -0; every other
// value (NaN, other doubles, no number) to the default, like the interpreter. A dense table takes
// a br_table to one jump per target, a sparse one (a list of value and offset pairs, which the
// bytecode generator makes for a range above 1000 or a sparse range) searchCases. The values are
// constants of the UnlinkedCodeBlock, the same in every CodeBlock of the code.
void Compiler::emitSwitchImm(const JSInstructionStream::Ref& instruction, unsigned block)
{
    auto bytecode = instruction->as<OpSwitchImm>();
    auto& table = codeBlock()->unlinkedSwitchJumpTable(bytecode.m_tableIndex);
    Vector<unsigned> targets;
    HashMap<unsigned, uint32_t, WTF::IntHash<unsigned>, WTF::UnsignedWithZeroKeyHashTraits<unsigned>> caseOf;
    auto caseFor = [&](int32_t offset) {
        unsigned target = instruction.offset() + (offset ? offset : table.defaultOffset());
        auto result = caseOf.add(target, targets.size());
        if (result.isNewEntry)
            targets.append(target);
        return result.iterator->value;
    };
    caseFor(0);
    // Case k is the end of the k-th block from the innermost one, after which comes its jump
    Vector<uint32_t> denseCases;
    Vector<std::pair<int32_t, unsigned>> listCases;
    if (table.isList()) {
        for (unsigned i = 0; i + 1 < table.m_branchOffsets.size(); i += 2)
            listCases.append({ table.m_branchOffsets[i], caseFor(table.m_branchOffsets[i + 1]) });
        std::ranges::sort(listCases, { }, &std::pair<int32_t, unsigned>::first);
    } else {
        for (auto offset : table.m_branchOffsets)
            denseCases.append(caseFor(offset));
    }
    for (unsigned i = 0; i < targets.size(); ++i)
        m_body->block();
    uint32_t innermost = m_body->depth();
    auto caseDepth = [&](uint32_t index) {
        return m_body->depth() - innermost + index;
    };
    loadTag(bytecode.m_scrutinee);
    m_body->localTee(m_t1);
    m_body->i32Const(int32Tag);
    m_body->op(Op::I32Eq);
    m_body->ifThen(ValueType::I32);
    loadPayload(bytecode.m_scrutinee);
    m_body->elseThen();
    m_body->localGet(m_t1);
    m_body->i32Const(lowestTag);
    m_body->op(Op::I32GeU);
    m_body->brIf(caseDepth(0));
    loadNumber(bytecode.m_scrutinee, m_t1);
    m_body->localTee(m_x);
    m_body->prefixedOp(Op::I32TruncSatF64S);
    m_body->localTee(m_c);
    m_body->op(Op::F64ConvertI32S);
    m_body->localGet(m_x);
    m_body->op(Op::F64Ne);
    m_body->brIf(caseDepth(0));
    m_body->localGet(m_c);
    m_body->end();
    if (table.isList()) {
        m_body->localSet(m_c);
        searchCases(m_c, listCases.span(), [&](unsigned index) {
            m_body->br(caseDepth(index));
        }, [&] {
            m_body->br(caseDepth(0));
        });
    } else {
        for (auto& index : denseCases)
            index = caseDepth(index);
        m_body->i32Const(table.m_min);
        m_body->op(Op::I32Sub);
        m_body->brTable(denseCases.span(), caseDepth(0));
    }
    for (unsigned i = 0; i < targets.size(); ++i) {
        m_body->end();
        jumpTo(targets[i], block);
    }
}

// op_switch_string without C++ for what identity decides: a value that is no string goes to the
// default like the interpreter's slow path; an atom to the case of the same atom, else the default,
// since the table's keys are atoms (identifiers of the bytecode generator, which its
// UnlinkedCodeBlock keeps alive) and two atoms never hold the same text: a compare chain or a
// binary search on the pointers (searchCases). A rope or a string that is no atom falls through to
// the slow path, which resolves or hashes it; so do all strings of a table with a key that is no atom.
void Compiler::emitSwitchStringAtoms(const JSInstructionStream::Ref& instruction, unsigned block)
{
    auto bytecode = instruction->as<OpSwitchString>();
    auto& table = codeBlock()->unlinkedStringSwitchJumpTable(bytecode.m_tableIndex);
    unsigned defaultTarget = instruction.offset() + table.defaultOffset();
    Vector<std::pair<int32_t, unsigned>> cases;
    bool atoms = true;
    for (auto& entry : table.m_offsetTable) {
        atoms &= entry.key->isAtom();
        cases.append({ static_cast<int32_t>(reinterpret_cast<uintptr_t>(entry.key.get())), instruction.offset() + entry.value.m_branchOffset });
    }
    std::ranges::sort(cases, { }, &std::pair<int32_t, unsigned>::first);
    m_body->block();
    loadTag(bytecode.m_scrutinee);
    m_body->i32Const(cellTag);
    m_body->op(Op::I32Ne);
    m_body->ifThen();
    jumpTo(defaultTarget, block);
    m_body->end();
    loadPayload(bytecode.m_scrutinee);
    m_body->localSet(m_a);
    cellType(m_a);
    m_body->i32Const(StringType);
    m_body->op(Op::I32Ne);
    m_body->ifThen();
    jumpTo(defaultTarget, block);
    m_body->end();
    if (atoms) {
        m_body->localGet(m_a);
        m_body->i32Load(JSString::offsetOfValue());
        m_body->localTee(m_b);
        m_body->i32Const(JSString::isRopeInPointer);
        m_body->op(Op::I32And);
        m_body->brIf(0);
        m_body->localGet(m_b);
        m_body->i32Load(StringImpl::flagsOffset());
        m_body->i32Const(StringImpl::flagIsAtom());
        m_body->op(Op::I32And);
        m_body->op(Op::I32Eqz);
        m_body->brIf(0);
        searchCases(m_b, cases.span(), [&](unsigned target) {
            jumpTo(target, block);
        }, [&] {
            jumpTo(defaultTarget, block);
        });
    }
    m_body->end();
}

// op_switch_char and op_switch_string: the target from C++, then to its block, through
// searchCases on the target's bytecode offset with more than a few targets
template<typename Bytecode>
void Compiler::emitSwitchSlowPath(const JSInstructionStream::Ref& instruction, unsigned block)
{
    auto targets = switchTargets(instruction);
    if constexpr (std::is_same_v<Bytecode, OpSwitchString>)
        emitSwitchStringAtoms(instruction, block);
    callSlowPath(switchFromCompiledCode<Bytecode>, instruction);
    HashSet<unsigned, WTF::IntHash<unsigned>, WTF::UnsignedWithZeroKeyHashTraits<unsigned>> seen;
    seen.add(targets[0]);
    Vector<std::pair<int32_t, unsigned>> cases;
    for (unsigned i = 1; i < targets.size(); ++i) {
        if (seen.add(targets[i]).isNewEntry)
            cases.append({ static_cast<int32_t>(targets[i]), targets[i] });
    }
    std::ranges::sort(cases, { }, &std::pair<int32_t, unsigned>::first);
    m_body->localGet(m_next);
    instructionAddress(0);
    m_body->op(Op::I32Sub);
    m_body->localSet(m_c);
    searchCases(m_c, cases.span(), [&](unsigned target) {
        jumpTo(target, block);
    }, [&] {
        jumpTo(targets[0], block);
    });
}

// Conditional jumps without a fast path: the slow path returns the target or the next instruction
template<typename Bytecode>
void Compiler::emitGenericJump(const JSInstructionStream::Ref& instruction, unsigned block, SlowPath slowPath)
{
    auto bytecode = instruction->as<Bytecode>();
    callSlowPath(slowPath, instruction);
    jumpIfSlowPathReturned(targetOf(instruction, bytecode.m_targetLabel.target()), block);
}

// Which instructions this compiler takes, and where its basic blocks start
bool Compiler::scan()
{
    auto& instructions = codeBlock()->instructions();
    auto it = instructions.begin();
    if (it == instructions.end() || (*it)->opcodeID() != op_enter)
        return false;
    HashSet<unsigned, WTF::IntHash<unsigned>, WTF::UnsignedWithZeroKeyHashTraits<unsigned>> starts;
    unsigned first = (*it).offset() + (*it)->size();
    starts.add(first);
    Vector<unsigned> loopStarts;
    HashMap<int, unsigned, WTF::IntHash<int>, WTF::UnsignedWithZeroKeyHashTraits<int>> lastFunctionExpression;
    for (++it; it != instructions.end(); ++it) {
        auto& instruction = *it;
        unsigned next = instruction.offset() + instruction->size();
        auto jump = [&](int label) {
            starts.add(targetOf(instruction, label));
            starts.add(next);
        };
        auto opcode = instruction->opcodeID();
        if (opcode == op_call || opcode == op_call_ignore_result || opcode == op_construct || opcode == op_super_construct || opcode == op_call_varargs)
            ++m_callSiteCount;
        if (opcode == op_call || opcode == op_call_ignore_result) {
            if (auto inlined = inlineCandidate(instruction)) {
                m_inlineSites.add(instruction.offset(), m_inlinedCallees.size());
                m_inlinedCallees.append(*inlined);
            }
        }
        if (opcode == op_get_by_id || opcode == op_get_length || opcode == op_put_by_id)
            ++m_getByIdSiteCount;
        if (opcode == op_new_func || opcode == op_new_func_exp)
            ++m_functionSiteCount;
        if (opcode == op_get_by_val || opcode == op_put_by_val)
            ++m_keyedSiteCount;
        if (opcode == op_new_func_exp)
            lastFunctionExpression.set(instruction->as<OpNewFuncExp>().m_dst.offset(), instruction.offset());
        if (opcode == op_set_function_name) {
            auto function = lastFunctionExpression.find(instruction->as<OpSetFunctionName>().m_function.offset());
            if (function != lastFunctionExpression.end())
                m_namedFunctions.add(instruction.offset(), function->value);
        }
        switch (opcode) {
        case op_mov: case op_add: case op_sub: case op_mul: case op_div: case op_mod: case op_inc: case op_dec:
        case op_negate: case op_less: case op_lesseq: case op_greater: case op_greatereq: case op_eq: case op_neq:
        case op_stricteq: case op_nstricteq: case op_bitand: case op_bitor: case op_bitxor: case op_lshift:
        case op_rshift: case op_urshift: case op_not: case op_to_number: case op_to_numeric: case op_get_by_id: case op_create_direct_arguments:
        case op_put_by_id: case op_get_by_id_direct: case op_get_length: case op_get_by_val: case op_put_by_val:
        case op_get_from_scope: case op_put_to_scope: case op_resolve_scope: case op_typeof: case op_new_object: case op_create_this: case op_create_lexical_environment:
        case op_new_array: case op_new_array_buffer: case op_new_array_with_species: case op_get_property_enumerator: case op_to_primitive: case op_to_string: case op_to_object: case op_to_this:
        case op_to_property_key: case op_to_property_key_or_number: case op_check_traps: case op_call:
        case op_call_ignore_result: case op_tail_call: case op_construct: case op_call_varargs:
        case op_tail_call_varargs: case op_construct_varargs: case op_super_construct:
        case op_super_construct_varargs: case op_argument_count: case op_get_argument:
        case op_eq_null: case op_neq_null: case op_nop: case op_check_tdz: case op_get_scope: case op_is_empty:
        case op_is_undefined_or_null: case op_is_boolean: case op_is_number: case op_is_cell_with_type:
        case op_is_object: case op_typeof_is_undefined: case op_catch: case op_bitnot: case op_get_parent_scope:
        case op_get_internal_field: case op_put_internal_field: case op_iterator_open: case op_iterator_next:
        case op_get_from_arguments: case op_put_to_arguments: case op_unsigned: case op_below: case op_beloweq: case op_instanceof:
        case op_new_func: case op_new_func_exp: case op_strcat: case op_in_by_val: case op_in_by_id: case op_put_by_val_direct:
        case op_enumerator_next: case op_enumerator_get_by_val: case op_is_callable: case op_typeof_is_object:
        case op_typeof_is_function: case op_set_function_name: case op_create_cloned_arguments:
#define BL_JIT_CASE(name) case op_##name:
        BL_JIT_COMMON_SLOW_PATH_OPS(BL_JIT_CASE)
        BL_JIT_LLINT_SLOW_PATH_OPS(BL_JIT_CASE)
#undef BL_JIT_CASE
            break;
        case op_loop_hint:
            // A running loop enters there
            starts.add(next);
            loopStarts.append(next);
            break;
        case op_switch_imm: case op_switch_char: case op_switch_string:
            for (auto target : switchTargets(instruction))
                starts.add(target);
            starts.add(next);
            break;
        case op_ret:
            starts.add(next);
            break;
        default:
            if (auto label = jumpLabel(instruction)) {
                jump(*label);
                break;
            }
            m_unsupported = instruction->opcodeID();
            return false;
        }
    }
    // Handlers start at their op_catch
    for (size_t i = 0; i < codeBlock()->numberOfExceptionHandlers(); ++i)
        starts.add(codeBlock()->exceptionHandler(i).target);
    unsigned end = instructions.size();
    for (auto start : starts) {
        if (start < end)
            m_frame->starts.append(start);
    }
    std::sort(m_frame->starts.begin(), m_frame->starts.end());
    for (unsigned i = 0; i < m_frame->starts.size(); ++i)
        m_frame->blockAt.add(m_frame->starts[i], i);
    m_frame->blockCount = m_frame->starts.size();
    m_context = Context::create(codeBlock(), m_callSiteCount, m_getByIdSiteCount, m_functionSiteCount, m_keyedSiteCount, m_inlinedCallees.size());
    m_outermostFrame.context = m_context.get();
    for (size_t i = 0; i < m_inlinedCallees.size(); ++i)
        m_context->inlined()[i] = m_inlinedCallees[i];
    for (auto start : loopStarts) {
        if (start < end)
            m_loops.add(start, m_frame->blockAt.get(start));
    }
    return true;
}

// Like the interpreter: the trap bits, and with any set the bytecode offset in the frame and the
// trap handler (a GC at this safepoint, a watchdog's exception, the embedder's work, patch 0149)
void Compiler::emitTrapCheck(const JSInstructionStream::Ref& instruction)
{
    m_body->i32Const(reinterpret_cast<uintptr_t>(m_vm.traps().trapBitsAddress()));
    m_body->i32Load(0);
    m_body->i32Const(VMTraps::AsyncEvents);
    m_body->op(Op::I32And);
    m_body->ifThen(Hint::Unlikely);
    pushFrame();
    m_body->i32Const(instruction.offset());
    m_body->i32Store(CallFrameSlot::argumentCountIncludingThis * sizeof(Register) + TagOffset);
    pushFrame();
    instructionAddress(instruction.offset());
    m_body->i32Const(reinterpret_cast<uintptr_t>(static_cast<SlowPath>(llint_slow_path_handle_traps)));
    m_body->callIndirect(slowPathType());
    m_body->op(Op::I32WrapI64);
    m_body->ifThen(Hint::Unlikely);
    exceptionOut();
    m_body->end();
    m_body->end();
}

// What op_enter and slow_path_enter do for this CodeBlock, with its constants (the C loop's
// op_enter reads them from the CodeBlock at every call): the frame's CodeBlock and the barrier on
// it, the variables undefined (unrolled up to 16, a loop beyond), the scope register from the
// callee. No safepoint: the trap check of the function's entry follows, with the frame complete.
void Compiler::emitCallEntry()
{
    contextField(OBJECT_OFFSETOF(Context, codeBlock));
    m_body->localSet(m_e);
    pushFrame();
    m_body->localGet(m_e);
    m_body->i32Store(static_cast<uint32_t>(static_cast<int>(CallFrameSlot::codeBlock) * sizeof(Register)));
    writeBarrier(m_e);

    int first = static_cast<int>(CodeBlock::llintBaselineCalleeSaveSpaceAsVirtualRegisters());
    int last = static_cast<int>(codeBlock()->numVars()) - 1;
    if (last >= first) {
        constexpr unsigned unrolled = 16;
        if (m_undefinedLocal == noLocal)
            m_undefinedLocal = m_body->addLocal(ValueType::I64);
        uint32_t undefined = m_undefinedLocal;
        m_body->i64Const(static_cast<int64_t>(static_cast<uint64_t>(static_cast<uint32_t>(JSValue::UndefinedTag)) << 32));
        m_body->localSet(undefined);
        static_assert(PayloadOffset == 0 && TagOffset == 4);
        if (static_cast<unsigned>(last - first + 1) <= unrolled) {
            for (int local = first; local <= last; ++local) {
                m_body->localGet(m_frame->base);
                m_body->localGet(undefined);
                m_body->i64Store(slot(virtualRegisterForLocal(local)));
            }
        } else {
            // From the last variable (the lowest address) up to the first
            m_body->localGet(m_frame->base);
            m_body->i32Const(slot(virtualRegisterForLocal(last)));
            m_body->op(Op::I32Add);
            m_body->localSet(m_a);
            m_body->localGet(m_frame->base);
            m_body->i32Const(slot(virtualRegisterForLocal(first)) + sizeof(Register));
            m_body->op(Op::I32Add);
            m_body->localSet(m_b);
            m_body->loop();
            m_body->localGet(m_a);
            m_body->localGet(undefined);
            m_body->i64Store(0);
            m_body->localGet(m_a);
            m_body->i32Const(sizeof(Register));
            m_body->op(Op::I32Add);
            m_body->localTee(m_a);
            m_body->localGet(m_b);
            m_body->op(Op::I32Ne);
            m_body->brIf(0);
            m_body->end();
        }
    }

    VirtualRegister scope = codeBlock()->scopeRegister();
    RELEASE_ASSERT(scope.isValid());
    m_body->localGet(m_frame->base);
    m_body->i32Const(cellTag);
    m_body->i32Store(slot(scope) + TagOffset);
    m_body->localGet(m_frame->base);
    pushFrame();
    m_body->i32Load(static_cast<uint32_t>(static_cast<int>(CallFrameSlot::callee) * sizeof(Register) + PayloadOffset));
    m_body->i32Load(JSCallee::offsetOfScopeChain());
    m_body->i32Store(slot(scope) + PayloadOffset);
}

#pragma clang attribute pop

void Compiler::emitInstruction(const JSInstructionStream::Ref& instruction, unsigned block)
{
    auto isObject = [&] {
        cellType(m_a);
        m_body->i32Const(ObjectType);
        m_body->op(Op::I32GeU);
    };
    auto isString = [&] {
        cellType(m_a);
        m_body->i32Const(StringType);
        m_body->op(Op::I32Eq);
    };
    auto isPropertyKey = [&] {
        isString();
        cellType(m_a);
        m_body->i32Const(SymbolType);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32Or);
    };
    auto no = [&] { m_body->i32Const(0); };
    auto tagIs = [&](int32_t tag) {
        m_body->localGet(m_t1);
        m_body->i32Const(tag);
        m_body->op(Op::I32Eq);
    };
    // A cell condition of emitIs: for cells only
    auto cellAnd = [&](const auto& condition) {
        return [&, condition] {
            m_body->i32Const(0);
            m_body->localSet(m_c);
            tagIs(cellTag);
            m_body->ifThen();
            condition();
            m_body->localSet(m_c);
            m_body->end();
            m_body->localGet(m_c);
        };
    };

    switch (instruction->opcodeID()) {
    case op_mov: {
        auto bytecode = instruction->as<OpMov>();
        if (auto tag = knownTag(bytecode.m_src)) {
            loadPayload(bytecode.m_src);
            m_body->localSet(m_b);
            storeTag(bytecode.m_dst, *tag, m_b);
            return;
        }
        load(bytecode.m_src, m_a, m_b);
        storeTagAndPayload(bytecode.m_dst, m_a, m_b);
        return;
    }
    case op_nop:
        return;
    case op_loop_hint: {
        // Every loopIterationsPerCall iterations out to runCompiled, which calls the function again
        // from the block after this (where a loop entered from the interpreter starts too)
        RELEASE_ASSERT(m_frame == &m_outermostFrame);
        m_body->localGet(m_iterations);
        m_body->i32Const(1);
        m_body->op(Op::I32Sub);
        m_body->localTee(m_iterations);
        m_body->op(Op::I32Eqz);
        m_body->ifThen();
        m_body->i32Const(reenterStatus + static_cast<int32_t>(m_frame->blockAt.get(instruction.offset() + instruction->size())));
        m_body->returnValue();
        m_body->end();
        return;
    }
    case op_add: emitArithmetic<OpAdd>(instruction, Op::I64Add); return;
    case op_sub: emitArithmetic<OpSub>(instruction, Op::I64Sub); return;
    case op_mul: emitArithmetic<OpMul>(instruction, Op::I64Mul); return;
    case op_div: emitDivide(instruction); return;
    case op_mod: emitMod(instruction); return;
    case op_inc: emitIncrement<OpInc>(instruction, 1, slow_path_inc); return;
    case op_dec: emitIncrement<OpDec>(instruction, -1, slow_path_dec); return;
    case op_negate: emitNegate(instruction); return;
    case op_less: emitCompare<OpLess>(instruction, block, Op::I32LtS); return;
    case op_lesseq: emitCompare<OpLesseq>(instruction, block, Op::I32LeS); return;
    case op_greater: emitCompare<OpGreater>(instruction, block, Op::I32GtS); return;
    case op_greatereq: emitCompare<OpGreatereq>(instruction, block, Op::I32GeS); return;
    case op_eq: emitEquality<OpEq>(instruction, block, false); return;
    case op_neq: emitEquality<OpNeq>(instruction, block, true); return;
    case op_stricteq: emitEquality<OpStricteq>(instruction, block, false); return;
    case op_nstricteq: emitEquality<OpNstricteq>(instruction, block, true); return;
    case op_bitand: emitBitOp<OpBitand>(instruction, Op::I32And); return;
    case op_bitor: emitBitOp<OpBitor>(instruction, Op::I32Or); return;
    case op_bitxor: emitBitOp<OpBitxor>(instruction, Op::I32Xor); return;
    case op_lshift: emitBitOp<OpLshift>(instruction, Op::I32Shl); return;
    case op_rshift: emitBitOp<OpRshift>(instruction, Op::I32ShrS); return;
    case op_urshift: emitBitOp<OpUrshift>(instruction, Op::I32ShrU); return;
    case op_not: emitNot(instruction); return;
    case op_to_number: {
        auto bytecode = instruction->as<OpToNumber>();
        emitCopyIf(instruction, bytecode.m_dst, bytecode.m_operand, true, false, no, slow_path_to_number);
        return;
    }
    case op_to_numeric: {
        auto bytecode = instruction->as<OpToNumeric>();
        emitCopyIf(instruction, bytecode.m_dst, bytecode.m_operand, true, false, no, slow_path_to_numeric);
        return;
    }
    case op_to_primitive: {
        auto bytecode = instruction->as<OpToPrimitive>();
        emitCopyIf(instruction, bytecode.m_dst, bytecode.m_src, true, true, [&] {
            cellType(m_a);
            m_body->i32Const(ObjectType);
            m_body->op(Op::I32LtU);
        }, slow_path_to_primitive);
        return;
    }
    case op_to_string: {
        auto bytecode = instruction->as<OpToString>();
        emitCopyIf(instruction, bytecode.m_dst, bytecode.m_operand, false, false, isString, slow_path_to_string);
        return;
    }
    case op_to_object: {
        auto bytecode = instruction->as<OpToObject>();
        emitCopyIf(instruction, bytecode.m_dst, bytecode.m_operand, false, false, isObject, slow_path_to_object);
        return;
    }
    case op_to_property_key: {
        auto bytecode = instruction->as<OpToPropertyKey>();
        emitCopyIf(instruction, bytecode.m_dst, bytecode.m_src, false, false, isPropertyKey, slow_path_to_property_key);
        return;
    }
    case op_to_property_key_or_number: {
        auto bytecode = instruction->as<OpToPropertyKeyOrNumber>();
        emitCopyIf(instruction, bytecode.m_dst, bytecode.m_src, true, false, isPropertyKey, slow_path_to_property_key_or_number);
        return;
    }
    case op_to_this: emitToThis(instruction); return;
    case op_check_tdz: {
        // Throws (in the slow path) when the variable is not initialized yet
        loadTag(instruction->as<OpCheckTdz>().m_targetVirtualRegister);
        m_body->i32Const(emptyTag);
        m_body->op(Op::I32Eq);
        m_body->ifThen();
        callSlowPath(slow_path_check_tdz, instruction);
        m_body->end();
        return;
    }
    case op_bitnot: {
        auto bytecode = instruction->as<OpBitnot>();
        loadTag(bytecode.m_operand);
        m_body->localSet(m_t1);
        toInt32(bytecode.m_operand, m_t1, m_a, m_x);
        m_body->ifThen();
        m_body->localGet(m_a);
        m_body->i32Const(-1);
        m_body->op(Op::I32Xor);
        m_body->localSet(m_c);
        storeInt32(bytecode.m_dst, m_c);
        m_body->elseThen();
        callSlowPath(slow_path_bitnot, instruction);
        m_body->end();
        return;
    }
    // The uint32 of urshift's int32: as it is when it fits, else as a double
    case op_unsigned: {
        auto bytecode = instruction->as<OpUnsigned>();
        load(bytecode.m_operand, m_t1, m_a);
        tagIs(int32Tag);
        m_body->ifThen();
        m_body->localGet(m_a);
        m_body->i32Const(0);
        m_body->op(Op::I32GeS);
        m_body->ifThen();
        storeInt32(bytecode.m_dst, m_a);
        m_body->elseThen();
        m_body->localGet(m_a);
        m_body->op(Op::F64ConvertI32U);
        m_body->localSet(m_x);
        storeDouble(bytecode.m_dst, m_x);
        m_body->end();
        m_body->elseThen();
        callSlowPath(slow_path_unsigned, instruction);
        m_body->end();
        return;
    }
    case op_get_parent_scope: {
        auto bytecode = instruction->as<OpGetParentScope>();
        loadPayload(bytecode.m_scope);
        m_body->i32Load(JSScope::offsetOfNext());
        m_body->localSet(m_a);
        storeCell(bytecode.m_dst, m_a);
        return;
    }
    case op_get_internal_field: {
        // Promises, iterators, generators: a field at a fixed index
        auto bytecode = instruction->as<OpGetInternalField>();
        loadPayload(bytecode.m_base);
        m_body->i32Const(JSInternalFieldObjectImpl<>::offsetOfInternalField(bytecode.m_index));
        m_body->op(Op::I32Add);
        m_body->localTee(m_c);
        m_body->i32Load(TagOffset);
        m_body->localSet(m_a);
        m_body->localGet(m_c);
        m_body->i32Load(PayloadOffset);
        m_body->localSet(m_b);
        storeTagAndPayload(bytecode.m_dst, m_a, m_b);
        return;
    }
    case op_put_internal_field: {
        auto bytecode = instruction->as<OpPutInternalField>();
        loadPayload(bytecode.m_base);
        m_body->localTee(m_d);
        m_body->i32Const(JSInternalFieldObjectImpl<>::offsetOfInternalField(bytecode.m_index));
        m_body->op(Op::I32Add);
        m_body->localTee(m_c);
        loadTag(bytecode.m_value);
        m_body->i32Store(TagOffset);
        m_body->localGet(m_c);
        loadPayload(bytecode.m_value);
        m_body->i32Store(PayloadOffset);
        writeBarrier(m_d);
        return;
    }
    case op_get_from_arguments: {
        // A slot of the function's own arguments object
        auto bytecode = instruction->as<OpGetFromArguments>();
        loadPayload(bytecode.m_arguments);
        m_body->i32Const(DirectArguments::offsetOfSlot(bytecode.m_index));
        m_body->op(Op::I32Add);
        m_body->localTee(m_c);
        m_body->i32Load(TagOffset);
        m_body->localSet(m_a);
        m_body->localGet(m_c);
        m_body->i32Load(PayloadOffset);
        m_body->localSet(m_b);
        storeTagAndPayload(bytecode.m_dst, m_a, m_b);
        return;
    }
    case op_put_to_arguments: {
        auto bytecode = instruction->as<OpPutToArguments>();
        writeBarrierOnOperands(bytecode.m_arguments, bytecode.m_value);
        loadPayload(bytecode.m_arguments);
        m_body->i32Const(DirectArguments::offsetOfSlot(bytecode.m_index));
        m_body->op(Op::I32Add);
        m_body->localTee(m_c);
        loadTag(bytecode.m_value);
        m_body->i32Store(TagOffset);
        m_body->localGet(m_c);
        loadPayload(bytecode.m_value);
        m_body->i32Store(PayloadOffset);
        return;
    }
    case op_get_scope: {
        pushFrame();
        m_body->i32Load(CallFrameSlot::callee * sizeof(Register) + PayloadOffset);
        m_body->i32Load(JSCallee::offsetOfScopeChain());
        m_body->localSet(m_a);
        storeCell(instruction->as<OpGetScope>().m_dst, m_a);
        return;
    }
    case op_is_empty: {
        auto bytecode = instruction->as<OpIsEmpty>();
        emitIs(bytecode.m_dst, bytecode.m_operand, [&] { tagIs(emptyTag); });
        return;
    }
    case op_is_undefined_or_null: {
        auto bytecode = instruction->as<OpIsUndefinedOrNull>();
        emitIs(bytecode.m_dst, bytecode.m_operand, [&] {
            m_body->localGet(m_t1);
            m_body->i32Const(1);
            m_body->op(Op::I32Or);
            m_body->i32Const(static_cast<int32_t>(JSValue::NullTag));
            m_body->op(Op::I32Eq);
        });
        return;
    }
    case op_is_boolean: {
        auto bytecode = instruction->as<OpIsBoolean>();
        emitIs(bytecode.m_dst, bytecode.m_operand, [&] { tagIs(booleanTag); });
        return;
    }
    case op_is_number: {
        auto bytecode = instruction->as<OpIsNumber>();
        emitIs(bytecode.m_dst, bytecode.m_operand, [&] { isNumberTag(m_t1); });
        return;
    }
    case op_is_cell_with_type: {
        auto bytecode = instruction->as<OpIsCellWithType>();
        JSType type = bytecode.m_type;
        emitIs(bytecode.m_dst, bytecode.m_operand, cellAnd([&, type] {
            cellType(m_a);
            m_body->i32Const(type);
            m_body->op(Op::I32Eq);
        }));
        return;
    }
    case op_is_object: {
        auto bytecode = instruction->as<OpIsObject>();
        emitIs(bytecode.m_dst, bytecode.m_operand, cellAnd(isObject));
        return;
    }
    case op_typeof_is_undefined: {
        // A cell that masquerades as undefined in C++
        auto bytecode = instruction->as<OpTypeofIsUndefined>();
        load(bytecode.m_operand, m_t1, m_a);
        tagIs(cellTag);
        m_body->ifThen();
        {
            m_body->localGet(m_a);
            m_body->i32Load8U(JSCell::typeInfoFlagsOffset());
            m_body->i32Const(MasqueradesAsUndefined);
            m_body->op(Op::I32And);
            m_body->ifThen();
            callSlowPath(typeofIsUndefinedFromCompiledCode, instruction);
            m_body->elseThen();
            m_body->i32Const(0);
            m_body->localSet(m_c);
            storeBoolean(bytecode.m_dst, m_c);
            m_body->end();
        }
        m_body->elseThen();
        tagIs(static_cast<int32_t>(JSValue::UndefinedTag));
        m_body->localSet(m_c);
        storeBoolean(bytecode.m_dst, m_c);
        m_body->end();
        return;
    }
    case op_get_by_id: {
        auto bytecode = instruction->as<OpGetById>();
        m_frame->calleeNames.removeFirstMatching([&](auto& entry) { return entry.first == bytecode.m_dst.offset(); });
        m_frame->calleeNames.append({ bytecode.m_dst.offset(), codeBlock()->identifier(bytecode.m_property) });
        emitGetById<OpGetById>(instruction);
        return;
    }
    case op_get_length: emitGetById<OpGetLength>(instruction); return;
    case op_get_by_id_direct: emitGetByIdDirect(instruction); return;
    case op_put_by_id: emitPutById(instruction); return;
    case op_get_by_val: emitGetByVal(instruction); return;
    case op_put_by_val: emitPutByVal(instruction); return;
    case op_get_from_scope: emitGetFromScope(instruction); return;
    case op_put_to_scope: emitPutToScope(instruction); return;
    case op_resolve_scope: emitResolveScope(instruction); return;
    case op_typeof: emitTypeOf(instruction); return;
    case op_is_callable: {
        auto bytecode = instruction->as<OpIsCallable>();
        emitTypeClassTest(instruction, bytecode.m_dst, bytecode.m_operand, slow_path_is_callable);
        return;
    }
    case op_typeof_is_object: {
        auto bytecode = instruction->as<OpTypeofIsObject>();
        emitTypeClassTest(instruction, bytecode.m_dst, bytecode.m_operand, slow_path_typeof_is_object);
        return;
    }
    case op_typeof_is_function: {
        auto bytecode = instruction->as<OpTypeofIsFunction>();
        emitTypeClassTest(instruction, bytecode.m_dst, bytecode.m_operand, slow_path_typeof_is_function);
        return;
    }
    case op_in_by_val: emitInByVal(instruction); return;
    case op_in_by_id: emitInById(instruction); return;
    case op_enumerator_next: emitEnumeratorNext(instruction); return;
    case op_enumerator_get_by_val: emitEnumeratorGetByVal(instruction); return;
    case op_put_by_val_direct: emitPutByValDirect(instruction); return;
    case op_instanceof: emitInstanceOf(instruction); return;
    case op_below: emitUnsignedCompare<OpBelow>(instruction, block, Op::I32LtU); return;
    case op_beloweq: emitUnsignedCompare<OpBeloweq>(instruction, block, Op::I32LeU); return;
    case op_jbelow: emitUnsignedCompare<OpJbelow>(instruction, block, Op::I32LtU); return;
    case op_jbeloweq: emitUnsignedCompare<OpJbeloweq>(instruction, block, Op::I32LeU); return;
    case op_new_object: emitNewObject(instruction); return;
    case op_create_direct_arguments: emitCreateDirectArguments(instruction); return;
    case op_create_this: emitCreateThis(instruction); return;
    case op_create_lexical_environment: emitCreateLexicalEnvironment(instruction); return;
    case op_new_array: emitNewArray(instruction); return;
    case op_new_array_buffer: emitNewArrayBuffer(instruction); return;
    case op_new_array_with_species: emitNewArrayWithSpecies(instruction); return;
    case op_get_property_enumerator: emitGetPropertyEnumerator(instruction); return;
    case op_new_func: emitNewFunction<OpNewFunc>(instruction); return;
    case op_new_func_exp: emitNewFunction<OpNewFuncExp>(instruction); return;
    case op_strcat: emitStrcat(instruction); return;
    case op_set_function_name: emitSetFunctionName(instruction); return;
    case op_create_cloned_arguments: emitCreateClonedArguments(instruction); return;
#define BL_JIT_COMMON(name) case op_##name: callSlowPath(slow_path_##name, instruction); return;
#define BL_JIT_LLINT(name) case op_##name: callSlowPath(llint_slow_path_##name, instruction); return;
    BL_JIT_COMMON_SLOW_PATH_OPS(BL_JIT_COMMON)
    BL_JIT_LLINT_SLOW_PATH_OPS(BL_JIT_LLINT)
#undef BL_JIT_COMMON
#undef BL_JIT_LLINT
    case op_call: emitCall<OpCall>(instruction); return;
    case op_call_ignore_result: emitCall<OpCallIgnoreResult>(instruction); return;
    case op_tail_call: emitCall<OpTailCall>(instruction); return;
    case op_construct: emitCall<OpConstruct>(instruction); return;
    case op_super_construct: emitCall<OpSuperConstruct>(instruction); return;
    case op_call_varargs: emitVarargsCall<OpCallVarargs>(instruction); return;
    case op_tail_call_varargs: emitVarargsCall<OpTailCallVarargs>(instruction); return;
    case op_construct_varargs: emitCall<OpConstructVarargs>(instruction); return;
    case op_super_construct_varargs: emitCall<OpSuperConstructVarargs>(instruction); return;
    case op_catch: callSlowPath(catchFromCompiledCode, instruction); return;
    case op_iterator_open: callSlowPath(iteratorOpenFromCompiledCode, instruction); return;
    case op_iterator_next: callSlowPath(iteratorNextFromCompiledCode, instruction); return;
    case op_eq_null: emitEqualsNull<OpEqNull>(instruction); return;
    case op_neq_null: emitEqualsNull<OpNeqNull>(instruction); return;
    case op_jeq_null: emitJumpIfNull<OpJeqNull>(instruction, block); return;
    case op_jneq_null: emitJumpIfNull<OpJneqNull>(instruction, block); return;
    case op_switch_imm: emitSwitch<OpSwitchImm>(instruction, block); return;
    case op_switch_char: emitSwitch<OpSwitchChar>(instruction, block); return;
    case op_switch_string: emitSwitch<OpSwitchString>(instruction, block); return;
    case op_jeq_ptr: {
        // Jump if the value is that cell (an intrinsic like Array)
        auto bytecode = instruction->as<OpJeqPtr>();
        loadTag(bytecode.m_value);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Eq);
        loadPayload(bytecode.m_value);
        loadPayload(bytecode.m_specialPointer);
        m_body->op(Op::I32Eq);
        m_body->op(Op::I32And);
        m_body->ifThen();
        jumpTo(targetOf(instruction, bytecode.m_targetLabel.target()), block);
        m_body->end();
        return;
    }
    case op_jneq_ptr: {
        // Jump unless the value is that cell, noted in the cache
        auto bytecode = instruction->as<OpJneqPtr>();
        loadTag(bytecode.m_value);
        m_body->i32Const(cellTag);
        m_body->op(Op::I32Ne);
        loadPayload(bytecode.m_value);
        loadPayload(bytecode.m_specialPointer);
        m_body->op(Op::I32Ne);
        m_body->op(Op::I32Or);
        m_body->ifThen();
        uint32_t offset = metadataBase(&bytecode.metadata(codeBlock()).m_hasJumped);
        m_body->i32Const(1);
        m_body->i32Store8(offset);
        jumpTo(targetOf(instruction, bytecode.m_targetLabel.target()), block);
        m_body->end();
        return;
    }
    case op_argument_count: {
        // argc including this, minus this
        pushFrame();
        m_body->i32Load(CallFrameSlot::argumentCountIncludingThis * sizeof(Register) + PayloadOffset);
        m_body->i32Const(1);
        m_body->op(Op::I32Sub);
        m_body->localSet(m_c);
        storeInt32(instruction->as<OpArgumentCount>().m_dst, m_c);
        return;
    }
    case op_get_argument: {
        // The argument at the index (with this at 0), undefined past the ones passed
        auto bytecode = instruction->as<OpGetArgument>();
        pushFrame();
        m_body->i32Load(CallFrameSlot::argumentCountIncludingThis * sizeof(Register) + PayloadOffset);
        m_body->i32Const(bytecode.m_index);
        m_body->op(Op::I32GtS);
        m_body->ifThen();
        load(virtualRegisterForArgumentIncludingThis(bytecode.m_index), m_a, m_b);
        m_body->elseThen();
        m_body->i32Const(static_cast<int32_t>(JSValue::UndefinedTag));
        m_body->localSet(m_a);
        m_body->i32Const(0);
        m_body->localSet(m_b);
        m_body->end();
        storeTagAndPayload(bytecode.m_dst, m_a, m_b);
        return;
    }
    case op_jundefined_or_null:
    case op_jnundefined_or_null: {
        // Undefined and null differ only in the lowest bit of the tag
        bool jumpIfNullish = instruction->opcodeID() == op_jundefined_or_null;
        VirtualRegister value = jumpIfNullish ? instruction->as<OpJundefinedOrNull>().m_value : instruction->as<OpJnundefinedOrNull>().m_value;
        int label = jumpIfNullish ? instruction->as<OpJundefinedOrNull>().m_targetLabel.target() : instruction->as<OpJnundefinedOrNull>().m_targetLabel.target();
        loadTag(value);
        m_body->i32Const(1);
        m_body->op(Op::I32Or);
        m_body->i32Const(static_cast<int32_t>(JSValue::NullTag));
        m_body->op(jumpIfNullish ? Op::I32Eq : Op::I32Ne);
        m_body->ifThen();
        jumpTo(targetOf(instruction, label), block);
        m_body->end();
        return;
    }
    case op_check_traps:
        emitTrapCheck(instruction);
        return;
    case op_ret: {
        auto bytecode = instruction->as<OpRet>();
        if (m_frame->returnDepth) {
            // An inlined callee: the result to its call site (emitInlinedCall)
            load(bytecode.m_value, m_frame->resultTag, m_frame->resultPayload);
            m_body->br(m_body->depth() - *m_frame->returnDepth);
            return;
        }
        load(bytecode.m_value, m_a, m_b);
        storeTagAndPayload(virtualRegisterForArgumentIncludingThis(0), m_a, m_b);
        m_body->i32Const(0);
        m_body->returnValue();
        return;
    }
    case op_jmp:
        jumpTo(targetOf(instruction, instruction->as<OpJmp>().m_targetLabel.target()), block);
        return;
    case op_jtrue: emitConditionJump<OpJtrue>(instruction, block, true); return;
    case op_jfalse: emitConditionJump<OpJfalse>(instruction, block, false); return;
    case op_jless: emitCompare<OpJless>(instruction, block, Op::I32LtS); return;
    case op_jlesseq: emitCompare<OpJlesseq>(instruction, block, Op::I32LeS); return;
    case op_jgreater: emitCompare<OpJgreater>(instruction, block, Op::I32GtS); return;
    case op_jgreatereq: emitCompare<OpJgreatereq>(instruction, block, Op::I32GeS); return;
    // jn...: jump when the comparison is false (also for NaN)
    case op_jnless: emitCompare<OpJnless>(instruction, block, Op::I32LtS); return;
    case op_jnlesseq: emitCompare<OpJnlesseq>(instruction, block, Op::I32LeS); return;
    case op_jngreater: emitCompare<OpJngreater>(instruction, block, Op::I32GtS); return;
    case op_jngreatereq: emitCompare<OpJngreatereq>(instruction, block, Op::I32GeS); return;
    case op_jeq: emitEquality<OpJeq>(instruction, block, false); return;
    case op_jneq: emitEquality<OpJneq>(instruction, block, true); return;
    case op_jstricteq: emitEquality<OpJstricteq>(instruction, block, false); return;
    case op_jnstricteq: emitEquality<OpJnstricteq>(instruction, block, true); return;
    default:
        RELEASE_ASSERT_NOT_REACHED();
    }
}

void Compiler::emitBlock(unsigned block)
{
    auto& instructions = codeBlock()->instructions();
    m_frame->currentBlock = block;
    m_frame->blockDepth = m_body->depth();
    unsigned end = block + 1 < m_frame->blockCount ? m_frame->starts[block + 1] : instructions.size();
    m_frame->calleeNames.clear();
    // Jumps, loops and exception handlers enter here
    m_registerCacheOn = usesRegisterCache();
    invalidateRegisterCache();
    if (m_registerCacheOn)
        computeRegisterReuse(m_frame->starts[block], end);
    for (unsigned offset = m_frame->starts[block], index = 0; offset < end; ++index) {
        auto instruction = instructions.at(offset);
        setRegisterClobbers(instruction);
        m_instructionIndex = index;
        m_instructionStart = m_body->code().size();
        m_instructionScope = m_body->scope();
        m_instructionCalls = m_body->calls();
        m_instructionLoops = m_body->loops();
        m_instructionClock = m_registerCacheClock;
        emitInstruction(instruction, block);
        syncRegisterCache();
        offset += instruction->size();
    }
}

std::optional<std::vector<uint8_t>> Compiler::compile()
{
    if (codeBlock()->instructions().size() > maximumBytecodeSize) {
        m_tooLarge = true;
        return std::nullopt;
    }
    if (!scan())
        return std::nullopt;

    RELEASE_ASSERT(type({ ValueType::I32, ValueType::I32 }, { ValueType::I32 }) == functionType);
    m_module.importContext();
    m_body = m_mainBody = &m_module.addFunction(functionType, 2, "f");
    m_body->setName(std::string("js:") + codeBlock()->inferredName().data() + "#" + toCString(codeBlock()->hash()).data());
    m_block = m_body->addLocal(ValueType::I32);
    addScratchLocals();
    m_iterations = m_body->addLocal(ValueType::I32);

    m_frame->base = m_body->addLocal(ValueType::I32);
    m_frame->baseBias = (codeBlock()->numCalleeLocals() + 16) * sizeof(Register);
    m_frame->contextLocal = m_body->addLocal(ValueType::I32);
    m_frame->metadataLocal = m_body->addLocal(ValueType::I32);
    // The register cache's locals come when it needs them: every local costs at each call
    for (auto& value : m_registerCache)
        value.local = noLocal;
    for (auto& value : m_knownDoubles)
        value.local = noLocal;
    m_body->localGet(cfr);
    m_body->i32Const(m_frame->baseBias);
    m_body->op(Op::I32Sub);
    m_body->localSet(m_frame->base);
    m_body->globalGet(0);
    m_body->localTee(m_frame->contextLocal);
    m_body->i32Load(OBJECT_OFFSETOF(Context, metadata));
    m_body->localSet(m_frame->metadataLocal);
    // A call: op_enter's work, then block 0
    m_body->localGet(entry);
    m_body->i32Const(static_cast<int32_t>(callEntry));
    m_body->op(Op::I32Eq);
    m_body->ifThen();
    emitCallEntry();
    m_body->i32Const(0);
    m_body->localSet(entry);
    m_body->end();
    m_body->localGet(entry);
    m_body->localSet(m_block);
    m_body->i32Const(loopIterationsPerCall);
    m_body->localSet(m_iterations);
    // block { loop { block * n { br_table } code 0 } code 1 ... } code n - 1 } } return 1: the outer
    // block is the exit after an exception
    auto& instructions = codeBlock()->instructions();
    // The function's entry is a safepoint like the interpreter's, whose stack check traps there:
    // calls without a loop stop for the watchdog too, and a hidden view's script pauses there
    // for the user (patch 0149). Calls between compiled functions check no stack limit of traps.
    m_body->localGet(entry);
    m_body->op(Op::I32Eqz);
    m_body->ifThen();
    emitTrapCheck(instructions.at(m_frame->starts[0]));
    m_body->end();
    m_body->block();
    m_body->loop();
    for (unsigned i = 0; i < m_frame->blockCount; ++i)
        m_body->block();
    m_body->localGet(m_block);
    Vector<uint32_t> depths;
    for (unsigned i = 0; i < m_frame->blockCount; ++i)
        depths.append(i);
    m_body->brTable(depths.span(), m_frame->blockCount - 1);

    for (unsigned block = 0; block < m_frame->blockCount; ++block) {
        m_body->end();
        emitBlock(block);
    }
    m_registerCacheOn = false;
    m_body->end();
    m_body->unreachable();
    m_body->end();
    m_body->i32Const(1);
    emitModuleHelpers();
    return m_module.bytes();
}

std::vector<uint8_t> Compiler::compileRuntime(std::vector<Module::Type>& types)
{
    // Type 0 like compiled modules': compiledCall calls compiled functions through the table
    RELEASE_ASSERT(type({ ValueType::I32, ValueType::I32 }, { ValueType::I32 }) == functionType);
    // newFunction compares the word of an executable's singleton watchpoint with this encoding
    {
        InferredValue<JSFunction> singleton;
        singleton.invalidate(m_vm, StringFireDetail("check"));
        RELEASE_ASSERT(*reinterpret_cast<const uint32_t*>(&singleton) == invalidatedSingleton);
    }
    auto& helpers = runtimeHelpers();
    for (size_t i = 0; i < helpers.size(); ++i) {
        emitHelper(helpers[i].first, helpers[i].second);
        m_module.setExportName(i, std::to_string(i));
        types.push_back(m_module.type(m_module.functionTypeAt(i)));
    }
    return m_module.bytes();
}

// The thread's runtime module for the VM, compiled and installed at the first compile (after the
// callee table, whose addresses it holds). False when the browser refused it: the thread's JIT then
// stays off, like for a module the browser refuses.
bool ensureRuntime(VM& vm)
{
    auto& runtime = threadRuntime();
    if (runtime && runtime->vm == vm.identifier())
        return true;
    static thread_local bool refused;
    if (refused)
        return false;
    auto created = makeUnique<Runtime>();
    created->vm = vm.identifier();
    auto bytes = Compiler(vm).compileRuntime(created->types);
    if (!wasmJITInstallRuntime(bytes.data(), bytes.size(), level() == 3)) {
        refused = true;
        return false;
    }
    if (logsCompiles())
        dataLogLn("[jit] runtime: ", bytes.size(), " bytes, ", created->types.size(), " helpers");
    runtime = WTF::move(created);
    shallowDepth = unprobedCompiledDepth();
    uncountedStack = unprobedShadowStack();
    return true;
}

} // namespace

const JSInstruction* wasmJITEnter(CallFrame* callFrame, CodeBlock* codeBlock)
{
    auto* table = threadCallTargets().get();
    if (!table || !table->compiledInBucket(codeBlock))
        return nullptr;
    // Through the callee table like calls in compiled code: the interpreter's calls of compiled
    // functions (and JSC's generic call) come here for each call
    VM& vm = codeBlock->vm();
    if (&table->vm != &vm)
        return nullptr;
    bool isConstruct = codeBlock->specializationKind() == CodeSpecializationKind::CodeForConstruct;
    auto* target = cachedCallTarget(vm, codeBlock->ownerExecutable(), isConstruct);
    uint32_t function = target && target->codeBlock == codeBlock ? target->function : 0;
    if (!function) {
        function = compiledFunction(codeBlock);
        auto* executable = dynamicDowncast<FunctionExecutable>(codeBlock->ownerExecutable());
        if (function && executable && !codeBlock->couldBeTainted())
            fillCallTarget(vm, executable, codeBlock, function, isConstruct);
    }
    if (!function || !roomForCompiledCode())
        return nullptr;
    auto status = runCompiled(function, callFrame, 0);
    // A tail call: the interpreter makes it, its callee's frame replaces this one
    if (status == tailCallStatus)
        return callFrame->currentVPC();
    return status ? exceptionInstructions() : returnInstruction();
}

// Room in the heap for a compile, whose module is 8 to 20 times the bytecode (the buffers that
// grow to it up to twice that): an allocation of the compiler that fails ends the process, so with
// the heap about full the code stays interpreted, where JS gets its RangeError for memory, and
// compiles at a later fire when there is room again
static bool heapHasRoomToCompile(CodeBlock* codeBlock)
{
    void* memory = nullptr;
    if (!tryFastMalloc(1 * MB + 40 * codeBlock->instructions().size()).getValue(memory))
        return false;
    fastFree(memory);
    return true;
}

namespace {

void compileWarm(CodeBlock*, unsigned fired, Seconds interpreted);

// The leaves that the warm caller's call sites would inline (Compiler::inlinableCallee) but that
// did not compile yet, compiled first, so that the caller inlines them: a callee called only from
// its caller warms up no earlier than the caller and would else stay a call until the caller
// compiles again
void compileInlinableCallees(CodeBlock* caller)
{
    if (!inlinesCalls())
        return;
    for (auto& instruction : caller->instructions()) {
        if (!instruction->is<OpCall>() && !instruction->is<OpCallIgnoreResult>())
            continue;
        auto [executable, callee] = Compiler::inlinableCallee(caller->vm(), caller, instruction);
        if (callee && !compiledCode().contains(callee)) {
            auto& entry = warmUpOf(callee);
            compileWarm(callee, entry.fires, entry.interpreted);
        }
    }
}

// Compiles the warm CodeBlock and installs its code, if it can (else records that it did not)
void compileWarm(CodeBlock* codeBlock, unsigned fired, Seconds interpreted)
{
    if (codeBlock->codeType() == FunctionCode)
        compileInlinableCallees(codeBlock);
    auto& table = threadCallTargets();
    if (!heapHasRoomToCompile(codeBlock))
        return;
    if (!table)
        table = makeUnique<CallTargets>(codeBlock->vm());
    if (!ensureRuntime(codeBlock->vm())) {
        if (!table->compiledCodeBlocks)
            table = nullptr;
        return;
    }
    Compiled compiled;
    CompileCost cost;
    MonotonicTime start = logsCompiles() ? MonotonicTime::now() : MonotonicTime();
    Compiler compiler(codeBlock);
    auto bytes = compiler.compile();
    if (logsCompiles())
        cost.compiler = MonotonicTime::now() - start;
    size_t size = bytes ? bytes->size() : 0;
    bool reused = false;
    if (bytes) {
        compiled.context = compiler.takeContext();
        std::tie(compiled.function, compiled.module, reused) = installCompiledCode(WTF::move(*bytes), compiled.context.get(), logsCompiles() ? &cost : nullptr);
        if (compiled.function) {
            auto& compiledKeys = warmUps().compiled;
            if (compiledKeys.size() >= maximumCompiledCodeKeys)
                compiledKeys.clear();
            compiledKeys.add(compiledCodeKey(codeBlock));
            ++table->compiledCodeBlocks;
            ++table->compiledInBucket(codeBlock);
            for (unsigned i = 0; i < compiled.context->inlinedCount; ++i) {
                auto* inlined = compiled.context->inlined() + i;
                inlinedCallees().add(inlined->codeBlock, Vector<InlinedCallee*> { }).iterator->value.append(inlined);
            }
            Locker locker { compiledCodeBlocksLock };
            compiledCodeBlocks().add(codeBlock);
        } else
            compiled.context = nullptr;
        compiled.loops = compiler.takeLoops();
    }
    if (logsCompiles()) {
        if (bytes) {
            auto us = [](double milliseconds) { return static_cast<int>(milliseconds * 1000); };
            auto inlined = compiler.inlinedCalls() ? makeString(", "_s, compiler.inlinedCalls(), " inlined calls"_s) : String();
            dataLogLn("[jit] ", *codeBlock, ": ", size, " bytes, ", compiler.branchHints(), " branch hints, function ", compiled.function, reused ? ", module reused" : "", inlined, ", warm after ", fired, " fires, ", genericCallsBeforeCompile(codeBlock), " general calls from compiled code and ", static_cast<int>(interpreted.milliseconds()), " ms interpreted, cost in us: compiler ", us(cost.compiler.milliseconds()), ", share ", us(cost.share.milliseconds()), ", module ", us(cost.hostMilliseconds[0]), ", instance ", us(cost.hostMilliseconds[1]));
        } else
            dataLogLn("[jit] ", *codeBlock, ": not compiled (", compiler.tooLarge() ? "too large" : opcodeNames[compiler.unsupported()], ")");
    }
    compiledCode().add(codeBlock, WTF::move(compiled));
    if (!table->compiledCodeBlocks)
        table = nullptr;
}

// A fire of the CodeBlock's warm-up: the interpreter's counter (wasmJITTierUp) or calls from
// compiled code (creditCompiledCaller). Compiles the CodeBlock once it is warm, if the JIT is on
// and it can.
void fireWarmUp(CodeBlock* codeBlock)
{
    // The callee table of the VM, which compiled calls read at its address: a thread compiles for
    // one VM at a time
    auto& table = threadCallTargets();
    bool otherVM = table && &table->vm != &codeBlock->vm();
    if (enabled() && !otherVM && !compiledCode().contains(codeBlock)) {
        auto& entry = warmUpOf(codeBlock);
        unsigned fires = warmUpFires(codeBlock);
        // The counter can fire on the first call of a fresh copy of hot code. Even
        // when the module is shared, emitting it and making an instance cost more
        // than interpreting a few calls. Wait for this copy to fire again.
        if (entry.fires >= fires && !std::exchange(blockWarmUpOf(codeBlock).firedOnce, true))
            return;
        if (entry.fires < fires)
            ++entry.fires;
        unsigned fired = entry.fires;
        Seconds interpreted = entry.interpreted;
        if (entry.fires < fires) {
            // Not warm yet
            if (!warmsUpByTime(codeBlock) || entry.interpreted < interpretedTimeBeforeCompile(codeBlock)) {
                if (warmsUpByTime(codeBlock))
                    requestSample(codeBlock->vm(), warmUps());
                return;
            }
            // Warm by its time: the next CodeBlock shares the warm-up too
            entry.fires = fires;
        }
        compileWarm(codeBlock, fired, interpreted);
    }
}

} // namespace

void wasmJITTierUp(CodeBlock* codeBlock)
{
    fireWarmUp(codeBlock);
    // The counter belongs to the UnlinkedCodeBlock, which every CodeBlock of the same code shares:
    // those of the same script in other frames, of the builtins in every global object and the
    // one that replaces this when the code was thrown away (memory short, or before it compiled).
    // Stopping it for good kept them all interpreted; it goes on firing, once per about 50 calls
    // of them in the interpreter, so they warm up and compile too.
    codeBlock->unlinkedCodeBlock()->llintExecuteCounter().setNewThreshold(Options::thresholdForJITAfterWarmUp(), codeBlock);
}

void wasmJITLoop(CallFrame* callFrame, CodeBlock* codeBlock, const JSInstruction* pc)
{
    wasmJITTierUp(codeBlock);
    auto it = compiledCode().find(codeBlock);
    if (it == compiledCode().end() || !it->value.function || !roomForCompiledCode())
        return;
    auto loop = it->value.loops.find(codeBlock->bytecodeOffset(pc) + pc->size());
    if (loop == it->value.loops.end())
        return;
    auto status = runCompiled(it->value.function, callFrame, loop->value);
    // The C loop reloads its PC (an offset from the first instruction) from the frame and steps
    // over the op_loop_hint; at a tail call it makes the call
    auto* next = status == tailCallStatus ? callFrame->currentVPC() : status ? exceptionInstructions() : returnInstruction();
    uintptr_t offset = reinterpret_cast<uintptr_t>(next) - reinterpret_cast<uintptr_t>(codeBlock->instructions().at(0).ptr()) - pc->size();
    reinterpret_cast<Register*>(callFrame)[static_cast<int>(CallFrameSlot::argumentCountIncludingThis)].tag() = static_cast<int32_t>(offset);
}

unsigned wasmJITGenericEntries()
{
    return genericEntries;
}

GenericEntry::GenericEntry()
{
    ++genericEntries;
}

GenericEntry::~GenericEntry()
{
    --genericEntries;
}

void wasmJITForget(CodeBlock* codeBlock)
{
    warmUps().blocks.remove(codeBlock);
    auto it = compiledCode().find(codeBlock);
    if (it == compiledCode().end())
        return;
    // As a callee: the sites that inlined it call it from now on
    for (auto* inlined : inlinedCallees().take(codeBlock))
        *inlined = { };
    // As a caller: its context goes
    if (auto* context = it->value.context.get()) {
        for (unsigned i = 0; i < context->inlinedCount; ++i) {
            auto* inlined = context->inlined() + i;
            if (!inlined->codeBlock)
                continue;
            auto entry = inlinedCallees().find(inlined->codeBlock);
            if (entry == inlinedCallees().end())
                continue;
            entry->value.removeFirst(inlined);
            if (entry->value.isEmpty())
                inlinedCallees().remove(entry);
        }
    }
    if (it->value.function) {
        // Its table slot serves another function next
        auto& table = callTargets(codeBlock->vm());
        auto& target = table.slot(CallTargets::key(codeBlock->ownerExecutable(), codeBlock->specializationKind() == CodeSpecializationKind::CodeForConstruct));
        if (target.codeBlock == codeBlock)
            target = { };
        --table.compiledInBucket(codeBlock);
        if (!--table.compiledCodeBlocks)
            threadCallTargets() = nullptr;
        wasmJITRelease(it->value.function);
        releaseModule(it->value.module);
        Locker locker { compiledCodeBlocksLock };
        compiledCodeBlocks().remove(codeBlock);
    }
    compiledCode().remove(it);
}

bool wasmJITHasCompiledCode(const CodeBlock* codeBlock)
{
    Locker locker { compiledCodeBlocksLock };
    return compiledCodeBlocks().contains(codeBlock);
}

} // namespace JSC::LLInt

// The embedder's side of the samples (engine/src/EngineLoop.cpp), declared there: it sets the
// function that brings the running script to a safepoint after a delay, and calls
// bl_jsc_jit_sample at its safepoints
extern "C" void bl_jsc_set_jit_sample_requester(void (*)(JSC::VM&, double seconds));
extern "C" void bl_jsc_jit_sample(JSC::VM&);

extern "C" void bl_jsc_set_jit_sample_requester(void (*requester)(JSC::VM&, double seconds))
{
    JSC::LLInt::sampleRequester = requester;
}

// A sample (requestSample): the time since the request counts for the code of the top frame when
// the interpreter runs it and it warms up, and the next sample is asked for while the interpreter
// runs. A safepoint that came for other work before half the interval is no sample; the request's
// own safepoint follows.
extern "C" void bl_jsc_jit_sample(JSC::VM& vm)
{
    using namespace JSC::LLInt;
    auto& state = warmUps();
    if (!state.samplePending)
        return;
    Seconds elapsed = MonotonicTime::now() - state.sampleRequested;
    if (elapsed < sampleInterval / 2)
        return;
    state.samplePending = false;
    JSC::CallFrame* frame = vm.topCallFrame;
    // At a function's entry (the safepoint of its stack check, bytecode offset 0) its frame ran
    // nothing yet: the time was its caller's, unless that is beyond a VM entry. Credited to the
    // callee, the handlers of an obfuscated VM took the samples of its dispatch loop.
    if (frame && frame->codeBlock() && !frame->callSiteIndex().bits())
        frame = frame->callerFrameOrEntryFrame() == vm.topEntryFrame ? nullptr : frame->callerFrame();
    JSC::CodeBlock* codeBlock = frame ? frame->codeBlock() : nullptr;
    if (!codeBlock || &codeBlock->vm() != &vm || compiledCode().contains(codeBlock) || !warmsUpByTime(codeBlock))
        return;
    auto it = state.map.find(codeBlock->unlinkedCodeBlock());
    if (it == state.map.end())
        return;
    it->value.interpreted += std::min(elapsed, sampleInterval * 4);
    requestSample(vm, state);
}
