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

export interface Msg {
  id: string
  role: Role
  content: string
  reasoning?: string
  model?: string
  stats?: Stats
  thinkMs?: number
  error?: string
  stopped?: boolean
  /** Older messages left out of the request to fit the model's token limit. */
  trimmed?: number
  /** Why the reply ended, as the provider said it (`end_turn`, `max_tokens`, `refusal`, `length`, …). */
  stop?: string
  /** Something the provider wants the user to know, e.g. a fallback model answered. */
  notice?: string
  /** User messages: the skill picked with "/" for this message. */
  skill?: string
  /** Tool rounds before the final answer, in order. The final answer stays in `content`. */
  rounds?: Round[]
  /** User messages: files sent with it. Only these details are saved; the bytes live in Rust. */
  attachments?: Attachment[]
  createdAt: number
}

/** A file sent with a message (docs/CONTRACT-attachments.md §5). `id` names the file Rust keeps. */
export interface Attachment {
  id: string
  kind: 'image' | 'text'
  name: string
  mime: string
  size: number
  width?: number
  height?: number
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
}

export interface ModelInfo {
  /** `provider:model` */
  id: string
  provider: string
  owner: string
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
}

export const NEW_TITLE = 'New chat'

export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
