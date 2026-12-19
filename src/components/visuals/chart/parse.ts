/**
 * Reads a ```chart block into a clean spec. Tolerant on purpose: models write trailing commas,
 * comments, single quotes, bare keys and a sentence around the JSON. Anything that can't be drawn
 * comes back as one short, plain reason. No imports, so a scratch test can run it under Node.
 */

export type ChartType = 'line' | 'bar' | 'area' | 'pie' | 'donut' | 'scatter'
export const CHART_TYPES: ChartType[] = ['line', 'bar', 'area', 'pie', 'donut', 'scatter']

/** One series on a category axis: a value (or a gap) per label. */
export interface CatSeries {
  name: string
  data: (number | null)[]
}

/** One scatter series: [x, y] points. */
export interface PointSeries {
  name: string
  points: [number, number][]
}

export interface ChartSpec {
  type: ChartType
  title?: string
  /** Categories (line / bar / area / pie / donut). Empty for scatter. */
  labels: string[]
  /** Line / bar / area: every series. Pie / donut: exactly one. Empty for scatter. */
  series: CatSeries[]
  /** Scatter only. */
  points: PointSeries[]
  x: { label?: string; min?: number; max?: number }
  y: { label?: string; unit?: string; min?: number; max?: number }
  stacked: boolean
  horizontal: boolean
}

export type ParseResult = { ok: true; spec: ChartSpec } | { ok: false; error: string }

class ChartError extends Error {}
const fail = (msg: string): never => {
  throw new ChartError(msg)
}

/**
 * Cuts the first balanced `{…}` out of the text and turns relaxed JSON into strict JSON:
 * comments and trailing commas go, 'single quotes' and bare keys get double quotes.
 */
export function relaxedJson(text: string): string {
  const start = text.indexOf('{')
  if (start < 0) fail('there is no JSON object in it (expected something like {"type": "bar", …})')
  let out = ''
  const open: string[] = []
  let i = start
  const n = text.length
  // The last significant output char, to know whether a bare word sits in key position.
  const lastSig = () => {
    for (let k = out.length - 1; k >= 0; k--) if (!/\s/.test(out[k])) return out[k]
    return ''
  }
  const dropTrailingComma = () => {
    let k = out.length - 1
    while (k >= 0 && /\s/.test(out[k])) k--
    if (out[k] === ',') out = out.slice(0, k) + out.slice(k + 1)
  }

  while (i < n) {
    const c = text[i]
    // Strings, in either quote style; re-emitted with double quotes.
    if (c === '"' || c === "'") {
      const q = c
      let s = ''
      i++
      while (i < n && text[i] !== q) {
        if (text[i] === '\\' && i + 1 < n) {
          // A \' inside a single-quoted string is just a quote.
          if (q === "'" && text[i + 1] === "'") s += "'"
          else s += text[i] + text[i + 1]
          i += 2
          continue
        }
        if (q === "'" && text[i] === '"') s += '\\"'
        else if (text[i] === '\n') s += '\\n'
        else s += text[i]
        i++
      }
      if (i >= n) fail('a text value is missing its closing quote')
      out += '"' + s + '"'
      i++
      continue
    }
    // Comments.
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i++
      continue
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? n : end + 2
      continue
    }
    if (c === '#' && (lastSig() === ',' || lastSig() === '{' || lastSig() === '[')) {
      while (i < n && text[i] !== '\n') i++
      continue
    }
    if (c === '{' || c === '[') {
      open.push(c === '{' ? '}' : ']')
      out += c
      i++
      continue
    }
    if (c === '}' || c === ']') {
      const want = open.pop()
      if (want !== c) fail(`the brackets don't match (a ${c} where a ${want} was expected)`)
      dropTrailingComma()
      out += c
      i++
      if (!open.length) return out
      continue
    }
    // A bare key: {type: "bar"} → {"type": "bar"}.
    if (/[A-Za-z_$]/.test(c)) {
      let j = i
      while (j < n && /[\w$]/.test(text[j])) j++
      const word = text.slice(i, j)
      let k = j
      while (k < n && /[ \t]/.test(text[k])) k++
      const sig = lastSig()
      if (text[k] === ':' && (sig === '{' || sig === ',')) out += `"${word}"`
      else if (word === 'undefined' || word === 'NaN') out += 'null'
      else out += word
      i = j
      continue
    }
    out += c
    i++
  }
  return fail('the JSON object never closes (a } or ] is missing)')
}

/** A number, a numeric string ("1,200", "12%", "€5") or null for a gap. NaN when it's neither. */
export function toNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'number') return Number.isFinite(v) ? v : Number.NaN
  if (typeof v === 'string') {
    const t = v
      .trim()
      .replace(/[\s,_]/g, '')
      .replace(/^[^\d.+\-−]+/, '')
      .replace(/[^\d.]+$/, '')
      .replace('−', '-')
    if (/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(t)) return Number(t)
  }
  return Number.NaN
}

const TYPE_ALIASES: Record<string, ChartType> = {
  line: 'line',
  lines: 'line',
  linechart: 'line',
  spline: 'line',
  bar: 'bar',
  bars: 'bar',
  column: 'bar',
  columns: 'bar',
  histogram: 'bar',
  hbar: 'bar',
  horizontalbar: 'bar',
  area: 'area',
  areas: 'area',
  pie: 'pie',
  donut: 'donut',
  doughnut: 'donut',
  ring: 'donut',
  scatter: 'scatter',
  points: 'scatter',
  dots: 'scatter',
  bubble: 'scatter',
}

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined)
const finite = (v: unknown): number | undefined => {
  const x = toNumber(v)
  return x !== null && Number.isFinite(x) ? x : undefined
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`

/** Raw series list from the usual spellings: series, datasets, {name: data} maps, or a bare `data`. */
function rawSeries(o: Record<string, unknown>): unknown[] {
  const s = o.series ?? o.datasets
  if (Array.isArray(s)) return s
  if (isObj(s)) return Object.entries(s).map(([name, data]) => ({ name, data }))
  if (Array.isArray(o.data) || Array.isArray(o.values)) return [{ name: text(o.name) ?? text(o.title) ?? 'Value', data: o.data ?? o.values }]
  return fail('there is no "series" list to draw')
}

function seriesParts(s: unknown, i: number): { name: string; data: unknown } {
  if (Array.isArray(s)) return { name: `Series ${i + 1}`, data: s }
  if (isObj(s)) return { name: text(s.name) ?? text(s.label) ?? `Series ${i + 1}`, data: s.data ?? s.values ?? s.points }
  return fail(`series[${i}] should be an object like {"name": "…", "data": […]}`)
}

function numbers(data: unknown, i: number): (number | null)[] {
  if (!Array.isArray(data)) fail(`series[${i}].data should be a list of numbers`)
  return (data as unknown[]).map((v, j) => {
    const x = toNumber(isObj(v) ? (v.y ?? v.value) : v)
    if (x !== null && Number.isNaN(x)) fail(`series[${i}].data[${j}] isn't a number (${JSON.stringify(v)?.slice(0, 24)})`)
    return x
  })
}

function pairs(data: unknown, i: number): [number, number][] {
  if (!Array.isArray(data)) fail(`series[${i}].data should be a list of [x, y] pairs`)
  const out: [number, number][] = []
  ;(data as unknown[]).forEach((p, j) => {
    const xy = Array.isArray(p) ? [p[0], p[1]] : isObj(p) ? [p.x, p.y] : null
    if (!xy || (Array.isArray(p) && p.length < 2)) fail(`series[${i}].data[${j}] should be an [x, y] pair`)
    const [x, y] = xy!.map(toNumber)
    if (x === null || y === null) return // a gap: skip it
    if (Number.isNaN(x) || Number.isNaN(y)) fail(`series[${i}].data[${j}] has a value that isn't a number`)
    out.push([x, y])
  })
  return out
}

function normalize(o: Record<string, unknown>): ChartSpec {
  const typed = String(o.type ?? o.kind ?? o.chart ?? '')
    .toLowerCase()
    .replace(/[\s_-]+|chart$/g, '')
  const list = rawSeries(o)
  if (!list.length) fail('the "series" list is empty')
  const parts = list.map(seriesParts)

  let type: ChartType
  if (!typed) {
    // No type: pairs mean scatter, anything else a line.
    const first = parts[0].data
    type = Array.isArray(first) && (Array.isArray(first[0]) || (isObj(first[0]) && 'x' in first[0])) ? 'scatter' : 'line'
  } else {
    const t = TYPE_ALIASES[typed]
    if (!t) fail(`"type" should be line, bar, area, pie, donut or scatter, not "${String(o.type ?? o.kind ?? o.chart).slice(0, 20)}"`)
    type = t!
  }

  const xo = isObj(o.x) ? o.x : isObj(o.xAxis) ? o.xAxis : {}
  const yo = isObj(o.y) ? o.y : isObj(o.yAxis) ? o.yAxis : {}
  const spec: ChartSpec = {
    type,
    title: text(o.title),
    labels: [],
    series: [],
    points: [],
    x: { label: text(xo.label) ?? text(xo.title) ?? text(o.xLabel), min: finite(xo.min), max: finite(xo.max) },
    y: {
      label: text(yo.label) ?? text(yo.title) ?? text(o.yLabel),
      unit: text(yo.unit) ?? text(o.unit),
      min: finite(yo.min),
      max: finite(yo.max),
    },
    stacked: (type === 'bar' || type === 'area') && (o.stacked === true || o.stacked === 'true' || o.stack === true),
    horizontal: type === 'bar' && (o.horizontal === true || o.horizontal === 'true' || /^(hbar|horizontalbar)$/.test(typed) || o.orientation === 'horizontal'),
  }
  if (spec.y.min !== undefined && spec.y.max !== undefined && spec.y.min >= spec.y.max) fail(`y.min (${spec.y.min}) should be below y.max (${spec.y.max})`)

  if (type === 'scatter') {
    spec.points = parts.map((p, i) => ({ name: p.name, points: pairs(p.data, i) }))
    if (spec.points.every((s) => !s.points.length)) fail('the series have no [x, y] points')
    return spec
  }

  let series = parts.map((p, i) => ({ name: p.name, data: numbers(p.data, i) }))
  const rawLabels = o.labels ?? o.categories ?? xo.labels ?? xo.categories
  if (rawLabels !== undefined && !Array.isArray(rawLabels)) fail('"labels" should be a list')
  let labels = Array.isArray(rawLabels) ? rawLabels.map((l) => (l === null || l === undefined ? '' : isObj(l) ? JSON.stringify(l) : String(l))) : null

  if (type === 'pie' || type === 'donut') {
    // Several one-value series and no labels: the series are the slices.
    if (!labels && series.length > 1 && series.every((s) => s.data.length === 1)) {
      labels = series.map((s) => s.name)
      series = [{ name: spec.title ?? 'Value', data: series.map((s) => s.data[0]) }]
    }
    series = series.slice(0, 1)
  }

  if (labels) {
    if (!labels.length) fail('"labels" is empty')
    series.forEach((s, i) => {
      if (s.data.length !== labels!.length)
        fail(`series[${i}].data has ${plural(s.data.length, 'value')} but there ${labels!.length === 1 ? 'is 1 label' : `are ${labels!.length} labels`}`)
    })
  } else {
    const n = Math.max(...series.map((s) => s.data.length))
    if (!n) fail('the series have no values')
    labels = Array.from({ length: n }, (_, i) => String(i + 1))
    series = series.map((s) => ({ ...s, data: [...s.data, ...Array<null>(n - s.data.length).fill(null)] }))
  }
  spec.labels = labels
  spec.series = series

  if (type === 'pie' || type === 'donut') {
    const vals = series[0].data
    const neg = vals.findIndex((v) => v !== null && v < 0)
    if (neg >= 0) fail(`a ${type} chart can't show negative values (${labels[neg] || `data[${neg}]`} is ${vals[neg]})`)
    if (!vals.some((v) => v !== null && v > 0)) fail('every value is 0, so there is nothing to draw')
  } else if (series.every((s) => s.data.every((v) => v === null))) {
    fail('every value is empty')
  }
  return spec
}

export function parseChart(source: string): ParseResult {
  try {
    let obj: unknown
    const json = relaxedJson(source)
    try {
      obj = JSON.parse(json)
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0].replace(/, ".*" is not valid JSON$/, '')
      return { ok: false, error: `it isn't valid JSON (${msg.length > 90 ? msg.slice(0, 90) + '…' : msg})` }
    }
    if (!isObj(obj)) return { ok: false, error: 'expected a JSON object with "type" and "series"' }
    return { ok: true, spec: normalize(obj) }
  } catch (e) {
    if (e instanceof ChartError) return { ok: false, error: e.message }
    throw e
  }
}
