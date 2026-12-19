# Contract: phase 3b, visuals in the chat

The UI only (`src/`). Three people build at the same time, each in their own files. **Don't edit another person's files.** Put your CSS in your own file under `src/components/visuals/`, imported by your component, never in `src/styles.css`.

## Already in place (don't change it without saying so in your report)

- **`src/components/Markdown.tsx`** sends fenced blocks with the languages `mermaid`, `chart`, `html` or `widget` to `VisualBlock`. It also tells the block whether it's complete. While a reply streams, a block counts as complete once its closing fence has arrived.
- **`src/components/visuals/VisualBlock.tsx`** draws the frame around each visual:
  - the header with the kind
  - Source/Diagram toggle, copy, download and enlarge buttons
  - a shimmering placeholder while the block is still arriving
  - "Couldn't draw this …" plus the source, when a renderer calls `onError` or throws
  - lazy loading of the renderer
  - the enlarged overlay
- **`src/components/visuals/types.ts`**:
  - `VisualProps { source, animate, expanded, onError, setDownload }`
  - `VisualDownload { filename, data: Blob | () => Promise<Blob> }`
- **Renderers** are default exports in `Diagram.tsx`, `Chart.tsx` and `Widget.tsx`. Each one is a placeholder now; replace it.
  - A renderer mounts only once its source is complete.
  - `animate` is true only for a block that arrived in a live reply. Saved chats render straight away.
  - Respect `prefers-reduced-motion` and the `.no-fx` class, which `App` puts on a root element when Background effects is off. No entrance animation in either case.

## A. Diagrams and math (owner: diagrams)

**`Diagram.tsx`** uses the `mermaid` npm package (latest), loaded lazily inside the component:
- `securityLevel: 'strict'`
- `startOnLoad: false`
- a dark theme (`theme: 'base'` + `themeVariables`) in the app colors: background `#0c0a12`, text `#ecebf3`, lines `#8d89a3`, accents ember `#ff7a45`, pink `#ff3d7f`, violet `#8a5cff`, teal `#2ee6c5`, fonts from the CSS variables
- a unique id for each render

**Entrance:** nodes fade and scale in one after another, then the edges draw on (`stroke-dasharray`), about 0.6–1.2 s in total depending on size.

**Layout:**
- The SVG scales to the frame's width and is centered, with a max height of about 520 px inline.
- In the enlarged view, it's bigger, with drag-to-pan and wheel/pinch zoom.

**Download:** SVG, plus PNG at 2× rendered on a canvas, named `diagram.svg` / `diagram.png`. Offer one download (SVG) through `setDownload`. If it's trivial, the PNG can be offered from the enlarged view.

**A parse error** goes to `onError` with Mermaid's message cut to one line. Make sure Mermaid's own error SVG doesn't end up in the page body.

**Math** goes in `src/components/Markdown.tsx` (only this owner edits that file, and only the plugin lists and imports):
- `remark-math` and `rehype-katex` with KaTeX's CSS, lazily: load them only when a reply contains math markers.
- Supported: `$…$`, `$$…$$`, `\(…\)` and `\[…\]`.
- A `$` directly followed by a digit (a price like `$5`) must never start math. Pre-process the text to escape it.
- Math in code spans and code blocks is left alone.
- While streaming, unfinished math must not flash red errors. Use `throwOnError: false` and the error color set to `--muted`.

## B. Charts (owner: charts)

**`Chart.tsx`** draws the chart itself in SVG with React and motion. No chart library. The source is JSON:

```jsonc
{
  "type": "line" | "bar" | "area" | "pie" | "donut" | "scatter",
  "title": "optional",
  "labels": ["Jan", "Feb", "Mar"],       // categories for line / bar / area / pie / donut
  "series": [
    { "name": "Sales", "data": [12, 19, 7] },          // numbers, one per label
    { "name": "Costs", "data": [8, 11, 9] }
  ],                                        // scatter: data is [[x, y], …]
  "x": { "label": "optional" },
  "y": { "label": "optional", "unit": "optional, e.g. € or %", "min": 0 },
  "stacked": false,                         // bar / area
  "horizontal": false                       // bar
}
```

**Parsing is tolerant.**
- It accepts trailing commas and comments (strip them), and a JSON object wrapped in prose.
- Missing labels become 1, 2, 3, ….
- Anything unusable goes to `onError` with a short, plain reason ("series[1].data has 3 values but there are 4 labels").

**Looks:**
- The app's dark style, with "nice" axis ticks (1–2–5 steps), gridlines at low contrast, and thousands formatting.
- Series colors in this order: ember, pink, violet, teal, then lighter variants.
- A legend you can click to hide a series, which animates.
- A responsive width (ResizeObserver) and a height of about 280–320 px.
- On hover: a crosshair or highlight with a tooltip showing the values. Keyboard: focus the chart, then left/right moves through the points.

**Entrance (when `animate`):**
- Bars grow from the baseline, staggered.
- Lines draw on (path length), and area fills fade up.
- Pie slices sweep in.
- Scatter points pop in.

**Accessibility:** `role="img"`, an `aria-label` summary, and a visually hidden data table.

**Download:** `chart.svg` (the inline SVG serialized with its styles inlined).

## C. Widgets, the prompt hint and the setting (owner: widgets)

### `Widget.tsx`

The `html` or `widget` source runs in an `<iframe sandbox="allow-scripts">` with `srcdoc`.
- **Never** add `allow-same-origin`, `allow-top-navigation`, `allow-popups`, `allow-forms` or `allow-modals`.
- Put a CSP meta first in `<head>`:
  `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:`
- That means no network at all, and no external scripts or fonts.
- If the source is a fragment, wrap it in a full document. If it's a full document, inject the meta and the helper into its `<head>`.

**Base styles** come first, so a widget looks at home without trying:
- the dark background `#0c0a12`, text `#ecebf3`
- the app's fonts by family name with fallbacks (system fonts, because the iframe can't load the app's fonts)
- nice defaults for buttons, inputs and range sliders
- the accent colors as CSS variables (`--ember`, `--pink`, `--violet`, `--teal`, `--muted`)

**A small injected script** reports the document height to the parent with `postMessage` (ResizeObserver). The parent:
- accepts messages only when `event.source === iframe.contentWindow`
- reads only a number
- clamps the height to 80–640 px inline (the enlarged view fills the overlay)
- animates the height

**Network rejection:** a widget that tries the network shows nothing special; the CSP blocks it.

**Loading:** the iframe stays hidden until its first height report or 1.5 s, then fades in.

**Download:** `widget.html` (the original source).

**Check that the sandbox holds**, in the browser build and in the Tauri app:
- Inside the iframe, `window.parent.document`, `localStorage` and `window.__TAURI_INTERNALS__` are all unreachable or undefined.
- A `fetch('https://example.com')` is blocked.

### Setting

- `settings.visuals: boolean`, default `true`. Old saved settings get the default.
- A Settings row in the same style as the others: "Diagrams, charts and widgets", "Let replies draw diagrams, charts and small interactive widgets."
- When it's off, `Message.tsx` passes `visuals={false}` to `Markdown` (blocks then show as plain code) and the prompt hint below is not sent.

### Prompt hint

When `visuals` is on, `App`'s `toApi` adds a **second system message after** the user's own system prompt. It's static text, identical on every request (preserved thinking needs this), telling the model:

- It can draw by writing fenced blocks:
  - ```` ```mermaid ```` for diagrams (flowchart, sequence, class, state, ER, mindmap, timeline, gantt, pie)
  - ```` ```chart ```` with the JSON above, giving the schema in one compact example
  - ```` ```html ```` for small self-contained interactive widgets
- Widgets run offline in a sandbox: no external scripts, fonts, images or network, so everything goes inline. They should be small (a few KB) and use the provided CSS variables. A dark background is already set.
- Use a visual only when it explains better than text, such as a process, a structure, a comparison of numbers, or something to play with. Not for every answer.
- Never put a visual inside another code block.

Keep it under about 250 words. Titles (`makeTitle`) don't get it.
