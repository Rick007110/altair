import { deleteRecordings } from './api'
import { attachmentIds, recordingIds, removeAttachments } from './attachments'
import { checkpointIds, removeCheckpoints } from './changes'
import { allMessages } from './queue'
import { forgetClips } from './recording'
import { uid, type Chat, type ChatSummary, type Msg } from './types'

/*
 * Branches, and the files chats share because of them (docs/CONTRACT-v070.md §2). A branch
 * copies the messages, not their files: attachments, recordings and undo points are named by
 * id, so both chats point at the same ones. A file goes only when no chat names it any more.
 */

/** The files, recordings and undo points `gone` had and none of `left` uses are deleted. */
export function releaseFiles(gone: Msg[], left: Chat[]) {
  const unused = (idsOf: (m: Msg[]) => string[]) => {
    const used = new Set(left.flatMap((c) => idsOf(allMessages(c))))
    return [...new Set(idsOf(gone))].filter((id) => id && !used.has(id))
  }
  removeAttachments(unused(attachmentIds))
  removeCheckpoints(unused(checkpointIds))
  const clips = unused(recordingIds)
  if (!clips.length) return
  forgetClips(clips)
  void deleteRecordings(clips).catch(() => {})
}

/** The summary, if the last message it covers is still in `messages`; otherwise it's out of date. */
export const keepSummary = (summary: ChatSummary | undefined, messages: Msg[]) =>
  summary && messages.some((m) => m.id === summary.upTo) ? summary : undefined

/** Copies of `messages` with new ids, and the summary pointing at them (when it still holds). */
function copyMessages(messages: Msg[], summary?: ChatSummary) {
  const kept = keepSummary(summary, messages)
  let upTo = ''
  const copies = messages.map((m) => {
    const id = uid()
    if (kept && m.id === kept.upTo) upTo = id
    return { ...m, id }
  })
  return { messages: copies, summary: kept && upTo ? { ...kept, upTo } : undefined }
}

/**
 * A new chat with the first `count` messages of `chat`. "Allow for this chat" isn't copied: it
 * was given for that chat only. Neither are messages that still wait in the queue.
 */
export function branchChat(chat: Chat, count: number): Chat {
  const now = Date.now()
  const { messages, summary } = copyMessages(chat.messages.slice(0, count), chat.summary)
  // Editing the first message leaves nothing shared: point at where the chats part.
  const shared = chat.messages[Math.max(0, count - 1)]
  return {
    id: uid(),
    title: chat.title,
    messages,
    createdAt: now,
    updatedAt: now,
    workspace: chat.workspace,
    ...(chat.preview ? { preview: chat.preview } : {}),
    ...(summary ? { summary } : {}),
    branch: { chatId: chat.id, msgId: shared?.id ?? '', title: chat.title },
  }
}

/** What resending an edited message takes with it: the messages after it, and files they changed. */
export function editImpact(messages: Msg[], msgId: string): { removed: number; files: number } {
  const at = messages.findIndex((m) => m.id === msgId)
  const after = at < 0 ? [] : messages.slice(at + 1)
  const files = new Set(after.flatMap((m) => (m.checkpoint && !m.checkpoint.undone ? m.checkpoint.files : [])))
  return { removed: after.length, files: files.size }
}
