import { call, deleteAttachments, deleteRecordings } from './api'
import { attachmentIds, recordingIds } from './attachments'
import { releaseFiles } from './branch'
import { checkpointIds } from './changes'
import { checkChat } from './chatShape'
import { allMessages } from './queue'
import { STORAGE_KEY as SKILLS_KEY, STORE_MAX_BYTES, bodyProblem, byteSize, descriptionProblem, nameProblem, uniqueName, type Skill } from './skills'
import { CHATS_KEY, SETTINGS_KEY, asSettings, defaultSettings, settleChats } from './storage'
import type { Chat, Settings } from './types'

/*
 * Backup and restore (docs/CONTRACT-v070.md §2). Rust writes and reads the zip (backup.rs);
 * this side decides what goes in and how it comes back. Nothing here ever holds a key: those
 * live in Windows Credential Manager, and only the settings named in `defaultSettings` go in.
 *
 * Restoring adds to what's there. A chat both sides have is kept once, the newer one. The steps
 * are ordered so that a failure changes nothing: check the file, check that it all fits in the
 * app's storage, unpack the files (all or none), and only then save.
 */

/** Saved prompts, written by lib/prompts.ts. */
const PROMPTS_KEY = 'harness.prompts'

/** Small switches kept outside the settings, with what they may hold. */
const PREFS: Record<string, RegExp> = {
  'harness.autoReload': /^[01]$/,
  'harness.sidebarGroup': /^[01]$/,
  'harness.preview.rulers': /^[01]$/,
  'harness.recording.captions': /^[01]$/,
  'harness.recording.mode': /^(silent|voice)$/,
}

const readJson = (key: string): unknown => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

/* ---------- saving ---------- */

export interface SavedBackup {
  path: string
  bytes: number
  attachments: number
  recordings: number
  missing: number
}

/** Asks where, then writes the backup. Null when cancelled. */
export async function saveBackup(chats: Chat[], settings: Settings): Promise<SavedBackup | null> {
  const messages = chats.flatMap(allMessages)
  const data = {
    settings: Object.fromEntries(Object.keys(defaultSettings).map((k) => [k, settings[k as keyof Settings]])),
    skills: readJson(SKILLS_KEY) ?? [],
    prompts: readJson(PROMPTS_KEY),
    prefs: Object.fromEntries(Object.keys(PREFS).flatMap((k) => (localStorage.getItem(k) === null ? [] : [[k, localStorage.getItem(k)]]))),
  }
  const day = new Date()
  const date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
  return call<SavedBackup | null>('backup_save', {
    name: `Altair backup ${date}`,
    chats: JSON.stringify(settleChats(chats)),
    data: JSON.stringify(data),
    attachments: attachmentIds(messages),
    recordings: recordingIds(messages),
  })
}

/* ---------- opening ---------- */

export interface OpenBackup {
  token: string
  name: string
  bytes: number
  createdAt: number
  app: string
  chats: Chat[]
  /** Chats in the file that can't be read; they're skipped. */
  damaged: number
  attachments: number
  recordings: number
  settings: Settings | null
  prefs: Record<string, string>
  skills: Skill[]
  prompts: unknown[]
  servers: { name: string; known: boolean }[]
}

interface RawBackup {
  token: string
  name: string
  bytes: number
  manifest: { app: string; createdAt: number }
  chats: string
  data: string
  servers: { name: string; known: boolean }[]
  attachments: string[]
  recordings: string[]
}

function checkSkill(v: unknown): Skill | null {
  if (!isRecord(v)) return null
  const { id, name, description, body } = v
  if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id) || typeof name !== 'string' || typeof description !== 'string' || typeof body !== 'string') return null
  if (nameProblem(name) || descriptionProblem(description) || bodyProblem(body)) return null
  return {
    id,
    name,
    description,
    body,
    source: v.source === 'gallery' || v.source === 'upload' ? v.source : 'written',
    ...(typeof v.galleryId === 'string' ? { galleryId: v.galleryId } : {}),
    enabled: v.enabled !== false,
    createdAt: Number(v.createdAt) || Date.now(),
    updatedAt: Number(v.updatedAt) || 0,
  }
}

/** Asks for the file and reads what's in it. Nothing changes yet. Null when cancelled. */
export async function openBackup(): Promise<OpenBackup | null> {
  const raw = await call<RawBackup | null>('backup_open')
  if (!raw) return null
  const damagedFile = () => new Error('This backup is damaged. Nothing was restored.')
  const list: unknown = JSON.parse(raw.chats)
  const data: unknown = JSON.parse(raw.data)
  if (!Array.isArray(list) || !isRecord(data)) throw damagedFile()
  const byId = new Map<string, Chat>()
  let damaged = 0
  for (const item of list) {
    const chat = checkChat(item)
    if (!chat) damaged++
    else if ((byId.get(chat.id)?.updatedAt ?? -1) < chat.updatedAt) byId.set(chat.id, chat)
  }
  const prefs = isRecord(data.prefs) ? data.prefs : {}
  return {
    token: raw.token,
    name: raw.name,
    bytes: raw.bytes,
    createdAt: Math.min(raw.manifest.createdAt, 8.64e15),
    app: raw.manifest.app,
    chats: settleChats([...byId.values()]),
    damaged,
    attachments: raw.attachments.length,
    recordings: raw.recordings.length,
    settings: isRecord(data.settings) ? asSettings(Object.fromEntries(Object.entries(data.settings).filter(([k]) => k in defaultSettings))) : null,
    prefs: Object.fromEntries(Object.entries(PREFS).flatMap(([k, re]) => (typeof prefs[k] === 'string' && re.test(prefs[k]) ? [[k, prefs[k]]] : []))),
    skills: Array.isArray(data.skills) ? data.skills.map(checkSkill).filter((s) => s !== null) : [],
    prompts: Array.isArray(data.prompts) ? data.prompts.filter(isRecord) : [],
    servers: raw.servers,
  }
}

/* ---------- merging ---------- */

export interface ChatPlan {
  /** Not here yet. */
  added: Chat[]
  /** Here too, but older than in the backup. */
  newer: Chat[]
  /** Here already, the same or newer. */
  kept: number
}

export function planChats(current: Chat[], file: Chat[]): ChatPlan {
  const have = new Map(current.map((c) => [c.id, c]))
  const added = file.filter((c) => !have.has(c.id))
  const newer = file.filter((c) => have.has(c.id) && c.updatedAt > have.get(c.id)!.updatedAt)
  return { added, newer, kept: file.length - added.length - newer.length }
}

/** `current` with the backup's skills added. The same name with other text gets a number. */
export function mergeSkills(current: Skill[], file: Skill[]): { skills: Skill[]; changed: number } {
  let skills = [...current]
  let changed = 0
  for (const s of file) {
    const same = skills.find((x) => x.id === s.id)
    if (same ? same.updatedAt >= s.updatedAt : skills.some((x) => x.name === s.name && x.body.trim() === s.body.trim())) continue
    const others = skills.filter((x) => x.id !== s.id)
    const added = { ...s, name: uniqueName(s.name, others) }
    const next = same ? skills.map((x) => (x.id === s.id ? added : x)) : [...skills, added]
    if (byteSize(JSON.stringify(next)) > STORE_MAX_BYTES) continue
    skills = next
    changed++
  }
  return { skills, changed }
}

/** Saved prompts by id (the newer wins), or by their whole text when they have none. */
export function mergePrompts(file: unknown[]): { prompts: unknown[]; changed: number } {
  const saved = readJson(PROMPTS_KEY)
  const prompts: unknown[] = Array.isArray(saved) ? [...saved] : []
  const age = (p: unknown) => (isRecord(p) ? Number(p.updatedAt ?? p.createdAt) || 0 : 0)
  let changed = 0
  for (const p of file as Record<string, unknown>[]) {
    const at = prompts.findIndex((x) => isRecord(x) && (p.id !== undefined ? x.id === p.id : JSON.stringify(x) === JSON.stringify(p)))
    if (at >= 0 && age(prompts[at]) >= age(p)) continue
    if (at >= 0) prompts[at] = p
    else prompts.push(p)
    changed++
  }
  return { prompts, changed }
}

/* ---------- restoring ---------- */

export interface RestoreHost {
  chats: () => Chat[]
  settings: () => Settings
  /** Shows the restored chats (they're saved already). */
  setChats: (chats: Chat[]) => void
  setSettings: (s: Settings) => void
}

export interface Restored {
  chats: number
  servers: string[]
}

/** Writes all of these to the app's storage, or none of them. */
function writeAll(entries: [string, string][]): boolean {
  const before = entries.map(([k]) => [k, localStorage.getItem(k)] as const)
  try {
    for (const [k, v] of entries) localStorage.setItem(k, v)
    return true
  } catch {
    putBack(before)
    return false
  }
}

function putBack(before: (readonly [string, string | null])[]) {
  // Shrinking first makes sure the old values fit again.
  for (const [k] of before) localStorage.removeItem(k)
  for (const [k, v] of before) if (v !== null) localStorage.setItem(k, v)
}

/** Whether these would fit, leaving the storage as it was. */
function fits(entries: [string, string][]): boolean {
  const before = entries.map(([k]) => [k, localStorage.getItem(k)] as const)
  const ok = writeAll(entries)
  if (ok) putBack(before)
  return ok
}

const FULL = 'There is no room for everything in this backup: Altair keeps about 5 MB of chat text. Nothing was changed. Delete some chats first, then try again.'

export async function restoreBackup(file: OpenBackup, take: { settings: boolean; servers: boolean }, host: RestoreHost): Promise<Restored> {
  /** Everything to save, from the chats as they are now. */
  const build = (undoPoints: Set<string> | null) => {
    const current = host.chats()
    const plan = planChats(current, file.chats)
    const incoming = [...plan.added, ...plan.newer].map((c) => ({
      ...c,
      ...(current.find((x) => x.id === c.id)?.allow ? { allow: current.find((x) => x.id === c.id)!.allow } : {}),
      // Undo points aren't in a backup: one stays only when this PC still has it.
      messages: c.messages.map((m) => {
        if (!m.checkpoint || !undoPoints || undoPoints.has(m.checkpoint.id)) return m
        const { checkpoint: _, ...rest } = m
        return rest
      }),
    }))
    const replaced = new Set(plan.newer.map((c) => c.id))
    const chats = [...incoming, ...current.filter((c) => !replaced.has(c.id))]
    const entries: [string, string][] = [[CHATS_KEY, JSON.stringify(chats)]]
    const skills = mergeSkills((readJson(SKILLS_KEY) as Skill[] | null) ?? [], file.skills)
    if (skills.changed) entries.push([SKILLS_KEY, JSON.stringify(skills.skills)])
    const prompts = mergePrompts(file.prompts)
    if (prompts.changed) entries.push([PROMPTS_KEY, JSON.stringify(prompts.prompts)])
    let settings: Settings | null = null
    if (take.settings && file.settings) {
      const mine = host.settings()
      // A file can't switch off "Ask before changes".
      settings = { ...file.settings, model: file.settings.model || mine.model, tools: { ...file.settings.tools, askWrites: file.settings.tools.askWrites || mine.tools.askWrites } }
      entries.push([SETTINGS_KEY, JSON.stringify(settings)], ...Object.entries(file.prefs))
    }
    return { current, incoming, replaced, chats, entries, settings }
  }

  const planned = build(null)
  if (!fits(planned.entries)) throw new Error(FULL)

  const messages = planned.incoming.flatMap(allMessages)
  const files = await call<{ attachments: string[]; recordings: string[]; checkpoints: string[] }>('backup_extract', {
    token: file.token,
    attachments: attachmentIds(messages),
    recordings: recordingIds(messages),
    checkpoints: checkpointIds(messages),
  })

  const next = build(new Set(files.checkpoints))
  if (!writeAll(next.entries)) {
    await Promise.allSettled([deleteAttachments(files.attachments), deleteRecordings(files.recordings)])
    throw new Error(FULL)
  }
  host.setChats(next.chats)
  if (next.settings) host.setSettings(next.settings)
  // The skills and prompts lists read their storage again.
  for (const [key] of next.entries) if (key !== CHATS_KEY && key !== SETTINGS_KEY) window.dispatchEvent(new StorageEvent('storage', { key }))
  // Files only the replaced versions used.
  releaseFiles(next.current.filter((c) => next.replaced.has(c.id)).flatMap(allMessages), next.chats)

  const servers = take.servers && file.servers.some((s) => !s.known) ? await call<string[]>('backup_servers', { token: file.token }) : []
  return { chats: next.incoming.length, servers }
}
