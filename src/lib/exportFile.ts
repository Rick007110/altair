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
