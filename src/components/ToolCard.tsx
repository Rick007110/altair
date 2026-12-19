import { memo, useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion, useAnimate, useReducedMotion } from 'motion/react'
import { Ban, Check, ChevronDown, Wrench, X } from 'lucide-react'
import type { ToolRun } from '../lib/types'
import { toolByName } from '../lib/tools'

const spring = { type: 'spring', stiffness: 420, damping: 30 } as const
const pop = { type: 'spring', stiffness: 600, damping: 16 } as const

const duration = (ms: number) => (ms < 1000 ? `${Math.max(1, Math.round(ms))} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`)

/** Pretty-prints the arguments when they're complete JSON; raw text otherwise. */
function prettyArgs(args: string) {
  try {
    return JSON.stringify(JSON.parse(args), null, 2)
  } catch {
    return args
  }
}

interface Props {
  run: ToolRun
  /** Fly in (a card born during this reply) or just be there (a saved message). */
  animateIn: boolean
  /** Place within its round, for a small stagger. */
  index: number
}

/** One tool call: what was asked, whether it worked, and (on click) what came back. */
export const ToolCard = memo(function ToolCard({ run, animateIn, index }: Props) {
  const tool = toolByName(run.name)
  const Icon = tool?.icon ?? Wrench
  const label = tool?.label ?? run.name
  const summary = tool ? tool.summary(run.args) : run.args.slice(0, 80)
  const [open, setOpen] = useState(false)
  const reduce = useReducedMotion()

  // Celebrate (✓ burst) or shake (✕) only when the status changes before our eyes.
  const seen = useRef(run.status)
  const [moment, setMoment] = useState<{ kind: 'done' | 'error'; n: number } | null>(null)
  const [head, animateHead] = useAnimate<HTMLButtonElement>()
  useEffect(() => {
    if (seen.current === 'running' && (run.status === 'done' || run.status === 'error')) {
      setMoment((m) => ({ kind: run.status as 'done' | 'error', n: (m?.n ?? 0) + 1 }))
      if (run.status === 'error' && !reduce && head.current) animateHead(head.current, { x: [0, -7, 6, -4, 3, -1, 0] }, { duration: 0.45, ease: 'easeOut' })
    }
    seen.current = run.status
  }, [run.status, reduce, head, animateHead])

  const running = run.status === 'running'
  const writing = running && run.streaming
  const canOpen = !running && Boolean(run.result)

  return (
    <motion.div
      className={`tool-card tool-card--${run.status} ${writing ? 'tool-card--writing' : ''} ${open ? 'tool-card--open' : ''}`}
      style={{ '--tone': run.status === 'error' ? '255, 84, 112' : (tool?.tone ?? '196, 193, 212') } as React.CSSProperties}
      initial={animateIn ? { opacity: 0, y: 10, scale: 0.95, filter: 'blur(8px)' } : false}
      animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
      exit={{ opacity: 0, scale: 0.96, filter: 'blur(6px)', transition: { duration: 0.15 } }}
      transition={{ ...spring, delay: animateIn ? index * 0.06 : 0 }}
    >
      <button
        ref={head}
        type="button"
        className="tool-card__head"
        onClick={() => canOpen && setOpen((o) => !o)}
        aria-expanded={canOpen ? open : undefined}
        aria-disabled={!canOpen}
        title={canOpen ? (open ? 'Hide the result' : 'Show the result') : undefined}
      >
        <span className="tool-card__icon" aria-hidden>
          <Icon size={14} strokeWidth={2.2} />
        </span>
        <span className={`tool-card__label ${running ? 'shimmer-text' : ''}`}>{label}</span>
        <span className="tool-card__args" title={summary}>
          {summary}
          {writing && <i className="tool-card__caret" aria-hidden />}
        </span>
        <span className="tool-card__end">
          <AnimatePresence initial={false}>
            {run.ms !== undefined && !running && (
              <motion.span
                key="ms"
                className="tool-card__ms"
                initial={{ opacity: 0, x: 6 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ ...spring, delay: 0.05 }}
              >
                {duration(run.ms)}
              </motion.span>
            )}
          </AnimatePresence>
          <span className="tool-card__status" aria-label={statusText(run.status)} title={statusText(run.status)}>
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={run.status}
                className={`tool-badge tool-badge--${run.status}`}
                initial={{ scale: 0.2, opacity: 0, rotate: -60 }}
                animate={{ scale: 1, opacity: 1, rotate: 0 }}
                exit={{ scale: 0.2, opacity: 0, transition: { duration: 0.12 } }}
                transition={pop}
              >
                {run.status === 'running' && <span className="tool-spinner" />}
                {run.status === 'done' && <Check size={12} strokeWidth={3.2} />}
                {run.status === 'error' && <X size={12} strokeWidth={3.2} />}
                {run.status === 'cancelled' && <Ban size={11} strokeWidth={2.6} />}
              </motion.span>
            </AnimatePresence>
            <AnimatePresence>
              {moment?.kind === 'done' && !reduce && <Burst key={moment.n} />}
            </AnimatePresence>
          </span>
          {canOpen && (
            <motion.span className="tool-card__chev" initial={false} animate={{ rotate: open ? 180 : 0 }} transition={spring}>
              <ChevronDown size={14} />
            </motion.span>
          )}
        </span>
      </button>

      <AnimatePresence initial={false}>
        {open && canOpen && (
          <motion.div
            className="tool-card__body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.3, ease: [0.2, 0.8, 0.2, 1] }}
          >
            <div className="tool-card__io">
              <div className="tool-card__section">
                <span className="tool-card__kicker">Input</span>
                <pre className="tool-card__pre tool-card__pre--args">{prettyArgs(run.args) || '{}'}</pre>
              </div>
              <div className="tool-card__section">
                <span className="tool-card__kicker">{run.status === 'error' ? 'Error' : run.status === 'cancelled' ? 'Not run' : 'Result'}</span>
                <pre className="tool-card__pre">{run.result}</pre>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
})

function statusText(s: ToolRun['status']) {
  return s === 'running' ? 'Running' : s === 'done' ? 'Done' : s === 'error' ? 'Failed' : 'Not run'
}

/** A ring of sparks flying out of the check mark. */
function Burst() {
  const n = 10
  return (
    <motion.span className="tool-burst" aria-hidden initial={{ opacity: 1 }} animate={{ opacity: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.7, delay: 0.1 }}>
      {Array.from({ length: n }).map((_, i) => {
        const a = (i / n) * Math.PI * 2 + 0.3
        const r = i % 2 ? 15 : 21
        return (
          <motion.i
            key={i}
            initial={{ x: 0, y: 0, scale: 1.1 }}
            animate={{ x: Math.cos(a) * r, y: Math.sin(a) * r, scale: 0 }}
            transition={{ duration: 0.55, ease: [0.2, 0.8, 0.2, 1] }}
          />
        )
      })}
    </motion.span>
  )
}
