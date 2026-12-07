// A WebAssembly module written as bytes for the JIT (docs/jit.md): the module of a compiled
// function or the runtime module of the helper functions it calls. It imports the engine's memory
// (shared, 32 bit) and function table, so the functions read and write the engine's memory and
// call its C++ functions through their table index; a compiled function's module also imports an
// immutable i32 global (`ctx`, global 0) that each instance gets its own value of, and the helpers
// it calls from the runtime module (namespace "rt").
#pragma once

#include <cstdint>
#include <memory>
#include <span>
#include <string>
#include <utility>
#include <vector>

namespace JSC::LLInt::WasmJIT {

enum class ValueType : uint8_t { I32 = 0x7f, I64 = 0x7e, F64 = 0x7c };

// Which way a branch usually goes, for the branch hints of the module (its custom section
// "metadata.code.branch_hint"): the optimizing compiler of the browser places the code a branch
// rarely takes after the rest of the function, so the code that runs is dense in the instruction
// cache. Browsers without branch hints ignore the section.
enum class Hint : uint8_t { Unlikely = 0, Likely = 1 };

// The body of the one function: instructions in the binary encoding
class FunctionBody {
public:
    // A local of the function (after its parameters), returns its index
    uint32_t addLocal(ValueType);

    void localGet(uint32_t);
    void localSet(uint32_t);
    void localTee(uint32_t);
    void globalGet(uint32_t);
    void i32Const(int32_t);
    void i64Const(int64_t);
    void f64Const(double);
    void i32Load(uint32_t offset);
    void i32Load8S(uint32_t offset);
    void i32Load8U(uint32_t offset);
    void i32Load16S(uint32_t offset);
    void i32Load16U(uint32_t offset);
    void i32Store(uint32_t offset);
    void i32Store8(uint32_t offset);
    void i32Store16(uint32_t offset);
    void i64Load(uint32_t offset);
    void i64Store(uint32_t offset);
    // f32 values convert on the stack (f64.promote_f32, f32.demote_f64)
    void f32Load(uint32_t offset);
    void f32Store(uint32_t offset);
    void f64Load(uint32_t offset);
    void f64Store(uint32_t offset);
    // Numeric instructions without immediates (i32.add, i64.shr_u, ...)
    void op(uint8_t opcode);
    // The same with the prefix 0xfc (i32.trunc_sat_f64_s, ...)
    void prefixedOp(uint8_t opcode);
    void select();
    void block();
    void loop();
    void ifThen();
    // An if whose condition is usually true or usually false
    void ifThen(Hint);
    // An if whose arms leave a value of the type
    void ifThen(ValueType result);
    void ifThen(ValueType result, Hint);
    void elseThen();
    void end();
    void br(uint32_t depth);
    void brIf(uint32_t depth);
    void brIf(uint32_t depth, Hint);
    void brTable(std::span<const uint32_t> depths, uint32_t defaultDepth);
    void returnValue();
    void unreachable();
    void drop();
    // call of a function by its index: the imported ones first, then those of addFunction
    void call(uint32_t functionIndex);
    // call of a function of the module by its position in the order of addFunction: its index
    // follows those of the imported functions, which are known once the module is complete, so
    // Module::bytes() writes it (one byte, fewer than 128 functions)
    void callFunctionAt(uint32_t position);
    // call_indirect through table 0 with the type `typeIndex` of the module
    void callIndirect(uint32_t typeIndex);

    const std::vector<uint8_t>& code() const { return m_code; }
    const std::vector<ValueType>& locals() const { return m_locals; }
    // The hinted branches: offset of the if or br_if in code(), and the hint
    const std::vector<std::pair<uint32_t, Hint>>& hints() const { return m_hints; }
    const std::vector<std::pair<uint32_t, uint32_t>>& callsAt() const { return m_callsAt; }
    // Blocks, loops and ifs open at this point, for branch depths
    uint32_t depth() const { return m_depth; }
    // The innermost block, loop or if open at this point (an else starts another one): a local
    // set there holds its value on every path to a later point while it is open
    struct Scope {
        uint32_t depth { 0 };
        uint32_t serial { 0 };
    };
    Scope scope() const { return { m_depth, m_depth ? m_scopes.back() : 0 }; }
    bool isOpen(Scope scope) const { return scope.depth <= m_depth && (!scope.depth || m_scopes[scope.depth - 1] == scope.serial); }
    // Moves the code from `start` to the end back to `to` (code emitted later that runs earlier),
    // with the branch hints and calls by position between
    void moveCodeBack(size_t start, size_t to);
    // Calls (call, call_indirect) and loops emitted so far
    uint32_t calls() const { return m_calls; }
    uint32_t loops() const { return m_loops; }
    // The function's name in the module's name section, which CPU profiles show
    void setName(std::string name) { m_name = std::move(name); }
    const std::string& name() const { return m_name; }

private:
    friend class Module;
    void hint(Hint);
    std::vector<uint8_t> m_code;
    std::vector<ValueType> m_locals;
    std::vector<std::pair<uint32_t, Hint>> m_hints;
    // callFunctionAt: offset of the index in code() and the function's position
    std::vector<std::pair<uint32_t, uint32_t>> m_callsAt;
    uint32_t m_parameterCount { 0 };
    uint32_t m_depth { 0 };
    std::vector<uint32_t> m_scopes;
    uint32_t m_serial { 0 };
    uint32_t m_calls { 0 };
    uint32_t m_loops { 0 };
    void open() { ++m_depth; m_scopes.push_back(++m_serial); }
    std::string m_name;
};

class Module {
public:
    struct Type {
        std::vector<ValueType> parameters;
        std::vector<ValueType> results;
    };
    // A function type, the same index for equal ones
    uint32_t addType(std::span<const ValueType> parameters, std::span<const ValueType> results);
    const Type& type(uint32_t index) const { return m_typeList[index]; }
    // Imports the immutable i32 global `ctx` as global 0
    void importContext() { m_importsContext = true; }
    // A function of the runtime module ("rt", `name`) of the type: the imported functions take the
    // first indexes, in the order of these calls
    uint32_t importFunction(std::string name, uint32_t typeIndex);
    // A function of the module, exported under `exportName` unless it is empty; its index follows
    // those of the imported functions
    FunctionBody& addFunction(uint32_t typeIndex, uint32_t parameterCount, std::string exportName = { });
    // The functions added so far, by the order of addFunction
    size_t functionCount() const { return m_functions.size(); }
    FunctionBody& functionAt(size_t position) { return *m_functions[position].body; }
    uint32_t functionTypeAt(size_t position) const { return m_functions[position].type; }
    void setExportName(size_t position, std::string name) { m_functions[position].exportName = std::move(name); }
    std::vector<uint8_t> bytes() const;
    // Branch hints of all functions
    size_t hintCount() const;

private:
    std::vector<std::vector<uint8_t>> m_types;
    std::vector<Type> m_typeList;
    bool m_importsContext { false };
    std::vector<std::pair<std::string, uint32_t>> m_imports;
    struct Function {
        uint32_t type { 0 };
        std::unique_ptr<FunctionBody> body;
        std::string exportName;
    };
    std::vector<Function> m_functions;
};

// Instruction codes without immediates that the JIT uses
namespace Op {
constexpr uint8_t I32Eqz = 0x45, I32Eq = 0x46, I32Ne = 0x47, I32LtS = 0x48, I32LtU = 0x49, I32GtS = 0x4a,
    I32GtU = 0x4b, I32LeS = 0x4c, I32LeU = 0x4d, I32GeS = 0x4e, I32GeU = 0x4f, I64Eqz = 0x50, I64Eq = 0x51, I64Ne = 0x52, I64GeS = 0x59,
    F64Eq = 0x61, F64Ne = 0x62, F64Lt = 0x63, F64Gt = 0x64, F64Le = 0x65, F64Ge = 0x66, I32Add = 0x6a,
    I32Sub = 0x6b, I32Mul = 0x6c, I32RemS = 0x6f, I32And = 0x71, I32Or = 0x72, I32Xor = 0x73, I32Shl = 0x74,
    I32ShrS = 0x75, I32ShrU = 0x76, I32Rotl = 0x77, I32Rotr = 0x78, I64Add = 0x7c, I64Sub = 0x7d, I64Mul = 0x7e, I64Or = 0x84, I64Xor = 0x85, I64Shl = 0x86,
    I64ShrU = 0x88, F64Abs = 0x99,
    F64Neg = 0x9a, F64Floor = 0x9c, F64Nearest = 0x9e, F64Add = 0xa0, F64Sub = 0xa1, F64Mul = 0xa2, F64Div = 0xa3, I32WrapI64 = 0xa7,
    I64ExtendI32S = 0xac, I64ExtendI32U = 0xad, F32DemoteF64 = 0xb6, F64ConvertI32S = 0xb7, F64ConvertI32U = 0xb8, F64ConvertI64S = 0xb9,
    F64PromoteF32 = 0xbb, I64ReinterpretF64 = 0xbd, F32ReinterpretI32 = 0xbe, F64ReinterpretI64 = 0xbf, I32Extend16S = 0xc1;
// After the prefix 0xfc
constexpr uint8_t I32TruncSatF64S = 0x02, I32TruncSatF64U = 0x03, I64TruncSatF64S = 0x06;
}

} // namespace JSC::LLInt::WasmJIT
