import { invoke } from '@tauri-apps/api/core'
import { ApiError } from './api'

/**
 * Shows the save dialog (in Rust) and writes `markdown` to the file the user picks there. The
 * webview never passes a path. Resolves with the path written, or null when cancelled.
 */
export async function exportMarkdownFile(title: string, markdown: string): Promise<string | null> {
  try {
    return await invoke<string | null>('export_markdown', { title, text: markdown })
  } catch (e: any) {
    if (e && typeof e === 'object' && 'message' in e) throw new ApiError(e.message, e.status ?? 500)
    throw new ApiError(String(e), 500)
  }
}

/** Listeners told where a download was saved (App shows a toast). */
const savedListeners = new Set<(path: string) => void>()
export const onFileSaved = (l: (path: string) => void) => {
  savedListeners.add(l)
  return () => {
    savedListeners.delete(l)
  }
}

/**
 * Saves a file the chat offers (a diagram, a widget, a skill). Altair's window ignores the
 * browser's download links, so Rust shows the save dialog, opened in Downloads with `name`
 * filled in, and writes the file. Resolves with the path, or null when cancelled.
 */
export async function saveFile(name: string, data: Blob | string, type = 'text/plain;charset=utf-8'): Promise<string | null> {
  const blob = typeof data === 'string' ? new Blob([data], { type }) : data
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  try {
    const path = await invoke<string | null>('save_download', { name, data: btoa(bin) })
    if (path) savedListeners.forEach((l) => l(path))
    return path
  } catch (e: any) {
    if (e && typeof e === 'object' && 'message' in e) throw new ApiError(e.message, e.status ?? 500)
    throw new ApiError(String(e), 500)
  }
}
