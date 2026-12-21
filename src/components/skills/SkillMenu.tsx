import { AnimatePresence, motion } from 'motion/react'
import { Bookmark, Plus, X } from 'lucide-react'
import type { Skill } from '../../lib/skills'
import { skillLook } from '../../lib/skillGallery'
import type { SavedPrompt } from '../../lib/prompts'
import './skillMenu.css'
import '../prompts.css'

/** The skills that match what's typed after "/", best first. */
export function matchSkills(skills: Skill[], query: string): Skill[] {
  const q = query.toLowerCase().replace(/[\s_]+/g, '-')
  const scored = skills
    .map((s) => {
      const name = s.name.toLowerCase()
      const score = !q ? 1 : name.startsWith(q) ? 3 : name.includes(q) ? 2 : s.description.toLowerCase().includes(q.replace(/-/g, ' ')) ? 1 : 0
      return { s, score: score + (s.enabled ? 0.5 : 0) }
    })
    .filter((x) => x.score >= 1)
  return scored.sort((a, b) => b.score - a.score || a.s.name.localeCompare(b.s.name)).map((x) => x.s)
}

interface MenuProps {
  open: boolean
  items: Skill[]
  /** Saved prompts, listed under the skills; `active` counts on into them. */
  prompts: SavedPrompt[]
  onPickPrompt: (p: SavedPrompt) => void
  active: number
  hasSkills: boolean
  onPick: (s: Skill) => void
  onHover: (i: number) => void
  onOpenSkills: () => void
}

/** The menu that pops up above the composer while typing "/…". */
export function SkillMenu({ open, items, prompts, onPickPrompt, active, hasSkills, onPick, onHover, onOpenSkills }: MenuProps) {
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="skill-menu"
          role="listbox"
          aria-label="Skills and saved prompts"
          initial={{ opacity: 0, y: 10, scale: 0.97, filter: 'blur(6px)' }}
          animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
          exit={{ opacity: 0, y: 6, scale: 0.98, filter: 'blur(4px)' }}
          transition={{ type: 'spring', stiffness: 420, damping: 32 }}
          // Keep the textarea focused while clicking.
          onMouseDown={(e) => e.preventDefault()}
        >
          <div className="skill-menu__scroll">
          {(items.length > 0 || !prompts.length) && <div className="skill-menu__head">Use a skill for this message</div>}
          {items.length === 0 ? prompts.length > 0 ? null : (
            <button type="button" className="skill-menu__empty" onClick={onOpenSkills}>
              <Plus size={15} />
              {hasSkills ? 'No skill matches. Open Skills' : 'No skills yet. Add one from the gallery'}
            </button>
          ) : (
            <ul>
              {items.map((s, i) => {
                const look = skillLook(s)
                const Icon = look.icon
                return (
                  <motion.li
                    key={s.id}
                    role="option"
                    aria-selected={i === active}
                    className={`skill-menu__item ${i === active ? 'is-active' : ''} ${s.enabled ? '' : 'is-off'}`}
                    style={{ '--tone': look.accent } as React.CSSProperties}
                    initial={{ opacity: 0, x: -6 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={{ delay: Math.min(i, 8) * 0.025 }}
                    onMouseEnter={() => onHover(i)}
                    onClick={() => onPick(s)}
                  >
                    {i === active && <motion.span layoutId="skill-menu-hl" className="skill-menu__hl" transition={{ type: 'spring', stiffness: 500, damping: 36 }} />}
                    <span className="skill-menu__icon">
                      <Icon size={15} />
                    </span>
                    <span className="skill-menu__text">
                      <b>/{s.name}</b>
                      <small>{s.description}</small>
                    </span>
                  </motion.li>
                )
              })}
            </ul>
          )}
          {prompts.length > 0 && (
            <>
              <div className="skill-menu__head">Fill in a saved prompt</div>
              <ul>
                {prompts.map((p, k) => {
                  const i = items.length + k
                  return (
                    <li
                      key={p.id}
                      role="option"
                      aria-selected={i === active}
                      className={`skill-menu__item skill-menu__item--prompt ${i === active ? 'is-active' : ''}`}
                      ref={(el) => {
                        if (el && i === active) el.scrollIntoView({ block: 'nearest' })
                      }}
                      onMouseEnter={() => onHover(i)}
                      onClick={() => onPickPrompt(p)}
                    >
                      {i === active && <motion.span layoutId="skill-menu-hl" className="skill-menu__hl" transition={{ type: 'spring', stiffness: 500, damping: 36 }} />}
                      <span className="skill-menu__icon">
                        <Bookmark size={15} />
                      </span>
                      <span className="skill-menu__text">
                        <b>{p.name}</b>
                        <small>{p.text}</small>
                      </span>
                    </li>
                  )
                })}
              </ul>
            </>
          )}
          </div>
          <div className="skill-menu__foot">
            <kbd>↑</kbd>
            <kbd>↓</kbd> to choose · <kbd>Enter</kbd> to use · <kbd>Esc</kbd> to close
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/** The picked skill, shown above the text until the message is sent. */
export function SkillChip({ skill, onRemove }: { skill: Skill | null; onRemove: () => void }) {
  const look = skill ? skillLook(skill) : null
  const Icon = look?.icon
  return (
    <AnimatePresence>
      {skill && Icon && (
        <motion.div
          key={skill.id}
          className="skill-chip"
          style={{ '--tone': look.accent } as React.CSSProperties}
          initial={{ opacity: 0, scale: 0.6, y: 6, filter: 'blur(4px)' }}
          animate={{ opacity: 1, scale: 1, y: 0, filter: 'blur(0px)' }}
          exit={{ opacity: 0, scale: 0.7, filter: 'blur(4px)' }}
          transition={{ type: 'spring', stiffness: 520, damping: 26 }}
        >
          <Icon size={13} />
          <span>{skill.name}</span>
          <button type="button" onClick={onRemove} aria-label={`Don't use ${skill.name}`} title="Remove skill">
            <X size={12} />
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
