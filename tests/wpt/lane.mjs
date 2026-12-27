/** Window of the tests, the one WPT's reftests and layout tests expect. */
export const VIEWPORT = { width: 800, height: 600 };

/** The promise, or an error after ms. */
export function within(promise, ms, what) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(what)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}
