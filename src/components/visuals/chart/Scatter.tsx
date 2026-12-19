import { useMemo } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { BG, EASE_OUT, FONT_BODY, FONT_MONO, INK, NONE, POP, TICK, clamp, colorAt, fit, measure, type PlotProps, type Tip } from './common'
import { axisTitle, formatValue, linear, niceTicks, tickFormat } from './scale'
import { Stage } from './Stage'

const MORPH = { duration: 0.5, ease: EASE_OUT } as const

/** Scatter: points pop in left to right, hidden series shrink away, the nearest point lights up. */
export function ScatterPlot(p: PlotProps) {
  const { spec, width: W, height: H, hidden, focus, active, entrance, intro, instant } = p
  const all = spec.points
  const unit = spec.y.unit

  // The visible points in x order: the keyboard walks them, the pointer finds the nearest.
  const items = useMemo(() => {
    const out: { s: number; x: number; y: number }[] = []
    all.forEach((ser, s) => !hidden.has(s) && ser.points.forEach(([x, y]) => out.push({ s, x, y })))
    return out.sort((a, b) => a.x - b.x || a.y - b.y)
  }, [all, hidden])

  let xlo = Infinity
  let xhi = -Infinity
  let ylo = Infinity
  let yhi = -Infinity
  for (const it of items) {
    xlo = Math.min(xlo, it.x)
    xhi = Math.max(xhi, it.x)
    ylo = Math.min(ylo, it.y)
    yhi = Math.max(yhi, it.y)
  }
  if (!items.length) [xlo, xhi, ylo, yhi] = [0, 1, 0, 1]

  const yTitle = axisTitle(spec.y.label, unit)
  const xTitle = spec.x.label
  const top = 12
  const bottom = 26 + (xTitle ? 20 : 0)
  const plotH = Math.max(10, H - top - bottom)
  const yt = niceTicks(ylo, yhi, clamp(Math.round(plotH / 48), 2, 8), spec.y.min, spec.y.max)
  const yf = tickFormat(yt, unit)
  const left = Math.max(...yt.ticks.map((t) => measure(yf(t), TICK, true))) + 12 + (yTitle ? 22 : 0)
  const guess = niceTicks(xlo, xhi, 5, spec.x.min, spec.x.max)
  const gw = Math.max(...guess.ticks.map((t) => measure(tickFormat(guess)(t), TICK, true)))
  const xt = niceTicks(xlo, xhi, clamp(Math.floor((W - left - 20) / (gw + 34)), 2, 8), spec.x.min, spec.x.max)
  const xf = tickFormat(xt)
  const right = Math.max(16, measure(xf(xt.ticks[xt.ticks.length - 1] ?? 0), TICK, true) / 2 + 4)
  const plotW = Math.max(10, W - left - right)
  const inset = 7
  const X = linear(xt.lo, xt.hi, left + inset, left + plotW - inset)
  const Y = linear(yt.lo, yt.hi, top + plotH - inset, top + inset)
  const total = all.reduce((a, s) => a + s.points.length, 0)
  const R = total > 300 ? 2.6 : total > 120 ? 3.4 : 4.5

  const ai = active && active.i < items.length ? active.i : null
  const hot = ai !== null ? items[ai] : null

  const hit = (px: number, py: number) => {
    let best: number | null = null
    let bd = 26 * 26
    items.forEach((it, i) => {
      const d = (X(it.x) - px) ** 2 + (Y(it.y) - py) ** 2
      if (d < bd) {
        bd = d
        best = i
      }
    })
    return best
  }
  const anchor = (i: number) => ({ x: X(items[i].x), y: Y(items[i].y) })
  const tip = (i: number): Tip => {
    const it = items[i]
    return {
      title: <><i className="chart-tip__dot" style={{ background: colorAt(it.s) }} /> {all[it.s].name}</>,
      rows: [
        { name: xTitle ?? 'x', value: formatValue(it.x) },
        { name: spec.y.label ?? 'y', value: formatValue(it.y, unit) },
      ],
    }
  }

  const xAt = (t: number) => Math.round(X(t)) + 0.5
  const yAt = (t: number) => Math.round(Y(t)) + 0.5
  const span = xhi - xlo || 1

  return (
    <Stage {...p} count={items.length} hit={hit} anchor={anchor} follow="anchor" tip={tip}>
      <AnimatePresence initial={entrance}>
        {yt.ticks.map((t, j) => (
          <motion.g
            key={`y${t}`}
            initial={{ opacity: 0, y: yAt(t) }}
            animate={{ opacity: 1, y: yAt(t) }}
            exit={{ opacity: 0 }}
            transition={instant ? NONE : intro ? { duration: 0.5, delay: 0.04 * j } : MORPH}
          >
            <line x1={left} x2={left + plotW} stroke={INK.grid} shapeRendering="crispEdges" />
            <text x={left - 10} dy="0.34em" textAnchor="end" fill={INK.tick} fontFamily={FONT_MONO} fontSize={TICK}>
              {yf(t)}
            </text>
          </motion.g>
        ))}
        {xt.ticks.map((t, j) => (
          <motion.g
            key={`x${t}`}
            initial={{ opacity: 0, x: xAt(t) }}
            animate={{ opacity: 1, x: xAt(t) }}
            exit={{ opacity: 0 }}
            transition={instant ? NONE : intro ? { duration: 0.5, delay: 0.04 * j } : MORPH}
          >
            <line y1={top} y2={top + plotH} stroke={INK.grid} shapeRendering="crispEdges" />
            <text y={top + plotH + 17} textAnchor="middle" fill={INK.tick} fontFamily={FONT_MONO} fontSize={TICK}>
              {xf(t)}
            </text>
          </motion.g>
        ))}
      </AnimatePresence>
      <line x1={left} x2={left + plotW} y1={Math.round(top + plotH) + 0.5} y2={Math.round(top + plotH) + 0.5} stroke={INK.axis} shapeRendering="crispEdges" />

      {/* Crosshair to both axes for the hot point */}
      <AnimatePresence>
        {hot && (
          <motion.g key="cross" data-export="skip" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }}>
            <motion.line
              x1={left}
              y1={0}
              y2={0}
              initial={false}
              animate={{ x2: X(hot.x), y: Y(hot.y) }}
              transition={p.reduce ? NONE : { type: 'spring', stiffness: 520, damping: 42 }}
              stroke={INK.cross}
              strokeDasharray="3 4"
            />
            <motion.line
              x1={0}
              x2={0}
              y2={top + plotH}
              initial={false}
              animate={{ y1: Y(hot.y), x: X(hot.x) }}
              transition={p.reduce ? NONE : { type: 'spring', stiffness: 520, damping: 42 }}
              stroke={INK.cross}
              strokeDasharray="3 4"
            />
          </motion.g>
        )}
      </AnimatePresence>

      {all.map((ser, s) => {
        const off = hidden.has(s)
        const o = off ? 0 : focus !== null && focus !== s ? 0.2 : 1
        return (
          <g key={s} className="chart__mark" style={{ opacity: o }}>
            {ser.points.map(([x, y], j) => {
              const cx = X(x)
              const cy = Y(y)
              const delay = 0.1 + ((x - xlo) / span) * 0.7 + s * 0.06
              return (
                <motion.circle
                  key={j}
                  initial={entrance ? { cx, cy, r: 0 } : false}
                  animate={{ cx, cy, r: off ? 0 : R }}
                  transition={instant ? NONE : intro ? { r: { ...POP, delay }, default: MORPH } : MORPH}
                  fill={colorAt(s)}
                  fillOpacity={0.5}
                  stroke={colorAt(s)}
                  strokeWidth={1.25}
                />
              )
            })}
          </g>
        )
      })}

      <AnimatePresence>
        {hot && (
          <motion.g
            key="hot"
            data-export="skip"
            initial={{ opacity: 0, scale: 0.4, x: X(hot.x), y: Y(hot.y) }}
            animate={{ opacity: 1, scale: 1, x: X(hot.x), y: Y(hot.y) }}
            exit={{ opacity: 0, scale: 0.4 }}
            transition={p.reduce ? NONE : { type: 'spring', stiffness: 520, damping: 40 }}
          >
            <circle r={11} fill={colorAt(hot.s)} opacity={0.2} />
            <circle r={R + 1.5} fill={colorAt(hot.s)} stroke={BG} strokeWidth={2} />
          </motion.g>
        )}
      </AnimatePresence>

      {yTitle && (
        <text transform={`translate(13, ${top + plotH / 2}) rotate(-90)`} textAnchor="middle" fill={INK.tick} fontFamily={FONT_BODY} fontSize={11} fontWeight={600}>
          {fit(yTitle, plotH, 11)}
        </text>
      )}
      {xTitle && (
        <text x={left + plotW / 2} y={H - 6} textAnchor="middle" fill={INK.tick} fontFamily={FONT_BODY} fontSize={11} fontWeight={600}>
          {fit(xTitle, plotW, 11)}
        </text>
      )}
    </Stage>
  )
}
