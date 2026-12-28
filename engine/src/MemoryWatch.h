// Watches the engine's WASM memory: releases caches as malloc grows, finds
// out at runtime how far the memory can grow and reports memory pressure in
// time (MemoryWatch.cpp).
#pragma once

namespace BrowserLite {

// After every work item on the engine thread; cheap unless malloc grew by 32 MB. A release that
// is due runs as a task of its own ("memory release" in the debug log's steps), right here only
// when memory is short.
// Inside a dialog's nested event loop (script of the page waits below) caches
// are not released, the reserve and the pressure report still work.
enum class ReleaseCaches : bool { No, Yes };
void checkMemory(ReleaseCaches = ReleaseCaches::Yes);

// On any thread: the memory is near its limit or the malloc area above
// BL_MEMORY_PRESSURE_MB, so work that only saves time later should not take more
bool memoryIsShort();

// A main frame committed a document. Drop strong references to cached bytecode
// and let the next load reuse live blocks in the same HTTP cache partition.
void pageLeft();

// Drops unused keys from the previous page.
void pageLoadEnded();

// A view closed. Drop the code cache. A full GC collects what its pages left once no view closed for
// a moment and the user does not work in a visible view. JSC itself learns of the garbage only at
// its next full collection, which a big heap without allocations reached only after minutes.
void viewClosed();

} // namespace BrowserLite
