import { useSyncExternalStore } from 'react'

/*
 * Saved prompts: texts to use again. Picking one fills the message box and never sends.
 * `{words in braces}` are blanks: they get selected one by one to type over.
 */

export interface SavedPrompt {
  id: string
  name: string
  text: string
  createdAt: number
  updatedAt: number
}

export const PROMPTS_KEY = 'harness.prompts'
export const PROMPT_NAME_MAX = 60
export const PROMPT_TEXT_MAX = 20_000
const MAX_PROMPTS = 200

const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36)

function load(): SavedPrompt[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(PROMPTS_KEY) ?? '[]')
    if (!Array.isArray(raw)) return []
    return raw
      .filter((p): p is SavedPrompt => Boolean(p) && typeof p.id === 'string' && typeof p.name === 'string' && typeof p.text === 'string')
      .map((p) => ({ ...p, createdAt: Number(p.createdAt) || 0, updatedAt: Number(p.updatedAt) || 0 }))
  } catch {
    return []
  }
}

let prompts = load()
const listeners = new Set<() => void>()

/** Saves the list; false when the browser storage is full. */
function commit(next: SavedPrompt[]): boolean {
  try {
    localStorage.setItem(PROMPTS_KEY, JSON.stringify(next))
  } catch {
    return false
  }
  prompts = next
  listeners.forEach((l) => l())
  return true
}

// Restoring a backup (or another window) changed the prompts.
if (typeof window !== 'undefined')
  window.addEventListener('storage', (e) => {
    if (e.key !== PROMPTS_KEY) return
    prompts = load()
    listeners.forEach((l) => l())
  })

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

export const usePrompts = () => useSyncExternalStore(subscribe, () => prompts)

/** Adds a prompt, or changes the one with `id`. Returns what went wrong, if anything. */
export function savePrompt(p: { id?: string; name: string; text: string }): string | undefined {
  const text = p.text.trim()
  const name = p.name.trim().replace(/\s+/g, ' ').slice(0, PROMPT_NAME_MAX)
  if (!name) return 'Give it a name.'
  if (!text) return 'There is no text to save.'
  if (text.length > PROMPT_TEXT_MAX) return `That's too long: a prompt can be at most ${PROMPT_TEXT_MAX.toLocaleString('en')} characters.`
  if (prompts.some((x) => x.id !== p.id && x.name.toLowerCase() === name.toLowerCase())) return 'You already have a prompt with that name.'
  const now = Date.now()
  const old = prompts.find((x) => x.id === p.id)
  if (!old && prompts.length >= MAX_PROMPTS) return `You have ${MAX_PROMPTS} prompts, the most Altair keeps. Delete one first.`
  const next = old ? prompts.map((x) => (x === old ? { ...x, name, text, updatedAt: now } : x)) : [{ id: uid(), name, text, createdAt: now, updatedAt: now }, ...prompts]
  return commit(next) ? undefined : "Couldn't save: Altair's storage is full. Delete some old chats first."
}

export const deletePrompt = (id: string) => commit(prompts.filter((p) => p.id !== id))

/** The prompts that match what's typed after "/", best first. */
export function matchPrompts(list: SavedPrompt[], query: string): SavedPrompt[] {
  const q = query.toLowerCase().replace(/[-_]+/g, ' ').trim()
  if (!q) return list
  return list
    .map((p) => {
      const name = p.name.toLowerCase().replace(/[-_]+/g, ' ')
      return { p, score: name.startsWith(q) ? 3 : name.includes(q) ? 2 : p.text.toLowerCase().includes(q) ? 1 : 0 }
    })
    .filter((x) => x.score)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.p)
}

/** A name to start from: the first words of the text. */
export function suggestName(text: string): string {
  const line = text.trim().split('\n')[0].replace(/\s+/g, ' ')
  if (line.length <= 40) return line.replace(/[.:,;]+$/, '')
  return line.slice(0, 40).replace(/\s+\S*$/, '') + '…'
}

/** The first `{blank}` at or after `from` (then from the start), as a range to select. */
export function nextBlank(text: string, from = 0): [number, number] | null {
  const all = [...text.matchAll(/\{[^{}\n]{1,60}\}/g)].map((m): [number, number] => [m.index, m.index + m[0].length])
  return all.find(([a]) => a >= from) ?? all[0] ?? null
}
