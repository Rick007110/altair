import type {
  Attachment,
  BeforeAfter,
  BranchOrigin,
  Chat,
  ChatPreview,
  ChatSummary,
  Checkpoint,
  Msg,
  PageError,
  Pick,
  PreviewCheck,
  Recording,
  RecordingSegment,
  Round,
  Stats,
  ToolRun,
  Usage,
} from './types'

/*
 * Chats from a backup file are untrusted: every field is checked against `types.ts` before the
 * app sees it, and anything unknown is dropped. A new field in `types.ts` needs a line here
 * (the build fails without one), so a backup never loses it silently.
 */

/** Returns the value (cleaned) or undefined when it isn't what it should be. */
type Check = (v: unknown) => unknown
/** A field that has to be there: without it the whole object is dropped. */
type Field = Check | { need: Check }
type Shape<T> = { [K in keyof Required<T>]: Field }

const need = (check: Check): Field => ({ need: check })
const str: Check = (v) => (typeof v === 'string' ? v : undefined)
const num: Check = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const time: Check = (v) => (typeof v === 'number' && v >= 0 && v < 8.64e15 ? v : undefined)
const bool: Check = (v) => (typeof v === 'boolean' ? v : undefined)
const one =
  (...values: string[]): Check =>
  (v) =>
    typeof v === 'string' && values.includes(v) ? v : undefined
/** A list; items that aren't right are left out. */
const list =
  (item: Check): Check =>
  (v) =>
    Array.isArray(v) ? v.map(item).filter((x) => x !== undefined) : undefined
const texts: Check = (v) =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).filter(([k, x]) => typeof x === 'string' && k !== '__proto__')) : undefined
const matching =
  (re: RegExp): Check =>
  (v) =>
    typeof v === 'string' && re.test(v) ? v : undefined
const id = matching(/^[\w-]{1,64}$/)
/** The name Rust gave a file. */
const fileId = matching(/^[0-9a-f]{16}$/)

function obj<T>(shape: Shape<T>): Check {
  return (v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
    const from = v as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [key, field] of Object.entries(shape) as [string, Field][]) {
      const required = typeof field !== 'function'
      const value = Object.hasOwn(from, key) ? (required ? field.need : field)(from[key]) : undefined
      if (value !== undefined) out[key] = value
      else if (required) return undefined
    }
    return out
  }
}

const DEVICE = one('desktop', 'laptop', 'tablet', 'mobile')
const box = obj<NonNullable<Pick['box']>>({ x: need(num), y: need(num), width: need(num), height: need(num) })

const attachment = obj<Attachment>({
  id: need(fileId),
  kind: need(one('image', 'text', 'pdf')),
  name: need(str),
  mime: need(str),
  size: need(num),
  width: num,
  height: num,
  pages: num,
  chars: num,
  scans: num,
})

const pick = obj<Pick>({
  n: need(num),
  selector: need(str),
  tag: need(str),
  html: need(str),
  styles: need(texts),
  attachmentId: fileId,
  box,
  mime: str,
  width: num,
  height: num,
  rulers: str,
})

const recording = obj<Recording>({
  id: need(fileId),
  durationMs: need(num),
  hasVoice: need(bool),
  transcript: str,
  overview: need(list(fileId)),
  // '' when the thumbnail couldn't be saved.
  poster: need((v) => (v === '' ? v : fileId(v))),
  url: str,
  device: DEVICE,
  width: num,
  height: num,
  frameWidth: num,
  frameHeight: num,
  overviewMs: list(num),
  guides: list(obj<{ axis: 'h' | 'v'; pos: number }>({ axis: need(one('h', 'v')), pos: need(num) })),
  segments: list(obj<RecordingSegment>({ text: need(str), start: need(num), end: need(num) })),
  clicks: list(obj<{ ms: number; label: string }>({ ms: need(num), label: need(str) })),
  summary: str,
})

const toolRun = obj<ToolRun>({
  id: need(str),
  name: need(str),
  args: need(str),
  status: need(one('waiting', 'running', 'done', 'error', 'cancelled')),
  result: str,
  ms: num,
  // Only while a reply runs: never kept.
  streaming: () => undefined,
  output: () => undefined,
  images: list(attachment),
})

const message = obj<Msg>({
  id: need(id),
  role: need(one('user', 'assistant')),
  content: need(str),
  reasoning: str,
  model: str,
  stats: obj<Stats>({ tokens: need(num), tps: need(num), ms: need(num), ttft: num }),
  thinkMs: num,
  error: str,
  errorDetail: str,
  errorCode: str,
  stopped: bool,
  trimmed: num,
  summarized: num,
  stop: str,
  notice: str,
  skill: str,
  rounds: list(obj<Round>({ content: need(str), reasoning: str, thinkMs: num, tools: need(list(toolRun)) })),
  attachments: list(attachment),
  picks: list(pick),
  recording,
  checkpoint: obj<Checkpoint>({ id: need(fileId), files: need(list(str)), undone: bool }),
  usage: obj<Usage>({ input: need(num), output: need(num), cached: num, estimated: bool, cost: num }),
  compare: obj<BeforeAfter>({ before: need(attachment), after: need(attachment), url: need(str) }),
  auto: one('fix'),
  check: obj<PreviewCheck>({
    state: need(one('clean', 'found', 'left', 'asked')),
    errors: need(list(obj<PageError>({ kind: need(one('exception', 'console', 'request', 'overlay', 'load')), text: need(str), where: str }))),
    tries: num,
    url: str,
  }),
  during: bool,
  createdAt: need(time),
})

/** Two messages with one id would break the thread: the whole chat is refused. */
const messages: Check = (v) => {
  if (!Array.isArray(v)) return undefined
  const out = v.map(message) as (Msg | undefined)[]
  return out.every(Boolean) && new Set(out.map((m) => m!.id)).size === out.length ? out : undefined
}

/** Messages that still wait: damaged ones are left out, the chat itself stays. */
const queue: Check = (v) => {
  const seen = new Set<string>()
  const out = (list(message)(v) as Msg[] | undefined)?.filter((m) => m.role === 'user' && !seen.has(m.id) && seen.add(m.id))
  return out?.length ? out : undefined
}

const chat = obj<Chat>({
  id: need(id),
  title: need(str),
  messages: need(messages),
  createdAt: need(time),
  updatedAt: need(time),
  workspace: str,
  // "Allow for this chat" is a permission: it isn't taken from a file.
  allow: () => undefined,
  preview: obj<ChatPreview>({ url: need(str), device: need(DEVICE) }),
  pinned: bool,
  branch: obj<BranchOrigin>({ chatId: need(id), msgId: need(str), title: need(str) }),
  summary: obj<ChatSummary>({ text: need(str), upTo: need(str), model: need(str), createdAt: need(time) }),
  queue,
})

/** A chat from a file, checked, or null when it's damaged. */
export const checkChat = (v: unknown) => (chat(v) as Chat | undefined) ?? null
