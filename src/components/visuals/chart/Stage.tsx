import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { AnimatePresence, motion, useSpring, type MotionValue } from 'motion/react'
import { clamp, type Active, type Tip } from './common'

interface Props {
  width: number
  height: number
  label: string
  /** Items the keyboard walks through, in order. */
  count: number
  /** Pointer position (stage px) → item, or null when nothing is near. */
  hit: (px: number, py: number) => number | null
  /** Where an item sits, for the keyboard and anchored tooltips. */
  anchor: (i: number) => { x: number; y: number }
  /**
   * Tooltip placement while the pointer drives: `pointer` follows it, `column` snaps x to the
   * item and follows the pointer's height, `anchor` sits on the item.
   */
  follow: 'pointer' | 'column' | 'anchor'
  /** Tooltip content for an item; null shows none (a donut says it in its center). */
  tip: (i: number) => Tip | null
  /** Horizontal distance between the anchor and the tooltip (bars: clear the whole band). */
  tipGap?: number
  active: Active | null
  setActive: (a: Active | null) => void
  reduce: boolean
  svgRef: React.RefObject<SVGSVGElement | null>
  children: ReactNode
}

/**
 * The focusable drawing area: an SVG, pointer and arrow-key handling, and a glassy tooltip
 * that glides after the pointer on a spring.
 */
export function Stage({ width, height, label, count, hit, anchor, follow, tip, tipGap = 16, active, setActive, reduce, svgRef, children }: Props) {
  const box = useRef<HTMLDivElement>(null)

  const local = (e: React.PointerEvent) => {
    const r = box.current!.getBoundingClientRect()
    return { px: e.clientX - r.left, py: e.clientY - r.top }
  }
  const onMove = (e: React.PointerEvent) => {
    const { px, py } = local(e)
    const i = hit(px, py)
    if (i === null) {
      if (active?.by === 'pointer') setActive(null)
      return
    }
    setActive({ i, px, py, by: 'pointer' })
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!count) return
    const cur = active?.i ?? -1
    let next: number | null
    switch (e.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        next = cur < 0 ? 0 : Math.min(count - 1, cur + 1)
        break
      case 'ArrowLeft':
      case 'ArrowUp':
        next = cur < 0 ? count - 1 : Math.max(0, cur - 1)
        break
      case 'Home':
        next = 0
        break
      case 'End':
        next = count - 1
        break
      case 'Escape':
        if (!active) return
        setActive(null)
        e.preventDefault()
        return
      default:
        return
    }
    e.preventDefault()
    const a = anchor(next)
    setActive({ i: next, px: a.x, py: a.y, by: 'key' })
  }

  const open = active !== null && active.i < count
  return (
    <div
      ref={box}
      className="chart__stage"
      style={{ height }}
      role="img"
      aria-label={label}
      tabIndex={0}
      onPointerMove={onMove}
      onPointerDown={onMove}
      onPointerLeave={(e) => e.pointerType === 'mouse' && active?.by === 'pointer' && setActive(null)}
      onKeyDown={onKeyDown}
      onBlur={() => active?.by === 'key' && setActive(null)}
    >
      <svg ref={svgRef} width={width} height={height} viewBox={`0 0 ${width} ${height}`} className="chart__svg" aria-hidden>
        {children}
      </svg>
      <Tooltip open={open} active={active} width={width} height={height} anchor={anchor} follow={follow} tip={open ? tip(active!.i) : null} gap={tipGap} reduce={reduce} />
    </div>
  )
}

interface TipProps {
  active: Active | null
  width: number
  height: number
  anchor: (i: number) => { x: number; y: number }
  follow: Props['follow']
  tip: Tip | null
  gap: number
  reduce: boolean
}

function Tooltip({ open, ...rest }: TipProps & { open: boolean }) {
  // The springs outlive each tooltip, so a reopened one can start where it should.
  const x = useSpring(0, { stiffness: 520, damping: 42, mass: 0.6 })
  const y = useSpring(0, { stiffness: 520, damping: 42, mass: 0.6 })
  return <AnimatePresence>{open && rest.tip && <TipBox key="tip" {...rest} x={x} y={y} />}</AnimatePresence>
}

/** The tooltip itself; it measures and places itself after every render. */
function TipBox({ active, width, height, anchor, follow, tip, gap, reduce, x, y }: TipProps & { x: MotionValue<number>; y: MotionValue<number> }) {
  const ref = useRef<HTMLDivElement>(null)
  const placed = useRef(false)
  const last = useRef(tip)
  if (tip) last.current = tip
  const shown = last.current!

  useLayoutEffect(() => {
    if (!active || !ref.current) return
    const w = ref.current.offsetWidth
    const h = ref.current.offsetHeight
    const a = anchor(active.i)
    const byKey = active.by === 'key'
    const ax = byKey || follow !== 'pointer' ? a.x : active.px
    const ay = byKey || follow === 'anchor' ? a.y : active.py
    let left = ax + gap
    if (left + w > width - 4) left = ax - gap - w
    left = clamp(left, 4, Math.max(4, width - w - 4))
    const top = clamp(follow === 'column' && !byKey ? ay - h / 2 : ay - h - 12, 4, Math.max(4, height - h - 4))
    if (!placed.current || reduce) {
      x.jump(left)
      y.jump(top)
    } else {
      x.set(left)
      y.set(top)
    }
    placed.current = true
  })

  return (
    <motion.div
      ref={ref}
      className="chart-tip"
      style={{ x, y }}
      initial={reduce ? false : { opacity: 0, scale: 0.94, filter: 'blur(4px)' }}
      animate={{ opacity: 1, scale: 1, filter: 'blur(0px)' }}
      exit={reduce ? { opacity: 0, transition: { duration: 0 } } : { opacity: 0, scale: 0.96, filter: 'blur(3px)', transition: { duration: 0.12 } }}
      transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
      aria-hidden
    >
      {shown.title !== undefined && <div className="chart-tip__title">{shown.title}</div>}
      {shown.rows.map((r, k) => (
        <div key={k} className={`chart-tip__row ${r.strong ? 'chart-tip__row--strong' : ''}`}>
          {r.color ? <i className="chart-tip__dot" style={{ background: r.color }} /> : <i className="chart-tip__dot chart-tip__dot--none" />}
          <span className="chart-tip__name">{r.name}</span>
          <span className="chart-tip__value">{r.value}</span>
        </div>
      ))}
    </motion.div>
  )
}
