# Yuki vs Codex Browser Extension — Feature Gap Tracker

> **Status note (Nov 2026):** Items #1–5 (AX action layer) and #8–9 (dialogs, waits, session,
> viewport, element screenshot, reading mode) are implemented and e2e-verified.
> Items #6 (select option / form autofill) and #7 (file upload/download) remain, plus the
> audit gaps #10–#20 below (iframe/shadow-DOM coverage, click hit-testing, drag & drop,
> response bodies, storage, emulation, …) which were never on the original Codex checklist.
> All new methods are wired through `extension/background.js` → `extension/PROTOCOL.md`
> → `src/server/browser-ext.ts` (`formatResult`) → `src/server/tools.ts` (`ext_browser`).

## Legend
- ✅ **Done** — implemented in `extension/background.js`, wired into `src/server`, e2e-verified.
- ⬜ **Not done** — Codex browser-use capability we have not built yet.

---

## Implemented (#1–5, #8–9)

| # | Feature | Yuki method(s) | Status |
|---|---------|----------------|--------|
| 1 | Accessibility-tree snapshot with stable per-page element indices | `axTree` | ✅ |
| 2 | Click an element by AX index (scroll-into-view + real mouse event) | `axClick` | ✅ |
| 3 | Set values on form controls (input, textarea, select, checkbox/radio) via native setters | `axSetValue` | ✅ |
| 4 | Editor-aware trusted typing (rawKeyDown + `insertParagraph`/`insertTab`) | `axType` | ✅ |
| 5 | Key press + text selection on an AX-indexed element | `axPressKey`, `axSelectText` | ✅ |
| 8a | Dialog handling (`alert`/`confirm`/`prompt`/`beforeunload`) | `dialogList`, `handleDialog` | ✅ |
| 8b | Conditional waits | `waitFor` (`element`/`text`/`url`/`networkIdle`/`load`/`dialog`) | ✅ |
| 9a | Session / tab-group hygiene, background tabs | `nameSession` (+ `createTab{active:false}` auto-joins the group) | ✅ |
| 9b | Viewport control | `setViewport` (DPR-compensated, `reset` restores) | ✅ |
| 9c | Per-element screenshot | `axScreenshot` (viewport shot + OffscreenCanvas crop) | ✅ |
| 9d | Reading mode (page → markdown) | `readPage` | ✅ |

## Remaining (#6–7) — done, except downloads

| # | Codex capability | Status |
|---|------------------|--------|
| 6 | **Select option** + **form autofill** | ✅ `axSelectOption`, `axAutoFill`, multi-select, ARIA fallbacks |
| 7 | **File upload / download** | ✅ uploads + file-chooser interception · ⛱ downloads still open |

### #6 — select option / form autofill (done)

- **`axSelectOption:{elementIndex, optionIndex|option|value}`** — three ways to pick, in that
  preference order: the AX node *is* an `<option>`, an ordinal/label/value on a `<select>`, or
  an ARIA widget. Every failure lists `Available options: 0:"Apple"(value=apple) …` so the model
  retries with a real option instead of guessing again.
- **Option ordinals in the tree** — `axTree` annotates option-role children with `option=N`
  (counted among sibling option roles, because a native `<select>` nests them under a
  `MenuListPopup` node, so `parentId` alone is not enough) plus `|selected` / `|disabled`
  markers so the model can confirm a pick took.
- **Multi-select** — `axSetValue` takes an array *or* a `"Rust, Go"` string on a
  `<select multiple>`; the whole selection is replaced in one call and the result lists every
  option kept. Needed `listbox`/`menu` added to `AX_SETTABLE_ROLES`: Chrome renders a
  `<select multiple>` as **listbox**, so the path was rejected before it could run.
- **Batch autofill** — `axAutoFill:{fields:[{label|selector|name, value, optional}]}` resolves by
  `<label for>`, wrapping label, `aria-label(ledby)`, `name=` and `placeholder=`, then sets each
  field with `AX_SET_VALUE_HELPER` injected **verbatim** so the two can never drift apart.
  Reports `filled/total`, a readback per field, `skipped` for `optional` misses, and a retry
  hint naming the individual actions to use.
- **ARIA comboboxes/listboxes** — refuse a programmatic value and say what to do instead
  (`axTree` + `axClick` the option); `axSelectOption` falls back to a trusted click on
  whichever node the index pointed at.
- Covered by `check-ax-features.js` (62 checks against a real DOM) and
  `preflight-helpers.js` (50 checks against the real fixture page).

### #7 — file upload / download (upload done)

- **`axUploadFiles:{elementIndex|selector, files:["/abs/path"]}`** — `DOM.setFileInputFiles`
  against the `backendNodeId` `axTree` already resolved, so the AX "Choose File" *button* node
  **is** the `<input>` and can be filled directly (and a `display:none` input a human cannot
  reach is still settable).
- Facts pinned against real Chromium (`cdp-probe*.js`, `preflight-helpers.js`): CDP fires
  `input`+`change` itself; a non-`multiple` input **clamps to one file** (reported as
  `clamped`); a path that does not exist is accepted **silently** and lands with `size 0`
  — surfaced as a warning, since the extension has no filesystem of its own; `files: []`
  does **not** clear the control, the payload is `['']`.
- **File-chooser interception** — `axFileChooser:{action:"arm"|"list"|"answer"|"clear"}`.
  `Page.setInterceptFileChooserDialog` + `Page.fileChooserOpened` capture the chooser a page's
  own "Choose file" button opens (Shopify/Dropbox style) with its `mode` and `backendNodeId`.
  Interception survives navigation, but a pending chooser does **not** freeze the page (unlike
  a JS dialog) and cannot be dismissed with Escape — `action:"clear"` is what releases it.
- **Required fix:** `ensureAttached` never enabled `DOM.enable`, so `getContentQuads`,
  `getBoxModel`, `resolveNode` and `setFileInputFiles` were all silently unavailable.
- **Still open:** downloads (`Browser.setDownloadBehavior`, `Page.downloadWillBegin`,
  `downloadList` / `waitForDownload`) and drag-drop drop-zones (shares the drag item, #13 below).

---

## Additional gaps (Nov 2026 audit)

These were never on the original Codex parity checklist, but each is something Codex/Playwright
does and Yuki does not. Ordered by how often it bites a real task.

| # | Gap | Today | Why it matters | Rough work |
|---|-----|-------|----------------|-----------|
| 10 | **iframes** | `axTree` calls `Accessibility.getFullAXTree` on the tab target, so it is **main frame only**. No `contentDocument` walk, no per-frame sessions. | Stripe checkouts, embedded editors, comment widgets, embedded video are invisible to every AX action. Biggest hole in the set. | ~½ day (same-process frames + OOPIF via `Target.setAutoAttach`) |
| 11 | **Shadow DOM / web components** | ✅ one `DEEP_QUERY_BODY` (`__q`/`__qa`/`__inner`/`__shadowPath`/`__id`) injected verbatim into every selector-based command: `click`/`fill`/`type`/`hover`/`text`/`html`/`scrollTo`/`waitFor{element,text}`/`visibleElements`/`links`/`readPage`/`pageStructure`/`axAutoFill`/`axUploadFiles` and the full-page stitch's fixed-element hiding all pierce open shadow roots now | closes the "axClick worked, `fill` did nothing" asymmetry — the AX layer always crossed the boundary, the selector layer never did | — |
| 12 | **Click hit-testing / actionability** | ✅ `axClick` runs `AX_HIT_TEST_HELPER` first: actionability reasons (`display:none`, `visibility`, `opacity:0`, `:disabled`, `aria-hidden`, no box), then probes candidate points with `elementFromPoint` and clicks the first that resolves to the element (or a descendant), re-scrolling on up to 5 attempts | the refusal **names the covering element** (`covered by <div#hitOverlay.cookie-banner>`) and says to pass `force:true`; `pointer-events:none` targets click through with an explicit note instead of a false refusal | — |
| 13 | **Drag & drop** | none | can't drag between elements or coords. **Estimate corrected:** this is *two* features. Pointer drag (sliders, canvas, map pan, press-and-hold) really is ~15 min of `Input.dispatchMouseEvent` press → stepped moves → release (`axDrag`). HTML5 drag-and-drop (sortable lists, Kanban, drop-zone uploads) is **not** that — see the correction below. | pointer ~15m · HTML5 DnD ~2h behind a probe |
| 14 | **Response bodies / HAR** | ✅ `network{bodyOf\|bodyFor\|urlIncludes}` returns a captured reply's body via `Network.getResponseBody`, plus `network{har:true}` | — (this was the cheapest big win on the board: read the JSON the page already fetched, using the user's session — no token, no curl, no export) | — |
| 15 | **Storage & cookies** | ⬜ next up | no `getCookies`/`setCookie`, no localStorage/sessionStorage read-write, no storageState save/restore for reusing a session. Session reuse is the difference between "drive my real signed-in browser" and "re-auth every task", and it unlocks #16 cheaply. | ~2h |
| 16 | **Emulation beyond viewport** | `setViewport` only | no `emulateMedia` (dark mode / print), geolocation, timezone/locale, offline, network throttling, permission grants | ~2h |
| 17 | **Request interception & HTTP auth** | none | no `Fetch.enable` mocking; JS dialogs are covered but `Fetch.authRequired` (HTTP basic auth) is not | ~3h |
| 18 | **`printToPDF` / clipboard / `Performance`** | none | no PDF export, no clipboard read-write, no metrics or tracing. **Estimate corrected:** these are three unrelated shapes, not one ~2h block — `printToPDF` is literally one call, clipboard is *not in CDP at all* (see correction below), and tracing/`Performance` is a different reporting problem again. | PDF ~30m · clipboard ~2h · perf ~2h |
| 19 | **`hover` by `elementIndex`** | ✅ `hover{elementIndex}` (also `axUploadFiles`/`axScreenshot` share the AX resolve path now) | — | — |
| 20 | **`axTree` ergonomics** | ✅ `axTree{role,name,interestingOnly,maxDepth,limit,verbose}` | — | — |
| 21 | **Silent index loss from double truncation** | ✅ fixed — see note below | an `axTree` on a big page could report `indexed: 300` while every element past the cut had no `idx=` line, so the model literally could not reach its late-in-the-DOM targets | — |
| 22 | **AX staleness only compares URLs** | none | an SPA that re-renders without a URL change keeps stale indices: a detached node gives a decent "Re-run axTree" error, but a node that survived and *moved* silently acts on the wrong element. Needs a cheap identity re-check (role+name / `isConnected`) before acting, ideally recovering by re-capturing and reporting the new index. | ~1h |

### Corrections to the original estimates

- **#13 "~1h with `dispatchMouseEvent` press/move/release" was wrong for the cases that matter.**
  That recipe *is* the whole of pointer drag, and it is ~15 minutes of work (an `axDrag`
  with `elementIndex`/coords, press → stepped moves → release — not built yet, it simply
  earns its 15 minutes once something needs it). It does **not** cover HTML5 drag-and-drop:
  synthesized mouse events do not fire
  `dragstart`/`dragover`/`drop` with a usable `DataTransfer`. That needs
  `Input.dispatchDragEvent` (`dragStart`/`dragOver`/`drag`/`drop`) plus `Input.dragAndDropFiles`,
  and it should be probed headed-vs-headless the way the other CDP quirks were pinned before
  anyone commits to an ETA.
- **#18 clipboard is not a CDP call.** "Expose clipboard APIs in CDP" is still an open Chromium
  issue, so this means in-page `document.execCommand('copy')` / `navigator.clipboard` plus
  `Browser.grantPermissions(['clipboard-read','clipboard-write'])`, or synthetic paste key
  events. Different shape than the original one-liner implies.
- **Downloads (#7 rest): use `chrome.downloads`, not CDP.** `Browser.setDownloadBehavior` changes
  download behaviour *browser-wide* — on the user's real browser that means silently hijacking
  their download directory. An extension can instead use `chrome.downloads.query` /
  `onChanged` / `saveAs`, which is per-download and can land the file somewhere Yuki can then
  read. That's an extension-only advantage over headless and worth keeping.

### Priority order (re-ranked Dec 2026)

Ranked for the kind of work this tool is actually used for: logged-in SaaS dashboards, JSON
behind a session cookie, and text-first output.

1. ✅ **#20 `axTree` filters + #21 truncation fix** — not "quality-of-life filler" as first
   ranked: on real pages the unfiltered tree is both too big to read *and* silently losing
   actionable indices. Everything else in the AX layer depends on the tree being trustworthy.
   Shipped together with **#19 `hover` by index** (same resolve path, trivial on its own).
2. ✅ **#14 response bodies** — smallest diff for the largest capability jump: read the JSON a
   page already fetched, in the user's session. Also the escape hatch for WebGL/canvas UIs
   (Figma) where DOM scraping dies entirely. Slots into the existing `network` action, whose
   entries already carried `reqId` — all `getResponseBody` needs.
3. ✅ **#11 shadow DOM / deep query** — `axClick` already crossed shadow boundaries
   (backendNodeId + quads) while `click`/`fill`/`text`/`scrollTo`/`waitFor{element}`/
   `visibleElements` all stopped at one. That asymmetry produces "the AX call worked and the
   other one did nothing." One deep-query helper fixes every call site at once.
4. **#15 storage & cookies / storageState** — session reuse.
5. **Downloads (#7 rest)** — via `chrome.downloads` (see correction).
6. **#22 staleness identity check** — cheap hardening on a layer we now rely on heavily.
7. **#10 iframes** — still the biggest hole, still the most expensive (~½ day incl. OOPIF via
   `Target.setAutoAttach`), still the right call to defer until a real task needs it.
8. #13 HTML5 DnD · #16 emulation · #18 · #17 — in rough order of increasing cost per use.

---

## Hard-won implementation notes (Chrome quirks)

- **`Page.captureScreenshot` `clip` is unreliable.** In Chrome 158 the clip is offset by the
  browser window chrome: an element-sized clip lands on the wrong region and returns a blank
  (pure white) PNG. `axScreenshot` therefore captures the whole viewport and crops with
  `OffscreenCanvas` at `devicePixelRatio` scale.
- **`Emulation.setDeviceMetricsOverride` sizes the widget in *device* pixels** for desktop
  emulation (a 900×600 request yields an 818×545 CSS viewport at 1.1× DPR), so desktop
  requests are compensated by the display's DPR. The naive instinct for a narrow/"mobile"
  layout is to pass `mobile: true` — but that flag also re-runs Chrome's *viewport-meta
  fitting*, painting a `scale()` on the page, so a 390px ask reports ~704px. `setViewport`
  therefore pins the narrow layout with `fixedLayout: true` (keeping `mobile: false`), which
  treats width/height as exact CSS px. Either way it then measures `innerWidth`/`innerHeight`
  and corrects once (`achieved`/`matched`/`corrected`). `clearDeviceMetricsOverride` does
  **not** restore the widget size, so `reset` re-applies the size recorded before the first
  override.
- **Dialogs need `Page.enable`** (done in `ensureAttached`) and are captured from
  `Page.javascriptDialogOpening`. While a dialog is open the page's JS is blocked, so `waitFor`
  fails fast with a hint to call `handleDialog`.
- **Reading mode whitespace:** text nodes must not be trimmed individually, or inline tags glue
  words together (`the**first**paragraph`). Trim only at block boundaries.
- **`networkIdle`** needs a timestamp per captured request (`networkByTab` entries carry `at`).
- **The AX tree's truncation and its indices must be computed together.** The original bug:
  `captureAxTree` capped its own text at 60k chars, *then* `browser-ext.ts`'s `MAX_RESULT_CHARS`
  (40k) chopped again — so `indexed: N` advertised elements whose `idx=` lines had been thrown
  away. A **line** budget fixed it: the walk assigns an index only when the node's own line is
  actually emitted, and everything not shown is counted in `meta.dropped` rather than vanishing.
- **Shadow roots are not in `cloneNode` and not in `innerText`.** `readPage` had to switch to a
  manual deep clone (light-DOM children first, then the shadow root's own children) — a plain
  `root.cloneNode(true)` silently drops every web component's content. Likewise `text`/
  `waitFor{text}` read `document.body.innerText`, which never sees a shadow root's text;
  `__inner()` walks the roots, skipping a shadow root's nested elements (their host already
  covers them) and exact-substring duplicates (a slotted node is still a `document` node).
- **`getElementById` / `for=` / `aria-labelledby` are scoped to the shadow root the referrer
  lives in**, not the document — so autofill's label resolution needs an id lookup rooted at
  `el.getRootNode()`, not `document.getElementById`.
- **`querySelector` cannot reach a closed shadow root and there is no probe for one**
  (`el.shadowRoot` is `null` for both "closed" and "none"). So a closed-root miss is reported
  as an honest "not found" rather than a guess about a closed root.
- **DOM body cache for `getResponseBody` is bounded and drops streamed/blob bodies**, and
  traffic is only recorded **while the debugger is attached**. The body-read failure message
  says so and points at the fallback: re-navigate then read immediately, or `eval` +
  `fetch(url)` which uses the page's own session.
- **`DOM.requestNode({objectId})` answers `nodeId: 0` unless the frontend node index was
  already built by a `DOM.getDocument`.** The old light-DOM selector path called
  `getDocument`, so it worked by accident; routing selectors through the deep query removed
  that priming call and `describeNode({nodeId: 0})` then died with "Could not find node with
  given id" on *every* selector-based upload. `DOM.describeNode({ objectId })` needs no
  priming and is correct for nodes inside open shadow roots too.
- **Focus verification cannot use `document.activeElement === el`.** Once an element is inside
  a shadow root, `activeElement` is retargeted to the *host*, so the comparison is always
  false and a focus that worked reads as a failure — `AX_FOCUS_HELPER` threw "Could not focus
  accessibility element" on every shadow control (`axType`/`axSetValue` by index). Ask
  `el.getRootNode().activeElement` instead, which also works for closed roots.
- **`focusin` at the document level cannot see focus move between two controls in the same
  root**: no boundary is crossed, so Chrome dispatches nothing outside it, and the event's
  `target` is retargeted to the host regardless. Use `composedPath()[0]` for the real
  originator, and register a listener *inside* each root to observe intra-root moves.
- **Inline `style="display:none"` beats a stylesheet `:hover { display: inline-block }`**
   — specificity, not timing. A hover fixture written that way can never reveal anything even
  though `:hover` matches and `mouseover` fires (it cost a detour assuming `hoverCmd` was
  broken; the *fixture* was). Put the hidden state in a rule.
- **A truncated `axTree` cut can land entirely on header/ancestry lines and print zero
  indices.** Asserting "indexed lines == printed lines" then passes vacuously as `0 === 0` and
  hands an `undefined` index to the next action. Pick a limit known to contain an index, and
  assert the non-empty case explicitly.

## How to test a new item
1. Add the method + `case` to `extension/background.js` (dispatch switch).
2. Wire the result into `src/server/browser-ext.ts` (`formatResult`) and the `ext_browser`
   action enum in `src/server/tools.ts`.
3. Rebuild into dev (`npm run build:server`) and verify on the dev instance (port `3211` via
   `paths.json`, which is gitignored).
4. Drive it through `POST /api/browser-ext/cmd` on the dev server against
   `scripts/e2e-ax/features.html` (`node scripts/e2e-ax/serve.js` for the static page).

> **Extension targeting:** the popup has a **Live (3210) / Dev (3211)** picker, so a browser
> running the extension can be re-pointed at the dev server without touching the live one.
> Pick Dev, reload the extension if `background.js` changed, then run the suite against 3211.
> The toolbar icon goes orange while disconnected, which makes it obvious which browser is
> wired to which server.

## Test harness
- `scripts/e2e-ax/run-features.js [port]` — live e2e suite: #8/#9 plus the click hit-test,
  select/option, autofill, upload/chooser, `axTree` filters + truncation, `hover{elementIndex}`,
  the shadow-DOM read/write path and response bodies/HAR (255 checks; needs the extension
  connected to that port's server). Dialogs and file choosers must run in a **focused** tab —
  Chrome suppresses JS dialogs in background tabs and only opens the chooser UI for a visible
  one (that cost a debugging detour).
- `scripts/e2e-ax/run-live-ext.js [port]` — runs that suite without touching anyone's real
  browser: a **throwaway** Playwright profile with `extension/` loaded unpacked, pointed at the
  dev port, every command pinned to the browserId it launched. Headed is mandatory (headless
  Chromium never registers an unpacked extension).
- `scripts/e2e-ax/check-helper.js` — verifies the page-side helper template literals parse.
- `scripts/e2e-ax/check-format.js` — unit-checks the server-side `formatResult` for the new
  actions (no browser needed), including the `axTree` filter/truncation header, the numbered
  `network` list, a response body, a binary body, the HAR note, and the shadow-component
  attribution on `visibleElements`/`html`/`pageStructure`.
- `scripts/e2e-ax/check-ax-features.js` — no browser needed for the pure parts: renders
  `captureAxTree` (default pruning, `interestingOnly`, `role`/`name` filters, `maxDepth`, the
  line budget and its index accounting, cyclic `childIds`), sanitises params through
  `axTreeOpts`, and exercises `filterNetwork`/`findNetwork`/`buildHar` against a synthetic ring
  buffer — then runs the page-side helpers against a real DOM (112 checks).
- `scripts/e2e-ax/check-deep-query.js [staticPort]` — the shadow-DOM gate (#11): runs the real
  `DEEP_QUERY_BODY` and `READ_PAGE_HELPER` against `features.html` in headless Chromium, with
  the same page-eval shape `pageEval` uses. Proves light-DOM-first matching, two-level recursion,
  `__inner` dedupe, scoped `__id`, and that a closed root is an honest `null` rather than a throw.
  Also gates the two plumbing traps that only a live run would otherwise reveal: no
  selector → `backendNodeId` hop may use `DOM.requestNode`, and `AX_FOCUS_HELPER` must report
  success for a control inside a shadow root (41 checks).
- `scripts/e2e-ax/check-method-parity.js` — no browser needed: cross-checks the `ext_browser`
  **enum** in `tools.ts`, the **dispatch switch** in `background.js`, and the **formatter**
  cases in `browser-ext.ts`. Catches the silent drift bug this round had: an enum name
  with no dispatch case (`detachAll` — the model could call it, the extension answered
  "Unknown method").
- `scripts/e2e-ax/preflight-helpers.js` — **run this first.** Renders `captureAxTree`
  and every page-side helper against the *real* `features.html` over Playwright's CDP
  session, using the same `DOM.resolveNode` → `Runtime.callFunctionOn` path the extension
  uses. 52 checks, no extension or Yuki server needed, so a live-suite failure is
  never a guessing game about Chrome's AX role/name spellings.
- `scripts/e2e-ax/probe-axtree.js` — dumps the rendered AX tree (roles, names, `idx=`,
  `option=`, `|selected`/`|disabled` markers) plus fixture geometry. Use it when an
  e2e selector stops matching.
- `scripts/e2e-ax/probe-backendnode.js` — records the CDP semantics behind the selector →
  `backendNodeId` resolution. `DOM.requestNode({objectId})` answers `nodeId: 0` unless the
  frontend node index was already built by a `DOM.getDocument`, and `DOM.describeNode({nodeId:0})`
  then fails — the rewrite to deep query dropped that implicit priming call and every
  selector-based upload broke. `DOM.describeNode({objectId})` needs no priming and is correct
  for nodes inside open shadow roots too.
- `scripts/e2e-ax/probe-focus-shadow.js` — the three shadow/focus traps that looked like
  extension bugs: `document.activeElement` is retargeted to the host (so `activeElement === el`
  is a false negative for any shadow control), `focusin` at the document level cannot see focus
  move between two controls in the same root, and an inline `display:none` outranks a
  stylesheet `:hover` rule.
- `scripts/e2e-ax/probe-shadow.js` — prints raw ground truth for the deep query (root count,
  `__q`/`__qa` results, `__shadowPath` chains, `__inner` dedupe, scoped `__id`, AX node counts
  with and without `DOM.enable`). Use it to re-baseline a `check-deep-query.js` assertion.
- `scripts/e2e-ax/check-popup.js` — static wiring check: popup.html ids vs popup.js lookups
  vs the commands background.js actually handles, plus icon files on disk.
- `scripts/e2e-ax/verify-popup.js [port]` — loads `popup.html` + `popup.js` **verbatim** into a
  page with a stateful fake `chrome.runtime`, then asserts the popup's DOM/CSS/state machine
  (24 checks). It must open a **focused** tab: background tabs throttle their timers, so
  popup.js's self-refresh never fires and the UI looks frozen (that cost a debugging detour).
- `scripts/e2e-ax/png-sample.js` — PNG decoder/pixel sampler used to prove captures weren't blank.
- `scripts/e2e-ax/editor.html`, `features.html`, `serve.js` — test pages + static server.
- `scripts/make-off-icons.js` — regenerates the orange "not connected" toolbar icons
  (`extension/icons/icon{16,32,48,128}-off.png`); run it after changing the base icons.
