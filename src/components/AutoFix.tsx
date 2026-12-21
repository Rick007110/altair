import { useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Check, ChevronDown, TriangleAlert, Wrench } from 'lucide-react'
import { countErrors, kindLabel } from '../lib/autofix'
import type { PageError, PreviewCheck } from '../lib/types'
import './autofix.css'

/*
 * What the preview check says in the chat: a card for the message Altair sent by itself, and a
 * quiet line (or a card with a button) under the reply that was checked.
 */

const spring = { type: 'spring', stiffness: 420, damping: 32 } as const

function Errors({ errors }: { errors: PageError[] }) {
  return (
    <ul className="afx__list">
      {errors.map((e, i) => (
        <li key={i}>
          <span className="afx__kind">
            {kindLabel(e.kind)}
            {e.where && e.kind !== 'request' ? ` · ${e.where}` : ''}
          </span>
          <pre className="afx__text">{e.text}</pre>
        </li>
      ))}
    </ul>
  )
}

/** A line that opens to the errors. `children`: a button beside it. */
function Card({ icon, title, errors, tone, children }: { icon: React.ReactNode; title: string; errors: PageError[]; tone: 'ask' | 'warn'; children?: React.ReactNode }) {
  const [open, setOpen] = useState(false)
  return (
    <div className={`afx afx--${tone}`}>
      <div className="afx__row">
        <button type="button" className="afx__head" onClick={() => setOpen((o) => !o)} aria-expanded={open} title={open ? 'Hide the errors' : 'Show the errors'}>
          <motion.span className="afx__icon" initial={{ rotate: -25, scale: 0.5 }} animate={{ rotate: 0, scale: 1 }} transition={{ type: 'spring', stiffness: 500, damping: 15 }}>
            {icon}
          </motion.span>
          <span className="afx__title">{title}</span>
          <motion.span className="afx__chev" animate={{ rotate: open ? 180 : 0 }} transition={spring}>
            <ChevronDown size={15} />
          </motion.span>
        </button>
        {children}
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            className="afx__body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.28, ease: [0.2, 0.8, 0.2, 1] }}
          >
            <Errors errors={errors} />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

/** The message Altair sent by itself. `content` is shown when the errors weren't saved with it. */
export function AutoFixCard({ check, content }: { check?: PreviewCheck; content: string }) {
  const errors = check?.errors.length ? check.errors : [{ kind: 'console' as const, text: content }]
  return (
    <Card tone="ask" icon={<Wrench size={14} />} title={check ? `Altair found ${countErrors(errors.length)} and asked for a fix` : 'Altair asked for a fix'} errors={errors} />
  )
}

/** Under a reply: checking, clean, or what is wrong with a button to have it fixed. */
export function PreviewCheckNote({ check, checking, onFix }: { check?: PreviewCheck; checking: boolean; onFix?: () => void }) {
  const n = check?.errors.length ?? 0
  const title =
    check?.state === 'left' ? `${countErrors(n)} left in the preview after ${check.tries === 1 ? '1 try' : `${check.tries ?? 2} tries`}` : `Found ${countErrors(n)} in the preview`
  return (
    <AnimatePresence mode="wait" initial={false}>
      {checking ? (
        <motion.div key="checking" className="afx-quiet" role="status" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: 0.12 } }}>
          <span className="shimmer-text">Checking the preview…</span>
        </motion.div>
      ) : check?.state === 'clean' ? (
        <motion.div key="clean" className="afx-quiet" role="status" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={spring}>
          <Check size={13} aria-hidden />
          No errors in the preview
        </motion.div>
      ) : check && n > 0 ? (
        <motion.div key="found" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={spring}>
          <Card tone="warn" icon={<TriangleAlert size={14} />} title={title} errors={check.errors}>
            {onFix && (
              <motion.button type="button" className="afx__fix" onClick={onFix} whileTap={{ scale: 0.95 }}>
                <Wrench size={13} aria-hidden />
                {check.state === 'left' ? 'Try again' : n === 1 ? 'Fix this error' : 'Fix these errors'}
              </motion.button>
            )}
          </Card>
        </motion.div>
      ) : null}
    </AnimatePresence>
  )
}
