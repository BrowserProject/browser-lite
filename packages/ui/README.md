# @browser-lite/ui

Unstyled default UI for browser-lite: the select popup, the suggestions of `<input list>`, color
and date/time pickers, the permission prompt, the sign-in dialog, Chrome-like dialogs of the
pages (in the page or native), the context menu, the link status bubble and the UI slots of
extensions.
The elements carry class names and `data-bl-*` attributes; only position and size are set
inline, the page styles the rest.

Not on npm yet: install the tarballs of a GitHub release together with `@browser-lite/core`
([README, Install](../../README.md#install)).

## Example

```js
import { createBrowser } from '@browser-lite/core';
import { defaultHandlers, defaultMenuItems, linkStatus, showContextMenu } from '@browser-lite/ui';

const browser = await createBrowser({ engineUrl, transport, handlers: defaultHandlers() });
const view = browser.createView({ url: 'https://example.com/', container });

view.on('context-menu', (info) => {
  // A tabbed UI would create a view with its own container instead
  const items = defaultMenuItems(view, info, { openTab: (url) => view.load(url) });
  showContextMenu(view, info, items);
});
const removeStatus = linkStatus(view);
```

## API

| Export | Purpose |
| --- | --- |
| `defaultHandlers(o?)` | All handlers below as `Partial<RequestHandlers>`, the dialogs of the pages with `pageDialogs` (the file chooser stays with the core except on an iPhone or iPad). |
| `selectPopup(o?)` | `<select>` list below or above the field. Pressing a row keeps focus in the page. When the page changes entries of the open list, the others keep their rows, the highlight and a press. Keys: arrows, PageUp/PageDown, Home/End, typing jumps, Enter/Space choose, Escape/Tab cancel. Click outside, a change of the window width or window blur cancel (not a height change, like an on-screen keyboard going away). |
| `dataListPopup(o?)` | Suggestions of an `<input list>` below or above the field, like Chrome's dropdown: the value and, when the option has one, its label. Takes no keys and a press on it does not move the focus, so the user types on; the engine moves the highlight (Up, Down) and sends a new request. A click on an entry chooses it; a click outside the list and the view, a change of the window width or window blur close it. |
| `colorPicker(o?)`, `dateTimePicker(o?)` | Native pickers of the host browser through a hidden input laid out at the field (`showPicker()` opens the picker there), with min, max and step of the field; on an iPhone or iPad, where Safari opens pickers only on a tap, the input is visible in a small sheet below the field with Cancel, the tap on it opens the picker (also when the keyboard's field arrows moved to the field); a host without month or week inputs (Firefox, Safari) shows its date picker for them. Every `input` event previews the value in the page (`request.preview`); resolve on change or on a click elsewhere. An abort (the page removed the field or navigated) also closes the host's picker (the input gets the focus for a moment, Firefox closes its panel only on a blur) and gives the focus back. One picker per document, also when composed separately: a new one finishes the open one. |
| `fileChooser(o?)` | On an iPhone or iPad, where Safari opens its file chooser only on a tap: a sheet at the top with a visible file input (multiple and accept of the page's field) and Cancel; resolves the chosen files, `null` on Cancel, a tap elsewhere or abort. Elsewhere an empty object, the core's default opens the chooser at once. |
| `permissionPrompt(o?)` | "example.com wants to know your location" with Block and Allow; one at a time, queued. Only asks: remembering is the job of the `PermissionStore`. Allowing notifications also asks the host browser; the clipboard question is Chrome's "example.com wants to see text and images copied to the clipboard", whose Allow click lets the host read its clipboard in Safari and Firefox too. A prompt goes away when its page is left (the request's signal aborts). Escape dismisses the shown prompt (not one that the page made `hidden`) while the focus is in the asking view, in the prompt or nowhere; it comes before the view's keyboard input, other fields keep their Escape. |
| `loginPrompt(o?)` | HTTP authentication like Chrome's sign-in dialog: "Sign in", the origin, for `http:` "Your connection to this site is not private", user name and password, Cancel and Sign in (Enter signs in, Escape cancels). Like Chrome without the realm, a text of the server. One at a time, queued. The focus goes to the user name and, when the dialog closes with it (signed in, cancelled, aborted), back to the view like Chrome, so the keys reach the page. |
| `pageDialogs(o?)` | `alert`, `confirm`, `prompt` with "example.com says:", `beforeunload` as "Leave site?" or "Reload site?" with the standard sentence and Leave or Reload, `resubmit` as "Confirm form resubmission" with Continue (never skipped by the loop protection), as dialogs in the page: only the asking page waits. One per view at a time, queued per view; Enter accepts, Escape declines, the focus goes back to the view. A page showing dialogs in a fast loop is asked about once with Block and Allow (`onBlocked(view)` when the user blocks); blocking lasts until the next document. `DialogOptions`: `UiOptions` with `onBlocked` and `now`. |
| `nativeDialogs(o?)` | The same texts and loop protection with the blocking dialogs of the host browser (`window.alert`, `confirm`, `prompt`). |
| `showContextMenu(view, info, items, o?)` | Renders a menu at the position of a `context-menu` event, kept inside the visible part of the view canvas (what the app lays beside the view, like a toolbar at the bottom, stays uncovered; a taller menu scrolls; with `info.selectionBounds`, the selection a long press made and its handles, it opens above them, else below them, so the handles stay reachable, like Chrome's menu of a selection on phones); returns a close function. The keyboard works it like Chrome's menus: arrows (wrapping around), Home and End (also PageUp and PageDown) move a highlight over the enabled items, which the pointer moves too, Enter or Space runs the highlighted item, a letter highlights the next item starting with it and runs it when it is the only one; no key reaches the page or the app while it is open. Escape, a click outside, window blur or closing the view close it. Only a press that began on the menu or the keyboard chooses an item, so lifting the finger that held something down to open it chooses nothing. Items are `MenuAction` (with `checked` a checkable item like Loop), `MenuSeparator` and `MenuHeader` (a line of text, like the address of a pressed link); without any action no menu opens. |
| `showMenu(items, at, o?)` | A menu of the embedding page itself (for example on the tabs of a tab strip) with the same element and behaviour as `showContextMenu`, at `at.x`, `at.y` in viewport coordinates (the `clientX`, `clientY` of a `contextmenu` event), kept inside the visible part of the window; a press on it does not move the keyboard focus, and the keys work it while it is open. Returns a close function; one menu at a time across both. |
| `defaultMenuItems(view, info, actions, o?)` | The standard items like Chrome: Open link in new tab, Save link as, Copy link address; Open image in new tab, Save image as, Copy image (the image itself as PNG, `view.copyImage`), Copy image address; for a video or audio (`info.media`) Chrome's media items: Loop and Show controls to check (`view.mediaAction`; each disabled when `canLoop` or `canToggleControls` is false, Show controls so always for audio), Open video in new tab, Save video as (both only for a file, `canSave`), Copy video address (the audio texts for audio), Copy video frame for video (disabled without `info.media.copyVideoFrame`, label `texts.copyVideoFrame`) and for a video where the host browser has it Picture in picture to check; copy, Search <engine> for "<text>", select all, back, forward, reload, print, view source. Save link and image as download the address (`view.download`). In an editable field like Chrome and Firefox first, for a misspelled word (`info.spelling`), its corrections (`view.replaceMisspelling`) and Add to dictionary (`view.addToDictionary`, text `addToDictionary`), then only the edit commands: undo and redo (disabled unless `info.canUndo`, `info.canRedo`), cut, copy (both disabled without a selection), paste, paste as plain text, select all, and the search for a selection. Paste brings text and HTML of the host clipboard (`navigator.clipboard.read()`, else `readText()`) through `view.paste`, Paste as plain text only its text; when reading is denied both paste the engine clipboard. The search item needs `actions.search` (`MenuSearch`: the engine's name and `open(text)`, Chrome opens a new tab in front); its label shows the selection with white space collapsed and shortened to 50 characters at a word break, the search gets all of it. `actions.openTab(url)` is required (Chrome opens the tab in the background); `download`, `reload`, `print`, `viewSource`, `copyText`, `readClipboard` are optional overrides. After a long press (`info.touch`) like Chrome on a phone only what was pressed: the address of the link, image or media as header with its commands, cut, copy, paste and select all in a field or copy and select all for text, the search for a selection, no page commands (and no menu on plain page). |
| `linkStatus(view, o?)` | Bubble with the URL under the mouse (not after a tap, like Chrome on Android); returns a function that removes it. |
| `createUiSlots()` | Registry of the slots `toolbar` (`ToolbarButton`), `panel` (`SidePanel`), `context-menu` (`ContextMenuEntry`) and `settings` (`SettingsSection`) that extensions fill and the app renders: `add(slot, item)` returns a remover (ids unique per slot), `items(slot)`, `openPanel(id)`, events `change` and `open-panel` ([docs/extensions.md](../../docs/extensions.md#ui-slots)). |
| `renderToolbar(slots, container, view)` | Renders the toolbar slot into `container` and keeps it current; `view()` is the view a click acts on. Returns a function that removes the buttons. |
| `slotMenuItems(slots, view, info)` | The context menu entries of the slot that apply to `info`, after a separator, to append to `defaultMenuItems`. |
| `watchClose(close)`, `closeNewest()`, `closeWatched()`, `onCloseWatchedChange(listener)` | Close watchers like the platform's `CloseWatcher`: every open context menu, menu, select list, list of suggestions and tap sheet (picker, file chooser) registers, the app adds its own overlays (`watchClose` returns the remover). `closeNewest()` closes the overlay opened last and returns false when none is open: the app calls it on its close request, typically the back of a phone reaching the page as a host history back, before it goes back in the view ([docs/embedding.md](../../docs/embedding.md#lifecycle)). `closeWatched()` tells whether one is open, `onCloseWatchedChange` follows that (to keep a host history entry for that back). Escape stays with each overlay. |
| `displayURL(url)`, `displayHost(host)` | An address or host as a browser shows it: an internationalized host (`xn--` labels) in Unicode when every label passes spoofing checks like Chrome's, else as it is; after the host the escaped UTF-8 characters decoded like Chrome (`Z%C3%BCrich` with the u umlaut it encodes), escapes of ASCII, invisible and bidi characters kept, so the text loads the same address again. The rules: [docs/security.md](../../docs/security.md#internationalized-addresses). The link status bubble, the header of a long press menu, the sign-in dialog and the host in dialogs and the permission prompt use them. |
| `defaultTexts`, `UiTexts` | English texts. |

Every handler honours `request.signal`: an aborted request removes its element and resolves the
default answer (-1, null, 'deny' or 'dismiss'), which the core ignores.

`UiOptions`: `root` (element the ui is appended to, default `document.body`) and `texts`
(partial `UiTexts`; templates use `{host}` and `{kind}`).

```js
const handlers = defaultHandlers({ texts: { allow: 'Erlauben', block: 'Blockieren' } });
```

`nativeDialogs` uses the blocking dialogs of the host browser, so the host page and every view
wait until the user answers; `pageDialogs` only holds the asking page. Dialogs of background views
are the decision of the embedding page: hide their `.bl-page-dialog` until the view is shown, or
wrap the handler to answer them at once:

```js
const { dialog } = pageDialogs({ onBlocked: (view) => markBlocked(view) });
const handlers = {
  ...defaultHandlers(),
  dialog(r) {
    if (r.view === activeView) return dialog(r);
    if (r.type === 'beforeunload') return true;
    return r.type === 'prompt' ? null : false; // also: resubmit sends nothing
  },
};
```

Select and datalist popups stay inside the visual viewport as the on-screen keyboard opens,
pans the page or closes. Oversized lists scroll. A change of the window width closes the list.

While a select popup or context menu is open, it takes key events in the capture phase of the
window, so the page does not get them; the listeners are removed when it closes. A keydown
listener of the embedding page in the capture phase of the window that was added earlier still
runs first: register shortcut handlers in the bubble phase, or skip them while
`.bl-select-popup` or `.bl-context-menu` is in the DOM.

## Elements

| Selector | Notes |
| --- | --- |
| `.bl-select-popup` | `role=listbox`, `data-bl-view`; rows `.bl-option` (`data-bl-index`, `data-bl-highlighted` and `.bl-highlighted`, `aria-selected`, `aria-disabled`), `.bl-group`, `hr.bl-separator`. Inline: `position: fixed`, `top`, `left`, `min-width`, `max-width`, `max-height`, `box-sizing: border-box`, `overflow-y: auto`. |
| `.bl-datalist-popup` | `role=listbox`, `data-bl-view`; rows `.bl-option` (`data-bl-index`, `data-bl-highlighted`, `.bl-highlighted` and `aria-selected` on the highlighted one) with `span.bl-value` and `span.bl-label`. Inline like `.bl-select-popup`. |
| `input.bl-host-picker` | Hidden field at the place of the page field (inline `opacity: 0`, `pointer-events: none`). |
| `form.bl-picker-sheet.bl-file-sheet` | iPhone and iPad: the sheet of the file chooser (no inline position, place it with CSS). |
| `form.bl-picker-sheet` | iPhone and iPad: the visible `input.bl-host-picker` and `button[data-bl-answer=cancel]`, inline `position: fixed` and `width: max-content` below the page field (moved left to stay in the window, at most as wide as the CSS lets it, the demo's `max-width: calc(100vw - 16px)`); for an empty field `span.bl-picker-hint` (`texts.tapToChoose`) before the input until it gets a value. |
| `.bl-login-prompt` | `form` with `role=dialog`, `data-bl-view`; `h2`, `p.bl-origin`, `p.bl-not-private` (only `http:`), `label` with `input[name=username]` and `input[name=password]`, `button.bl-cancel` and `button.bl-sign-in` (`data-bl-answer`). Not positioned. |
| `.bl-page-dialog` | `form` with `role=alertdialog`, `data-bl-view`, `data-bl-type` (`alert`, `confirm`, `prompt`, `beforeunload`, `resubmit`, `many-dialogs`); `h2` (the first line, not for `many-dialogs`), `p.bl-message`, `input` (prompt), `div.bl-actions` with `button.bl-cancel` (not for alert) and `button.bl-ok` (`data-bl-answer=cancel\|ok`). Not positioned. |
| `.bl-permission-prompt` | `role=dialog`, `data-bl-view`, `data-bl-kind`; `p`, `button.bl-block`, `button.bl-allow` (`data-bl-answer`). Not positioned. |
| `.bl-context-menu` | `role=menu`, `data-bl-view` (not for `showMenu`), `data-bl-touch` after a long press; `div.bl-menu-header`, `button.bl-menu-item` (`data-bl-item`, `disabled`, `data-bl-highlighted` and `.bl-highlighted` on the highlighted one, `role=menuitemcheckbox` and `aria-checked` on a checkable one), `hr.bl-separator`. Inline: `position: fixed`, `left`, `top`, `max-height`, `overflow-y: auto`. |
| `.bl-link-status` | `data-bl-view`, `hidden` without a link. Not positioned. |
| `button.bl-toolbar-button` | `data-bl-item`, `title` and `aria-label` (the label), text the icon. Not positioned. |

Every element also has `data-bl-ui` with its name (for example `data-bl-ui="select-popup"`).

## Tests

`npm test` runs the unit tests in Node against `dist/` (build first with `npx tsc -b` at the
repository root). `node test/browser.mjs` runs the DOM tests in headless Chromium (playwright of
the workspace); CI runs them with `node tests/run.mjs packages`.
