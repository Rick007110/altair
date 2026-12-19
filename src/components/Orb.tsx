import type { CSSProperties } from 'react'

export type OrbState = 'idle' | 'thinking' | 'streaming'

/** The brand mark: Altair as a star, which spins up and twinkles faster while the model works. */
export function Orb({ size = 28, state = 'idle' }: { size?: number; state?: OrbState }) {
  return (
    <span className={`orb orb--${state}`} style={{ '--s': `${size}px` } as CSSProperties} aria-hidden>
      <span className="orb__glow" />
      <span className="orb__plasma" />
      <span className="orb__shine" />
      <span className="orb__flare" />
      <span className="orb__ring" />
      <span className="orb__ring orb__ring--late" />
    </span>
  )
}
