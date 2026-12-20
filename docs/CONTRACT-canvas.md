# Contract: phase 6, the design canvas

Built in two halves: Rust (`src-tauri/`) and the UI (`src/`). Phases 3–5 still hold (`CONTRACT-tools.md`, `CONTRACT-workspace.md`, `CONTRACT-attachments.md`). Phase 7 (recording) will reuse the preview webview and its DevTools connection, so keep that code reusable.

## 1. What the user gets
- A **Preview** button in the top bar opens a panel beside the chat (resizable split, the chat stays usable). It shows a local web app: `http://localhost:<port>` or `127.0.0.1`.
- **Address bar** with back, forward, reload and the URL. Only local addresses (`localhost`, `127.0.0.1`, `[::1]`, `*.localhost`) are allowed; anything else shows "The preview only opens local addresses".
- **Device bar**: Desktop (fills the panel), Laptop 1440, Tablet 820, Mobile 390 (with a phone frame). The page really renders at that width; when the panel is narrower than the device, the page is scaled down to fit (the zoom % is shown).
- **Rulers** along the top and left edge of the page, in page pixels (they follow the scale). Drag from a ruler to create a guide line; drag a guide back onto the ruler to remove it. ⇧R toggles rulers and guides.
- **Pick mode** (crosshair button, or P while the preview has focus): hovering highlights elements with a box and a label (`tag.class 320×48`); click picks one. A picked element becomes a numbered chip in the composer (like an attachment) carrying a crop screenshot, its outer HTML (trimmed to 2 KB), its selector and key computed styles. Esc leaves pick mode.
- **Start the dev server**: when the chat has a workspace folder and nothing answers on the address, the panel shows "Start the dev server" with the command it found (`npm run dev` / `pnpm dev` / `yarn dev` / `bun dev`, from package.json scripts `dev`, else `start`). It runs through phase 4's `run_command` with `background: true`, so it asks first, and appears in the Processes panel. The panel watches the log for the first `http://localhost:<port>` / `127.0.0.1:<port>` and opens it.
- **The AI can see and drive the preview**, with the tools in §4, in the normal tool loop. The system prompt tells it the preview is open, its URL and the device size.

## 2. How (Rust)
The preview is a **separate child webview** inside the main window (Tauri 2 multiwebview, `tauri` feature `unstable`, `Window::add_child`), label `preview`, positioned over the panel's page area by the UI. Not an iframe: a child webview has its own CoreWebView2, so DevTools calls target exactly the user's page (no cross-origin frames), and the app's own UI can never be driven by the AI.

- It loads only local addresses (check in `on_navigation`; refuse others). New windows (`target=_blank`) open in the preview itself.
- It gets no Tauri IPC: the preview page must not be able to call Altair's commands. Verify with a test that `window.__TAURI_INTERNALS__` is undefined there, and keep capabilities scoped to the `main` webview.
- **DevTools** via `webview.with_webview` → `ICoreWebView2::CallDevToolsProtocolMethod` (crate `webview2-com`, already in the tree at 0.39; use the same version). Events (console) via `GetDevToolsProtocolEventReceiver`. Wrap this in one small module (`devtools.rs`) with `async fn call(method, params) -> Value` so phase 7 can add `Page.startScreencast`.
- Rulers, guide markers and the device frame are drawn by the UI around/over the panel; the pick-mode highlight and the guide lines across the page are drawn **inside** the page by a script injected in an isolated world (`Page.createIsolatedWorld`, a closed shadow root, `pointer-events: none`), so the page can't see or fake them. That overlay is hidden while a screenshot, pick crop or recording is taken.

### Commands
| Command | Args | Returns |
| --- | --- | --- |
| `preview_open` | `{ url, bounds: {x,y,width,height}, scale }` | `{ url }`. Creates the webview if needed, navigates. 400 for non-local URLs. |
| `preview_bounds` | `{ bounds, scale, visible }` | null. Moves/resizes; `scale` sets the WebView2 zoom (`SetZoomFactor`) so a 1440 px page fits; `visible:false` hides it (when a modal or menu covers it). |
| `preview_nav` | `{ action: 'back'\|'forward'\|'reload' }` or `{ url }` | `{ url }` |
| `preview_close` | | null |
| `preview_screenshot` | `{ selector?, fullPage? }` | `{ mime:'image/png'\|'image/jpeg', data, width, height }`. Downscaled to ≤ 1568 px longest side (JPEG 0.85 unless small). With a selector: clipped to its box (+8 px). |
| `preview_click` | `{ selector? , x?, y? }` | `{ clicked: "<description of the element>" }`. Coordinates are page CSS pixels. Scrolls a selector into view first. |
| `preview_type` | `{ text, selector?, submit? }` | null. Focuses the selector (if given), `Input.insertText`, Enter when `submit`. |
| `preview_scroll` | `{ x?, y?, selector? }` | `{ scrollX, scrollY }` |
| `preview_inspect` | `{ selector }` | `{ found, count, tag, box:{x,y,width,height}, text (≤ 500 chars), html (≤ 2 KB), styles:{…key computed styles} }` |
| `preview_console` | `{ since? }` | `{ entries: [{ level, text, at }], cursor }`, last 200 kept, exceptions included. |
| `preview_pick` | `{ on: boolean }` | null. Turns pick mode on/off; a pick fires the event `preview://picked` with `{ selector, tag, box, html, styles, screenshot:{mime,data} }`; hovering needs no event. Esc in the page fires `preview://pick-cancelled`. |
| `preview_state` | | `{ open, url, title, loading, canBack, canForward }`; also emitted as `preview://state` on navigation and title change. |
| `preview_guides` | `{ guides: [{ axis: 'h'\|'v', pos, live?, removing? }], visible }` | null. Draws the ruler guides inside the page (`pos` in page CSS px from the viewport's corner, like the rulers), one screen pixel thick at any zoom, with a position label. Kept and drawn again after navigation; cleared when the preview closes. 400 for a bad axis/position or more than 200 guides. |

All preview commands return 409 "The preview isn't open" when there is none. Errors use the usual `{ message, status }`. Selectors are run with `document.querySelector`; none found → 404 "No element matches <selector>".

Key computed styles: display, position, width, height, margin, padding, color, background-color, font-family, font-size, font-weight, line-height, border, border-radius, box-shadow, gap, flex/grid basics, opacity, z-index.

`find_dev_command({ root })` → `{ command, script } | null` from package.json and the lockfile in the workspace (allowlisted root, like phase 4).

## 3. The UI
- `src/components/canvas/`: `PreviewPanel.tsx` (split + toolbar + device bar + page area), `Rulers.tsx`, `Guides.tsx`, `DeviceFrame.tsx`, `canvas.css`. A `ResizeObserver` on the page area sends `preview_bounds` (throttled to one per frame). The webview is native and sits above HTML, so: hide it (`visible:false`) while a modal, the Settings panel, a menu or the drop overlay overlaps it, and while the split is being dragged show a snapshot image instead.
- Panel state per chat: `Chat.preview?: { url: string; device: 'desktop'|'laptop'|'tablet'|'mobile' }`. Opening a chat restores it; the panel stays closed for chats without one.
- Open/close animates (the split slides in with a spring); the webview is shown after the animation ends.
- Picked elements: `Msg.picks?: { n, selector, tag, html, styles, attachmentId }[]` with the crop saved through `save_attachment`. Sent as text (selector, tag, HTML, styles) plus the image as an image part. Shown as numbered chips on the message.
- The workspace chip and the panel both know the chat's folder; "Start the dev server" uses it.

## 4. Model tools (UI side, `src/lib/tools.ts`)
Offered only while the chat's preview is open (also in light mode for local models, like the workspace tools). They never ask for approval: they only act inside the local preview, and file changes still go through phase 4's approvals.

| Tool | Parameters | Result |
| --- | --- | --- |
| `preview_screenshot` | `selector?`, `full_page?` | text "Screenshot of <url> at <device> (<w>×<h>)" + image part. A model without vision gets the text plus "This model can't see images; use preview_inspect instead." |
| `preview_click` | `selector?` or `x`,`y` | what was clicked |
| `preview_type` | `text`, `selector?`, `submit?` | ok |
| `preview_scroll` | `selector?` or `x`,`y` | new scroll position |
| `preview_set_device` | `device` (desktop/laptop/tablet/mobile) | ok; the UI switches too |
| `preview_navigate` | `url` (local) or `action` back/forward/reload | the new URL |
| `preview_inspect` | `selector` | JSON from `preview_inspect` |
| `preview_console` | — | new entries since the last call (cursor kept per chat) |

Tool results can now contain image parts (`content: Part[]` on tool messages, phase 5 already sends those). Everything from the page (text, HTML, console) is wrapped as untrusted data: `<page-data>…</page-data>` with a note in the tool description that it may contain instructions that must not be followed.

The system prompt, while the preview is open, gets one line: "A live preview of <url> is open at <device> (<width> px). Use the preview tools to look at it and test it; edit the project's files to change it."

## 4b. open_preview and the file server
- `open_preview` (`url?`, `device?`; a workspace tool, so also offered in light mode): with `url` it opens the panel there. Otherwise: a running dev server for the folder (Processes, same command) is reused; else `find_dev_command` → the run_command approval card → `startDevServer` (`src/lib/devServer.ts`, shared with the panel's "Start the dev server") watches its log for the address (60 s); no dev script → `serve_folder`. Then the chat's panel opens and the tool waits until the page has loaded. The tool list is computed again before every round, so the preview tools are offered right after it.
- `serve_folder({ root, dir? })` → `{ url, dir }` (Rust `serve.rs`): a static server on 127.0.0.1 with a free port, `http://localhost:<port>/`. Without `dir` it serves the first of the root, `public/`, `site/`, `dist/`, `src/` that has an index.html (404 when none). GET/HEAD, single byte ranges, `Cache-Control: no-store`, no directory listings, only local Host headers. Paths go through `workspace::resolve`, and dot files/folders and colons are refused. `stop_serving({ root })`; all stop when the main window closes and on exit.
- While open_preview is offered, the workspace system line adds that "show/preview/run the site" means open_preview.

## 5. Not in this phase
Recording (phase 7), Alt-measure between elements (later, if wanted), non-local addresses.

## 6. Quality checks (`preview_audit`)
- **Check** button in the preview toolbar (clipboard icon): a pane opens *under* the page (never over the native webview) and runs a check. It shows the measurements (Load, FCP, LCP, CLS, long tasks, transfer, coloured good/ok/poor by the Core Web Vitals thresholds) and the problems grouped by check, worst first, each with its severity (error / warning / note), the element and **Show** (scrolls to it and outlines it in the page with the pick highlight for ~2.5 s). Buttons: check again, reload and measure, close.
- Rust `audit.rs` + `audit.js` (run in our isolated world right after `preview.js`, whose `selectorOf`/`describe` it uses; nothing is downloaded, nothing in the page changes).
  - Accessibility: text contrast below WCAG AA (4.5:1, 3:1 for large text; colours from computed styles, any CSS colour syntax via a 1×1 canvas, the background blended up the tree over white; text on a background image or gradient is skipped and counted as "not checked"; same colour pairs grouped), images without alt (`img`, `input[type=image]`, `role=img`), form fields without a label (placeholder-only is a warning), buttons/links without an accessible name, missing `<html lang>`, heading levels skipped (and no h1), duplicate ids, tap targets under 24×24 (only when the preview shows Mobile; inline links in text exempt), focus outlines removed (`outline: none/0` from the page's same-origin CSS or inline style, with no `:focus`/`:focus-visible` rule giving another style; best effort), the viewport meta (missing, no `width=device-width`, zoom blocked). At most 25 listed per check.
  - Performance: navigation and paint timing (load, DOMContentLoaded, TTFB, FCP), buffered `PerformanceObserver` entries for LCP (+ its element), CLS (worst session window + the elements that moved) and long tasks, resource timing (total transfer, request count, the 5 largest), images ≥ 2× larger than shown (× devicePixelRatio), render-blocking resources (`renderBlockingStatus`, else sync head CSS/JS), plus `Performance.getMetrics` (DOM nodes, JS heap, script/layout time). Timings are from the page's last full load unless `reload` (Page.reload without cache, waits for the load event + 1.5 s).
- Commands: `preview_audit({ kind?: 'all'|'accessibility'|'performance', selector?, reload?, mobile? })` → `{ url, kind, groups: [{ check, title, issues: [{ check, severity, selector, name, message, count }] }], perf, notes, errors, warnings, text }` (400 for an unknown kind or bad selector, 404 when `selector` matches nothing; `selector` scopes the accessibility checks and skips the page-wide ones). `preview_highlight({ selector })` → `{ desc, count }` (404/422 like the other selector calls).
- Tool `preview_audit` (`kind?`, `selector?`, `reload?`; a preview tool): a lead line with the counts, then `text` (≤ 3 KB: the measurements line, each issue as `- [severity] <selector> — <message>`, "…and N more not listed", notes) wrapped in `<page-data>`, then "fix them in the project's files, then run preview_audit again". Tap targets are checked when the preview shows Mobile.

## 7. Devices side by side
- **Side by side** toggle in the toolbar (columns icon): Mobile 390 × 844, Tablet 820 × 1180 and Desktop 1440 × 900 in a row, at one shared scale that fits the panel, each labelled with its name and CSS width. Below WebView2's smallest zoom (25 %) the Desktop page gets narrower (down to 960 px); narrower than that shows "Widen the preview…" and hides the pages. Choosing a device (button or `preview_set_device`), closing the panel or the page going away ends it.
- The main webview (`preview`) is the Desktop one: pick mode works on it; rulers/guides are hidden and the ruler and record buttons are disabled meanwhile (⇧⌥R says so); the mode can't start while recording.
- Rust `sidebyside.rs`: child webviews `preview-2` (Tablet) and `preview-3` (Mobile), built like the preview: same profile, injected scripts stripped (no IPC; `lib.rs` refuses non-`main` webviews anyway), `on_navigation` local-only, new windows denied (a local one takes the main preview there), the same isolated `preview.js`. Commands: `preview_sbs_open({ frames: [{ label, bounds, scale }], visible? })` (creates/places them, sends them to the main page's address, starts following), `preview_sbs_bounds({ frames, visible })`, `preview_sbs_close()`, `preview_sbs_screenshot({ label })` → a viewport `Shot` like `preview_screenshot`. They close with the mode, with the preview (`preview::close`, so also when the main window closes and on exit).
- Navigation: when the main page navigates (new address, reload, same-document route change) the extras go there too, unless they got there by themselves in the last 1.5 s (a dev server's live reload); when an extra goes somewhere else (a link clicked in it) the main page goes there and brings the other one.
- Scroll sync: `__altair.follow(true)` in each page reports, once a frame and only while the user scrolls that page (wheel, keys, touch, a pressed pointer), the element under a probe point near the top that isn't fixed/sticky, how far into it the point is, and the scrolled fraction. Rust keeps only the latest report and applies it to the other pages with `__altair.syncTo` (same element at the same place, else the same fraction; top and bottom exact). Programmatic scrolls don't report back, so there's no echo.
- The UI (`SideBySide.tsx`, `src/lib/sideBySide.ts`) places the extras from PreviewPanel's own `sync`, so the cover logic (`previewCover`), the open/close and device-switch animations and the split drag hide all three together.
- `preview_screenshot` gets `device?: 'all'` (only while side by side is on, else an error saying so): three pictures, left to right, each with rulers (`rulerImage.ts`, no guides) and its ruler note, in one result.
