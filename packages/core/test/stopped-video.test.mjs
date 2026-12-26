// A host <video> that stopped on an earlier frame than the one of its time (Chromium under load).
import assert from 'node:assert/strict';
import test from 'node:test';
import { StoppedVideo } from '../dist/services/stopped-video.js';

function setup(t, visibilityState = 'visible') {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  globalThis.document = { visibilityState };
  t.after(() => {
    delete globalThis.document;
  });
  const seeks = [];
  const video = {
    paused: true,
    ended: false,
    seeking: false,
    duration: 2,
    seekable: { length: 1, end: () => video.duration },
    time: 0,
    get currentTime() {
      return this.time;
    },
    set currentTime(time) {
      seeks.push(time);
    },
  };
  let settled = 0;
  const stopped = new StoppedVideo(video, () => settled++);
  const stop = (time, ended = false) => {
    Object.assign(video, { time, ended });
    stopped.stopped();
    t.mock.timers.tick(200);
  };
  return { video, stopped, seeks, stop, settled: () => settled };
}

test('stopped video: at the end the last frame is brought by a seek the engine does not see', (t) => {
  const { video, stopped, seeks, stop, settled } = setup(t);
  for (const time of [0, 0.04, 0.08]) stopped.presented(time);
  stop(2, true);
  assert.deepEqual(seeks, [1.999]);
  assert.equal(settled(), 1);
  assert.equal(stopped.report('seeking'), null);
  assert.equal(stopped.report('waiting'), null);
  assert.equal(stopped.report('seeked'), null);
  assert.deepEqual(seeks, [1.999, 2]);
  assert.equal(stopped.report('seeking'), null);
  assert.equal(stopped.report('seeked'), 'timeupdate');
  assert.equal(stopped.report('timeupdate'), 'timeupdate');
  stop(2, true);
  assert.equal(seeks.length, 2, 'once per stop');
  video.paused = false;
  stopped.presented(1.96);
  video.paused = true;
  stop(2, true);
  assert.equal(seeks.length, 2, 'the last frame is shown');
});

test('stopped video: a pause may lie a little behind, not a second', (t) => {
  const { stopped, seeks, stop } = setup(t);
  for (const time of [0, 0.02, 0.04]) stopped.presented(time);
  stop(0.1);
  assert.equal(seeks.length, 0);
  stop(1);
  assert.deepEqual(seeks, [1]);
});

test('stopped video: long frames, live streams and hidden pages stay as they are', (t) => {
  const { video, stopped, seeks, stop } = setup(t);
  stop(2, true);
  stopped.presented(0);
  stopped.presented(1);
  stop(2, true);
  assert.equal(seeks.length, 0);
  video.duration = Infinity;
  stop(9);
  video.duration = 9;
  document.visibilityState = 'hidden';
  stop(9, true);
  assert.equal(seeks.length, 0);
});

test('stopped video: a file that cannot seek keeps its picture', (t) => {
  const { video, stopped, seeks, stop } = setup(t);
  for (const time of [0, 0.04]) stopped.presented(time);
  // Chromium with a server that knows no ranges
  video.seekable = { length: 1, end: () => 0 };
  stop(2, true);
  stop(1);
  video.seekable = { length: 0 };
  stop(1);
  assert.equal(seeks.length, 0);
});

test('stopped video: a seek of the page keeps its events', (t) => {
  const { stopped, stop } = setup(t);
  stopped.presented(0);
  stop(2, true);
  stopped.pageSeeks();
  assert.equal(stopped.report('seeked'), 'seeked');
});
