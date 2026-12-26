// The garbage of the threads in WebKit hosts. WebKit collects the garbage of a web worker once the
// worker has allocated about as much as it holds, and it counts the whole engine memory as held by
// each worker, once for the memory and once for its buffer. So each thread kept the events and
// promises of its messages until they took hundreds of megabytes: ten workers of a page that
// exchange messages made the browser grow by 20 to 350 MB in a second.
//
// Nothing in the web platform asks for a collection, but a resizable buffer that grows counts as
// allocated by its size. A small one that grows again and again reports any amount:
// - blCountTurns, called at the end of each turn of a thread's event loop (thread-mailbox.js), reports
//   a quarter of the engine memory in 1024 turns, a little each BL_TURNS_PER_REPORT. So a thread
//   collects after 4000 to 16000 turns, whatever size the memory has. A worker whose thread ended counts
//   BL_TURNS_OF_AN_END, as such a thread leaves much more than a turn does: its compiled code and
//   what its page's worker took of the browser.
// - blStepCollection, called while a thread sleeps (engine/src/ThreadGarbage.cpp), reports next to
//   nothing: WebKit takes the next step of an open collection when a thread allocates.
// - blCollectEngine, called on the page main thread after the end of the engine (engine-pre.js), has
//   the engine itself collected: its memory and code, about 500 MB.
const BL_TURNS_PER_REPORT = 16;
const BL_TURNS_OF_AN_END = 4096;
// WebKit before Safari 27 fills what a buffer grows by with zeros: each thread keeps this much memory
// for good, and 256 MB of reports take 20 to 90 ms there, hence the small reports
const BL_LARGEST_STEP_BYTES = 1 << 20;
// Below 256 bytes WebKit does not look for a collection
const BL_SMALLEST_REPORT_BYTES = 1024;
let blTurns = 0;
let blReportBuffer = null;

function blReportAllocated(bytes) {
  try {
    blReportBuffer ??= new ArrayBuffer(0, { maxByteLength: BL_LARGEST_STEP_BYTES });
    for (; bytes > 0; bytes -= BL_LARGEST_STEP_BYTES) {
      blReportBuffer.resize(Math.min(bytes, BL_LARGEST_STEP_BYTES));
      blReportBuffer.resize(0);
    }
  } catch {
    // No resizable buffers (before Safari 16.4), or so little memory left that WebKit has collected
  }
}

function blCountTurns(count) {
  const before = Math.floor(blTurns / BL_TURNS_PER_REPORT);
  blTurns += count;
  const reports = Math.floor(blTurns / BL_TURNS_PER_REPORT) - before;
  if (reports) blReportAllocated((reports * wasmMemory.buffer.byteLength) / 256);
}

function blStepCollection() {
  blReportAllocated(BL_SMALLEST_REPORT_BYTES);
}

// WebKit collects what has lived for long only when it needs room. Nothing allocates on the page main
// thread after the end of the engine, least of all in the back-forward cache, where the engine stayed
// until the page went. A process has room for a few WebAssembly memories that are checked by the
// hardware (8, on iPhone and iPad 3), and WebKit makes a full collection when one more finds none.
// They take addresses, no memory, and the next collection frees them.
const BL_CHECKED_MEMORIES = 8;

function blCollectEngine() {
  const memories = [];
  try {
    while (memories.length <= BL_CHECKED_MEMORIES)
      memories.push(new WebAssembly.Memory({ initial: 1 }));
  } catch {
    // Not even a small one: WebKit has collected before it says so
  }
}
