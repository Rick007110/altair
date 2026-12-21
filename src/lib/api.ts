import { Channel, convertFileSrc, invoke } from '@tauri-apps/api/core'
import type { Effort, ModelInfo, ProviderProblem, ProviderState, Stats } from './types'
import { isClaudeModel, providerMeta, providerOf } from './providers'
import { estimateMessages } from './budget'
import type { RequestTokens } from './cost'
import type { RawProblem } from './autofix'

/** A tool as the model sees it (see docs/CONTRACT-tools.md §2). */
export type ToolDef = { name: string; description: string; parameters: Record<string, unknown> }

/** One tool call the model made; `arguments` is raw JSON text. */
export type ToolCall = { id: string; name: string; arguments: string }

/** An image the model can see (docs/CONTRACT-attachments.md §3). `data` is base64 without a `data:` prefix. */
export type ImageMime = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/** One piece of a message's content: user and tool messages may carry a list of these instead of a string. */
export type Part = { type: 'text'; text: string } | { type: 'image'; mime: ImageMime; data: string }

/** A message's content: plain text, or text and image parts. */
export type Content = string | Part[]

/** The text of a content value: the string itself, or its text parts joined. */
export const textOf = (c: Content) => (typeof c === 'string' ? c : c.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n\n'))

/** The neutral message format every backend translates (contract §2). */
export type ApiMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: Content }
  | {
      role: 'assistant'
      content: string
      tool_calls?: ToolCall[]
      /** Claude only: this turn's content blocks, sent back unchanged within one reply. Never stored. */
      native?: unknown[]
    }
  | { role: 'tool'; tool_call_id: string; name: string; content: Content; is_error?: boolean }

/** True inside the Windows app. Altair is app-only: in a plain browser main.tsx shows a notice instead. */
export const IS_APP = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    /** The server's own words, when `message` rewords them (local servers' known errors). */
    public detail?: string,
    /** What went wrong (`not_running`, `not_loaded`, `model_missing`, `context_full`, `out_of_memory`). */
    public code?: string,
  ) {
    super(message)
  }
}

/** Calls a Rust command and turns its { message, status, detail?, code? } error into an ApiError. */
export async function call<T>(cmd: string, args?: Record<string, unknown> | Uint8Array, headers?: Record<string, string>): Promise<T> {
  try {
    return await invoke<T>(cmd, args, headers ? { headers } : undefined)
  } catch (e: any) {
    if (e && typeof e === 'object' && 'message' in e)
      throw new ApiError(e.message, e.status ?? 500, typeof e.detail === 'string' ? e.detail : undefined, typeof e.code === 'string' ? e.code : undefined)
    throw new ApiError(String(e), 500)
  }
}

export async function getProviders(): Promise<ProviderState[]> {
  return call<ProviderState[]>('list_providers')
}

export interface ModelList {
  models: ModelInfo[]
  /** Providers whose list failed (a local server that's off is simply absent). */
  problems: ProviderProblem[]
}

export async function getModels(): Promise<ModelList> {
  const data = await call<Partial<ModelList>>('list_models')
  return { models: data.models ?? [], problems: data.problems ?? [] }
}

/** Checks a provider's connection; resolves with how many chat models it offers. */
export async function testProvider(provider: string): Promise<number> {
  return call<number>('test_provider', { provider })
}

/** The backend checks the key with the provider before storing it. */
export const setKey = (key: string, provider: string) => call<void>('set_key', { key, provider })
export const clearKey = (provider: string) => call<void>('clear_key', { provider })
/** `url: ''` resets to the default; `name` is for `custom` only. */
export const setProvider = (provider: string, opts: { url?: string; name?: string }) =>
  call<ProviderState>('set_provider', { provider, ...opts })

/** Opens a link in the real browser (the app's webview would navigate away). */
export async function openExternal(url: string) {
  const { openUrl } = await import('@tauri-apps/plugin-opener')
  return openUrl(url)
}

export interface Transcript {
  text: string
  /** `start`/`end` in seconds; present with `words: true` (docs/CONTRACT-recording.md §2). */
  segments?: { text: string; start?: number; end?: number; no_speech_prob?: number; avg_logprob?: number }[]
  /** With `words: true`: every word with its time in seconds. */
  words?: { word: string; start: number; end: number }[]
}

/**
 * Sends recorded speech to Groq Whisper (through Rust). `words`: also ask for word and segment
 * times (header `x-words: 1`), for a screen recording's narration.
 */
export async function transcribe(audio: Blob, opts: { model: string; prompt?: string; words?: boolean }): Promise<Transcript> {
  const mime = audio.type || 'audio/webm'
  const headers: Record<string, string> = { 'x-mime': mime, 'x-model': opts.model }
  // Headers must be ASCII; Whisper's prompt only needs the recent tail anyway.
  if (opts.prompt) headers['x-prompt'] = encodeURIComponent(opts.prompt.slice(-400))
  if (opts.words) headers['x-words'] = '1'
  return call<Transcript>('transcribe', new Uint8Array(await audio.arrayBuffer()), headers)
}

export const appReady = () => call<void>('app_ready').catch(() => {})

/** What the backend sends while a reply streams, whatever the provider (see src-tauri/src/providers.rs). */
export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool_call'; index: number; id?: string; name?: string; args?: string }
  /** Claude, as the reply starts: what its input came to (a stopped reply gets no `usage`). */
  | { type: 'input'; inputTokens: number; cachedTokens?: number }
  /** `inputTokens` includes the cached parts, `outputTokens` the thinking. Later ones replace earlier ones. */
  | { type: 'usage'; inputTokens?: number; outputTokens: number; cachedTokens?: number; cacheWriteTokens?: number; genMs?: number; totalMs?: number }
  /** Something to tell the user about this reply (e.g. Claude handed it to a fallback model). */
  | { type: 'notice'; text: string }
  /** Claude only, when it stopped to use tools: the turn's content blocks, to send back next round. */
  | { type: 'native'; content: unknown[] }
  | { type: 'done'; stop?: string }
  | { type: 'error'; message: string; status: number }

interface StreamArgs {
  /** `provider:model` */
  model: string
  messages: ApiMessage[]
  temperature?: number
  /** Claude only: how hard it thinks. Ignored for other providers. */
  effort?: Effort
  maxTokens?: number
  /** Absent or empty: the model gets no tools. */
  tools?: ToolDef[]
  signal?: AbortSignal
  onDelta?: (d: { content?: string; reasoning?: string }) => void
  /** A `notice` event arrived (they're also joined into the resolved `notice`). */
  onNotice?: (text: string) => void
  /** The tool calls so far, every time one of them grows (arguments stream in fragments). */
  onToolCalls?: (calls: ToolCall[]) => void
  /**
   * What this request used, called once when it ends: also when it was stopped or broke off, but
   * not when the provider refused it outright. `estimated`: the provider didn't say (all of) it.
   */
  onUsage?: (u: RequestTokens & { estimated?: boolean }) => void
}

/**
 * Streams a reply; resolves with speed stats (the provider's own when it reports them),
 * the provider's stop reason and any notices it sent.
 */
export async function streamChat({ model, messages, temperature, effort, maxTokens, tools, signal, onDelta, onNotice, onToolCalls, onUsage }: StreamArgs) {
  const started = performance.now()
  // Claude takes effort instead of temperature (the backend would drop temperature anyway).
  const body: Record<string, unknown> = isClaudeModel(model)
    ? { model, messages, effort, max_completion_tokens: maxTokens }
    : { model, messages, temperature, max_completion_tokens: maxTokens }
  if (tools?.length) body.tools = tools
  let stats: Stats | undefined
  let text = ''
  let reasoningChars = 0
  /** When the first text or thinking arrived: the prompt has been read by then. */
  let firstAt: number | undefined
  let stop: string | undefined
  let native: unknown[] | undefined
  const notices: string[] = []
  let finished = false
  // Tool calls arrive as fragments keyed by index: the first has id and name, the rest add arguments.
  const calls: ToolCall[] = []
  let used: Extract<StreamEvent, { type: 'usage' }> | undefined
  let input: Extract<StreamEvent, { type: 'input' }> | undefined

  const reportUsage = () => {
    if (!onUsage) return
    const started = firstAt !== undefined || calls.length > 0 || used || input
    if (!started && !signal?.aborted) return
    const written = Math.ceil((text.length + reasoningChars + calls.reduce((n, c) => n + (c ? c.name.length + c.arguments.length : 0), 0)) / 4)
    const known = used?.inputTokens ?? input?.inputTokens
    // The budget's count errs high on purpose (3 characters per token); 4 is closer to the truth.
    const tokens = known ?? Math.round(estimateMessages(messages, tools) * 0.75)
    const cached = used?.cachedTokens ?? input?.cachedTokens
    onUsage({
      input: tokens,
      output: used ? Math.max(used.outputTokens, finished ? 0 : written) : written,
      ...(cached ? { cached } : {}),
      ...(used?.cacheWriteTokens ? { cacheWrite: used.cacheWriteTokens } : {}),
      ...(known === undefined || !used || !finished ? { estimated: true } : {}),
    })
  }

  /** Handles one event. Returns true when the reply is complete. */
  const onEvent = (e: StreamEvent): boolean => {
    switch (e.type) {
      case 'text':
        if (e.text) firstAt ??= performance.now()
        text += e.text
        onDelta?.({ content: e.text })
        break
      case 'reasoning':
        if (e.text) firstAt ??= performance.now()
        reasoningChars += e.text.length
        onDelta?.({ reasoning: e.text })
        break
      case 'tool_call': {
        const i = Number.isInteger(e.index) && e.index >= 0 ? e.index : calls.length
        const call = (calls[i] ??= { id: '', name: '', arguments: '' })
        if (e.id) call.id = e.id
        if (e.name) call.name = e.name
        if (e.args) call.arguments += e.args
        onToolCalls?.(calls.filter(Boolean).map((c) => ({ ...c })))
        break
      }
      case 'native':
        if (Array.isArray(e.content)) native = e.content
        break
      case 'input':
        input = e
        break
      case 'usage': {
        used = e
        const elapsed = performance.now() - started
        // A model on this PC can take long to read the prompt: that's time to first word, not speed.
        const local = providerMeta(providerOf(model)).kind !== 'cloud'
        const genMs = e.genMs ?? (local && firstAt !== undefined ? performance.now() - firstAt : elapsed)
        stats = { tokens: e.outputTokens, tps: e.outputTokens / Math.max(genMs / 1000, 0.001), ms: e.totalMs ?? elapsed }
        break
      }
      case 'notice':
        if (e.text && !notices.includes(e.text)) {
          notices.push(e.text)
          onNotice?.(e.text)
        }
        break
      case 'error':
        throw new ApiError(e.message, e.status)
      case 'done':
        stop = e.stop
        finished = true
        return true
    }
    return false
  }

  try {
    await streamViaApp(model, body, signal, onEvent, () => finished)
    if (!finished && !signal?.aborted) throw new ApiError('The stream ended unexpectedly. Try again.', 502)
  } finally {
    reportUsage()
  }

  const ttft = firstAt === undefined ? undefined : Math.round(firstAt - started)
  if (!stats) {
    // No usage from the provider: estimate, over the time spent writing only. Reading the
    // prompt (slow on a local GPU with a long chat) shows up as time to first word instead.
    const end = performance.now()
    const ms = end - started
    const genMs = firstAt === undefined ? ms : end - firstAt
    const tokens = Math.max(1, Math.round((text.length + reasoningChars) / 4))
    stats = { tokens, tps: tokens / Math.max(genMs / 1000, 0.05), ms }
  }
  if (ttft !== undefined) stats = { ...stats, ttft }
  // Some servers leave out ids; the history needs one to pair each call with its result.
  const toolCalls = calls.filter((c) => c && c.name).map((c) => ({ ...c, id: c.id || `call_${Math.random().toString(36).slice(2, 12)}` }))
  return { stats, text, stop, native, toolCalls, notice: notices.length ? notices.join(' ') : undefined }
}

/** What `fetch_url` returns (contract §5). */
export interface FetchedPage {
  url: string
  finalUrl: string
  status: number
  contentType: string
  title: string | null
  text: string
  truncated: boolean
}

/** Reads a web page through the backend (no CORS there, and it refuses private networks). */
export async function fetchUrl(url: string, signal?: AbortSignal): Promise<FetchedPage> {
  // A Tauri command can't be cancelled; Stop just stops waiting for it.
  return new Promise<FetchedPage>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal?.addEventListener('abort', onAbort, { once: true })
    call<FetchedPage>('fetch_url', { url })
      .then(resolve, reject)
      .finally(() => signal?.removeEventListener('abort', onAbort))
  })
}

/** One web search result (`web_search`). */
export interface SearchResult {
  title: string
  url: string
  snippet: string
}

/** Searches the web through the backend: Brave with a key set, DuckDuckGo otherwise. */
export async function webSearch(query: string, count: number | undefined, signal?: AbortSignal) {
  return new Promise<{ results: SearchResult[]; source: 'duckduckgo' | 'brave' }>((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal?.addEventListener('abort', onAbort, { once: true })
    call<{ results: SearchResult[]; source: 'duckduckgo' | 'brave' }>('web_search', { query, count })
      .then(resolve, reject)
      .finally(() => signal?.removeEventListener('abort', onAbort))
  })
}

/** Whether a Brave Search API key is stored (the key itself stays in Rust). */
export const searchKeyStatus = () => call<boolean>('search_key_status')
/** Checks the key with Brave, then stores it in Windows Credential Manager. */
export const setSearchKey = (key: string) => call<void>('set_search_key', { key })
export const clearSearchKey = () => call<void>('clear_search_key')

/** The context window a local model runs with right now, when its server says it (null otherwise). */
export const modelContext = (model: string) => call<number | null>('model_context', { model })
/** Asks LM Studio or Ollama to load a model (the error card's fix button). */
export const loadLocalModel = (model: string) => call<void>('load_local_model', { model })

/** Rust sends events over a Tauri channel. */
async function streamViaApp(
  model: string,
  body: object,
  signal: AbortSignal | undefined,
  onEvent: (e: StreamEvent) => boolean,
  isDone: () => boolean,
) {
  const id = Math.random().toString(36).slice(2)
  let failure: unknown
  let wake: () => void = () => {}
  const channel = new Channel<StreamEvent>()
  channel.onmessage = (e) => {
    if (failure || isDone()) return
    try {
      if (onEvent(e)) wake()
    } catch (err) {
      failure = err
      wake()
    }
  }
  const cancel = () => void invoke('cancel_chat', { id })
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    await call<void>('chat_stream', { id, model, body, onEvent: channel })
    // The command can resolve a moment before its last channel messages land.
    if (!isDone() && !failure && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        wake = resolve
        window.setTimeout(resolve, 400)
      })
    }
  } finally {
    signal?.removeEventListener('abort', cancel)
  }
  if (failure) throw failure
}

/** Some models (qwen, deepseek) put their reasoning inline in <think> tags. */
export function splitThink(content: string): { think: string; answer: string; thinking: boolean } {
  const trimmed = content.trimStart()
  if (!trimmed.startsWith('<think>')) return { think: '', answer: content, thinking: false }
  const end = trimmed.indexOf('</think>')
  if (end === -1) return { think: trimmed.slice(7), answer: '', thinking: true }
  return { think: trimmed.slice(7, end), answer: trimmed.slice(end + 8).trimStart(), thinking: false }
}

/* ---------- workspace, files and commands (docs/CONTRACT-workspace.md) ---------- */

export interface WorkspaceInfo {
  path: string
  name: string
  exists?: boolean
}

/** Opens the folder dialog (in Rust, which keeps the list of allowed folders). */
export const pickWorkspace = () => call<WorkspaceInfo | null>('pick_workspace')
export const workspaceInfo = (root: string) => call<WorkspaceInfo>('workspace_info', { root })

export interface TextResult {
  text: string
  truncated: boolean
  lines?: number
  matches?: number
}
export const listFiles = (root: string, a: { path?: string; depth?: number }) => call<TextResult>('list_files', { root, ...a })
export const readFile = (root: string, a: { path: string; offset?: number; limit?: number }) => call<TextResult>('read_file', { root, ...a })
export const searchFiles = (root: string, a: { query: string; path?: string; regex?: boolean; glob?: string }) =>
  call<TextResult>('search_files', { root, ...a })

export interface FilePreview {
  path: string
  exists: boolean
  old: string | null
  new: string
  hash: string | null
}
export interface Written {
  path: string
  bytes: number
  created: boolean
  /** With a checkpoint: false when the file's earlier state couldn't be kept for undo (too large, too many files). */
  snapshot?: boolean
}
export type EditArgs = { path: string; oldText: string; newText: string; replaceAll?: boolean }
export const previewWrite = (root: string, a: { path: string; content: string }) => call<FilePreview>('preview_write', { root, ...a })
export const previewEdit = (root: string, a: EditArgs) => call<FilePreview>('preview_edit', { root, ...a })
export const applyWrite = (root: string, a: { path: string; content: string; hash: string | null; checkpoint?: string }) => call<Written>('apply_write', { root, ...a })
export const applyEdit = (root: string, a: EditArgs & { hash: string | null; checkpoint?: string }) => call<Written>('apply_edit', { root, ...a })

export type CmdEvent = { type: 'out'; text: string } | { type: 'exit'; code: number | null }
export interface CmdResult {
  id: string
  output: string
  code: number | null
  running: boolean
  timedOut: boolean
  truncated: boolean
}
export async function runCommand(
  root: string,
  a: { id: string; command: string; cwd?: string; timeout?: number; background?: boolean },
  onOut: (text: string) => void,
) {
  const channel = new Channel<CmdEvent>()
  channel.onmessage = (e) => {
    if (e.type === 'out') onOut(e.text)
  }
  return call<CmdResult>('run_command', { root, ...a, onEvent: channel })
}
export const cancelCommand = (id: string) => call<void>('cancel_command', { id }).catch(() => {})
export const commandOutput = (id: string) => call<{ output: string; running: boolean; code: number | null; truncated: boolean }>('command_output', { id })

export interface ProcessInfo {
  id: string
  command: string
  cwd: string
  running: boolean
  code: number | null
  startedAt: number
}
export const listProcesses = () => call<ProcessInfo[]>('list_processes')
export const processLog = (id: string) => call<{ output: string; running: boolean; code: number | null }>('process_log', { id })
export const removeProcess = (id: string) => call<void>('remove_process', { id })

/* ---------- attachments (docs/CONTRACT-attachments.md §2) ---------- */

export interface SavedAttachment {
  id: string
  mime: string
  size: number
}

/** Stores one attachment's bytes as a file in the app's data folder. */
export const saveAttachment = (bytes: Uint8Array, mime: string, name: string) =>
  call<SavedAttachment>('save_attachment', bytes, { 'x-mime': mime, 'x-name': encodeURIComponent(name) })
/** `data` is base64. A deleted (or unknown) id is a 404. */
export const readAttachment = (id: string) => call<{ mime: string; data: string }>('read_attachment', { id })
export const deleteAttachments = (ids: string[]) => (ids.length ? call<void>('delete_attachments', { ids }) : Promise.resolve())
export const attachmentsUsage = () => call<{ count: number; bytes: number }>('attachments_usage')

/* ---------- the design canvas: the preview webview (docs/CONTRACT-canvas.md §2) ---------- */

/** A rect in the main window, in logical (CSS) pixels. */
export interface PreviewRect {
  x: number
  y: number
  width: number
  height: number
}

/** What `preview_state` returns and `preview://state` carries. */
export interface PreviewPageState {
  open: boolean
  url: string
  title: string
  loading: boolean
  canBack: boolean
  canForward: boolean
}

/** The payload of `preview://picked`. */
export interface PickedElement {
  selector: string
  tag: string
  box: PreviewRect
  html: string
  styles: Record<string, string>
  /** Null when the crop couldn't be taken. */
  screenshot: PreviewShot | null
}

export interface PreviewShot {
  mime: ImageMime
  data: string
  width: number
  height: number
  /** What the picture shows, in viewport CSS px (the rulers' and preview_inspect's coordinates). */
  area?: PreviewRect
  /** The viewport: its scroll position (x, y) and CSS size. */
  viewport?: PreviewRect
}

export interface PreviewInspect {
  found: boolean
  count: number
  tag: string
  box: PreviewRect
  text: string
  html: string
  styles: Record<string, string>
}

export interface ConsoleEntry {
  level: string
  text: string
  at: number
}

/** Creates the preview webview if needed and navigates it. 400 for an address that isn't local. */
export const previewOpen = (url: string, bounds: PreviewRect, scale: number) => call<{ url: string }>('preview_open', { url, bounds, scale })
/** Moves and resizes it; `scale` is the zoom factor; `visible: false` hides it. */
export const previewBounds = (bounds: PreviewRect, scale: number, visible: boolean) => call<void>('preview_bounds', { bounds, scale, visible })
export const previewNav = (a: { action: 'back' | 'forward' | 'reload' } | { url: string }) => call<{ url: string }>('preview_nav', a)
export const previewClose = () => call<void>('preview_close')
export const previewScreenshot = (a: { selector?: string; fullPage?: boolean } = {}) => call<PreviewShot>('preview_screenshot', a)
export const previewClick = (a: { selector?: string; x?: number; y?: number }) => call<{ clicked: string }>('preview_click', a)
export const previewType = (a: { text: string; selector?: string; submit?: boolean }) => call<void>('preview_type', a)
/** Refreshes the page in place: `css` → stylesheets swapped (count); `html` → "patched…", "same" or "reload". */
export const previewRefresh = (kind: 'css' | 'html', paths?: string[]) => call<number | string>('preview_refresh', { kind, paths })
export const previewScroll = (a: { x?: number; y?: number; selector?: string }) => call<{ scrollX: number; scrollY: number }>('preview_scroll', a)
export const previewInspect = (selector: string) => call<PreviewInspect>('preview_inspect', { selector })
export const previewConsole = (since?: number) => call<{ entries: ConsoleEntry[]; cursor: number }>('preview_console', { since })
/** What went wrong in the page that shows now (docs: `lib/autofix.ts`). */
export interface PreviewProblems {
  entries: RawProblem[]
  cursor: number
  doc: number
  url: string
  unreachable: boolean
  status: number
  overlay: string | null
}
export const previewProblems = () => call<PreviewProblems>('preview_problems')
/** A clean screenshot for before/after, at `view`'s size and scroll position. 409 when the page can't get that size. */
export const previewCompareShot = (view?: PreviewRect) => call<PreviewShot>('preview_compare_shot', { view })
export const previewPick = (on: boolean) => call<void>('preview_pick', { on })
export const previewState = () => call<PreviewPageState>('preview_state')
/** A ruler guide drawn over the page: `h` a horizontal line at viewport y = pos, `v` a vertical one at x = pos (page CSS px). */
export interface PreviewGuide {
  axis: 'h' | 'v'
  pos: number
  /** Being dragged. */
  live?: boolean
  /** Dragged over its ruler: letting go removes it. */
  removing?: boolean
}
/** Draws the guides inside the page, over it (kept for later documents until the preview closes). */
export const previewGuides = (a: { guides: PreviewGuide[]; visible: boolean }) => call<void>('preview_guides', a)
/** The workspace's dev server command, from package.json and the lockfile; null when there is none. */
export const findDevCommand = (root: string) => call<{ command: string; script: string } | null>('find_dev_command', { root })
/** Serves a plain site (no dev script) from the workspace: `dir` inside it, or the first of the root, public/, site/, dist/, src/ with an index.html. */
export const serveFolder = (root: string, dir?: string) => call<{ url: string; dir: string }>('serve_folder', { root, dir })
export const stopServing = (root: string) => call<number>('stop_serving', { root })

/* ---------- recording the preview (docs/CONTRACT-recording.md §2) ---------- */

/** One event of a clip's timeline, as Rust stores it. Times are ms since the clip started. */
export interface RawRecEvent {
  type?: string
  kind?: string
  ms?: number
  t?: number
  at?: number
  time?: number
  [key: string]: unknown
}

export interface RecordingFrame {
  ms: number
  mime: string
  /** base64 jpeg */
  data: string
}

export interface RecordingMeta {
  id: string
  url: string
  device: string
  width: number
  height: number
  durationMs: number
  startedAt: number
  hasVoice: boolean
}

/** Starts the screencast of the preview. 409 when the preview isn't open or a recording runs. */
export const recordingStart = (fps: number, maxMs: number, device?: string, hasVoice?: boolean) =>
  call<{ id: string; startedAt: number; width?: number; height?: number }>('recording_start', { fps, maxMs, device, hasVoice })
/** Stops it and writes timeline.json and meta.json. */
export const recordingStop = (id: string) => call<{ id: string; durationMs: number; frames: number }>('recording_stop', { id })
/** Stores the clip's video (webm with sound). */
export const recordingSaveVideo = (id: string, bytes: Uint8Array) => call<{ size: number }>('recording_save_video', bytes, { 'x-id': id })
/** The nearest stored frame for each `at` (ms), or frames between `from` and `to` (ms) at `fps`. At most 12. */
export const recordingFrames = (a: { id: string; at?: number[]; from?: number; to?: number; fps?: number }) =>
  call<{ frames: RecordingFrame[] }>('recording_frames', a)
export const recordingTimeline = (a: { id: string; from?: number; to?: number }) => call<{ events: RawRecEvent[] }>('recording_timeline', a)
export const recordingMeta = (id: string) => call<RecordingMeta>('recording_meta', { id })
/**
 * The clip's webm: Rust answers with the raw bytes (an ArrayBuffer), or with a file path for
 * the asset protocol. Either way this resolves with a URL a <video> can play.
 */
export async function recordingVideoUrl(id: string): Promise<string> {
  const r = await call<unknown>('recording_video', { id })
  const blob = (bytes: BlobPart) => URL.createObjectURL(new Blob([bytes], { type: 'video/webm' }))
  if (r instanceof ArrayBuffer) return blob(r)
  if (ArrayBuffer.isView(r)) return blob(new Uint8Array(r.buffer as ArrayBuffer, r.byteOffset, r.byteLength))
  if (Array.isArray(r)) return blob(new Uint8Array(r as number[]))
  const path = typeof r === 'string' ? r : r && typeof r === 'object' && typeof (r as { path?: unknown }).path === 'string' ? (r as { path: string }).path : ''
  if (!path) throw new ApiError("The recording's video couldn't be read.", 500)
  return convertFileSrc(path)
}
export const deleteRecordings = (ids: string[]) => (ids.length ? call<void>('delete_recordings', { ids }) : Promise.resolve())
export const recordingsUsage = () => call<{ count: number; bytes: number }>('recordings_usage')
