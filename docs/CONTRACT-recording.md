# Contract: phase 7, recording the preview

Built in two halves: Rust (`src-tauri/`) and the UI (`src/`). Builds on phase 6 (`CONTRACT-canvas.md`: the preview webview, `devtools.rs`, the isolated-world script `preview.js`) and phase 5 (attachments, image parts).

## 1. What the user gets
- A **record button** in the preview toolbar (and ⇧⌥R / Shift+Alt+R). Two modes, picked from a small menu on the button: **Silent** (up to 60 s) and **With voice** (up to 3 min, microphone on). The last choice is remembered.
- While recording: a red pulsing dot and a timer on the button, a thin red frame around the preview, and a level meter when the mic is on. Stop with the button, Shift+Alt+R, or Esc. It stops by itself at the limit (a 5 s countdown before).
- The user uses the page normally while recording; everything they do is captured.
- After stopping, the clip appears in the composer as a chip with a thumbnail, its length and a play icon; while the voice is transcribed the chip shows "Transcribing…" and Send waits for it. If the composer is empty, the transcript becomes the message text (editable before sending).
- In the chat the clip plays inline (video with sound) with captions from the transcript, a scrubber, and markers on the timeline for clicks.
- The AI gets: the user's words, the narration paired with what the pointer was on, the timeline of what happened, and up to 8 overview frames. It can ask for more frames with tools.

## 2. Rust
### Storage
Clips live in `<app data>/recordings/<id>/` (id = 16 hex chars, validated like attachments):
- `frames/<ms>.jpg`: screencast frames as they came, file name = milliseconds since the clip started (zero-padded to 7 digits).
- `timeline.json`: events (§2.3).
- `clip.webm`: the video with sound, saved by the UI.
- `meta.json`: `{ id, url, device, width, height, durationMs, startedAt, hasVoice }`.

### Commands
| Command | Args | Returns |
| --- | --- | --- |
| `recording_start` | `{ fps: number (≤30), maxMs }` | `{ id, startedAt }`. 409 if the preview isn't open or a recording runs. Starts `Page.startScreencast` (format jpeg, quality 80, `maxWidth/maxHeight` 1568, `everyNthFrame` chosen for the fps) on the preview, acks every frame (`Page.screencastFrameAck`), writes frames to disk, skips frames closer than 1000/fps ms. Turns the tracer on. Emits `recording://frame` `{ id, ms, data }` (base64 jpeg) at most 15 times a second for the UI's canvas, and `recording://stopped` `{ id, durationMs, reason: 'user'|'limit'|'closed'|'error' }`. |
| `recording_stop` | `{ id }` | `{ id, durationMs, frames }`. Stops the screencast and the tracer, writes `timeline.json` and `meta.json`. |
| `recording_save_video` | raw body = webm bytes, header `x-id` | `{ size }`. ≤ 200 MB. |
| `recording_frames` | `{ id, at?: number[] , from?, to?, fps? }` | `{ frames: [{ ms, mime, data }] }`: the nearest stored frame for each `at` ms, or frames between `from` and `to` at `fps` (≤ 12 frames per call; 400 above). |
| `recording_timeline` | `{ id, from?, to? }` | `{ events }` |
| `recording_meta` | `{ id }` | the meta |
| `recording_video` | `{ id }` | the webm as a raw binary response (or a path converted with `convertFileSrc` if the asset protocol is simpler: say which). |
| `delete_recordings` | `{ ids }` | null |
| `recordings_usage` | | `{ count, bytes }` |

### Tracer (in the isolated world, extends `preview.js`)
While recording it reports events with a timestamp on the clip's clock (ms since start; sync using the screencast frame metadata `timestamp` vs `Date.now()` at start):
- `pointer` `{ x, y }`: mouse position in page CSS px, sampled at most 30/s;
- `click` `{ x, y, target }` (target = short description: tag, id/class, text ≤ 60 chars, selector);
- `hover` `{ target }` when the pointer enters a button, link, input or element with a click handler/role;
- `input` `{ target, value (≤ 80 chars, passwords → "••••") }` on change/after typing pauses;
- `scroll` `{ scrollX, scrollY }` (throttled);
- `animation` `{ target, name, duration, easing }` from `animationstart` / `transitionrun`;
- `layout-shift` `{ value, sources }` via PerformanceObserver; `long-frame` `{ duration }` (> 50 ms) via `long-animation-frame` or `longtask`;
- `navigate` `{ url }`.
Keep at most 5000 events; pointer samples are dropped first.

### Transcription
Extend `transcribe` with header `x-words: 1` → also send `timestamp_granularities[]=word` and `timestamp_granularities[]=segment`, and return `{ text, words: [{ word, start, end }], segments: [{ text, start, end }] }` (seconds). Needs the Groq key as today; without it, 412 "Voice needs a Groq key for transcription".

## 3. UI
- `src/components/canvas/Recorder.tsx` (button, menu, timer, level meter, red frame), `src/lib/recording.ts` (state machine: idle → starting → recording → stopping → saving → transcribing → ready / error).
- **Video**: a canvas sized to the frames draws each `recording://frame` plus the pointer (a 14 px ring, a ripple on clicks) from the live `pointer`/`click` events (the UI listens to `recording://event` `{ id, ev }` emitted by Rust for pointer and click only, at most 30/s). `canvas.captureStream(fps)` + the mic track → `MediaRecorder` (vp9/opus if supported, else vp8) → `recording_save_video`. Silent clips have no audio track.
- **Mic**: `getUserMedia({ audio })` (reuse `dictation.ts` helpers); the audio alone is also recorded (webm/opus) and sent to `transcribe` with `x-words: 1`. Mic permission denied → a clear toast and the clip continues silent.
- **Narration pairing**: for each transcript segment, the pointer targets during it, from the `hover` and `click` events in that time span; when there are none, "pointer at x, y" from the nearest `pointer` sample.
- **Overview frames** (≤ 8): at pointing words ("this", "that", "here", "there", "these", "those", "deze", "dit", "hier", "daar") , at clicks and at pauses > 1.5 s; silent clips: first, middle, last plus clicks, capped at 8, spread out. Fetched with `recording_frames`, pointer drawn in with the same canvas code, saved as attachments (`save_attachment`).
- **Message data**: `Msg.recording?: { id, durationMs, hasVoice, transcript?, overview: attachmentId[], poster: attachmentId }`.
- **What the model gets** (one user message): the typed text (or the transcript), then a text part:
  ```
  Screen recording of <url> at <device>, <duration> s.
  <page-data>
  Narration with what the pointer was on:
  [0.0–2.4] "Look at this button" → button#cta "Get started"
  Timeline:
  0.8 s click button#cta "Get started"
  1.2 s animation .menu fade-in 300ms ease-out
  …
  </page-data>
  ```
  (timeline trimmed to ~120 lines, pointer samples left out), then the overview frames as image parts with a caption text part before each (`Frame at 2.4 s`). Models without vision get no images and the note "This model can't see the frames; it works from the narration and timeline."
- **Tools** (offered while the chat has a recording; also in light mode): `recording_frames` (`recording`, `at` or `from`/`to`/`fps`, ≤ 12), `recording_timeline` (`recording`, `from?`, `to?`), `recording_narration` (`recording`, `from?`, `to?`). Results with frames return image parts (with the pointer drawn in) and a caption per frame. Recording ids given to the model are short labels (`rec1`, `rec2` per chat) mapped to real ids.
- **Player**: inline video with custom controls (play/pause, scrubber with click markers, time, captions toggle, fullscreen via the lightbox). Captions from transcript segments.
- Deleting a chat deletes its recordings (`delete_recordings`); Settings → Data shows recordings in the usage line.
- The preview stays usable during recording; covering rules from phase 6 still apply (recording pauses nothing).

## 4. Not in this phase
Recording the whole screen or other apps, editing clips, recording without the preview.
