import { useEffect, useState } from 'react'
import { modelContext, splitThink, type ApiMessage, type ToolDef } from './api'
import { estimateMessages, imageTokensFor, knownLimit } from './budget'
import { pdfRoom, pdfTokens, type PdfRoom } from './pdf'
import { providerMeta, providerOf, splitModelId } from './providers'
import type { ModelInfo, Msg } from './types'

/*
 * How full a chat's context window is: the window per model (the local server's live one, the
 * provider's list, or a known cloud limit) and a rough token estimate of the chat (the same
 * estimate the budget trims with: about 3 characters per token, erring high).
 */

/** Context windows of cloud models whose provider's model list doesn't say them. First match wins. */
const CLOUD_LIMITS: { provider: string; test: RegExp; tokens: number }[] = [
  { provider: 'openai', test: /^gpt-4\.1/, tokens: 1_047_576 },
  { provider: 'openai', test: /^gpt-5.*chat/, tokens: 128_000 },
  { provider: 'openai', test: /^gpt-5/, tokens: 400_000 },
  { provider: 'openai', test: /^(gpt-4o|chatgpt-4o|gpt-4-turbo|o1-mini)/, tokens: 128_000 },
  { provider: 'openai', test: /^o\d/, tokens: 200_000 },
  { provider: 'openai', test: /^gpt-3\.5/, tokens: 16_385 },
  { provider: 'openai', test: /^gpt-4(-\d|$)/, tokens: 8_192 },
  { provider: 'xai', test: /^grok-code/, tokens: 256_000 },
  { provider: 'xai', test: /fast/, tokens: 2_000_000 },
  { provider: 'xai', test: /^grok-4/, tokens: 256_000 },
  { provider: 'xai', test: /^grok-[23]/, tokens: 131_072 },
  { provider: 'deepseek', test: /./, tokens: 128_000 },
  { provider: 'anthropic', test: /./, tokens: 200_000 },
]

/** A known context window for a cloud model, by its id. */
export function cloudContextLimit(modelId: string): number | undefined {
  const { provider, model } = splitModelId(modelId)
  const name = model.toLowerCase()
  return CLOUD_LIMITS.find((l) => l.provider === provider && l.test.test(name))?.tokens
}

/** How much of a PDF a model takes: by its window, or its plan's tokens per minute when that's less. */
export const pdfRoomFor = (model: string, info?: ModelInfo, liveTokens = live.get(model)) =>
  pdfRoom(info?.vision === true, Math.min(knownLimit(model) ?? Infinity, contextLimit(model, info, liveTokens) ?? Infinity))

/** Live windows of local models, as their servers last said them (by `provider:model`). */
const live = new Map<string, number>()

const isLocal = (model: string) => Boolean(model) && providerMeta(providerOf(model)).kind === 'local'

/** The window a local model runs with right now, when its server said it (trimming uses only this). */
export const liveContext = (model: string) => live.get(model)

/**
 * Asks the local server for the model's live window whenever `model` or `refresh` changes
 * (the app passes the streaming state, so it's asked again once a reply loaded the model).
 */
export function useLiveContext(model: string, refresh: unknown): number | undefined {
  const [n, setN] = useState(() => live.get(model))
  useEffect(() => {
    setN(live.get(model))
    if (!isLocal(model)) return
    let on = true
    modelContext(model).then(
      (v) => {
        if (typeof v === 'number' && v > 0) live.set(model, v)
        else live.delete(model)
        if (on) setN(live.get(model))
      },
      () => {},
    )
    return () => {
      on = false
    }
  }, [model, refresh])
  return n
}

/** The window to measure against: the server's live one, the provider's list, or a known limit. */
export function contextLimit(model: string, info?: ModelInfo, liveTokens?: number): number | undefined {
  return liveTokens ?? info?.context ?? cloudContextLimit(model)
}

/** A chat's messages roughly as they go to the model (text, tool calls and results). */
function asApi(messages: Msg[], room: PdfRoom): { api: ApiMessage[]; extra: number } {
  const api: ApiMessage[] = []
  // Tokens the messages' text doesn't show: images, attached text files, picks, recordings.
  let extra = 0
  for (const m of messages) {
    if (m.error) continue
    if (m.role === 'assistant') {
      for (const r of m.rounds ?? []) {
        api.push({ role: 'assistant', content: splitThink(r.content).answer, tool_calls: r.tools.map((t) => ({ id: t.id, name: t.name, arguments: t.args })) })
        for (const t of r.tools) {
          api.push({ role: 'tool', tool_call_id: t.id, name: t.name, content: t.result ?? '' })
          for (const img of t.images ?? []) extra += imageTokensFor(img.width, img.height)
        }
      }
      const answer = splitThink(m.content).answer
      if (answer.trim()) api.push({ role: 'assistant', content: answer })
      continue
    }
    api.push({ role: 'user', content: m.content || m.recording?.transcript || '' })
    for (const a of m.attachments ?? []) extra += a.kind === 'image' ? imageTokensFor(a.width, a.height) : a.kind === 'pdf' ? pdfTokens(a, m.attachments!, room) : Math.ceil(a.size / 3)
    for (const p of m.picks ?? []) extra += Math.ceil((p.html.length + JSON.stringify(p.styles).length) / 3) + (p.attachmentId ? imageTokensFor(p.width, p.height) : 0)
    if (m.recording) extra += Math.ceil((m.recording.summary?.length ?? 0) / 3) + m.recording.overview.length * imageTokensFor(m.recording.frameWidth, m.recording.frameHeight)
  }
  return { api, extra }
}

/** Rough tokens of a chat with its system text and tool definitions. `room`: how much of a PDF the model takes. */
export function estimateChat(messages: Msg[], system: string[], tools?: ToolDef[], room = pdfRoom(false)): number {
  const { api, extra } = asApi(messages, room)
  const sys: ApiMessage[] = system.filter((s) => s.trim()).map((content) => ({ role: 'system', content }))
  return estimateMessages([...sys, ...api], tools) + extra
}
