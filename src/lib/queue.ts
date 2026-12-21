import type { Chat, Msg } from './types'

/*
 * The message queue: what the user sends while a reply runs waits in its own chat
 * (`Chat.queue`) and goes in at the next good moment, one message at a time.
 *
 * - Between tool rounds: `run()` in App.tsx ends the reply once all tools of a round are done and
 *   the chat has a message ready. That message is marked `during`, and the model is told to take
 *   it into account and then finish its work.
 * - Otherwise when the reply has ended by itself.
 *
 * Which queues go on by themselves is kept in memory only (`flowing` in App.tsx): Stop, an error
 * or a restart puts a queue on hold until the user sends it.
 */

/** Everything a chat keeps files for: its messages and the ones that still wait. */
export const allMessages = (c: Chat): Msg[] => (c.queue?.length ? [...c.messages, ...c.queue] : c.messages)

/** The chat whose first queued message was sent first. */
export const oldestFirst = (chats: Chat[]): Chat | undefined =>
  chats.reduce<Chat | undefined>((a, b) => (a && a.queue![0].createdAt <= b.queue![0].createdAt ? a : b), undefined)

/** Before the text of a message that went in between tool rounds (only the model reads it). */
export const SENT_DURING =
  '[The user sent this while you were in the middle of the work above. That work is not finished: only the steps with a tool result above are done. Take this message into account, then carry out the steps that are left, with your tools, and finish the work, unless this message says otherwise.]'

/** Stands where a reply without an answer was, so that a user message never follows another one. */
export const READ_ON = 'I am not finished: there are still steps to do. I read your new message first, then I go on.'
export const NO_REPLY = '(This reply ended before it was finished.)'

/** A queued message's files, picks, recording and skill in a few words each. */
export function extras(m: Msg): { kind: 'skill' | 'file' | 'pick' | 'recording'; text: string; title?: string }[] {
  const files = m.attachments ?? []
  const picks = m.picks?.length ?? 0
  return [
    ...(m.skill ? [{ kind: 'skill' as const, text: m.skill, title: `Sent with the skill “${m.skill}”` }] : []),
    ...(files.length ? [{ kind: 'file' as const, text: files.length === 1 ? files[0].name : `${files.length} files`, title: files.map((f) => f.name).join('\n') }] : []),
    ...(picks ? [{ kind: 'pick' as const, text: `${picks} picked ${picks === 1 ? 'element' : 'elements'}` }] : []),
    ...(m.recording ? [{ kind: 'recording' as const, text: 'Screen recording' }] : []),
  ]
}
