// Renders complex-text.html in plain Chromium with the engine's font files and stores
// pages/complex-text.png, the reference of check-complex-text.mjs. To run by hand after a change of
// the page or of the fonts:
//   node tests/engine/complex-text-reference.mjs [engine-dir]
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const here = import.meta.dirname;
const root = path.resolve(here, '..', '..');
const engine = path.resolve(process.argv[2] || path.join(root, 'build', 'webcore', 'bin'));
const scripts = path.join(engine, 'lazy', 'fonts', 'scripts');
const fontFace = (family, file) =>
  `@font-face { font-family: '${family}'; src: url('${pathToFileURL(file)}'); }`;
const fonts = readdirSync(scripts)
  .map((file) => [/^NotoSans(\w+)-Regular\.ttf$/.exec(file)?.[1], file])
  .filter(([script]) => script)
  .map(([script, file]) => fontFace(`Noto Sans ${script}`, path.join(scripts, file)));
fonts.push(
  fontFace(
    'Noto Sans',
    path.join(root, 'sysroot', 'runtime', 'usr', 'share', 'fonts', 'noto', 'NotoSans-Regular.ttf'),
  ),
);

const folder = mkdtempSync(path.join(tmpdir(), 'complex-text-'));
const file = path.join(folder, 'page.html');
const page = readFileSync(path.join(here, 'pages', 'complex-text.html'), 'utf8');
writeFileSync(file, page.replace('<style>', `<style>${fonts.join('\n')}`));

// Gray antialiasing without hinting, like the engine
const browser = await chromium.launch({
  args: ['--font-render-hinting=none', '--disable-lcd-text'],
});
const tab = await browser.newPage({ viewport: { width: 800, height: 1124 } });
const done = new Promise((resolve) => {
  tab.on('console', (message) => message.text().includes('COMPLEXTEXT done') && resolve());
});
await tab.goto(String(pathToFileURL(file)));
await done;
await tab.screenshot({ path: path.join(here, 'pages', 'complex-text.png') });
await browser.close();
rmSync(folder, { recursive: true });
