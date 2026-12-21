import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowUpRight, FileClock, GitBranch, Pencil, ScrollText, X } from 'lucide-react'
import type { BranchOrigin, Chat, ChatSummary, Msg } from '../lib/types'
import { prettyModel } from '../lib/storage'
import { useCoverPreview } from '../lib/previewCover'
import { Markdown } from './Markdown'
import './chats.css'

/** What a message can do to its chat. The same object for the app's whole life, so messages don't redraw. */
export interface MessageActions {
  /** What resending this message takes with it. */
  impact: (msgId: string) => { removed: number; files: number }
  edit: (msgId: string, text: string, inBranch: boolean) => void
  branch: (msgId: string) => void
  summary: () => ChatSummary | undefined
}

const spring = { type: 'spring', stiffness: 420, damping: 32 } as const

export function EditButton({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <button type="button" className="icon-btn" onClick={onClick} disabled={busy} aria-label="Edit message" title={busy ? 'Wait for the reply to finish' : 'Edit and resend'}>
      <Pencil size={15} />
    </button>
  )
}

export function BranchButton({ msgId, actions }: { msgId: string; actions: MessageActions }) {
  return (
    <button type="button" className="icon-btn" onClick={() => actions.branch(msgId)} aria-label="Branch from here" title="Branch: go on from here in a new chat">
      <GitBranch size={15} />
    </button>
  )
}

/** A sent message's text, being edited in place. Ctrl+Enter resends, Escape cancels. */
export function MessageEditor({ msg, busy, actions, onClose }: { msg: Msg; busy: boolean; actions: MessageActions; onClose: () => void }) {
  const [text, setText] = useState(msg.content)
  const area = useRef<HTMLTextAreaElement>(null)
  const { removed, files } = actions.impact(msg.id)
  const hasMore = Boolean(msg.attachments?.length || msg.picks?.length || msg.recording)
  const ready = !busy && (text.trim().length > 0 || hasMore)

  useEffect(() => {
    const el = area.current
    el?.focus({ preventScroll: true })
    el?.setSelectionRange(el.value.length, el.value.length)
    el?.closest('.msg-edit')?.scrollIntoView({ block: 'nearest' })
  }, [])
  // As tall as its text, up to a limit (the CSS max-height).
  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight + 2}px`
  }, [text])

  const resend = (inBranch: boolean) => {
    if (!ready) return
    actions.edit(msg.id, text.trim(), inBranch)
    onClose()
  }

  return (
    <motion.div
      className="msg-edit"
      initial={{ opacity: 0, scale: 0.97, y: 6 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      transition={spring}
      onKeyDown={(e) => {
        // Escape belongs to the editor here (elsewhere it stops the reply).
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          onClose()
        } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
          e.preventDefault()
          resend(false)
        }
      }}
    >
      <textarea ref={area} className="msg-edit__text" value={text} onChange={(e) => setText(e.target.value)} aria-label="Edit your message" rows={1} />
      {removed > 0 && (
        <p className="msg-edit__note">
          Resending removes {removed === 1 ? 'the reply below it' : `the ${removed} messages below it`}. A new branch keeps {removed === 1 ? 'it' : 'them'}.
        </p>
      )}
      {files > 0 && (
        <p className="msg-edit__note msg-edit__note--files">
          <FileClock size={14} aria-hidden />
          <span>
            {files === 1 ? 'A file' : `${files} files`} changed by {removed === 1 ? 'that reply' : 'those replies'} {files === 1 ? 'stays' : 'stay'} as {files === 1 ? 'it is' : 'they are'} now. To put{' '}
            {files === 1 ? 'it' : 'them'} back, use Undo first: it goes away with the {removed === 1 ? 'reply' : 'replies'}.
          </span>
        </p>
      )}
      <div className="msg-edit__row">
        <button type="button" className="pill-btn" onClick={onClose}>
          Cancel
        </button>
        {removed > 0 && (
          <button type="button" className="pill-btn" onClick={() => resend(true)} disabled={!ready}>
            <GitBranch size={13} aria-hidden /> Resend in a new branch
          </button>
        )}
        <button type="button" className="pill-btn msg-edit__go" onClick={() => resend(false)} disabled={!ready} title="Ctrl+Enter">
          Resend
        </button>
      </div>
    </motion.div>
  )
}

/** At the top of a branch: where it came from, with a way back. */
export function BranchBanner({ branch, original, onOpen }: { branch: BranchOrigin; original?: Chat; onOpen: () => void }) {
  const title = original?.title ?? branch.title
  return (
    <motion.div className="branch-banner" initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} transition={spring}>
      <GitBranch size={14} aria-hidden />
      {original ? (
        <button type="button" onClick={onOpen} title="Open the original chat">
          <span className="branch-banner__label">Branched from</span>
          <span className="branch-banner__title">{title}</span>
          <ArrowUpRight size={14} aria-hidden />
        </button>
      ) : (
        <span className="branch-banner__gone">
          <span className="branch-banner__label">Branched from</span>
          <span className="branch-banner__title">{title}</span>
          <span className="branch-banner__label">(deleted)</span>
        </span>
      )}
    </motion.div>
  )
}

/** Under a reply that got a summary instead of the oldest messages: opens it to read. */
export function SummaryNote({ count, actions }: { count: number; actions: MessageActions }) {
  const [open, setOpen] = useState(false)
  const button = useRef<HTMLButtonElement>(null)
  const close = () => {
    setOpen(false)
    button.current?.focus()
  }
  return (
    <>
      <button ref={button} type="button" className="stat summary-note" onClick={() => setOpen(true)} aria-haspopup="dialog" title="Read the summary the AI got instead">
        <ScrollText size={13} aria-hidden />
        {count} earlier {count === 1 ? 'message' : 'messages'} summarized
      </button>
      {createPortal(<AnimatePresence>{open && <SummaryDialog summary={actions.summary()} onClose={close} />}</AnimatePresence>, document.body)}
    </>
  )
}

function SummaryDialog({ summary, onClose }: { summary?: ChatSummary; onClose: () => void }) {
  useCoverPreview(true, 220)
  const box = useRef<HTMLDivElement>(null)
  const closing = useRef(onClose)
  closing.current = onClose
  useEffect(() => {
    // Before the app's own Escape (it stops the reply).
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        closing.current()
      } else if (e.key === 'Tab') {
        // The close button and the text are all there is to reach.
        const items = [...(box.current?.querySelectorAll<HTMLElement>('button, a[href], [tabindex="0"]') ?? [])]
        const i = items.indexOf(document.activeElement as HTMLElement)
        e.preventDefault()
        items[(i + (e.shiftKey ? -1 : 1) + items.length) % items.length]?.focus()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
  return (
    <motion.div className="summary-scrim" onClick={onClose} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }}>
      <motion.div
        ref={box}
        className="summary-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="summary-title"
        onClick={(e) => e.stopPropagation()}
        initial={{ scale: 0.95, y: 14 }}
        animate={{ scale: 1, y: 0 }}
        exit={{ scale: 0.97, y: 8 }}
        transition={{ type: 'spring', stiffness: 360, damping: 32 }}
      >
        <header>
          <div>
            <h3 id="summary-title">Summary of earlier messages</h3>
            <p>
              {summary
                ? `The oldest messages no longer fit the model, so it gets this instead. Written by ${prettyModel(summary.model)}.`
                : 'This summary is gone: a message it covered was changed.'}
            </p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close" autoFocus>
            <X size={17} />
          </button>
        </header>
        {summary && (
          <div className="summary-dialog__text" tabIndex={0}>
            <Markdown text={summary.text} streaming={false} visuals={false} />
          </div>
        )}
      </motion.div>
    </motion.div>
  )
}
