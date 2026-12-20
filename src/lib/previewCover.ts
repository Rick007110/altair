import { useLayoutEffect, useSyncExternalStore } from 'react'

/*
 * "Something covers the preview." The preview is a native child webview that sits above all
 * HTML, so anything drawn over its area (a dialog, a menu, the drop overlay, the lightbox)
 * would end up underneath it. Such things register here while they're up; the preview
 * panel hides the webview while at least one is registered.
 */

let count = 0
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

/** Registers one cover; call the returned function to take it away again (safe to call twice). */
export function coverPreview(): () => void {
  count++
  emit()
  let done = false
  return () => {
    if (done) return
    done = true
    count--
    emit()
  }
}

export const isPreviewCovered = () => count > 0

export function subscribeCover(fn: () => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/**
 * Covers the preview while `active`. `releaseDelay` (ms) keeps it covered a little longer,
 * for things that animate out over the preview's area.
 */
export function useCoverPreview(active: boolean, releaseDelay = 0) {
  // A layout effect, so the webview is told to hide before the overlay's first frame shows.
  useLayoutEffect(() => {
    if (!active) return
    const release = coverPreview()
    return () => {
      if (releaseDelay > 0) window.setTimeout(release, releaseDelay)
      else release()
    }
  }, [active, releaseDelay])
}

export const usePreviewCovered = () => useSyncExternalStore(subscribeCover, isPreviewCovered)
