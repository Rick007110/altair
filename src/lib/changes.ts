import { call, splitThink, streamChat } from './api'
import { previewFilesChanged } from './autoReload'
import { isClaudeModel } from './providers'
import type { Msg } from './types'

/*
 * Undo per reply, the Changes drawer and git commit (docs/CONTRACT-changes.md).
 * Rust keeps the snapshots (checkpoints.rs) and runs git (git.rs); this is the UI's side.
 */

export interface CheckpointFile {
  path: string
  existed: boolean
  /** Changed again after the reply (by a later reply, the user or a command). */
  changedSince: boolean
  /** Not there now. */
  deleted: boolean
}

export interface CheckpointInfo {
  id: string
  root: string
  undone: boolean
  files: CheckpointFile[]
}

export interface UndoOutcome {
  restored: string[]
  skipped: { path: string; reason: string }[]
}

export interface FileDiffText {
  before: string | null
  after: string | null
  binary: boolean
}

export interface GitStatus {
  repo: boolean
  branch?: string
  dirty: number
  files: { path: string; status: string }[]
}

export const checkpointInfo = (id: string) => call<CheckpointInfo>('checkpoint_info', { id })
/** Files put back: the open preview reloads to show them. */
const reloaded = (r: UndoOutcome) => {
  previewFilesChanged(r.restored)
  return r
}
export const checkpointUndo = (id: string, a: { force?: boolean; only?: string[] } = {}) => call<UndoOutcome>('checkpoint_undo', { id, ...a }).then(reloaded)
export const checkpointRedo = (id: string, force = false) => call<UndoOutcome>('checkpoint_redo', { id, force }).then(reloaded)
export const checkpointDiff = (ids: string[], path: string) => call<FileDiffText>('checkpoint_diff', { ids, path })
export const deleteCheckpoints = (ids: string[]) => (ids.length ? call<void>('delete_checkpoints', { ids }) : Promise.resolve())
export const checkpointsUsage = () => call<{ count: number; bytes: number }>('checkpoints_usage')

export const gitStatus = (root: string) => call<GitStatus>('git_status', { root })
export const gitDiff = (root: string, paths: string[]) => call<{ stat: string; diff: string }>('git_diff', { root, paths })
export const gitCommit = (root: string, paths: string[], message: string) => call<{ output: string; commit: string }>('git_commit', { root, paths, message })

/** 16 hex characters, the id Rust keeps a reply's snapshots under. */
export function newCheckpointId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Every checkpoint id in these messages (for deleting them with the chat). */
export const checkpointIds = (messages: Msg[]) => messages.flatMap((m) => (m.checkpoint ? [m.checkpoint.id] : []))

/** Deletes checkpoints in Rust; errors are ignored (nothing to do about them). */
export function removeCheckpoints(ids: string[]) {
  if (ids.length) void deleteCheckpoints(ids).catch(() => {})
}

/** The replies that changed files, newest first, with the user message that asked for each. */
export function changedReplies(messages: Msg[]): { msg: Msg; ask: string; n: number }[] {
  const out: { msg: Msg; ask: string; n: number }[] = []
  let ask = ''
  let n = 0
  for (const m of messages) {
    if (m.role === 'user') {
      ask = m.content.trim() || (m.recording ? 'Screen recording' : m.attachments?.length ? 'Attachments' : '')
      continue
    }
    n++
    if (m.checkpoint?.files.length) out.push({ msg: m, ask, n })
  }
  return out.reverse()
}

/** Every file the chat changed (as Rust names them), first change first. */
export function changedFiles(messages: Msg[]): string[] {
  const seen = new Set<string>()
  for (const m of messages) for (const f of m.checkpoint?.files ?? []) seen.add(f)
  return [...seen]
}

/** True when the chat ran a command (those changes aren't tracked). */
export const ranCommands = (messages: Msg[]) =>
  messages.some((m) => m.rounds?.some((r) => r.tools.some((t) => t.name === 'run_command' && (t.status === 'done' || t.status === 'error'))))

/** The diff the commit message request sends: the stat plus up to ~4 KB of diff. */
const COMMIT_DIFF = 4 * 1024

/**
 * One short request to the chat's model for a one-line commit message. Resolves '' when it
 * fails or says nothing usable; the field then stays empty.
 */
export async function suggestCommitMessage(model: string, stat: string, diff: string, signal?: AbortSignal): Promise<string> {
  if (!model) return ''
  const body = `${stat.trim()}\n\n${diff.length > COMMIT_DIFF ? diff.slice(0, COMMIT_DIFF) + '\n[…]' : diff}`.trim()
  try {
    const { text } = await streamChat({
      model,
      temperature: 0.2,
      effort: isClaudeModel(model) ? 'low' : undefined,
      maxTokens: 1200,
      signal,
      messages: [
        {
          role: 'system',
          content:
            'Write a one-line commit message for these changes. Reply with only the message: imperative mood, at most 72 characters, no quotes, no trailing period.',
        },
        { role: 'user', content: body || '(no diff available)' },
      ],
    })
    return cleanMessage(splitThink(text).answer)
  } catch {
    return ''
  }
}

/** The first real line of what the model wrote, without quotes or code fences. */
export function cleanMessage(raw: string): string {
  const line =
    raw
      .replace(/```[a-z]*\n?/gi, '')
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l) ?? ''
  return line
    .replace(/^(commit message:\s*)/i, '')
    .replace(/^["'`“”]+|["'`“”]+$/g, '')
    .replace(/\.$/, '')
    .trim()
    .slice(0, 200)
}
