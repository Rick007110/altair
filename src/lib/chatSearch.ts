import type { Chat, Msg } from './types'

/**
 * Search across all chats: title and message text, ignoring case and accents. Only text is
 * searched (never image or attachment data). Each chat's folded text is cached by the chat object,
 * and chats are replaced (not changed) on every update, so only changed chats are folded again.
 */

export interface Snippet {
  before: string
  match: string
  after: string
}

export interface ChatHit {
  chatId: string
  /** The first message that matches (none when only the title does). */
  msgId?: string
  /** A line around the first hit in a message, or the title's hit. */
  snippet: Snippet
  inTitle: boolean
}

const ASCII = /^[\x00-\x7f]*$/
const MARKS = /\p{M}/gu

/** Lower case, accents removed. Keeps the length the same for ordinary text (NFC in, NFC out). */
export function fold(text: string): string {
  if (ASCII.test(text)) return text.toLowerCase()
  return text.normalize('NFD').replace(MARKS, '').toLowerCase()
}

/**
 * Folds `text` one character at a time, with each folded unit's index in `text`: exact even when
 * folding changes the length (`İ`, ligatures). Only used for the one message a snippet comes from.
 */
function foldMapped(text: string): { folded: string; at: number[] } {
  if (ASCII.test(text)) return { folded: text.toLowerCase(), at: Array.from(text, (_, i) => i) }
  let folded = ''
  const at: number[] = []
  let i = 0
  for (const ch of text) {
    const f = ch.normalize('NFD').replace(MARKS, '').toLowerCase()
    folded += f
    for (let k = 0; k < f.length; k++) at.push(i)
    i += ch.length
  }
  return { folded, at }
}

/** The searchable text of a message: what was said, not thinking, tool data or files. */
export function messageText(m: Msg): string {
  const parts: string[] = []
  if (m.rounds) for (const r of m.rounds) if (r.content) parts.push(r.content)
  let content = m.content || ''
  // A <think> block is thinking, not the answer.
  const t = content.trimStart()
  if (t.startsWith('<think>')) {
    const end = t.indexOf('</think>')
    content = end === -1 ? '' : t.slice(end + 8)
  }
  if (content) parts.push(content)
  if (m.recording?.transcript) parts.push(m.recording.transcript)
  return parts.join('\n')
}

type Folded = { title: string; msgs: string[] }
const index = new WeakMap<Chat, Folded>()

function folded(chat: Chat): Folded {
  let f = index.get(chat)
  if (!f) {
    f = { title: fold(chat.title), msgs: chat.messages.map((m) => fold(messageText(m))) }
    index.set(chat, f)
  }
  return f
}

const squash = (s: string) => s.replace(/\s+/g, ' ')

/** A one-line snippet around `[start, end)` of `text`. */
export function snippetAt(text: string, start: number, end: number, before = 16, total = 110): Snippet {
  let from = Math.max(0, start - before)
  // Start at a word boundary when one is near.
  if (from > 0) {
    const space = text.indexOf(' ', from)
    if (space >= 0 && space < start - 1) from = space + 1
  }
  const to = Math.min(text.length, Math.max(end, from + total))
  return {
    before: (from > 0 ? '…' : '') + squash(text.slice(from, start)).trimStart(),
    match: squash(text.slice(start, end)),
    after: squash(text.slice(end, to)).trimEnd() + (to < text.length ? '…' : ''),
  }
}

/** Where `q` (folded) first occurs in `text`, as indexes into the original text. */
function locate(text: string, q: string): [number, number] | null {
  const { folded, at } = foldMapped(text)
  const i = folded.indexOf(q)
  if (i < 0) return null
  const start = at[i]
  const last = at[i + q.length - 1]
  // Through the whole last character (a surrogate pair is two units).
  const end = last + (text.codePointAt(last)! > 0xffff ? 2 : 1)
  return [start, end]
}

/** Chats whose title or text contains `query`, in the order given. */
export function searchChats(chats: Chat[], query: string, limit = 500): ChatHit[] {
  const q = fold(query.trim())
  if (!q) return []
  const hits: ChatHit[] = []
  for (const chat of chats) {
    const f = folded(chat)
    const inTitle = f.title.includes(q)
    const mi = f.msgs.findIndex((m) => m.includes(q))
    if (!inTitle && mi < 0) continue
    let snippet: Snippet | null = null
    if (mi >= 0) {
      const text = messageText(chat.messages[mi])
      const span = locate(text, q)
      if (span) snippet = snippetAt(text, span[0], span[1])
    }
    if (!snippet) {
      const span = locate(chat.title, q)
      snippet = span ? snippetAt(chat.title, span[0], span[1]) : { before: chat.title, match: '', after: '' }
    }
    hits.push({ chatId: chat.id, msgId: mi >= 0 ? chat.messages[mi].id : undefined, snippet, inTitle })
    if (hits.length >= limit) break
  }
  return hits
}
