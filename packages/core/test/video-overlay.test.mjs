// The box of a host <video> behind the hole of a view (#900): a device pixel larger where the hole
// is slanted, whatever the matrix, and never moved.
import assert from 'node:assert/strict';
import test from 'node:test';
import { videoBox } from '../dist/services/video-overlay.js';

const RECT = [10, 20, 160, 90];

// How far a box reaches over RECT at each side, in device pixels across the edge
function outsets([a, b, c, d], [x, y, width, height]) {
  const area = Math.abs(a * d - b * c);
  const across = area / Math.hypot(c, d);
  const down = area / Math.hypot(a, b);
  return [
    (RECT[0] - x) * across,
    (RECT[1] - y) * down,
    (x + width - RECT[0] - RECT[2]) * across,
    (y + height - RECT[1] - RECT[3]) * down,
  ];
}

function turned(degrees, scale = 1) {
  const angle = (degrees * Math.PI) / 180;
  const [cos, sin] = [Math.cos(angle) * scale, Math.sin(angle) * scale];
  return [cos, sin, -sin, cos, 7, 9];
}

test('a video parallel to the pixels has the size of its hole', () => {
  for (const matrix of [
    [1, 0, 0, 1, 7, 9],
    [2.625, 0, 0, -1.5, 7, 9],
    [0, 2, -2, 0, 7, 9],
  ])
    assert.deepEqual(videoBox(matrix, RECT), RECT);
});

test('a slanted video reaches a device pixel further at each side', () => {
  const skewed = [1, 0, Math.tan(Math.PI / 6), 1, 7, 9];
  const mirrored = [-1.2, 0.4, 0.3, 2, 7, 9];
  for (const matrix of [turned(10), turned(-100, 2.5), turned(45, 0.25), skewed, mirrored])
    for (const outset of outsets(matrix, videoBox(matrix, RECT)))
      assert.ok(Math.abs(outset - 1) < 1e-9, `${outset} pixels`);
});

test('a video turned edge-on keeps its size', () => {
  assert.deepEqual(videoBox([1, 1, 1, 1, 7, 9], RECT), RECT);
});
