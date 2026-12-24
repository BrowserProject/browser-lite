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
// The first read of a file of a group starts fetching the other files of that group in parallel. A
// read fails after 8 s, or when the request fails: the file is then fetched again in the
// background, and the reads until then fail at once.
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

// Reads on the engine thread of files of `mountPoint` (fonts, which a text can go on without) wait
// at most `budget` ms from the first such read that waits: the reads after that deadline fail. A
// file they went on without goes on loading, also again after a failed request; once it is there
// (and the others, or a second later without those), `arrived` runs on the engine thread to look up
// the fonts again. While `waitsFully` returns true the reads wait like the ones without a limit
// (text whose result the page reads back at once), and so do the reads of other threads: at most
// 8 s, and after one that waited so long for nothing no read of the mount waits before a file
// arrives. A negative budget sets no limit.
void setLazyWaitLimit(const char* mountPoint, double budget, void (*arrived)(), bool (*waitsFully)() = nullptr);

// How many limited reads of `mountPoint` failed so far because their file was still on the way
// (engine thread)
unsigned lazyReadsGivenUp(const char* mountPoint);

// How many files of `mountPoint` arrived so far after a read had failed without them (any thread)
unsigned lateLazyArrivals(const char* mountPoint);

// How many reads of lazy files failed so far on this thread
unsigned failedLazyReads();

// Whether a file (its path at the mount point) is loading, for text that stays blank until then: if
// it cannot be loaded, `arrived` of setLazyWaitLimit runs as well
bool lazyFileIsOnTheWay(const char* path);

// The size of a file of the mounted indexes (path in the engine folder), none for an unknown path
std::optional<size_t> lazyFileSize(const std::string& path);

// The paths of a list file of the data package (one per line, # starts a comment line), like
// /usr/share/browser-lite/lazy-prefetch.txt; empty when it is missing
std::vector<std::string> readLazyFileList(const char* file);

} // namespace BrowserLite
