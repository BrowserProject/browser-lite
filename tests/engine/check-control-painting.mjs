// Checks the frame of control-painting.html: focus rings follow border-radius (patch 0194), a page
// hides or replaces the clear button of a search field (patch 0195).
//   node tests/engine/check-control-painting.mjs <frame.ppm>   (run by pages-test.mjs)
import { near, readFrame, reporter } from './frame.mjs';

const { pixel } = readFrame(process.argv[2]);
const { expect, exitCode } = reporter();

/** Number of pixels of the box [x0, x1) x [y0, y1) that are not white. */
const painted = (x0, y0, x1, y1) => {
  let count = 0;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) if (!near(pixel(x, y), [255, 255, 255])) count++;
  return count;
};

const corner = (top) => painted(15, top - 5, 24, top + 4);
expect('no focus ring at the corner of a pill', corner(20) === 0, corner(20));
expect('focus ring at the side of a pill', painted(15, 38, 20, 42) > 0);
expect('focus ring at the corner of a box', corner(90) > 0, corner(90));

// The button is 16 px at the end of the field, inside its border and padding
const button = (top) => painted(158, top + 3, 176, top + 21);
expect('clear button', button(160) > 40, button(160));
expect('clear button with appearance: none', button(200) === 0, button(200));
expect("a page's own clear button", near(pixel(167, 252), [255, 0, 0]), pixel(167, 252));
const start = painted(24, 283, 42, 301);
expect('clear button of a right-to-left field', start > 40, start);

process.exit(exitCode());
