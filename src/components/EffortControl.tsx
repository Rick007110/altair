import { useRef } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Gauge } from 'lucide-react'
import { EFFORTS, type Effort } from '../lib/types'

const LEVELS: Record<Effort, { label: string; help: string }> = {
  low: { label: 'Low', help: 'Quick answers, least thinking. Fastest and cheapest.' },
  medium: { label: 'Medium', help: 'Thinks when it helps. A good balance for most chats.' },
  high: { label: 'High', help: 'Thinks things through. Slower, better on hard problems.' },
  xhigh: { label: 'X-High', help: 'Digs deep into tricky work. Noticeably slower and pricier.' },
  max: { label: 'Max', help: 'Thinks as long as it needs; slowest and most expensive.' },
}

const spring = { type: 'spring', stiffness: 520, damping: 38 } as const

/** Claude's effort level: a segmented control with a sliding highlight. */
export function EffortControl({ value, onChange }: { value: Effort; onChange: (e: Effort) => void }) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  const current = EFFORTS.indexOf(value)

  // Arrow keys move the choice, like a native radio group.
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0
    const jump = e.key === 'Home' ? 0 : e.key === 'End' ? EFFORTS.length - 1 : -1
    if (!step && jump < 0) return
    e.preventDefault()
    const next = jump >= 0 ? jump : Math.min(EFFORTS.length - 1, Math.max(0, current + step))
    onChange(EFFORTS[next])
    buttons.current[next]?.focus()
  }

  return (
    <>
      <div className="field-row">
        <div className="field-label" id="effort-label">
          <Gauge size={15} /> Effort
          <span className="claude-tag">Claude</span>
        </div>
      </div>
      <p className="field-help">How hard Claude thinks before it answers. Claude models use this instead of temperature.</p>

      <div className="effort" role="radiogroup" aria-labelledby="effort-label" onKeyDown={onKeyDown}>
        {EFFORTS.map((level, i) => {
          const on = level === value
          return (
            <button
              key={level}
              ref={(el) => {
                buttons.current[i] = el
              }}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on ? 0 : -1}
              className={`effort__opt ${on ? 'effort__opt--on' : ''}`}
              onClick={() => onChange(level)}
            >
              {on && <motion.span layoutId="effort-glow" className="effort__glow" transition={spring} />}
              <span className="effort__bars" aria-hidden>
                {EFFORTS.map((_, b) => (
                  <motion.i
                    key={b}
                    initial={false}
                    animate={{ scaleY: b <= i ? 1 : 0.35, opacity: b <= i ? (on ? 1 : 0.55) : 0.18 }}
                    transition={{ ...spring, delay: on ? b * 0.03 : 0 }}
                  />
                ))}
              </span>
              <span className="effort__label">{LEVELS[level].label}</span>
            </button>
          )
        })}
      </div>

      <div className="effort__help" aria-live="polite">
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.p
            key={value}
            initial={{ opacity: 0, y: 8, filter: 'blur(6px)' }}
            animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: -8, filter: 'blur(6px)' }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
          >
            {LEVELS[value].help}
          </motion.p>
        </AnimatePresence>
      </div>
    </>
  )
}
