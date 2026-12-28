// PointerEvent.getCoalescedEvents() of the pages (decisions 492 and 983): every trusted pointermove
// of a finger, a pen or the mouse lists the moves it stands for, at least itself (drawing apps like
// tldraw take their points only from there: a stroke with a finger was a dot), and all the moves the
// host browser joined into one event. A finger that rests while another one moves has no pointermove
// and keeps its own pressure and radius in touches. Other events have no list and no event has a
// prediction, as in Chromium.
//
//   node tests/core/coalesced-events-test.mjs [engine-dir]
import {
  check,
  collect,
  emulateTouchPoints,
  finish,
  launch,
  openHost,
  serve,
  startStack,
  timeLimit,
} from '../lib/index.mjs';

timeLimit();

// Each pointer event as "type pointer: x,y,pressure,width of the event / of each coalesced event"
const PAGE = `<!doctype html><title>Coalesced events</title><meta name="viewport" content="width=device-width">
<body style="margin:0;height:100vh;touch-action:none"><script>
let log = [];
addEventListener('touchend', (e) => {
  if (e.touches.length !== 1) return;
  const resting = e.touches[0];
  console.log('RESULT resting=' + [resting.webkitForce.toFixed(1), resting.webkitRadiusX, resting.webkitRadiusY]);
});
const point = (e) => [e.clientX, e.clientY, e.pressure.toFixed(1), Math.round(e.width)].join();
for (const type of ['pointerdown', 'pointermove', 'pointerup'])
  addEventListener(type, (e) => {
    const list = e.getCoalescedEvents();
    const wrong = [
      !e.isTrusted && 'not trusted',
      e.getPredictedEvents().length && 'predicted',
      list.some((move, i) => i && move.timeStamp < list[i - 1].timeStamp) && 'times',
      list.some((move) => move.type !== type || !move.isTrusted || move.bubbles || move.pointerId !== e.pointerId || move.buttons !== e.buttons) && 'unlike',
      list.length && list.at(-1).timeStamp > e.timeStamp && 'later',
    ].filter(Boolean);
    const span = list.length > 1 ? Math.round(e.timeStamp - list[0].timeStamp) + 'ms' : '';
    const movement = e.pointerType === 'mouse' && type === 'pointermove' ? ' moved ' + e.movementX + '=' + list.map((move) => move.movementX).join('+') : '';
    log.push(type.slice(7) + ' ' + (e.isPrimary ? 'first' : 'second') + ': ' + point(e) + ' / ' + list.map(point).join(' ') + (span && ' ' + span) + movement + (wrong.length ? ' WRONG ' + wrong : ''));
  });
const report = (name) => { console.log('RESULT ' + name + '=' + encodeURIComponent(log.join('\\n'))); log = []; };
</script>`;
const { url } = await serve((_, response) =>
  response.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE),
);

const stack = await startStack({ token: 'coalesced-token-0123456789abcdef' });
const browser = await launch();
const context = await browser.newContext({
  viewport: { width: 400, height: 600 },
  hasTouch: true,
});
await emulateTouchPoints(context);
const page = await context.newPage();
const results = collect(page);
await openHost(page, stack.app({ url }));
await page.waitForFunction(() => window.blTest.flags?.loaded);

// The events of the host for one gesture: [type, pointer id, pointer type, moves as [x, y, pressure, ms before
// the event, movementX]]; the last move is the event itself. Then what the page saw.
async function gesture(name, events) {
  await page.evaluate(
    ([name, events]) => {
      const canvas = [...document.querySelectorAll('canvas[data-bl-view]')].find(
        (c) => c.style.display !== 'none',
      );
      canvas.setPointerCapture = () => {};
      const { left, top } = canvas.getBoundingClientRect();
      for (const [type, pointerId, pointerType, moves] of events) {
        const make = ([x, y, pressure, , movementX = 0], more = {}) =>
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId,
            pointerType,
            clientX: left + x,
            clientY: top + y,
            pressure,
            width: 20,
            height: pressure ? 24 : 1,
            movementX,
            button: type === 'pointermove' ? -1 : 0,
            buttons: type === 'pointerup' ? 0 : 1,
            ...more,
          });
        const joined = moves.map((move) => make(move));
        const event = make(moves.at(-1), {
          coalescedEvents: moves.length > 1 ? joined : [],
          movementX: moves.reduce((sum, move) => sum + (move[4] ?? 0), 0),
        });
        joined.forEach((move, i) => {
          Object.defineProperty(move, 'timeStamp', { value: event.timeStamp - moves[i][3] });
        });
        canvas.dispatchEvent(event);
      }
      window.blTest.eval(`report('${name}')`);
    },
    [name, events],
  );
  const seen = decodeURIComponent((await results.wait(name, 20000)) ?? 'nothing');
  console.log(`${name}:\n   ${seen.replaceAll('\n', '\n   ')}`);
  return seen;
}

const finger = await gesture('finger', [
  ['pointerdown', 10, 'touch', [[50, 50, 0.5, 0]]],
  ['pointermove', 10, 'touch', [[80, 60, 0.5, 0]]],
  [
    'pointermove',
    10,
    'touch',
    [
      [90, 65, 0.6, 12],
      [100, 70, 0.7, 6],
      [110, 75, 0.8, 0],
    ],
  ],
  ['pointerup', 10, 'touch', [[110, 75, 0, 0]]],
]);
check(
  'a finger: a single move lists itself, joined moves are all there in order, with pressure and time',
  finger ===
    [
      'down first: 50,50,0.5,20 / ',
      'move first: 80,60,0.5,20 / 80,60,0.5,20',
      'move first: 110,75,0.8,20 / 90,65,0.6,20 100,70,0.7,20 110,75,0.8,20 12ms',
      'up first: 110,75,0.0,20 / ',
    ].join('\n'),
);

const two = await gesture('two', [
  ['pointerdown', 20, 'touch', [[50, 50, 0.5, 0]]],
  ['pointerdown', 21, 'touch', [[200, 200, 0.5, 0]]],
  [
    'pointermove',
    21,
    'touch',
    [
      [210, 210, 0.5, 4],
      [220, 220, 0.5, 0],
    ],
  ],
  ['pointermove', 20, 'touch', [[60, 60, 0.7, 0]]],
  ['pointerup', 21, 'touch', [[220, 220, 0, 0]]],
  ['pointerup', 20, 'touch', [[60, 60, 0, 0]]],
]);
check(
  'two fingers: each move belongs to the finger that moved, the other one has none',
  two ===
    [
      'down first: 50,50,0.5,20 / ',
      'down second: 200,200,0.5,20 / ',
      'move second: 220,220,0.5,20 / 210,210,0.5,20 220,220,0.5,20 4ms',
      'move first: 60,60,0.7,20 / 60,60,0.7,20',
      'up second: 220,220,0.0,20 / ',
      'up first: 60,60,0.0,20 / ',
    ].join('\n'),
);

check(
  'lifting one finger leaves the other at its last pressure and radius',
  (await results.wait('resting', 5000)) === '0.7,10,12',
  results.get('resting'),
);

for (const pointer of ['pen', 'mouse']) {
  const seen = await gesture(pointer, [
    ['pointerdown', 1, pointer, [[50, 300, 0.5, 0]]],
    [
      'pointermove',
      1,
      pointer,
      [
        [60, 310, 0.5, 8, 10],
        [70, 320, 0.5, 4, 10],
        [90, 330, 0.5, 0, 20],
      ],
    ],
    ['pointermove', 1, pointer, [[100, 340, 0.5, 0, 10]]],
    ['pointerup', 1, pointer, [[100, 340, 0, 0]]],
  ]);
  check(
    `a drag of a ${pointer}: joined moves are all there, their movements add up`,
    seen ===
      [
        'down first: 50,300,0.5,1 / ',
        'move first: 90,330,0.5,1 / 60,310,0.5,1 70,320,0.5,1 90,330,0.5,1 8ms moved 40=10+10+20',
        'move first: 100,340,0.5,1 / 100,340,0.5,1 moved 10=10',
        'up first: 100,340,0.0,1 / ',
      ].join('\n'),
  );
}

await browser.close();
finish();
