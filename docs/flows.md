# Longer browser flows on 2026-12-28

Playwright on Linux, 1200 by 780, English locale. Lite is eafafd19 (next53) in Chromium.
WebKit and Chromium are Playwright browsers loading the site directly. Each row uses the
same actions across the three, except for the host integrations and input limitations below.
Sites, network and CPU load varied between runs. Some reused a browser, others started fresh.
CPU gives seconds of container CPU time for complete sets on the test server, including
the browser, driver and relay where used. Local runs have no isolated CPU counter.
These are single observations under heavy shared load. Do not infer a speed ratio.

Times are seconds from starting navigation, excluding the Lite host start, to observing the
named condition. They include interaction pacing, intermediate screenshots and polling.
Of 107 rows, 72 reached a checked condition in all three engines. Ten more have
visual samples in all three. The rest include missing targets or failed checks.
A DOM result can precede paint. A time covers only that checkpoint, even if a later action
failed. A tilde marks a timed visual sample after input, with no assertion that it worked.
An x means no verified result in the wait.
Errors are counts of distinct sampled console errors and page exceptions, up to ten messages
per run before merging duplicates. Hosts report different errors, including failed resources.
Triples are Lite, WebKit, Chromium in that order. Y means checked, N means the predicate
was false and x includes missing or timed out checks. Screenshots were inspected where
captured. Some final captures timed out.

## Confirmed differences and retests

1. Three editor sites. Follow the [editor steps](compatibility.md#copy-in-editors-on-2026-12-28).
   In ProseMirror and Lexical the HTML hid the loss of plain text. Monaco pasted nothing.
   With 0430, Monaco pasted both ASCII and Japanese text, and Undo removed the duplicate.
   One local patched run took 22.0 s through paste and 28.3 s through Undo. The regression
   failed on copy and cut before the change and passed with it in Chromium and Firefox.
2. One public PWA and a controlled page. Install the worker on Air Horner, reload under
   its control, set the host context offline and reload again. Lite painted but did not
   complete within 10 s. With #1101 it completed in 12.5 s from the initial navigation,
   6.5 s after the preceding controlled load. The same change let the offline notebook
   show Oslo in 11.7 s from navigation. Its network-first worker fetched a cached page
   on failure. In separate runs the first observation of that page after going offline
   took 16.1 and 31.8 s before, 5.3, 5.2 and 5.7 s after. These waits vary with timers
   and sampling. The transport now probes at the offline event and allows 5 s for an
   answer. A cache-only worker and an explicitly stopped test relay both worked immediately.
   One extra baseline with Playwright request interception aborted on a resource load
   while offline. The repeat substituting the old script at the test server succeeded.
3. OpenStreetMap, MDN Document and GitHub sent a CSP with `manifest-src`. WebCore
   reported it as unknown because the port does not fetch application manifests.
   Patch 0470 parses its source list. A duplicate still gets a diagnostic.
4. Space left the direct MDN MP4 and MP3 playing with the body focused. The original
   check accepted ended playback too. Repeat with looping playback, checking for
   paused and not ended. With #1131 both paused on Space, Up and Down changed volume
   by 0.05 and Right and Left sought by 0.051 s on the MP4 and 0.021 s on the MP3,
   matching Chromium. Playwright WebKitGTK downloaded both files and a generated
   WAV. It played a generated WebM but did not change its paused flag or volume.
   Its clock stalled, so seeking was inconclusive.
5. [Wikipedia search](#wikipedia-search). Insert the city in local script on the
   home page, wait 700 ms and press Enter. Wheel 625 px at (630,550) as soon as
   the heading matches and the body has over 800 characters. Seven hosts missed
   the scroll. On Arabic the host reported 625 while the article still had zero.

   Repeat in Chromium at 1200 by 780, navigating directly to each article and
   dispatching one wheel on the canvas at commit. On Arabic, Hebrew, Hindi,
   Thai, Persian, Korean and Chinese the old scrolling tree received it. The
   unchanged engine reported 625 before first paint on all seven, but 4 s after
   paint the articles were at zero. With #1132 both the host and the article
   reached 625 on all seven. One run per article and engine.

   Without layers the event reached the new page before it had a scroll range.
   With a stylesheet held across the wheel, Chromium and Playwright WebKitGTK
   reached 625. The engine stayed at zero with either text direction. With #1132
   the host, document and visible band agree at 625 with and without layers.
   After paint a wide page scrolled to -230 horizontally in right-to-left text
   and 230 in left-to-right text, before and after the change.

## Open observations by affected site count

- Two travel sites. Open Google Flights or Booking.com, dismiss optional overlays,
  type Paris, select the first matching result and open the calendar. On Flights
  the consent page blocked Lite and WebKit. Both native browsers selected December
  31 on Booking.com. On Lite a sign-in overlay appeared after typing. Waiting for
  it, dismissing it with Escape and typing again gave suggestions at 23.8 s and
  the selected date at 26.0 s from navigation. The table keeps the original wait.
  Kayak used localized controls or a challenge. Rome2Rio showed a verification page,
  Trainline an overlay. No reservations were made.
- One map site. On Google Maps London with touch enabled, scroll down and reject
  optional cookies. The Lite run initially stopped at consent. A retry reached
  Google's browser update notice (#670). Both native browsers reached London
  with their usual identities. In a repeat with the WebKitGTK mobile user agent,
  390 by 844 and touch, Playwright WebKitGTK reached the map controls with
  `isMobile` off. With it on, the map returned HTTP 200 after consent, then
  navigated to the same update notice as Lite. WebKit's list has no Maps
  exception and #671 excludes local additions. A separate Lite desktop run without
  touch reached the map at 10.0 s. Drag from (730,415) to (885,373), then wheel
  up 300 px. The map reached zoom 13 from 12 at 14.4 s, with no further change
  in the URL zoom after synthetic touch input.
- One shop. On Demoblaze, click Laptops as soon as visible. Lite logged a missing
  byCat function. The Sony laptop was already in the list, so the successful cart
  row verifies adding it but does not establish that the filter worked.
- One Bootstrap site. Open the offcanvas example and immediately press Escape. The
  close check timed out in all three. The modal, dropdown, popover and form initially
  missed early clicks on Lite. Waiting for the Bootstrap script and complete document
  before clicking gave the results below.
- One MDN PWA. Open Cycle Tracker, await worker readiness, reload online then offline.
  WebKit reported a null worker response. Lite showed the form but logged the same
  worker error on the first run. That error was absent on a repeat. Reaching a
  controlled document alone does not prove offline storage.

## Reading the flows

- Editing times end at a duplicate after paste. Type Zebra, compose Japanese text
  (U+65E5 U+672C), select the last two characters with Shift+Left twice, copy, Right,
  paste, then undo. Undo checks for one copy remaining. The shorter copy cases skip
  composition. The Lite host has clipboard write permission. Chromium and Lite used
  a composition via CDP. WebKit used synthetic composition events and insertText.
  The public landing pages did not expose reliable editable targets for Tiptap, Quill
  and CKEditor. Their rows use embedded examples of StarterKit 2.11.5, Snow 2.0.3 and
  Classic 41.4.2. TinyMCE ran in a public iframe.
- Navigation checks a linked path and body after reload. A second pass for Vue,
  Angular components, GitHub and Solid waits for page readiness, checks the title
  and verifies a new document. Vue added .html after navigation. TodoMVC adds Walk
  and Read, completes Walk, then filters completed items. Both apps lost the filter
  result on reload in all three runs.
- Maps use a 155 px drag to the right and 42 up, wheel delta Y of -300, then a
  two-finger spread where CDP is available. No native WebKit pinch. Leaflet zooms
  went from 13 to 15 to 17 and 10 to 12 to 14 on Lite, OpenStreetMap from 12 to
  14 to 16. Mapbox was initially blank and MapLibre blue. Targeting the visible map
  frame after another 14.5 s showed tiles in both. The later Lite runs timed out
  before confirming pinch. Google Maps initially showed consent in all three.
- Grid notes. DataTables, Grid.js and Tabulator times are to a changed first cell
  after clicking the first header, before pressing Right, Down and scrolling.
  DataTables Next worked, the disabled check after Last failed in all three.
  AG Grid uses an aria-sort change. The first wheel in a repeat at the grid center
  moved the outer page 188 px in both Lite and Chromium. The grid uses
  `.ag-grid-viewport` and has no `.ag-body-viewport`. Center it in the window and
  wheel 625 px over a data cell three quarters down the viewport. In both browsers
  its scrollTop went from 0 to 625 and the row under the pointer from 2 to 17,
  with the page still at 188. WebKit did not expose the expected header in time.
  The Handsontable
  public demo path gave 404, so the tests used an embedded 80-row grid with version
  14.6.1. Edit Item 1 to Sample and undo, or sort Price, expand the selection with
  Shift+Down and Shift+Right and wheel down 510 px.
- File selection stops before upload. The Selenium link did not produce a download
  event. The separate download used a text attachment from a test server. The CSP
  form allows only a script with a nonce, and checks an invalid email then a valid
  one. The embedded form uses srcdoc. On Selenium the Chromium datalist test
  navigated to a result page instead of preserving the input.
- Video controls use generated VP8 clips, WebVTT and the fullscreen API. WebKit
  reported fullscreen but its screenshot was black. The WAV test seeks to 4 s
  before pausing. Graphics samples follow a drag and wheel or Space, Left, Down,
  Right, Down, Left, Up. Tetris and Breakout moved. 2048 showed the tutorial.
  Consent covered Snake and both
  native Dino pages. In WebGL Aquarium Lite showed fish on white while textures
  were loading. A later shot after load showed the full tank. The WebGPU sample
  reported the API missing on Lite and WebKit and no adapter on Chromium.

## Editing

| Flow | Lite | WebKit | Chromium | CPU | Errors | Follow-up |
| --- | ---: | ---: | ---: | --- | --- | --- |
| [ProseMirror basic](https://prosemirror.net/examples/basic/) | 4.2 | 2.5 | 3.3 | 9.9/1.5/1.9 | 0/0/0 | Undo YYY |
| [ProseMirror menu](https://prosemirror.net/examples/menu/) | 4.5 | 2.4 | 3.3 | 9.2/0.6/1.4 | 0/0/0 | Undo NNN |
| [ProseMirror schema](https://prosemirror.net/examples/schema/) | 4.8 | 2.4 | 2.5 | 9.5/0.7/1.1 | 0/0/0 | Undo YYY |
| [CodeMirror home](https://codemirror.net/) | 4.5 | 2.8 | 3.0 | 9.5/1.6/1.5 | 0/0/0 | Undo YYY |
| [CodeMirror language](https://codemirror.net/examples/lang-package/) | 5.2 | 2.5 | 2.7 | 11.3/1.1/1.2 | 0/0/0 | Undo YYY |
| [Lexical playground](https://playground.lexical.dev/) | 5.8 | 3.2 | 3.4 | 15.7/3.3/2.8 | 0/0/0 | Undo YNY |
| [Monaco editor](https://microsoft.github.io/monaco-editor/) | x | 3.3 | 3.8 |  | 0/0/0 | Fixed by 0430 |
| [TinyMCE iframe](https://the-internet.herokuapp.com/iframe) | 12.2 | 12.5 | 8.1 |  | 0/1/1 | Undo YNY |
| Tiptap StarterKit | 3.4 | 6.4 | 3.7 |  | 0/0/0 | Undo YYY |
| Quill Snow | 5.4 | 5.6 | 3.7 |  | 0/0/0 | Undo YYN |
| CKEditor Classic | 5.7 | 8.4 | 3.7 |  | 0/0/0 | Undo YNY |
| Editable div, copy ra | 4.6 | 2.8 | 2.7 | 5.5/0.6/0.3 | 0/0/0 |  |
| [ProseMirror, copy ra](https://prosemirror.net/examples/basic/) | 6.2 | 3.2 | 4.1 | 9.6/1.0/1.9 | 0/0/0 | HTML hid text loss |
| [CodeMirror, copy ra](https://codemirror.net/) | 8.4 | 3.5 | 3.5 | 10.5/1.6/1.5 | 0/0/0 |  |

## Navigation and reload

| Flow | Lite | WebKit | Chromium | CPU | Errors | Follow-up |
| --- | ---: | ---: | ---: | --- | --- | --- |
| [React Learn to Installation](https://react.dev/learn) | 5.4 | 2.1 | 4.2 | 14.8/3.1/9.2 | 0/0/0 |  |
| [Vue introduction to Ways of Using Vue](https://vuejs.org/guide/introduction.html) | 5.9 | 6.3 | x |  | 0/0/0 |  |
| [Svelte to Getting started](https://svelte.dev/docs/svelte/overview) | 3.1 | 1.5 | 1.8 | 9.2/2.6/2.6 | 0/0/0 |  |
| [SvelteKit to Creating a project](https://svelte.dev/docs/kit/introduction) | 3.2 | 1.5 | 1.9 | 9.4/2.3/2.5 | 0/0/0 |  |
| [Angular overview to Essentials](https://angular.dev/overview) | 4.3 | 5.0 | x |  | 0/0/0 |  |
| [Angular components to Essentials](https://angular.dev/guide/components) | 8.1 | x | 5.3 |  | 0/0/0 |  |
| [Nuxt to Installation](https://nuxt.com/docs) | 5.8 | 4.0 | 4.7 | 15.2/6.0/10.7 | 0/0/0 |  |
| [Astro to Upgrade](https://docs.astro.build/en/getting-started/) | 5.6 | 2.4 | 2.6 | 13.5/2.9/3.1 | 0/0/0 |  |
| [Vite to Features](https://vite.dev/guide/) | 5.4 | 2.1 | 1.8 | 12.3/2.8/3.1 | 1/0/0 |  |
| [Rust book to Installation](https://doc.rust-lang.org/book/) | 4.8 | 1.9 | 2.1 | 10.4/1.3/1.5 | 0/0/1 |  |
| [MDN Document to DOM](https://developer.mozilla.org/en-US/docs/Web/API/Document) | 7.3 | 2.4 | 4.7 | 15.2/3.8/7.2 | 1/1/1 |  |
| [GitHub repository to owner](https://github.com/BrowserProject/browser-lite) | 15.6 | 11.8 | 6.0 |  | 1/0/0 |  |
| [Solid to Quick start](https://docs.solidjs.com/) | 6.6 | 7.1 | x |  | 0/0/0 |  |
| [React TodoMVC, complete and filter](https://todomvc.com/examples/react/dist/) | 8.6 | 10.7 | 4.5 |  | 0/0/0 | Reload xxx |
| [Vue TodoMVC, complete and filter](https://todomvc.com/examples/vue/dist/) | 5.1 | 6.0 | 3.3 |  | 0/0/0 | Reload xxx |

## Wikipedia search

| Flow | Lite | WebKit | Chromium | CPU | Errors | Follow-up |
| --- | ---: | ---: | ---: | --- | --- | --- |
| [Wikipedia Arabic Cairo](https://ar.wikipedia.org/) | 5.5 | 3.5 | 3.8 | 14.0/4.4/5.5 | 0/0/0 | Wheel xYY |
| [Wikipedia Hebrew Jerusalem](https://he.wikipedia.org/) | 6.2 | 3.5 | 2.8 | 14.2/3.8/5.3 | 0/0/0 | Wheel xYY |
| [Wikipedia Hindi Delhi](https://hi.wikipedia.org/) | 6.0 | x | 3.4 |  | 0/0/0 | Wheel xxY |
| [Wikipedia Thai Bangkok](https://th.wikipedia.org/) | 5.6 | 2.6 | 5.7 | 15.3/3.2/12.9 | 0/0/0 | Wheel xYY |
| [Wikipedia Japanese Tokyo](https://ja.wikipedia.org/) | 4.7 | 2.2 | x |  | 0/0/0 | Wheel YYx |
| [Wikipedia Bengali Dhaka](https://bn.wikipedia.org/) | 5.2 | 3.3 | 4.3 | 13.7/2.4/5.7 | 0/0/0 | Wheel YYY |
| [Wikipedia Persian Tehran](https://fa.wikipedia.org/) | 7.4 | 3.9 | 5.1 | 14.0/3.3/5.3 | 0/0/0 | Wheel xYY |
| [Wikipedia Korean Seoul](https://ko.wikipedia.org/) | 5.9 | x | 5.3 |  | 0/0/0 | Wheel xxY |
| [Wikipedia Chinese Shanghai](https://zh.wikipedia.org/) | 6.0 | 3.3 | 6.1 | 12.9/2.3/12.7 | 0/0/0 | Wheel xYY |
| [Wikipedia Tamil Chennai](https://ta.wikipedia.org/) | 7.7 | 3.2 | 4.8 | 13.5/2.0/5.0 | 0/0/0 | Wheel YYY |

## Maps

| Flow | Lite | WebKit | Chromium | CPU | Errors | Follow-up |
| --- | ---: | ---: | ---: | --- | --- | --- |
| [Leaflet quick start](https://leafletjs.com/examples/quick-start/example.html) | 6.1 | 4.6 | 4.0 | 11.8/3.0/4.1 | 0/0/0 | Pinch L/C 7.6 / 6.3 |
| [Leaflet layer control](https://leafletjs.com/examples/layers-control/example.html) | 6.4 | 4.1 | 4.0 | 10.7/1.9/4.4 | 0/0/0 | Pinch L/C 7.9 / 5.6 |
| [OpenStreetMap London](https://www.openstreetmap.org/#map=12/51.5065/-0.1275) | 7.9 | 5.7 | 4.8 | 17.7/5.6/6.1 | 1/1/0 | Pinch L/C 9.5 / 7.2 |
| [OpenLayers Simple Map](https://openlayers.org/en/latest/examples/simple.html) | ~5.7 | ~4.6 | ~4.3 | 14.7/2.4/4.3 | 0/0/0 | Pinch L/C 7.1 / 6.4 |
| [Mapbox Simple Map](https://docs.mapbox.com/mapbox-gl-js/example/simple-map/) | ~10.3 | ~7.7 | ~7.4 | 26.0/11.7/19.6 | 0/3/3 | Pinch L/C 12.3 / 10.5 |
| [MapLibre Display a map](https://maplibre.org/maplibre-gl-js/docs/examples/display-a-map/) | ~6.6 | ~5.8 | ~9.8 | 15.2/8.7/26.5 | 0/0/0 | Pinch L/C 8.2 / 16.4 |
| [Google Maps London, touch host](https://www.google.com/maps/@51.507,-0.127,12z) | x | ~34.7 | ~14.6 |  | 0/0/0 | Pinch L/C x / 18.0 |

## Products and dates

| Flow | Lite | WebKit | Chromium | CPU | Errors | Follow-up |
| --- | ---: | ---: | ---: | --- | --- | --- |
| [Books to Scrape, Travel, first book, return](https://books.toscrape.com/) | 7.0 | 9.3 | 7.5 |  | 0/0/1 |  |
| [Toolshop, Pliers, first item, cart count two](https://practicesoftwaretesting.com/) | 11.3 | 12.3 | 4.2 |  | 2/3/3 | Cart YYY |
| [Demo Web Shop, sneaker color, cart row](https://demowebshop.tricentis.com/blue-and-green-sneaker) | 6.9 | 14.0 | 6.4 |  | 0/5/1 |  |
| [Demoblaze, Laptops, Sony Vaio i5, cart row](https://www.demoblaze.com/) | 8.1 | 21.7 | 5.6 |  | 2/1/0 |  |
| [Google Flights](https://www.google.com/travel/flights) | x | x | 9.3 |  | 0/0/0 | Calendar xxY |
| [Booking.com, dismiss overlay, Paris suggestions](https://www.booking.com/) | x | 29.2 | 10.7 |  | 0/0/1 | Calendar xYY |
| [Kayak](https://www.kayak.com/) | x | x | x |  | 0/0/1 | Calendar xxx |
| [Rome2Rio](https://www.rome2rio.com/) | x | x | x |  | 2/5/3 | Calendar xxx |
| [Trainline](https://www.thetrainline.com/) | x | x | x |  | 4/1/1 | Calendar xxx |
| [Flatpickr, open and choose 17](https://flatpickr.js.org/examples/) | 4.7 | 5.6 | 2.7 |  | 0/0/0 |  |
| [jQuery UI date picker, choose 17](https://jqueryui.com/resources/demos/datepicker/default.html) | 1.7 | 6.4 | 2.2 |  | 0/0/0 |  |
| [jQuery UI other months, choose 17](https://jqueryui.com/resources/demos/datepicker/other-months.html) | 1.8 | 3.2 | 2.0 |  | 0/0/0 |  |
| [Date Range Picker, choose 17](https://www.daterangepicker.com/) | x | x | x |  | 0/1/0 |  |

## Grids

| Flow | Lite | WebKit | Chromium | CPU | Errors | Follow-up |
| --- | ---: | ---: | ---: | --- | --- | --- |
| [DataTables zero configuration, sort Name, arrows, wheel](https://datatables.net/examples/basic_init/zero_configuration.html) | 14.0 | 9.8 | 3.7 |  | 0/0/0 | See grid notes |
| [DataTables alternative paging, sort Name, arrows, wheel](https://datatables.net/examples/basic_init/alt_pagination.html) | 2.2 | 3.0 | 1.9 |  | 0/0/0 | See grid notes |
| [DataTables, filter Tokyo then clear](https://datatables.net/examples/basic_init/zero_configuration.html) | 4.3 | 6.1 | 3.8 |  | 0/0/0 | Filter then clear |
| [DataTables, next page](https://datatables.net/examples/basic_init/zero_configuration.html) | 1.3 | 1.2 | 1.9 |  | 0/0/0 | Last xxx |
| [AG Grid, sort a named column](https://www.ag-grid.com/example/) | 22.2 | x | 8.6 |  | 0/0/0 | See grid notes |
| Handsontable, edit then undo | 3.6 | 3.4 | 2.7 |  | 0/0/0 |  |
| Handsontable, sort Price, extend selection, scroll | 3.2 | 3.0 | 2.5 |  | 0/0/0 |  |
| [Grid.js, changed first cell](https://gridjs.io/) | 4.8 | 14.8 | 2.4 |  | 0/0/0 | See grid notes |
| [Tabulator, changed first cell](https://tabulator.info/) | 3.7 | 7.6 | 2.6 |  | 0/0/0 | See grid notes |

## Controls and forms

| Flow | Lite | WebKit | Chromium | CPU | Errors | Follow-up |
| --- | ---: | ---: | ---: | --- | --- | --- |
| [Drag A to B, check order](https://the-internet.herokuapp.com/drag_and_drop) | 3.9 | 2.0 | 2.3 | 7.6/1.0/0.8 | 0/1/1 |  |
| [Select demo.txt, check filename](https://the-internet.herokuapp.com/upload) | 2.9 | 1.6 | 1.8 | 6.8/0.7/0.8 | 0/1/1 |  |
| [Selenium text file download](https://www.selenium.dev/selenium/web/downloads/download.html) | x | x | x |  | 0/0/0 |  |
| [Wheel three times, check added blocks](https://the-internet.herokuapp.com/infinite_scroll) | 4.0 | 3.5 | 4.7 | 6.9/0.9/0.5 | 0/1/1 |  |
| [Focus dropdown, End and Enter](https://the-internet.herokuapp.com/dropdown) | 3.5 | 1.5 | 2.0 | 6.0/0.5/0.4 | 0/1/1 |  |
| [Confirm, prompt, check answer](https://the-internet.herokuapp.com/javascript_alerts) | 3.3 | 3.0 | 2.0 | 7.1/0.9/0.7 | 0/1/1 |  |
| [Enable, enter Monday, disable](https://the-internet.herokuapp.com/dynamic_controls) | 10.2 | 8.4 | 8.4 | 12.4/2.5/2.4 | 0/1/1 |  |
| [Read middle and bottom nested frames](https://the-internet.herokuapp.com/nested_frames) | 1.5 | 0.8 | 0.7 | 3.5/0.3/0.2 | 0/0/0 |  |
| [Dismiss entry ad, reopen](https://the-internet.herokuapp.com/entry_ad) | x | x | x |  | 0/1/1 |  |
| [Left, Right and Escape in field](https://the-internet.herokuapp.com/key_presses) | 3.6 | 1.8 | 1.9 | 6.6/0.8/0.8 | 0/1/1 |  |
| [Range, Home, three steps to 1.5](https://the-internet.herokuapp.com/horizontal_slider) | 3.5 | 3.1 | x |  | 0/1/1 |  |
| [Selenium datalist, San, Down, Enter](https://www.selenium.dev/selenium/web/web-form.html) | 4.6 | 1.2 | x |  | 0/0/0 | Prefix only |
| [Bootstrap, invalid form, correct username](https://getbootstrap.com/docs/5.3/forms/validation/) | 10.0 | 11.4 | 8.8 |  | 0/0/0 |  |
| [Bootstrap modal](https://getbootstrap.com/docs/5.3/components/modal/) | 10.3 | 8.0 | 5.1 |  | 0/0/0 |  |
| [Bootstrap dropdown](https://getbootstrap.com/docs/5.3/components/dropdowns/) | 4.6 | 6.0 | 5.3 |  | 0/0/0 |  |
| [Bootstrap popover](https://getbootstrap.com/docs/5.3/components/popovers/) | 5.3 | 5.3 | 6.1 |  | 0/0/0 |  |
| [Bootstrap collapse](https://getbootstrap.com/docs/5.3/components/collapse/) | 5.3 | 6.7 | 5.5 |  | 0/0/0 |  |
| [Bootstrap offcanvas, open](https://getbootstrap.com/docs/5.3/components/offcanvas/) | 3.2 | 2.8 | 2.0 |  | 0/0/0 | Close xxx |
| Strict CSP, invalid email, correct and validate | 3.7 | 2.4 | 2.8 | 5.0/0.6/2.2 | 0/0/0 |  |
| Embedded form, type July, Tab, Enter | 2.0 | 0.7 | 0.7 | 4.0/0.3/0.2 | 0/0/0 |  |

## Media, graphics and offline

| Flow | Lite | WebKit | Chromium | CPU | Errors | Follow-up |
| --- | ---: | ---: | ---: | --- | --- | --- |
| Play video, turn captions on | 2.0 | 0.9 | 0.8 | 5.1/0.9/0.4 | 0/0/0 |  |
| Play at 180p, switch to 360p | 1.1 | 1.0 | 0.8 | 2.2/0.6/0.3 | 0/0/0 |  |
| Play video, enter fullscreen | 0.9 | 0.9 | 0.8 | 1.7/0.5/0.3 | 0/0/0 | Black frame W |
| Play WAV, seek to 4 s, pause | 5.2 | 4.8 | 4.9 | 2.4/0.8/0.6 | 0/0/0 |  |
| Save text file, verify completion | 0.9 | 0.8 | 0.8 | 0.6/0.1/0.2 | 0/0/0 |  |
| Save Oslo, worker control, offline reload | x | 3.4 | 1.9 |  | 1/0/0 | See #1101 |
| [Three.js cube, drag and wheel](https://threejs.org/examples/webgl_geometry_cube.html) | ~4.3 | ~4.1 | ~3.7 | 8.2/5.2/9.4 | 0/0/0 |  |
| [WebGL Aquarium, drag and wheel](https://webglsamples.org/aquarium/aquarium.html) | ~6.1 | ~7.1 | ~8.3 | 13.3/5.4/21.2 | 0/0/0 |  |
| [WebGPU cube, unavailable message](https://webgpu.github.io/webgpu-samples/sample/rotatingCube/) | ~3.7 | ~3.4 | ~3.2 | 1.2/0.6/0.3 | 2/2/2 | No adapter |
| [Air Horner, install and reload offline](https://airhorner.com/) | x | 3.5 | 2.3 |  | 0/4/1 | L painted, see #1101 |
| [MDN cycle tracker, install and reload offline](https://mdn.github.io/pwa-examples/cycletracker/service_workers/) | 3.0 | x | 1.9 |  | 2/3/0 |  |
| [Squoosh, install and reload offline](https://squoosh.app/) | 5.2 | 2.6 | 4.4 | 13.6/3.5/6.5 | 1/3/0 |  |
| [Play Snake](https://playsnake.org/) | x | x | x |  | 0/0/0 |  |
| [2048 tutorial, Space and arrows](https://play2048.co/) | ~5.7 | ~3.2 | ~3.3 | 14.3/4.0/7.2 | 0/3/0 | Tutorial only |
| [Chrome Dino, Space and arrows](https://chromedino.com/) | ~5.4 | ~3.0 | ~3.5 | 9.1/4.1/3.8 | 0/0/0 | Consent W/C |
| [Tetris, Space and arrows](https://codeincomplete.com/games/tetris/) | ~2.9 | ~2.9 | ~3.0 | 2.3/1.4/1.7 | 0/0/0 |  |
| [MDN Breakout, Space and arrows](https://end3r.github.io/Gamedev-Canvas-workshop/lesson10.html) | ~2.6 | ~2.8 | ~2.5 | 4.9/1.8/2.2 | 0/0/0 |  |
| [MDN flower MP4, play and pause](https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4) | x | 5.6 | 0.5 |  | 0/1/0 | May include ended |
| [MDN T-Rex MP3, play and pause](https://interactive-examples.mdn.mozilla.net/media/cc0-audio/t-rex-roar.mp3) | 4.3 | 2.6 | 2.6 | 6.5/0.8/0.7 | 0/1/0 | May include ended |
