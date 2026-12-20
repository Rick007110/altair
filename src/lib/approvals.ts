import { useSyncExternalStore } from 'react'
import type { FilePreview } from './api'

/*
 * Approval cards (docs/CONTRACT-workspace.md §5). A tool that changes something asks here and
 * waits; the tool card for that call shows the question and answers it.
 */

export type Approval =
  | { kind: 'file'; tool: string; preview: FilePreview }
  | { kind: 'command'; tool: string; command: string; cwd: string; background: boolean }
  /** An MCP tool (docs/CONTRACT-mcp.md): `tool` is the model's name, `args` pretty JSON. */
  | { kind: 'mcp'; tool: string; serverId: string; server: string; toolTitle: string; args: string; readOnly: boolean }

/** `chat`: allow this tool for the rest of the chat (file changes only). */
export type Decision = 'once' | 'chat' | 'deny'

const pending = new Map<string, { info: Approval; resolve: (d: Decision) => void }>()
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

/** Waits for the user. An abort (Stop) counts as a denial. */
export function requestApproval(runId: string, info: Approval, signal: AbortSignal): Promise<Decision> {
  if (signal.aborted) return Promise.resolve('deny')
  return new Promise((resolve) => {
    const done = (d: Decision) => {
      if (!pending.has(runId)) return
      pending.delete(runId)
      signal.removeEventListener('abort', onAbort)
      emit()
      resolve(d)
    }
    const onAbort = () => done('deny')
    signal.addEventListener('abort', onAbort, { once: true })
    pending.set(runId, { info, resolve: done })
    emit()
  })
}

export const decide = (runId: string, d: Decision) => pending.get(runId)?.resolve(d)

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

/** The question waiting on this tool call, if any. */
export const useApproval = (runId: string) => useSyncExternalStore(subscribe, () => pending.get(runId)?.info)

/** True while any card waits (the composer can show it). */
export const useAnyApproval = () => useSyncExternalStore(subscribe, () => pending.size > 0)
