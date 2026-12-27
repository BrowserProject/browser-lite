// wptserve of a WPT checkout (checkout.sh), with the page scripts of this runner (page/) in the
// places WPT keeps for them.
import { copyFileSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startProcess, tempDir } from '../lib/index.mjs';

const pageScripts = path.join(path.dirname(fileURLToPath(import.meta.url)), 'page');

/** Ports of every server; WPT itself leaves most of them to chance. */
export const PORTS = {
  http: [8000, 8001],
  'http-local': [8002],
  'http-public': [8003],
  https: [8443, 8444],
  'https-local': [8445],
  'https-public': [8446],
  h2: [9000],
  ws: [8666],
  wss: [8667],
};

/** The certificate authority of the checkout's pregenerated certificates (PEM). */
export const certificateAuthority = (wpt) =>
  readFileSync(path.join(wpt, 'tools', 'certs', 'cacert.pem'), 'utf8');

/**
 * Starts wptserve, which ends with this process. container.sh makes the names known and the Python
 * environment it needs.
 */
export async function startServer(wpt) {
  for (const name of readdirSync(pageScripts)) {
    // Renamed into place: another run may serve the same checkout
    const temporary = path.join(wpt, 'resources', `.${name}.${process.pid}`);
    copyFileSync(path.join(pageScripts, name), temporary);
    renameSync(temporary, path.join(wpt, 'resources', name));
  }
  const python = process.env.WPT_VENV ? ['--venv', process.env.WPT_VENV, '--skip-venv-setup'] : [];
  const config = path.join(tempDir('wpt'), 'config.json');
  writeFileSync(config, JSON.stringify({ ports: PORTS }));
  // The server for wss comes last
  await startProcess('wptserve', 'python3', ['-u', 'wpt', ...python, 'serve', '--config', config], {
    cwd: wpt,
    ready: /wss on port \d+\] INFO - Listen on/,
  });
}
