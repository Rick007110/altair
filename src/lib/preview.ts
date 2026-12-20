import { useSyncExternalStore } from 'react'
import type { PreviewDevice } from './types'

/*
 * The design canvas (docs/CONTRACT-canvas.md): device sizes, local address checks, and the
 * live state of the preview panel that the model's tools and the system prompt read.
 */

export const DEVICES: Record<PreviewDevice, { label: string; width: number | null }> = {
  desktop: { label: 'Desktop', width: null },
  laptop: { label: 'Laptop', width: 1440 },
  tablet: { label: 'Tablet', width: 820 },
  mobile: { label: 'Mobile', width: 390 },
}

export const DEVICE_ORDER: PreviewDevice[] = ['desktop', 'laptop', 'tablet', 'mobile']

export const isDevice = (v: unknown): v is PreviewDevice => typeof v === 'string' && v in DEVICES

export const NOT_LOCAL = 'The preview only opens local addresses'

const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\]|[a-z0-9-]+(\.[a-z0-9-]+)*\.localhost)$/i

/** True for http(s) addresses on this PC: localhost, 127.0.0.1, [::1] and *.localhost. */
export function isLocalUrl(url: string) {
  try {
    const u = new URL(url)
    return (u.protocol === 'http:' || u.protocol === 'https:') && LOCAL_HOST.test(u.hostname)
  } catch {
    return false
  }
}

/**
 * What the user typed in the address bar as a full local address, or null when it isn't one.
 * `5173` → `http://localhost:5173/`, `localhost:3000/about` → `http://localhost:3000/about`.
 */
export function normalizeLocalUrl(input: string): string | null {
  let t = input.trim()
  if (!t) return null
  if (/^\d{2,5}(\/.*)?$/.test(t)) t = `localhost:${t}`
  if (/^:\d{2,5}/.test(t)) t = `localhost${t}`
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) t = `http://${t}`
  try {
    const u = new URL(t)
    return isLocalUrl(u.href) ? u.href : null
  } catch {
    return null
  }
}

/** The first local address a dev server printed (`http://localhost:5173/`), or null. */
export function findServerUrl(log: string): string | null {
  const m = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|[\w-]+(?:\.[\w-]+)*\.localhost):\d{2,5}(?:\/[^\s'"`<>)\]]*)?/i.exec(log)
  return m ? m[0].replace(/[.,;:]+$/, '') : null
}

/** `http://localhost:5173/` → `localhost:5173` */
export const shortLocal = (url: string) => url.replace(/^https?:\/\//i, '').replace(/\/$/, '')

/** The line the system prompt gets while the preview is open (contract §1, §4). */
export const previewSystemLine = (url: string, device: PreviewDevice, width: number) =>
  `A live preview of ${url} is open at ${DEVICES[device].label} (${Math.round(width)} px). Use the preview tools to look at it and test it; edit the project's files to change it.`

/* ---------- live state of the panel ---------- */

export interface PreviewLive {
  /** The panel is open and its webview exists. */
  open: boolean
  url: string
  title: string
  loading: boolean
  canBack: boolean
  canForward: boolean
  device: PreviewDevice
  /** The page's CSS width (the device width, or the panel's width on Desktop). */
  viewportWidth: number
  viewportHeight: number
  /** The zoom factor that fits the device into the panel (1 = no scaling). */
  scale: number
  /** The webview is showing (not hidden for a dialog, an animation or a drag). */
  visible: boolean
}

let live: PreviewLive = {
  open: false,
  url: '',
  title: '',
  loading: false,
  canBack: false,
  canForward: false,
  device: 'desktop',
  viewportWidth: 0,
  viewportHeight: 0,
  scale: 1,
  visible: false,
}
const listeners = new Set<() => void>()

export const getPreviewLive = () => live

export function setPreviewLive(patch: Partial<PreviewLive>) {
  let changed = false
  for (const k of Object.keys(patch) as (keyof PreviewLive)[]) if (live[k] !== patch[k]) changed = true
  if (!changed) return
  live = { ...live, ...patch }
  listeners.forEach((l) => l())
}

const subscribe = (fn: () => void) => {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

export const usePreviewLive = () => useSyncExternalStore(subscribe, getPreviewLive)

/** Resolves once `test` holds for the live state, or after `timeout` ms (resolving false). */
export function waitForPreview(test: (s: PreviewLive) => boolean, timeout = 1500): Promise<boolean> {
  if (test(live)) return Promise.resolve(true)
  return new Promise((resolve) => {
    const off = subscribe(() => {
      if (!test(live)) return
      off()
      window.clearTimeout(timer)
      resolve(true)
    })
    const timer = window.setTimeout(() => {
      off()
      resolve(false)
    }, timeout)
  })
}

/* ---------- the console cursor, kept per chat (contract §4) ---------- */

const consoleCursors = new Map<string, number>()
export const consoleCursor = (chatId: string) => consoleCursors.get(chatId)
export const setConsoleCursor = (chatId: string, cursor: number) => consoleCursors.set(chatId, cursor)

/* ---------- small saved preferences ---------- */

const URL_KEY = 'harness.preview.url'
const WIDTH_KEY = 'harness.preview.width'
const RULERS_KEY = 'harness.preview.rulers'

/** The address shown last; a chat that opens the panel for the first time starts there. */
export const lastPreviewUrl = () => localStorage.getItem(URL_KEY) || ''
export const rememberPreviewUrl = (url: string) => {
  try {
    if (url) localStorage.setItem(URL_KEY, url)
  } catch {
    /* storage blocked */
  }
}

export const savedPanelWidth = () => {
  const n = Number(localStorage.getItem(WIDTH_KEY))
  return Number.isFinite(n) && n >= 200 ? n : null
}
export const savePanelWidth = (w: number) => {
  try {
    localStorage.setItem(WIDTH_KEY, String(Math.round(w)))
  } catch {
    /* storage blocked */
  }
}

export const savedRulers = () => localStorage.getItem(RULERS_KEY) !== '0'
export const saveRulers = (on: boolean) => {
  try {
    localStorage.setItem(RULERS_KEY, on ? '1' : '0')
  } catch {
    /* storage blocked */
  }
}
