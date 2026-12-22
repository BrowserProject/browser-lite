// Read-only files of the engine folder that load on first read (LazyFiles.cpp).
#pragma once

#include <optional>
#include <string>
#include <vector>
#include <wtf/Function.h>

namespace BrowserLite {

// Mounts the files of `index` (lines "<path> <size> [<group>]") at `mountPoint`, whose parent is created
// when missing (outside the read-only folders of the data package). A file loads from
// <engine folder>/<urlFolder>/<path> on its first read, which waits for it, and stays in memory.
// The first read of a file of a group starts fetching the other files of that group in parallel.
// Returns false when the mount failed.
bool mountLazyFiles(const char* mountPoint, const char* urlFolder, const char* index);

enum class LazyPriority { Normal, Low };

// Fetches files of the mounted indexes (paths in the engine folder) into memory in the background,
// so their first reads wait for no request, or only for the rest of it. Files in memory or on the
// way and unknown paths are left out, also files beyond 12 MB that no read took yet. Low: behind
// the other requests of the host. On any thread.
void fetchLazyFiles(const std::vector<std::string>& paths, LazyPriority);

// Like fetchLazyFiles for one file; done runs on the page main thread once its fetch ended, or at
// once when there was nothing to fetch. False for an unknown path (done never runs).
bool fetchLazyFile(const std::string& path, LazyPriority, Function<void()>&& done = nullptr);

// Like fetchLazyFiles for the files of group `name` of a mounted index, once; an unknown group
// does nothing.
void fetchLazyGroup(const char* name);

// Called on the thread of a read that is about to wait for a file of `mountPoint` (its path in
// the engine folder), before it waits; for example to start fetching what is needed next.
void setLazyMissHandler(const char* mountPoint, void (*handler)(const char* path));

// Reads on the engine thread of files in these folders of `mountPoint` (fonts only used as a
// fallback for characters) wait at most `budget` ms from the first such read that waits: the
// reads after that deadline do not wait at all, they fail. A file that could not wait goes on
// loading; once every such file arrived, `arrived` runs on the engine thread (to look up the fonts
// again). A negative budget waits for every file. While `waitsFully` returns true the reads wait
// like the ones outside these folders (text whose result the page reads back at once).
void setLazyWaitLimit(const char* mountPoint, const std::vector<std::string>& folders, double budget, void (*arrived)(), bool (*waitsFully)() = nullptr);

// How many limited reads of `mountPoint` failed so far (the text went on without their file)
unsigned lazyReadsGivenUp(const char* mountPoint);

// The size of a file of the mounted indexes (path in the engine folder), none for an unknown path
std::optional<size_t> lazyFileSize(const std::string& path);

// The paths of a list file of the data package (one per line, # starts a comment line), like
// /usr/share/browser-lite/lazy-prefetch.txt; empty when it is missing
std::vector<std::string> readLazyFileList(const char* file);

} // namespace BrowserLite
