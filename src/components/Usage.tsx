import { useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Coins } from 'lucide-react'
import { PRICES_DATE, chatUsage, isFree, money, type ChatUsage } from '../lib/cost'
import { prettyModel } from '../lib/storage'
import type { Msg, Usage } from '../lib/types'
import { shortTokens } from './ContextMeter'
import './usage.css'

const full = (n: number) => n.toLocaleString('en')

/** A reply's tokens and cost, quietly after its speed. */
export function ReplyUsage({ usage, model }: { usage: Usage; model: string }) {
  const free = isFree(model)
  const about = usage.estimated ? '≈' : ''
  const price = free ? 'free, on your PC' : usage.cost !== undefined ? `≈ ${money(usage.cost)}` : ''
  const lines = [
    `Read: ${about}${full(usage.input)} tokens${usage.cached ? ` (${full(usage.cached)} from the cache, which is cheaper)` : ''}`,
    `Written: ${about}${full(usage.output)} tokens, thinking included`,
    free ? 'Free: this model runs on your PC.' : usage.cost !== undefined ? `Cost: about ${money(usage.cost)}, an estimate at the prices of ${PRICES_DATE}.` : 'Altair doesn’t know this model’s price.',
    ...(usage.estimated ? ['The provider didn’t report all of this, so the tokens are an estimate.'] : []),
  ]
  return (
    <span className="reply-usage" title={lines.join('\n')}>
      · {about}
      {shortTokens(usage.input + usage.output)} tokens
      {price && <> · {price}</>}
    </span>
  )
}

const label = (u: ChatUsage) => (u.free ? 'Free' : u.cost !== undefined ? `≈ ${money(u.cost)}` : `${shortTokens(u.input + u.output)} tokens`)

const none: Msg[] = []

/** What the open chat used so far, by the context meter; opens a breakdown per model. */
export function ChatCost({ messages = none }: { messages?: Msg[] }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const total = useMemo(() => chatUsage(messages), [messages])

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    // Capture phase, so Esc closes this and doesn't also stop the reply.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      button.current?.focus()
    }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  if (!total) return null
  return (
    <span className="chat-cost" ref={root}>
      <button
        ref={button}
        type="button"
        className={`chat-cost__btn ${open ? 'is-on' : ''}`}
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        aria-label={`This chat: ${label(total)}. Show the tokens and cost per model`}
        title="Tokens and cost of this chat"
      >
        <Coins size={13} aria-hidden />
        <span className="chat-cost__num">{label(total)}</span>
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            className="chat-cost__pop"
            role="group"
            aria-label="Tokens and cost of this chat"
            initial={{ opacity: 0, y: 8, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 6, scale: 0.97, transition: { duration: 0.14 } }}
            transition={{ type: 'spring', stiffness: 440, damping: 32 }}
          >
            <div className="chat-cost__head">
              <strong>This chat</strong>
              <strong>{total.free ? 'Free' : total.cost !== undefined ? `≈ ${money(total.cost)}` : 'Price unknown'}</strong>
            </div>
            <ul>
              {total.models.map((m) => {
                const about = m.estimated ? '≈' : ''
                return (
                  <li key={m.model}>
                    <span className="chat-cost__model">{prettyModel(m.model) || 'Unknown model'}</span>
                    <span className="chat-cost__price">{isFree(m.model) ? 'free, on your PC' : m.cost !== undefined ? `≈ ${money(m.cost)}` : 'price unknown'}</span>
                    <span className="chat-cost__tokens">
                      {about}
                      {full(m.input)} read{m.cached ? ` (${full(m.cached)} cached)` : ''} · {about}
                      {full(m.output)} written · {m.replies} {m.replies === 1 ? 'reply' : 'replies'}
                    </span>
                  </li>
                )
              })}
            </ul>
            <p className="chat-cost__note">
              {total.free
                ? 'Models on your own PC cost nothing per token.'
                : `Costs are estimates at the providers’ standard prices of ${PRICES_DATE}. A free plan costs less; your provider’s bill is what counts.`}
              {total.unpriced && total.cost !== undefined && !total.free ? ' Replies without a known price aren’t in the total.' : ''}
            </p>
          </motion.div>
        )}
      </AnimatePresence>
    </span>
  )
}
