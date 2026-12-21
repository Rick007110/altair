import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Check, Eye, Plus, Search, X } from 'lucide-react'
import type { Skill } from '../../lib/skills'
import { GALLERY, GALLERY_GROUPS, SKILL_ICONS, type GalleryGroup, type GallerySkill } from '../../lib/skillGallery'
import type { PreviewItem } from './PreviewSheet'
import { Burst, useBurst, SkillIcon } from './parts'
import './skillGallery.css'

interface Props {
  skills: Skill[]
  /** True when it was added (a name clash goes to My skills instead). */
  onAdd: (g: GallerySkill) => boolean
  onPreview: (p: PreviewItem) => void
  onShow: (galleryId: string) => void
}

/** Ready-made skills: a searchable grid of cards. */
export function SkillGallery({ skills, onAdd, onPreview, onShow }: Props) {
  const [query, setQuery] = useState('')
  const [group, setGroup] = useState<GalleryGroup | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const inGroup = group ? GALLERY.filter((g) => g.group === group) : GALLERY
  const shown = inGroup.filter((g) => words.every((w) => `${g.name} ${g.tagline} ${g.description}`.toLowerCase().includes(w)))
  const addedIds = new Set(skills.map((s) => s.galleryId).filter(Boolean))
  // Only the first render staggers; filtering just reflows.
  const first = useRef(true)
  useEffect(() => {
    first.current = false
  }, [])
  const stagger = first.current

  return (
    <div className="sk-gallery">
      <div className="sk-gallery__top">
        <div className="sk-search">
          <Search size={16} aria-hidden />
          <input
            ref={input}
            type="search"
            value={query}
            placeholder="Search skills…"
            aria-label="Search the gallery"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && query) {
                e.preventDefault()
                e.stopPropagation()
                setQuery('')
              }
            }}
          />
          <AnimatePresence>
            {query && (
              <motion.button
                type="button"
                className="sk-search__clear"
                aria-label="Clear search"
                onClick={() => {
                  setQuery('')
                  input.current?.focus()
                }}
                initial={{ scale: 0, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                exit={{ scale: 0, opacity: 0 }}
              >
                <X size={13} />
              </motion.button>
            )}
          </AnimatePresence>
        </div>
        <span className="sk-gallery__count">
          {words.length || group ? `${shown.length} of ${GALLERY.length}` : `${GALLERY.length} skills`} · {addedIds.size} added
        </span>
      </div>

      <div className="sk-groups" role="group" aria-label="Kind of skill">
        {[{ id: null, label: 'All' }, ...GALLERY_GROUPS].map((g) => (
          <button key={g.label} type="button" className={`sk-group ${group === g.id ? 'sk-group--on' : ''}`} aria-pressed={group === g.id} onClick={() => setGroup(g.id)}>
            {group === g.id && <motion.span className="sk-group__glow" layoutId="sk-group-glow" transition={{ type: 'spring', stiffness: 480, damping: 36 }} aria-hidden />}
            <span className="sk-group__label">{g.label}</span>
          </button>
        ))}
      </div>

      <motion.ul className="sk-grid" layout>
        <AnimatePresence mode="popLayout" initial={true}>
          {shown.map((g, i) => (
            <GalleryCard
              key={g.id}
              g={g}
              delay={stagger ? 0.04 + i * 0.04 : 0}
              added={addedIds.has(g.id)}
              onAdd={() => onAdd(g)}
              onPreview={() => onPreview({ kind: 'gallery', gallery: g })}
              onShow={() => onShow(g.id)}
            />
          ))}
        </AnimatePresence>
      </motion.ul>

      <AnimatePresence>
        {shown.length === 0 && (
          <motion.p
            className="sk-gallery__none"
            initial={{ opacity: 0, y: 8, filter: 'blur(6px)' }}
            animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
            exit={{ opacity: 0 }}
          >
            Nothing {group ? 'here ' : ''}matches “{query}”. Try another word{group ? ' or All' : ''}, or write your own skill in the Write tab.
          </motion.p>
        )}
      </AnimatePresence>
    </div>
  )
}

function GalleryCard({ g, delay, added, onAdd, onPreview, onShow }: { g: GallerySkill; delay: number; added: boolean; onAdd: () => boolean; onPreview: () => void; onShow: () => void }) {
  const [burst, fire] = useBurst()
  const Icon = SKILL_ICONS[g.icon]

  // The glow follows the pointer.
  const onPointerMove = (e: React.PointerEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    e.currentTarget.style.setProperty('--mx', `${e.clientX - r.left}px`)
    e.currentTarget.style.setProperty('--my', `${e.clientY - r.top}px`)
  }

  return (
    <motion.li
      layout
      className={`sk-gcard ${added ? 'sk-gcard--added' : ''}`}
      style={{ '--accent': g.accent } as React.CSSProperties}
      onPointerMove={onPointerMove}
      initial={{ opacity: 0, y: 18, scale: 0.96, filter: 'blur(8px)' }}
      animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
      exit={{ opacity: 0, scale: 0.92, filter: 'blur(6px)', transition: { duration: 0.15 } }}
      transition={{ type: 'spring', stiffness: 340, damping: 28, delay }}
      whileHover={{ y: -4 }}
    >
      <span className="sk-gcard__glow" aria-hidden />
      <div className="sk-gcard__top">
        <motion.span whileHover={{ rotate: -8, scale: 1.08 }} transition={{ type: 'spring', stiffness: 400, damping: 12 }}>
          <SkillIcon icon={Icon} accent={g.accent} size={42} />
        </motion.span>
        <AnimatePresence>
          {added && (
            <motion.span
              className="sk-gcard__tick"
              initial={{ scale: 0, rotate: -90 }}
              animate={{ scale: 1, rotate: 0 }}
              exit={{ scale: 0 }}
              transition={{ type: 'spring', stiffness: 600, damping: 16 }}
              title="In My skills"
            >
              <Check size={12} strokeWidth={3} />
            </motion.span>
          )}
        </AnimatePresence>
      </div>
      <h4 className="sk-gcard__name">{g.name}</h4>
      <p className="sk-gcard__tagline">{g.tagline}</p>
      <div className="sk-gcard__actions">
        <button type="button" className="sk-btn sk-btn--ghost sk-btn--sm" onClick={onPreview} aria-label={`Preview ${g.name}`}>
          <Eye size={14} /> Preview
        </button>
        <span className="sk-burst-anchor">
          <AnimatePresence>{burst !== null && <Burst key={burst} accent={g.accent} />}</AnimatePresence>
          <motion.button
            type="button"
            layout
            className={`sk-btn sk-btn--sm ${added ? 'sk-btn--added' : 'sk-btn--accent'}`}
            onClick={() => {
              if (added) return onShow()
              if (onAdd()) fire()
            }}
            aria-label={added ? `${g.name} is added. Show it in My skills` : `Add ${g.name}`}
            title={added ? 'Show it in My skills' : undefined}
            whileTap={{ scale: 0.92 }}
          >
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={added ? 'y' : 'n'}
                className="sk-btn__in"
                initial={{ opacity: 0, y: 10, filter: 'blur(4px)' }}
                animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                exit={{ opacity: 0, y: -10, filter: 'blur(4px)' }}
                transition={{ type: 'spring', stiffness: 500, damping: 30 }}
              >
                {added ? (
                  <>
                    Added <Check size={14} strokeWidth={2.8} />
                  </>
                ) : (
                  <>
                    <Plus size={14} strokeWidth={2.8} /> Add
                  </>
                )}
              </motion.span>
            </AnimatePresence>
          </motion.button>
        </span>
      </div>
    </motion.li>
  )
}
