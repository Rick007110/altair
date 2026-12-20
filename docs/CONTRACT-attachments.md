# Contract: phase 5, attachments and vision

Built in two halves: Rust (`src-tauri/`) and the UI (`src/`). Phases 3 and 4 still hold (`CONTRACT-tools.md`, `CONTRACT-workspace.md`). Phase 6 (the design canvas) will reuse the image parts defined here for screenshots in tool results.

## 1. What the user gets
- Add images and text files to a message: paste (Ctrl+V), drag and drop anywhere on the window, or the paperclip button in the composer.
- Images go to models that can see. The model picker marks those with an eye. Attaching to a model that can't see shows a warning on the chip (the guess can be wrong, so sending is still allowed).
- Text files (code, notes, CSV, JSON, Markdown…) up to 200 KB are sent as text, for every model.
- Attachments are saved with the chat and shown in the message; images open in a lightbox.

## 2. Storage (Rust)
Attachments never go in localStorage (its quota is a few MB). Rust keeps them as files in `<app data>/attachments/<id>.<ext>`.

- `save_attachment` (raw body = the bytes, like `transcribe`; headers `x-mime`, `x-name` URI-encoded) → `{ id, mime, size }`
  - Allowed: `image/png`, `image/jpeg`, `image/webp`, `image/gif`, and `text/plain` for text files. Anything else: 415. Over 10 MB: 413.
  - `id`: 16 random hex chars. Check the magic bytes for images (a PNG must start like a PNG, etc.): a mismatch is 415.
- `read_attachment({ id })` → `{ mime, data }`, `data` = base64. Unknown id: 404. Ids are validated (hex only) so they can't name another path.
- `delete_attachments({ ids })`: removes the files; unknown ids are ignored.
- `attachments_usage()` → `{ count, bytes }` (for Settings → Data).

## 3. Message format (UI → Rust)
`content` may now be a string **or** a list of parts, on `user` and `tool` messages:

```ts
type Part =
  | { type: 'text'; text: string }
  | { type: 'image'; mime: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; data: string } // base64, no data: prefix
```

The UI builds the parts when it sends: a user message with attachments becomes text parts (the typed text, then one per text file) followed by image parts.

### OpenAI-compatible adapter (`providers.rs`)
- User parts → `[{ type: 'text', text }, { type: 'image_url', image_url: { url: 'data:<mime>;base64,<data>' } }]`. A user message with only text parts may be joined into one string.
- Tool messages can't carry images there: the tool message gets the text parts only (plus `[<n> image(s) follow in the next message]`), and right after the run of tool messages one `user` message is added: `[{type:'text', text:'Images from the tool results above:'}, …images]`.
- The "flattened" retry (model without tool support) keeps image parts on user messages.
- `text_of` keeps working on part lists (joins the text parts).

### Claude adapter (`claude.rs`)
- Image part → `{ type: 'image', source: { type: 'base64', media_type, data } }`; text part → text block.
- `tool_result` content may hold text and image blocks.

### Errors
- A 400 that mentions image/images/vision/multimodal/`image_url` together with support/supported/not/cannot/invalid becomes: 400 "This model can't see images. Pick a model with the eye in the model picker, or remove the image." No silent retry without the images.

## 4. Vision flag on models (Rust)
`ModelInfo` gains `vision?: boolean` (true = can see, false or absent = unknown/no).
- Claude: all current models true.
- OpenAI: `gpt-4o`, `gpt-4.1`, `gpt-5*`, `o1`, `o3`, `o4*` true.
- xAI: `grok-4*`, names with `vision` true.
- Groq: names with `llama-4`, `vision`, `scout`, `maverick` true.
- DeepSeek: false.
- Local and custom: by name, case-insensitive: `vl`, `vision`, `llava`, `bakllava`, `moondream`, `pixtral`, `gemma-3`, `gemma3`, `gemma-4`, `gemma4`, `llama-4`, `llama4`, `minicpm-v`, `qwen2.5-vl`, `qwen3-vl`, `mistral-small-3.1`/`3.2`, `granite-vision`, `phi-4-multimodal`, `internvl`. LM Studio: also true when its `/api/v0/models` lists the model as `type: "vlm"` (only if that call is cheap and fails quietly).
- Keep the patterns in one function with tests.

## 5. UI
- **Adding**: paste, drop (a full-window drop overlay that springs in while dragging files over the window), and a paperclip button. At most 10 attachments per message.
- **Images** are downscaled in the UI before saving: longest side ≤ 1568 px, re-encoded as JPEG 0.85 unless it is a PNG/WebP with transparency (keep PNG) or already small (≤ 300 KB, kept as is). GIFs are kept as they are (≤ 5 MB) and sent as their first frame isn't needed: send as is.
- **Text files**: any file whose name ends in a common text/code extension, or whose MIME starts with `text/`, or `application/json`, up to 200 KB, read as UTF-8. Sent as a text part: ``File: <name>\n```<ext>\n<content>\n``` ``. Bigger: refused with a toast.
- Other files (PDF, zip, video…): refused with a toast naming the file ("Only images and text files can be attached for now").
- **Composer**: a row of chips above the text: image thumbnails (rounded, pop in with a spring, a small × to remove, a spinner while saving), text files as an icon + name + size. Uploading state while `save_attachment` runs; Send waits for it.
- **Message data**: `Msg.attachments?: { id: string; kind: 'image' | 'text'; name: string; mime: string; size: number; width?: number; height?: number }[]`. The saved message keeps only these, never the bytes.
- **In the chat**: user bubble shows images in a small grid (1–4 visible, "+n"), text files as chips. Clicking an image opens a lightbox (springs open from the thumbnail with a shared layout animation, Esc/click closes, arrows switch). Image data comes from `read_attachment`, cached in memory (LRU, ~50 MB).
- **Sending**: `toApi` reads the attachments (from the cache or Rust) and builds the parts. A missing file (deleted) becomes a text part `[Attachment <name> is no longer available]`.
- **Token budget** (`budget.ts`): an image counts as `ceil(w*h/750)` tokens (at most 1600), text parts as text.
- **Deleting a chat** (or "Clear all") deletes its attachments via `delete_attachments`.
- **Model picker**: an eye icon on models with `vision: true`. Composer warning chip when the message has images and the model's `vision` isn't true: "This model may not see images".
- Titles ignore attachments; a message with only attachments gets a title from the file names.
