/** Axis maths, number formatting and SVG path builders for the charts. No imports (scratch-testable). */

export interface Ticks {
  lo: number
  hi: number
  step: number
  ticks: number[]
}

/** A "nice" step near `rough`: 1, 2 or 5 times a power of ten (closest in log terms, like d3). */
export function niceStep(rough: number): number {
  if (!(rough > 0) || !Number.isFinite(rough)) return 1
  const p = 10 ** Math.floor(Math.log10(rough))
  const f = rough / p
  const m = f >= Math.SQRT2 * 5 ? 10 : f >= Math.sqrt(10) ? 5 : f >= Math.SQRT2 ? 2 : 1
  return m * p
}

/** Decimal places a step needs (0.5 → 1, 0.02 → 2, 20 → 0). */
export function decimalsFor(step: number): number {
  if (!(step > 0)) return 0
  return Math.max(0, Math.min(10, -Math.floor(Math.log10(step) + 1e-9)))
}

const snap = (v: number, d: number) => {
  const r = Number(v.toFixed(d))
  return Object.is(r, -0) ? 0 : r
}

/**
 * Ticks covering [lo, hi] with about `target` intervals. The domain grows to the outer ticks,
 * unless `fixLo` / `fixHi` pin an end (the spec's y.min / y.max); then the ticks stay inside.
 */
export function niceTicks(lo: number, hi: number, target = 5, fixLo?: number, fixHi?: number): Ticks {
  if (fixLo !== undefined) lo = fixLo
  if (fixHi !== undefined) hi = fixHi
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    lo = 0
    hi = 1
  }
  if (lo > hi) [lo, hi] = [hi, lo]
  if (lo === hi) {
    const pad = lo === 0 ? 1 : Math.abs(lo) * 0.1
    if (fixLo === undefined) lo -= lo === 0 ? 0 : pad
    if (fixHi === undefined) hi += pad
    if (lo === hi) hi = lo + 1
  }
  const step = niceStep((hi - lo) / Math.max(1, target))
  const d = decimalsFor(step)
  const nlo = fixLo !== undefined ? lo : Math.floor(lo / step + 1e-9) * step
  const nhi = fixHi !== undefined ? hi : Math.ceil(hi / step - 1e-9) * step
  const ticks: number[] = []
  const first = Math.ceil(nlo / step - 1e-9)
  const last = Math.floor(nhi / step + 1e-9)
  for (let k = first; k <= last && ticks.length < 50; k++) ticks.push(snap(k * step, d))
  return { lo: snap(nlo, d + 2), hi: snap(nhi, d + 2), step, ticks }
}

/** A linear map from a domain to pixels. */
export const linear = (d0: number, d1: number, r0: number, r1: number) => {
  const k = d1 === d0 ? 0 : (r1 - r0) / (d1 - d0)
  return (v: number) => r0 + (v - d0) * k
}

// ---------------------------------------------------------------------------------------------
// Numbers

const CURRENCY_PREFIX = new Set(['$', '€', '£', '¥', '₹', '₩', '₽', '₺', '₿', 'R$', 'A$', 'C$', 'US$', 'kr'])
const TIGHT_SUFFIX = new Set(['%', '‰', '°', '°C', '°F', 'x', '×'])
const MINUS = '\u2212'

/** "12,345.6" with a real minus sign. */
export function group(v: number, minFd: number, maxFd: number): string {
  const s = Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: minFd, maximumFractionDigits: maxFd })
  return (v < 0 && Number(s.replace(/,/g, '')) !== 0 ? MINUS : '') + s
}

/** Puts the unit where people expect it: €5, 12%, 3 kg. */
export function withUnit(s: string, unit?: string): string {
  if (!unit) return s
  const neg = s.startsWith(MINUS)
  const abs = neg ? s.slice(1) : s
  if (CURRENCY_PREFIX.has(unit)) return (neg ? MINUS : '') + (unit === 'kr' ? unit + ' ' : unit) + abs
  if (TIGHT_SUFFIX.has(unit)) return s + unit
  return s + '\u2009' + unit
}

/** Whether a unit is short enough to sit on every tick (else it moves to the axis title). */
export const unitOnTicks = (unit?: string) => !!unit && (CURRENCY_PREFIX.has(unit) || TIGHT_SUFFIX.has(unit) || unit.length <= 2)

/** Value-axis title: the label, with the unit when it doesn't fit on every tick. */
export function axisTitle(label?: string, unit?: string): string | undefined {
  const u = unit && !unitOnTicks(unit) ? unit : undefined
  if (label && u) return `${label} (${u})`
  return label ?? u
}

/** A formatter for axis ticks of a given step: thousands separators, k / M / B for big numbers. */
export function tickFormat(ticks: Ticks, unit?: string): (v: number) => string {
  const maxAbs = Math.max(Math.abs(ticks.lo), Math.abs(ticks.hi))
  const [div, suf] = maxAbs >= 1e9 ? [1e9, 'B'] : maxAbs >= 1e6 ? [1e6, 'M'] : maxAbs >= 1e4 ? [1e3, 'k'] : [1, '']
  const d = decimalsFor(ticks.step / div)
  const u = unitOnTicks(unit) ? unit : undefined
  return (v: number) => withUnit(v === 0 ? '0' : group(v / div, d, d) + suf, u)
}

/** A single value in full, for tooltips and the data table. */
export function formatValue(v: number | null | undefined, unit?: string): string {
  if (v === null || v === undefined || Number.isNaN(v)) return '–'
  const a = Math.abs(v)
  const s =
    a !== 0 && a < 0.001
      ? (v < 0 ? MINUS : '') + a.toExponential(2)
      : a < 1
        ? group(v, 0, 3)
        : a < 1000
          ? group(v, 0, 2)
          : group(v, 0, a < 1e6 ? 1 : 0)
  return withUnit(s, unit)
}

// ---------------------------------------------------------------------------------------------
// Paths

const r2 = (n: number) => Math.round(n * 100) / 100

export interface Pt {
  x: number
  y: number
}

/**
 * A smooth curve through the points that never overshoots (monotone cubic, Fritsch–Carlson).
 * Always `M` + one `C` per segment, so two paths of the same length morph cleanly.
 */
export function monotone(pts: Pt[], move = true): string {
  const n = pts.length
  if (!n) return ''
  const head = `${move ? 'M' : 'L'}${r2(pts[0].x)},${r2(pts[0].y)}`
  if (n === 1) return head
  const dx: number[] = []
  const d: number[] = []
  for (let k = 0; k < n - 1; k++) {
    dx[k] = pts[k + 1].x - pts[k].x
    d[k] = dx[k] === 0 ? 0 : (pts[k + 1].y - pts[k].y) / dx[k]
  }
  const m: number[] = new Array(n)
  m[0] = d[0]
  m[n - 1] = d[n - 2]
  for (let k = 1; k < n - 1; k++) m[k] = d[k - 1] * d[k] <= 0 ? 0 : (d[k - 1] + d[k]) / 2
  for (let k = 0; k < n - 1; k++) {
    if (d[k] === 0) {
      m[k] = 0
      m[k + 1] = 0
      continue
    }
    const a = m[k] / d[k]
    const b = m[k + 1] / d[k]
    const s = a * a + b * b
    if (s > 9) {
      const t = 3 / Math.sqrt(s)
      m[k] = t * a * d[k]
      m[k + 1] = t * b * d[k]
    }
  }
  let out = head
  for (let k = 0; k < n - 1; k++) {
    const h = dx[k] / 3
    const p = pts[k]
    const q = pts[k + 1]
    out += `C${r2(p.x + h)},${r2(p.y + m[k] * h)} ${r2(q.x - h)},${r2(q.y - m[k + 1] * h)} ${r2(q.x)},${r2(q.y)}`
  }
  return out
}

/** Splits values into runs without gaps; each run keeps its original indices. */
export function runs<T>(vals: (T | null)[]): { i: number; v: T }[][] {
  const out: { i: number; v: T }[][] = []
  let cur: { i: number; v: T }[] = []
  vals.forEach((v, i) => {
    if (v === null) {
      if (cur.length) out.push(cur)
      cur = []
    } else cur.push({ i, v })
  })
  if (cur.length) out.push(cur)
  return out
}

/** The band between a top curve and a bottom curve (both left to right), closed. */
export function areaPath(top: Pt[], bottom: Pt[]): string {
  if (!top.length) return ''
  return `${monotone(top)}${monotone([...bottom].reverse(), false)}Z`
}

/**
 * A bar from `base` to `tip` along the value axis, rounded only at the tip. Always the same
 * commands, so it morphs from zero height and between layouts.
 */
export function barPath(band0: number, width: number, base: number, tip: number, radius: number, horizontal: boolean): string {
  const len = Math.abs(tip - base)
  const r = Math.max(0, Math.min(radius, width / 2, len))
  const s = tip < base ? 1 : -1 // direction from tip back toward the base
  if (!horizontal) {
    const x0 = band0
    const x1 = band0 + width
    return `M${r2(x0)},${r2(base)}V${r2(tip + s * r)}Q${r2(x0)},${r2(tip)} ${r2(x0 + r)},${r2(tip)}H${r2(x1 - r)}Q${r2(x1)},${r2(tip)} ${r2(x1)},${r2(tip + s * r)}V${r2(base)}Z`
  }
  const y0 = band0
  const y1 = band0 + width
  return `M${r2(base)},${r2(y0)}H${r2(tip + s * r)}Q${r2(tip)},${r2(y0)} ${r2(tip)},${r2(y0 + r)}V${r2(y1 - r)}Q${r2(tip)},${r2(y1)} ${r2(tip + s * r)},${r2(y1)}H${r2(base)}Z`
}

/** A pie or donut slice; angles in radians, 0 at 12 o'clock, clockwise. */
export function arcPath(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): string {
  const span = a1 - a0
  if (span <= 1e-6) return ''
  const pt = (r: number, a: number) => `${r2(cx + r * Math.sin(a))},${r2(cy - r * Math.cos(a))}`
  if (span >= Math.PI * 2 - 1e-6) {
    // A full ring: two half arcs (one arc can't start and end at the same point).
    const outer = `M${pt(r1, 0)}A${r1},${r1} 0 1 1 ${pt(r1, Math.PI)}A${r1},${r1} 0 1 1 ${pt(r1, 0)}Z`
    return r0 > 0 ? `${outer}M${pt(r0, 0)}A${r0},${r0} 0 1 0 ${pt(r0, Math.PI)}A${r0},${r0} 0 1 0 ${pt(r0, 0)}Z` : outer
  }
  const large = span > Math.PI ? 1 : 0
  if (r0 <= 0) return `M${r2(cx)},${r2(cy)}L${pt(r1, a0)}A${r1},${r1} 0 ${large} 1 ${pt(r1, a1)}Z`
  return `M${pt(r1, a0)}A${r1},${r1} 0 ${large} 1 ${pt(r1, a1)}L${pt(r0, a1)}A${r0},${r0} 0 ${large} 0 ${pt(r0, a0)}Z`
}
