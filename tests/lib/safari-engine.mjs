// The engine as it runs in Safari and the browsers of iPhone and iPad, for any browser.
import fs from 'node:fs';
import path from 'node:path';
import { engineDir } from './env.mjs';
import { tempDir } from './processes.mjs';
import { check } from './report.mjs';

/**
 * An engine folder whose engine takes every host for WebKit (`blWebKitHost` in engine-pre.js), for
 * startStack. `before` is a function that runs before the engine in the page and its workers. The
 * whole engine is changed on the disk: threads ask the page main thread for what only Safari needs,
 * and with page.route Firefox loads workers up to 30 s late.
 */
export function engineForSafari(before = null) {
  const engine = tempDir('safari-engine');
  for (const name of fs.readdirSync(engineDir))
    if (!name.startsWith('engine.js'))
      fs.symlinkSync(path.join(engineDir, name), path.join(engine, name));
  const original = fs.readFileSync(path.join(engineDir, 'engine.js'), 'utf8');
  const forSafari = original.replace(/var blWebKitHost ?=/, '$&true||');
  check('the engine takes the host for Safari', forSafari !== original);
  fs.writeFileSync(
    path.join(engine, 'engine.js'),
    before ? `(${before})();\n${forSafari}` : forSafari,
  );
  return engine;
}
