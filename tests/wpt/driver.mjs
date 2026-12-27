// Input for testdriver.js tests: performs the commands of page/testdriver-vendor.js with mouse and
// keyboard of Playwright, which reach the native browser directly and the engine through its host page.
import { setTimeout as sleep } from 'node:timers/promises';

// Keys of WebDriver (https://w3c.github.io/webdriver/#keyboard-actions) by Playwright's name
const KEYS = {
  '\uE003': 'Backspace',
  '\uE004': 'Tab',
  '\uE006': 'Enter',
  '\uE007': 'Enter',
  '\uE008': 'Shift',
  '\uE009': 'Control',
  '\uE00A': 'Alt',
  '\uE00C': 'Escape',
  '\uE00D': 'Space',
  '\uE00E': 'PageUp',
  '\uE00F': 'PageDown',
  '\uE010': 'End',
  '\uE011': 'Home',
  '\uE012': 'ArrowLeft',
  '\uE013': 'ArrowUp',
  '\uE014': 'ArrowRight',
  '\uE015': 'ArrowDown',
  '\uE016': 'Insert',
  '\uE017': 'Delete',
  '\uE03D': 'Meta',
  '\uE050': 'ShiftRight',
  '\uE051': 'ControlRight',
  '\uE052': 'AltRight',
  '\uE053': 'MetaRight',
};
for (let key = 1; key <= 12; key++) KEYS[String.fromCharCode(0xe030 + key)] = `F${key}`;
const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta']);
const BUTTONS = ['left', 'middle', 'right'];
const DOUBLE_CLICK_MS = 500;

/** Options of Playwright for a press or release; presses soon after another one count up. */
function button(pointer, { type, button: index = 0 }) {
  if (!BUTTONS[index]) throw new Error(`mouse button ${index} is not supported`);
  const place = `${index} ${pointer.x} ${pointer.y}`;
  if (type === 'pointerDown') {
    const again = pointer.pressed === place && Date.now() - pointer.time < DOUBLE_CLICK_MS;
    pointer.clicks = again ? pointer.clicks + 1 : 1;
    pointer.pressed = place;
    pointer.time = Date.now();
  }
  return { button: BUTTONS[index], clickCount: pointer.clicks };
}

/** Types a string of WebDriver's Element Send Keys: a modifier stays down until its end or U+E000. */
async function sendKeys({ keyboard }, keys) {
  const down = new Set();
  const release = async () => {
    for (const key of down) await keyboard.up(key);
    down.clear();
  };
  for (const char of keys) {
    const name = KEYS[char] ?? (char === '\n' ? 'Enter' : char);
    if (char === '\uE000') await release();
    else if (MODIFIERS.has(name)) {
      await keyboard[down.has(name) ? 'up' : 'down'](name);
      if (!down.delete(name)) down.add(name);
    } else if (KEYS[char] || down.size) await keyboard.press(name);
    else await keyboard.type(name);
  }
  await release();
}

const steps = (duration = 0) => ({ steps: Math.min(60, Math.max(1, Math.round(duration / 16))) });

async function perform(page, source, action, pointer) {
  const { mouse, keyboard } = page;
  switch (action.type) {
    case 'pause':
      return;
    case 'keyDown':
      return keyboard.down(KEYS[action.value] ?? action.value);
    case 'keyUp':
      return keyboard.up(KEYS[action.value] ?? action.value);
    case 'pointerMove': {
      const from = action.origin === 'pointer' ? pointer : { x: 0, y: 0 };
      pointer.x = from.x + action.x;
      pointer.y = from.y + action.y;
      return mouse.move(pointer.x, pointer.y, steps(action.duration));
    }
    case 'pointerDown':
      return mouse.down(button(pointer, action));
    case 'pointerUp':
      return mouse.up(button(pointer, action));
    case 'scroll':
      await mouse.move(action.x, action.y);
      return mouse.wheel(action.deltaX, action.deltaY);
    default:
      throw new Error(`action ${source.type} ${action.type} is not supported`);
  }
}

/** Tick by tick, each as long as its longest pause (Actions of testdriver-actions.js). */
async function performActions(page, sources) {
  for (const { type, parameters } of sources)
    if (type === 'pointer' && (parameters?.pointerType ?? 'mouse') !== 'mouse')
      throw new Error(`pointer type ${parameters.pointerType} is not supported`);
  const pointer = { x: 0, y: 0, clicks: 1 };
  const ticks = Math.max(0, ...sources.map(({ actions }) => actions.length));
  for (let tick = 0; tick < ticks; tick++) {
    let pause = 0;
    for (const source of sources) {
      const action = source.actions[tick];
      if (!action) continue;
      await perform(page, source, action, pointer);
      if (action.type === 'pause') pause = Math.max(pause, action.duration ?? 0);
    }
    if (pause) await sleep(pause);
  }
}

/** Performs a command in page; resolves the text of its error, empty when it worked. */
export async function drive(page, command) {
  try {
    if (command.type === 'click') await page.mouse.click(command.x, command.y);
    else if (command.type === 'keys') await sendKeys(page, command.keys);
    else await performActions(page, command.sources);
    return '';
  } catch (error) {
    return `testdriver: ${error.message.split('\n')[0]}`;
  }
}
