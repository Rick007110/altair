import { useSyncExternalStore } from 'react'
import { getVersion } from '@tauri-apps/api/app'
import raw from '../../CHANGELOG.md?raw'

/*
 * "What's new": CHANGELOG.md is bundled into the app. After an update, the versions since the
 * last one the user saw open once by themselves; Settings → Updates opens the whole list.
 */

export interface Release {
  version: string
  date: string
  body: string
}

/** CHANGELOG.md split at its `## 0.6.1 — 2026-12-20` headings, newest first. */
export const RELEASES: Release[] = raw
  .replace(/\r\n/g, '\n')
  .split(/^## /m)
  .slice(1)
  .map((part) => {
    const nl = part.indexOf('\n')
    const [version, date = ''] = part.slice(0, nl).split(/\s+[—–-]\s+/)
    return { version: version.trim(), date: date.trim(), body: part.slice(nl + 1).trim() }
  })
  .filter((r) => /^\d+\.\d+\.\d+/.test(r.version))

/** -1, 0 or 1, comparing "0.6.1" style versions. */
export function compareVersions(a: string, b: string) {
  const pa = a.split(/[.-]/).map((n) => parseInt(n, 10) || 0)
  const pb = b.split(/[.-]/).map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

const SEEN_KEY = 'harness.seenVersion'

type State = {
  open: boolean
  /** Versions above this are marked new. */
  since: string | null
  /** Notes of a version that isn't installed yet, from the update on GitHub. */
  upcoming?: Release
}
let state: State = { open: false, since: null }
const listeners = new Set<() => void>()
const set = (next: State) => {
  state = next
  listeners.forEach((l) => l())
}

/** Opens the full list (Settings). */
export const openWhatsNew = () => set({ open: true, since: null })

/**
 * Shows the notes of an update that's available but not installed: the release body on GitHub,
 * which carries the version's CHANGELOG.md section under a "What's new" heading.
 */
export function openUpcoming(version: string, notes?: string) {
  const text = (notes ?? '').replace(/\r\n/g, '\n')
  const at = text.search(/^## What's new\s*$/m)
  const body = (at >= 0 ? text.slice(at).replace(/^## What's new\s*/, '') : '').trim()
  set({ open: true, since: null, upcoming: { version, date: '', body: body || 'No notes for this version.' } })
}
export const closeWhatsNew = () => set({ ...state, open: false })

export const useWhatsNew = () =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => listeners.delete(l)
    },
    () => state,
  )

let checked = false
/**
 * Once per start: if Altair was updated since the last start, show what changed. A fresh
 * install (no chats or settings yet) just remembers the version without showing anything.
 */
export async function showWhatsNewAfterUpdate() {
  if (checked) return
  checked = true
  const current = await getVersion().catch(() => '')
  if (!current) return
  const seen = localStorage.getItem(SEEN_KEY)
  localStorage.setItem(SEEN_KEY, current)
  const usedBefore = localStorage.getItem('harness.chats') !== null || localStorage.getItem('harness.settings') !== null
  // Updated from a version before this list existed: show only the current version.
  const since = seen ?? (usedBefore ? (RELEASES.find((r) => compareVersions(r.version, current) < 0)?.version ?? null) : null)
  if (!since || compareVersions(current, since) <= 0) return
  if (!RELEASES.some((r) => compareVersions(r.version, since) > 0 && compareVersions(r.version, current) <= 0)) return
  set({ open: true, since })
}
