# apps/demo/

The full demo browser on browser-lite: tabs (with popups, restored tabs that load on the first
click, discarding under memory pressure and, when memory is critical and none is left, a
message: close tabs while a loaded background tab stays, else that the page uses the memory), a new tab page,
address bar with suggestions, history, bookmarks, downloads panel, dialogs of the pages in the page, settings page with profile and
extensions, find bar, zoom, print preview, keyboard shortcuts, security indicator, pop-up blocker
icon (open a blocked popup, always allow the site), bookmark bubble, crash and hang
handling (Restore without loading keeps the saved tabs behind a new tab after the first crash,
Reload, a new tab and an address typed into the address bar start the
engine again with the session and then act, like Chrome on a crashed tab; a start that fails offers Try again, and
an engine folder that is gone from the server reloads the page once, so the current release starts with the session; also of the whole page: when the host browser ended it, as iOS does with a page that
uses too much memory, the session comes back like after an engine crash, and a page shown again
from the back-forward cache starts a new engine with its tabs), a progress bar while the engine downloads (an address typed or a new tab asked for meanwhile
opens once it runs), and a phone layout. Built with Vite and only the public APIs of `@browser-lite/core`, `@browser-lite/ui`,
`@browser-lite/profile` and `@browser-lite/transport-wisp`. Deployment on the public server:
[deploy/](deploy/README.md).

## Run

```bash
npm ci && npm run build                                   # the packages (dist/)
PROFILE_DIR=build/profile node packages/server/dist/bin/browser-lite-server.js &   # :5001
npm run dev -w @browser-lite/demo                         # http://localhost:5173/
```

The Vite dev server sends the COOP/COEP headers, serves the engine under `/engine/` from
`BL_ENGINE_DIR` (default `build/webcore/bin` of the repository) and `sw.js` of the core with its
parts at the root, and forwards `/wisp/` and `/profile/` to `BL_SERVER` (default
`http://localhost:5001`). `tools/package-demo.sh <engine-dir> <out>` builds the folder for
`SITE_DIR` of `browser-lite-server`: the Vite build with `VITE_ENGINE_BASE=engine/<hash>/` and
the engine in `engine/<hash>/`. The engine is never bundled; the core loads it at runtime.

An open window checks for a different demo every five minutes while visible, on return
and when the connection comes back. Restart rechecks the server and restores the tabs in
that window. Finish downloads and save form edits first. Later delays the next reminder
for an hour. An older page without the notice needs a manual reload.

## URL parameters

| Parameter | |
| --- | --- |
| `url` | opens this address instead of the last session, read like text typed into the address bar. Once the session holds its tab the parameter leaves the address, so a reload brings all tabs back (unless the settings do not restore the session); after a host restart the session comes back, with this address in front if startup was interrupted before tabs opened |
| `token` | access token, stored per relay host in localStorage (relay and profile of that host) and removed from the address; when the relay refuses the stored one (missing or old), the demo asks for the access code instead of showing lost connections (`access.ts`, #344); a server that answers but accepts no connection (its limit per address, or no relay there) is named in the status line |
| `log=1` | engine log in the console |
| `gpu=0`, `compositing=0`, `safepointgc=0\|debug`, `httpcache=0`, `scripttimeout=<s>`, `fcdebug=<level>` | engine switches for debugging |
| `debug=1` | `browser.debug`, the engine test hooks and `window.blTest` |
| `relay` | only with `debug=1`: another relay for this load, never stored; the Content Security Policy of `browser-lite-server` allows only its own one unless `SITE_CSP` names the other in `connect-src` |
| `env` | only with `debug=1`: `KEY=value,...` unchanged as `engine.env` (`BL_*`, `JSC_*`, `FC_*`); `createBrowser` refuses switches the core owns (so `BL_EXTRA_CA` never comes from a link) and the demo shows the error |

An extra CA certificate only comes through code: with `debug=1` a test sets
`window.blTestOptions = { engine: { extraCA } }` before the start, merged into the options of
`createBrowser` like on the core test host page (plain objects key by key, other values replace).

`window.blTest` (with `debug=1`): `browser`, `view()`, `views()`, `open(url)`, `load(url)`,
`eval(source)`, `pagePixel(x, y)`, `pageRow(y)`, `memory(report?)`, `memoryPressure()`,
`memoryLimit(megabytes)` (a limit like in a 32 bit browser), `crash(kind)`, `audioState()`,
`mediaState()`, `rtcState()`, `framesShown()`, `flags` (`firstLayout`,
`firstPaint`, `loaded`), and for the demo `extensions`, `installExtension(extension)`, `ui` (the
slots), `checkMemory()` (discards a background tab, returns the
new view id or 0), `memoryUsed()`, `gpu(action)`, `profile`, `settings()`, `addressToURL(text)`,
`transport`, `relay`, `options`.

## PDF

Inline PDFs open in a sandboxed PDF.js viewer on the first PDF navigation, also in frames,
`embed` and `object`. The toolbar has page entry, zoom, fit width (the percentage), find, print
and download. The original file stays available after a POST. Attachments download as before.
The viewer has no PDF scripting or interactive forms. Print renders the pages to images in the
sandbox. The separate print preview for ordinary web pages still uses the host browser.
See [embedding](../../docs/embedding.md#inline-pdf) for limits and the core option and
[licensing](../../docs/licensing.md#packages-and-server) for notices.

## Content Security Policy

The demo runs under the policy of [docs/embedding.md](../../docs/embedding.md#content-security-policy)
(without the import map) with these directives of its own (`tests/demo/csp-test.mjs`):

```
img-src 'self' blob: data:; frame-src 'self' blob:;
script-src 'self' 'wasm-unsafe-eval' blob: 'sha256-QJrJHtRHBE51/gVzYArm6biNzE7GQqh8Y2ay/GR9BLY='; worker-src 'self' blob:
```

`img-src` is for the favicons (`blob:` and `data:`) and the marks in the style sheet (`data:`),
`blob:` in `frame-src` for the PDF of the print preview. A relay on another origin (`?relay=`)
needs its address in `connect-src`. The script hash allows only [boot.js](src/pdf/boot.js)
inline. The sandbox uses `blob:` for modules and workers. Its own policy denies network access.
Its private port accepts the original document and bundled assets, with an allowlist of file
names for fonts, CMaps and decoders. No PDF code runs in the demo page.

## Look and behaviour

Vanilla TypeScript and one style sheet in the visual language of Material 3 (#345). Its design
tokens at the top are the only place for colors (tonal surfaces, the blue accent, light and dark
mode), the type scale of the system fonts (no font download), spacing, radii, three shadow levels
and motion. Every button draws a state layer of `currentColor` (8% hover, 12% pressed) over its
own color, the icons are inline SVG of `icons.ts` (`currentColor`, one stroke width), hover styles
only apply with a mouse or trackpad (`(hover: hover) and (pointer: fine)`, a tap leaves no grey circle),
keyboard focus shows a ring (`:focus-visible`), fields have contrasting outlines (#1119), and tabs, menus, sheets and dialogs appear with
short transitions that `prefers-reduced-motion` turns off, along with the switch and progress
animations (#1117). No `backdrop-filter` and no animated
shadows, for weak phones. The base rules set what Safari 18's own style sheet sets differently
from the other browsers, so the layout does not depend on it: buttons stretch their content like
in Chrome (`align-items: normal`; Safari 18 aligns it at the start, which shrank the preview of
the tab overview cards to the icon, #378). The styles of `@browser-lite/ui` (prompts, dialogs, context menu,
select popup) are in the same sheet.

- **Addresses** show an internationalized host in Unicode like Chrome (`displayURL` of
  `@browser-lite/ui`, unless it could pass for another one) and the escaped UTF-8 characters of
  path, query and fragment decoded (`Z%C3%BCrich` with its u umlaut): the address bar also while editing,
  the tab without a title, history and bookmarks, suggestions, menus of back and forward, the new
  tab page, the tab overview, blocked pop-ups and the site data in the settings. History,
  bookmarks and the session keep the ASCII address, and copying or cutting the whole unedited
  address in the address bar copies it too, like Chrome.
- **Address bar**: the first click or tap selects the whole address (once the tap is handled, so
  Chrome on Android shows no text toolbar over the page for it), Escape restores it and
  goes back to the page (like Chrome the first Escape after choosing a row with the arrow keys
  only returns to the typed text), the lock or "Not secure" hides while editing. Like Chrome
  every tab keeps an unfinished edit and whether the field had the keyboard across a tab switch,
  an edit stays when the field loses the keyboard until the tab goes to another address, and
  after Enter the field shows the tab's address (a `javascript:` address leaves the page's, #439;
  the phone layout ends an edit with the keyboard). An address that is still
  loading (a slow server, a sign in prompt) stays in the bar and names a tab without a title
  until its page commits, without the indicator of the page being left; Stop goes back to the
  page's address (the view's `pendingURL`, #382). The field is a combobox. Its active option follows the arrow keys (#1110).
  The suggestions start
  with what Enter does (open the typed address, `Search Bing for "weather"`; Bing is the default search, #343; like Chrome
  an invalid address such as a port above 65535 is a search, #407, and so is a host without a
  top level domain of IANA's list in `tlds.ts`, like `node.js`, whose address is the row after
  the search; a port, a trailing slash, localhost or an IP address keep it an address, #489,
  `typed-kind.ts`), then bookmarks
  and history with their icons. Inline completion and suggestions share search keys for one edit.
  History or bookmark changes invalidate them.
  History ignores damaged visits and keeps the newest entries when storage fills up. Leaving the field cancels pending connections.
  The arrow keys move through suggestions. Like Chrome a bookmarked or visited site
  whose host starts with the typed text completes it inline (`githu` shows `github.com` with
  `b.com` selected, the first row; Enter opens it with the scheme it was visited with, typing
  goes on over it, Backspace removes it; text with a path completes nothing), Alt+Enter opens
  the address in a new tab in front and Ctrl+Enter makes a name without a dot a `.com` site
  (`wikipedia` opens `www.wikipedia.com`, #420). A typed address without a scheme goes to
  the core as typed, which loads it like Chrome: `https://` with a fallback to `http://`,
  localhost, IP addresses and ports over `http://` (#435). The address and the find text are also
  the fields' default values, so they stay when Safari brings the demo back from its page cache
  (#422).
- **Find bar** (Ctrl+F): Enter and Shift+Enter in the field and the up and down buttons go to
  the next and previous match, F3 and Ctrl+G too; Escape closes it from anywhere in the bar, also
  after a click on a button took the focus (#376). Closing cancels a pending search. Each tab has its own: switching
  tabs shows the bar of the tab with its text and result or none, and a new document in the tab
  (a navigation or reload) closes it (#390). The count shows only the result of the text in the
  field (a result of an earlier search is dropped, typing clears it), past 1000 matches as
  `1000+` like Safari. Opened again, the bar selects the last text without searching it, like
  Firefox: typing replaces it, Enter, F3 or Ctrl+G search it (#464). In the phone layout it
  takes the toolbar's place like in Safari and mobile Chrome (#523). Host Back then closes
  Find and keeps the page (#1250).
- **Keyboard shortcuts** (`shortcuts.ts`). History, Bookmarks and Downloads take focus when
  opened by shortcut. In the phone layout focus goes to Close so the on-screen keyboard
  stays out of the way (#1252). Like Chrome the page of the focused tab gets shortcuts
  first and they run only when it does not handle the key (`unhandled-key` of the core), so an
  editor keeps its own Ctrl+F, Ctrl+L or Ctrl+P and Ctrl+U underlines in rich text. Only the ones
  that leave or switch the tab (Ctrl+T, Ctrl+Shift+T, Ctrl+W, Ctrl+Tab, Ctrl+PageUp and PageDown)
  and the Alt ones (Alt+Left, Alt+Right, Alt+D, Alt+Home) never reach the page (#436). Like
  Chrome Ctrl+K and Ctrl+E put `?` into the address bar (text after `?` is only a search, also
  one that looks like an address), Ctrl+S saves the page (`view.savePage()`, also Save page as in
  the menu), Ctrl+Shift+Delete opens the profile and site data at Delete site data and Alt+Home
  loads the home page of the settings or the new tab page in the tab; on a Mac Cmd+Shift+H and
  Cmd+Shift+Backspace too. F5 and Ctrl+R reload the tab. Ctrl+F5, Ctrl+Shift+R and Shift+F5 reload
  it without the HTTP cache. Letters typed right
  after Ctrl+L or Ctrl+F while the page is busy wait in the core and land in the bar, not the
  page (#507). On a Mac the menu and the tooltips show the symbols of its keys, with Control for
  Ctrl+T and Ctrl+H, whose Cmd keys the browser and the system keep (#809). Escape stops a
  loading page like Chrome's Stop, but only when nothing else takes the key: not the page
  (closing its own dialog), the address bar (restores the address) or the find bar (#437).
- **Keyboard focus** (`focus-order.ts`): like Chrome Tab and Shift+Tab go through the controls
  of the top bar in their order (Shift+Tab from the address bar to Reload, Forward, Back, Tab to
  the star and the menu, in the compact layout back to Back or on to Tabs and Menu), Tab from the last control enters the page at its first element,
  Shift+Tab before the page's first element comes back to that control and Tab past its last
  element goes to the address bar. F6 and Shift+F6 go from the top bar to the page, where its
  focus was, and from anywhere else to the address bar (#593).
- **Failed navigations**: like Chrome the engine's error page is the only message; the status
  line and the phone layout's message stay empty instead of repeating it with the network
  layer's text (#427).
- **New tab**: a new tab without a home page loads `about:blank#new-tab` (`NEW_TAB_URL` in
  `util.ts`, an empty document without a request) and the demo draws its new tab page over it: a
  greeting by the time of day, a search field that hands over to the address bar and tiles of the
  sites visited most often (the site's icon, else its first letter on a color of its host). The
  tab is called "New tab". Like Chrome's the page is an entry of the tab's back and forward, so
  Back (also the host's back gesture) from the first address returns to it (#513). It shows while
  that document is committed: while a typed address loads, and when the load ends without one (a
  file, a stop), so the tab is "New tab" again with an empty address bar (#508).
- **Menu**: a dropdown under its button (arrow keys move, Escape returns to the button), with "Profile and site data" and
  Settings at the end. The Zoom group announces changes (#1113). History, bookmarks and downloads open as a floating panel at the right of
  the page, below the toolbar. History goes by day with the time of a visit, a page once per day.
  Like Chrome's Remove from history, the cross of a row and its right click menu (Open in new tab,
  Remove from history) remove the visits of that page on that day; the keyboard moves to the next
  row, the list keeps its scroll position and search, and a page without any visit left loses
  `:visited` (`removeFromHistory`, #544). Bookmark rows have the same cross and menu.
- **Bookmark bubble** (Ctrl+D, the star, the menu's Bookmark button in the phone layout): like
  Chrome they bookmark the page in front and open a bubble at the star (at the menu button in the
  phone layout), "Bookmark added" or, on a bookmarked page, "Edit bookmark", with the name
  selected (on phones without focus, so no keyboard comes up), Remove and Done. The name applies
  when the bubble closes in any way but Remove; the page has the keyboard again afterwards. Only
  Remove and the bookmarks panel remove a bookmark, never Ctrl+D or the star (#579).
- **Downloads** (Ctrl+J): the status line and panel update at most ten times a second per file.
  Completion, errors and cancellation show immediately. Damaged saved rows are ignored. Each row
  counts the bytes with a progress bar and has Cancel like Chrome (`Download.cancel()`, the server
  sees the request end). The file streams into the host browser's downloads from the start
  (`Download.save()`), so the host shows its own progress and the demo keeps no complete file; a
  cancel on either side ends it on both. Only without the service worker the file waits in
  memory until done and the row has Save again (the last 10 files up to 256 MB stay).
  Like Chrome the list outlives a restart (`bl-downloads` in localStorage, at most 100, #491); a
  finished row without its file has Download again and a failed or cancelled one Retry, which request the address as a download like Chrome
  (`view.download` of the active tab; an answer that is no file is downloaded too and the page
  stays, #511). Clear all empties the list. Save link as and Save image as of the context menu
  start downloads the same way, Copy image puts the image on the clipboard.
  No Pause: the core cannot hold a download's request yet. Like Chrome and Firefox a tab that
  never showed a page and whose navigation became the download (a `target=_blank` link, a popup,
  a Ctrl click) closes again and is not offered by Ctrl+Shift+T; the tab it came from is in front.
  The only tab shows the new tab page instead (`downloadStarted` in `tabs.ts`, #508).
- **Settings**: a navigation with icons (on narrow screens chips as wide as their names that fill
  their rows, a name never breaks, #445) and the settings as cards of
  rows, switches for on and off; start, errors and the access code are a card over the page. On
  narrow screens the whole sheet scrolls and the close button sticks to its top (#379). A text
  field saves its edit also when Esc closes the settings or another section is chosen (#548).
  Spell check underlines misspelled words in text fields like Chrome's "Check for spelling
  errors", on by default (`preferences.spellcheck`).
  Screen reader support is off until the user turns it on here or with the hidden button before
  the page that only a screen reader sees (`accessibility` 'auto'); it stays on for the next start.
- **Tabs**: Left, Right, Home and End select a tab when the strip has keyboard focus.
  The close and sound buttons are separate from its named tabs (#1116). Tabs share the width of the strip down to a minimum, then it scrolls like in Chrome
  and Firefox: the active tab stays fully in view when it becomes active (also a new tab, Ctrl+1
  to 9, Ctrl+Tab) and whenever a tab or the strip changes size, a strip the user scrolled stays
  put otherwise, and the vertical mouse wheel scrolls it sideways (`tab-strip.ts`, #542); narrow tabs
  show the cross only on the active tab, on touch screens a little earlier; a hovered tab shows it
  at its right edge while its title still shows, and without a title a tab shows only its icon
  (background) or its cross (active), so a click on a narrow background tab selects it (#591). A tab
  and the window are named after the page's title, without one after its address (#367).
  New foreground tabs start visible so loading can begin right away (#1092).
  Ctrl/Cmd+click, middle click (also on a `target=_blank` link) and Open link or image in new
  tab of the context menu open a background tab like Chrome; in the phone layout a message
  offers to switch to it (#391). Like Chrome a tab opened from a link goes right after its page:
  in the background after the tabs that page opened before, so they keep the order of the
  clicks, in front (`target=_blank`, `window.open`) directly after it; an address loaded from
  the address bar or a panel starts over next to the page (`openedBy`, #416). Shift+click and
  Ctrl/Cmd+Shift+click open the link in front directly after its page; Chrome opens a window
  for Shift+click, the demo has none (#438). View source (Ctrl+U, context menu) opens its tab
  in front directly after its page too (#468), as a `view-source:` page with history (#490),
  and so does Search <engine> for "<text>" of the context menu with the search engine of the
  settings (#562).
  Ctrl+Shift+T (Cmd+Shift+T) brings the tab closed last back at its place with back and forward,
  like Chrome: the last 25 closed by the user or by `window.close()`, not discarded ones or new
  tab pages, only in this page and cleared with the history (`closed-tabs.ts`, #377).
  Links to the addresses of the history get the `:visited` style of their page: `main.ts` passes
  the history to `browser.addVisitedLinks` at every start and clears it with the history (#480);
  after a page was removed from the history it clears the store and adds the rest again (#544).
  A discarded tab, a reopened one and the tabs of a restored session come back at the scroll
  position of their page like in Chrome (`scrollX`/`scrollY` of the history entries, #440), also
  when the demo is reloaded or closed right after a scroll (#452) or the tab is closed right
  after one (#453). Session saves reuse the unchanged tabs' encoded back lists and skip
  unchanged snapshots. If storage fills up, the demo retries with just the tabs, titles,
  active flag and pins. A broken back list leaves the tab's address restorable. A tab on a `data:` or
  `blob:` page is saved at the page of its back list before it.
  Dragging a tab with the mouse or a pen moves it along the strip like in Chrome and Firefox
  (`tab-drag.ts`): past 5 px it follows the pointer, takes the place of a neighbour once it
  covers half of it and slides into its place when released; a click only activates, the cross
  never drags, a finger keeps scrolling the strip. Ctrl+Shift+PageUp and PageDown move the
  active tab; the session keeps the order (#383). A link or text dragged out of a page or from
  another window and dropped on the tab strip opens in a new tab at the end, on a tab it loads
  there (the tab shows an outline while it is the target), on the address bar it loads in the
  active tab, like Chrome; text is searched like typed text, `javascript:` is ignored (`tab-drop.ts`,
  `dropped-text.ts`, `address-bar.ts`, #534). Closing the active tab activates the tab it
  was opened from in front (Ctrl+T, a link or a popup) as long as no other tab was active in
  between, else its right neighbour, the left one at the end, like Chrome and Firefox (#410).
  A middle click on a tab closes it (through beforeunload like its cross) without activating
  it; only the left button activates a tab, like Chrome and Firefox (#418). A press on a tab
  or its buttons takes no focus like in Chrome: the tab's page gets the keyboard back with the
  field that had it, a click on the active tab leaves it where it is (#486).
  A right click on a tab opens its menu like Chrome (`tab-menu.ts`, the `showMenu` of
  `@browser-lite/ui`): New tab to the right, Reload (a tab that has not loaded yet loads in the
  background), Duplicate (the page with back and forward right after the tab, in front), Mute or
  Unmute tab, Close, Close other tabs and Close tabs to the right (both through beforeunload,
  the pressed tab becomes active when the active one goes) and Reopen closed tab; on the free
  part of the strip New tab and Reopen closed tab. The right press takes no focus either (#521).
  Pin and Unpin pin a tab like Chrome (#612): a pinned tab shows only its icon (the speaker
  while it plays sound), sits with the other pinned tabs at the left of the strip (a tab pinned
  goes after them, one unpinned right after them), and dragging, Ctrl+Shift+PageUp/PageDown and
  new tabs never cross that border (`section` in `tabs.ts`). Close other tabs and Close tabs to
  the right leave pinned tabs open, Duplicate and Reopen closed tab keep the pin, the session
  saves it, and the pinned tabs come back also when the session is not restored (Restore tabs
  at start off, a start address of `?url=`), in front of the start page. A restored tab that is
  left before its page commits stays in the session with the address it loads.
- **Back, Forward and Reload** of the toolbar take no focus from a press with the mouse or a
  finger, like in Chrome: the page has the keyboard after the action, so Space, PageDown and the
  arrow keys scroll it instead of pressing the button again; a button reached with Tab keeps the
  focus (`pageButton` in `main.ts`, #487). A right click on Back or Forward, a press held for
  half a second (mouse or finger) or the context menu key lists the tab's earlier or later pages
  below the button like Chrome, nearest first, at most 12, and Show full history (the history
  panel); a chosen page is reached in one step (`view.go`), and the release of a held press does
  not go back as well (`history-menu.ts`, #522).
- **Host back and forward**: the back of the host browser (its button, the mouse back button,
  the iOS edge swipe, the Android back gesture) goes back in the tab in front while it has a back
  entry (the new tab page is one, #513); like Chrome on Android a tab a link opened (in front:
  target=_blank, `window.open`, Shift click; in the background: Ctrl click, Open link in new tab)
  without a back entry closes instead and the tab with the link is in front again (#546, #605);
  only then the host leaves the demo; its forward (also the mouse forward button) goes
  forward in the tab whenever the tab can go forward. `host-history.ts` keeps up to three host
  entries of the demo, the one it loaded at, one above it that the first user action pushes and
  one above that for forward, pushed the first time the tab can go forward with a back entry
  (#414, #467), and moves between them with `history.go()`. Like Chrome on Android and Safari
  a host back with an overlay open closes it and the tab stays (#558): the menu, the sheets of
  the phone layout, the tab overview, the print preview, the settings, the pop-up bubble and the
  menus, lists and sheets of `@browser-lite/ui` register with its close watchers; while one is
  open the host keeps the entry above, also when the tab has no back entry. A panel beside the
  page in the desktop layout stays.
  Before the first user action (a restored session) the host back still leaves the demo: Chrome
  and Safari skip host entries a page added without one. On Safari a host forward right after a
  host back without a user action in between can do nothing, until the next tap or key in the
  demo pushes the forward entry once more.
- **Dialogs**: alert, confirm, prompt, beforeunload and the question before a form is sent again
  (reload or back/forward of a POST result, #369) are dialogs of `@browser-lite/ui` over the
  page area, only the tab in front shows them (#338, #149); dialogs, permission prompts and
  sign-in dialogs of a tab behind are hidden until it is in front. Escape dismisses the
  permission prompt. Declining buttons come before accepting ones everywhere.
  A long message scrolls inside the dialog. When even the controls cannot fit, the card
  scrolls too. Permission sheets and the bookmark and blocked popup bubbles fit the space
  above the phone keyboard (#1251).
- **Zoom**: per site like Chrome (`zoom.ts`): Ctrl +/-, Ctrl + mouse wheel, Ctrl+0 and the
  menu's zoom row change the zoom of the host (the host name of an http(s) address, without the port) in all its tabs; a
  tab that shows another host gets that host's zoom, else the default zoom of the settings. The
  zoom of a page without a host (new tab page, `data:`, `file:`) stays with its tab. The zoom
  applies when the new page has committed, so its first layout can still have the old one (#385).
  The zoom row of the menu is Chrome's: minus, the zoom of the tab in front and plus keep the menu
  open (and the focus of the arrow keys), the button after them puts the demo page into full
  screen or out of it and closes the menu; it is missing where the host has no full screen
  (iPhone Safari, #594).
- **Icons of sites**: the tab shows the icon the engine reports for every page (as soon as its
  head names one, else once it has loaded, and when it comes back from the back/forward cache)
  and every later change of it; until then, like Chrome, the remembered icon of a page seen
  before (#615), else the last one stays within the site, it goes when the tab leaves the site. Like Chrome's favicon database
  `favicons.ts` remembers the icon of each page in localStorage for suggestions, history,
  bookmarks, the new tab page and the tab overview (#595): every icon once as a 32 px copy named
  by a hash of its bytes (at most 200), the pages that showed it (at most 1000, a page without
  an icon shows the globe) and per host its latest icon (at most 120) for addresses whose page
  was never seen. A new address of the same document (`history.pushState`) gets the icon of the
  document, a changed icon replaces the old one at once, the same bytes are drawn only once, on
  a CPU canvas (`willReadFrequently`, see [embedding](../../docs/embedding.md#resource-use)).
  Clearing the history clears them, removing the last visit of a page forgets its icon.
  Like Chrome a tab that loads on its first click (from the last session, reopened) shows that
  copy of its page until the engine's icon arrives; a tab discarded under memory pressure keeps
  the icon it had. Like Chrome a tab without an icon, or with one that does not decode, shows a
  globe (`defaultFavicon()`), so narrow tabs that have given up their titles stay recognisable.

## Phone layout

Below 640 px of width or 500 px of height (a phone in portrait or landscape) `style.css` switches
to a layout like mobile Chrome with the address bar at the bottom (#345): the toolbar at the
bottom has back, the address, the tab count and the menu, and the page fills the room above it
from the status bar; forward, reload and the star move into a row of tonal buttons with labels at
the top of the menu (so the empty bookmarks sheet names the Bookmark button there, #428); the address shows only the host until it is tapped, then it takes the whole
bar; the suggestions span the width and open upwards above the toolbar; the tab count opens the
tab overview (a card per tab with title, the site's icon and host: tap to switch, cross to close,
new tab and Done at the bottom; like Chrome on Android and Safari a card swiped sideways past a
good third of its width, or flung, slides out and closes its tab, a shorter swipe slides it back,
`swipe-away.ts`). A title or icon change updates just its card in place. Closing the overview
detaches the cards so a tab closed later can be collected. The menu, panels and the permission
prompt are bottom sheets on the
toolbar over a backdrop, as high as the visible part at most and scrolling (one scroll container
`#side-panel`: a panel opened from the menu or another panel starts at its top, #616; in landscape the menu
has two columns and the toolbar is 44 px high); like mobile Chrome the bar slides away while the
user scrolls a page down and comes back when they scroll up, the page is at its top, a page
starts loading, another tab comes to the front or the focus goes into the bar (`bar-hiding.ts` on
the view's `scroll` event with `user`; scrolls of the page's script do not count). Like Chrome's
controls while a page loads, the bar with its progress stays from `navigation-start` until the new
document commits or the navigation ends without one, so a tapped link shows at once that it loads
(#494). The page area takes the bar's room in one step, so the page is laid out once per change
of direction: hiding
gives it the room at once while the bar slides away over it, showing slides the bar in over the
page first and gives the room back when it is there (#472); the find bar replaces the toolbar
(`body:has(#find-bar:not([hidden])) #chrome` is hidden, the bar is as high as the toolbar row
`--toolbar-row`) and the page area ends above it with a padding, so the page keeps its size and a
match the engine sees as visible is never under the bar; the address bar from the keyboard (Ctrl+L,
F6, Tab past the page) closes the find first (#523); JS dialogs are centered and the
sign-in dialog at the top; touch targets are at least 44 px and fields have 16 px text (iOS zooms
into smaller). The page uses `viewport-fit=cover` and keeps toolbar, page and sheets out of the
notch and the home indicator (`env(safe-area-inset-*)`). While the iOS keyboard covers the page,
`visual-viewport.ts` sets `--visible-height` and `--keyboard-height`: the page gets as high as the
visible part, so the toolbar sits on the keyboard (without the inset of the home indicator), and
sheets and suggestions stay above it (`--chrome-height` of `main.ts` is the height of the toolbar;
on Android the keyboard makes the page smaller anyway). Like Chrome only a field in the page area
(a page's field, the find bar) makes the page smaller: while a field of the demo has the focus
(address bar, panels, dialogs) the page area keeps the height it had and the keyboard covers its
bottom, so the page is not laid out again when the keyboard opens and closes (`page-size.ts`; a
rotation gives the size free). The page is `100dvh` high, so it fills the screen also while
the toolbar of the mobile browser is hidden. There is no device emulation (#670): size, pixel
ratio, touch, pointer and orientation of the pages are those of the host, and a phone or tablet
host gets WebKitGTK's mobile user agent; the core turns the engine's screen with the host, so
pages lay out again for landscape and get `screen.orientation`'s `change` event. Everything is
CSS plus the tab overview and the host in the address bar; the media query of
`style.css` is the only breakpoint (`layout.ts` reads it through `--layout`).
`tests/demo/mobile-test.mjs` checks it on an emulated phone.

## Storage

Settings, bookmarks, permission decisions, the zoom per site (pref `site-zoom`, only hosts off the
default zoom) and the extensions' data are prefs of the profile on the server
(`@browser-lite/profile`, so they follow to other devices; "Delete site data" also clears the
permissions and the zoom per site); history, the downloads list, the session and the access
tokens stay in localStorage of this device. A window also keeps its session in sessionStorage: a
reload or restart brings back its own tabs, a new window those of the window that saved last. Pages store in the OPFS namespace `browserlite`.

Profile settings also offer Delete for the current HTTP(S) origin and its site's cookies
([scope](../../docs/embedding.md#storage)). Permissions and zoom stay.

The prefs of the server only arrive in `storage.beforeStart`, after the engine options are fixed:
the engine starts with the settings of the last start on this device, takes changed user agent,
languages, color scheme and page settings right away and starts once more when the time zone
or "Restore tabs at start" changed on another device.

## Modules (src/)

| Module | |
| --- | --- |
| `main.ts` | start: URL parameters to options, `createBrowser`, events, crash and hang, restart in the page |
| `params.ts`, `runtime.ts` | URL parameters, relay and token; the running browser and the profile |
| `engine-state.ts` | what the tabs do while no engine runs: a page asked for (address, new tab) opens in front once it runs; after a crash the request, Reload too, starts it again |
| `tabs.ts` | tabs on views: popups (`new-view`), restored and discarded tabs, closing with beforeunload, memory pressure |
| `host-history.ts`, `history-menu.ts` | the back and forward of the host browser act on the tab in front; the list of the tab's pages on Back and Forward |
| `tab-drag.ts`, `tab-menu.ts`, `tab-drop.ts`, `dropped-text.ts` | reordering tabs by dragging them in the strip; the menu of a right click on the strip; links and text dropped on the strip and the address bar |
| `tab-overview.ts`, `swipe-away.ts`, `layout.ts`, `visual-viewport.ts`, `page-size.ts`, `bar-hiding.ts` | tab overview and tab count of the phone layout; swiping its cards away; whether it applies; following the iOS keyboard; the page keeps its size under the keyboard of the demo's own fields until it is gone; the bar slides away while the user scrolls down |
| `new-tab-page.ts`, `icons.ts`, `favicons.ts` | the new tab page (greeting, search, site tiles); the SVG icons; icons of the visited pages |
| `blocked-popups.ts`, `bookmark-bubble.ts`, `bubble.ts` | icon of the address bar for popups the page could not open (`popup-blocked`), its bubble opens one in a new tab or allows popups for the site (permission `popups`); the bubble of the star that adds and edits a bookmark; placing both bubbles at their button |
| `toolbar.ts`, `address-bar.ts`, `address-suggestions.ts`, `find-bar.ts`, `zoom.ts`, `print-preview.ts` | toolbar, address bar with suggestions (connects to the first one or the typed address while typing), find bar, zoom steps and zoom per site, print preview (the engine's PDF in a frame; where the host shows no PDF in a frame, `navigator.pdfViewerEnabled` false like Chrome on Android, a hint and Save as PDF) |
| `typed-kind.ts`, `tlds.ts` | whether typed text is an address or a search, like Chrome's omnibox; the top level domains of IANA's list (generated by `tools/update-tlds.mjs`) |
| `history.ts`, `bookmarks.ts`, `session.ts`, `closed-tabs.ts`, `downloads.ts`, `side-panel.ts` | library, the closed tabs for Ctrl+Shift+T, the menu and the side panel (history, bookmarks, downloads) |
| `settings.ts`, `settings-page.ts` | settings and what applies at the start, the search engine and its search addresses (address bar, context menu); the settings page |
| `extensions.ts` | extension host with the UI slots as `app` (toolbar, side panel, context menu, settings), built-in extensions (none yet), switches and data in the profile pref `extensions` ([docs/extensions.md](../../docs/extensions.md)) |
| `dialogs.ts`, `prompts.ts`, `permissions.ts` | dialogs of the pages in the page with background suppression; prompts only of the tab in front; permission decisions in the profile |
| `shortcuts.ts`, `shortcut-labels.ts`, `focus-order.ts`, `engine-message.ts`, `reload.ts`, `test-hooks.ts`, `util.ts` | shortcuts and their names on a Mac, Tab and F6 between the top bar and the page, messages over the page area, reloads, `window.blTest`, helpers |
