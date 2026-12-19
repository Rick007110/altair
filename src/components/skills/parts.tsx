import { useEffect, useState } from 'react'
import { motion } from 'motion/react'
import type { LucideIcon } from 'lucide-react'

/** On/off switch, the same look as in Settings. */
export function Switch({ on, label, onToggle, small }: { on: boolean; label: string; onToggle: () => void; small?: boolean }) {
  return (
    <button
      type="button"
      className={`switch ${on ? 'switch--on' : ''} ${small ? 'switch--sm' : ''}`}
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={onToggle}
    >
      <motion.span layout className="switch__knob" transition={{ type: 'spring', stiffness: 700, damping: 30 }} />
    </button>
  )
}

/** The rounded square with a skill's icon in its accent color. */
export function SkillIcon({ icon: Icon, accent, size = 40, dim }: { icon: LucideIcon; accent: string; size?: number; dim?: boolean }) {
  return (
    <span className={`sk-icon ${dim ? 'sk-icon--dim' : ''}`} style={{ '--accent': accent, width: size, height: size } as React.CSSProperties} aria-hidden>
      <Icon size={Math.round(size * 0.45)} strokeWidth={2.1} />
    </span>
  )
}

/** A ring of sparks in the accent color, for "Added". */
export function Burst({ accent }: { accent: string }) {
  const n = 14
  return (
    <motion.span
      className="sk-burst"
      style={{ '--accent': accent } as React.CSSProperties}
      aria-hidden
      initial={{ opacity: 1 }}
      animate={{ opacity: 0 }}
      transition={{ duration: 0.8, delay: 0.15 }}
    >
      {Array.from({ length: n }).map((_, i) => {
        const a = (i / n) * Math.PI * 2 + 0.2
        const r = i % 2 ? 30 : 44
        return (
          <motion.i
            key={i}
            initial={{ x: 0, y: 0, scale: 1.2 }}
            animate={{ x: Math.cos(a) * r, y: Math.sin(a) * r * 0.75, scale: 0 }}
            transition={{ duration: 0.65, ease: [0.2, 0.8, 0.2, 1] }}
          />
        )
      })}
    </motion.span>
  )
}

/** A burst id while one is playing, cleared afterwards so the sparks leave the DOM. */
export function useBurst() {
  const [burst, setBurst] = useState<number | null>(null)
  useEffect(() => {
    if (burst === null) return
    const id = window.setTimeout(() => setBurst(null), 1100)
    return () => window.clearTimeout(id)
  }, [burst])
  return [burst, () => setBurst(Date.now())] as const
}

export const spring = { type: 'spring', stiffness: 420, damping: 32 } as const

/** Blur-in used for most things entering the panel. */
export const blurIn = {
  initial: { opacity: 0, y: 10, filter: 'blur(8px)' },
  animate: { opacity: 1, y: 0, filter: 'blur(0px)' },
  exit: { opacity: 0, y: -6, filter: 'blur(6px)', transition: { duration: 0.14 } },
} as const

/** Saves text as a file. */
export function downloadText(filename: string, text: string, type = 'text/markdown') {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
