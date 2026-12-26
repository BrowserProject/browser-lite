// The native tests of the engine, one program (wtf-tests.cpp has its main)
#pragma once

// Prints "ok <name>" or "FAIL <name>: <reason>"
void report(const char* name, bool ok, const char* reason);

void commitLogTests();

// skia-tests.cpp
bool fillsStayInsideTheirPath();
bool widePathsAreDrawn();
