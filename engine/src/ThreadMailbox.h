// The mailbox of a thread whose event loop does not run (ThreadMailbox.cpp).
#pragma once

namespace BrowserLite {

// Runs what other threads sent to this one
void checkMail();

// Returns when another thread sent something since the last checkMail(), at the latest after `milliseconds`
void waitForMail(double milliseconds);

} // namespace BrowserLite
