import { useCallback, useEffect, useRef, useState } from 'react'
import { AnimatePresence, MotionConfig, motion } from 'motion/react'
import { BookOpen, FileUp, LayoutGrid, PenLine, X } from 'lucide-react'
import { useSkills, type Skill } from '../../lib/skills'
import { draftFor, isDirty, newDraft, readSkillFile, stage, TABS, type Draft, type Pending, type Tab } from './model'
import { MySkills } from './MySkills'
import { SkillEditor } from './SkillEditor'
import { SkillGallery } from './SkillGallery'
import { PreviewSheet, type PreviewItem } from './PreviewSheet'
import './skills.css'

interface Props {
  open: boolean
  onClose: () => void
  /** Which tab to show when it opens (default: My skills, or Write if a draft is waiting). */
  initialTab?: Tab
}

/** An unsaved draft survives closing the panel. */
let keptDraft: Draft | null = null

const TAB_INFO: Record<Tab, { label: string; icon: typeof BookOpen }> = {
  mine: { label: 'My skills', icon: BookOpen },
  write: { label: 'Write', icon: PenLine },
  gallery: { label: 'Gallery', icon: LayoutGrid },
}

/** The Skills sheet: My skills, Write and Gallery. Mount it always; `open` animates it in and out. */
export function SkillsPanel({ open, onClose, initialTab }: Props) {
  return (
    <MotionConfig reducedMotion="user">
      <AnimatePresence>{open && <Sheet key="skills" onClose={onClose} initialTab={initialTab} />}</AnimatePresence>
    </MotionConfig>
  )
}

function Sheet({ onClose, initialTab }: { onClose: () => void; initialTab?: Tab }) {
  const store = useSkills()
  const { skills } = store
  const [tab, setTabState] = useState<Tab>(initialTab ?? (keptDraft ? 'write' : 'mine'))
  const [dir, setDir] = useState(1)
  const [draft, setDraft] = useState<Draft>(() => keptDraft ?? newDraft())
  const [pending, setPending] = useState<Pending | null>(null)
  const [preview, setPreview] = useState<PreviewItem | null>(null)
  const [flash, setFlash] = useState<string | null>(null)
  const [toast, setToast] = useState<{ text: string; n: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const depth = useRef(0)
  const panel = useRef<HTMLElement>(null)
  const fileInput = useRef<HTMLInputElement>(null)

  // Keep an unsaved draft for next time.
  const draftRef = useRef(draft)
  draftRef.current = draft
  useEffect(
    () => () => {
      keptDraft = isDirty(draftRef.current) ? draftRef.current : null
    },
    [],
  )

  const tabRef = useRef(tab)
  const setTab = useCallback((next: Tab) => {
    setDir(TABS.indexOf(next) >= TABS.indexOf(tabRef.current) ? 1 : -1)
    tabRef.current = next
    setTabState(next)
  }, [])

  const say = useCallback((text: string) => setToast((t) => ({ text, n: (t?.n ?? 0) + 1 })), [])
  useEffect(() => {
    if (!toast) return
    const id = window.setTimeout(() => setToast(null), 2400)
    return () => window.clearTimeout(id)
  }, [toast])

  useEffect(() => {
    if (!flash) return
    const id = window.setTimeout(() => setFlash(null), 1800)
    return () => window.clearTimeout(id)
  }, [flash])

  // Escape closes the innermost thing first. Children call preventDefault when they handle it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      if (preview) setPreview(null)
      else if (dragging) setDragging(false)
      else onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, preview, dragging])

  // A file dropped beside the panel would make the page navigate to it.
  useEffect(() => {
    const stop = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes('Files')) e.preventDefault()
    }
    window.addEventListener('dragover', stop)
    window.addEventListener('drop', stop)
    return () => {
      window.removeEventListener('dragover', stop)
      window.removeEventListener('drop', stop)
    }
  }, [])

  const trapFocus = (e: React.KeyboardEvent) => {
    if (e.key !== 'Tab' || !panel.current) return
    const root = panel.current.querySelector<HTMLElement>('.sk-preview') ?? panel.current
    const items = Array.from(
      root.querySelectorAll<HTMLElement>('button:not(:disabled), textarea, input:not(:disabled):not([type="file"]), a[href], [tabindex]:not([tabindex="-1"])'),
    ).filter((el) => el.offsetParent !== null)
    if (!items.length) return
    const first = items[0]
    const last = items[items.length - 1]
    if (e.shiftKey && (document.activeElement === first || !root.contains(document.activeElement))) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && (document.activeElement === last || !root.contains(document.activeElement))) {
      e.preventDefault()
      first.focus()
    }
  }

  /* ---------------------------- importing files --------------------------- */

  const takeFiles = async (files: FileList | File[] | null) => {
    const list = Array.from(files ?? [])
    if (!list.length) return
    const md = list.find((f) => /\.(md|markdown)$/i.test(f.name)) ?? list[0]
    setTab('mine')
    setPending(await readSkillFile(md))
    if (list.length > 1) say('One file at a time: showing the first Markdown file.')
  }

  const onDragEnter = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    depth.current++
    setDragging(true)
  }
  const onDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
  }
  const onDragLeave = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return
    depth.current = Math.max(0, depth.current - 1)
    if (!depth.current) setDragging(false)
  }
  const onDrop = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    depth.current = 0
    setDragging(false)
    void takeFiles(e.dataTransfer.files)
  }

  const upload = () => fileInput.current?.click()

  /* ------------------------------ actions -------------------------------- */

  const added = (skill: Skill, verb = 'Added') => {
    setPending(null)
    setFlash(skill.id)
    say(`${verb} ${skill.name}`)
  }

  const confirmPending = (mode: 'ask' | 'replace' | 'keep-both') => {
    if (!pending || pending.kind === 'error') return
    const r = store.add({ ...pending.fields, source: pending.source, galleryId: pending.galleryId }, mode)
    if (r.ok) added(r.skill, mode === 'replace' ? 'Replaced' : 'Added')
    else if ('conflict' in r) setPending(stage(pending.fields, pending.source, pending.file, pending.galleryId))
    else say(r.error)
  }

  const renamePending = (name: string) => {
    if (!pending || pending.kind !== 'error') return
    const p = pending.error.partial ?? {}
    setPending(stage({ name, description: p.description ?? '', body: p.body ?? '' }, 'upload', pending.file))
  }

  const fixInEditor = () => {
    if (!pending) return
    const fields = pending.kind === 'error' ? pending.error.partial ?? {} : pending.fields
    const source = pending.kind === 'error' ? 'upload' : pending.source
    setDraft(newDraft(fields, source, pending.kind === 'error' ? undefined : pending.galleryId))
    setPending(null)
    setTab('write')
  }

  const edit = (skill: Skill) => {
    setDraft(draftFor(skill))
    setTab('write')
  }

  const write = () => {
    if (draft.id && !isDirty(draft)) setDraft(newDraft())
    setTab('write')
  }

  const addFromGallery = (g: { id: string; name: string; description: string; body: string }) => {
    const r = store.add({ name: g.name, description: g.description, body: g.body, source: 'gallery', galleryId: g.id }, 'ask')
    if (r.ok) {
      say(`Added ${r.skill.name}. It’s on.`)
      return true
    }
    if ('conflict' in r) {
      setPreview(null)
      setPending(stage({ name: g.name, description: g.description, body: g.body }, 'gallery', undefined, g.id))
      setTab('mine')
    } else say(r.error)
    return false
  }

  const showInMine = (galleryId: string) => {
    const s = skills.find((x) => x.galleryId === galleryId)
    setPreview(null)
    setTab('mine')
    if (s) setFlash(s.id)
  }

  const enabled = skills.filter((s) => s.enabled).length

  return (
    <>
      <motion.div className="scrim sk-scrim" onClick={onClose} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} />
      <motion.aside
        className="sk-sheet"
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Skills"
        onKeyDown={trapFocus}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        initial={{ x: '105%', opacity: 0.6 }}
        animate={{ x: 0, opacity: 1 }}
        exit={{ x: '105%', opacity: 0.6 }}
        transition={{ type: 'spring', stiffness: 300, damping: 34 }}
      >
        <header className="sk-head">
          <div className="sk-head__title">
            <motion.span
              className="sk-head__mark"
              initial={{ scale: 0.4, rotate: -30, opacity: 0 }}
              animate={{ scale: 1, rotate: 0, opacity: 1 }}
              transition={{ type: 'spring', stiffness: 400, damping: 16, delay: 0.12 }}
              aria-hidden
            >
              <BookOpen size={18} strokeWidth={2.2} />
            </motion.span>
            <div>
              <h2>Skills</h2>
              <p>
                Instructions the AI loads when a task calls for them.
                {skills.length > 0 && (
                  <>
                    {' '}
                    <motion.span key={enabled} className="sk-head__count" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }}>
                      {enabled} of {skills.length} on.
                    </motion.span>
                  </>
                )}
              </p>
            </div>
          </div>
          <button className="icon-btn" onClick={onClose} aria-label="Close" autoFocus>
            <X size={18} />
          </button>
        </header>

        <Tabs tab={tab} setTab={setTab} count={skills.length} editing={!!draft.id} dirty={isDirty(draft)} />

        <div className="sk-body">
          <AnimatePresence mode="wait" initial={false} custom={dir}>
            <motion.div
              key={tab}
              className="sk-pane"
              custom={dir}
              variants={paneVariants}
              initial="enter"
              animate="center"
              exit="leave"
              role="tabpanel"
              id={`sk-pane-${tab}`}
              aria-labelledby={`sk-tab-${tab}`}
            >
              {tab === 'mine' && (
                <MySkills
                  skills={skills}
                  pending={pending}
                  flash={flash}
                  onUpload={upload}
                  onWrite={write}
                  onBrowse={() => setTab('gallery')}
                  onToggle={store.toggle}
                  onEdit={edit}
                  onRemove={(s) => {
                    store.remove(s.id)
                    say(`Deleted ${s.name}`)
                  }}
                  onConfirm={confirmPending}
                  onRename={renamePending}
                  onFix={fixInEditor}
                  onDismiss={() => setPending(null)}
                  onPreview={setPreview}
                  say={say}
                />
              )}
              {tab === 'write' && (
                <SkillEditor
                  draft={draft}
                  setDraft={setDraft}
                  skills={skills}
                  onDone={(skill, verb) => {
                    setDraft(newDraft())
                    keptDraft = null
                    setTab('mine')
                    if (skill) added(skill, verb)
                  }}
                  say={say}
                />
              )}
              {tab === 'gallery' && <SkillGallery skills={skills} onAdd={addFromGallery} onPreview={setPreview} onShow={showInMine} />}
            </motion.div>
          </AnimatePresence>
        </div>

        <input
          ref={fileInput}
          type="file"
          accept=".md,.markdown,text/markdown"
          hidden
          onChange={(e) => {
            void takeFiles(e.target.files)
            e.target.value = ''
          }}
        />

        <AnimatePresence>{dragging && <DropOverlay key="drop" />}</AnimatePresence>

        <AnimatePresence>
          {preview && (
            <PreviewSheet
              key="preview"
              item={preview}
              skills={skills}
              onClose={() => setPreview(null)}
              onAdd={addFromGallery}
              onShow={showInMine}
              onEdit={(s) => {
                setPreview(null)
                edit(s)
              }}
            />
          )}
        </AnimatePresence>

        <div className="sk-toasts" aria-live="polite">
          <AnimatePresence mode="popLayout">
            {toast && (
              <motion.div
                key={toast.n}
                className="sk-toast"
                initial={{ opacity: 0, y: 16, scale: 0.9, filter: 'blur(6px)' }}
                animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
                exit={{ opacity: 0, y: 8, scale: 0.95, filter: 'blur(4px)' }}
                transition={{ type: 'spring', stiffness: 500, damping: 32 }}
              >
                {toast.text}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </motion.aside>
    </>
  )
}

const paneVariants = {
  enter: (dir: number) => ({ opacity: 0, x: dir * 28, filter: 'blur(8px)' }),
  center: { opacity: 1, x: 0, filter: 'blur(0px)', transition: { type: 'spring', stiffness: 380, damping: 34 } },
  leave: (dir: number) => ({ opacity: 0, x: dir * -20, filter: 'blur(6px)', transition: { duration: 0.12 } }),
} as const

function Tabs({ tab, setTab, count, editing, dirty }: { tab: Tab; setTab: (t: Tab) => void; count: number; editing: boolean; dirty: boolean }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const onKeyDown = (e: React.KeyboardEvent) => {
    const i = TABS.indexOf(tab)
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
    if (!step) return
    e.preventDefault()
    const next = (i + step + TABS.length) % TABS.length
    setTab(TABS[next])
    refs.current[next]?.focus()
  }
  return (
    <div className="sk-tabs" role="tablist" aria-label="Skills sections" onKeyDown={onKeyDown}>
      {TABS.map((t, i) => {
        const on = t === tab
        const Icon = TAB_INFO[t].icon
        return (
          <button
            key={t}
            ref={(el) => {
              refs.current[i] = el
            }}
            id={`sk-tab-${t}`}
            role="tab"
            type="button"
            aria-selected={on}
            aria-controls={`sk-pane-${t}`}
            tabIndex={on ? 0 : -1}
            className={`sk-tab ${on ? 'sk-tab--on' : ''}`}
            onClick={() => setTab(t)}
          >
            {on && <motion.span layoutId="sk-tab-glow" className="sk-tab__glow" transition={{ type: 'spring', stiffness: 520, damping: 38 }} />}
            <Icon size={15} />
            <span>{t === 'write' && editing ? 'Edit' : TAB_INFO[t].label}</span>
            {t === 'mine' && count > 0 && (
              <motion.span key={count} className="sk-tab__badge" initial={{ scale: 1.6 }} animate={{ scale: 1 }} transition={{ type: 'spring', stiffness: 600, damping: 14 }}>
                {count}
              </motion.span>
            )}
            {t === 'write' && dirty && !on && <span className="sk-tab__dot" title="Unsaved changes" />}
          </button>
        )
      })}
    </div>
  )
}

function DropOverlay() {
  return (
    <motion.div
      className="sk-drop"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: { duration: 0.15 } }}
      aria-hidden
    >
      <motion.div
        className="sk-drop__inner"
        initial={{ scale: 0.94, filter: 'blur(6px)' }}
        animate={{ scale: 1, filter: 'blur(0px)' }}
        exit={{ scale: 0.97 }}
        transition={{ type: 'spring', stiffness: 380, damping: 26 }}
      >
        <motion.span className="sk-drop__icon" animate={{ y: [0, -8, 0] }} transition={{ duration: 1.3, repeat: Infinity, ease: 'easeInOut' }}>
          <FileUp size={34} strokeWidth={1.8} />
        </motion.span>
        <strong>Drop SKILL.md to add it</strong>
        <span>Any .md file with a name and description</span>
      </motion.div>
    </motion.div>
  )
}
