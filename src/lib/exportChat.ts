import type { Chat, Msg, ToolRun } from './types'

/**
 * A chat as Markdown: title, dates, each message with who said it (and which model), tool calls
 * as collapsible <details> blocks, files listed by name. Images are never embedded.
 * No runtime imports, so it can be tested on its own.
 */

/** A tool result longer than this is trimmed in the export. */
const RESULT_MAX = 1500
const ARGS_MAX = 2000

const when = (ts: number) =>
  new Date(ts).toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })

/** `provider:model-name` → `model-name` */
const modelName = (id?: string) => (id ? id.slice(id.indexOf(':') + 1) : 'assistant')

/** A code fence longer than any run of backticks in `text`. */
function fence(text: string, lang = ''): string {
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), (m) => m[0].length))
  const f = '`'.repeat(longest + 1)
  return `${f}${lang}\n${text.replace(/\s+$/, '')}\n${f}`
}

const trim = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text)

/** Text safe inside an HTML <summary>. */
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** The answer without a leading <think> block. */
function answerOf(content: string): string {
  const t = content.trimStart()
  if (!t.startsWith('<think>')) return content
  const end = t.indexOf('</think>')
  return end === -1 ? '' : t.slice(end + 8).trimStart()
}

function prettyArgs(args: string): string {
  try {
    return JSON.stringify(JSON.parse(args || '{}'), null, 2)
  } catch {
    return args
  }
}

export function toolMarkdown(t: ToolRun, label?: string): string {
  const status = t.status === 'done' ? '' : ` (${t.status})`
  const head = `<summary>Tool: <code>${esc(t.name)}</code>${label ? ` · ${esc(label)}` : ''}${esc(status)}</summary>`
  const out = [`<details>`, head, '', '**Arguments**', '', fence(trim(prettyArgs(t.args), ARGS_MAX), 'json')]
  if (t.result) out.push('', '**Result**', '', fence(trim(t.result, RESULT_MAX)))
  if (t.images?.length) out.push('', `_${t.images.length} image${t.images.length > 1 ? 's' : ''} returned (not included)._`)
  out.push('', '</details>')
  return out.join('\n')
}

function filesLine(m: Msg): string[] {
  const out: string[] = []
  if (m.attachments?.length) {
    const names = m.attachments.map((a) => (a.kind === 'image' ? `${a.name} (image, not included)` : a.name))
    out.push(`_Attachments: ${names.join(', ')}_`)
  }
  if (m.picks?.length) out.push(`_Picked elements: ${m.picks.map((p) => `#${p.n} \`${p.selector}\``).join(', ')}_`)
  if (m.recording) {
    const secs = Math.round(m.recording.durationMs / 1000)
    out.push(`_Screen recording, ${secs} s (video not included)._`)
    if (m.recording.transcript) out.push('', `> Narration: ${m.recording.transcript.replace(/\n+/g, ' ')}`)
  }
  return out
}

export interface ExportOptions {
  /** A tool's friendly label ("Read a file"). */
  toolLabel?: (name: string) => string | undefined
  /** Defaults to now. */
  now?: number
}

export function chatToMarkdown(chat: Chat, opts: ExportOptions = {}): string {
  const out: string[] = [`# ${chat.title.replace(/\n/g, ' ')}`, '']
  const meta = [`Created ${when(chat.createdAt)}`, `exported from Altair ${when(opts.now ?? Date.now())}`]
  if (chat.workspace) meta.push(`folder \`${chat.workspace}\``)
  out.push(`_${meta.join(' · ')}_`, '')

  for (const m of chat.messages) {
    out.push('---', '')
    if (m.role === 'user') {
      out.push(`### ${m.auto === 'fix' ? 'Altair (errors in the preview)' : 'You'} · ${when(m.createdAt)}${m.skill ? ` · skill: ${m.skill}` : ''}`, '')
      if (m.content.trim()) out.push(m.content.trim(), '')
      const files = filesLine(m)
      if (files.length) out.push(...files, '')
      continue
    }
    out.push(`### ${modelName(m.model)} · ${when(m.createdAt)}`, '')
    for (const r of m.rounds ?? []) {
      const text = answerOf(r.content).trim()
      if (text) out.push(text, '')
      for (const t of r.tools) out.push(toolMarkdown(t, opts.toolLabel?.(t.name)), '')
    }
    const answer = answerOf(m.content).trim()
    if (answer) out.push(answer, '')
    if (m.stopped) out.push('_(Stopped.)_', '')
    if (m.error) out.push(`> **Error:** ${m.error.replace(/\n+/g, ' ')}`, '')
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}
