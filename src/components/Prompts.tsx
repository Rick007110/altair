import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowLeft, Bookmark, BookmarkPlus, Check, Pencil, Plus, Trash2 } from 'lucide-react'
import { PROMPT_NAME_MAX, deletePrompt, savePrompt, suggestName, usePrompts, type SavedPrompt } from '../lib/prompts'
import './prompts.css'

const pop = { type: 'spring', stiffness: 420, damping: 32 } as const

interface Draft {
  id?: string
  name: string
  text: string
}

/** The bookmark button by Send: save the message as a prompt, or pick, edit and delete saved ones. */
export function PromptsButton({ text, onPick, disabled }: { text: string; onPick: (p: SavedPrompt) => void; disabled?: boolean }) {
  const prompts = usePrompts()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [problem, setProblem] = useState('')
  /** The prompt whose bin was pressed once; a second press deletes it. */
  const [sure, setSure] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const typed = text.trim()

  const close = (refocus = true) => {
    setOpen(false)
    setDraft(null)
    setProblem('')
    setSure('')
    if (refocus) button.current?.focus()
  }
  const edit = (d: Draft | null) => {
    setDraft(d)
    setProblem('')
    setSure('')
  }

  const editing = Boolean(draft)
  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      // A click elsewhere doesn't throw away a prompt that's being written.
      if (!editing && !root.current?.contains(e.target as Node)) close(false)
    }
    // Capture phase, so Esc closes this and doesn't also stop the reply.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      if (editing) edit(null)
      else close()
    }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open, editing])

  // The keyboard lands inside: on the first button, or on the name while writing.
  useEffect(() => {
    if (open) panel.current?.querySelector<HTMLElement>(editing ? 'input' : '[data-first]')?.focus()
  }, [open, editing])

  const save = () => {
    if (!draft) return
    const wrong = savePrompt(draft)
    if (wrong) setProblem(wrong)
    else edit(null)
  }

  return (
    <div className="prompts" ref={root}>
      <motion.button
        ref={button}
        type="button"
        className="clip"
        onClick={() => (open ? close() : setOpen(true))}
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="Saved prompts"
        title="Saved prompts"
        whileTap={{ scale: 0.88 }}
        transition={{ type: 'spring', stiffness: 500, damping: 18 }}
      >
        <Bookmark size={17} />
      </motion.button>
      <AnimatePresence>
        {open && (
          <motion.div
            ref={panel}
            className="prompts__pop"
            role="dialog"
            aria-label="Saved prompts"
            initial={{ opacity: 0, y: 10, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 6, scale: 0.98, transition: { duration: 0.14 } }}
            transition={pop}
            // Enter in the name field must not send the message.
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.target as HTMLElement).tagName === 'INPUT') {
                e.preventDefault()
                save()
              }
            }}
          >
            {draft ? (
              <div className="prompts__form">
                <div className="prompts__head">
                  <button type="button" className="icon-btn icon-btn--sm" onClick={() => edit(null)} aria-label="Back to the list" title="Back">
                    <ArrowLeft size={15} />
                  </button>
                  <strong>{draft.id ? 'Edit prompt' : 'New prompt'}</strong>
                </div>
                <label>
                  Name
                  <input className="field" value={draft.name} maxLength={PROMPT_NAME_MAX} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="e.g. Summarize a text" />
                </label>
                <label>
                  Text
                  <textarea className="field" rows={6} value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} placeholder="e.g. Summarize this for {who} in {number} sentences:" />
                </label>
                <p className="prompts__tip">Put a word in {'{braces}'} for something you want to fill in each time.</p>
                {problem && (
                  <p className="prompts__problem" role="alert">
                    {problem}
                  </p>
                )}
                <div className="prompts__buttons">
                  <button type="button" className="prompts__btn" onClick={() => edit(null)}>
                    Cancel
                  </button>
                  <button type="button" className="prompts__btn prompts__btn--main" onClick={save}>
                    <Check size={14} aria-hidden /> Save
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="prompts__head">
                  <strong>Saved prompts</strong>
                </div>
                <button type="button" data-first className="prompts__add" onClick={() => edit(typed ? { name: suggestName(typed), text: typed } : { name: '', text: '' })}>
                  {typed ? <BookmarkPlus size={15} aria-hidden /> : <Plus size={15} aria-hidden />}
                  {typed ? 'Save the text in the message box' : 'New prompt'}
                </button>
                {prompts.length ? (
                  <ul>
                    {prompts.map((p) => (
                      <li key={p.id}>
                        <button
                          type="button"
                          className="prompts__pick"
                          title={p.text.slice(0, 400)}
                          onClick={() => {
                            close(false)
                            onPick(p)
                          }}
                        >
                          <b>{p.name}</b>
                          <small>{p.text}</small>
                        </button>
                        <button type="button" className="icon-btn icon-btn--sm" onClick={() => edit({ id: p.id, name: p.name, text: p.text })} aria-label={`Edit ${p.name}`} title="Edit">
                          <Pencil size={14} />
                        </button>
                        <button
                          type="button"
                          className={`icon-btn icon-btn--sm ${sure === p.id ? 'prompts__sure' : ''}`}
                          onClick={() => {
                            if (sure !== p.id) return setSure(p.id)
                            deletePrompt(p.id)
                            setSure('')
                            panel.current?.querySelector<HTMLElement>('[data-first]')?.focus()
                          }}
                          onBlur={() => setSure((s) => (s === p.id ? '' : s))}
                          aria-label={sure === p.id ? `Press again to delete ${p.name}` : `Delete ${p.name}`}
                          title={sure === p.id ? 'Press again to delete' : 'Delete'}
                        >
                          {sure === p.id ? 'Sure?' : <Trash2 size={14} />}
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="prompts__tip">Nothing saved yet. Write a message you use often, then save it here. You can also reach saved prompts by typing / in the message box.</p>
                )}
              </>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
