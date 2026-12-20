import { useSyncExternalStore } from 'react'
import { getVersion } from '@tauri-apps/api/app'
import { check, type Update } from '@tauri-apps/plugin-updater'
import { relaunch } from '@tauri-apps/plugin-process'

/*
 * Auto-update from GitHub Releases (tauri.conf.json → plugins.updater). The app checks once
 * shortly after start, every 30 minutes and on coming back to the window; Settings can check by hand. Updates are signed:
 * the plugin refuses anything not signed with Altair's own key.
 */

export type UpdateState =
  | { kind: 'idle' }
  | { kind: 'checking' }
  | { kind: 'current' }
  | { kind: 'available'; version: string; notes?: string }
  | { kind: 'downloading'; version: string; progress: number | null }
  | { kind: 'installing'; version: string }
  | { kind: 'error'; message: string }

let state = { kind: 'idle' } as UpdateState
let pending: Update | null = null
/** The user closed the card for this version; Settings still shows it. */
let dismissed: string | null = null
let version = ''
const listeners = new Set<() => void>()

const set = (next: UpdateState) => {
  state = next
  listeners.forEach((l) => l())
}

void getVersion().then((v) => {
  version = v
  listeners.forEach((l) => l())
})

/** When the last check reached GitHub (ms), and how long to wait before retrying a failed one. */
let lastChecked = 0
let retryDelay = RETRY_MIN()

/** Looks for a newer release. `quiet`: a failure leaves the state alone (background checks). */
export async function checkForUpdate(quiet = false): Promise<boolean> {
  if (state.kind === 'checking' || state.kind === 'downloading' || state.kind === 'installing') return true
  const before = state
  set({ kind: 'checking' })
  try {
    const update = await check({ timeout: 20_000 })
    pending = update
    lastChecked = Date.now()
    retryDelay = RETRY_MIN()
    set(update ? { kind: 'available', version: update.version, notes: update.body?.trim() || undefined } : { kind: 'current' })
    return true
  } catch (e) {
    set(quiet ? before : { kind: 'error', message: messageOf(e) })
    return false
  }
}

/** Downloads, verifies and installs the update, then restarts Altair. */
export async function installUpdate() {
  const update = pending
  if (!update) return
  let total = 0
  let got = 0
  set({ kind: 'downloading', version: update.version, progress: null })
  try {
    await update.downloadAndInstall((e) => {
      if (e.event === 'Started') total = e.data.contentLength ?? 0
      else if (e.event === 'Progress') {
        got += e.data.chunkLength
        set({ kind: 'downloading', version: update.version, progress: total ? Math.min(1, got / total) : null })
      } else if (e.event === 'Finished') set({ kind: 'installing', version: update.version })
    })
    // On Windows the installer closes the app itself; elsewhere, restart into the new version.
    await relaunch()
  } catch (e) {
    set({ kind: 'error', message: messageOf(e) })
  }
}

export function dismissUpdate() {
  if (state.kind === 'available') dismissed = state.version
  listeners.forEach((l) => l())
}

const messageOf = (e: unknown) => {
  const text = e instanceof Error ? e.message : String(e)
  return /could not fetch|error sending request|dns|timed out|network/i.test(text)
    ? "Couldn't reach GitHub to check for updates."
    : text
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

type Snapshot = { state: UpdateState; version: string; dismissed: string | null }
let snapshot: Snapshot = { state, version, dismissed }
const getSnapshot = () => {
  if (snapshot.state !== state || snapshot.version !== version || snapshot.dismissed !== dismissed) snapshot = { state, version, dismissed }
  return snapshot
}

export const useUpdates = () => useSyncExternalStore(subscribe, getSnapshot)

function RETRY_MIN() {
  return 2 * 60 * 1000
}
/** How often Altair looks while it's open. */
const EVERY = 30 * 60 * 1000
/** Coming back to the window (or online again) checks if the last check is older than this. */
const STALE = 10 * 60 * 1000

let started = false
let timer: number | undefined

/** Background check; on failure it retries sooner (2 min, doubling up to 30), then keeps the rhythm. */
async function backgroundCheck() {
  window.clearTimeout(timer)
  // Nothing to look for once an update is found (until it's installed and Altair restarts).
  if (state.kind === 'available' || state.kind === 'downloading' || state.kind === 'installing') return
  const ok = await checkForUpdate(true)
  if (ok) timer = window.setTimeout(backgroundCheck, EVERY)
  else {
    timer = window.setTimeout(backgroundCheck, retryDelay)
    retryDelay = Math.min(retryDelay * 2, EVERY)
  }
}

const checkIfStale = () => {
  if (document.visibilityState === 'visible' && Date.now() - lastChecked > STALE) void backgroundCheck()
}

/**
 * Background checks: a few seconds after start, every 30 minutes while open, and whenever the
 * window comes back into view or the PC is online again after the last check got old.
 */
export function startUpdateChecks() {
  if (started) return
  started = true
  timer = window.setTimeout(backgroundCheck, 5_000)
  window.addEventListener('focus', checkIfStale)
  document.addEventListener('visibilitychange', checkIfStale)
  window.addEventListener('online', () => {
    lastChecked = 0
    checkIfStale()
  })
}
