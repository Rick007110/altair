# Changelog

## 0.6.2 — 2026-12-20

- **New Settings**: a window with categories (Assistant, Appearance, Providers, Tools, Workspace, Preview, MCP servers, Updates, Data) instead of one long list. Settings reopens on the page you left.
- Tools are now tiles you click to turn on or off, grouped where they're used.
- **Links work with local models**: in light mode, a message with a link keeps "Read a web page", and the model is told to read the page before answering instead of guessing.
- **Download buttons work**: diagrams (SVG and PNG), charts, widgets (.html) and skills open a Save dialog in your Downloads folder, and Altair tells you where the file went.
- The What's new window now shows above the preview.

## 0.6.1 — 2026-12-20

- **The preview updates by itself** after the AI changes a file, and after Undo or Redo. CSS and HTML changes are swapped in place, so the page doesn't reload and keeps its scroll position and state; JavaScript changes reload the page. Sites with their own live reload (Vite, Next and the like) are left to update themselves.
- When the AI looks at the preview right after an edit, it waits for the update first, so it sees the new version.
- A switch in Settings → Tools: "Update the preview after changes".
- When the AI guesses a wrong local address, Altair starts the folder's own site instead of waiting.
- **What's new:** this changelog, in Settings → Updates, and shown once after each update.

## 0.6.0 — 2026-12-20

- **Undo and redo** per reply for file changes, a Changes panel with diffs, and a git commit button.
- **Project instructions** from ALTAIR.md, AGENTS.md or CLAUDE.md; chats grouped per project.
- **Search all chats** with Ctrl+K (new chat moved to Ctrl+Shift+O), and export a chat as Markdown.
- **MCP servers**: local and remote, with approvals and a switch per tool.
- **Preview checks**: accessibility and speed, devices side by side, and guides drawn over the page. The AI sees rulers and guides in every picture it gets.
- Local servers: clear errors, load buttons and a context meter. New web search tool.

## 0.5.1 — 2026-12-20

- **The AI opens the preview itself**: with a project folder, "show it in the preview" starts the dev server (after asking) or serves a plain HTML folder, then opens the panel.
- The preview always means Altair's own panel, never a browser.

## 0.5.0 — 2026-12-20

- **Record the preview**: silent (up to 60 s) or with your voice (up to 3 min).
- Captures the pointer and a timeline of clicks, hovers, typing, scrolls, animations and slow frames.
- Your voice is transcribed and matched to what the pointer was on, and the AI gets the narration, the timeline and key frames.
- Clips play in the chat with captions and click markers.

## 0.4.0 — 2026-12-20

- **The design canvas**: a preview panel for local web apps with an address bar, device sizes, rulers and guides.
- Pick mode: click an element to put it in your message with a crop, its HTML and styles.
- The AI can screenshot, click, type, scroll, inspect and read the console in the preview.
- Short rate limits are waited out instead of failing, and new versions are found without a manual check.

## 0.3.1 — 2026-12-20

- Light mode for local models keeps the file tools when a chat has a folder.

## 0.3.0 — 2026-12-20

- **Images and files in chat**: paste, drag in or pick them.
- Images go to models that can see them (the eye in the model picker).
- Attachments open in a lightbox and are removed with their chat.

## 0.2.1 — 2026-12-20

- Commands stop when Altair closes, including everything they started.
- Faster local models, with a light mode without diagrams and tools.
- Diagrams are drawn even when the model labels them oddly.

## 0.2.0 — 2026-12-20

- **A folder per chat**: the AI can list, read and search files there.
- Writes and edits show an approval card with a diff, or run straight away in Auto mode.
- PowerShell commands with live output, and background commands in a Processes panel.

## 0.1.0 — 2026-12-20

- The first Altair: an animated AI chat app for Windows with Groq, Claude, OpenAI, xAI, DeepSeek, LM Studio, Ollama, Unsloth Studio and any OpenAI-compatible server.
- Tools, diagrams and charts in the chat, skills, speech to text, and automatic updates.
