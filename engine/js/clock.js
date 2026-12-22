// The monotonic clock of the engine (--js-library): WebCore, curl and JSC read it thousands of
// times while a page loads. Emscripten adds performance.timeOrigin (threads start at different
// times), an accessor that costs as much as performance.now() itself; it never changes in a
// thread, so it is read once.
addToLibrary({
  $blTimeOrigin: 'performance.timeOrigin',
  emscripten_get_now__deps: ['$blTimeOrigin'],
  emscripten_get_now: () => blTimeOrigin + performance.now(),
});
