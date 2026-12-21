import type { ApiMessage, Part, ToolDef } from './api'

/*
 * Groq's free tier caps tokens per minute per model (8,000 for gpt-oss-120b).
 * A request counts its input plus the room it asks for the answer, so long
 * chats stop fitting. We learn each model's cap from Groq's own error, keep it,
 * and from then on send only as much recent history as fits.
 */

const KEY = 'harness.tpm'

const read = (): Record<string, number> => {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '{}')
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch {
    return {}
  }
}

export const knownLimit = (model: string): number | undefined => {
  const n = read()[model]
  return typeof n === 'number' && n > 0 ? n : undefined
}

export const rememberLimit = (model: string, limit: number) => {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...read(), [model]: limit }))
  } catch {
    /* not critical */
  }
}

/** Reads Groq's "Request too large … Limit 8000, Requested 11669" error. */
export const parseTooLarge = (message: string) => {
  const m = /Request too large[\s\S]*?Limit (\d+), Requested (\d+)/i.exec(message)
  return m ? { limit: Number(m[1]), requested: Number(m[2]) } : null
}

/** Image sizes, noted when a part is built (parts carry no size on the wire). */
const imageSizes = new WeakMap<Part, { width: number; height: number }>()

/** Remembers an image part's size, so the budget can count it (contract §5). */
export const noteImageSize = (part: Part, width?: number, height?: number) => {
  if (width && height) imageSizes.set(part, { width, height })
}

/** Most providers resize big images down to about this many tokens. */
const IMAGE_MAX_TOKENS = 1600

/** An image counts as ceil(w*h/750) tokens, at most 1600; one of unknown size counts the most. */
const imageTokens = (part: Part) => {
  const s = imageSizes.get(part)
  return s ? Math.min(IMAGE_MAX_TOKENS, Math.ceil((s.width * s.height) / 750)) : IMAGE_MAX_TOKENS
}

/** Rough token count: about 3 characters per token plus overhead per message. Errs high on purpose. */
const estimate = (m: ApiMessage) => {
  let chars = 0
  let images = 0
  if (typeof m.content === 'string') chars = m.content.length
  else
    for (const p of m.content) {
      if (p.type === 'text') chars += p.text.length + 8
      else images += imageTokens(p)
    }
  if (m.role === 'assistant' && m.tool_calls) for (const c of m.tool_calls) chars += c.name.length + c.arguments.length + 24
  if (m.role === 'assistant' && m.native) chars += JSON.stringify(m.native).length
  if (m.role === 'tool') chars += m.name.length + 24
  return Math.ceil(chars / 3) + 8 + images
}

/** Tool definitions count against the limit too (providers expand them into the prompt). */
export const estimateTools = (tools?: ToolDef[]) => (tools?.length ? Math.ceil(JSON.stringify(tools).length / 3) + 40 : 0)

/** Rough tokens of a whole request: its messages plus the tool definitions (the context meter). */
export const estimateMessages = (messages: ApiMessage[], tools?: ToolDef[]) => messages.reduce((n, m) => n + estimate(m), 0) + estimateTools(tools)

/** An image's tokens by its size (unknown size counts the most), as the budget counts them. */
export const imageTokensFor = (width?: number, height?: number) =>
  width && height ? Math.min(IMAGE_MAX_TOKENS, Math.ceil((width * height) / 750)) : IMAGE_MAX_TOKENS

/**
 * Keeps the system messages and as many of the latest messages as fit in `limit`,
 * leaving room for the answer. The newest message is always kept, and so are the
 * last `pinned` messages (the reply in progress). An assistant message with tool
 * calls is never separated from its tool results: they're kept or dropped together.
 * `extra`: tokens something else in the request takes (a summary of the old messages).
 */
export function fitToLimit(messages: ApiMessage[], limit: number, tools?: ToolDef[], pinned = 1, extra = 0) {
  const usable = Math.floor(limit * 0.92)
  const reserve = Math.floor(limit * 0.4)
  // Every system message at the top (the user's prompt, the visuals hint, the skills
  // list) is kept: none of them may be trimmed like history.
  let lead = 0
  while (messages[lead]?.role === 'system') lead++
  const system = messages.slice(0, lead)
  const rest = messages.slice(lead)

  // Group each tool result with the assistant message that asked for it.
  const groups: ApiMessage[][] = []
  for (const m of rest) {
    if (m.role === 'tool' && groups.length) groups[groups.length - 1].push(m)
    else groups.push([m])
  }
  const cost = (g: ApiMessage[]) => g.reduce((n, m) => n + estimate(m), 0)

  let used = system.reduce((n, m) => n + estimate(m), 0) + estimateTools(tools) + extra
  const kept: ApiMessage[][] = []
  let keptCount = 0
  for (let i = groups.length - 1; i >= 0; i--) {
    const c = cost(groups[i])
    const mustKeep = keptCount < pinned
    if (!mustKeep && used + c > usable - reserve) break
    kept.unshift(groups[i])
    keptCount += groups[i].length
    used += c
  }
  // A conversation shouldn't open with an orphaned assistant reply (or its tool results).
  while (kept.length > 1 && kept[0][0].role !== 'user' && keptCount - kept[0].length >= pinned) {
    const g = kept.shift()!
    keptCount -= g.length
    used -= cost(g)
  }

  const left = rest.slice(0, rest.length - keptCount)
  return {
    messages: [...system, ...kept.flat()],
    /** The messages that didn't fit. */
    left,
    // Whatever input didn't use goes to the answer.
    maxTokens: Math.max(256, Math.min(8192, usable - used)),
    // Counted the way the user sees them: one per question and one per reply.
    dropped: left.filter((m) => m.role === 'user' || (m.role === 'assistant' && !m.tool_calls?.length)).length,
  }
}

/** Room for the answer when the history is already fixed (later rounds of one reply). */
export function answerRoom(messages: ApiMessage[], limit: number, tools?: ToolDef[]) {
  const usable = Math.floor(limit * 0.92)
  const used = messages.reduce((n, m) => n + estimate(m), 0) + estimateTools(tools)
  return Math.max(256, Math.min(8192, usable - used))
}
