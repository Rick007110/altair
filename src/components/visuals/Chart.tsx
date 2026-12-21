import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { motion, useAnimate, useReducedMotion } from 'motion/react'
import type { VisualProps } from './types'
import { parseChart, type ChartSpec } from './chart/parse'
import { formatValue } from './chart/scale'
import { colorAt, type Active, type PlotProps } from './chart/common'
import { exportSvg } from './chart/export'
import { CartesianPlot } from './chart/Cartesian'
import { PiePlot } from './chart/Pie'
import { ScatterPlot } from './chart/Scatter'
import { useLook } from '../../lib/theme'
import './chart/chart.css'

/** A ```chart block: tolerant JSON in, a hand-drawn animated SVG chart out. */
export default function Chart({ source, animate, expanded, onError, setDownload }: VisualProps) {
  const parsed = useMemo(() => parseChart(source), [source])
  useEffect(() => {
    if (!parsed.ok) onError(parsed.error)
  }, [parsed, onError])
  if (!parsed.ok) return null
  return <ChartView spec={parsed.spec} animate={animate} expanded={expanded} setDownload={setDownload} />
}

const NAMES: Record<ChartSpec['type'], string> = { line: 'Line', bar: 'Bar', area: 'Area', pie: 'Pie', donut: 'Donut', scatter: 'Scatter' }

/** One-sentence-per-series summary for screen readers. */
function summarize(spec: ChartSpec): string {
  const kind = spec.type === 'bar' && spec.horizontal ? 'Horizontal bar' : NAMES[spec.type]
  const head = `${spec.stacked ? 'Stacked ' + kind.toLowerCase() : kind} chart${spec.title ? `: ${spec.title}` : ''}.`
  const u = spec.y.unit
  if (spec.type === 'scatter') {
    const pts = spec.points.reduce((a, s) => a + s.points.length, 0)
    return `${head} ${pts} points in ${spec.points.length === 1 ? '1 series' : `${spec.points.length} series`} (${spec.points.map((s) => s.name).join(', ')}).`
  }
  if (spec.type === 'pie' || spec.type === 'donut') {
    const vals = spec.series[0].data.map((v) => v ?? 0)
    const total = vals.reduce((a, v) => a + v, 0)
    const parts = spec.labels
      .map((l, i) => ({ l, v: vals[i] }))
      .sort((a, b) => b.v - a.v)
      .slice(0, 6)
      .map(({ l, v }) => `${l} ${Math.round((v / total) * 100)}%`)
    return `${head} ${parts.join(', ')}${spec.labels.length > 6 ? ', and others' : ''}.`
  }
  const n = spec.labels.length
  const range = n > 1 ? ` across ${n} points from ${spec.labels[0]} to ${spec.labels[n - 1]}` : ''
  const lines = spec.series.slice(0, 4).map((s) => {
    let lo = -1
    let hi = -1
    s.data.forEach((v, i) => {
      if (v === null) return
      if (lo < 0 || v < s.data[lo]!) lo = i
      if (hi < 0 || v > s.data[hi]!) hi = i
    })
    if (lo < 0) return `${s.name}: no values.`
    return `${s.name}: lowest ${formatValue(s.data[lo], u)} at ${spec.labels[lo]}, highest ${formatValue(s.data[hi], u)} at ${spec.labels[hi]}.`
  })
  const more = spec.series.length > 4 ? ` And ${spec.series.length - 4} more series.` : ''
  return `${head}${range ? ` ${spec.series.length === 1 ? 'One series' : `${spec.series.length} series`}${range}.` : ''} ${lines.join(' ')}${more}`
}

/** True when the app runs with Background effects off. The enlarged view lives outside `.app`. */
const noFx = () => typeof document !== 'undefined' && !!document.querySelector('.no-fx')

function ChartView({ spec, animate, expanded, setDownload }: { spec: ChartSpec; animate: boolean; expanded: boolean; setDownload: VisualProps['setDownload'] }) {
  // Drawn again in the other colors when the theme changes (chart/common.ts).
  useLook()
  const reduce = !!useReducedMotion()
  const entrance = useRef(animate && !reduce && !noFx()).current
  const [intro, setIntro] = useState(entrance)
  const [hidden, setHidden] = useState<ReadonlySet<number>>(new Set())
  const [focus, setFocus] = useState<number | null>(null)
  const [active, setActive] = useState<Active | null>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const uid = 'ch' + useId().replace(/[^a-zA-Z0-9]/g, '')

  // Width follows the frame.
  const wrap = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useLayoutEffect(() => {
    const el = wrap.current
    if (!el) return
    setWidth(Math.floor(el.clientWidth))
    const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e.contentRect.width)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // A width change re-lays out instantly (no gliding while the window is dragged).
  const prevW = useRef(0)
  const resizing = prevW.current !== 0 && prevW.current !== width
  useEffect(() => {
    prevW.current = width
  })

  // The entrance runs once the width is known; after it, changes glide without stagger.
  useEffect(() => {
    if (!intro || !width) return
    const t = setTimeout(() => setIntro(false), 1700)
    return () => clearTimeout(t)
  }, [intro, width])

  const isPie = spec.type === 'pie' || spec.type === 'donut'
  const legend = isPie
    ? spec.labels.map((name, i) => ({ name, color: colorAt(i) }))
    : (spec.type === 'scatter' ? spec.points : spec.series).map((s, i) => ({ name: s.name, color: colorAt(i) }))
  const showLegend = isPie || legend.length > 1

  // Download: serialized on click, so it matches what's on screen (hidden series included).
  const latest = useRef({ hidden, legend, title: spec.title })
  latest.current = { hidden, legend, title: spec.title }
  useEffect(() => {
    setDownload({
      filename: 'chart.svg',
      data: async () => {
        const svg = svgRef.current
        if (!svg) throw new Error('The chart is not on screen.')
        const { hidden: h, legend: l, title } = latest.current
        return exportSvg(svg, { title, legend: l.map((it, i) => ({ ...it, hidden: h.has(i) })) })
      },
    })
    return () => setDownload(null)
  }, [setDownload])

  const toggle = (i: number) => {
    setActive(null)
    setHidden((h) => {
      const next = new Set(h)
      if (next.has(i)) next.delete(i)
      else if (legend.length - next.size > 1) next.add(i)
      else return h
      return next
    })
  }
  const solo = (i: number) => {
    setActive(null)
    setHidden((h) => {
      const onlyThis = legend.every((_, k) => k === i || h.has(k))
      return onlyThis ? new Set() : new Set(legend.map((_, k) => k).filter((k) => k !== i))
    })
  }

  const n = isPie ? 0 : spec.type === 'scatter' ? 0 : spec.labels.length
  const k = spec.series.length - [...hidden].length
  const base = expanded ? 520 : width && width < 480 ? 260 : 300
  const height = spec.type === 'bar' && spec.horizontal ? Math.max(200, Math.min(expanded ? 720 : 560, n * (spec.stacked || k <= 1 ? 34 : 14 * k + 16) + 56)) : isPie && width < 480 ? 250 : base

  const label = useMemo(() => summarize(spec) + ' Focus and use the arrow keys to read each value.', [spec])
  const props: PlotProps = {
    spec,
    width,
    height,
    hidden,
    focus: focus !== null && hidden.has(focus) ? null : focus,
    active,
    setActive,
    entrance,
    intro,
    instant: reduce || resizing,
    reduce,
    uid,
    svgRef,
    label,
  }
  const Plot = isPie ? PiePlot : spec.type === 'scatter' ? ScatterPlot : CartesianPlot

  return (
    <div className={`chart ${expanded ? 'chart--big' : ''}`}>
      {(spec.title || showLegend) && (
        <div className="chart__head">
          {spec.title && (
            <motion.div className="chart__title" initial={entrance ? { opacity: 0, y: 6 } : false} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.4, ease: [0.16, 1, 0.3, 1] }}>
              {spec.title}
            </motion.div>
          )}
          {showLegend && <Legend items={legend} hidden={hidden} onToggle={toggle} onSolo={solo} onFocus={setFocus} entrance={entrance} reduce={reduce} />}
        </div>
      )}
      <div ref={wrap} className="chart__plot" style={{ height }}>
        {width > 0 && <Plot {...props} />}
      </div>
      <Live spec={spec} active={active} hidden={hidden} />
      <DataTable spec={spec} />
    </div>
  )
}

function Legend({
  items,
  hidden,
  onToggle,
  onSolo,
  onFocus,
  entrance,
  reduce,
}: {
  items: { name: string; color: string }[]
  hidden: ReadonlySet<number>
  onToggle: (i: number) => void
  onSolo: (i: number) => void
  onFocus: (i: number | null) => void
  entrance: boolean
  reduce: boolean
}) {
  const [scope, shake] = useAnimate<HTMLDivElement>()
  return (
    <div ref={scope} className="chart__legend" role="group" aria-label="Show or hide series">
      {items.map((it, i) => {
        const off = hidden.has(i)
        return (
          <motion.button
            key={i}
            type="button"
            data-key={i}
            className={`chart__key ${off ? 'is-off' : ''}`}
            aria-pressed={!off}
            title={`${off ? 'Show' : 'Hide'} ${it.name} (double-click to show only this)`}
            initial={entrance ? { opacity: 0, y: 6 } : false}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.35, delay: entrance ? 0.1 + i * 0.05 : 0, ease: [0.16, 1, 0.3, 1] }}
            whileTap={reduce ? undefined : { scale: 0.94 }}
            onClick={() => {
              const last = !off && items.length - hidden.size <= 1
              if (last && !reduce) shake(`[data-key="${i}"]`, { x: [0, -4, 4, -2, 2, 0] }, { duration: 0.32 })
              onToggle(i)
            }}
            onDoubleClick={() => onSolo(i)}
            onPointerEnter={() => !off && onFocus(i)}
            onPointerLeave={() => onFocus(null)}
            onFocus={() => !off && onFocus(i)}
            onBlur={() => onFocus(null)}
            style={{ '--key': it.color } as React.CSSProperties}
          >
            <span className="chart__swatch" />
            <span className="chart__key-name">{it.name}</span>
          </motion.button>
        )
      })}
    </div>
  )
}

/** Speaks the value the keyboard lands on. */
function Live({ spec, active, hidden }: { spec: ChartSpec; active: Active | null; hidden: ReadonlySet<number> }) {
  let text = ''
  if (active?.by === 'key') {
    const u = spec.y.unit
    if (spec.type === 'scatter') {
      const items = spec.points.flatMap((s, si) => (hidden.has(si) ? [] : s.points.map(([x, y]) => ({ s: s.name, x, y })))).sort((a, b) => a.x - b.x || a.y - b.y)
      const it = items[active.i]
      if (it) text = `${it.s}: ${spec.x.label ?? 'x'} ${formatValue(it.x)}, ${spec.y.label ?? 'y'} ${formatValue(it.y, u)}`
    } else if (spec.type === 'pie' || spec.type === 'donut') {
      const v = spec.series[0].data
      const total = v.reduce<number>((a, x, i) => a + (hidden.has(i) ? 0 : (x ?? 0)), 0)
      const x = v[active.i] ?? 0
      text = `${spec.labels[active.i]}: ${formatValue(x, u)}${hidden.has(active.i) ? ', hidden' : `, ${Math.round((x / total) * 100)}%`}`
    } else {
      const parts = spec.series.filter((_, s) => !hidden.has(s)).map((s) => `${s.name} ${formatValue(s.data[active.i], u)}`)
      text = `${spec.labels[active.i]}: ${parts.join(', ')}`
    }
  }
  return (
    <div className="chart__sr" aria-live="polite">
      {text}
    </div>
  )
}

/** The numbers behind the chart, for screen readers. */
function DataTable({ spec }: { spec: ChartSpec }) {
  const u = spec.y.unit
  return (
    <table className="chart__sr">
      {spec.title && <caption>{spec.title}</caption>}
      {spec.type === 'scatter' ? (
        <>
          <thead>
            <tr>
              <th scope="col">Series</th>
              <th scope="col">{spec.x.label ?? 'x'}</th>
              <th scope="col">{spec.y.label ?? 'y'}</th>
            </tr>
          </thead>
          <tbody>
            {spec.points.flatMap((s, si) =>
              s.points.map(([x, y], j) => (
                <tr key={`${si}-${j}`}>
                  <th scope="row">{s.name}</th>
                  <td>{formatValue(x)}</td>
                  <td>{formatValue(y, u)}</td>
                </tr>
              )),
            )}
          </tbody>
        </>
      ) : (
        <>
          <thead>
            <tr>
              <th scope="col">{spec.x.label ?? 'Label'}</th>
              {spec.series.map((s, i) => (
                <th key={i} scope="col">
                  {s.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {spec.labels.map((l, i) => (
              <tr key={i}>
                <th scope="row">{l}</th>
                {spec.series.map((s, si) => (
                  <td key={si}>{formatValue(s.data[i], u)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </>
      )}
    </table>
  )
}
