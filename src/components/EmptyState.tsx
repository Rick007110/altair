import { motion } from 'motion/react'
import { CodeXml, GraduationCap, Lightbulb, PenLine } from 'lucide-react'
import type { PointerEvent } from 'react'
import { Orb } from './Orb'

const SUGGESTIONS = [
  { icon: GraduationCap, title: 'Explain it', prompt: "Explain quantum computing like I'm 10 years old." },
  { icon: CodeXml, title: 'Write code', prompt: 'Write a Python script that sorts my Downloads folder by file type.' },
  { icon: Lightbulb, title: 'Brainstorm', prompt: 'Come up with 10 original names for a space-themed coffee bar.' },
  { icon: PenLine, title: 'Get creative', prompt: 'Write a short poem about a robot learning to dream.' },
]

function greeting() {
  const h = new Date().getHours()
  if (h < 6) return 'Still up?'
  if (h < 12) return 'Good morning.'
  if (h < 18) return 'Good afternoon.'
  return 'Good evening.'
}

const words = (s: string) => s.split(' ')

export function EmptyState({ onPick }: { onPick: (prompt: string) => void }) {
  const line = 'What shall we talk about?'

  const track = (e: PointerEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    e.currentTarget.style.setProperty('--cx', `${e.clientX - r.left}px`)
    e.currentTarget.style.setProperty('--cy', `${e.clientY - r.top}px`)
  }

  return (
    <div className="empty">
      <motion.div
        className="empty__orb"
        initial={{ scale: 0.3, opacity: 0, filter: 'blur(20px)' }}
        animate={{ scale: 1, opacity: 1, filter: 'blur(0px)' }}
        transition={{ type: 'spring', stiffness: 120, damping: 14 }}
      >
        <Orb size={104} />
      </motion.div>

      <motion.p className="empty__hello" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.2 }}>
        {greeting()}
      </motion.p>

      <h1 className="empty__title" aria-label={line}>
        {words(line).map((w, i) => (
          <motion.span
            key={i}
            className="empty__word"
            initial={{ opacity: 0, y: 24, filter: 'blur(10px)', rotateX: -60 }}
            animate={{ opacity: 1, y: 0, filter: 'blur(0px)', rotateX: 0 }}
            transition={{ delay: 0.3 + i * 0.08, type: 'spring', stiffness: 200, damping: 18 }}
            aria-hidden
          >
            {w}
          </motion.span>
        ))}
      </h1>

      <div className="suggestions">
        {SUGGESTIONS.map((s, i) => (
          <motion.button
            key={s.title}
            className="suggestion"
            onClick={() => onPick(s.prompt)}
            onPointerMove={track}
            initial={{ opacity: 0, y: 24, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ delay: 0.7 + i * 0.08, type: 'spring', stiffness: 260, damping: 22 }}
            whileHover={{ y: -4 }}
            whileTap={{ scale: 0.97 }}
          >
            <span className="suggestion__icon">
              <s.icon size={17} />
            </span>
            <span className="suggestion__title">{s.title}</span>
            <span className="suggestion__prompt">{s.prompt}</span>
          </motion.button>
        ))}
      </div>
    </div>
  )
}
