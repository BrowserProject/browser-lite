/*
 * Machine stack of another thread for Safari, which adds no stacks to a thread that has used up its
 * own (LentStack.cpp).
 */
#pragma once

namespace JSC {

// Calls the function on the machine stack of a lending thread while this one waits. Returns false
// without calling it when no thread can lend one, or only the last ones and they are not wanted.
bool callOnLentMachineStack(void (*)(void*), void*, bool takesTheLastOnes);

} // namespace JSC
