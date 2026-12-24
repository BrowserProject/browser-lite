// Preloaded into the jsc shell (node --import) by jit-stack-probe.mjs: writes a line for every
// probe of the machine stack that the JIT makes (engine/jit/MachineStack.cpp), by a frame or by
// the recursion. BL_TEST_SAFARI=1: the engine takes the host for Safari. BL_TEST_NO_ROOM=1: the
// JIT finds no room.
import { writeSync } from 'node:fs';

const { BL_TEST_SAFARI: safari, BL_TEST_NO_ROOM: noRoom } = process.env;
if (safari)
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent: 'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/604.1' },
  });

// The probes of JSC's recursion checks ask for less room
const RECURSION_CHECK_BYTES = 94 * 1024;
const logged = (kind, probe) => (argument) => {
  writeSync(1, `probe ${kind}\n`);
  if (noRoom) throw new RangeError();
  return probe(argument);
};
let stack;
Object.defineProperty(globalThis, 'blMachineStack', {
  get: () => stack,
  set(value) {
    stack = value;
    // The stack of Chromium: in a larger one, as Node has too, the recursion checks and the JIT ask
    // for the same room
    value.isLarge = false;
    const { recursion, makeFrame } = value;
    if (recursion) {
      const log = logged('recursion', recursion);
      value.recursion = (n) => (n * 313 > RECURSION_CHECK_BYTES + 313 ? log : recursion)(n);
    }
    if (makeFrame)
      value.makeFrame = (bytes) => {
        const frame = makeFrame(bytes);
        return bytes > RECURSION_CHECK_BYTES ? logged('frame', frame) : frame;
      };
  },
});
