import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowUp, Crosshair, Hourglass, Paperclip, Pause, Pencil, Sparkles, Trash, Video, type LucideIcon } from 'lucide-react'
import { extras } from '../lib/queue'
import type { Msg } from '../lib/types'
import './queue.css'

/**
 * - `next`: goes in at the next good moment of the reply in this chat;
 * - `elsewhere`: waits for a reply in another chat;
 * - `editing`: the first message is being edited, so everything waits;
 * - `held`: nothing goes in until the user says so.
 */
export type QueueState = 'next' | 'elsewhere' | 'editing' | 'held'

interface Props {
  items?: Msg[]
  state: QueueState
  /** The title of the chat whose reply is running, for `elsewhere`. */
  elsewhere?: string
  /** A reply is running (in any chat): "Send now" stops it. */
  replying: boolean
  /** The id of the message being edited. */
  editing: string | null
  onEditing: (id: string | null) => unknown
  onSave: (id: string, text: string) => void
  onRemove: (id: string) => void
  onSendNow: (id: string) => void
  /** Lets a held queue go on. */
  onResume: () => void
  /** The focused button went away: the message box takes the focus. */
  onLeave: () => void
}

const NONE: Msg[] = []
const spring = { type: 'spring', stiffness: 420, damping: 36 } as const
const ICONS: Record<ReturnType<typeof extras>[number]['kind'], LucideIcon> = { skill: Sparkles, file: Paperclip, pick: Crosshair, recording: Video }

const explain = (state: QueueState, elsewhere?: string) => {
  if (state === 'held') return 'Not sent until you say so'
  if (state === 'editing') return 'Waits until you’re done editing'
  if (state === 'elsewhere') return elsewhere ? `Waits for the reply in “${elsewhere}”` : 'Waits for the reply in another chat'
  return 'Sent at the next good moment'
}

/** The messages waiting to be sent in the open chat, just above the message box. */
export function MessageQueue({ items = NONE, state, elsewhere, replying, editing, onEditing, onSave, onRemove, onSendNow, onResume, onLeave }: Props) {
  const wrap = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const held = state === 'held'

  // The button that scrolls down floats above the message box: it moves up by this much.
  useLayoutEffect(() => {
    const el = wrap.current
    const main = el?.parentElement
    if (!el || !main) return
    const obs = new ResizeObserver(() => main.style.setProperty('--queue-h', `${el.offsetHeight}px`))
    obs.observe(el)
    return () => {
      obs.disconnect()
      main.style.removeProperty('--queue-h')
    }
  }, [])

  // A new message at the end comes into view.
  const count = useRef(items.length)
  useEffect(() => {
    if (items.length > count.current) list.current?.scrollTo({ top: list.current.scrollHeight, behavior: 'auto' })
    count.current = items.length
  }, [items.length])

  // Leaving the chat, or the message going away, ends the edit.
  const editingRef = useRef(editing)
  editingRef.current = editing
  useEffect(() => () => void (editingRef.current && onEditing(null)), []) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="queue-wrap" ref={wrap}>
      <AnimatePresence initial={false}>
        {items.length > 0 && (
          <motion.section
            key="queue"
            className={`queue ${held ? 'queue--held' : ''}`}
            aria-label="Queued messages"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={spring}
          >
            <div className="queue__card">
              <header className="queue__head">
                <span className="queue__icon" aria-hidden>
                  {held ? <Pause size={13} fill="currentColor" strokeWidth={0} /> : <Hourglass size={13} />}
                </span>
                <span className="queue__status" role="status">
                  <strong>
                    {items.length} {items.length === 1 ? 'message' : 'messages'} {held ? 'on hold' : 'queued'}
                  </strong>
                  <span className="queue__why">{explain(state, elsewhere)}</span>
                </span>
                {held && (
                  <button
                    type="button"
                    className="pill-btn queue__go"
                    onClick={() => {
                      onResume()
                      onLeave()
                    }}
                    title={items.length === 1 ? 'Send it' : 'Send them one after the other'}
                  >
                    <ArrowUp size={13} strokeWidth={2.5} aria-hidden /> {items.length === 1 ? 'Send' : 'Send all'}
                  </button>
                )}
              </header>
              <ul className="queue__list" ref={list}>
                <AnimatePresence initial={false}>
                  {items.map((m) => (
                    <motion.li
                      key={m.id}
                      layout="position"
                      className="queue__item"
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: 'auto' }}
                      exit={{ opacity: 0, height: 0 }}
                      transition={spring}
                    >
                      {editing === m.id ? (
                        <Editor msg={m} onCancel={() => onEditing(null)} onSave={(text) => (onSave(m.id, text), onEditing(null))} />
                      ) : (
                        <Row
                          msg={m}
                          replying={replying}
                          onEdit={() => onEditing(m.id)}
                          onSendNow={() => {
                            onSendNow(m.id)
                            onLeave()
                          }}
                          onRemove={() => {
                            onRemove(m.id)
                            onLeave()
                          }}
                        />
                      )}
                    </motion.li>
                  ))}
                </AnimatePresence>
              </ul>
            </div>
          </motion.section>
        )}
      </AnimatePresence>
    </div>
  )
}

function Extras({ msg }: { msg: Msg }) {
  const list = extras(msg)
  if (!list.length) return null
  return (
    <span className="queue__extras">
      {list.map((e) => {
        const Icon = ICONS[e.kind]
        return (
          <span key={e.kind} className="queue__extra" title={e.title}>
            <Icon size={11} aria-hidden />
            <span>{e.text}</span>
          </span>
        )
      })}
    </span>
  )
}

function Row({ msg, replying, onEdit, onSendNow, onRemove }: { msg: Msg; replying: boolean; onEdit: () => void; onSendNow: () => void; onRemove: () => void }) {
  // What the buttons are about, for a screen reader: several rows have the same ones.
  const about = msg.content.trim().slice(0, 60) || extras(msg)[0]?.text || 'message'
  return (
    <div className="queue__row">
      <div className="queue__text">
        {msg.content.trim() && (
          <p className="queue__words" title={msg.content}>
            {msg.content}
          </p>
        )}
        <Extras msg={msg} />
      </div>
      <div className="queue__actions">
        <button type="button" className="icon-btn icon-btn--sm" onClick={onEdit} aria-label={`Edit: ${about}`} title="Edit">
          <Pencil size={14} />
        </button>
        <button type="button" className="icon-btn icon-btn--sm queue__remove" onClick={onRemove} aria-label={`Remove from the queue: ${about}`} title="Remove from the queue">
          <Trash size={14} />
        </button>
        <button type="button" className="queue__now" onClick={onSendNow} aria-label={`Send now: ${about}`} title={replying ? 'Stop the running reply and send this now' : 'Send this one first'}>
          Send now
        </button>
      </div>
    </div>
  )
}

/** A queued message's text, being edited in place. Enter saves, Escape cancels. */
function Editor({ msg, onSave, onCancel }: { msg: Msg; onSave: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState(msg.content)
  const area = useRef<HTMLTextAreaElement>(null)
  const ready = text.trim().length > 0 || Boolean(msg.attachments?.length || msg.picks?.length || msg.recording)

  useEffect(() => {
    const el = area.current
    const from = el?.closest('.queue__item')
    el?.focus({ preventScroll: true })
    el?.setSelectionRange(el.value.length, el.value.length)
    from?.scrollIntoView({ block: 'nearest' })
    // Done: the focus goes back to the row's edit button, unless the user went somewhere else.
    return () => {
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) from?.querySelector<HTMLElement>('.queue__actions button')?.focus()
      })
    }
  }, [])
  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight + 2}px`
  }, [text])

  const save = () => ready && onSave(text.trim())

  return (
    <div
      className="queue__edit"
      onKeyDown={(e) => {
        // Escape belongs to the editor here (elsewhere it stops the reply).
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          onCancel()
        }
      }}
    >
      <textarea
        ref={area}
        rows={1}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
          e.preventDefault()
          save()
        }}
        aria-label="Edit the queued message"
      />
      <Extras msg={msg} />
      <div className="queue__edit-row">
        <button type="button" className="pill-btn" onClick={onCancel} title="Escape">
          Cancel
        </button>
        <button type="button" className="pill-btn queue__go" onClick={save} disabled={!ready} title="Enter">
          Save
        </button>
      </div>
    </div>
  )
}
