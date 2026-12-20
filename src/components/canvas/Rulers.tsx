import { memo, type PointerEvent as ReactPointerEvent } from 'react'
import { RULER, type PageLayout } from './DeviceFrame'

/*
 * Rulers along the top and left edge of the stage, in page pixels: they start at the page's
 * corner and follow its scale. Ticks every 10, longer every 50, numbered every 100 (fewer
 * when the page is scaled down a lot).
 */

/** The smallest step whose ticks are at least `min` screen pixels apart. */
const pick = (steps: number[], scale: number, min: number) => steps.find((s) => s * scale >= min) ?? steps[steps.length - 1]

function ticks(length: number, scale: number) {
  const minor = pick([10, 50, 100, 500], scale, 5)
  const mid = minor * 5
  const label = pick([100, 200, 500, 1000, 2000], scale, 44)
  const out: { at: number; size: 'minor' | 'mid' | 'label' }[] = []
  for (let u = 0; u <= length; u += minor) out.push({ at: u, size: u % label === 0 ? 'label' : u % mid === 0 ? 'mid' : 'minor' })
  return out
}

const LEN = { minor: 4, mid: 7, label: 11 }

interface Props {
  stageW: number
  stageH: number
  page: PageLayout
  /** Pressing on a ruler starts a new guide: from the top one a horizontal guide, from the left one a vertical guide. */
  onRulerDown: (axis: 'x' | 'y', e: ReactPointerEvent<HTMLDivElement>) => void
}

export const Rulers = memo(function Rulers({ stageW, stageH, page, onRulerDown }: Props) {
  const { scale } = page
  const top = ticks(page.viewportW, scale)
  const left = ticks(page.viewportH, scale)
  // Screen position of page coordinate u, inside each ruler's own box.
  const tx = (u: number) => page.x - RULER + u * scale
  const ty = (u: number) => page.y - RULER + u * scale

  const topPath = top.map((t) => `M${tx(t.at) + 0.5} ${RULER}v-${LEN[t.size]}`).join('')
  const leftPath = left.map((t) => `M${RULER} ${ty(t.at) + 0.5}h-${LEN[t.size]}`).join('')

  return (
    <>
      <div className="pv-ruler-corner" aria-hidden>
        px
      </div>
      <div
        className="pv-ruler pv-ruler--top"
        style={{ width: Math.max(0, stageW - RULER) }}
        onPointerDown={(e) => onRulerDown('y', e)}
        title="Drag down to add a guide"
        aria-hidden
      >
        <svg width="100%" height={RULER}>
          {/* The page's own width, a little brighter. */}
          <rect className="pv-ruler__span" x={tx(0)} y={0} width={page.viewportW * scale} height={RULER} />
          <path className="pv-ruler__ticks" d={topPath} />
          {top
            .filter((t) => t.size === 'label')
            .map((t) => (
              <text key={t.at} className="pv-ruler__num" x={tx(t.at) + 3} y={9}>
                {t.at}
              </text>
            ))}
        </svg>
      </div>
      <div
        className="pv-ruler pv-ruler--left"
        style={{ height: Math.max(0, stageH - RULER) }}
        onPointerDown={(e) => onRulerDown('x', e)}
        title="Drag right to add a guide"
        aria-hidden
      >
        <svg width={RULER} height="100%">
          <rect className="pv-ruler__span" x={0} y={ty(0)} width={RULER} height={page.viewportH * scale} />
          <path className="pv-ruler__ticks" d={leftPath} />
          {left
            .filter((t) => t.size === 'label')
            .map((t) => (
              <text key={t.at} className="pv-ruler__num" x={9} y={ty(t.at) + 3} transform={`rotate(-90 9 ${ty(t.at) + 3})`} textAnchor="end">
                {t.at}
              </text>
            ))}
        </svg>
      </div>
    </>
  )
})
