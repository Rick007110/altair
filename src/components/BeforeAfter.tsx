import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'motion/react'
import { Columns2, SplitSquareHorizontal, X } from 'lucide-react'
import { useAttachmentUrl } from '../lib/attachments'
import { shortLocal } from '../lib/preview'
import { useCoverPreview } from '../lib/previewCover'
import type { BeforeAfter as Pair } from '../lib/types'
import './beforeafter.css'

/*
 * A reply's before and after pictures (docs/CONTRACT-v070.md): a small thumbnail under the
 * reply, and a viewer with a divider to drag or both pictures side by side.
 */

const soft = { type: 'spring', stiffness: 340, damping: 34 } as const

export function BeforeAfter({ pair }: { pair: Pair }) {
  const before = useAttachmentUrl(pair.before.id)
  const after = useAttachmentUrl(pair.after.id)
  const [open, setOpen] = useState(false)
  const opener = useRef<HTMLButtonElement>(null)
  const close = useCallback(() => {
    setOpen(false)
    requestAnimationFrame(() => opener.current?.focus())
  }, [])
  // The files are gone (or can't be read): nothing to compare.
  if (before.missing || after.missing) return null
  const ready = before.url && after.url
  return (
    <>
      <button ref={opener} type="button" className="ba-thumb" disabled={!ready} onClick={() => setOpen(true)} title="Compare the page before and after this reply">
        <span className="ba-thumb__pics" aria-hidden>
          {ready && (
            <>
              <img src={before.url} alt="" draggable={false} />
              <img src={after.url} alt="" draggable={false} className="ba-thumb__after" />
              <i />
            </>
          )}
        </span>
        <span>Before and after</span>
      </button>
      {createPortal(<AnimatePresence>{open && ready && <Viewer key="ba" pair={pair} before={before.url!} after={after.url!} onClose={close} />}</AnimatePresence>, document.body)}
    </>
  )
}

const clamp = (n: number) => Math.min(100, Math.max(0, n))

/** Where a key moves the divider, or null when it isn't one of its keys. */
function keyTarget(key: string, at: number, big: boolean) {
  const step = big ? 10 : 2
  if (key === 'ArrowLeft' || key === 'ArrowDown') return at - step
  if (key === 'ArrowRight' || key === 'ArrowUp') return at + step
  if (key === 'PageDown') return at - 10
  if (key === 'PageUp') return at + 10
  if (key === 'Home') return 0
  if (key === 'End') return 100
  return null
}

function Viewer({ pair, before, after, onClose }: { pair: Pair; before: string; after: string; onClose: () => void }) {
  useCoverPreview(true, 280)
  const [both, setBoth] = useState(false)
  const [at, setAt] = useState(50)
  const box = useRef<HTMLDivElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const divider = useRef<HTMLDivElement>(null)

  useEffect(() => {
    divider.current?.focus({ preventScroll: true })
    // Capture phase, so the app's own Esc (stop the reply) doesn't also fire.
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
      } else if (e.key === 'Tab') {
        const stops = [...(root.current?.querySelectorAll<HTMLElement>('button, [role=slider]') ?? [])]
        if (!stops.length) return
        const i = stops.indexOf(document.activeElement as HTMLElement)
        e.preventDefault()
        stops[(i + (e.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])

  const follow = (e: PointerEvent) => {
    const r = box.current?.getBoundingClientRect()
    if (r?.width) setAt(clamp(((e.clientX - r.left) / r.width) * 100))
  }
  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    divider.current?.focus({ preventScroll: true })
    follow(e)
  }
  const onKey = (e: KeyboardEvent) => {
    const next = keyTarget(e.key, at, e.shiftKey)
    if (next === null) return
    e.preventDefault()
    e.stopPropagation()
    setAt(clamp(next))
  }

  const w = pair.after.width || pair.before.width || 16
  const h = pair.after.height || pair.before.height || 10

  return (
    <motion.div
      ref={root}
      className="ba-view"
      role="dialog"
      aria-modal="true"
      aria-label="Before and after"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.2 }}
    >
      <div className="ba-view__scrim" onClick={onClose} />
      <div className="ba-view__stage">
        {both ? (
          <motion.div key="both" className="ba-both" initial={{ opacity: 0, scale: 0.97 }} animate={{ opacity: 1, scale: 1 }} transition={soft}>
            <figure>
              <figcaption>Before</figcaption>
              <img src={before} alt="The page before this reply" draggable={false} />
            </figure>
            <figure>
              <figcaption>After</figcaption>
              <img src={after} alt="The page after this reply" draggable={false} />
            </figure>
          </motion.div>
        ) : (
          <motion.div
            key="slide"
            ref={box}
            className="ba-slide"
            style={{ '--w': w, '--h': h, '--at': `${at}%` } as React.CSSProperties}
            onPointerDown={onDown}
            onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && follow(e)}
            initial={{ opacity: 0, scale: 0.97 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={soft}
          >
            <img src={after} alt="The page after this reply" draggable={false} />
            <img src={before} alt="The page before this reply" draggable={false} className="ba-slide__before" />
            <span className="ba-tag ba-tag--l" style={{ opacity: at > 12 ? 1 : 0 }}>
              Before
            </span>
            <span className="ba-tag ba-tag--r" style={{ opacity: at < 88 ? 1 : 0 }}>
              After
            </span>
            <div
              ref={divider}
              className="ba-divider"
              role="slider"
              tabIndex={0}
              aria-label="Divider between before and after"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(at)}
              aria-valuetext={`${Math.round(at)}% before`}
              onKeyDown={onKey}
            >
              <span>
                <SplitSquareHorizontal size={15} aria-hidden />
              </span>
            </div>
          </motion.div>
        )}
      </div>
      <motion.div className="ba-bar" initial={{ y: 14 }} animate={{ y: 0 }} exit={{ y: 14 }} transition={soft}>
        <span className="ba-bar__url">{shortLocal(pair.url)}</span>
        <div className="ba-bar__modes" role="group" aria-label="How to compare">
          <button type="button" aria-pressed={!both} onClick={() => setBoth(false)}>
            <SplitSquareHorizontal size={14} aria-hidden /> Slide
          </button>
          <button type="button" aria-pressed={both} onClick={() => setBoth(true)}>
            <Columns2 size={14} aria-hidden /> Side by side
          </button>
        </div>
        <button type="button" className="ba-bar__close" onClick={onClose} aria-label="Close (Esc)" title="Close (Esc)">
          <X size={16} />
        </button>
      </motion.div>
    </motion.div>
  )
}
