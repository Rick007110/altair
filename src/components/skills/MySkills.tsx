import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { CopyPlus, Download, Ellipsis, Eye, FileExclamationPoint, FileText, LayoutGrid, Pencil, PenLine, Replace, Trash, Upload, Wand } from 'lucide-react'
import { byteSize, formatBytes, toSkillMd, uniqueName, type Skill } from '../../lib/skills'
import { skillLook } from '../../lib/skillGallery'
import type { Pending } from './model'
import type { PreviewItem } from './PreviewSheet'
import { blurIn, downloadText, SkillIcon, spring, Switch } from './parts'

interface Props {
  skills: Skill[]
  pending: Pending | null
  flash: string | null
  onUpload: () => void
  onWrite: () => void
  onBrowse: () => void
  onToggle: (id: string) => void
  onEdit: (s: Skill) => void
  onRemove: (s: Skill) => void
  onConfirm: (mode: 'ask' | 'replace' | 'keep-both') => void
  onRename: (name: string) => void
  onFix: () => void
  onDismiss: () => void
  onPreview: (p: PreviewItem) => void
  say: (text: string) => void
}

const SOURCE_LABEL: Record<Skill['source'], string> = { gallery: 'Gallery', upload: 'Uploaded', written: 'Yours' }

export function MySkills(props: Props) {
  const { skills, pending, flash, onUpload, onWrite, onBrowse } = props
  const [menu, setMenu] = useState<string | null>(null)
  // Stagger the cards only on the first render; later additions just pop in.
  const first = useRef(true)
  useEffect(() => {
    first.current = false
  }, [])

  return (
    <div className="sk-mine">
      <AnimatePresence mode="popLayout" initial={false}>
        {pending && <PendingCard key={pending.key} {...props} pending={pending} />}
      </AnimatePresence>

      {skills.length === 0 ? (
        !pending && <EmptyState onUpload={onUpload} onWrite={onWrite} onBrowse={onBrowse} />
      ) : (
        <>
          <motion.div layout="position" className="sk-toolbar" transition={spring}>
            <p className="sk-toolbar__hint">Drop a SKILL.md anywhere here, or</p>
            <button className="sk-btn sk-btn--ghost" onClick={onUpload}>
              <Upload size={15} /> Upload SKILL.md
            </button>
            <button className="sk-btn sk-btn--ghost" onClick={onWrite}>
              <PenLine size={15} /> Write one
            </button>
          </motion.div>
          <ul className="sk-list">
            <AnimatePresence initial={true} mode="popLayout">
              {skills.map((s, i) => (
                <SkillCard key={s.id} {...props} skill={s} delay={first.current ? i * 0.045 : 0} flash={flash === s.id} menuOpen={menu === s.id} setMenu={setMenu} />
              ))}
            </AnimatePresence>
          </ul>
        </>
      )}
    </div>
  )
}

/* -------------------------------------------------------------------------- */

function SkillCard({
  skill,
  delay,
  flash,
  menuOpen,
  setMenu,
  onToggle,
  onEdit,
  onRemove,
  onPreview,
  say,
}: Pick<Props, 'onToggle' | 'onEdit' | 'onRemove' | 'onPreview' | 'say'> & { skill: Skill; delay: number; flash: boolean; menuOpen: boolean; setMenu: (id: string | null) => void }) {
  const look = skillLook(skill)
  const ref = useRef<HTMLLIElement>(null)

  useEffect(() => {
    if (flash) ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [flash])

  return (
    <motion.li
      ref={ref}
      layout
      className={`sk-card ${skill.enabled ? '' : 'sk-card--off'} ${flash ? 'sk-card--flash' : ''} ${menuOpen ? 'sk-card--menu' : ''}`}
      style={{ '--accent': look.accent } as React.CSSProperties}
      initial={{ opacity: 0, y: 12, scale: 0.97, filter: 'blur(6px)' }}
      animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
      exit={{ opacity: 0, x: -40, scale: 0.94, filter: 'blur(6px)', transition: { duration: 0.22 } }}
      transition={{ ...spring, delay }}
    >
      <motion.span
        className="sk-card__icon"
        initial={false}
        animate={{ scale: skill.enabled ? 1 : 0.9, rotate: skill.enabled ? 0 : -10 }}
        transition={{ type: 'spring', stiffness: 500, damping: 18 }}
      >
        <SkillIcon icon={look.icon} accent={look.accent} dim={!skill.enabled} />
      </motion.span>
      <button type="button" className="sk-card__text" onClick={() => onPreview({ kind: 'skill', skill })} title="Show the full skill">
        <span className="sk-card__top">
          <span className="sk-card__name">{skill.name}</span>
          <span className={`sk-badge sk-badge--${skill.source}`}>{SOURCE_LABEL[skill.source]}</span>
        </span>
        <span className="sk-card__desc">{skill.description}</span>
      </button>
      <Switch on={skill.enabled} label={`${skill.enabled ? 'Turn off' : 'Turn on'} ${skill.name}`} onToggle={() => onToggle(skill.id)} />
      <CardMenu
        skill={skill}
        open={menuOpen}
        setOpen={(o) => setMenu(o ? skill.id : null)}
        onEdit={() => onEdit(skill)}
        onView={() => onPreview({ kind: 'skill', skill })}
        onDownload={() => {
          void downloadText(`${skill.name}-SKILL.md`, toSkillMd(skill)).then((path) => path && say(`Saved ${skill.name}-SKILL.md`))
        }}
        onDelete={() => onRemove(skill)}
      />
    </motion.li>
  )
}

function CardMenu({
  skill,
  open,
  setOpen,
  onEdit,
  onView,
  onDownload,
  onDelete,
}: {
  skill: Skill
  open: boolean
  setOpen: (o: boolean) => void
  onEdit: () => void
  onView: () => void
  onDownload: () => void
  onDelete: () => void
}) {
  const [confirm, setConfirm] = useState(false)
  const [up, setUp] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) setConfirm(false)
  }, [open])

  // Open upwards when there's no room below inside the scrolling list.
  useLayoutEffect(() => {
    if (!open || !button.current) return
    const scroller = button.current.closest('.sk-body')
    const b = button.current.getBoundingClientRect()
    const limit = scroller ? scroller.getBoundingClientRect().bottom : window.innerHeight
    setUp(limit - b.bottom < 190)
  }, [open])

  useEffect(() => {
    if (!open) return
    menu.current?.querySelector<HTMLElement>('button')?.focus()
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false)
    }
    window.addEventListener('pointerdown', onDown)
    return () => window.removeEventListener('pointerdown', onDown)
  }, [open, setOpen])

  useEffect(() => {
    if (confirm) menu.current?.querySelector<HTMLElement>('.sk-menu__confirm button')?.focus()
  }, [confirm])

  const close = (focus = true) => {
    setOpen(false)
    if (focus) button.current?.focus()
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      if (confirm) setConfirm(false)
      else close()
      return
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const items = Array.from(menu.current?.querySelectorAll<HTMLElement>('button') ?? [])
    const i = items.indexOf(document.activeElement as HTMLElement)
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
  }

  return (
    <div className="sk-menu-wrap" ref={wrap} onKeyDown={onKeyDown}>
      <button
        ref={button}
        type="button"
        className={`icon-btn ${open ? 'icon-btn--on' : ''}`}
        aria-label={`More for ${skill.name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Ellipsis size={18} />
      </button>
      <AnimatePresence>
        {open && (
          <motion.div
            ref={menu}
            className={`sk-menu ${up ? 'sk-menu--up' : ''}`}
            role="menu"
            initial={{ opacity: 0, scale: 0.9, y: up ? 6 : -6, filter: 'blur(6px)' }}
            animate={{ opacity: 1, scale: 1, y: 0, filter: 'blur(0px)' }}
            exit={{ opacity: 0, scale: 0.94, filter: 'blur(4px)', transition: { duration: 0.12 } }}
            transition={{ type: 'spring', stiffness: 600, damping: 34 }}
          >
            <AnimatePresence mode="popLayout" initial={false}>
              {!confirm ? (
                <motion.div key="items" className="sk-menu__items" {...menuSwap}>
                  <MenuItem icon={Eye} label="View" onClick={() => (close(false), onView())} />
                  <MenuItem icon={Pencil} label="Edit" onClick={() => (close(false), onEdit())} />
                  <MenuItem icon={Download} label="Download SKILL.md" onClick={() => (close(), onDownload())} />
                  <MenuItem icon={Trash} label="Delete…" danger onClick={() => setConfirm(true)} />
                </motion.div>
              ) : (
                <motion.div key="confirm" className="sk-menu__confirm" {...menuSwap}>
                  <p>
                    Delete <strong>{skill.name}</strong>? This can’t be undone.
                  </p>
                  <div>
                    <button type="button" className="sk-btn sk-btn--ghost sk-btn--sm" onClick={() => setConfirm(false)}>
                      Keep
                    </button>
                    <button
                      type="button"
                      className="sk-btn sk-btn--danger sk-btn--sm"
                      onClick={() => {
                        setOpen(false)
                        onDelete()
                      }}
                    >
                      <Trash size={14} /> Delete
                    </button>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

const menuSwap = {
  initial: { opacity: 0, x: 14, filter: 'blur(4px)' },
  animate: { opacity: 1, x: 0, filter: 'blur(0px)' },
  exit: { opacity: 0, x: -14, filter: 'blur(4px)' },
  transition: { type: 'spring', stiffness: 520, damping: 36 },
} as const

function MenuItem({ icon: Icon, label, onClick, danger }: { icon: typeof Eye; label: string; onClick: () => void; danger?: boolean }) {
  return (
    <button type="button" role="menuitem" className={`sk-menu__item ${danger ? 'sk-menu__item--danger' : ''}`} onClick={onClick}>
      <Icon size={15} /> {label}
    </button>
  )
}

/* -------------------------------------------------------------------------- */

/** A dropped or uploaded file: confirm it, resolve a name clash, or fix an error. */
function PendingCard({ pending, skills, onConfirm, onRename, onFix, onDismiss, onPreview }: Props & { pending: Pending }) {
  const err = pending.kind === 'error'
  const fields = pending.kind === 'error' ? pending.error.partial : pending.fields
  const look = skillLook({ name: fields?.name || pending.file || 'x', galleryId: pending.kind === 'error' ? undefined : pending.galleryId, source: 'upload' })
  const head = useRef<HTMLDivElement>(null)

  // Shake once when the file has a problem.
  useEffect(() => {
    if (!err || !head.current || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    head.current.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-7px)' }, { transform: 'translateX(6px)' }, { transform: 'translateX(-3px)' }, { transform: 'translateX(0)' }], {
      duration: 420,
      delay: 180,
      easing: 'ease-out',
    })
  }, [err, pending.key])

  const primary = useRef<HTMLButtonElement>(null)
  useEffect(() => primary.current?.focus({ preventScroll: true }), [pending.key])

  return (
    <motion.section
      layout
      className={`sk-pending sk-pending--${pending.kind}`}
      style={{ '--accent': err ? '255, 84, 112' : look.accent } as React.CSSProperties}
      initial={{ opacity: 0, y: -18, scale: 0.95, filter: 'blur(10px)' }}
      animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
      exit={{ opacity: 0, y: -10, scale: 0.96, filter: 'blur(8px)', transition: { duration: 0.18 } }}
      transition={{ type: 'spring', stiffness: 360, damping: 28 }}
      aria-live="polite"
    >
      <div className="sk-pending__head" ref={head}>
        {err ? (
          <span className="sk-icon sk-icon--error" aria-hidden>
            <FileExclamationPoint size={19} />
          </span>
        ) : (
          <SkillIcon icon={look.icon} accent={look.accent} />
        )}
        <div className="sk-pending__titles">
          <span className="sk-kicker">
            {err ? 'This file needs a fix' : pending.kind === 'conflict' ? 'Name already taken' : pending.source === 'gallery' ? 'From the gallery' : 'Ready to add'}
            {pending.file && (
              <span className="sk-pending__file">
                <FileText size={12} /> {pending.file}
              </span>
            )}
          </span>
          <strong>{fields?.name || 'Untitled skill'}</strong>
        </div>
      </div>

      {err ? (
        <motion.p className="sk-pending__error" {...blurIn}>
          {withCode(pending.error.error)}
        </motion.p>
      ) : (
        <>
          <p className="sk-pending__desc">{pending.fields.description}</p>
          <button type="button" className="sk-pending__peek" onClick={() => onPreview({ kind: 'file', fields: pending.fields, file: pending.file })}>
            <Eye size={13} /> Read the instructions · {formatBytes(byteSize(pending.fields.body))}
          </button>
        </>
      )}

      {pending.kind === 'conflict' && (
        <motion.p className="sk-pending__note" {...blurIn}>
          You already have a skill called <strong>{pending.existing.name}</strong>. Replace it, or keep both and save this one as{' '}
          <strong>{uniqueName(pending.fields.name, skills)}</strong>?
        </motion.p>
      )}

      <div className="sk-pending__actions">
        {pending.kind === 'ready' && (
          <>
            <button ref={primary} type="button" className="sk-btn sk-btn--accent" onClick={() => onConfirm('ask')}>
              <Wand size={15} /> Add skill
            </button>
            <button type="button" className="sk-btn sk-btn--ghost" onClick={onFix}>
              <Pencil size={15} /> Edit first
            </button>
          </>
        )}
        {pending.kind === 'conflict' && (
          <>
            <button ref={primary} type="button" className="sk-btn sk-btn--accent" onClick={() => onConfirm('replace')}>
              <Replace size={15} /> Replace
            </button>
            <button type="button" className="sk-btn sk-btn--ghost" onClick={() => onConfirm('keep-both')}>
              <CopyPlus size={15} /> Keep both
            </button>
          </>
        )}
        {err && (
          <>
            {pending.error.suggestedName && (
              <button ref={primary} type="button" className="sk-btn sk-btn--accent" onClick={() => onRename(pending.error.suggestedName!)}>
                <Wand size={15} /> Use “{pending.error.suggestedName}”
              </button>
            )}
            {(pending.error.partial?.body || pending.error.partial?.description) && (
              <button ref={pending.error.suggestedName ? undefined : primary} type="button" className="sk-btn sk-btn--ghost" onClick={onFix}>
                <Pencil size={15} /> Fix in the editor
              </button>
            )}
          </>
        )}
        <button ref={err && !pending.error.partial?.body && !pending.error.suggestedName ? primary : undefined} type="button" className="sk-btn sk-btn--quiet" onClick={onDismiss}>
          {err ? 'Dismiss' : 'Cancel'}
        </button>
      </div>
    </motion.section>
  )
}

/** Shows "---" as code so the font doesn't merge it into a dash. */
const withCode = (text: string) => text.split(/(---)/).map((part, i) => (part === '---' ? <code key={i}>---</code> : part))

/* -------------------------------------------------------------------------- */

function EmptyState({ onUpload, onWrite, onBrowse }: { onUpload: () => void; onWrite: () => void; onBrowse: () => void }) {
  const actions = [
    { icon: Upload, label: 'Upload SKILL.md', hint: 'or drop it here', onClick: onUpload },
    { icon: PenLine, label: 'Write one', hint: 'start from a template', onClick: onWrite },
    { icon: LayoutGrid, label: 'Browse the gallery', hint: '12 ready-made skills', onClick: onBrowse },
  ]
  return (
    <motion.div className="sk-empty" initial="hidden" animate="show" variants={{ show: { transition: { staggerChildren: 0.08 } } }}>
      <motion.div variants={rise}>
        <Illustration />
      </motion.div>
      <motion.h3 variants={rise}>No skills yet</motion.h3>
      <motion.p variants={rise}>
        A skill is a recipe card for the AI: instructions for one kind of task. When a request matches, the AI pulls out the card and follows it. You can also pick one yourself by typing <kbd>/</kbd> in the message box.
      </motion.p>
      <motion.div className="sk-empty__actions" variants={rise}>
        {actions.map((a) => (
          <motion.button key={a.label} type="button" className="sk-empty__action" onClick={a.onClick} whileHover={{ y: -3 }} whileTap={{ scale: 0.97 }}>
            <span className="sk-empty__action-icon">
              <a.icon size={18} />
            </span>
            <span className="sk-empty__action-label">{a.label}</span>
            <span className="sk-empty__action-hint">{a.hint}</span>
          </motion.button>
        ))}
      </motion.div>
    </motion.div>
  )
}

const rise = {
  hidden: { opacity: 0, y: 14, filter: 'blur(8px)' },
  show: { opacity: 1, y: 0, filter: 'blur(0px)', transition: { type: 'spring', stiffness: 300, damping: 26 } },
} as const

/** Three skill cards fanned out, with a spark. */
function Illustration() {
  const cards = [
    { r: -14, x: -46, y: 10, c: 'var(--a3)', d: 0.15 },
    { r: 12, x: 46, y: 10, c: 'var(--a4)', d: 0.25 },
    { r: 0, x: 0, y: 0, c: 'var(--a1)', d: 0.05 },
  ]
  return (
    <div className="sk-illo" aria-hidden>
      <div className="sk-illo__glow" />
      {cards.map((c, i) => (
        <motion.div
          key={i}
          className="sk-illo__card"
          style={{ '--c': c.c } as React.CSSProperties}
          initial={{ opacity: 0, y: 30, rotate: 0, x: 0 }}
          animate={{ opacity: 1, y: [c.y, c.y - 6, c.y], rotate: c.r, x: c.x }}
          transition={{
            opacity: { delay: c.d, duration: 0.3 },
            rotate: { type: 'spring', stiffness: 200, damping: 14, delay: c.d },
            x: { type: 'spring', stiffness: 200, damping: 16, delay: c.d },
            y: { duration: 3.2 + i * 0.4, repeat: Infinity, ease: 'easeInOut', delay: c.d },
          }}
        >
          <i />
          <b />
          <b />
          <b className="short" />
        </motion.div>
      ))}
      <motion.span
        className="sk-illo__spark"
        initial={{ scale: 0, rotate: -90 }}
        animate={{ scale: [0, 1.15, 1], rotate: 0 }}
        transition={{ delay: 0.45, duration: 0.6, ease: [0.34, 1.56, 0.64, 1] }}
      >
        <svg viewBox="0 0 24 24" width="26" height="26">
          <path d="M12 1.5c.5 4.8 2.7 7 9 10.5-6.3 3.5-8.5 5.7-9 10.5-.5-4.8-2.7-7-9-10.5 6.3-3.5 8.5-5.7 9-10.5Z" fill="url(#skg)" />
          <defs>
            <linearGradient id="skg" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" style={{ stopColor: 'var(--a1)' }} />
              <stop offset=".5" style={{ stopColor: 'var(--a2)' }} />
              <stop offset="1" style={{ stopColor: 'var(--a3)' }} />
            </linearGradient>
          </defs>
        </svg>
      </motion.span>
    </div>
  )
}
