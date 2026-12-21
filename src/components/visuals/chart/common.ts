import type { ReactNode } from 'react'
import type { ChartSpec } from './parse'
import { getLook, onLook, type Look } from '../../../lib/theme'

/** Series colors: azure, starlight gold, ice, rose, indigo, mint, coral, pale blue (distinct hues first). */
const PALETTES: Record<Look, string[]> = {
  dark: ['#4d8dff', '#ffcf70', '#7cdcff', '#ff7a9a', '#9d8bff', '#5ee8a9', '#ffa36b', '#c6dcff'],
  light: ['#2f6fe8', '#c58a0c', '#1596c4', '#d63d68', '#7560e0', '#149a68', '#cf6a24', '#6f8fbd'],
}
export let PALETTE = PALETTES[getLook()]
export const colorAt = (i: number) => PALETTE[i % PALETTE.length]

const INKS = {
  dark: {
    bg: '#080b15',
    grid: 'rgba(255,255,255,0.065)',
    axis: 'rgba(255,255,255,0.18)',
    zero: 'rgba(255,255,255,0.28)',
    tick: '#8792a9',
    label: '#a3adc2',
    text: '#eaf0fa',
    cross: 'rgba(234,240,250,0.32)',
    band: 'rgba(255,255,255,0.05)',
  },
  light: {
    bg: '#f8fbfe',
    grid: 'rgba(20,54,108,0.09)',
    axis: 'rgba(20,54,108,0.26)',
    zero: 'rgba(20,54,108,0.4)',
    tick: '#46566f',
    label: '#44566f',
    text: '#12233d',
    cross: 'rgba(20,54,108,0.4)',
    band: 'rgba(20,54,108,0.05)',
  },
}
/** The chart's colors in the current look; Chart.tsx draws again when it changes. */
export let INK = INKS[getLook()]
export let BG = INK.bg
onLook(() => {
  PALETTE = PALETTES[getLook()]
  INK = INKS[getLook()]
  BG = INK.bg
})
export const FONT_BODY = "'Manrope Variable', 'Segoe UI', system-ui, sans-serif"
export const FONT_MONO = "'JetBrains Mono Variable', ui-monospace, Consolas, monospace"
export const FONT_DISPLAY = "'Bricolage Grotesque Variable', 'Segoe UI', system-ui, sans-serif"

/** Sizes shared by the plots (px). */
export const TICK = 10.5
export const CAT = 11.5

let ctx: CanvasRenderingContext2D | null | undefined
const cache = new Map<string, number>()

/** Text width in px for SVG labels (canvas measure, cached; a rough estimate without canvas). */
export function measure(s: string, size: number, mono = false, weight = 500): number {
  const key = `${mono ? 'm' : 'b'}${size}${weight}|${s}`
  const hit = cache.get(key)
  if (hit !== undefined) return hit
  if (ctx === undefined) ctx = typeof document !== 'undefined' ? document.createElement('canvas').getContext('2d') : null
  let w = s.length * size * (mono ? 0.6 : 0.56)
  if (ctx) {
    ctx.font = `${weight} ${size}px ${mono ? FONT_MONO : FONT_BODY}`
    w = ctx.measureText(s).width
  }
  if (cache.size > 2000) cache.clear()
  cache.set(key, w)
  return w
}

/** Shortens a label with an ellipsis until it fits `max` px. */
export function fit(s: string, max: number, size: number, mono = false): string {
  if (measure(s, size, mono) <= max) return s
  let lo = 0
  let hi = s.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (measure(s.slice(0, mid).trimEnd() + '…', size, mono) <= max) lo = mid
    else hi = mid - 1
  }
  return lo <= 0 ? '…' : s.slice(0, lo).trimEnd() + '…'
}

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** Where the pointer or keyboard is: an item index plus the stage position that caused it. */
export interface Active {
  i: number
  px: number
  py: number
  by: 'pointer' | 'key'
}

/** What every plot (cartesian, pie, scatter) receives from the chart around it. */
export interface PlotProps {
  spec: ChartSpec
  width: number
  height: number
  /** Hidden series (pie: hidden slices) by index. */
  hidden: ReadonlySet<number>
  /** Legend hover: the series (pie: slice) to bring forward. */
  focus: number | null
  active: Active | null
  setActive: (a: Active | null) => void
  /** First render plays the entrance (live reply, motion allowed). */
  entrance: boolean
  /** The entrance is still running: transitions use their staggered delays. */
  intro: boolean
  /** Skip transitions (reduced motion, or a resize in progress). */
  instant: boolean
  /** Reduced motion: no springs anywhere, not even the tooltip. */
  reduce: boolean
  uid: string
  svgRef: React.RefObject<SVGSVGElement | null>
  label: string
}

export interface TipRow {
  color?: string
  name: string
  value: string
  strong?: boolean
}
export interface Tip {
  title?: ReactNode
  rows: TipRow[]
}

/** Springs used across the plots. */
export const SPRING = { type: 'spring', stiffness: 300, damping: 32 } as const
export const GROW = { type: 'spring', stiffness: 240, damping: 24 } as const
export const POP = { type: 'spring', stiffness: 520, damping: 20 } as const
export const EASE_OUT = [0.16, 1, 0.3, 1] as const
export const NONE = { duration: 0 } as const
