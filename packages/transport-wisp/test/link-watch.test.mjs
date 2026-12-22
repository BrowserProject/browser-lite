// When a silent link is asked and dropped (link-watch.ts), on a clock of the test: also with
// timers that fire late, as in a hidden tab (once a minute) or after the page was suspended.
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { LinkWatch } from '../dist/link-watch.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const native = { setTimeout, clearTimeout, now: Date.now };
let now;
let timers;
let fired;

beforeEach(() => {
  now = 1e12;
  timers = new Map();
  fired = 0;
  let id = 0;
  globalThis.setTimeout = (run, ms) => {
    timers.set(++id, { run, due: now + ms });
    return id;
  };
  globalThis.clearTimeout = (timer) => timers.delete(timer);
  Date.now = () => now;
});

afterEach(() => {
  Object.assign(globalThis, { setTimeout: native.setTimeout, clearTimeout: native.clearTimeout });
  Date.now = native.now;
});

/** Lets `ms` pass in steps of a second; timers only fire at multiples of `throttle`. */
function pass(ms, { everySecond, throttle = SECOND } = {}) {
  for (const end = now + ms; now < end; ) {
    now += SECOND;
    everySecond?.(now / SECOND);
    if (now % throttle) continue;
    for (const [id, timer] of [...timers])
      if (timer.due <= now && timers.delete(id)) {
        fired++;
        timer.run();
      }
  }
}

/** A link with an open stream that hands everything to the network at once. */
function openLink({ answers = false } = {}) {
  const link = {
    streams: 1,
    sent: 0,
    waiting: 0,
    questions: 0,
    dropped: 0,
    active: () => link.streams > 0,
    drained: () => link.sent - link.waiting,
    buffered: () => link.waiting,
    ask: () => {
      link.questions++;
      if (answers) link.answer = true;
    },
    drop: () => {
      link.dropped = now;
      watch.stop();
    },
  };
  const watch = new LinkWatch(link);
  watch.start();
  return { link, watch };
}

test('silence in the middle of a download ends the link within 15 s', () => {
  const { link, watch } = openLink();
  pass(MINUTE, { everySecond: () => watch.heard() });
  assert.equal(link.questions, 0, 'no question while data arrives');
  const frozen = now;
  pass(20 * SECOND);
  assert.equal(link.questions, 1);
  assert.equal(link.dropped - frozen, 15 * SECOND);
});

test('an answered question keeps the link', () => {
  const { link, watch } = openLink({ answers: true });
  pass(5 * MINUTE, {
    everySecond: () => {
      if (link.answer) watch.heard();
      link.answer = false;
    },
  });
  assert.ok(link.questions > 20, `asked ${link.questions} times`);
  assert.equal(link.dropped, 0);
});

test('a healthy link of a hidden tab, whose timers fire once a minute, stays', () => {
  const { link, watch } = openLink();
  // The keepalive of the relay, every 3 s; messages are not throttled
  const everySecond = (second) => second % 3 || watch.heard();
  pass(10 * MINUTE, { everySecond, throttle: MINUTE });
  assert.equal(link.dropped, 0);
  assert.equal(link.questions, 0);
});

test('a dead link of a hidden tab ends after a few minutes', () => {
  const { link } = openLink();
  pass(5 * MINUTE, { throttle: MINUTE });
  assert.ok(link.dropped > 0);
});

test('after a suspension the answer that waits behind the timer counts', () => {
  const { link, watch } = openLink();
  pass(11 * SECOND);
  assert.equal(link.questions, 1);
  // The page sleeps; the overdue timer runs before the messages that arrived meanwhile
  now += 10 * MINUTE;
  pass(SECOND);
  assert.equal(link.dropped, 0);
  watch.heard();
  pass(5 * SECOND);
  assert.equal(link.dropped, 0);
});

test('an idle link has no timer', () => {
  const { link, watch } = openLink();
  link.streams = 0;
  watch.heard();
  pass(MINUTE);
  assert.equal(timers.size, 0);
  assert.equal(link.questions, 0);
});

test('packets arm no timers: a busy download wakes the page once per interval', () => {
  const { watch } = openLink();
  pass(MINUTE, {
    everySecond: () => {
      for (let i = 0; i < 100; i++) watch.heard();
    },
  });
  assert.ok(fired <= 7, `${fired} timers in a minute`);
});

test('an upload that drains lives, one that stalls for 10 s is dead', () => {
  const { link, watch } = openLink();
  link.sent = link.waiting = 30;
  watch.start();
  pass(29 * SECOND, { everySecond: () => link.waiting-- });
  assert.equal(link.questions + link.dropped, 0);
  const stalled = now;
  pass(25 * SECOND);
  assert.ok(link.dropped > stalled && link.dropped - stalled <= 20 * SECOND);
  assert.equal(link.questions, 0, 'a question would wait behind the upload');
});
