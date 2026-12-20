import { invoke } from '@tauri-apps/api/core'
import { ApiError } from './api'

/**
 * Project instructions: ALTAIR.md, AGENTS.md, CLAUDE.md or .github/copilot-instructions.md in
 * the workspace root (Rust finds and reads it, `src-tauri/src/project.rs`).
 */
export interface InstructionsInfo {
  /** Path relative to the root, or null when the folder has none. */
  file: string | null
  stamp: string | null
  text: string | null
  truncated: boolean
  unchanged: boolean
}

/** In light mode (a model on the user's own PC) at most this much goes in. */
export const LIGHT_MAX = 4 * 1024

async function call<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args)
  } catch (e: any) {
    if (e && typeof e === 'object' && 'message' in e) throw new ApiError(e.message, e.status ?? 500)
    throw new ApiError(String(e), 500)
  }
}

type Cached = { file: string | null; stamp: string | null; text: string }
const cache = new Map<string, Cached>()
const listeners = new Set<() => void>()

/** Called when a folder's instructions file was found, changed or went away. */
export function onInstructionsChange(fn: () => void) {
  listeners.add(fn)
  return () => void listeners.delete(fn)
}

/**
 * The folder's instructions, read again only when the file changed (Rust compares its size and
 * modified time with the stamp we have). Errors (folder gone, not allowed) count as none.
 */
export async function loadInstructions(root: string): Promise<Cached> {
  const had = cache.get(root)
  try {
    const got = await call<InstructionsInfo>('project_instructions', { root, known: had?.stamp ?? null })
    const next: Cached = got.unchanged && had ? had : { file: got.file, stamp: got.stamp, text: got.text ?? '' }
    cache.set(root, next)
    if (!had || had.file !== next.file || had.stamp !== next.stamp) listeners.forEach((l) => l())
    return next
  } catch (e) {
    if (!(e instanceof ApiError)) throw e
    return { file: null, stamp: null, text: '' }
  }
}

/** The file name the chip shows, from the cache (call {@link loadInstructions} first). */
export const cachedInstructionsFile = (root: string) => cache.get(root)?.file ?? null

/** HTML comments (the template's hints) aren't instructions. */
const stripComments = (text: string) => text.replace(/<!--[\s\S]*?-->/g, '').replace(/\n{3,}/g, '\n\n').trim()

/** Cuts `text` to `max` UTF-16 units (roughly bytes for plain text), at a line break when near. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text
  let end = max
  const nl = text.lastIndexOf('\n', end)
  if (nl >= max * 0.75) end = nl
  return `${text.slice(0, end).trimEnd()}\n\n[The file goes on; only its first ${Math.round(max / 1024)} KB is included.]`
}

/** The system message for a file's text, or null when there's nothing in it but a heading. */
export function instructionsMessage(file: string, raw: string, light: boolean): string | null {
  const text = stripComments(raw)
  if (!text || /^#[^\n]*$/.test(text)) return null
  const body = light ? cutText(text, LIGHT_MAX) : text
  return `Project instructions from ${file} (written by the user for this folder; follow them):\n\n${body}`
}

/** The system message for the workspace's instructions, if it has any. Checked before each reply. */
export async function projectInstructions(root: string, light: boolean): Promise<string | null> {
  const got = await loadInstructions(root)
  return got.file ? instructionsMessage(got.file, got.text, light) : null
}

export const openInstructions = (root: string) => call<void>('open_instructions', { root })

export async function createInstructions(root: string) {
  const file = await call<string>('create_instructions', { root })
  await loadInstructions(root)
  return file
}
