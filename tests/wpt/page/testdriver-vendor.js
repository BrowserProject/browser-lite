// Takes the place of resources/testdriver-vendor.js of WPT: clicks, keys and action sequences go
// to the runner as console messages, which uses the input of the browser (driver.mjs). What is
// missing here rejects with "... is not implemented by testdriver-vendor.js" of testdriver.js.
(() => {
  const waiting = new Map();
  // The runner answers in the top frame
  window.wptDriverAnswer = (id, error) => {
    for (const child of Array.from(window.frames)) {
      try {
        child.wptDriverAnswer?.(id, error);
      } catch {} // Another origin
    }
    waiting.get(id)?.(error);
    waiting.delete(id);
  };

  const twoFrames = () =>
    new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
      setTimeout(resolve, 500);
    });

  async function ask(command) {
    const id = Math.random().toString(36).slice(2);
    const error = await new Promise((resolve) => {
      waiting.set(id, resolve);
      console.log(`WPT-DRIVER ${JSON.stringify({ id, ...command })}`);
    });
    if (error) throw new Error(error);
    // The events of the input reached the page
    await twoFrames();
  }

  // Of the viewport of a window in that of the top window
  function offset(frame) {
    let [x, y] = [0, 0];
    for (let win = frame; win !== win.top; win = win.parent) {
      const element = win.frameElement;
      if (!element)
        throw new Error('testdriver: input into a frame of another origin is not supported');
      const rect = element.getBoundingClientRect();
      x += rect.left + element.clientLeft;
      y += rect.top + element.clientTop;
    }
    return { x, y };
  }

  const windowOf = (element) => element.ownerDocument.defaultView;

  function center(element) {
    const frame = windowOf(element);
    const rect = element.getClientRects()[0] ?? element.getBoundingClientRect();
    const middle = (from, to, size) => (Math.max(0, from) + Math.min(size, to)) / 2;
    const base = offset(frame);
    return {
      x: base.x + middle(rect.left, rect.right, frame.innerWidth),
      y: base.y + middle(rect.top, rect.bottom, frame.innerHeight),
    };
  }

  function place(action, frame) {
    if (action.origin === 'pointer') return action;
    // An element, also of another frame, or 'viewport'
    const base = action.origin?.ownerDocument ? center(action.origin) : offset(frame);
    return { ...action, x: base.x + action.x, y: base.y + action.y, origin: 'viewport' };
  }

  Object.assign(window.test_driver_internal, {
    in_automation: true,
    async click(element, coords) {
      const base = offset(windowOf(element));
      await ask({ type: 'click', x: base.x + coords.x, y: base.y + coords.y });
    },
    async send_keys(element, keys) {
      if (element.type === 'file')
        throw new Error('testdriver: send_keys to a file input is not supported');
      const { document } = windowOf(element);
      if (document.activeElement !== element) element.focus();
      await ask({ type: 'keys', keys });
    },
    async action_sequence(sources, context) {
      await ask({
        type: 'actions',
        sources: sources.map((source) => ({
          ...source,
          actions: source.actions.map((action) =>
            'x' in action ? place(action, context ?? window) : action,
          ),
        })),
      });
    },
  });
})();
