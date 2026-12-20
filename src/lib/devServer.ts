import { ApiError, listProcesses, processLog, runCommand, type ProcessInfo } from './api'
import { findServerUrl } from './preview'

/*
 * Starting a workspace's dev server and finding where it runs, shared by the preview panel's
 * "Start the dev server" and the model's open_preview tool (docs/CONTRACT-canvas.md §1).
 */

/** Terminal color and cursor codes out, Windows line ends in. Also used for the live output on the card. */
export const plain = (text: string) => text.replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\u001b\][^\u0007]*\u0007/g, '').replace(/\r\n/g, '\n')

/** Does anything answer at `url`? A refused connection fails fast; a slow server counts as up. */
export async function probe(url: string, wait = 6000): Promise<boolean> {
  const ac = new AbortController()
  let slow = false
  const timer = window.setTimeout(() => {
    slow = true
    ac.abort()
  }, wait)
  try {
    await fetch(url, { mode: 'no-cors', cache: 'no-store', signal: ac.signal })
    return true
  } catch {
    return slow
  } finally {
    window.clearTimeout(timer)
  }
}

/* ---------- servers found while the app runs, by workspace folder ---------- */

const folderKey = (path: string) => path.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
const known = new Map<string, string>()

/** The address a dev server (or the file server) of this folder was last found at. */
export const knownServer = (root: string) => known.get(folderKey(root))
export const rememberServer = (root: string, url: string) => known.set(folderKey(root), url)
/** An address a server printed: it needs no probe before it opens. */
export const isKnownServerUrl = (url: string) => [...known.values()].includes(url)

const sameCommand = (a: string, b: string) => a.trim().replace(/\s+/g, ' ').toLowerCase() === b.trim().replace(/\s+/g, ' ').toLowerCase()

/** A background process (Processes panel) that still runs `command` in `root`, newest first. */
export async function runningDevServer(root: string, command: string): Promise<ProcessInfo | null> {
  const list = await listProcesses().catch(() => [] as ProcessInfo[])
  return list.find((p) => p.running && folderKey(p.cwd) === folderKey(root) && sameCommand(p.command, command)) ?? null
}

/* ---------- watching for the address ---------- */

export type DevServerProblem = 'stopped' | 'gone' | 'timeout'

/** Why the dev server gave no address. */
export class DevServerError extends Error {
  constructor(
    readonly problem: DevServerProblem,
    message: string,
  ) {
    super(message)
  }
}

interface WatchOpts {
  /** The whole log so far (plain text) whenever it grows. */
  onLog?: (log: string) => void
  /** False once the caller stopped caring (the panel unmounted): resolves null. */
  alive?: () => boolean
  /** How long to wait for an address, in ms (default 120 s). */
  timeout?: number
  signal?: AbortSignal
}

const stopped = (code: number | null) =>
  new DevServerError('stopped', `The dev server stopped${code !== null ? ` (exit code ${code})` : ''} before it printed an address.`)

function pause(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    const t = window.setTimeout(done, ms)
    function done() {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }
    function onAbort() {
      window.clearTimeout(t)
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Reads a background command's log (Processes) until it prints a local address. Throws a
 * {@link DevServerError} when it stops, disappears or takes too long; an AbortError on abort.
 */
export async function watchForUrl(id: string, opts: WatchOpts = {}): Promise<string | null> {
  const alive = opts.alive ?? (() => true)
  const until = Date.now() + (opts.timeout ?? 120_000)
  for (let first = true; ; first = false) {
    if (!first) await pause(800, opts.signal)
    if (!alive()) return null
    const l = await processLog(id).catch(() => null)
    if (!alive()) return null
    if (!l) throw new DevServerError('gone', 'The dev server is no longer listed in Processes.')
    const log = plain(l.output).slice(-40_000)
    opts.onLog?.(log)
    const url = findServerUrl(log)
    if (url) return url
    if (!l.running) throw stopped(l.code)
    if (Date.now() > until) throw new DevServerError('timeout', "It's running, but no local address showed up in its output yet.")
  }
}

/**
 * Runs `command` in `root` in the background (through run_command, so it shows in Processes)
 * and resolves with the first local address it prints, or null when `alive()` turned false.
 * The caller asks the user first. The server keeps running whatever happens here.
 */
export async function startDevServer(
  root: string,
  command: string,
  opts: WatchOpts & { id?: string; onStarted?: (id: string) => void } = {},
): Promise<string | null> {
  const id = opts.id ?? `dev-${Date.now().toString(36)}`
  const alive = opts.alive ?? (() => true)
  let log = ''
  let found: string | null = null
  const grew = () => {
    if (alive()) opts.onLog?.(log)
    found ||= findServerUrl(log)
  }
  let r
  try {
    r = await runCommand(root, { id, command, background: true }, (text) => {
      log = (log + plain(text)).slice(-40_000)
      grew()
    })
  } catch (e) {
    throw e instanceof ApiError ? new Error(e.message || "The command didn't start.") : e
  }
  opts.onStarted?.(id)
  if (plain(r.output).length > log.length) log = plain(r.output).slice(-40_000)
  grew()
  if (found) {
    rememberServer(root, found)
    return found
  }
  if (!r.running) throw stopped(r.code)
  if (opts.signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const url = await watchForUrl(id, opts)
  if (url) rememberServer(root, url)
  return url
}
