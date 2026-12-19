import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, animate, motion } from 'motion/react'
import { BG, FONT_BODY, FONT_DISPLAY, INK, NONE, colorAt, fit, type PlotProps, type Tip } from './common'
import { arcPath, formatValue } from './scale'
import { Stage } from './Stage'

/** Eases an array of numbers toward its target; used for the sweep and slice sizes together. */
function useTween(target: number[], instant: boolean, from: number[] | undefined, duration: number, delay = 0) {
  const [cur, setCur] = useState(from ?? target)
  const curRef = useRef(cur)
  curRef.current = cur
  const key = target.join(',')
  useEffect(() => {
    if (instant) {
      setCur(target)
      return
    }
    const start = curRef.current
    const ctrl = animate(0, 1, {
      duration,
      delay,
      ease: [0.22, 1, 0.36, 1],
      onUpdate: (t) => setCur(target.map((v, i) => (start[i] ?? 0) + (v - (start[i] ?? 0)) * t)),
    })
    return () => ctrl.stop()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, instant])
  return cur
}

const TAU = Math.PI * 2

/** Pie and donut: slices sweep in, hidden slices shrink away, the hovered one lifts out. */
export function PiePlot(p: PlotProps) {
  const { spec, width: W, height: H, hidden, focus, active, entrance, intro, instant } = p
  const donut = spec.type === 'donut'
  const labels = spec.labels
  const values = spec.series[0].data.map((v) => v ?? 0)
  const unit = spec.y.unit
  const shown = values.map((v, i) => (hidden.has(i) ? 0 : v))
  const target = [1, ...shown]
  const cur = useTween(target, instant, entrance ? [0, ...shown] : undefined, entrance && intro ? 1.0 : 0.6, entrance && intro ? 0.08 : 0)
  const sweep = cur[0]
  const vals = cur.slice(1)
  const total = vals.reduce((a, v) => a + v, 0)
  const realTotal = shown.reduce((a, v) => a + v, 0)

  const cx = W / 2
  const cy = H / 2
  const R = Math.max(24, Math.min(W, H) / 2 - 14)
  const r0 = donut ? R * 0.62 : 0
  let a = 0
  const slices = vals.map((v) => {
    const span = total > 0 ? (v / total) * TAU * sweep : 0
    const s = { a0: a, a1: a + span }
    a += span
    return s
  })

  const ai = active && active.i < labels.length ? active.i : null
  const lifted = ai ?? focus
  const pct = (i: number) => (realTotal > 0 ? (shown[i] / realTotal) * 100 : 0)
  const pctText = (i: number) => {
    const v = pct(i)
    return `${v < 1 && v > 0 ? v.toFixed(1) : Math.round(v)}%`
  }

  const hit = (px: number, py: number) => {
    const dx = px - cx
    const dy = py - cy
    const dist = Math.hypot(dx, dy)
    if (dist > R + 12 || dist < r0 - 8) return null
    let ang = Math.atan2(dx, -dy)
    if (ang < 0) ang += TAU
    const i = slices.findIndex((s, k) => !hidden.has(k) && ang >= s.a0 && ang < s.a1)
    return i < 0 ? null : i
  }
  const anchor = (i: number) => {
    const s = slices[i]
    const mid = (s.a0 + s.a1) / 2
    const rr = (r0 + R) / 2
    return { x: cx + Math.sin(mid) * rr, y: cy - Math.cos(mid) * rr }
  }
  const tip = (i: number): Tip | null => donut ? null : ({
    rows: [{ color: colorAt(i), name: labels[i], value: hidden.has(i) ? 'hidden' : `${formatValue(values[i], unit)} · ${pctText(i)}` }],
  })

  const centerSize = Math.max(14, Math.min(28, r0 * 0.36))
  return (
    <Stage {...p} count={labels.length} hit={hit} anchor={anchor} follow="pointer" tip={tip}>
      {slices.map((s, i) => {
        const mid = (s.a0 + s.a1) / 2
        const lift = lifted === i && !hidden.has(i) ? 7 : 0
        const span = s.a1 - s.a0
        const lr = donut ? (r0 + R) / 2 : R * 0.64
        const dimmed = lifted !== null && lifted !== i
        return (
          <motion.g
            key={i}
            initial={false}
            animate={{ x: Math.sin(mid) * lift, y: -Math.cos(mid) * lift }}
            transition={p.reduce ? NONE : { type: 'spring', stiffness: 420, damping: 26 }}
          >
            <path
              d={arcPath(cx, cy, r0, R, s.a0, s.a1)}
              fill={colorAt(i)}
              stroke={BG}
              strokeWidth={span > 0.02 ? 2 : 0}
              strokeLinejoin="round"
              className="chart__mark"
              style={{ opacity: dimmed ? 0.45 : 1 }}
            />
            {span > 0.34 && sweep > 0.97 && (
              <motion.text
                x={cx + Math.sin(mid) * lr}
                y={cy - Math.cos(mid) * lr}
                dy="0.35em"
                textAnchor="middle"
                fill={BG}
                fillOpacity={0.88}
                fontFamily={FONT_BODY}
                fontSize={12}
                fontWeight={750}
                initial={instant ? false : { opacity: 0 }}
                animate={{ opacity: dimmed ? 0.5 : 1 }}
                transition={{ duration: 0.25 }}
                pointerEvents="none"
              >
                {pctText(i)}
              </motion.text>
            )}
          </motion.g>
        )
      })}

      {donut && (
        <AnimatePresence mode="popLayout" initial={false}>
          {lifted !== null && !hidden.has(lifted) ? (
            <motion.g
              key={`c${lifted}`}
              initial={p.reduce ? false : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6, transition: { duration: 0.12 } }}
              transition={{ duration: 0.18 }}
            >
              <text x={cx} y={cy - centerSize * 0.62} textAnchor="middle" fill={INK.label} fontFamily={FONT_BODY} fontSize={11.5} fontWeight={600}>
                {fit(labels[lifted], r0 * 1.5, 11.5)}
              </text>
              <text x={cx} y={cy + centerSize * 0.32} textAnchor="middle" fill={INK.text} fontFamily={FONT_DISPLAY} fontSize={centerSize} fontWeight={650}>
                {fit(formatValue(values[lifted], unit), r0 * 1.6, centerSize)}
              </text>
              <text x={cx} y={cy + centerSize * 0.32 + 17} textAnchor="middle" fill={colorAt(lifted)} fontFamily={FONT_BODY} fontSize={11.5} fontWeight={700}>
                {pctText(lifted)}
              </text>
            </motion.g>
          ) : (
            <motion.g
              key="total"
              initial={p.reduce ? false : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6, transition: { duration: 0.12 } }}
              transition={{ duration: 0.18 }}
            >
              <text x={cx} y={cy + centerSize * 0.18} textAnchor="middle" fill={INK.text} fontFamily={FONT_DISPLAY} fontSize={centerSize} fontWeight={650}>
                {fit(formatValue(Number(total.toFixed(realTotal % 1 === 0 ? 0 : 2)), unit), r0 * 1.6, centerSize)}
              </text>
              <text x={cx} y={cy + centerSize * 0.18 + 17} textAnchor="middle" fill={INK.tick} fontFamily={FONT_BODY} fontSize={11} fontWeight={600} letterSpacing="0.08em">
                TOTAL
              </text>
            </motion.g>
          )}
        </AnimatePresence>
      )}
    </Stage>
  )
}
