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
| 11 | **Shadow DOM / web components** | no `pierce` anywhere; `document.querySelector` stops at a shadow boundary | AX clicks can work (backendNodeId + quads) while `click`/`fill`/`text`/`html` silently miss — inconsistent and confusing to debug | ~2h (deep-query helper walking open shadow roots) |
| 12 | **Click hit-testing / actionability** | ✅ `axClick` runs `AX_HIT_TEST_HELPER` first: actionability reasons (`display:none`, `visibility`, `opacity:0`, `:disabled`, `aria-hidden`, no box), then probes candidate points with `elementFromPoint` and clicks the first that resolves to the element (or a descendant), re-scrolling on up to 5 attempts | the refusal **names the covering element** (`covered by <div#hitOverlay.cookie-banner>`) and says to pass `force:true`; `pointer-events:none` targets click through with an explicit note instead of a false refusal | — |
| 13 | **Drag & drop** | none | can't drag between elements or coords (Kanban boards, sliders, sortable lists, drop-zone uploads) | ~1h (`Input.dispatchMouseEvent` press/move/release sequence) |
| 14 | **Response bodies / HAR** | `network` records requests only | can't inspect a JSON API reply or an XHR payload | ~1h (`Network.getResponseBody`, filter, `har` export) |
| 15 | **Storage & cookies** | none | no `getCookies`/`setCookie`, no localStorage/sessionStorage read-write, no storageState save/restore for reusing a session | ~2h |
| 16 | **Emulation beyond viewport** | `setViewport` only | no `emulateMedia` (dark mode / print), geolocation, timezone/locale, offline, network throttling, permission grants | ~2h |
| 17 | **Request interception & HTTP auth** | none | no `Fetch.enable` mocking; JS dialogs are covered but `Fetch.authRequired` (HTTP basic auth) is not | ~3h |
| 18 | **`printToPDF` / clipboard / `Performance`** | none | no PDF export, no clipboard read-write, no metrics or tracing | ~2h |
| 19 | **`hover` by `elementIndex`** | selector or `x,y` only | asymmetry with every other AX action | ~15 min |
| 20 | **`axTree` ergonomics** | full tree, no filters | real pages produce enormous trees that eat context; Codex filters to interesting nodes | ~1h (role/name filter, depth cap, `interestingOnly`) |

### Suggested order

1. `axUploadFiles` (#7, partial) — cheap, high value, no new concepts.
2. Click hit-testing (#12) — prevents a whole class of "the click did nothing" reports.
3. Multi-select + autofill (#6) — closes the last original checklist item.
4. Downloads (#7, rest).
5. iframes (#10) — the expensive one; do it when a real task needs it.
6. `hover` by index (#19) and `axTree` filters (#20) — small quality-of-life, good filler work.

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
  select/option, autofill and upload/chooser sections (~168 checks; needs the extension
  connected to that port's server). Dialogs and file choosers must run in a **focused** tab —
  Chrome suppresses JS dialogs in background tabs and only opens the chooser UI for a visible
  one (that cost a debugging detour).
- `scripts/e2e-ax/check-format.js` — unit-checks the server-side `formatResult` for the new
  actions (no browser needed).
- `scripts/e2e-ax/check-helper.js` — verifies the page-side helper template literals parse.
- `scripts/e2e-ax/check-method-parity.js` — no browser needed: cross-checks the `ext_browser`
  **enum** in `tools.ts`, the **dispatch switch** in `background.js`, and the **formatter**
  cases in `browser-ext.ts`. Catches the silent drift bug this round had: an enum name
  with no dispatch case (`detachAll` — the model could call it, the extension answered
  "Unknown method").
- `scripts/e2e-ax/preflight-helpers.js` — **run this first.** Renders `captureAxTree`
  and every page-side helper against the *real* `features.html` over Playwright's CDP
  session, using the same `DOM.resolveNode` → `Runtime.callFunctionOn` path the extension
  uses. 50 checks, no extension or Yuki server needed, so a live-suite failure is
  never a guessing game about Chrome's AX role/name spellings.
- `scripts/e2e-ax/probe-axtree.js` — dumps the rendered AX tree (roles, names, `idx=`,
  `option=`, `|selected`/`|disabled` markers) plus fixture geometry. Use it when an
  e2e selector stops matching.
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
