export type Role = 'user' | 'assistant'

export interface Stats {
  tokens: number
  /** tokens per second */
  tps: number
  /** total wall time in ms */
  ms: number
  /** Time to the first word (text or thinking) in ms, from when the request was sent. */
  ttft?: number
}

/** Tokens a reply used, added up over all its rounds (docs/CONTRACT-v070.md §2). */
export interface Usage {
  input: number
  output: number
  /** The part of `input` read from the provider's cache, when it says so. */
  cached?: number
  /** Some or all of it is Altair's own estimate: the provider didn't say. */
  estimated?: boolean
  /**
   * An estimate in US dollars, worked out per request as it was made (prices depend on a request's
   * size and hour). 0 for local models; absent when the price isn't known (`lib/cost.ts`).
   */
  cost?: number
}

/** A summary of a chat's oldest messages, sent to the model in their place. */
export interface ChatSummary {
  text: string
  /** The id of the last message it covers. */
  upTo: string
  model: string
  createdAt: number
}

/** The chat a branch was made from. */
export interface BranchOrigin {
  chatId: string
  /** The last message both chats share (its id in the original chat). */
  msgId: string
  title: string
}

/** Screenshots of the preview from before and after a reply's changes; both are attachment files. */
export interface BeforeAfter {
  before: Attachment
  after: Attachment
  url: string
}

/** An error in the preview's page, as the UI shows it and the model gets it (docs: `lib/autofix.ts`). */
export interface PageError {
  kind: 'exception' | 'console' | 'request' | 'overlay' | 'load'
  text: string
  /** The page's own file it points at. */
  where?: string
}

/**
 * The preview after a reply's changes: `clean`, `found` (errors, with a button to have them fixed),
 * `left` (Altair stopped trying after `tries`), or, on the automatic message itself, `asked`.
 */
export interface PreviewCheck {
  state: 'clean' | 'found' | 'left' | 'asked'
  errors: PageError[]
  tries?: number
  /** The page's address. */
  url?: string
}

export interface Msg {
  id: string
  role: Role
  content: string
  reasoning?: string
  model?: string
  stats?: Stats
  thinkMs?: number
  error?: string
  /** The server's own words when `error` rewords them (local servers), shown under "Details". */
  errorDetail?: string
  /** What went wrong (`not_loaded`, `context_full`…), for the error card's fix button. */
  errorCode?: string
  stopped?: boolean
  /** Older messages left out of the request to fit the model's token limit. */
  trimmed?: number
  /** Older messages the chat's summary stood in for. */
  summarized?: number
  /** Why the reply ended, as the provider said it (`end_turn`, `max_tokens`, `refusal`, `length`, …), or `queued`: a queued message went in after its tools. */
  stop?: string
  /** Something the provider wants the user to know, e.g. a fallback model answered. */
  notice?: string
  /** User messages: the skill picked with "/" for this message. */
  skill?: string
  /** Tool rounds before the final answer, in order. The final answer stays in `content`. */
  rounds?: Round[]
  /** User messages: files sent with it. Only these details are saved; the bytes live in Rust. */
  attachments?: Attachment[]
  /** User messages: elements picked in the preview (docs/CONTRACT-canvas.md §3), numbered from 1. */
  picks?: Pick[]
  /** User messages: a screen recording of the preview (docs/CONTRACT-recording.md §3). */
  recording?: Recording
  /** Assistant replies that changed files: their undo point (docs/CONTRACT-changes.md §3). */
  checkpoint?: Checkpoint
  /** Assistant replies: tokens used over all rounds. */
  usage?: Usage
  /** Assistant replies that changed the page: how it looked before and after. */
  compare?: BeforeAfter
  /** User messages Altair sent by itself, to have errors in the preview fixed. */
  auto?: 'fix'
  /** What the preview check after this reply found; on an automatic message, what it asks to fix. */
  check?: PreviewCheck
  /** User messages that waited in the queue and went in between tool rounds; the model is told so. */
  during?: boolean
  createdAt: number
}

/** One reply's undo point: the id Rust keeps it under and the files it changed (as Rust names them). */
export interface Checkpoint {
  id: string
  files: string[]
  /** Undone and not redone yet. */
  undone?: boolean
}

/** A piece of a recording's transcript; times in seconds from the clip's start. */
export interface RecordingSegment {
  text: string
  start: number
  end: number
}

/**
 * A screen recording of the preview. The clip's frames, timeline and video live in Rust
 * (`<app data>/recordings/<id>/`); `poster` and `overview` are attachment files. The fields
 * after `poster` are extras for the player and for what the model reads.
 */
export interface Recording {
  id: string
  durationMs: number
  hasVoice: boolean
  transcript?: string
  /** Up to 8 frames (pointer drawn in) the model gets with the message. */
  overview: string[]
  /** The thumbnail; '' when it couldn't be saved. */
  poster: string
  url?: string
  device?: PreviewDevice
  /** The page's CSS size while recording. */
  width?: number
  height?: number
  /** Pixel size of the frames (and the video). */
  frameWidth?: number
  frameHeight?: number
  /** When each overview frame was taken (ms), in the order of `overview`. */
  overviewMs?: number[]
  /** The user's guides (viewport CSS px) when it was recorded; drawn on the frames with the rulers. */
  guides?: { axis: 'h' | 'v'; pos: number }[]
  /** Captions. */
  segments?: RecordingSegment[]
  /** Markers on the player's timeline. */
  clicks?: { ms: number; label: string }[]
  /** Narration paired with the pointer, then the timeline: the text inside <page-data> for the model. */
  summary?: string
}

/** The preview's device sizes (docs/CONTRACT-canvas.md §1). */
export type PreviewDevice = 'desktop' | 'laptop' | 'tablet' | 'mobile'

/** A chat's preview panel: open when set. */
export interface ChatPreview {
  /** The local address it shows ('' until one is entered or a dev server prints one). */
  url: string
  device: PreviewDevice
}

/**
 * An element picked in the preview. The crop is an attachment file (`attachmentId`); the
 * rest is what the page said about it. `box`, `mime`, `width` and `height` are extras for
 * the chip and the token budget.
 */
export interface Pick {
  n: number
  selector: string
  tag: string
  /** Outer HTML, trimmed to 2 KB. */
  html: string
  /** Key computed styles. */
  styles: Record<string, string>
  attachmentId?: string
  box?: { x: number; y: number; width: number; height: number }
  mime?: string
  width?: number
  height?: number
  /** The rulers' numbers on the crop, in words (`rulerNote`). */
  rulers?: string
}

/** A file sent with a message (docs/CONTRACT-attachments.md §5). `id` names the file Rust keeps. */
export interface Attachment {
  id: string
  kind: 'image' | 'text' | 'pdf'
  name: string
  mime: string
  size: number
  width?: number
  height?: number
  /** PDFs: how many pages it has. */
  pages?: number
  /** PDFs: how much text it holds (characters), as far as it was read. */
  chars?: number
  /** PDFs: how many of the pages read are pictures without text (a scan). */
  scans?: number
}

/** `waiting`: an approval card, until the user allows or declines it. */
export type ToolStatus = 'waiting' | 'running' | 'done' | 'error' | 'cancelled'

/** One tool call and its outcome. `result` is the exact text the model got back. */
export interface ToolRun {
  id: string
  name: string
  /** Raw JSON text, as the model wrote it. */
  args: string
  status: ToolStatus
  result?: string
  /** How long the tool ran. */
  ms?: number
  /** While the model is still writing the arguments (in memory during a reply only). */
  streaming?: boolean
  /** Live command output while it runs (in memory during a reply only). */
  output?: string
  /** Images the tool returned (preview screenshots), kept as attachment files. */
  images?: Attachment[]
}

/** One model turn that asked for tools: its text, its thinking and the calls it made. */
export interface Round {
  content: string
  reasoning?: string
  thinkMs?: number
  tools: ToolRun[]
}

export interface ToolSettings {
  /** Master switch: off sends no tools at all. */
  enabled: boolean
  /** Names of the tools the user switched off. */
  off: string[]
  /** Show an approval card before writing or editing a file. */
  askWrites: boolean
}

export interface Chat {
  id: string
  title: string
  messages: Msg[]
  createdAt: number
  updatedAt: number
  /** The workspace folder (absolute path) file tools and commands work in. */
  workspace?: string
  /** Tools the user allowed for the whole chat ("Allow for this chat"). */
  allow?: string[]
  /** The preview panel, when it's open for this chat. */
  preview?: ChatPreview
  /** Pinned to the top of the sidebar. */
  pinned?: boolean
  branch?: BranchOrigin
  summary?: ChatSummary
  /** User messages waiting to be sent, in order (lib/queue.ts). */
  queue?: Msg[]
}

export interface ModelInfo {
  /** `provider:model` */
  id: string
  provider: string
  owner: string
  /**
   * Context window in tokens, when the provider says it (Groq, Claude, Unsloth's list, LM Studio's
   * own API). A local model's live window comes from `modelContext` (see `lib/context.ts`).
   */
  context?: number
  /** True when the model can see images; false or absent means unknown or no. */
  vision?: boolean
}

/** What the backend says about one provider (keys never leave the backend). */
export interface ProviderState {
  id: string
  /** Display name; the user's own for `custom`. */
  name: string
  hasKey: boolean
  needsKey: boolean
  baseUrl: string
  urlEditable: boolean
  local: boolean
}

/** A provider whose model list failed to load. */
export interface ProviderProblem {
  provider: string
  message: string
  status: number
}

/** How hard Claude thinks before answering. */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

export type Theme = 'dark' | 'light' | 'system'

export interface Settings {
  model: string
  temperature: number
  /** Used instead of temperature for Claude models. */
  effort: Effort
  systemPrompt: string
  effects: boolean
  tools: ToolSettings
  /** Replies may draw diagrams, charts and widgets (and the model is told it can). */
  visuals: boolean
  /** Models on the user's own PC get no visuals hint and no tools, so they answer sooner. */
  localLight: boolean
  theme: Theme
  /** Windows notifications while Altair isn't the window in front. */
  notifyDone: boolean
  notifyApproval: boolean
  /** The global shortcut that brings Altair up, as Tauri writes it ('' = off). */
  shortcut: string
  /** Reading aloud: a voice's `voiceURI` ('' = the system's own choice) and the speed. */
  voice: string
  voiceRate: number
  /** Summarize the oldest messages instead of leaving them out. */
  summarize: boolean
  /** Give errors in the preview back to the model after it changed files. */
  autoFix: boolean
  /** Take screenshots of the preview from before and after a reply's changes. */
  beforeAfter: boolean
}

export const NEW_TITLE = 'New chat'

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
