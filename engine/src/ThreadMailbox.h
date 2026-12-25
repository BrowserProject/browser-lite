// The mailbox of a thread whose event loop does not run (ThreadMailbox.cpp).
#pragma once

namespace BrowserLite {

// Before a nested event loop, for a task that did not begin with blTurnBegins (thread-mailbox.js): the
// loop waits where senders look when the mailbox is closed
void closeMailbox();

// Runs what other threads sent to this one
void checkMail();

// Returns when another thread sent something since the last checkMail(), at the latest after `milliseconds`
void waitForMail(double milliseconds);

} // namespace BrowserLite
