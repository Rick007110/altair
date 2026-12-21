import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'motion/react'
import { BookOpenText, ChevronLeft, ChevronRight, EyeOff, FileCode2, FileText, ImageOff, ImagePlus, X } from 'lucide-react'
import { extOf, formatBytes, useAttachmentUrl } from '../lib/attachments'
import { pageCount } from '../lib/pdf'
import type { Attachment } from '../lib/types'
import { useCoverPreview } from '../lib/previewCover'
import './attachments.css'

const pop = { type: 'spring', stiffness: 520, damping: 26 } as const
const soft = { type: 'spring', stiffness: 380, damping: 32 } as const

/** Code-ish files get the code icon, the rest the page icon. */
const CODE_EXT = /^(js|mjs|cjs|jsx|ts|tsx|mts|cts|py|rs|go|java|kt|c|h|cc|cpp|hpp|cs|rb|php|swift|sh|ps1|lua|sql|json|ya?ml|toml|xml|html?|css|scss|vue|svelte)$/
const FileIcon = ({ name, size }: { name: string; size: number }) =>
  extOf(name) === 'pdf' ? <BookOpenText size={size} aria-hidden /> : CODE_EXT.test(extOf(name)) ? <FileCode2 size={size} aria-hidden /> : <FileText size={size} aria-hidden />

/** What a file's chip says after its name: a PDF's pages, or the size. */
const sizeLabel = (a: { kind: Attachment['kind']; pages?: number; size: number }) => (a.kind === 'pdf' && a.pages ? pageCount(a.pages) : formatBytes(a.size))

/* ==========================================================================
   Composer: chips above the text
   ========================================================================== */

/** An attachment in the composer, before the message is sent. */
export interface PendingAttachment {
  key: string
  kind: Attachment['kind']
  name: string
  mime: string
  size: number
  width?: number
  height?: number
  /** PDFs: see `Attachment`. */
  pages?: number
  chars?: number
  scans?: number
  /** Object URL of the picked file, for the thumbnail. */
  preview?: string
  status: 'saving' | 'ready'
  id?: string
}

interface ChipsProps {
  items: PendingAttachment[]
  onRemove: (key: string) => void
  /** The model may not see images: image chips and a note say so. */
  visionWarning: boolean
}

export function ComposerAttachments({ items, onRemove, visionWarning }: ChipsProps) {
  const hasImages = items.some((a) => a.kind === 'image')
  const warn = visionWarning && hasImages
  const scan = visionWarning ? items.find((a) => a.scans) : undefined
  return (
    <AnimatePresence initial={false}>
      {items.length > 0 && (
        <motion.div
          key="att-row"
          className="att-row-wrap"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={soft}
        >
          <div className="att-row" role="list" aria-label="Attachments">
            <AnimatePresence mode="popLayout" initial={false}>
              {items.map((a) => (
                <AttachChip key={a.key} item={a} warn={(warn && a.kind === 'image') || (visionWarning && Boolean(a.scans))} onRemove={() => onRemove(a.key)} />
              ))}
            </AnimatePresence>
          </div>
          <AnimatePresence initial={false}>
            {warn && (
              <motion.div
                key="vision"
                className="att-warn"
                role="note"
                initial={{ opacity: 0, y: -4, height: 0, filter: 'blur(4px)' }}
                animate={{ opacity: 1, y: 0, height: 'auto', filter: 'blur(0px)' }}
                exit={{ opacity: 0, y: -4, height: 0, filter: 'blur(4px)' }}
                transition={soft}
              >
                <span className="att-warn__pill">
                  <EyeOff size={12} aria-hidden />
                  This model may not see images
                </span>
              </motion.div>
            )}
            {scan && (
              <motion.div
                key="scan"
                className="att-warn"
                role="note"
                initial={{ opacity: 0, y: -4, height: 0, filter: 'blur(4px)' }}
                animate={{ opacity: 1, y: 0, height: 'auto', filter: 'blur(0px)' }}
                exit={{ opacity: 0, y: -4, height: 0, filter: 'blur(4px)' }}
                transition={soft}
              >
                <span className="att-warn__pill">
                  <EyeOff size={12} aria-hidden />
                  {scan.scans === scan.pages ? 'This PDF is a scan' : `${pageCount(scan.scans)} of this PDF ${scan.scans === 1 ? 'is a scan' : 'are scans'}`}: only a model with the eye can read {scan.scans === scan.pages ? 'it' : scan.scans === 1 ? 'that page' : 'those'}
                </span>
              </motion.div>
            )}
          </AnimatePresence>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

function AttachChip({ item, warn, onRemove }: { item: PendingAttachment; warn: boolean; onRemove: () => void }) {
  const saving = item.status === 'saving'
  const label = `${item.name}, ${item.kind === 'pdf' && item.pages ? `${pageCount(item.pages)}, ` : ''}${formatBytes(item.size)}${saving ? ', saving' : ''}`
  return (
    <motion.div
      layout
      role="listitem"
      className={`att-chip att-chip--${item.kind === 'image' ? 'image' : 'text'} ${saving ? 'att-chip--saving' : ''} ${warn ? 'att-chip--warn' : ''}`}
      title={label}
      aria-label={label}
      initial={{ opacity: 0, scale: 0.4, rotate: -8 }}
      animate={{ opacity: 1, scale: 1, rotate: 0 }}
      exit={{ opacity: 0, scale: 0.4, rotate: 6, transition: { duration: 0.16 } }}
      transition={pop}
    >
      {item.kind === 'image' ? (
        <span className="att-chip__thumb">{item.preview && <img src={item.preview} alt="" draggable={false} />}</span>
      ) : (
        <>
          <span className="att-chip__icon">
            <FileIcon name={item.name} size={16} />
          </span>
          <span className="att-chip__text">
            <span className="att-chip__name">{item.name}</span>
            <span className="att-chip__size">{sizeLabel(item)}</span>
          </span>
        </>
      )}
      <AnimatePresence>
        {saving && (
          <motion.span key="spin" className="att-chip__saving" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} aria-hidden>
            <span className="att-spinner" />
          </motion.span>
        )}
      </AnimatePresence>
      <motion.button
        type="button"
        className="att-chip__x"
        onClick={onRemove}
        aria-label={`Remove ${item.name}`}
        title="Remove"
        whileHover={{ scale: 1.15 }}
        whileTap={{ scale: 0.85 }}
      >
        <X size={11} strokeWidth={3} />
      </motion.button>
    </motion.div>
  )
}

/* ==========================================================================
   Drop overlay: the whole window while files are dragged over it
   ========================================================================== */

export function DropOverlay({ show, full }: { show: boolean; full: boolean }) {
  // The native preview would sit on top of the overlay.
  useCoverPreview(show, 200)
  return createPortal(
    <AnimatePresence>
      {show && (
        <motion.div
          key="drop"
          className="drop"
          aria-hidden
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0, transition: { duration: 0.18 } }}
          transition={{ duration: 0.18 }}
        >
          <motion.div
            className={`drop__frame ${full ? 'drop__frame--full' : ''}`}
            initial={{ scale: 1.04, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 1.03, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 320, damping: 26 }}
          >
            <motion.span
              className="drop__icon"
              initial={{ y: 18, scale: 0.6, rotate: -12 }}
              animate={{ y: 0, scale: 1, rotate: 0 }}
              transition={{ type: 'spring', stiffness: 420, damping: 16, delay: 0.04 }}
            >
              <ImagePlus size={30} strokeWidth={1.8} />
            </motion.span>
            <motion.p className="drop__title" initial={{ y: 10, opacity: 0 }} animate={{ y: 0, opacity: 1 }} transition={{ ...soft, delay: 0.08 }}>
              {full ? 'This message is full' : 'Drop to attach'}
            </motion.p>
            <motion.p className="drop__sub" initial={{ y: 10, opacity: 0 }} animate={{ y: 0, opacity: 1 }} transition={{ ...soft, delay: 0.13 }}>
              {full ? 'A message can carry at most 10 files' : 'Images, PDFs and text files · up to 10 per message'}
            </motion.p>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  )
}

/* ==========================================================================
   In the chat: images in a small grid, text files as chips, and a lightbox
   ========================================================================== */

const GRID_MAX = 4
/** `custom` value for the lightbox image while the lightbox closes. */
const CLOSE = 99

export function MessageAttachments({ msgId, items }: { msgId: string; items: Attachment[] }) {
  const images = items.filter((a) => a.kind === 'image')
  const files = items.filter((a) => a.kind !== 'image')
  const [open, setOpen] = useState<number | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  const visible = images.slice(0, GRID_MAX)
  const extra = images.length - visible.length

  const close = useCallback(() => {
    setOpen(null)
    // Focus goes back to the thumbnail that opened it, once it's back in place.
    requestAnimationFrame(() => opener.current?.focus())
  }, [])

  return (
    <div className="msg-att">
      {images.length > 0 && (
        <div className={`msg-att__grid msg-att__grid--${Math.min(visible.length, GRID_MAX)}`}>
          {visible.map((a, i) => (
            <Thumb
              key={a.id}
              item={a}
              single={visible.length === 1}
              layoutId={`att-${msgId}-${a.id}`}
              more={i === visible.length - 1 && extra > 0 ? extra : 0}
              onOpen={(el) => {
                opener.current = el
                setOpen(i)
              }}
            />
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="msg-att__files">
          {files.map((a) => (
            <span key={a.id} className="msg-file" title={`${a.name} · ${formatBytes(a.size)}`}>
              <span className="msg-file__icon">
                <FileIcon name={a.name} size={14} />
              </span>
              <span className="msg-file__name">{a.name}</span>
              <span className="msg-file__size">{sizeLabel(a)}</span>
            </span>
          ))}
        </div>
      )}
      {createPortal(
        <AnimatePresence>
          {open !== null && <Lightbox key="lightbox" msgId={msgId} images={images} start={open} onClose={close} />}
        </AnimatePresence>,
        document.body,
      )}
    </div>
  )
}

function Thumb({ item, single, layoutId, more, onOpen }: { item: Attachment; single: boolean; layoutId: string; more: number; onOpen: (el: HTMLElement) => void }) {
  const { url, missing } = useAttachmentUrl(item.id)
  // A lone image keeps its own shape (within reason), so nothing jumps when it loads.
  const ratio = single && item.width && item.height ? Math.min(2.4, Math.max(0.6, item.width / item.height)) : undefined
  if (missing) {
    return (
      <span className="msg-thumb msg-thumb--missing" title={`${item.name} is no longer available`}>
        <ImageOff size={18} aria-hidden />
        <span>Not available</span>
      </span>
    )
  }
  return (
    <button
      type="button"
      className={`msg-thumb ${url ? '' : 'msg-thumb--loading'}`}
      style={ratio ? { aspectRatio: ratio } : undefined}
      onClick={(e) => url && onOpen(e.currentTarget)}
      aria-label={more ? `Open ${item.name} and ${more} more` : `Open ${item.name}`}
      title={item.name}
    >
      {url && (
        <motion.img
          layoutId={layoutId}
          src={url}
          alt={item.name}
          draggable={false}
          className="msg-thumb__img"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ layout: soft, opacity: { duration: 0.25 } }}
        />
      )}
      {more > 0 && <span className="msg-thumb__more">+{more}</span>}
    </button>
  )
}

/**
 * Springs open from the thumbnail (a shared layout animation), Esc or a click closes it,
 * arrows switch. After switching, images slide instead (only the opened one has a thumbnail
 * to fly back to).
 */
export function Lightbox({ msgId, images, start, onClose }: { msgId: string; images: Attachment[]; start: number; onClose: () => void }) {
  useCoverPreview(true, 280)
  const [index, setIndex] = useState(start)
  const [dir, setDir] = useState(0)
  /** Set as it closes, so the image knows to shrink away rather than slide. */
  const [closing, setClosing] = useState(false)
  const close = useCallback(() => {
    setClosing(true)
    onClose()
  }, [onClose])
  // Shared with the thumbnail while showing the image it opened from.
  const shared = index === start && dir === 0
  const item = images[index]
  const { url } = useAttachmentUrl(item?.id)
  const closeBtn = useRef<HTMLButtonElement>(null)
  const many = images.length > 1

  const go = useCallback(
    (step: number) => {
      if (!many) return
      setDir(step)
      setIndex((i) => (i + step + images.length) % images.length)
    },
    [many, images.length],
  )

  useEffect(() => {
    closeBtn.current?.focus({ preventScroll: true })
    // Capture phase, so the app's own Esc (stop the reply) doesn't also fire.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        close()
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault()
        e.stopPropagation()
        go(e.key === 'ArrowRight' ? 1 : -1)
      } else if (e.key === 'Tab') {
        // Keep focus inside: the only targets are the buttons here.
        const btns = [...document.querySelectorAll<HTMLElement>('.lightbox button')]
        if (!btns.length) return
        const at = btns.indexOf(document.activeElement as HTMLElement)
        e.preventDefault()
        btns[(at + (e.shiftKey ? -1 : 1) + btns.length) % btns.length]?.focus()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [go, close])

  if (!item) return null

  return (
    <motion.div className="lightbox" role="dialog" aria-modal="true" aria-label={item.name} onClick={close}>
      <motion.div
        className="lightbox__scrim"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.25 }}
      />
      <div className="lightbox__stage">
        <AnimatePresence initial={false} custom={closing ? CLOSE : dir} mode="popLayout">
          {url && (
            <motion.img
              key={item.id}
              src={url}
              alt={item.name}
              draggable={false}
              className="lightbox__img"
              layoutId={shared ? `att-${msgId}-${item.id}` : undefined}
              onClick={(e) => e.stopPropagation()}
              custom={closing ? CLOSE : dir}
              variants={{
                enter: (d: number) => (d ? { opacity: 0, x: d * 60, scale: 0.96 } : { opacity: 1 }),
                center: { opacity: 1, x: 0, scale: 1 },
                // Closing: the shared image flies back into its thumbnail (just fade this copy);
                // one reached with the arrows has no thumbnail to fly to, so it shrinks away.
                leave: (d: number) =>
                  d === CLOSE ? (shared ? { opacity: 0, transition: { duration: 0.2 } } : { opacity: 0, scale: 0.9 }) : { opacity: 0, x: d * -60, scale: 0.96 },
              }}
              initial="enter"
              animate="center"
              exit="leave"
              transition={{ ...soft, layout: { type: 'spring', stiffness: 340, damping: 32 } }}
            />
          )}
        </AnimatePresence>
      </div>

      <motion.div
        className="lightbox__bar"
        onClick={(e) => e.stopPropagation()}
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: 16 }}
        transition={{ ...soft, delay: 0.05 }}
      >
        <span className="lightbox__name">{item.name}</span>
        <span className="lightbox__meta">
          {[item.width && item.height ? `${item.width} × ${item.height}` : '', item.size ? formatBytes(item.size) : '', many ? `${index + 1} of ${images.length}` : '']
            .filter(Boolean)
            .join(' · ')}
        </span>
      </motion.div>

      <motion.button
        ref={closeBtn}
        type="button"
        className="lightbox__btn lightbox__close"
        onClick={close}
        aria-label="Close (Esc)"
        title="Close (Esc)"
        initial={{ opacity: 0, scale: 0.6 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.6 }}
        whileHover={{ rotate: 90 }}
        transition={pop}
      >
        <X size={18} />
      </motion.button>
      {many && (
        <>
          <motion.button
            type="button"
            className="lightbox__btn lightbox__nav lightbox__nav--prev"
            onClick={(e) => {
              e.stopPropagation()
              go(-1)
            }}
            aria-label="Previous image"
            initial={{ opacity: 0, x: -12 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -12 }}
            whileTap={{ scale: 0.88 }}
            transition={pop}
          >
            <ChevronLeft size={22} />
          </motion.button>
          <motion.button
            type="button"
            className="lightbox__btn lightbox__nav lightbox__nav--next"
            onClick={(e) => {
              e.stopPropagation()
              go(1)
            }}
            aria-label="Next image"
            initial={{ opacity: 0, x: 12 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 12 }}
            whileTap={{ scale: 0.88 }}
            transition={pop}
          >
            <ChevronRight size={22} />
          </motion.button>
        </>
      )}
    </motion.div>
  )
}
