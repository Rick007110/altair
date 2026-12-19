import { AnimatePresence, motion } from 'motion/react'
import { CAT, EASE_OUT, FONT_BODY, FONT_MONO, INK, NONE, TICK, BG, clamp, colorAt, fit, measure, type PlotProps, type Tip, type TipRow } from './common'
import { areaPath, axisTitle, barPath, formatValue, linear, monotone, niceTicks, runs, tickFormat, type Pt } from './scale'
import { Stage } from './Stage'

const BAR_GROW = { duration: 0.75, ease: [0.3, 1.32, 0.5, 1] } as const // a touch of overshoot
const MORPH = { duration: 0.5, ease: EASE_OUT } as const
const DRAW = { duration: 1.0, ease: [0.45, 0, 0.2, 1] } as const

/** Line, area and bar charts (vertical or horizontal, grouped or stacked). */
export function CartesianPlot(p: PlotProps) {
  const { spec, width: W, height: H, hidden, focus, active, entrance, intro, instant, uid } = p
  const { type, labels, series } = spec
  const isBar = type === 'bar'
  const horizontal = isBar && spec.horizontal
  const stackOn = spec.stacked && (type === 'bar' || type === 'area')
  const n = labels.length
  const vis = series.map((_, s) => !hidden.has(s))
  const visIdx = series.map((_, s) => s).filter((s) => vis[s])
  const unit = spec.y.unit

  // Stacks: each series' [start, end] per label. A hidden series collapses onto the boundary.
  const spans: [number, number][][] = series.map(() => [])
  const outerPos: number[] = []
  const outerNeg: number[] = []
  for (let i = 0; i < n; i++) {
    let pos = 0
    let neg = 0
    for (let s = 0; s < series.length; s++) {
      const v = series[s].data[i]
      if (!stackOn) {
        spans[s][i] = [0, v ?? 0]
        continue
      }
      const val = vis[s] ? (v ?? 0) : 0
      if (type === 'area' || val >= 0) {
        spans[s][i] = [pos, pos + val]
        pos += val
        if (val > 0) outerPos[i] = s
      } else {
        spans[s][i] = [neg, neg + val]
        neg += val
        outerNeg[i] = s
      }
    }
  }

  // Value extent over what's visible.
  let lo = Infinity
  let hi = -Infinity
  for (const s of visIdx)
    for (let i = 0; i < n; i++) {
      const v = series[s].data[i]
      if (v === null) continue
      const [a, b] = stackOn ? spans[s][i] : [v, v]
      lo = Math.min(lo, a, b)
      hi = Math.max(hi, a, b)
    }
  if (!Number.isFinite(lo)) {
    lo = 0
    hi = 1
  }
  if (isBar || type === 'area') {
    lo = Math.min(lo, 0)
    hi = Math.max(hi, 0)
  } else if (lo >= 0 && lo <= hi * 0.35) lo = 0
  else if (hi <= 0 && hi >= lo * 0.35) hi = 0

  const yTitle = axisTitle(spec.y.label, unit)
  const xTitle = spec.x.label
  const catW = labels.map((l) => measure(l, CAT))

  // Layout. "Value" = the numeric axis, "cat" = the category axis.
  let left: number, right: number, top: number, bottom: number
  let ticks, fmt: (v: number) => string
  if (!horizontal) {
    top = 12
    bottom = 26 + (xTitle ? 20 : 0)
    const plotH = H - top - bottom
    ticks = niceTicks(lo, hi, clamp(Math.round(plotH / 48), 2, 8), spec.y.min, spec.y.max)
    fmt = tickFormat(ticks, unit)
    const tickW = Math.max(...ticks.ticks.map((t) => measure(fmt(t), TICK, true)))
    left = tickW + 12 + (yTitle ? 22 : 0)
    right = 14
    if (!isBar && n > 1) {
      left = Math.max(left, Math.min(catW[0] / 2 + 4, 56))
      right = clamp(catW[n - 1] / 2 + 4, 14, 56)
    }
  } else {
    top = 8
    bottom = 26 + (yTitle ? 20 : 0)
    left = Math.min(Math.max(...catW), W * 0.32) + 14 + (xTitle ? 22 : 0)
    const guess = niceTicks(lo, hi, 5, spec.y.min, spec.y.max)
    const gw = Math.max(...guess.ticks.map((t) => measure(tickFormat(guess, unit)(t), TICK, true)))
    ticks = niceTicks(lo, hi, clamp(Math.floor((W - left - 16) / (gw + 30)), 2, 8), spec.y.min, spec.y.max)
    fmt = tickFormat(ticks, unit)
    right = Math.max(16, measure(fmt(ticks.ticks[ticks.ticks.length - 1] ?? 0), TICK, true) / 2 + 4)
  }
  const plotW = Math.max(10, W - left - right)
  const plotH = Math.max(10, H - top - bottom)
  const vmap = horizontal ? linear(ticks.lo, ticks.hi, left, left + plotW) : linear(ticks.lo, ticks.hi, top + plotH, top)
  const cv = (v: number) => clamp(v, ticks.lo, ticks.hi)
  const baseline = vmap(cv(0))
  const c0 = horizontal ? top : left
  const cLen = horizontal ? plotH : plotW
  const band = cLen / n
  const pos = (i: number) => (isBar ? c0 + band * (i + 0.5) : n > 1 ? c0 + (i * cLen) / (n - 1) : c0 + cLen / 2)
  const slot = isBar ? band : n > 1 ? cLen / (n - 1) : cLen

  // Category labels: skip some when crowded, shorten the rest.
  const skip = horizontal ? Math.max(1, Math.ceil(16 / band)) : Math.max(1, Math.ceil((Math.min(Math.max(...catW), 110) + 10) / slot))
  const catMax = horizontal ? left - 14 - (xTitle ? 22 : 0) : Math.max(24, slot * skip - 8)

  // Bars.
  const k = visIdx.length
  const grouped = isBar && !stackOn
  const inner = band * (grouped && k > 1 ? 0.78 : 0.62)
  const gap = grouped && k > 1 ? Math.min(4, (inner / k) * 0.16) : 0
  const barW = stackOn ? Math.min(inner, 64) : Math.min((inner - gap * (k - 1)) / Math.max(1, k), 46)
  const groupW = stackOn ? barW : barW * k + gap * (k - 1)

  const tr = (delay: number, enter: object) => (instant ? NONE : intro ? { ...enter, delay } : MORPH)
  const dim = (s: number, i?: number) => (!vis[s] ? 0 : focus !== null && focus !== s ? 0.22 : active && i !== undefined && active.i !== i ? 0.5 : 1)

  // Lines and areas: points per gap-free run.
  const lineOf = (s: number) => {
    const ps = series[s].data.map((v, i) => (v === null ? null : i))
    const top: Pt[][] = []
    const bot: Pt[][] = []
    for (const run of runs(ps)) {
      top.push(run.map(({ i }) => ({ x: pos(i), y: vmap(cv(stackOn ? spans[s][i][1] : series[s].data[i]!)) })))
      bot.push(run.map(({ i }) => ({ x: pos(i), y: stackOn ? vmap(cv(spans[s][i][0])) : baseline })))
    }
    return { line: top.map((t) => monotone(t)).join(''), area: top.map((t, r) => areaPath(t, bot[r])).join(''), top }
  }
  const showDots = !isBar && n <= 24
  const fillUnder = type === 'area' || (type === 'line' && series.length === 1)

  // Tooltip, keyboard and pointer.
  const valueAt = (s: number, i: number) => series[s].data[i]
  const tip = (i: number): Tip => {
    const order = stackOn ? [...visIdx].reverse() : visIdx
    const rows: TipRow[] = order.map((s) => ({ color: colorAt(s), name: series[s].name, value: formatValue(valueAt(s, i), unit) }))
    if (stackOn && k > 1) rows.push({ name: 'Total', value: formatValue(visIdx.reduce((a, s) => a + (valueAt(s, i) ?? 0), 0), unit), strong: true })
    return { title: (xTitle ? `${xTitle}: ` : '') + labels[i], rows }
  }
  const anchor = (i: number) => {
    let ext = horizontal ? -Infinity : Infinity
    for (const s of visIdx) {
      const v = valueAt(s, i)
      if (v === null) continue
      const at = vmap(cv(stackOn ? spans[s][i][1] : v))
      ext = horizontal ? Math.max(ext, at) : Math.min(ext, at)
    }
    if (!Number.isFinite(ext)) ext = baseline
    return horizontal ? { x: ext, y: pos(i) } : { x: pos(i), y: ext }
  }
  const hit = (px: number, py: number) => {
    const c = horizontal ? py : px
    if (c < c0 - 10 || c > c0 + cLen + 10) return null
    const i = isBar ? Math.floor((c - c0) / band) : n > 1 ? Math.round(((c - c0) * (n - 1)) / cLen) : 0
    return clamp(i, 0, n - 1)
  }

  const gridKey = (t: number) => `t${t}`
  const at = (t: number) => Math.round(vmap(t)) + 0.5
  const ai = active && active.i < n ? active.i : null

  return (
    <Stage {...p} count={n} hit={hit} anchor={anchor} follow={horizontal ? 'anchor' : 'column'} tip={tip} tipGap={isBar && !horizontal ? Math.max(16, band / 2 + 6) : 16}>
      <defs>
        {series.map((_, s) => (
          <linearGradient key={`b${s}`} id={`${uid}-b${s}`} x1="0" y1="0" x2={horizontal ? 1 : 0} y2={horizontal ? 0 : 1}>
            <stop offset="0" stopColor={colorAt(s)} stopOpacity={horizontal ? 0.72 : 1} />
            <stop offset="1" stopColor={colorAt(s)} stopOpacity={horizontal ? 1 : 0.72} />
          </linearGradient>
        ))}
        {series.map((_, s) => (
          <linearGradient key={`a${s}`} id={`${uid}-a${s}`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={colorAt(s)} stopOpacity={type === 'area' ? (stackOn ? 0.5 : 0.36) : 0.2} />
            <stop offset="1" stopColor={colorAt(s)} stopOpacity={stackOn ? 0.16 : 0.01} />
          </linearGradient>
        ))}
      </defs>

      {/* Gridlines and value ticks: they glide to new places when the scale changes. */}
      <g>
        <AnimatePresence initial={entrance}>
          {ticks.ticks.map((t, j) => (
            <motion.g
              key={gridKey(t)}
              initial={{ opacity: 0, [horizontal ? 'x' : 'y']: at(t) }}
              animate={{ opacity: 1, [horizontal ? 'x' : 'y']: at(t) }}
              exit={{ opacity: 0, transition: instant ? NONE : { duration: 0.2 } }}
              transition={instant ? NONE : intro ? { duration: 0.5, delay: 0.04 * j } : MORPH}
            >
              {horizontal ? (
                <>
                  <line x1={0} x2={0} y1={top} y2={top + plotH} stroke={INK.grid} strokeWidth={1} shapeRendering="crispEdges" />
                  <text x={0} y={top + plotH + 17} textAnchor="middle" fill={INK.tick} fontFamily={FONT_MONO} fontSize={TICK}>
                    {fmt(t)}
                  </text>
                </>
              ) : (
                <>
                  <line x1={left} x2={left + plotW} y1={0} y2={0} stroke={INK.grid} strokeWidth={1} shapeRendering="crispEdges" />
                  <text x={left - 10} y={0} dy="0.34em" textAnchor="end" fill={INK.tick} fontFamily={FONT_MONO} fontSize={TICK}>
                    {fmt(t)}
                  </text>
                </>
              )}
            </motion.g>
          ))}
        </AnimatePresence>
      </g>

      {/* Hover: a soft band behind the bars, or a crosshair for lines. */}
      <AnimatePresence>
        {ai !== null && isBar && (
          <motion.rect
            key="band"
            data-export="skip"
            {...(horizontal ? { x: left, y: -band / 2 + 2, width: plotW, height: Math.max(0, band - 4) } : { x: -band / 2 + 2, y: top, width: Math.max(0, band - 4), height: plotH })}
            rx={7}
            fill="rgba(255,255,255,0.05)"
            initial={{ opacity: 0, [horizontal ? 'y' : 'x']: pos(ai) }}
            animate={{ opacity: 1, [horizontal ? 'y' : 'x']: pos(ai) }}
            exit={{ opacity: 0 }}
            transition={p.reduce ? NONE : { type: 'spring', stiffness: 520, damping: 42 }}
          />
        )}
        {ai !== null && !isBar && (
          <motion.line
            key="cross"
            data-export="skip"
            x1={0}
            x2={0}
            y1={top}
            y2={top + plotH}
            stroke={INK.cross}
            strokeWidth={1}
            strokeDasharray="3 4"
            initial={{ opacity: 0, x: pos(ai) }}
            animate={{ opacity: 1, x: pos(ai) }}
            exit={{ opacity: 0 }}
            transition={p.reduce ? NONE : { type: 'spring', stiffness: 520, damping: 42 }}
          />
        )}
      </AnimatePresence>

      {/* Bars */}
      {isBar &&
        series.map((ser, s) => {
          const slotIx = visIdx.indexOf(s)
          return (
            <g key={`bars${s}`}>
              {ser.data.map((v, i) => {
                if (v === null) return null
                const center = pos(i)
                const w = stackOn ? barW : slotIx >= 0 ? barW : 0
                const b0 = stackOn ? center - barW / 2 : slotIx >= 0 ? center - groupW / 2 + slotIx * (barW + gap) : center
                const [a, b] = spans[s][i]
                const base = vmap(cv(a))
                const tipPx = vmap(cv(b))
                const outer = !stackOn || (b >= a ? outerPos[i] === s : outerNeg[i] === s)
                const r = outer ? Math.min(6, w / 3) : 0
                const d = barPath(b0, w, base, tipPx, r, horizontal)
                const delay = (n > 1 ? (i / (n - 1)) * Math.min(0.55, n * 0.06) : 0) + Math.max(0, slotIx) * 0.05
                return (
                  <motion.path
                    key={i}
                    d={d}
                    initial={entrance ? { d: barPath(b0, w, baseline, baseline, r, horizontal) } : false}
                    animate={{ d }}
                    transition={tr(delay, BAR_GROW)}
                    fill={`url(#${uid}-b${s})`}
                    stroke={stackOn ? BG : 'none'}
                    strokeWidth={stackOn ? 1 : 0}
                    className="chart__mark"
                    style={{ opacity: dim(s, i) }}
                  />
                )
              })}
            </g>
          )
        })}

      {/* Areas, then lines on top */}
      {!isBar &&
        series.map((_, s) => {
          if (!fillUnder) return null
          const { area } = lineOf(s)
          return (
            <motion.path
              key={`area${s}`}
              d={area}
              initial={entrance ? { d: area, opacity: 0, y: 14 } : false}
              animate={{ d: area, opacity: !vis[s] ? 0 : focus !== null && focus !== s ? 0.25 : 1, y: 0 }}
              transition={instant ? NONE : intro ? { duration: 0.8, ease: EASE_OUT, delay: 0.3 + visIdx.indexOf(s) * 0.12 } : MORPH}
              fill={`url(#${uid}-a${s})`}
            />
          )
        })}
      {!isBar &&
        series.map((_, s) => {
          const { line } = lineOf(s)
          const o = !vis[s] ? 0 : focus !== null && focus !== s ? 0.22 : 1
          const enter = entrance ? { d: line, pathLength: 0, opacity: o } : false
          const t = instant ? NONE : intro ? { ...DRAW, delay: visIdx.indexOf(s) * 0.12 } : MORPH
          return (
            <g key={`line${s}`}>
              <motion.path
                d={line}
                initial={enter}
                animate={{ d: line, pathLength: 1, opacity: o * 0.16 }}
                transition={t}
                fill="none"
                stroke={colorAt(s)}
                strokeWidth={7}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              <motion.path
                d={line}
                initial={enter}
                animate={{ d: line, pathLength: 1, opacity: o }}
                transition={t}
                fill="none"
                stroke={colorAt(s)}
                strokeWidth={2.25}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          )
        })}

      {/* Point dots on short lines */}
      {showDots &&
        series.map((ser, s) => (
          <g key={`dots${s}`} style={{ opacity: !vis[s] ? 0 : focus !== null && focus !== s ? 0.22 : 1 }} className="chart__mark">
            {ser.data.map((v, i) => {
              if (v === null) return null
              const cx = pos(i)
              const cy = vmap(cv(stackOn ? spans[s][i][1] : v))
              return (
                <motion.circle
                  key={i}
                  initial={entrance ? { cx, cy, r: 0 } : false}
                  animate={{ cx, cy, r: 3 }}
                  transition={instant ? NONE : intro ? { duration: 0.35, ease: EASE_OUT, delay: 0.15 + (n > 1 ? i / (n - 1) : 0) * 0.85 + visIdx.indexOf(s) * 0.12 } : MORPH}
                  fill={BG}
                  stroke={colorAt(s)}
                  strokeWidth={2}
                />
              )
            })}
          </g>
        ))}

      {/* The active category's points */}
      {!isBar && (
        <g data-export="skip">
          <AnimatePresence>
            {ai !== null &&
              visIdx.map((s) => {
                const v = series[s].data[ai]
                if (v === null) return null
                const cx = pos(ai)
                const cy = vmap(cv(stackOn ? spans[s][ai][1] : v))
                const glide = p.reduce ? NONE : ({ type: 'spring', stiffness: 520, damping: 40 } as const)
                return (
                  <motion.g key={`hot${s}`} initial={{ opacity: 0, scale: 0.4, x: cx, y: cy }} animate={{ opacity: 1, scale: 1, x: cx, y: cy }} exit={{ opacity: 0, scale: 0.4 }} transition={glide}>
                    <circle r={10} fill={colorAt(s)} opacity={0.18} />
                    <circle r={4.5} fill={colorAt(s)} stroke={BG} strokeWidth={2} />
                  </motion.g>
                )
              })}
          </AnimatePresence>
        </g>
      )}

      {/* Axis lines: the base, and zero when the scale crosses it */}
      {horizontal ? (
        <line x1={Math.round(baseline) + 0.5} x2={Math.round(baseline) + 0.5} y1={top} y2={top + plotH} stroke={INK.zero} shapeRendering="crispEdges" />
      ) : (
        <>
          <line x1={left} x2={left + plotW} y1={Math.round(top + plotH) + 0.5} y2={Math.round(top + plotH) + 0.5} stroke={INK.axis} shapeRendering="crispEdges" />
          {ticks.lo < 0 && ticks.hi > 0 && (
            <motion.line
              x1={left}
              x2={left + plotW}
              y1={0}
              y2={0}
              initial={false}
              animate={{ y: at(0) }}
              transition={instant ? NONE : MORPH}
              stroke={INK.zero}
              shapeRendering="crispEdges"
            />
          )}
        </>
      )}

      {/* Category labels */}
      <motion.g initial={entrance ? { opacity: 0 } : false} animate={{ opacity: 1 }} transition={{ duration: 0.5, delay: entrance ? 0.15 : 0 }}>
        {labels.map((l, i) =>
          i % skip !== 0 ? null : horizontal ? (
            <text key={i} x={left - 10 - 0} y={pos(i)} dy="0.34em" textAnchor="end" fill={ai === i ? INK.text : INK.label} fontFamily={FONT_BODY} fontSize={CAT} className="chart__cat">
              {fit(l, catMax, CAT)}
            </text>
          ) : (
            <text key={i} x={pos(i)} y={top + plotH + 17} textAnchor="middle" fill={ai === i ? INK.text : INK.label} fontFamily={FONT_BODY} fontSize={CAT} className="chart__cat">
              {fit(l, catMax, CAT)}
            </text>
          ),
        )}
      </motion.g>

      {/* Axis titles */}
      {(horizontal ? xTitle : yTitle) && (
        <text
          transform={`translate(13, ${top + plotH / 2}) rotate(-90)`}
          textAnchor="middle"
          fill={INK.tick}
          fontFamily={FONT_BODY}
          fontSize={11}
          fontWeight={600}
          letterSpacing="0.02em"
        >
          {fit((horizontal ? xTitle : yTitle)!, plotH, 11)}
        </text>
      )}
      {(horizontal ? yTitle : xTitle) && (
        <text x={left + plotW / 2} y={H - 6} textAnchor="middle" fill={INK.tick} fontFamily={FONT_BODY} fontSize={11} fontWeight={600} letterSpacing="0.02em">
          {fit((horizontal ? yTitle : xTitle)!, plotW, 11)}
        </text>
      )}
    </Stage>
  )
}
