import { useEffect, useSyncExternalStore } from 'react'
import { flushSync } from 'react-dom'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { IS_APP } from './api'
import type { Settings } from './types'

/*
 * Dark or light. `data-theme` on <html> picks the variables in styles.css; index.html sets it before
 * the first paint, from what Rust says in the address (desktop.rs). Whatever draws its colors in
 * JavaScript (charts, diagrams, the background, widgets) reads `getLook()` or `useLook()`.
 */

export type Look = 'dark' | 'light'

/** Kept for this window only, so a reload opens in the same look. */
const KEY = 'altair.look'

const listeners = new Set<() => void>()

export const getLook = (): Look => (typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light' ? 'light' : 'dark')

/** Calls back right after the look changed, before the page is painted. */
export const onLook = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}

export const useLook = () => useSyncExternalStore(onLook, getLook)

function show(look: Look, smooth: boolean) {
  if (look === getLook()) return
  const change = () => {
    document.documentElement.dataset.theme = look
    try {
      sessionStorage.setItem(KEY, look)
    } catch {
      /* only costs a flash on reload */
    }
    // Charts and diagrams must be redrawn in the same frame, or they'd trail the crossfade.
    flushSync(() => listeners.forEach((l) => l()))
  }
  const calm = document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches || Boolean(document.querySelector('.no-fx'))
  // The whole window fades from one look to the other (::view-transition in styles.css).
  if (smooth && !calm && document.startViewTransition) document.startViewTransition(change)
  else change()
}

/** Keeps the window in the chosen theme, and with "Same as Windows" follows Windows live. */
export function useTheme(theme: Settings['theme']) {
  useEffect(() => {
    if (!IS_APP) return
    let live = true
    // At the start this only confirms the look the window already has.
    void invoke<boolean>('set_theme', { theme }).then(
      (light) => live && show(light ? 'light' : 'dark', true),
      () => live && theme !== 'system' && show(theme, true),
    )
    const off = theme === 'system' ? listen<boolean>('windows-theme', (e) => live && show(e.payload ? 'light' : 'dark', true)) : undefined
    return () => {
      live = false
      void off?.then((stop) => stop())
    }
  }, [theme])
}
