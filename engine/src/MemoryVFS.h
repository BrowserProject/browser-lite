// SQLite databases under /data in WASM memory (see MemoryVFS.cpp).
#pragma once

#include <cstdint>
#include <span>
#include <wtf/Forward.h>
#include <wtf/MonotonicTime.h>
#include <wtf/Seconds.h>

namespace BrowserLite {

// Call before the first database is opened: becomes the default VFS
void registerMemoryVFS();

// Writes changed databases to the file system now (all that are not in the
// middle of a write transaction), on the storage thread. From any thread, does
// not wait.
void flushMemoryVFS();

// Main thread of the host (pagehide): let the storage thread write and wait at
// most timeout for it. false: not finished in time
bool flushMemoryVFSAndWait(Seconds timeout);

// Main thread of the host, when the page is left. All of these take until the deadline at most.
//
// No commit waits for the disk from now on. false: not reached
bool stopWaitingForDisk(MonotonicTime deadline);
// Gives keep the commits that are not on disk yet, for restoreCommits at the next start. keep returns
// false when it has no room for them, then it gets fewer. false: not all are kept
bool keepUnsavedCommits(bool (*keep)(std::span<const uint8_t>), MonotonicTime deadline);
// Lets the thread of the commit logs append the commits and waits for it. false: not finished
bool logCommitsAndWait(Seconds timeout);

// At the start, before the first database opens: puts what keepUnsavedCommits gave into the logs, on
// their thread; a database opens after its own. Gives keep there what could not be written, for the
// next start, or nothing
void restoreCommits(std::span<const uint8_t>, void (*keep)(std::span<const uint8_t>));

// Space used by the files directly in directory (without subfolders): open
// databases as they are in memory (with WAL), everything else on disk. For
// databases only the used pages count, not the free ones.
uint64_t memoryVFSDirectorySize(const String& directory);

} // namespace BrowserLite
