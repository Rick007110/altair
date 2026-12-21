import { useEffect, useState } from 'react'
import { EFFORTS, type Chat, type Msg, type Settings, type ToolSettings } from './types'
import { qualify, splitModelId } from './providers'

export const CHATS_KEY = 'harness.chats'
export const SETTINGS_KEY = 'harness.settings'

export const defaultSettings: Settings = {
  model: '',
  temperature: 0.7,
  effort: 'medium',
  systemPrompt: '',
  effects: true,
  tools: { enabled: true, off: [], askWrites: true },
  visuals: true,
  localLight: true,
  theme: 'system',
  notifyDone: true,
  notifyApproval: true,
  shortcut: 'Ctrl+Shift+Space',
  voice: '',
  voiceRate: 1,
  summarize: true,
  autoFix: true,
  beforeAfter: true,
}

/** Settings a save doesn't have yet, or has with another type, get their default. */
function fillDefaults(s: Settings): Settings {
  const out = { ...s } as unknown as Record<string, unknown>
  for (const [k, v] of Object.entries(defaultSettings)) if (typeof out[k] !== typeof v) out[k] = v
  if (!['dark', 'light', 'system'].includes(String(out.theme))) out.theme = defaultSettings.theme
  return out as unknown as Settings
}

/** Saved tool settings, or the default when they're missing or malformed (settings from before tools). */
function readTools(v: unknown): ToolSettings {
  const t = v as Partial<ToolSettings> | null
  if (!t || typeof t !== 'object') return { ...defaultSettings.tools }
  return {
    enabled: typeof t.enabled === 'boolean' ? t.enabled : true,
    off: Array.isArray(t.off) ? t.off.filter((x): x is string => typeof x === 'string') : [],
    askWrites: typeof t.askWrites === 'boolean' ? t.askWrites : true,
  }
}

/** A tool still "running" or "waiting" in storage never finished (the app closed mid-reply). */
const NOT_RUN = 'Not run: the reply was stopped.'
function settle(m: Msg): Msg {
  const open = (s: string) => s === 'running' || s === 'waiting'
  if (!m.rounds?.some((r) => r.tools.some((t) => open(t.status)))) return m
  return {
    ...m,
    rounds: m.rounds.map((r) => ({
      ...r,
      tools: r.tools.map(({ streaming: _, output: __, ...t }) => (open(t.status) ? { ...t, status: 'cancelled' as const, result: t.result ?? NOT_RUN } : t)),
    })),
  }
}

/** Chats as they're kept: nothing in them still running. */
export const settleChats = (chats: Chat[]): Chat[] =>
  chats.map((c) => ({
    ...c,
    messages: c.messages.map((m) => settle(m.model ? { ...m, model: qualify(m.model) } : m)),
    queue: Array.isArray(c.queue) && c.queue.length ? c.queue : undefined,
  }))

/** Saved settings (or a backup's), with a default for whatever is missing or malformed. */
export function asSettings(parsed: unknown): Settings {
  const merged = fillDefaults({ ...defaultSettings, ...(parsed && typeof parsed === 'object' ? parsed : {}) })
  // Settings saved before effort existed (or with a value we no longer know) get the default.
  const effort = EFFORTS.includes(merged.effort) ? merged.effort : defaultSettings.effort
  return { ...merged, effort, model: qualify(merged.model), tools: readTools(merged.tools) }
}

export function loadChats(): Chat[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(CHATS_KEY) ?? '[]')
    if (!Array.isArray(parsed)) return []
    return settleChats(parsed.filter((c) => c && Array.isArray(c.messages)))
  } catch {
    return []
  }
}

/** Returns false when the browser refuses to store (quota full or blocked). */
export function saveChats(chats: Chat[]): boolean {
  try {
    localStorage.setItem(CHATS_KEY, JSON.stringify(chats))
    return true
  } catch {
    return false
  }
}

export function useSettings() {
  const [settings, setSettings] = useState<Settings>(() => {
    try {
      return asSettings(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}'))
    } catch {
      return defaultSettings
    }
  })
  useEffect(() => {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
    } catch {
      /* storage blocked: settings just won't persist */
    }
  }, [settings])
  return [settings, setSettings] as const
}

/** Preferred defaults, first one available wins. */
export const PREFERRED_MODELS = [
  'groq:openai/gpt-oss-120b',
  'groq:llama-3.3-70b-versatile',
  'groq:moonshotai/kimi-k2-instruct',
  'groq:openai/gpt-oss-20b',
  'groq:llama-3.1-8b-instant',
  // Only reached when there's no Groq key.
  'anthropic:claude-opus-5-5',
  'openai:gpt-5-mini',
  'openai:gpt-4.1-mini',
  'openai:gpt-4o-mini',
  'xai:grok-4',
  'xai:grok-3-mini',
  'deepseek:deepseek-chat',
]

/** `groq:openai/gpt-oss-120b` → `gpt-oss-120b`, `anthropic:claude-opus-5-5` → `Claude Opus 5.5` */
export function prettyModel(id: string) {
  const { provider, model } = splitModelId(id)
  if (provider === 'anthropic') {
    // claude-<family>-<major>[-<minor>][-<yyyymmdd>]
    const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model)
    if (m) return `Claude ${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`
  }
  return model.split('/').pop() ?? model
}

/** The folder picked last; new chats start with it. */
const WORKSPACE_KEY = 'harness.workspace'
export const lastWorkspace = () => localStorage.getItem(WORKSPACE_KEY) || undefined
export const rememberWorkspace = (path: string | undefined) => {
  if (path) localStorage.setItem(WORKSPACE_KEY, path)
  else localStorage.removeItem(WORKSPACE_KEY)
}
