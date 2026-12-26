// Compares the frame of complex-text.html box by box with the same page in Chromium
// (pages/complex-text.png): the marks, dots and vowel signs of a script lie where its font puts
// them (patches 0240 and 0243), vertical Japanese and Chinese text has the glyphs of its font for it
// (patch 0302). Emphasis marks stay in one line (patch 0242).
//   node tests/engine/check-complex-text.mjs <frame.ppm>   (run by pages-test.mjs)
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { decodePNG } from '../lib/png.mjs';
import { near, readFrame, reporter } from './frame.mjs';

const frame = readFrame(process.argv[2]);
const reference = decodePNG(
  readFileSync(path.join(import.meta.dirname, 'pages', 'complex-text.png')),
);
const { expect, exitCode } = reporter();

/** How far the darkest channel of a pixel is from white. */
const ink = ({ pixel }, x, y) => 255 - Math.min(...pixel(x, y));

/**
 * Part of the ink of box [x, y, width, height] in a that b, moved by [dx, dy], has nowhere within
 * one pixel.
 */
function missing(a, b, [left, top, width, height], [dx, dy]) {
  let all = 0;
  let lost = 0;
  for (let y = top + 3; y < top + height - 3; y++) {
    for (let x = left + 3; x < left + width - 3; x++) {
      if (ink(a, x, y) < 128) continue;
      all++;
      let found = false;
      for (let i = 0; i < 9 && !found; i++)
        found = ink(b, x - dx - 1 + (i % 3), y - dy - 1 + Math.floor(i / 3)) >= 48;
      if (!found) lost++;
    }
  }
  return all ? lost / all : 1;
}

const LINES = [
  'Arabic',
  'Arabic with vowel signs',
  'Persian',
  'Urdu',
  'Hebrew with points',
  'Devanagari',
  'Bengali',
  'Thai',
  'Lao',
  'Khmer',
  'Myanmar',
  'Latin letters with combining accents',
  'justified Arabic',
  'Hebrew with letter-spacing',
  'underline that skips ink',
  'text shadow',
  'text stroke',
  'selected text',
  'Arabic in a line of Latin text',
  'accents higher than the line in a layer of their own',
  'text of a canvas',
  'stroked text of a canvas',
];
const VERTICAL = ['Arabic', 'Hebrew', 'Thai', 'Devanagari', 'vertical-lr', 'sideways-lr'];
const UPRIGHT = [
  'Japanese',
  'Japanese with combining marks',
  'simplified Chinese',
  'traditional Chinese',
];
// Upright letters stand this far from their place in Chromium, all alike (docs/status.md): 2 px beside
// it and 4 px further along the line at 30 px
const UPRIGHT_OFFSET = [2, 4];
const BOXES = [
  ...LINES.map((name, i) => [name, [(i % 2) * 400, Math.floor(i / 2) * 64, 400, 64], [0, 1]]),
  ...VERTICAL.map((name, i) => [`vertical: ${name}`, [i * 80, 704, 80, 320], [1, 0]]),
  ...UPRIGHT.map((name, i) => [
    `vertical: ${name}`,
    [(VERTICAL.length + i) * 80, 704, 80, 320],
    [1, 0],
    UPRIGHT_OFFSET,
  ]),
];
for (const [name, box, [x, y], [left, top] = [0, 0]] of BOXES) {
  // A line as a whole may lie up to 2 px off (one here, one in missing()): Chromium on Linux takes
  // a pixel from the ascent of some fonts, and the browsers round half a pixel differently
  const [{ extra, lost, shift }] = [0, 1, -1]
    .map((shift) => ({
      shift,
      extra: missing(frame, reference, box, [left + shift * x, top + shift * y]),
      lost: missing(reference, frame, box, [-left - shift * x, -top - shift * y]),
    }))
    .sort((a, b) => a.extra + a.lost - b.extra - b.lost);
  const percent = (part) => `${(100 * part).toFixed(1)} %`;
  expect(
    `${name}: like Chromium`,
    extra < 0.02 && lost < 0.02,
    `${percent(extra)} of its ink is not in Chromium, ${percent(lost)} is missing, line ${shift} px off`,
  );
}

// The text is black, the emphasis marks above it are red
const isRed = (x, y) => near(frame.pixel(x, y), [255, 0, 0], 100);
for (const [name, left, letters] of [
  ['Arabic', 0, 9],
  ['Latin', 400, 3],
]) {
  const rows = [];
  for (let y = 1025; y < 1119; y++)
    if (Array.from({ length: 380 }, (_, x) => isRed(left + x, y)).some(Boolean)) rows.push(y);
  const height = rows.length ? rows.at(-1) - rows[0] + 1 : 0;
  expect(`emphasis marks of ${name} text in one line`, height > 3 && height < 16, `${height} px`);
  // At half height the outline of a box (a missing glyph) would show two parts more
  const y = rows[Math.floor(rows.length / 2)] ?? 1025;
  const line = Array.from({ length: 380 }, (_, x) => (isRed(left + x, y) ? 'x' : ' ')).join('');
  const widths = line
    .split(/ +/)
    .map((run) => run.length)
    .filter(Boolean);
  expect(
    'one mark per letter, none for spaces and dots',
    widths.length === letters && Math.max(...widths) - Math.min(...widths) <= 1,
    `widths ${widths.join(', ')}`,
  );
}

process.exit(exitCode());
