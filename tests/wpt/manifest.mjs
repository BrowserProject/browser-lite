// The testharness.js tests of a WPT checkout, from the manifest that WPT's own tools make.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PORTS } from './server.mjs';

const HTTPS_FLAGS = ['https', 'serviceworker', 'serviceworker-module'];

/** The address of a test, with the server its file name asks for. */
function address(test) {
  const flags = path.posix.basename(test.split(/[?#]/)[0]).split('.').slice(1, -1);
  const host = `${flags.includes('www') ? 'www.' : ''}web-platform.test`;
  if (flags.includes('h2')) return `https://${host}:${PORTS.h2[0]}${test}`;
  if (HTTPS_FLAGS.some((flag) => flags.includes(flag)))
    return `https://${host}:${PORTS.https[0]}${test}`;
  return `http://${host}:${PORTS.http[0]}${test}`;
}

/**
 * Tests below paths ('dom', 'css/selectors', 'dom/nodes/Node-cloneNode.html', also a test with
 * its variant), in the order of the manifest: { test (its path, the name in the results), url,
 * long (60 instead of 10 s) }.
 */
export function listTests(wpt, paths) {
  const { items } = JSON.parse(readFileSync(path.join(wpt, 'MANIFEST.json'), 'utf8'));
  const wanted = paths.map((name) => name.replace(/^\/|\/$/g, ''));
  const tests = [];
  const walk = (node, file) => {
    if (!Array.isArray(node)) {
      for (const [name, child] of Object.entries(node))
        walk(child, file ? `${file}/${name}` : name);
      return;
    }
    const [, ...urls] = node;
    for (const [url, extras] of urls) {
      const test = `/${url ?? file}`;
      const chosen = wanted.some(
        (name) => file === name || file.startsWith(`${name}/`) || test === `/${name}`,
      );
      if (chosen) tests.push({ test, url: address(test), long: extras.timeout === 'long' });
    }
  };
  walk(items.testharness, '');
  return tests;
}
