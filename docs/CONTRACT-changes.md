# Contract: phase 8, undo and "what changed"

Built in two halves: Rust (`src-tauri/`) and the UI (`src/`). Builds on phase 4 (`CONTRACT-workspace.md`: `apply_write` / `apply_edit`, the allowlist, atomic writes, hash checks).

## Roadmap after this phase (agreed with the user)
- 9: project instructions (`AGENTS.md` / `ALTAIR.md`) + chats grouped per project; search across chats + export to Markdown.
- 10: preview quality checks (accessibility + speed) + devices side by side; guides passed to the AI as text.
- 11: clear errors and context meter for local servers (Unsloth, LM Studio, Ollama) + web search tool.
- 12: MCP servers.
- Any time: code signing, once the user has a certificate.

## 1. What the user gets
- **Undo per reply.** Under every assistant reply that changed files: a row "Changed 3 files · Undo". Undo puts every file back the way it was before that reply (files the reply created are deleted again). It asks first ("Undo the changes to 3 files from this reply?") and shows the list. After an undo the row says "Undone · Redo".
- **Conflicts.** If a file was changed again after that reply (by a later reply, by the user, or by a command), Undo shows which files and offers: "Undo the others" or "Undo all anyway" (overwrites). Never silently overwrite a later change.
- **Changes panel per chat.** A "Changes" button next to Processes (with a count) opens a drawer: every file this chat changed, grouped per reply (newest first), each with +/− counts; clicking a file shows its diff (the existing diff view from phase 4) between before-this-chat and now. Per reply: Undo / Redo.
- **Git.** If the folder is a git repository (`git` on PATH and `.git` present), the drawer also shows the branch, how many files differ from HEAD, and a **Commit** button: a message field pre-filled by the AI (one short request to the chat's model: "Write a one-line commit message for these changes" with the diff stat and up to ~4 KB of diff), editable, then `git add` of exactly the files this chat changed and `git commit`. It never pushes, never touches other files, and shows the git output. No git → the section isn't shown.
- **Commands can't be undone.** Changes made by `run_command` (npm install, a build) aren't tracked; the drawer says so in one line when the chat ran commands.

## 2. Rust
### Snapshots
Before `apply_write` / `apply_edit` writes, Rust stores the file's previous content (or "didn't exist") once per reply:
`<app data>/checkpoints/<checkpointId>/` with `manifest.json` `{ id, root, createdAt, files: { "<rel path>": { existed: bool, blob?: "<sha256>", afterHash: "<sha256 of what this reply left>" } } }` and blobs in `<app data>/checkpoints/blobs/<sha256>` (shared, deduplicated). `afterHash` is updated on every write in that reply.
- `apply_write` and `apply_edit` take an optional `checkpoint: string` (id made by the UI per reply: 16 hex). Without it they behave as now.
- Limits: files over 5 MB aren't snapshotted (the write still happens; the result says `snapshot: false`), at most 500 files per checkpoint.

### Commands
| Command | Args | Returns |
| --- | --- | --- |
| `checkpoint_info` | `{ id }` | `{ id, root, files: [{ path, existed, changedSince: bool, deleted: bool }] }` — `changedSince` = the file's current hash ≠ `afterHash` |
| `checkpoint_undo` | `{ id, force?: bool, only?: string[] }` | `{ restored: string[], skipped: [{ path, reason }] }`. Restores `existed` files from blobs, deletes files the reply created. Files with `changedSince` are skipped unless `force`. Before restoring, saves the current state as a **redo** snapshot. All writes atomic, paths re-checked against the allowlist. |
| `checkpoint_redo` | `{ id }` | same shape; puts back what undo replaced. |
| `checkpoint_diff` | `{ id?, ids?: string[], path }` | `{ before: string \| null, after: string \| null, binary: bool }` — before = the oldest snapshot among the given checkpoints, after = the file now. |
| `delete_checkpoints` | `{ ids }` | null (blobs no longer referenced are removed) |
| `checkpoints_usage` | | `{ count, bytes }` |
| `git_status` | `{ root }` | `{ repo: bool, branch?, dirty: number, files: [{ path, status }] }` (`git status --porcelain=v1 -b`, run with no window, 10 s timeout) |
| `git_diff` | `{ root, paths }` | `{ stat: string, diff: string }` (diff trimmed to 20 KB) |
| `git_commit` | `{ root, paths, message }` | `{ output, commit: string }`. `git add -- <paths>` then `git commit -m <message> -- <paths>`; paths must be inside the root; message 1–500 chars; never push, never `-a`. |

Git runs via `std::process::Command` with `CREATE_NO_WINDOW`, `GIT_TERMINAL_PROMPT=0`, in the root; missing git → `repo: false`.

## 3. UI
- Each assistant reply that runs a write/edit gets a checkpoint id (made when its first file change runs) saved on the message: `Msg.checkpoint?: { id: string; files: string[]; undone?: boolean }`.
- The row under the reply, the confirm dialog (uses the existing approval/dialog look), conflict choice, Redo.
- Changes drawer: `src/components/Changes.tsx` + CSS, matching the Processes drawer's look and open/close animation; registers as covering the preview when they overlap (phase 6 `previewCover`).
- Deleting a chat deletes its checkpoints. Settings → Data shows checkpoint usage.
- The commit message request uses the chat's current model, non-streaming is fine; on failure the field stays empty.
