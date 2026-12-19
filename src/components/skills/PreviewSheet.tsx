import { useEffect, useRef } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Check, Download, Pencil, Plus, X } from 'lucide-react'
import { Markdown } from '../Markdown'
import { toSkillMd, type Skill, type SkillFields } from '../../lib/skills'
import { SKILL_ICONS, skillLook, type GallerySkill } from '../../lib/skillGallery'
import { Burst, useBurst, downloadText, SkillIcon } from './parts'

export type PreviewItem = { kind: 'gallery'; gallery: GallerySkill } | { kind: 'skill'; skill: Skill } | { kind: 'file'; fields: SkillFields; file?: string }

interface Props {
  item: PreviewItem
  skills: Skill[]
  onClose: () => void
  onAdd: (g: GallerySkill) => boolean
  onShow: (galleryId: string) => void
  onEdit: (s: Skill) => void
}

/** The full text of a skill, sliding up inside the panel. */
export function PreviewSheet({ item, skills, onClose, onAdd, onShow, onEdit }: Props) {
  const fields: SkillFields = item.kind === 'gallery' ? item.gallery : item.kind === 'skill' ? item.skill : item.fields
  const look =
    item.kind === 'gallery'
      ? { icon: SKILL_ICONS[item.gallery.icon], accent: item.gallery.accent }
      : skillLook({ name: fields.name, galleryId: item.kind === 'skill' ? item.skill.galleryId : undefined, source: item.kind === 'skill' ? item.skill.source : 'upload' })
  const tagline = item.kind === 'gallery' ? item.gallery.tagline : item.kind === 'file' ? item.file : undefined
  const isAdded = item.kind === 'gallery' && skills.some((s) => s.galleryId === item.gallery.id)
  const [burst, fire] = useBurst()
  const closeBtn = useRef<HTMLButtonElement>(null)
  const words = fields.body.split(/\s+/).filter(Boolean).length

  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null
    closeBtn.current?.focus()
    return () => prev?.focus?.()
  }, [])

  return (
    <motion.div className="sk-preview" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: 0.18 } }}>
      <div className="sk-preview__scrim" onClick={onClose} />
      <motion.div
        className="sk-preview__card"
        role="dialog"
        aria-label={`${fields.name} preview`}
        style={{ '--accent': look.accent } as React.CSSProperties}
        initial={{ y: 40, opacity: 0, scale: 0.97, filter: 'blur(10px)' }}
        animate={{ y: 0, opacity: 1, scale: 1, filter: 'blur(0px)' }}
        exit={{ y: 30, opacity: 0, scale: 0.98, filter: 'blur(6px)', transition: { duration: 0.16 } }}
        transition={{ type: 'spring', stiffness: 340, damping: 30 }}
      >
        <header className="sk-preview__head">
          <SkillIcon icon={look.icon} accent={look.accent} size={46} />
          <div className="sk-preview__titles">
            <h3>{fields.name || 'Untitled skill'}</h3>
            {tagline && <p className="sk-preview__tagline">{tagline}</p>}
          </div>
          <button ref={closeBtn} className="icon-btn" onClick={onClose} aria-label="Close preview">
            <X size={18} />
          </button>
        </header>
        <p className="sk-preview__desc">
          <span className="sk-kicker">When it’s used</span>
          {fields.description}
        </p>
        <div className="sk-preview__body">
          <span className="sk-kicker">Instructions · {words} words</span>
          <Markdown text={fields.body} streaming={false} visuals={false} />
        </div>
        <footer className="sk-preview__foot">
          <button className="sk-btn sk-btn--ghost" onClick={() => downloadText(`${fields.name || 'skill'}-SKILL.md`, toSkillMd(fields))}>
            <Download size={15} /> Download
          </button>
          {item.kind === 'skill' && (
            <button className="sk-btn sk-btn--primary" onClick={() => onEdit(item.skill)}>
              <Pencil size={15} /> Edit
            </button>
          )}
          {item.kind === 'gallery' && (
            <span className="sk-burst-anchor">
              <AnimatePresence>{burst !== null && <Burst key={burst} accent={look.accent} />}</AnimatePresence>
              <motion.button
                layout
                className={`sk-btn ${isAdded ? 'sk-btn--added' : 'sk-btn--accent'}`}
                onClick={() => {
                  if (isAdded) return onShow(item.gallery.id)
                  if (onAdd(item.gallery)) fire()
                }}
                whileTap={{ scale: 0.94 }}
              >
                <AnimatePresence mode="popLayout" initial={false}>
                  <motion.span
                    key={isAdded ? 'y' : 'n'}
                    className="sk-btn__in"
                    initial={{ opacity: 0, y: 8, filter: 'blur(4px)' }}
                    animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                    exit={{ opacity: 0, y: -8, filter: 'blur(4px)' }}
                  >
                    {isAdded ? (
                      <>
                        <Check size={15} strokeWidth={2.6} /> Added
                      </>
                    ) : (
                      <>
                        <Plus size={15} strokeWidth={2.6} /> Add skill
                      </>
                    )}
                  </motion.span>
                </AnimatePresence>
              </motion.button>
            </span>
          )}
        </footer>
      </motion.div>
    </motion.div>
  )
}
