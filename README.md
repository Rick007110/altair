# Altair

A heavily animated AI chatbot for Groq, Claude (Anthropic), OpenAI, xAI Grok, DeepSeek, local models (LM Studio, Ollama, Unsloth Studio) and any OpenAI-compatible server, built just for fun. React + Vite + Motion, shipped as a lightweight Windows 11 app with Tauri (Rust + WebView2).

## Install

Download `Altair_x.y.z_x64-setup.exe` from the [latest release](https://github.com/rick007110/altair/releases/latest) and run it. Start Altair from the Start menu, paste a key for any provider once, and it's saved in Windows Credential Manager (never in a file). Add more providers later under Settings → Providers; LM Studio and Ollama show up by themselves while their server runs, and Unsloth Studio does too once you've added its key.

Altair checks GitHub for a new version a few seconds after it starts (and under Settings → Updates). Updates are signed, and your chats, skills and keys stay.

The installer isn't code-signed, so Windows SmartScreen may warn the first time: choose **More info → Run anyway**.

## Develop

```powershell
npm install
npm run app:dev
```

Dev builds also read API keys from the project's `.env` (see `.env.example`). `npm run app:build` makes an installer in `src-tauri/target/release/bundle/nsis/`; to sign its update files locally, set `TAURI_SIGNING_PRIVATE_KEY` first.

### Releasing a new version

1. Raise the version in `package.json`, `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml`.
2. Commit, then `git tag v0.1.1` and `git push origin main v0.1.1`.
3. GitHub Actions (`.github/workflows/release.yml`) builds and signs the installer and publishes the release with `latest.json`, which installed copies pick up.

### How it fits together

- `src-tauri/src/lib.rs` is the Rust backend. It holds the keys, calls the providers (`src-tauri/src/providers.rs`), and streams replies to the UI as provider-neutral events over a Tauri channel. Keys never reach the webview.
- `public/splash.html` is the animated splash screen. Rust shows it first, and the main window takes over once the UI is ready.
- The window is frameless with a custom title bar (`src/components/WindowControls.tsx`) over a Windows 11 Mica backdrop.
- Auto-update uses Tauri's updater plugin (`src/lib/updates.ts`, `src/components/UpdateCard.tsx`).

## What's inside

- Streaming replies where each word glows in as it arrives
- Speech to text (Groq Whisper): talk and watch your words fly into the message box phrase by phrase, with a live waveform
- Long chats are trimmed automatically to fit your plan's tokens-per-minute limit
- Reasoning from thinking models (gpt-oss, qwen) in a collapsible block with a timer
- A speed badge with tokens per second
- A model picker grouped by provider, with search and arrow-key navigation; the list comes live from every connected provider
- AI-generated conversation titles that type themselves out
- System prompt, temperature, and a switch to turn background effects off
- Conversations are saved on your PC
- Respects your system's "reduce motion" setting

## Shortcuts

| Key | Action |
| --- | --- |
| `Enter` | Send |
| `Shift` + `Enter` | New line |
| `Esc` | Stop generating |
| `Ctrl` + `K` | New chat |
| `Ctrl` + `B` | Toggle sidebar |
| `/` | Focus the message box |
| `Ctrl` + `M` | Start/stop dictation |

## Regenerating the icon

```powershell
npm run icon
```
