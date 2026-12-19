import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Check, Eye, FileText, Pencil, Save, X } from 'lucide-react'
import { Markdown } from '../Markdown'
import {
  BODY_MAX_BYTES,
  DESCRIPTION_MAX,
  addSkill,
  bodyProblem,
  byteSize,
  descriptionProblem,
  formatBytes,
  nameProblem,
  slugifyTyping,
  updateSkill,
  type Skill,
} from '../../lib/skills'
import { isDirty, TEMPLATES, type Draft } from './model'

interface Props {
  draft: Draft
  setDraft: (d: Draft | ((d: Draft) => Draft)) => void
  skills: Skill[]
  /** Saved (with the skill) or cancelled (without). */
  onDone: (skill: Skill | null, verb?: string) => void
  say: (text: string) => void
}

type Field = 'name' | 'description' | 'body'

/** Write or edit a skill: name, description and the instructions, with live checks and a preview. */
export function SkillEditor({ draft, setDraft, skills, onDone, say }: Props) {
  const [mode, setMode] = useState<'write' | 'preview'>('write')
  const [touched, setTouched] = useState<Record<Field, boolean>>({ name: !!draft.name, description: false, body: false })
  const [showAll, setShowAll] = useState(false)
  const [confirmCancel, setConfirmCancel] = useState(false)
  const [confirmTemplate, setConfirmTemplate] = useState<string | null>(null)
  const [formatted, setFormatted] = useState(false)
  const [shake, setShake] = useState<Record<Field, number>>({ name: 0, description: 0, body: 0 })
  const refs = { name: useRef<HTMLInputElement>(null), description: useRef<HTMLTextAreaElement>(null), body: useRef<HTMLTextAreaElement>(null) }

  const dirty = isDirty(draft)
  const problems: Record<Field, string | null> = {
    // A trailing hyphen is fine while typing; it's dropped on blur and on save.
    name: nameProblem(draft.name.replace(/-+$/, ''), skills, draft.id),
    description: descriptionProblem(draft.description),
    body: bodyProblem(draft.body),
  }
  const visible = (f: Field) => (showAll || touched[f]) && problems[f]
  const bytes = byteSize(draft.body)
  const descLen = draft.description.trim().length

  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }))

  useEffect(() => {
    if (!formatted) return
    const id = window.setTimeout(() => setFormatted(false), 2200)
    return () => window.clearTimeout(id)
  }, [formatted])

  useEffect(() => {
    if (!confirmCancel) return
    const id = window.setTimeout(() => setConfirmCancel(false), 3500)
    return () => window.clearTimeout(id)
  }, [confirmCancel])

  const onName = (raw: string) => {
    const slug = slugifyTyping(raw)
    if (slug !== raw) setFormatted(true)
    set({ name: slug })
  }

  const applyTemplate = (id: string) => {
    const t = TEMPLATES.find((x) => x.id === id)!
    if (draft.body.trim() && confirmTemplate !== id) {
      setConfirmTemplate(id)
      return
    }
    setConfirmTemplate(null)
    setDraft((d) => ({ ...d, body: t.body, description: d.description.trim() ? d.description : t.description }))
    setMode('write')
    window.setTimeout(() => refs.body.current?.focus(), 50)
  }

  const save = () => {
    const bad = (['name', 'description', 'body'] as Field[]).filter((f) => problems[f])
    if (bad.length) {
      setShowAll(true)
      setShake((s) => ({ ...s, ...Object.fromEntries(bad.map((f) => [f, s[f] + 1])) }))
      if (bad[0] === 'body') setMode('write')
      window.setTimeout(() => refs[bad[0]].current?.focus(), 30)
      return
    }
    const fields = { name: draft.name.replace(/-+$/, ''), description: draft.description, body: draft.body }
    const r = draft.id ? updateSkill(draft.id, fields) : addSkill({ ...fields, source: draft.source, galleryId: draft.galleryId }, 'ask')
    if (r.ok) onDone(r.skill, draft.id ? 'Saved' : 'Added')
    else say(r.error)
  }

  const cancel = () => {
    if (dirty && !confirmCancel) return setConfirmCancel(true)
    onDone(null)
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault()
      save()
    }
  }

  return (
    <div className="sk-editor" onKeyDown={onKeyDown}>
      <div className="sk-editor__head">
        <div>
          <span className="sk-kicker">{draft.id ? 'Editing' : draft.source === 'upload' ? 'Fixing an upload' : 'New skill'}</span>
          <h3>{draft.id ? draft.base.name : draft.name || 'Untitled skill'}</h3>
        </div>
        <AnimatePresence>
          {dirty && (
            <motion.span
              className="sk-editor__unsaved"
              initial={{ opacity: 0, scale: 0.8 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.8 }}
              transition={{ type: 'spring', stiffness: 500, damping: 26 }}
            >
              Unsaved
            </motion.span>
          )}
        </AnimatePresence>
      </div>

      {/* Name */}
      <Shakeable n={shake.name}>
        <label className="field-label" htmlFor="sk-name">
          Name
        </label>
        <p className="field-help">Lowercase letters, digits and hyphens. It’s what you type after “/”.</p>
        <div className={`sk-input ${visible('name') ? 'sk-input--bad' : ''} ${!problems.name ? 'sk-input--good' : ''}`}>
          <span className="sk-input__slash" aria-hidden>
            /
          </span>
          <input
            id="sk-name"
            ref={refs.name}
            value={draft.name}
            maxLength={80}
            placeholder="meeting-notes"
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => onName(e.target.value)}
            onBlur={() => {
              setTouched((t) => ({ ...t, name: true }))
              if (draft.name.endsWith('-')) set({ name: draft.name.replace(/-+$/, '') })
            }}
            aria-invalid={!!visible('name')}
            aria-describedby="sk-name-status"
          />
          <span className="sk-input__state" aria-hidden>
            <AnimatePresence mode="popLayout" initial={false}>
              {!problems.name ? (
                <motion.span key="ok" className="sk-state sk-state--ok" {...pop}>
                  <Check size={13} strokeWidth={3} />
                </motion.span>
              ) : visible('name') ? (
                <motion.span key="bad" className="sk-state sk-state--bad" {...pop}>
                  <X size={13} strokeWidth={3} />
                </motion.span>
              ) : null}
            </AnimatePresence>
          </span>
        </div>
        <Status id="sk-name-status" text={visible('name') ? problems.name : formatted ? 'Spaces became hyphens and capitals became lowercase.' : null} tone={visible('name') ? 'bad' : 'info'} />
      </Shakeable>

      {/* Description */}
      <Shakeable n={shake.description}>
        <div className="field-row">
          <label className="field-label" htmlFor="sk-desc">
            Description
          </label>
          <motion.span
            key={descLen > DESCRIPTION_MAX ? 'over' : descLen > DESCRIPTION_MAX * 0.9 ? 'near' : 'ok'}
            className={`sk-counter ${descLen > DESCRIPTION_MAX ? 'sk-counter--over' : descLen > DESCRIPTION_MAX * 0.9 ? 'sk-counter--near' : ''}`}
            initial={{ scale: 1.25 }}
            animate={{ scale: 1 }}
          >
            {descLen} / {DESCRIPTION_MAX}
          </motion.span>
        </div>
        <p className="field-help">What it does and when to use it. The AI reads this to decide when to load the skill.</p>
        <textarea
          id="sk-desc"
          ref={refs.description}
          className={`field sk-desc ${visible('description') ? 'sk-field--bad' : ''}`}
          rows={3}
          value={draft.description}
          placeholder="Turns rough meeting notes into a summary, decisions and action items. Use when the user pastes notes or a transcript."
          onChange={(e) => set({ description: e.target.value })}
          onBlur={() => setTouched((t) => ({ ...t, description: true }))}
          aria-invalid={!!visible('description')}
        />
        <div className="sk-meter" aria-hidden>
          <motion.i
            initial={false}
            animate={{ width: `${Math.min(100, (descLen / DESCRIPTION_MAX) * 100)}%` }}
            transition={{ type: 'spring', stiffness: 300, damping: 30 }}
            className={descLen > DESCRIPTION_MAX ? 'over' : ''}
          />
        </div>
        <Status text={visible('description') ? problems.description : null} tone="bad" />
      </Shakeable>

      {/* Body */}
      <Shakeable n={shake.body}>
        <div className="field-row sk-body-head">
          <label className="field-label" htmlFor="sk-bodytext">
            Instructions
          </label>
          <div className="sk-seg" role="tablist" aria-label="Write or preview">
            {(['write', 'preview'] as const).map((m) => (
              <button key={m} type="button" role="tab" aria-selected={mode === m} className={`sk-seg__opt ${mode === m ? 'sk-seg__opt--on' : ''}`} onClick={() => setMode(m)}>
                {mode === m && <motion.span layoutId="sk-seg-glow" className="sk-seg__glow" transition={{ type: 'spring', stiffness: 520, damping: 38 }} />}
                {m === 'write' ? <Pencil size={13} /> : <Eye size={13} />}
                <span>{m === 'write' ? 'Write' : 'Preview'}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="sk-templates">
          <span className="sk-templates__label">
            <FileText size={13} /> Start from
          </span>
          {TEMPLATES.map((t) => (
            <motion.button
              key={t.id}
              type="button"
              layout
              className={`sk-chip ${confirmTemplate === t.id ? 'sk-chip--confirm' : ''}`}
              onClick={() => applyTemplate(t.id)}
              onBlur={() => confirmTemplate === t.id && setConfirmTemplate(null)}
              whileTap={{ scale: 0.95 }}
            >
              {confirmTemplate === t.id ? 'Replace your text?' : t.label}
            </motion.button>
          ))}
        </div>

        <div className={`sk-bodybox ${visible('body') ? 'sk-field--bad' : ''}`}>
          <AnimatePresence mode="wait" initial={false}>
            {mode === 'write' ? (
              <motion.textarea
                key="write"
                id="sk-bodytext"
                ref={refs.body}
                className="sk-code"
                value={draft.body}
                spellCheck={false}
                placeholder={'# My skill\n\nWhat the AI should do, step by step.\n\n## Output format\n…'}
                onChange={(e) => set({ body: e.target.value })}
                onBlur={() => setTouched((t) => ({ ...t, body: true }))}
                aria-invalid={!!visible('body')}
                initial={{ opacity: 0, filter: 'blur(6px)' }}
                animate={{ opacity: 1, filter: 'blur(0px)' }}
                exit={{ opacity: 0, filter: 'blur(4px)', transition: { duration: 0.1 } }}
              />
            ) : (
              <motion.div
                key="preview"
                className="sk-mdpreview"
                initial={{ opacity: 0, filter: 'blur(6px)' }}
                animate={{ opacity: 1, filter: 'blur(0px)' }}
                exit={{ opacity: 0, filter: 'blur(4px)', transition: { duration: 0.1 } }}
              >
                {draft.body.trim() ? <Markdown text={draft.body} streaming={false} visuals={false} /> : <p className="sk-muted">Nothing to preview yet.</p>}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
        <div className="sk-bodymeta">
          <Status text={visible('body') ? problems.body : null} tone="bad" />
          <span className={`sk-bytes ${bytes > BODY_MAX_BYTES ? 'sk-bytes--over' : ''}`}>
            {formatBytes(bytes)} of {formatBytes(BODY_MAX_BYTES)}
          </span>
        </div>
      </Shakeable>

      <div className="sk-editor__foot">
        <span className="sk-editor__hint">
          <kbd>Ctrl</kbd> <kbd>Enter</kbd> saves
        </span>
        <motion.button layout type="button" className={`sk-btn ${confirmCancel ? 'sk-btn--danger' : 'sk-btn--quiet'}`} onClick={cancel}>
          {confirmCancel ? 'Discard changes?' : 'Cancel'}
        </motion.button>
        <motion.button layout type="button" className="sk-btn sk-btn--primary" onClick={save} whileTap={{ scale: 0.95 }}>
          <Save size={15} /> {draft.id ? 'Save changes' : 'Save skill'}
        </motion.button>
      </div>
    </div>
  )
}

const pop = {
  initial: { scale: 0, rotate: -60, opacity: 0 },
  animate: { scale: 1, rotate: 0, opacity: 1 },
  exit: { scale: 0, opacity: 0 },
  transition: { type: 'spring', stiffness: 600, damping: 18 },
} as const

/** A field group that shakes each time `n` goes up. */
function Shakeable({ n, children }: { n: number; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!n || !ref.current || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    ref.current.animate(
      [{ transform: 'translateX(0)' }, { transform: 'translateX(-8px)' }, { transform: 'translateX(7px)' }, { transform: 'translateX(-4px)' }, { transform: 'translateX(2px)' }, { transform: 'translateX(0)' }],
      { duration: 420, easing: 'ease-out' },
    )
  }, [n])
  return (
    <div className="sk-group" ref={ref}>
      {children}
    </div>
  )
}

/** A one-line message under a field that blurs in and out. */
function Status({ text, tone, id }: { text: string | null; tone: 'bad' | 'info'; id?: string }) {
  return (
    <div className="sk-status" id={id} aria-live="polite">
      <AnimatePresence mode="popLayout" initial={false}>
        {text && (
          <motion.p
            key={text}
            className={`sk-status__text sk-status__text--${tone}`}
            initial={{ opacity: 0, y: -4, filter: 'blur(4px)' }}
            animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: 4, filter: 'blur(4px)' }}
            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
          >
            {text}
          </motion.p>
        )}
      </AnimatePresence>
    </div>
  )
}
