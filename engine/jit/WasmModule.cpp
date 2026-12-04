#include "config.h"
#include "WasmModule.h"

#include <algorithm>
#include <cstring>
#include <wtf/Assertions.h>

namespace JSC::LLInt::WasmJIT {

static void unsignedLEB(std::vector<uint8_t>& out, uint64_t value)
{
    do {
        uint8_t byte = value & 0x7f;
        value >>= 7;
        out.push_back(value ? byte | 0x80 : byte);
    } while (value);
}

static void signedLEB(std::vector<uint8_t>& out, int64_t value)
{
    for (;;) {
        uint8_t byte = value & 0x7f;
        value >>= 7;
        bool done = (!value && !(byte & 0x40)) || (value == -1 && (byte & 0x40));
        out.push_back(done ? byte : byte | 0x80);
        if (done)
            return;
    }
}

static void name(std::vector<uint8_t>& out, const char* text)
{
    unsignedLEB(out, strlen(text));
    out.insert(out.end(), text, text + strlen(text));
}

static void section(std::vector<uint8_t>& out, uint8_t id, const std::vector<uint8_t>& body)
{
    out.push_back(id);
    unsignedLEB(out, body.size());
    out.insert(out.end(), body.begin(), body.end());
}

uint32_t FunctionBody::addLocal(ValueType type)
{
    m_locals.push_back(type);
    return m_parameterCount + m_locals.size() - 1;
}

void FunctionBody::localGet(uint32_t index) { m_code.push_back(0x20); unsignedLEB(m_code, index); }
void FunctionBody::localSet(uint32_t index) { m_code.push_back(0x21); unsignedLEB(m_code, index); }
void FunctionBody::localTee(uint32_t index) { m_code.push_back(0x22); unsignedLEB(m_code, index); }
void FunctionBody::globalGet(uint32_t index) { m_code.push_back(0x23); unsignedLEB(m_code, index); }
void FunctionBody::i32Const(int32_t value) { m_code.push_back(0x41); signedLEB(m_code, value); }
void FunctionBody::i64Const(int64_t value) { m_code.push_back(0x42); signedLEB(m_code, value); }

void FunctionBody::f64Const(double value)
{
    m_code.push_back(0x44);
    uint8_t bytes[8];
    memcpy(bytes, &value, 8);
    m_code.insert(m_code.end(), bytes, bytes + 8);
}

// Memory access: alignment as log2 of the natural one, then the offset
void FunctionBody::i32Load(uint32_t offset) { m_code.push_back(0x28); m_code.push_back(2); unsignedLEB(m_code, offset); }
void FunctionBody::i32Load8S(uint32_t offset) { m_code.push_back(0x2c); m_code.push_back(0); unsignedLEB(m_code, offset); }
void FunctionBody::i32Load8U(uint32_t offset) { m_code.push_back(0x2d); m_code.push_back(0); unsignedLEB(m_code, offset); }
void FunctionBody::i32Load16S(uint32_t offset) { m_code.push_back(0x2e); m_code.push_back(1); unsignedLEB(m_code, offset); }
void FunctionBody::i32Load16U(uint32_t offset) { m_code.push_back(0x2f); m_code.push_back(1); unsignedLEB(m_code, offset); }
void FunctionBody::i32Store(uint32_t offset) { m_code.push_back(0x36); m_code.push_back(2); unsignedLEB(m_code, offset); }
void FunctionBody::i32Store8(uint32_t offset) { m_code.push_back(0x3a); m_code.push_back(0); unsignedLEB(m_code, offset); }
void FunctionBody::i32Store16(uint32_t offset) { m_code.push_back(0x3b); m_code.push_back(1); unsignedLEB(m_code, offset); }
void FunctionBody::i64Load(uint32_t offset) { m_code.push_back(0x29); m_code.push_back(3); unsignedLEB(m_code, offset); }
void FunctionBody::i64Store(uint32_t offset) { m_code.push_back(0x37); m_code.push_back(3); unsignedLEB(m_code, offset); }
void FunctionBody::f32Load(uint32_t offset) { m_code.push_back(0x2a); m_code.push_back(2); unsignedLEB(m_code, offset); }
void FunctionBody::f32Store(uint32_t offset) { m_code.push_back(0x38); m_code.push_back(2); unsignedLEB(m_code, offset); }
void FunctionBody::f64Load(uint32_t offset) { m_code.push_back(0x2b); m_code.push_back(3); unsignedLEB(m_code, offset); }
void FunctionBody::f64Store(uint32_t offset) { m_code.push_back(0x39); m_code.push_back(3); unsignedLEB(m_code, offset); }

void FunctionBody::op(uint8_t opcode) { m_code.push_back(opcode); }
void FunctionBody::prefixedOp(uint8_t opcode) { m_code.push_back(0xfc); unsignedLEB(m_code, opcode); }
void FunctionBody::select() { m_code.push_back(0x1b); }
// Blocks without results (empty block type 0x40)
void FunctionBody::block() { m_code.push_back(0x02); m_code.push_back(0x40); open(); }
void FunctionBody::loop() { m_code.push_back(0x03); m_code.push_back(0x40); open(); ++m_loops; }
// Before the instruction it belongs to: the offset is that of the if or br_if
void FunctionBody::hint(Hint hint) { m_hints.push_back({ static_cast<uint32_t>(m_code.size()), hint }); }

void FunctionBody::ifThen() { m_code.push_back(0x04); m_code.push_back(0x40); open(); }
void FunctionBody::ifThen(Hint hint) { this->hint(hint); ifThen(); }
void FunctionBody::ifThen(ValueType result) { m_code.push_back(0x04); m_code.push_back(static_cast<uint8_t>(result)); open(); }
void FunctionBody::ifThen(ValueType result, Hint hint) { this->hint(hint); ifThen(result); }
void FunctionBody::elseThen() { m_code.push_back(0x05); m_scopes.back() = ++m_serial; }
void FunctionBody::end()
{
    m_code.push_back(0x0b);
    // The function's own end has no scope
    if (m_depth) {
        --m_depth;
        m_scopes.pop_back();
    }
}
void FunctionBody::br(uint32_t depth) { m_code.push_back(0x0c); unsignedLEB(m_code, depth); }
void FunctionBody::brIf(uint32_t depth) { m_code.push_back(0x0d); unsignedLEB(m_code, depth); }
void FunctionBody::brIf(uint32_t depth, Hint hint) { this->hint(hint); brIf(depth); }

void FunctionBody::brTable(std::span<const uint32_t> depths, uint32_t defaultDepth)
{
    m_code.push_back(0x0e);
    unsignedLEB(m_code, depths.size());
    for (auto depth : depths)
        unsignedLEB(m_code, depth);
    unsignedLEB(m_code, defaultDepth);
}

void FunctionBody::moveCodeBack(size_t start, size_t to)
{
    size_t length = m_code.size() - start;
    std::rotate(m_code.begin() + to, m_code.begin() + start, m_code.end());
    auto move = [&](uint32_t& offset) {
        if (offset >= to)
            offset += offset >= start ? -static_cast<uint32_t>(start - to) : static_cast<uint32_t>(length);
    };
    for (auto& hint : m_hints)
        move(hint.first);
    for (auto& call : m_callsAt)
        move(call.first);
}

void FunctionBody::returnValue() { m_code.push_back(0x0f); }
void FunctionBody::unreachable() { m_code.push_back(0x00); }
void FunctionBody::drop() { m_code.push_back(0x1a); }

void FunctionBody::call(uint32_t functionIndex)
{
    m_code.push_back(0x10);
    unsignedLEB(m_code, functionIndex);
    ++m_calls;
}

void FunctionBody::callFunctionAt(uint32_t position)
{
    m_code.push_back(0x10);
    m_callsAt.push_back({ static_cast<uint32_t>(m_code.size()), position });
    m_code.push_back(0);
    ++m_calls;
}

void FunctionBody::callIndirect(uint32_t typeIndex)
{
    m_code.push_back(0x11);
    unsignedLEB(m_code, typeIndex);
    m_code.push_back(0);
    ++m_calls;
}

uint32_t Module::addType(std::span<const ValueType> parameters, std::span<const ValueType> results)
{
    std::vector<uint8_t> type { 0x60 };
    unsignedLEB(type, parameters.size());
    for (auto parameter : parameters)
        type.push_back(static_cast<uint8_t>(parameter));
    unsignedLEB(type, results.size());
    for (auto result : results)
        type.push_back(static_cast<uint8_t>(result));
    for (size_t index = 0; index < m_types.size(); ++index) {
        if (m_types[index] == type)
            return index;
    }
    m_types.push_back(WTF::move(type));
    m_typeList.push_back({ { parameters.begin(), parameters.end() }, { results.begin(), results.end() } });
    return m_types.size() - 1;
}

uint32_t Module::importFunction(std::string name, uint32_t typeIndex)
{
    m_imports.push_back({ WTF::move(name), typeIndex });
    return m_imports.size() - 1;
}

FunctionBody& Module::addFunction(uint32_t typeIndex, uint32_t parameterCount, std::string exportName)
{
    m_functions.push_back({ typeIndex, std::make_unique<FunctionBody>(), WTF::move(exportName) });
    m_functions.back().body->m_parameterCount = parameterCount;
    return *m_functions.back().body;
}

// A function's locals in runs of the same type, the start of its body in the code section
static std::vector<uint8_t> localDeclarations(const FunctionBody& function)
{
    std::vector<uint8_t> body;
    std::vector<std::pair<uint32_t, ValueType>> runs;
    for (auto type : function.locals()) {
        if (runs.empty() || runs.back().second != type)
            runs.push_back({ 0, type });
        runs.back().first++;
    }
    unsignedLEB(body, runs.size());
    for (auto [count, type] : runs) {
        unsignedLEB(body, count);
        body.push_back(static_cast<uint8_t>(type));
    }
    return body;
}

// A function's entry of the code section: its locals, then its code with the indexes of its calls
// by position (the module's first function has the index `firstIndex`)
static void functionCode(std::vector<uint8_t>& out, const FunctionBody& function, uint32_t firstIndex)
{
    auto body = localDeclarations(function);
    size_t start = body.size();
    body.insert(body.end(), function.code().begin(), function.code().end());
    for (auto [offset, position] : function.callsAt()) {
        RELEASE_ASSERT(firstIndex + position < 0x80);
        body[start + offset] = firstIndex + position;
    }
    body.push_back(0x0b);
    unsignedLEB(out, body.size());
    out.insert(out.end(), body.begin(), body.end());
}

// The functions' hints with each branch's offset from the start of its body (the local
// declarations), in the order of functions and offsets; empty without hints. The first function's
// index follows the imported ones.
static std::vector<uint8_t> branchHints(const std::vector<const FunctionBody*>& functions, uint32_t firstIndex)
{
    std::vector<uint8_t> out;
    uint32_t hinted = 0;
    for (auto* function : functions)
        hinted += !function->hints().empty();
    if (!hinted)
        return out;
    name(out, "metadata.code.branch_hint");
    unsignedLEB(out, hinted);
    for (uint32_t index = 0; index < functions.size(); ++index) {
        auto& hints = functions[index]->hints();
        if (hints.empty())
            continue;
        unsignedLEB(out, firstIndex + index);
        unsignedLEB(out, hints.size());
        uint32_t start = localDeclarations(*functions[index]).size();
        for (auto [offset, hint] : hints) {
            unsignedLEB(out, start + offset);
            unsignedLEB(out, 1);
            out.push_back(static_cast<uint8_t>(hint));
        }
    }
    return out;
}

size_t Module::hintCount() const
{
    size_t count = 0;
    for (auto& function : m_functions)
        count += function.body->hints().size();
    return count;
}

std::vector<uint8_t> Module::bytes() const
{
    std::vector<uint8_t> out { 0, 'a', 's', 'm', 1, 0, 0, 0 };

    std::vector<uint8_t> types;
    unsignedLEB(types, m_types.size());
    for (auto& type : m_types)
        types.insert(types.end(), type.begin(), type.end());
    section(out, 1, types);

    // env.memory: shared, 32 bit, at least 1 page, at most 4 GB; env.table: funcref, at least 1;
    // env.ctx: an immutable i32, global 0; then the functions of the runtime module
    std::vector<uint8_t> imports;
    unsignedLEB(imports, 2 + m_importsContext + m_imports.size());
    name(imports, "env");
    name(imports, "memory");
    imports.insert(imports.end(), { 0x02, 0x03, 0x01, 0x80, 0x80, 0x04 });
    name(imports, "env");
    name(imports, "table");
    imports.insert(imports.end(), { 0x01, 0x70, 0x00, 0x01 });
    if (m_importsContext) {
        name(imports, "env");
        name(imports, "ctx");
        imports.insert(imports.end(), { 0x03, static_cast<uint8_t>(ValueType::I32), 0x00 });
    }
    for (auto& [functionName, type] : m_imports) {
        name(imports, "rt");
        name(imports, functionName.c_str());
        imports.push_back(0x00);
        unsignedLEB(imports, type);
    }
    section(out, 2, imports);

    std::vector<uint8_t> functions;
    unsignedLEB(functions, m_functions.size());
    for (auto& function : m_functions)
        unsignedLEB(functions, function.type);
    section(out, 3, functions);

    uint32_t firstIndex = m_imports.size();
    std::vector<uint8_t> exports;
    size_t exported = 0;
    for (auto& function : m_functions)
        exported += !function.exportName.empty();
    unsignedLEB(exports, exported);
    for (size_t position = 0; position < m_functions.size(); ++position) {
        if (m_functions[position].exportName.empty())
            continue;
        name(exports, m_functions[position].exportName.c_str());
        exports.push_back(0x00);
        unsignedLEB(exports, firstIndex + position);
    }
    section(out, 7, exports);

    // Before the code section, which it describes
    std::vector<const FunctionBody*> functionBodies;
    for (auto& function : m_functions)
        functionBodies.push_back(function.body.get());
    if (auto hints = branchHints(functionBodies, firstIndex); !hints.empty())
        section(out, 0, hints);

    std::vector<uint8_t> code;
    unsignedLEB(code, functionBodies.size());
    for (auto* body : functionBodies)
        functionCode(code, *body, firstIndex);
    section(out, 10, code);

    // The name section (its function names), after the code section
    std::vector<uint8_t> names;
    size_t named = 0;
    for (auto* body : functionBodies)
        named += !body->name().empty();
    if (named) {
        std::vector<uint8_t> functionNames;
        unsignedLEB(functionNames, named);
        for (size_t position = 0; position < functionBodies.size(); ++position) {
            if (functionBodies[position]->name().empty())
                continue;
            unsignedLEB(functionNames, firstIndex + position);
            name(functionNames, functionBodies[position]->name().c_str());
        }
        name(names, "name");
        names.push_back(1);
        unsignedLEB(names, functionNames.size());
        names.insert(names.end(), functionNames.begin(), functionNames.end());
        section(out, 0, names);
    }
    return out;
}

} // namespace JSC::LLInt::WasmJIT
