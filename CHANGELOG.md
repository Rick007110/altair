# Changelog

## 0.7.5 — 2026-12-21

- **Message queue**: keep sending messages while the AI is working. Each one waits above the message box and goes in at the next good moment: between two steps of a task, or when the reply is done. The AI then finishes what it was doing, unless you say otherwise.
- Edit or remove a queued message, or use **Send now** to stop the reply and send it right away. Stop puts the queue on hold until you send it, and it's still there after a restart.
- A question for your OK no longer takes over the keyboard while you're in the message box, so a space or Enter can't allow something by accident. Click **Allow once**, or press Shift+Tab to reach the card.

## 0.7.0 — 2026-12-21

**Chats**

- **Edit a message** you sent and resend it, in place or in a new branch.
- **Branch a chat** from any message to try another direction. The original stays as it was.
- **Pin chats** to the top of the sidebar.
- **Back up and restore**: put your chats, files, skills, prompts and settings in one file and open it on another PC. API keys are never in it.
- **Long chats are summarized**: when a chat gets too long, the oldest messages are condensed instead of left out. You can read the summary.

**Writing and reading**

- **PDFs**: attach, drop or paste one and ask about it. Scanned pages work with models that can see.
- **Saved prompts**: keep messages you use often, with blanks to fill in. Use the bookmark button or type /.
- **Read aloud**: the speaker button reads a reply with a Windows voice, free and on your PC.
- **14 new skills** in the gallery, now sorted by kind: build a website, get design feedback, find a bug, read an official letter, summarize a PDF, research with sources, improve your CV and more.
- **Tokens and cost**: see what each reply and the whole chat used, with an estimated price for paid models.

**Preview**

- **Errors are fixed automatically**: after the AI changes files, Altair checks the preview for new errors and asks for a fix, at most twice per message.
- **Before and after**: compare how the page looked before and after a reply, with a slider or side by side.

**GitHub**

- **Connect GitHub** in Settings → Workspace, with the sign-in already on your PC or a token.
- **Push, pull and branches** in the Changes panel, or put a new project on GitHub. Altair never force pushes, and switching branches never loses unsaved work.

**Windows**

- **Light theme**: Altair now follows the light or dark setting of Windows. Pick Light or Dark yourself in Settings → Appearance.
- **Notifications** when a reply is done or needs your OK while you're in another window.
- **Ctrl+Shift+Space** opens Altair from anywhere while it's running. Change it in Settings → Assistant.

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
