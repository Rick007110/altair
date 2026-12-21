import { useMemo } from 'react'
import { contextLimit, estimateChat, pdfRoomFor, useLiveContext } from '../lib/context'
import { activeTools, toolByName } from '../lib/tools'
import { VISUALS_HINT } from '../lib/visualsHint'
import type { ModelInfo, Msg, ToolSettings } from '../lib/types'
import './context.css'

const NONE: Msg[] = []

interface ChatProps {
  /** `provider:model` picked now. */
  model: string
  info?: ModelInfo
  messages?: Msg[]
  systemPrompt: string
  visuals: boolean
  /** Light mode for this model: no visuals hint, only the folder/preview/recording tools. */
  light: boolean
  tools: ToolSettings
  workspace: boolean
  preview: boolean
  /** Changes when a reply starts or ends, so a local server is asked for its window again. */
  refresh: unknown
}

/** The meter for the open chat (or the empty new one): what the next request would roughly hold. */
export function ChatContextMeter({ model, info, messages = NONE, systemPrompt, visuals, light, tools, workspace, preview, refresh }: ChatProps) {
  const liveTokens = useLiveContext(model, refresh)
  const recording = messages.some((m) => m.recording)
  const used = useMemo(() => {
    const defs = activeTools(tools, workspace, preview, recording).filter((t) => {
      const def = toolByName(t.name)
      return !light || def?.workspace || def?.preview || def?.recording
    })
    return estimateChat(messages, [systemPrompt, visuals && !light ? VISUALS_HINT : ''], defs, pdfRoomFor(model, info, liveTokens))
  }, [messages, systemPrompt, visuals, light, tools, workspace, preview, recording, model, info, liveTokens])
  return <ContextMeter used={used} limit={contextLimit(model, info, liveTokens)} />
}

/** `12345` → `12k`, `1234` → `1.2k`, `1048576` → `1M`. */
export function shortTokens(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 10_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`
  return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`
}

const R = 7
const CIRC = 2 * Math.PI * R

/**
 * A small ring by the send button: how full the context window of the current chat is with the
 * current model. Amber past 75 %, red past 90 %. Hidden while the window is unknown.
 */
export function ContextMeter({ used, limit }: { used: number; limit?: number }) {
  if (!limit || limit <= 0) return null
  const share = Math.min(1, used / limit)
  const pct = Math.round((used / limit) * 100)
  const tone = share > 0.9 ? 'full' : share > 0.75 ? 'high' : 'ok'
  const label = `≈${shortTokens(used)} of ${shortTokens(limit)} tokens`
  const note = tone === 'full' ? 'Nearly full: older messages get left out, or start a new chat.' : tone === 'high' ? 'Filling up.' : ''
  return (
    <span className={`ctx-meter ctx-meter--${tone}`} tabIndex={0} role="img" aria-label={`Context: ${label} (${pct}%)`}>
      <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden>
        <circle className="ctx-meter__track" cx="10" cy="10" r={R} />
        <circle
          className="ctx-meter__fill"
          cx="10"
          cy="10"
          r={R}
          strokeDasharray={CIRC}
          strokeDashoffset={CIRC * (1 - Math.max(share, used > 0 ? 0.02 : 0))}
          transform="rotate(-90 10 10)"
        />
      </svg>
      <span className="ctx-meter__tip" aria-hidden>
        <strong>{label}</strong>
        <span>
          {pct}% of this model’s context{note ? ` · ${note}` : ''}
        </span>
      </span>
    </span>
  )
}
