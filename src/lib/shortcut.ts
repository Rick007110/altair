import { useEffect, useRef, useSyncExternalStore } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { IS_APP } from './api'

/*
 * The shortcut that brings Altair up from anywhere. Rust registers it with Windows and does the
 * work (desktop.rs); this turns key presses into its text form and remembers whether it's free.
 * Saved as modifiers plus a key code: "Ctrl+Shift+Space", "Alt+KeyK".
 */

/** off: none set. taken: another program has it. */
export type ShortcutState = 'off' | 'on' | 'taken'

let state: ShortcutState = 'off'
const listeners = new Set<() => void>()
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => void listeners.delete(l)
}
export const useShortcutState = () => useSyncExternalStore(subscribe, () => state)

/** Registers `shortcut` ("" for none). Requests run one after another, so the last one counts. */
let queue: Promise<unknown> = Promise.resolve()
export function registerShortcut(shortcut: string): Promise<ShortcutState> {
  const next = queue.then(async () => {
    try {
      if (IS_APP) await invoke('set_shortcut', { shortcut })
      state = shortcut ? 'on' : 'off'
    } catch {
      state = 'taken'
    }
    listeners.forEach((l) => l())
    return state
  })
  queue = next
  return next
}

/** Registers the saved shortcut at the start; `onSummon` runs each time it brings Altair up. */
export function useShortcut(shortcut: string, onSummon: () => void) {
  const latest = useRef(onSummon)
  latest.current = onSummon
  useEffect(() => void registerShortcut(shortcut), [shortcut])
  useEffect(() => {
    if (!IS_APP) return
    const off = listen('summoned', () => latest.current())
    return () => void off.then((stop) => stop())
  }, [])
}

/* ---------- Recording ---------- */

const MODIFIER_KEYS = ['Control', 'Shift', 'Alt', 'AltGraph', 'Meta']

/** Key codes Rust can register, apart from letters, digits, F1–F24 and the number pad. */
const OTHER_KEYS =
  /^(Space|Backquote|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash|Insert|Delete|Home|End|PageUp|PageDown|Arrow(Up|Down|Left|Right)|Enter|Tab|Backspace|Pause|PrintScreen|ScrollLock)$/

export const heldModifiers = (e: Pick<KeyboardEvent, 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>) => [
  ...(e.ctrlKey ? ['Ctrl'] : []),
  ...(e.altKey ? ['Alt'] : []),
  ...(e.shiftKey ? ['Shift'] : []),
  ...(e.metaKey ? ['Super'] : []),
]

/** A key press as a shortcut, a reason why it can't be one, or null while only modifiers are down. */
export function readShortcut(e: KeyboardEvent): { shortcut: string } | { problem: string } | null {
  if (MODIFIER_KEYS.includes(e.key)) return null
  const mods = heldModifiers(e)
  const plain = /^(Key[A-Z]|Digit\d)$/.test(e.code)
  const fn = /^F\d{1,2}$/.test(e.code)
  if (!plain && !fn && !/^Numpad\w+$/.test(e.code) && !OTHER_KEYS.test(e.code)) return { problem: 'That key can’t be used. Try a letter, a digit or Space.' }
  if (!mods.some((m) => m !== 'Shift')) return { problem: 'Hold Ctrl, Alt or the Windows key together with another key.' }
  // Ctrl+C and friends would stop working in every other program.
  if (mods.join() === 'Ctrl' && !fn) return { problem: 'Other programs need that one. Add Shift or Alt to it.' }
  if (mods.join() === 'Alt' && (e.code === 'F4' || e.code === 'Tab' || e.code === 'Space')) return { problem: 'Windows uses that one itself.' }
  return { shortcut: [...mods, e.code].join('+') }
}

const NAMES: Record<string, string> = {
  Super: 'Win',
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  PageUp: 'Page Up',
  PageDown: 'Page Down',
}

/** "Ctrl+Alt+KeyK" → ["Ctrl", "Alt", "K"], one keycap each. */
export const keycaps = (shortcut: string) =>
  shortcut
    .split('+')
    .filter(Boolean)
    .map((k) => NAMES[k] ?? k.replace(/^(Key|Digit)/, '').replace(/^Numpad/, 'Num '))
