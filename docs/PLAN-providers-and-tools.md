# Plan: more AI providers + tool calling

> **Update (Dec 2026):** the browser version is gone; Altair is a Windows app only, with auto-update from GitHub Releases. Mentions of the browser build below are historical.

Status: **draft, waiting for your OK.** Nothing below is built yet.

## 1. What you get at the end

- One model picker with models from **every provider you connect**, grouped per provider, each with its own colour and logo dot.
- Providers:

  | Provider | Type | Key from | Notes |
  | --- | --- | --- | --- |
  | Groq | OpenAI-compatible | console.groq.com | what you have now |
  | OpenAI (ChatGPT models) | OpenAI-compatible | platform.openai.com | a ChatGPT Plus subscription is *not* an API key |
  | xAI Grok | OpenAI-compatible | console.x.ai | |
  | DeepSeek | OpenAI-compatible | platform.deepseek.com | reasoning comes back as `reasoning_content` (already handled) |
  | Anthropic Claude | own API (Messages API) | platform.claude.com | see note below |
  | LM Studio (local) | OpenAI-compatible, `localhost:1234/v1` | no key | **installed on this PC** (server currently off) |
  | Ollama (local) | OpenAI-compatible, `localhost:11434/v1` | no key | not installed here |
  | Custom | any OpenAI-compatible URL | optional | e.g. OpenRouter, Together, a server on your LAN |

  > **"Claude Code"**: Claude Code is Anthropic's coding agent; its subscription login can't be used as an API key in other apps. Harness would use the **Claude API** with a key (or sign-in) from the Claude Console, billed per token. Same for ChatGPT: the app uses the OpenAI API, not your ChatGPT subscription.

- **Tool calling**: the AI can use tools during a reply, shown as animated "tool cards" in the chat (running → done, expandable result). Tools that touch your files or PC ask for permission first.

## 2. Decisions I need from you

1. **Claude**: OK to use the Claude API with a Console key (not a Claude Code subscription)?
2. **Which tools in the first version?** My proposal:
   - Always allowed: current date/time, calculator, fetch a web page (read-only, size-limited).
   - Ask first: list/read files in **one workspace folder you choose**, write files there.
   - **Run PowerShell commands**: off by default, ask every time. Include it in v1 or leave it out?
3. **Browser version**: tools that touch files/shell only in the Windows app (my advice), or also in the browser build?
4. **Speech to text** keeps using Groq Whisper (needs the Groq key). Fine, or should it switch to OpenAI's transcription when there's no Groq key?
5. **MCP servers** (plug in external tool servers, like Claude Desktop does): later phase, or skip?

## 3. How it's built (architecture)

### 3.1 Keys stay out of the UI (same rule as now)
- Desktop: one Windows Credential Manager entry per provider (`Harness (OpenAI API key)`, …). Local providers need none.
- Browser build: `.env` gets `OPENAI_API_KEY`, `XAI_API_KEY`, `DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY`, plus the existing `GROQ_API_KEY`. The Vite proxy reads them server-side only.
- New **Providers** section in Settings: per provider a card with status dot, "Add key" / "Test connection" / "Remove", base URL for local/custom ones. Animated connect check, same feel as the current key screen.

### 3.2 One stream format for every provider
Today the UI parses Groq's raw SSE lines. That doesn't scale to Claude (different event types) or tool calls. New setup:

```
UI  ──invoke──▶  Rust  ──▶  provider adapter  ──▶  provider API
UI  ◀── events ── Rust  ◀── normalised events ◀──  SSE stream
```

Events the UI receives (same in the app and the browser proxy):
`text` · `reasoning` · `tool_call` (id, name, arguments as they stream) · `usage` (tokens, time) · `done` (stop reason) · `error`.

Adapters:
- **openai_compat** (one adapter for Groq, OpenAI, xAI, DeepSeek, LM Studio, Ollama, custom). Handles quirks per provider: `max_completion_tokens` vs `max_tokens`, reasoning models that reject `temperature`, `reasoning`/`reasoning_content` fields.
- **anthropic**: built on the **official Anthropic SDK** (Rust crate `anthropic` in the app, `@anthropic-ai/sdk` in the Vite proxy). Claude specifics:
  - default model `claude-opus-5-5`; system prompt goes in `system`;
  - adaptive thinking with `display: "summarized"` so the existing "Thinking" block keeps working;
  - no temperature on current Claude models, so the temperature slider turns into an **effort** setting (low → max) when a Claude model is selected;
  - handle the `refusal` stop reason, with server-side fallbacks enabled;
  - `max_tokens` 64000 with streaming.
  - Note: the Rust SDK is in beta; I'll pin its version. `rust-version` in Cargo.toml goes up to 1.94.1.

### 3.3 Models
- Model ids become `provider:model` (e.g. `anthropic:claude-opus-5-5`); old chats map to `groq:…` automatically.
- Each provider's `/models` is fetched in parallel; one slow or failing provider doesn't block the others (it shows a small warning in the picker).
- Capability flags per model: supports tools, supports reasoning, context size. Unknown → try, and remember if the provider says "no tools".
- The token-budget trimming (built today for Groq's 8k/min limit) becomes per provider.

### 3.4 Chat data model
Messages get **parts** instead of one text string: `text`, `reasoning`, `tool_call`, `tool_result`. For Claude, the original assistant content (including thinking blocks) is also stored as-is, because it must be sent back unchanged on the next turn. Existing chats are converted on load; nothing is lost.

## 4. Tool calling

### 4.1 The loop
1. Request goes out with the enabled tools (OpenAI `tools` function format, or Claude `tools` with `strict: true` and `eager_input_streaming: true`).
2. Model streams a tool call → tool card appears and fills in live.
3. Rust validates the arguments against the tool's schema, checks permission, runs it (several in parallel if the model asked for several).
4. Results go back (OpenAI: `role: "tool"` messages; Claude: all `tool_result` blocks in **one** user message, errors marked `is_error`).
5. Repeat until the model gives its final answer. Cap of 10 rounds per reply, with a visible note if it hits the cap. Stop (Esc) works at any point.

Tool choice is always "auto" (Claude Opus 5.5 rejects forced tool choice anyway).

### 4.2 Tools run in Rust (desktop)
- Registry in `src-tauri/src/tools/`: each tool = name, description, JSON schema, risk level, async run function.
- Workspace folder: picked with a folder dialog (`tauri-plugin-dialog`). Paths are canonicalised and anything outside the folder is refused.
- Limits: file read ≤ 200 KB, web fetch ≤ 500 KB / 20 s, command output ≤ 50 KB / 60 s.
- Tool output is treated as data. A fetched web page could contain instructions aimed at the AI, which is why anything with side effects always goes through an approval card.

### 4.3 UI (the fun part)
- Tool card per call: icon spins while running, arguments typed in live, result slides open, green check / red cross with a little burst.
- Approval card: "Harness wants to write `notes.md`" with **Allow once / Allow for this chat / Deny**, a pulsing border while it waits.
- Settings → Tools: switches per tool, workspace folder picker, "always ask" toggles.

## 5. Phases (each one ends working and tested)

| # | Phase | Visible result | Size |
| --- | --- | --- | --- |
| 0 ✅ | Refactor: normalised events + provider layer, Groq as the first provider | nothing changes visibly; everything still works | M |
| 1 ✅ | OpenAI-compatible providers + Providers settings + grouped model picker | OpenAI, Grok, DeepSeek, LM Studio, Ollama, custom | M |
| 2 ✅ | Claude via the official SDK, effort setting, refusals | Claude models in the picker | M |
| 3 ✅ | Tool calling core + safe tools + tool cards | AI can check the time, calculate, read web pages | L |
| 3b ✅ | Visuals in the chat: diagrams, charts, live widgets | Replies can draw | M |
| 3c ✅ | Skills: upload/write/gallery, `use_skill` tool, "/" menu (docs/CONTRACT-skills.md) | The AI follows your saved instructions | M |
| 4 | File tools with approvals + workspace folder + command runner (asks first; needed to start dev servers) | AI can work with files in your folder | M |
| 5 | Attachments + vision: paste/drop images, sent to models that can see | Images in chat | M |
| 6 | Design canvas: live preview panel, device sizes, rulers, AI preview tools | AI sees and drives your app | L |
| 7 | Screen recording: narration → prompt, video + key frames attached | Record, talk, send | M |
| 8 | (optional) MCP servers | plug in external tool servers | L |

After every phase: `tsc`, `cargo check`, browser test, release build, installer.

## 5a. Visuals in the chat (phase 3b)

Replies can contain drawn things, not just text. Each kind is a fenced code block the model writes, rendered in place with an animated reveal. A small toggle on each one shows the source, and there are copy and download buttons:

- **Diagrams** (`mermaid`): flowcharts, sequence diagrams, mind maps, timelines and more, themed in Harness's colors. The nodes draw in one after another. Mermaid is loaded only when a reply has a diagram, so it doesn't slow down app start.
- **Charts** (`chart`, a small JSON spec): line, bar, area, pie and scatter, drawn by Harness itself in SVG. Bars grow, lines draw on, and hovering shows the values.
- **Widgets** (`html`): small interactive pages, such as a calculator, a quiz, a slider demo or a little game. They run in a locked sandbox iframe with no network, no access to the app, and no keys or chats. They can be popped out larger.
- **Math** (`$…$`, `$$…$$`): formulas rendered properly.
- **The model learns about this** from a short addition to the system prompt, so it uses a diagram or chart when one explains better than text. A setting turns it off.
- **While a reply is still streaming**, a half-written block shows a shimmering placeholder rather than broken output. A block that doesn't parse falls back to its source, with a small "couldn't draw this" note.

This needs nothing from phase 4, so it can come right after phase 3.

## 5b. Design canvas (phases 5–7, idea from github.com/brijr/gui)

What it adds to Harness, in Harness's own look:

- **Preview panel**: a dock beside the chat showing a running dev server (`http://localhost:…`). A device bar switches between Desktop (fills the panel), Laptop 1440, Tablet 820 and Mobile 390 (plus a phone frame). The page really renders at that width, so media queries kick in. Reload, back and an address field are on top.
- **Rulers and guides**: pixel rulers along the top and left edges, and drag-out guides. Hold Alt to measure the distance between two elements. ⇧R toggles them.
- **The AI can see and drive it**: new tools, used in the same tool loop as phase 3:
  - `preview_screenshot`: the model gets the image, so it needs a vision model.
  - `preview_click` and `preview_type`, by coordinates or CSS selector.
  - `preview_scroll` and `preview_set_device`.
  - `preview_inspect(selector)`: box, computed styles, text.
  - `preview_console`: errors and logs.
  - The AI knows which device size you're looking at.
- **Pick mode**: click an element (or drag an area) in the preview. It lands in your message as a numbered chip with a crop screenshot, its HTML and key styles.
- **Changing the code** uses phase 4's file tools on the workspace folder, so the AI edits your real project and the preview hot-reloads.
- **Recording** (modelled on how Gui does it):
  - **What gets recorded**: the preview, not the whole screen. Up to 60 s silent (frames kept at up to 30 fps), or up to 3 min while you talk (10 fps).
  - **Saved per clip** in the app data folder:
    - a playable WebM, plus each frame as a JPEG (≤ 1568 px) with its exact timestamp;
    - the pointer drawn into the frames as a ring, with a ripple on each click;
    - a **timeline** from a small tracer in the preview: clicks, hovers over buttons and links, typing, scrolls, animations (element, duration, easing), layout shifts and slow frames, all on the frames' clock.
  - **Your voice** goes through Groq Whisper with word timestamps. Each sentence is paired with what the pointer was on while you said it, so "this button" and "here" can be resolved. Send waits until transcription is done. If the composer is empty, the transcript becomes the message, editable before sending.
  - **What the AI gets**:
    - your words as the request;
    - the narration paired with the pointer;
    - the timeline;
    - a few overview frames: up to 8 picked at pointing words, pauses and clicks, or first/middle/last for a silent clip.
    - Everything from the page is marked as untrusted data.
  - **New tools**:
    - `recording_frames`: exact frames, or a short range at a chosen fps, max 12 per call;
    - `recording_timeline` and `recording_narration`, readable by time range.
    - So the AI can study an animation frame by frame. Models that can't see images work from the timeline and your words, and say so when the request depends on how something looks.
  - **In the chat**: the clip plays with sound and captions.

How, in Tauri (desktop only; the browser build gets the preview without AI control):

- **The preview**: an iframe in the main WebView2. Overlays (rulers, pick highlights) can then sit on top of it.
- **Seeing and driving**: Rust talks to WebView2's DevTools protocol (`CallDevToolsProtocolMethod`):
  - `Page.captureScreenshot` clipped to the preview;
  - `Input.dispatchMouseEvent` / `Input.insertText` for clicks and typing;
  - `DOM`/`CSS` for inspect;
  - `Runtime` console events for logs.
  - It only acts on the preview's own frame, and only on local addresses.
- **Recording**:
  - Frames come from DevTools `Page.startScreencast`, clipped to the preview, with no screen-picker prompt.
  - The renderer draws each frame plus the pointer on a canvas and records that with `MediaRecorder`.
  - The microphone is recorded separately with `getUserMedia`.
  - The tracer runs in an isolated world in the preview, so the page can't see or fake it.
  - Clips are files under the app data folder, never in localStorage.
- **Images in messages**:
  - Claude: image blocks, also inside tool results.
  - OpenAI-compatible: `image_url` parts. Tool messages can't carry images there, so a screenshot goes in a follow-up user message.
  - Models without vision get a clear note.

Decided (2026-12-19):

1. **Harness starts the dev server** from the project folder, using the command runner from phase 4. It always asks before running a start command for the first time, and shows the logs in a drawer.
2. **Recordings work the way Gui's do**: frames, a timeline, narration lined up with the pointer, and frame tools for the AI (above).
3. **Order**: phases 3 and 4 first, then images (5), the canvas (6), recording (7), and MCP last.

## 6. Testing, honestly
- I only have your **Groq** key. For OpenAI, Grok, DeepSeek and Claude, either you add keys in the app and test, or you give me a go-ahead to test with keys you put in `.env` (I never print them).
- **LM Studio** is installed here, so local models can be tested end to end once its server runs (`lms server start` plus a downloaded model).
- Tool calls can be tested with Groq's `gpt-oss` models (they support tools) and with LM Studio.

## 7. Not in scope (unless you want it)
- Image/file uploads in chat, image generation, voice replies (text to speech).
- Syncing chats between devices.
