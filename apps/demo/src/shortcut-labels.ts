// The keys as macOS shows them, modifiers in its order
const MAC_MODIFIERS = { Alt: '\u2325', Shift: '\u21e7', Ctrl: '\u2318' };
const MAC_KEYS: Record<string, string> = { Del: '\u232b' };
// Safari and Chrome open their own tab with Cmd+T and macOS hides the browser with Cmd+H, so the
// demo gets these only with Control
const MAC_CONTROL = ['Ctrl+T', 'Ctrl+H'];

const isMac = () => /Mac/.test(navigator.platform);

/** A shortcut like `Ctrl+Shift+O` as the host's system writes it, on a Mac with the Cmd symbol. */
export function shortcutLabel(shortcut: string): string {
  if (!isMac()) return shortcut;
  const keys = shortcut.split('+');
  const key = keys.pop() ?? '';
  const modifiers = MAC_CONTROL.includes(shortcut)
    ? '\u2303'
    : Object.entries(MAC_MODIFIERS)
        .filter(([name]) => keys.includes(name))
        .map(([, symbol]) => symbol)
        .join('');
  return modifiers + (MAC_KEYS[key] ?? key);
}

/** Tooltip of a button with its shortcut. */
export function shortcutTitle(title: string, shortcut: string): string {
  return `${title} (${shortcutLabel(shortcut)})`;
}
