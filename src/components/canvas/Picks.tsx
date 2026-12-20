import { useCallback, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'motion/react'
import { Crosshair, ImageOff, X } from 'lucide-react'
import { useAttachmentUrl } from '../../lib/attachments'
import { pickName, pickSize, type PendingPick } from '../../lib/picks'
import type { Attachment, Pick } from '../../lib/types'
import { Lightbox } from '../Attachments'
import './canvas.css'

const pop = { type: 'spring', stiffness: 520, damping: 26 } as const
const soft = { type: 'spring', stiffness: 380, damping: 32 } as const

/** Elements picked in the preview, as numbered chips above the message box. */
export function ComposerPicks({ items, onRemove }: { items: PendingPick[]; onRemove: (key: string) => void }) {
  return (
    <AnimatePresence initial={false}>
      {items.length > 0 && (
        <motion.div
          key="picks"
          className="pick-row-wrap"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={soft}
        >
          <div className="pick-row" role="list" aria-label="Picked elements">
            <AnimatePresence mode="popLayout" initial={false}>
              {items.map((p, i) => {
                const name = pickName(p)
                const size = pickSize(p)
                const saving = p.status === 'saving'
                return (
                  <motion.div
                    key={p.key}
                    layout
                    role="listitem"
                    className={`pick-chip ${saving ? 'pick-chip--saving' : ''}`}
                    title={`${p.selector}${size ? ` · ${size}` : ''}`}
                    initial={{ opacity: 0, scale: 0.4, y: 8 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.4, transition: { duration: 0.16 } }}
                    transition={pop}
                  >
                    <AnimatePresence mode="popLayout" initial={false}>
                      <motion.span
                        key={i}
                        className="pick-chip__n"
                        initial={{ scale: 0.3, opacity: 0 }}
                        animate={{ scale: 1, opacity: 1 }}
                        exit={{ scale: 0.3, opacity: 0 }}
                        transition={pop}
                      >
                        {i + 1}
                      </motion.span>
                    </AnimatePresence>
                    <span className="pick-chip__thumb">
                      {p.preview ? <img src={p.preview} alt="" draggable={false} /> : <Crosshair size={14} aria-hidden />}
                      {saving && <span className="att-spinner pick-chip__spin" aria-hidden />}
                    </span>
                    <span className="pick-chip__text">
                      <span className="pick-chip__name">{name}</span>
                      {size && <span className="pick-chip__size">{size}</span>}
                    </span>
                    <motion.button
                      type="button"
                      className="pick-chip__x"
                      onClick={() => onRemove(p.key)}
                      aria-label={`Remove picked element ${i + 1}, ${name}`}
                      title="Remove"
                      whileHover={{ scale: 1.15 }}
                      whileTap={{ scale: 0.85 }}
                    >
                      <X size={11} strokeWidth={3} />
                    </motion.button>
                  </motion.div>
                )
              })}
            </AnimatePresence>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/** The picks a message was sent with, as numbered chips; a click opens the crop. */
export function MessagePicks({ msgId, picks }: { msgId: string; picks: Pick[] }) {
  const [open, setOpen] = useState<number | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  const withImage = picks.filter((p) => p.attachmentId)
  // The lightbox shows the crops as images; `size` is unknown and shows as nothing useful.
  const images: Attachment[] = withImage.map((p) => ({
    id: p.attachmentId!,
    kind: 'image',
    name: `${p.n}. ${pickName(p)} · ${p.selector}`,
    mime: p.mime ?? 'image/png',
    size: 0,
    width: p.width,
    height: p.height,
  }))

  const close = useCallback(() => {
    setOpen(null)
    requestAnimationFrame(() => opener.current?.focus())
  }, [])

  return (
    <div className="msg-picks">
      {picks.map((p) => {
        const idx = withImage.indexOf(p)
        return (
          <MessagePick
            key={p.n}
            msgId={msgId}
            pick={p}
            onOpen={
              idx >= 0
                ? (el) => {
                    opener.current = el
                    setOpen(idx)
                  }
                : undefined
            }
          />
        )
      })}
      {createPortal(
        <AnimatePresence>{open !== null && <Lightbox key="lightbox" msgId={msgId} images={images} start={open} onClose={close} />}</AnimatePresence>,
        document.body,
      )}
    </div>
  )
}

function MessagePick({ msgId, pick, onOpen }: { msgId: string; pick: Pick; onOpen?: (el: HTMLElement) => void }) {
  const { url, missing } = useAttachmentUrl(pick.attachmentId)
  const name = pickName(pick)
  const size = pickSize(pick)
  return (
    <button
      type="button"
      className="pick-chip pick-chip--msg"
      onClick={(e) => url && onOpen?.(e.currentTarget)}
      disabled={!onOpen || !url}
      title={`${pick.selector}${size ? ` · ${size}` : ''}`}
      aria-label={`Picked element ${pick.n}: ${name}${size ? `, ${size}` : ''}`}
    >
      <span className="pick-chip__n">{pick.n}</span>
      <span className="pick-chip__thumb">
        {url ? (
          <motion.img layoutId={`att-${msgId}-${pick.attachmentId}`} src={url} alt="" draggable={false} transition={{ layout: soft }} />
        ) : missing || !pick.attachmentId ? (
          <ImageOff size={13} aria-hidden />
        ) : null}
      </span>
      <span className="pick-chip__text">
        <span className="pick-chip__name">{name}</span>
        {size && <span className="pick-chip__size">{size}</span>}
      </span>
    </button>
  )
}
