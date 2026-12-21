import { call, openExternal } from './api'
import { previewFilesChanged } from './autoReload'

/*
 * The GitHub connection, push, pull and branches. Rust does the work (github.rs, git_sync.rs);
 * the token goes there once, when it's pasted, and never comes back.
 */

/* ---------- the account ---------- */

export interface GitHubConnection {
  account: { login: string; name?: string; avatar?: string }
  kind: 'classic' | 'fine-grained'
  /** `ok: null`: GitHub doesn't say (fine-grained tokens). */
  can: { what: string; ok: boolean | null }[]
  /** Classic scopes Altair has no use for. */
  extra: string[]
  /** `2026-03-01 12:00:00 UTC` */
  expires?: string
}

export interface GitHubStatus {
  git: boolean
  /** Altair has a token of its own. */
  token: boolean
  connection?: GitHubConnection
  problem?: { message: string; code?: string }
  /** The sign-in git already has on this PC. */
  signin?: { via: 'gcm' | 'gh' | 'other'; account?: string }
}

export const githubStatus = () => call<GitHubStatus>('github_status')
/** Tells an open drawer that the account changed. */
const ACCOUNT_EVENT = 'altair:github-account'
const accountChanged = <T>(v: T) => {
  window.dispatchEvent(new Event(ACCOUNT_EVENT))
  return v
}
export const onAccountChange = (fn: () => void) => {
  window.addEventListener(ACCOUNT_EVENT, fn)
  return () => window.removeEventListener(ACCOUNT_EVENT, fn)
}
export const githubConnect = (token: string) => call<GitHubConnection>('github_connect', { token }).then(accountChanged)
export const githubDisconnect = () => call<void>('github_disconnect').then(accountChanged)
export const githubCreateRepo = (root: string, name: string, isPrivate: boolean) =>
  call<{ name: string; url: string; pushed: boolean; problem?: string }>('github_create_repo', { root, name, private: isPrivate })

/** GitHub's own page for a new token, with the permissions already filled in. */
export const NEW_TOKEN = `https://github.com/settings/personal-access-tokens/new?${new URLSearchParams({
  name: 'Altair',
  description: 'Push and pull from Altair on this PC',
  expires_in: '90',
  contents: 'write',
  administration: 'write',
  workflows: 'write',
})}`
export const NEW_CLASSIC_TOKEN = `https://github.com/settings/tokens/new?${new URLSearchParams({ description: 'Altair', scopes: 'repo,workflow' })}`
export const GIT_DOWNLOAD = 'https://git-scm.com/downloads/win'

export const openPage = (url: string) => void openExternal(url).catch(() => {})

/* ---------- push, pull and branches ---------- */

export interface SyncState {
  git: boolean
  repo: boolean
  /** Inside another repository. */
  nested: boolean
  branch: string | null
  head: string | null
  unfinished: string | null
  remote: string | null
  kind: 'github' | 'ssh' | 'https' | 'other' | null
  /** The repository's page on GitHub. */
  page: string | null
  upstream: string | null
  ahead: number
  behind: number
  /** Tracked files that differ from the last commit. */
  changed: string[]
  submodules: boolean
  auth: 'token' | 'signin' | 'own' | 'none' | null
}

export interface Branch {
  name: string
  current: boolean
  /** Only online, on this remote. */
  remote?: string
  time: number
  elsewhere: boolean
}

export interface Moved {
  branch: string | null
  files: string[]
  commits: number
  merged: boolean
  submodules: boolean
}

/** The folder has other files now: the preview shows them. */
const refreshed = (m: Moved) => {
  previewFilesChanged(m.files)
  return m
}

export const gitInit = (root: string) => call<SyncState>('git_init', { root })
export const gitSyncState = (root: string) => call<SyncState>('git_sync_state', { root })
export const gitPush = (root: string) => call<{ commits: number; branch: string; output: string }>('git_push', { root })
export const gitPull = (root: string) => call<Moved>('git_pull', { root }).then(refreshed)
export const gitBranches = (root: string) => call<Branch[]>('git_branches', { root })
export const gitSwitch = (root: string, name: string, remote?: string) => call<Moved>('git_switch', { root, name, remote }).then(refreshed)
export const gitCreateBranch = (root: string, name: string) => call<Moved>('git_create_branch', { root, name })

/** Looks online for newer commits. */
export const gitFetch = (root: string) => {
  looked.set(root, Date.now())
  return call<SyncState>('git_fetch', { root })
}
const looked = new Map<string, number>()
/** True when it's a while ago that the drawer looked online for this folder. */
export const fetchDue = (root: string) => Date.now() - (looked.get(root) ?? 0) > 120_000

/** Where the commits go, as the user knows it. */
export const placeName = (s: SyncState) => (s.page || s.kind === 'github' ? 'GitHub' : (s.remote ?? 'the server'))

/** "New header" → "New-header": spaces are the usual reason git refuses a name. */
export const branchName = (typed: string) => typed.replace(/\s+/g, '-')

/** A repository name from the folder's name. */
export const repoName = (path: string) =>
  (path.split(/[\\/]/).filter(Boolean).pop() ?? '')
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 100)

export const SETTINGS_EVENT = 'altair:github-settings'
let sentHere = false
/** Opens Settings on the page with the GitHub connection. */
export const openGitHubSettings = () => {
  sentHere = true
  window.dispatchEvent(new Event(SETTINGS_EVENT))
}
/** True after `openGitHubSettings`, until the card has scrolled itself into view. */
export const cameForGitHub = () => sentHere
export const arrivedAtGitHub = () => (sentHere = false)
