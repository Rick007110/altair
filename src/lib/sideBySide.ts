import { useSyncExternalStore } from 'react'
import { call, type ImageMime, type Part, type PreviewRect, type PreviewShot, previewScreenshot } from './api'
import { addRulers, rulerNote, specFor } from './rulerImage'

/*
 * Devices side by side (docs/CONTRACT-canvas.md §7): the main preview shows Desktop, two more
 * webviews (Rust `sidebyside.rs`) show Tablet and Mobile beside it, all scaled to fit the panel.
 * Scrolling and navigation are kept in step in Rust; this file has the layout, the on/off
 * state the tools read, and the three-picture screenshot.
 */

export type SbsWebview = 'preview' | 'preview-2' | 'preview-3'
export type SbsDevice = 'mobile' | 'tablet' | 'desktop'

/** Left to right. The main preview (rulers, guides, pick mode) is the Desktop one. */
export const SBS_DEVICES: { key: SbsDevice; label: string; width: number; height: number; webview: SbsWebview }[] = [
  { key: 'mobile', label: 'Mobile', width: 390, height: 844, webview: 'preview-3' },
  { key: 'tablet', label: 'Tablet', width: 820, height: 1180, webview: 'preview-2' },
  { key: 'desktop', label: 'Desktop', width: 1440, height: 900, webview: 'preview' },
]

/** WebView2 doesn't zoom out further than this. */
export const MIN_ZOOM = 0.25
const GAP = 14
const PAD = 12
/** Room above each page for its label. */
export const SBS_LABEL = 22
const MIN_DESKTOP = 960

export interface SbsFrame {
  key: SbsDevice
  label: string
  webview: SbsWebview
  /** Where the page sits in the stage (stage px). */
  x: number
  y: number
  w: number
  h: number
  /** The page's CSS viewport. */
  viewportW: number
  viewportH: number
}

export interface SbsLayout {
  /** The zoom factor all three pages share. */
  scale: number
  /** False when the panel is too narrow even at the smallest zoom. */
  fits: boolean
  frames: SbsFrame[]
}

/**
 * The three pages in a row at one shared scale (so their sizes compare truly), as large as the
 * stage allows. Below WebView2's smallest zoom the Desktop page gets narrower instead (at least
 * 960 px); narrower still doesn't fit.
 */
export function layoutSideBySide(stageW: number, stageH: number): SbsLayout {
  const availW = Math.max(0, stageW - PAD * 2 - GAP * 2)
  const availH = Math.max(40, stageH - PAD * 2 - SBS_LABEL)
  const widths = SBS_DEVICES.map((d) => d.width)
  const sum = () => widths.reduce((a, b) => a + b, 0)
  let scale = Math.min(1, availW / sum())
  let fits = true
  if (scale < MIN_ZOOM) {
    scale = MIN_ZOOM
    const desktop = Math.floor(availW / MIN_ZOOM - widths[0] - widths[1])
    widths[2] = Math.max(MIN_DESKTOP, Math.min(widths[2], desktop))
    fits = desktop >= MIN_DESKTOP
  }
  const total = widths.reduce((a, w) => a + Math.round(w * scale), 0) + GAP * 2
  let x = Math.round(Math.max(PAD, (stageW - total) / 2))
  const y = PAD + SBS_LABEL
  const frames = SBS_DEVICES.map((d, i) => {
    const w = Math.round(widths[i] * scale)
    const h = Math.round(Math.min(d.height * scale, availH))
    const f: SbsFrame = { key: d.key, label: d.label, webview: d.webview, x, y, w, h, viewportW: widths[i], viewportH: Math.round(h / scale) }
    x += w + GAP
    return f
  })
  return { scale, fits, frames }
}

/* ---------- on/off, for the panel and the tools ---------- */

export interface SbsState {
  on: boolean
  /** The pages as laid out now (labels and widths, for the tools). */
  frames: SbsFrame[]
}

let state: SbsState = { on: false, frames: [] }
const listeners = new Set<() => void>()

export const getSideBySide = () => state

export function setSideBySide(patch: Partial<SbsState>) {
  const next = { ...state, ...patch }
  if (next.on === state.on && next.frames === state.frames) return
  state = next
  listeners.forEach((l) => l())
}

const subscribe = (fn: () => void) => {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

export const useSideBySide = () => useSyncExternalStore(subscribe, getSideBySide)

/* ---------- Rust ---------- */

export interface SbsFrameArg {
  label: 'preview-2' | 'preview-3'
  bounds: PreviewRect
  scale: number
}

/** Creates the extra pages (if needed), places them and sends them to the main page's address. */
export const previewSbsOpen = (frames: SbsFrameArg[], visible: boolean) => call<void>('preview_sbs_open', { frames, visible })
export const previewSbsBounds = (frames: SbsFrameArg[], visible: boolean) => call<void>('preview_sbs_bounds', { frames, visible })
export const previewSbsClose = () => call<void>('preview_sbs_close')
export const previewSbsScreenshot = (label: 'preview-2' | 'preview-3') => call<PreviewShot>('preview_sbs_screenshot', { label })

/* ---------- preview_screenshot with device: 'all' ---------- */

export interface SbsShot {
  label: string
  /** The device width (what media queries see). */
  width: number
  /** The page's own width without the scrollbar (which doesn't shrink with the zoom). */
  content: number
  mime: ImageMime
  data: string
  pxWidth: number
  pxHeight: number
  note: string
}

/** The three pages' viewports, left to right, each with the rulers drawn on. */
export async function screenshotAll(): Promise<SbsShot[]> {
  const frames = state.frames.length ? state.frames : layoutSideBySide(1600, 900).frames
  const out: SbsShot[] = []
  for (const f of frames) {
    let shot = f.webview === 'preview' ? await previewScreenshot({}) : await previewSbsScreenshot(f.webview)
    let note = ''
    if (shot.area && shot.viewport) {
      const spec = specFor(shot.area, shot.viewport, [])
      note = rulerNote(spec)
      try {
        const ruled = await addRulers(shot.data, shot.mime, spec)
        shot = { ...shot, mime: ruled.mime, data: ruled.data, width: ruled.width, height: ruled.height }
      } catch {
        /* the plain picture, then */
      }
    }
    out.push({ label: f.label, width: f.viewportW, content: Math.round(shot.viewport?.width ?? f.viewportW), mime: shot.mime, data: shot.data, pxWidth: shot.width, pxHeight: shot.height, note })
  }
  return out
}

export const sbsImagePart = (s: SbsShot): Part => ({ type: 'image', mime: s.mime, data: s.data })
