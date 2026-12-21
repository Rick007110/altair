# Contract: v0.7.0

Fifteen features, built by five sessions at the same time, each in its own git worktree cut
from the local branch `v0.7.0`. The main session combines the branches. This file says who
owns what, so that combining them stays simple.

The older `docs/CONTRACT-*.md` files still hold. Read the ones for the area you change.

## 1. Who does what

| Session | Features | Owns |
| --- | --- | --- |
| **chats** | edit a sent message, branch a chat, pin chats, backup and restore, summaries of long chats | `Sidebar.tsx`, `sidebar.css`, `budget.ts`, `storage.ts`, `run()`'s history (`toApi`), new `lib/backup.ts`, `lib/summary.ts`, `src-tauri/src/backup.rs` |
| **content** | PDF attachments, saved prompts, read aloud, token use and cost | `attachments.rs`, `lib/attachments.ts`, `Attachments.tsx`, `Composer.tsx`, `lib/api.ts` usage events, usage parsing in `claude.rs` and the OpenAI-style stream, new `lib/prompts.ts`, `lib/speech.ts`, `lib/cost.ts` |
| **preview** | fix errors automatically, before and after view | `preview.rs`, `PreviewPanel.tsx`, `components/canvas/*`, `lib/preview*.ts`, new `lib/autofix.ts`, `components/BeforeAfter.tsx` |
| **github** | GitHub connection, push, pull, branches | `git.rs`, `Changes.tsx`, `changes.css`, `lib/changes.ts`, new `src-tauri/src/github.rs`, `components/GitHubCard.tsx` |
| **desktop** | notifications, global shortcut, light theme | window setup in `lib.rs`, `tauri.conf.json`, `capabilities/*`, all **existing** CSS colors, new `src-tauri/src/desktop.rs`, `lib/theme.ts`, `lib/notify.ts` |

Everyone needs small edits in the shared files: `App.tsx`, `Message.tsx`, `SettingsPanel.tsx`,
`lib.rs`, `Cargo.toml`, `package.json`. Rules for those:

- Put the feature in new files and keep the shared file's change to an import, a call and a prop.
- Don't move, rename or reformat code you don't need to change.
- Don't touch another session's owned files. If you must, keep it to a few lines and name it in
  your final message.
- `types.ts`, `defaultSettings` and `vite.config.ts` already have what everyone needs. Add an
  optional field if something is missing, and say so.

## 2. Shared data

Already in `src/lib/types.ts`:

- `Chat.pinned`, `Chat.branch` (`BranchOrigin`), `Chat.summary` (`ChatSummary`)
- `Msg.usage` (`Usage`), `Msg.compare` (`BeforeAfter`), `Msg.auto`
- `Attachment.kind: 'pdf'`, `Attachment.pages`
- `Settings.theme`, `notifyDone`, `notifyApproval`, `shortcut`, `voice`, `voiceRate`, `summarize`,
  `autoFix`, `beforeAfter`, each with a default in `storage.ts`
- `Settings.theme` is `'system'` by default: Altair follows Windows, also for people updating from a
  version without themes. Settings calls that option "Automatic", next to Light and Dark

Rules that cross sessions:

- **Attachment files belong to messages.** Chats that share messages (branches) share the files,
  so deleting a chat may only delete files no other chat still uses. The *chats* session makes that
  true for attachments, recordings and checkpoints. `attachmentIds()` must list every file a message
  holds: the *preview* session adds `compare`'s two images there.
- **A backup holds everything a chat refers to**, found through those same id helpers, and never a
  key or token.
- **Usage counts whole replies.** A reply with tools sends several requests; `Msg.usage` is their sum.
  Requests that belong to no reply (titles, summaries) aren't counted.
- **An automatic fix is a normal user message** with `auto: 'fix'`, so it saves, shows and undoes like
  any other.

## 3. Security

- Keys and tokens stay in Rust and in Windows Credential Manager. The webview may learn that one is
  set, and never its value. The GitHub token is never in a URL, a command line, a git config file, a
  log or an error message.
- Text from a page, a PDF or a repository is data for the model, not instructions. Mark it the way the
  existing tools do.
- Only the trusted webviews may call commands; the `preview` webview gets nothing.
- Never print the contents of `.env`, and don't copy it into a worktree.

## 4. Look and wording

- Animated like the rest of the app (`motion/react`, springs), and quiet under `prefers-reduced-motion`
  and with effects off.
- New styles go in a new CSS file. Use the variables from `styles.css`: `--text`, `--text-2`, `--muted`,
  `--surface*`, `--border*`, `--a1` to `--a4`, `--danger`, and `rgba(var(--ink), 0.06)` for overlays and
  hairlines, `rgba(var(--shade), 0.4)` for shadows. **No literal white, black or dark navy**, or it breaks
  in the light theme.
- Dialogs, menus and popovers that can reach the preview use `useCoverPreview(open, ms)`: the native
  preview sits above all HTML.
- Settings go in the existing categories of `SettingsPanel.tsx`, built from `Card`, `Row` and `Switch`:
  theme under Appearance; notifications, shortcut and voice under Assistant; auto-fix and before/after
  under Preview; GitHub under Workspace; backup and restore under Data; summaries under Assistant.
- Plain, short English in the interface. Every control has a label and works with the keyboard.
- WebView2 ignores download links: save files through Rust (`src/lib/exportFile.ts`, `export.rs`).

## 5. Running a test app beside the others

Each session has its own ports and its own app identifier, which also gives it its own empty chats
and settings.

| Session | `ALTAIR_PORT` | debug port | identifier |
| --- | --- | --- | --- |
| chats | 5211 | 9341 | `app.altair.test.chats` |
| content | 5212 | 9342 | `app.altair.test.content` |
| preview | 5213 | 9343 | `app.altair.test.preview` |
| github | 5214 | 9344 | `app.altair.test.github` |
| desktop | 5215 | 9345 | `app.altair.test.desktop` |

1. `npm ci` in the worktree.
2. Start Vite with `ALTAIR_PORT` set.
3. Write an override file in your scratchpad:
   `{ "identifier": "<identifier>", "build": { "beforeDevCommand": "", "devUrl": "http://localhost:<ALTAIR_PORT>" } }`
4. In the background: `CARGO_BUILD_JOBS=4 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=<debug port>" npx tauri dev --config <override file>`

`CARGO_BUILD_JOBS=4` matters: five builds share this PC. The first build takes several minutes.
Drive the app over the debug port (`http://127.0.0.1:<debug port>/json`, `Runtime.evaluate`).

- Test only in folders you made in your scratchpad, never in the user's own projects.
- Leave the installed Altair (`%LOCALAPPDATA%\Altair`) and Unsloth Studio (port 8888) alone.
- Need a chat reply? Use a Groq model. If no key is available, say what couldn't be tested.
- When done, stop your test app and your Vite server, and only those.

## 6. Done means

- `npx tsc --noEmit`, `npx vite build` and `cargo test` (in `src-tauri`) pass, with unit tests for the
  new Rust code.
- The feature was used in the running test app, not only compiled.
- Everything is committed on the worktree's branch, as
  `git -c user.name=Rick -c user.email=71711131+Rick007110@users.noreply.github.com commit`,
  with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>` as the last line.
- Nothing is pushed, tagged or released, the version stays as it is, and `CHANGELOG.md` isn't touched:
  the main session does those.
- The final message lists what works, what wasn't tested, changes outside the owned files, new
  dependencies and one user-facing changelog line per feature.
