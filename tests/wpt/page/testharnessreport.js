// Takes the place of resources/testharnessreport.js of WPT: the results of every subtest go to the
// runner as one console message. No limit of its own, the runner ends the test (engine.mjs).
/* global add_completion_callback, setup */
(() => {
  if (window.top !== window) return;
  const url = location.href;
  setup({ output: false, explicit_timeout: true });
  add_completion_callback((tests, harness) => {
    const report = {
      url,
      status: harness.status,
      message: harness.message,
      tests: tests.map(({ name, status, message }) => [name, status, message]),
    };
    // Any character survives as an escape, also half of a surrogate pair
    const json = JSON.stringify(report).replace(
      /[^\x20-\x7e]/g,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    console.log(`WPT-REPORT ${json}`);
  });
})();
