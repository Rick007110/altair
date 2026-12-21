import { providerMeta, splitModelId } from './providers'
import type { Msg, Usage } from './types'

/*
 * What replies cost: the prices the providers publish, times the tokens they report. Every
 * amount is an estimate: free plans, discounts, taxes and extra charges aren't known here.
 */

/** The day the prices below were read from the providers' own pages. */
export const PRICES_DATE = '2026-12-21'

/** US dollars per million tokens. */
export interface Price {
  input: number
  output: number
  /** Input read from the provider's cache; without it, cached input costs the full price. */
  cached?: number
  /** Input written to the cache, where that costs extra. */
  cacheWrite?: number
  /** From this many input tokens in one request, that whole request costs `long` instead. */
  longFrom?: number
  long?: { input: number; output: number; cached?: number; cacheWrite?: number }
}

interface Row extends Price {
  /** Matches the model's id without its provider, in lower case. */
  test: RegExp
  /** Hours the price doubles (DeepSeek), checked for the moment of the request. */
  peak?: (at: Date) => boolean
}

/** Exactly this model, or a dated release of it (`gpt-4o-2024-08-06`, `claude-haiku-4-5-20251001`). */
const is = (...names: string[]) => new RegExp(`^(?:${names.map((n) => n.replace(/[.]/g, '\\.')).join('|')})(?:-latest|-\\d{4}-\\d{2}-\\d{2}|-\\d{8})?$`)

const openaiLong = (input: number, cached: number, output: number, writes = true): Price => ({
  input,
  cached,
  output,
  ...(writes ? { cacheWrite: input * 1.25 } : {}),
  longFrom: 272_001,
  long: { input: input * 2, cached: cached * 2, output: output * 1.5, ...(writes ? { cacheWrite: input * 2.5 } : {}) },
})
/** Claude: writing to the 5-minute cache costs a quarter more than plain input. */
const claude = (input: number, cached: number, output: number): Price => ({ input, cached, output, cacheWrite: input * 1.25 })
const grok = (input: number, cached: number, output: number): Price => ({
  input,
  cached,
  output,
  longFrom: 200_000,
  long: { input: input * 2, cached: cached * 2, output: output * 2 },
})

/** DeepSeek's busy hours: 01:00-04:00 and 06:00-10:00 UTC on weekdays (Chinese holidays aren't known here). */
const deepseekPeak = (at: Date) => {
  const day = at.getUTCDay()
  const h = at.getUTCHours()
  return day >= 1 && day <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10))
}

/**
 * Sources: console.groq.com/docs/models and /docs/prompt-caching (cached input is half price),
 * platform.claude.com/docs/en/about-claude/pricing, developers.openai.com/api/docs/pricing and
 * its model pages, docs.x.ai/developers/pricing, api-docs.deepseek.com/quick_start/pricing.
 * A model that isn't listed there has no row: it shows its tokens and no price.
 */
const PRICES: Record<string, Row[]> = {
  groq: [
    { test: /^openai\/gpt-oss-120b$/, input: 0.33, cached: 0.165, output: 0.71 },
    { test: /^openai\/gpt-oss-(safeguard-)?20b$/, input: 0.17, cached: 0.085, output: 0.36 },
    { test: /^qwen\/qwen3\.8-27b$/, input: 0.8, output: 4 },
  ],
  anthropic: [
    { test: is('claude-fable-5-2', 'claude-mythos-5-2'), ...claude(8, 0.2, 40) },
    { test: is('claude-fable-5-1', 'claude-mythos-5-1'), ...claude(10, 0.25, 50) },
    { test: is('claude-fable-5', 'claude-mythos-5'), ...claude(10, 1, 50) },
    { test: is('claude-opus-5-5'), ...claude(4, 0.2, 20) },
    { test: is('claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-opus-4-6', 'claude-opus-4-5'), ...claude(5, 0.5, 25) },
    { test: is('claude-opus-4-1', 'claude-opus-4', 'claude-opus-4-0'), ...claude(15, 1.5, 75) },
    { test: is('claude-sonnet-5-5'), ...claude(2, 0.1, 10) },
    { test: is('claude-sonnet-5'), ...claude(2, 0.2, 10) },
    { test: is('claude-sonnet-4-6', 'claude-sonnet-4-5', 'claude-sonnet-4', 'claude-sonnet-4-0'), ...claude(3, 0.3, 15) },
    { test: is('claude-haiku-5-5'), ...claude(0.1, 0.01, 0.5), longFrom: 100_001, long: claude(0.5, 0.05, 2.5) },
    { test: is('claude-haiku-4-5'), ...claude(1, 0.1, 5) },
  ],
  openai: [
    { test: is('gpt-6.3-astra', 'gpt-6.2-astra'), ...openaiLong(8, 0.4, 40) },
    { test: is('gpt-6-astra'), ...openaiLong(10, 1, 50) },
    { test: is('gpt-6.2-sol', 'gpt-6.1-sol'), ...openaiLong(2, 0.1, 10) },
    { test: is('gpt-6-sol'), ...openaiLong(2, 0.2, 10) },
    { test: is('gpt-6.1-terra'), ...openaiLong(1, 0.05, 5) },
    { test: is('gpt-6-luna'), ...openaiLong(0.1, 0.01, 0.5) },
    { test: is('gpt-5.6-sol'), ...openaiLong(5, 0.5, 30) },
    { test: is('gpt-5.6-terra'), ...openaiLong(2, 0.2, 12) },
    { test: is('gpt-5.6-luna'), ...openaiLong(0.2, 0.02, 1.2) },
    { test: is('gpt-5.5'), ...openaiLong(5, 0.5, 30, false) },
    { test: is('gpt-5.4'), ...openaiLong(2.5, 0.25, 15, false) },
    { test: is('gpt-5.4-mini'), input: 0.75, cached: 0.075, output: 4.5 },
    { test: is('gpt-5.4-nano'), input: 0.2, cached: 0.02, output: 1.25 },
    { test: is('gpt-5.3-chat', 'gpt-5.2'), input: 1.75, cached: 0.175, output: 14 },
    { test: is('gpt-5.1', 'gpt-5'), input: 1.25, cached: 0.125, output: 10 },
    { test: is('gpt-5-mini'), input: 0.25, cached: 0.025, output: 2 },
    { test: is('gpt-5-nano'), input: 0.05, cached: 0.005, output: 0.4 },
    { test: /^chat-latest$/, input: 5, cached: 0.5, output: 30 },
    { test: is('gpt-4.1'), input: 2, cached: 0.5, output: 8 },
    { test: is('gpt-4.1-mini'), input: 0.4, cached: 0.1, output: 1.6 },
    { test: is('gpt-4.1-nano'), input: 0.1, cached: 0.025, output: 0.4 },
    { test: is('gpt-4o'), input: 2.5, cached: 1.25, output: 10 },
    { test: is('gpt-4o-mini'), input: 0.15, cached: 0.075, output: 0.6 },
    { test: is('o3'), input: 2, cached: 0.5, output: 8 },
    { test: is('o4-mini'), input: 1.1, cached: 0.275, output: 4.4 },
  ],
  xai: [
    { test: is('grok-4.7', 'grok-4.6'), ...grok(2, 0.5, 6) },
    { test: is('grok-4.5'), ...grok(2, 0.3, 6) },
    { test: /^grok-4\.3(-latest)?$|^grok-4\.20-(multi-agent|0309)/, ...grok(1.25, 0.2, 2.5) },
  ],
  deepseek: [
    { test: /^deepseek-(flash|v4-flash|v4-flash-vision-exp)$/, input: 0.15, cached: 0.003, output: 0.6, peak: deepseekPeak },
    { test: /^deepseek-v4-pro$/, input: 0.66, cached: 0.022, output: 1.98, peak: deepseekPeak },
  ],
}

/** Runs on the user's own PC, so it costs nothing per token. */
export const isFree = (modelId: string) => providerMeta(splitModelId(modelId).provider).kind === 'local'

const rowOf = (modelId: string) => {
  const { provider, model } = splitModelId(modelId)
  return PRICES[provider]?.find((r) => r.test.test(model.toLowerCase()))
}

/** One request's tokens. `input` includes the cached and cache-written parts. */
export interface RequestTokens {
  input: number
  output: number
  cached?: number
  cacheWrite?: number
}

/** What one request cost in US dollars: 0 for local models, undefined when the price isn't known. */
export function requestCost(modelId: string, t: RequestTokens, at = new Date()): number | undefined {
  if (isFree(modelId)) return 0
  const row = rowOf(modelId)
  if (!row) return undefined
  const p = row.long && row.longFrom && t.input >= row.longFrom ? row.long : row
  const cached = Math.min(t.cached ?? 0, t.input)
  const written = Math.min(t.cacheWrite ?? 0, t.input - cached)
  const sum = (t.input - cached - written) * p.input + cached * (p.cached ?? p.input) + written * (p.cacheWrite ?? p.input) + t.output * p.output
  return (sum / 1_000_000) * (row.peak?.(at) ? 2 : 1)
}

/** Adds one request to a reply's usage. */
export function addUsage(sum: Usage | undefined, modelId: string, t: RequestTokens & { estimated?: boolean }): Usage {
  const cost = requestCost(modelId, t)
  const cached = (sum?.cached ?? 0) + (t.cached ?? 0)
  // One round without a price leaves the whole reply without one.
  const total = cost === undefined || (sum && sum.cost === undefined) ? undefined : (sum?.cost ?? 0) + cost
  return {
    input: (sum?.input ?? 0) + t.input,
    output: (sum?.output ?? 0) + t.output,
    ...(cached ? { cached } : {}),
    ...(sum?.estimated || t.estimated ? { estimated: true } : {}),
    ...(total === undefined ? {} : { cost: total }),
  }
}

export interface ModelUsage extends Usage {
  model: string
  replies: number
  /** Some replies of this model have no known price. */
  unpriced?: boolean
}

export interface ChatUsage {
  models: ModelUsage[]
  input: number
  output: number
  /** Undefined when no reply has a known price. */
  cost?: number
  estimated: boolean
  /** Some replies aren't in `cost`. */
  unpriced: boolean
  /** Every reply came from the user's own PC. */
  free: boolean
}

/** A chat's use, per model (the most used first), or null when no reply says it. */
export function chatUsage(messages: Msg[]): ChatUsage | null {
  const by = new Map<string, ModelUsage>()
  for (const m of messages) {
    if (m.role !== 'assistant' || !m.usage) continue
    const model = m.model ?? ''
    const row = by.get(model) ?? { model, input: 0, output: 0, replies: 0 }
    row.replies++
    row.input += m.usage.input
    row.output += m.usage.output
    if (m.usage.cached) row.cached = (row.cached ?? 0) + m.usage.cached
    if (m.usage.estimated) row.estimated = true
    if (m.usage.cost === undefined) row.unpriced = true
    else row.cost = (row.cost ?? 0) + m.usage.cost
    by.set(model, row)
  }
  if (!by.size) return null
  const models = [...by.values()].sort((a, b) => b.input + b.output - (a.input + a.output))
  const priced = models.filter((m) => m.cost !== undefined)
  return {
    models,
    input: models.reduce((n, m) => n + m.input, 0),
    output: models.reduce((n, m) => n + m.output, 0),
    ...(priced.length ? { cost: priced.reduce((n, m) => n + m.cost!, 0) } : {}),
    estimated: models.some((m) => m.estimated),
    unpriced: models.some((m) => m.unpriced),
    free: models.every((m) => isFree(m.model)),
  }
}

/** `0.0042` → `$0.0042`, `1.234` → `$1.23`, a sliver → `under $0.0001`. */
export function money(usd: number): string {
  if (usd <= 0) return '$0'
  if (usd < 0.0001) return 'under $0.0001'
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  if (usd < 1) return `$${usd.toFixed(3)}`
  return `$${usd.toFixed(2)}`
}
