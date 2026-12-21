import { useEffect, useRef } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { IS_APP } from './api'
import { NEW_TITLE, type Settings } from './types'

/*
 * Windows notifications, for when Altair isn't the window in front (Rust checks that, desktop.rs).
 * They say what happened and in which chat, never what was said. One per chat at a time: a newer
 * one replaces the older. A click brings Altair up with the chat open (see `useNotificationClicks`).
 */

type Kind = 'done' | 'failed' | 'approval'
type Switches = Pick<Settings, 'notifyDone' | 'notifyApproval'>

const send = (kind: Kind, chat: string, reply: string, title: string) => {
  if (!IS_APP) return
  // Windows may refuse (notifications off, focus assist): nothing to tell the user about.
  void invoke('notify', { kind, chat, reply, title: title === NEW_TITLE ? 'New chat' : title }).catch(() => {})
}

/** How long a finished reply waits: a first reply gets its chat's name, and a follow-up may start. */
const SETTLE_MS = 1200
const TITLE_MS = 5000

export interface ReplyEnd {
  chatId: string
  msgId: string
  /** Stopped by the user: they know, so nothing is shown. */
  stopped: boolean
  failed: boolean
  settings: Switches
  /** The chat's title now, or undefined when it's gone. Read again while a new chat gets its name. */
  title: () => string | undefined
  /** Whether this chat is answering again (an automatic follow-up): its own end will say so. */
  busy: () => boolean
}

/** `run()` calls this at its end, once per reply. */
export async function notifyReplyEnd(end: ReplyEnd) {
  if (end.stopped || !end.settings.notifyDone) return
  const started = Date.now()
  await new Promise((r) => window.setTimeout(r, SETTLE_MS))
  while (end.title() === NEW_TITLE && !end.busy() && Date.now() - started < TITLE_MS) await new Promise((r) => window.setTimeout(r, 200))
  const title = end.title()
  if (title === undefined || end.busy()) return
  send(end.failed ? 'failed' : 'done', end.chatId, end.msgId, title)
}

/** Called for every approval card. A reply with several gives one notification, until the user has been back in Altair. */
export function notifyApproval(ask: { chatId: string; msgId: string; settings: Switches; title: string | undefined }) {
  if (ask.settings.notifyApproval && ask.title !== undefined) send('approval', ask.chatId, ask.msgId, ask.title)
}

/** `open` gets the chat of a notification the user clicked; Altair is already in front by then. */
export function useNotificationClicks(open: (chatId: string) => void) {
  const latest = useRef(open)
  latest.current = open
  useEffect(() => {
    if (!IS_APP) return
    const off = listen<string>('open-chat', (e) => latest.current(e.payload))
    return () => void off.then((stop) => stop())
  }, [])
}
