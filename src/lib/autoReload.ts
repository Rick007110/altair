import { previewConsole, previewNav, previewRefresh } from './api'
import { getPreviewLive, waitForPreview } from './preview'

/**
 * Updates the open preview after files change (the AI's file tools, Undo and Redo), so the page
 * shows the new version:
 * - a dev server with live reload / HMR updates the page itself: that is left alone;
 * - only stylesheets changed: they are swapped in place (no reload, scroll and state stay);
 * - only HTML changed: the page is patched with what changed in the file (no reload), unless its
 *   scripts changed;
 * - anything else (JavaScript, images, data…): the page reloads.
 * Preview tools wait for a pending update (`previewSettled`), so a screenshot right after an
 * edit shows the edited page.
 */

const KEY = 'harness.autoReload'
export const autoReloadOn = () => localStorage.getItem(KEY) !== '0'
export const setAutoReload = (on: boolean) => {
  try {
    localStorage.setItem(KEY, on ? '1' : '0')
  } catch {
    /* storage full: keep the default */
  }
}

/** Live reload and HMR clients announce their updates in the console. */
export const HMR = /\[vite\]|\[hmr\]|hot update|hot-update|fast refresh|\[webpack|\[wds\]|livereload|\[next\]|\[astro\]/i

let timer = 0
let pending: Promise<void> | null = null
let finish: (() => void) | null = null
let paths = new Set<string>()
let cursor: Promise<number> | null = null

export function previewFilesChanged(changed: string[]) {
  const s = getPreviewLive()
  if (!autoReloadOn() || !s.open || !s.url || !changed.length) return
  if (!pending) {
    pending = new Promise((r) => (finish = r))
    // Where the console stands now: later lines are the page's reaction to the change.
    cursor = previewConsole().then((c) => c.cursor, () => -1)
  }
  for (const p of changed) paths.add(p.replace(/\\/g, '/'))
  window.clearTimeout(timer)
  // Several writes in a row (one reply editing three files) give one update.
  timer = window.setTimeout(() => void update(), 300)
}

const ext = (p: string) => p.slice(p.lastIndexOf('.') + 1).toLowerCase()

async function updatedItself(since: number) {
  const until = Date.now() + 900
  while (Date.now() < until) {
    if (getPreviewLive().loading) return true
    if (since >= 0) {
      const page = await previewConsole(since).catch(() => null)
      if (page?.entries.some((e) => HMR.test(e.text))) return true
    }
    await new Promise((r) => window.setTimeout(r, 150))
  }
  return getPreviewLive().loading
}

async function reload() {
  await previewNav({ action: 'reload' }).catch(() => {})
  await waitForPreview((s) => s.loading, 1000)
}

async function update() {
  const done = finish
  const files = [...paths]
  paths = new Set()
  const since = (await cursor) ?? -1
  try {
    if (!getPreviewLive().open) return
    if (await updatedItself(since)) return
    const kinds = new Set(files.map(ext))
    const only = (...e: string[]) => [...kinds].every((k) => e.includes(k))
    if (only('css')) {
      const swapped = await previewRefresh('css', files).catch(() => 0)
      if (!swapped) await reload()
    } else if (only('html', 'htm')) {
      const r = await previewRefresh('html').catch(() => 'reload')
      if (r === 'reload') await reload()
    } else if (only('css', 'html', 'htm')) {
      const r = await previewRefresh('html').catch(() => 'reload')
      if (r === 'reload') await reload()
      else await previewRefresh('css', files.filter((f) => ext(f) === 'css')).catch(() => 0)
    } else await reload()
  } finally {
    await waitForPreview((s) => !s.loading, 15_000)
    pending = null
    finish = null
    cursor = null
    done?.()
  }
}

/** Resolves once an update started by a file change has finished (at once when there is none). */
export const previewSettled = () => pending ?? Promise.resolve()
