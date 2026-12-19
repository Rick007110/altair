/**
 * Providers the UI knows about, in the order they're shown (picker groups,
 * Settings cards). Keys and endpoints live in the backend; this is only what
 * the UI needs to draw and explain them.
 */
export interface ProviderMeta {
  id: string
  name: string
  /** Shorter name where space is tight (setup chips). */
  short?: string
  /** Dot / accent colour. */
  color: string
  kind: 'cloud' | 'local' | 'custom'
  /** Where to create an API key (shown without the protocol). */
  keyUrl?: string
  keyPlaceholder?: string
  /** `.env` variable for the key in the browser build. */
  keyEnv?: string
  /** `.env` variable for the base URL in the browser build. */
  urlEnv?: string
  defaultUrl?: string
  /** One line of help on the Settings card. */
  help: string
  /** Picks a cheap, quick model of this provider for chat titles. */
  fast?: RegExp[]
}

export const PROVIDERS: readonly ProviderMeta[] = [
  {
    id: 'groq',
    name: 'Groq',
    color: '#f55036',
    kind: 'cloud',
    keyUrl: 'https://console.groq.com/keys',
    keyPlaceholder: 'gsk_…',
    keyEnv: 'GROQ_API_KEY',
    help: 'Very fast open models. Also powers speech to text.',
    fast: [/8b-instant/, /instant|scout|20b/],
  },
  {
    id: 'anthropic',
    name: 'Anthropic Claude',
    short: 'Claude',
    color: '#d97757',
    kind: 'cloud',
    keyUrl: 'https://platform.claude.com/settings/keys',
    keyPlaceholder: 'sk-ant-…',
    keyEnv: 'ANTHROPIC_API_KEY',
    help: 'Claude models, billed per token. A Claude Code or claude.ai subscription is not an API key.',
    fast: [/haiku-5-5/, /haiku/],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    color: '#10a37f',
    kind: 'cloud',
    keyUrl: 'https://platform.openai.com/api-keys',
    keyPlaceholder: 'sk-…',
    keyEnv: 'OPENAI_API_KEY',
    help: 'GPT models, billed per token. A ChatGPT subscription is not an API key.',
    fast: [/^gpt-[\d.]+o?-mini$/, /nano/, /mini/],
  },
  {
    id: 'xai',
    name: 'xAI',
    color: '#c9cbd6',
    kind: 'cloud',
    keyUrl: 'https://console.x.ai',
    keyPlaceholder: 'xai-…',
    keyEnv: 'XAI_API_KEY',
    help: 'Grok models.',
    fast: [/mini/, /fast/],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    color: '#4d6bfe',
    kind: 'cloud',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    keyPlaceholder: 'sk-…',
    keyEnv: 'DEEPSEEK_API_KEY',
    help: 'DeepSeek chat and reasoner models.',
    fast: [/deepseek-chat/],
  },
  {
    id: 'lmstudio',
    name: 'LM Studio',
    color: '#a78bfa',
    kind: 'local',
    urlEnv: 'LMSTUDIO_BASE_URL',
    defaultUrl: 'http://localhost:1234/v1',
    help: "Start the server in LM Studio's Developer tab, or run `lms server start`.",
  },
  {
    id: 'ollama',
    name: 'Ollama',
    color: '#e8c07a',
    kind: 'local',
    urlEnv: 'OLLAMA_BASE_URL',
    defaultUrl: 'http://localhost:11434/v1',
    help: 'Install Ollama and run a model, e.g. `ollama run llama3.2`.',
  },
  {
    id: 'unsloth',
    name: 'Unsloth',
    color: '#5ee8a9',
    kind: 'local',
    keyPlaceholder: 'sk-unsloth-…',
    keyEnv: 'UNSLOTH_API_KEY',
    urlEnv: 'UNSLOTH_BASE_URL',
    defaultUrl: 'http://localhost:8888/v1',
    help: 'Run `unsloth studio`, load a model, and add the key from Settings → API in Unsloth Studio.',
  },
  {
    id: 'custom',
    name: 'Custom',
    color: '#2ee6c5',
    kind: 'custom',
    keyPlaceholder: 'optional',
    keyEnv: 'CUSTOM_API_KEY',
    urlEnv: 'CUSTOM_BASE_URL',
    help: 'Any OpenAI-compatible server: OpenRouter, Together, a box on your LAN…',
  },
]

export type ProviderId = string

/** Cloud providers you can pick on the setup screen. */
export const CLOUD_PROVIDERS = PROVIDERS.filter((p) => p.kind === 'cloud')

const FALLBACK: ProviderMeta = { id: '?', name: 'the provider', color: '#8d89a3', kind: 'cloud', help: '' }

export const providerMeta = (id: string): ProviderMeta => PROVIDERS.find((p) => p.id === id) ?? { ...FALLBACK, id, name: id }

/** Registry position, so lists sort the same everywhere (unknown ids go last). */
export const providerOrder = (id: string) => {
  const i = PROVIDERS.findIndex((p) => p.id === id)
  return i < 0 ? PROVIDERS.length : i
}

const isProvider = (id: string) => PROVIDERS.some((p) => p.id === id)

/** `groq:openai/gpt-oss-120b` → { provider: 'groq', model: 'openai/gpt-oss-120b' } */
export function splitModelId(id: string) {
  const i = id.indexOf(':')
  if (i > 0 && isProvider(id.slice(0, i))) return { provider: id.slice(0, i), model: id.slice(i + 1) }
  return { provider: 'groq', model: id }
}

/** Model ids saved before providers existed were all Groq's. */
export function qualify(id: string) {
  if (!id) return id
  const { provider, model } = splitModelId(id)
  return `${provider}:${model}`
}

export const providerOf = (modelId: string) => splitModelId(modelId).provider

/** Claude models take `effort` instead of `temperature`. */
export const isClaudeModel = (modelId: string) => Boolean(modelId) && providerOf(modelId) === 'anthropic'

export const providerName =(modelId: string) => PROVIDERS.find((p) => p.id === providerOf(modelId))?.name ?? 'the provider'

/** `https://console.groq.com/keys` → `console.groq.com/keys` */
export const bareUrl = (url: string) => url.replace(/^https?:\/\//, '')

/** A local server that's running but turned us away (Unsloth Studio without its key). */
export const isLocalKeyMissing = (id: string, status?: number) => status === 401 && providerMeta(id).kind === 'local'
