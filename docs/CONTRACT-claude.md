# Phase 2 contract: Claude provider

Shared by the Rust backend (`src-tauri/`), the browser proxy (`server/`) and the UI (`src/`). Keep all three in step with this file.

## Provider

| field | value |
| --- | --- |
| id | `anthropic` |
| name | `Anthropic Claude` (UI may show "Claude") |
| kind | new `Anthropic` kind (not OpenAI-compatible) |
| base url | `https://api.anthropic.com` (not editable) |
| key | required. Credential Manager service `Harness (Anthropic API key)` (user = provider id, same rule as the others), env / .env `ANTHROPIC_API_KEY` |
| registry position | right after `groq` |

Calls go through the **official SDK**: Rust crate `anthropic` (0.3.x, already in Cargo.toml) and `@anthropic-ai/sdk` in the proxy. Never raw HTTP to api.anthropic.com.

## Models

`/models` equivalent: the SDK's models list (all pages). Each becomes
`{ id: "anthropic:<model id>", provider: "anthropic", owner: "Anthropic", context: <max_input_tokens if the API gives it, else null> }`.
A 401/403 from the list means a bad key (same handling as other providers).

## Chat request (UI → backend)

Same body as today plus one optional field:

```json
{ "model": "anthropic:claude-opus-5-5", "messages": [{ "role": "system|user|assistant", "content": "..." }],
  "temperature": 0.7, "max_completion_tokens": 400, "effort": "low|medium|high|xhigh|max" }
```

Adapter rules:
- All `system` messages → joined (blank line) into the top-level `system` parameter. Others → messages in order, plain text only.
- **Never send `temperature`** to Claude.
- `max_tokens` = `max_completion_tokens` if given, else **64000**. Always stream.
- `thinking: { type: "adaptive", display: "summarized" }` and `output_config.effort` = `effort` (when given).
- Models that reject those: if the API answers 400 and the message mentions `thinking`, `effort` or `output_config`, retry **once** without thinking and effort.
- Refusal fallbacks: for models whose id starts with `claude-fable-5-2`, `claude-fable-5-1`, `claude-opus-5-5`, `claude-opus-5` (exact `claude-opus-5`, not 4.x), `claude-sonnet-5-5`: use the beta messages API with beta `server-side-fallback-2026-07-01` and `fallbacks: "default"`. Other models: no fallbacks (plain or beta API, your choice).
- Previous assistant turns are plain text; thinking blocks are never sent back.

## Events (backend → UI)

The existing events, plus one new one:

| Claude stream | event |
| --- | --- |
| `thinking_delta` | `{ "type": "reasoning", "text": ... }` |
| `text_delta` | `{ "type": "text", "text": ... }` |
| a `fallback` content block starting | `{ "type": "notice", "text": "Answered by <fallback model> after <original model> declined." }` (use the names the API gives; if none, a generic sentence) |
| end of message | `{ "type": "usage", "inputTokens": <input>, "outputTokens": <output> }` then `{ "type": "done", "stop": <stop_reason> }` |
| API error before or during the stream | error as today (`ApiError {message,status}` before; `{ "type": "error", "message", "status" }` mid-stream) |

`stop` is Claude's stop reason as is: `end_turn`, `max_tokens`, `refusal`, `pause_turn`, …

## UI

- Provider meta: color `#d97757`, keys at `https://platform.claude.com/settings/keys`, placeholder `sk-ant-…`, env `ANTHROPIC_API_KEY`, help "Claude models, billed per token. A Claude Code or claude.ai subscription is not an API key."
- Setting `effort` (default `"medium"`), shown instead of Temperature when the selected model is a Claude model; sent as `effort` on every Claude request. Title generation uses `effort: "low"`.
- `notice` events and the `stop` reason are stored on the message (`notice?: string`, `stop?: string`) and shown as a small note under the reply: `refusal` → "Claude declined to answer this.", `max_tokens` / `length` → "The reply hit its length limit and was cut off.", plus the notice text.
