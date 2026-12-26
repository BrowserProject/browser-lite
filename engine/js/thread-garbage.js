// The garbage of the threads in WebKit hosts. WebKit collects the garbage of a web worker once the
// worker has allocated about as much as it holds, and it counts the whole engine memory as held by
// each worker, once for the memory and once for its buffer. So each thread kept the events and
// promises of its messages until they took hundreds of megabytes: ten workers of a page that
// exchange messages made the browser grow by 20 to 350 MB in a second.
//
// Nothing in the web platform asks for a collection, but a resizable buffer that grows counts as
// allocated, by its size and without memory behind it: WebKit maps fresh pages, which nobody touches.
// - blCountTurns, called at the end of each turn of a thread's event loop (thread-mailbox.js), reports
//   a quarter of the engine memory each BL_TURNS_PER_REPORT turns. So a thread collects after 4000 to
//   16000 turns, whatever size the memory has. A worker whose thread ended counts BL_TURNS_OF_AN_END,
//   as such a thread leaves much more than a turn does: its compiled code and what its page's worker
//   took of the browser.
// - blStepCollection, called while a thread sleeps (engine/src/ThreadGarbage.cpp), reports next to
//   nothing: WebKit takes the next step of an open collection when a thread allocates.
const BL_TURNS_PER_REPORT = 1024;
const BL_TURNS_OF_AN_END = 4096;
// More costs as much time as less, but each thread reserves so much address space, which is scarce on
// iPhone and iPad
const BL_REPORT_STEP_BYTES = 32 << 20;
// Below 256 bytes WebKit does not look for a collection
const BL_SMALLEST_REPORT_BYTES = 1024;
let blTurns = 0;
let blReportBuffer = null;

function blReportAllocated(bytes, step) {
  try {
    blReportBuffer ??= new ArrayBuffer(0, { maxByteLength: BL_REPORT_STEP_BYTES });
    for (; bytes > 0; bytes -= step) {
      blReportBuffer.resize(step);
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
  if (reports)
    blReportAllocated((reports * wasmMemory.buffer.byteLength) / 4, BL_REPORT_STEP_BYTES);
}

function blStepCollection() {
  blReportAllocated(BL_SMALLEST_REPORT_BYTES, BL_SMALLEST_REPORT_BYTES);
}
