import { useSyncExternalStore } from 'react'

/*
 * Skills (docs/CONTRACT-skills.md): saved instructions in the Agent Skills
 * format, a SKILL.md file with YAML frontmatter and a markdown body.
 * One store for the whole app, so every useSkills() sees the same list.
 */

export interface Skill {
  id: string
  /** From the frontmatter: lowercase letters, digits and hyphens. */
  name: string
  description: string
  /** The markdown after the frontmatter. */
  body: string
  source: 'gallery' | 'upload' | 'written'
  /** Gallery skills: lets the gallery show "Added". */
  galleryId?: string
  enabled: boolean
  createdAt: number
  updatedAt: number
}

/** What a SKILL.md holds. */
export interface SkillFields {
  name: string
  description: string
  body: string
}

export interface ParseError {
  error: string
  /** A bad name gets the slugified version offered here. */
  suggestedName?: string
  /** Whatever could be read, so the user can fix it in the editor. */
  partial?: Partial<SkillFields>
}

export type ParseResult = SkillFields | ParseError

export const isParseError = (r: ParseResult): r is ParseError => 'error' in r

export const STORAGE_KEY = 'harness.skills'
export const NAME_MAX = 64
export const DESCRIPTION_MAX = 1024
/** One skill's body. */
export const BODY_MAX_BYTES = 64 * 1024
/** The whole store. */
export const STORE_MAX_BYTES = 512 * 1024

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

const encoder = new TextEncoder()
export const byteSize = (text: string) => encoder.encode(text).length

const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36)

/* -------------------------------------------------------------------------- */
/* Names                                                                      */
/* -------------------------------------------------------------------------- */

/** "Meeting Notes (v2)!" → "meeting-notes-v2". */
export function slugify(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, NAME_MAX)
    .replace(/-+$/, '')
}

/** Slugify while someone types: like slugify, but a trailing hyphen may stay so "meeting-" can become "meeting-notes". */
export function slugifyTyping(text: string): string {
  const trailing = /[^a-z0-9]$/i.test(text) && /[a-z0-9]/i.test(text)
  const slug = slugify(text)
  return trailing && slug.length < NAME_MAX ? `${slug}-` : slug
}

/** Why a name can't be used, or null when it's fine. Pass the other skills to check it's unique. */
export function nameProblem(name: string, others: Skill[] = [], selfId?: string): string | null {
  if (!name) return 'Give it a name.'
  if (name.length > NAME_MAX) return `Names can be at most ${NAME_MAX} characters.`
  if (!NAME_RE.test(name)) {
    if (/^-|-$/.test(name)) return 'A name can’t start or end with a hyphen.'
    if (name.includes('--')) return 'Use single hyphens between words.'
    return 'Use lowercase letters, digits and hyphens only.'
  }
  if (others.some((s) => s.name === name && s.id !== selfId)) return `You already have a skill called “${name}”.`
  return null
}

export function descriptionProblem(description: string): string | null {
  const d = description.trim()
  if (!d) return 'Say what it does and when to use it.'
  if (d.length > DESCRIPTION_MAX) return `Keep the description under ${DESCRIPTION_MAX} characters (it’s ${d.length}).`
  return null
}

export function bodyProblem(body: string): string | null {
  if (!body.trim()) return 'Write the instructions the AI should follow.'
  const size = byteSize(body)
  if (size > BODY_MAX_BYTES) return `The instructions are ${formatBytes(size)}; the limit is ${formatBytes(BODY_MAX_BYTES)}.`
  return null
}

export const formatBytes = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`)

/** "meeting-notes" → "meeting-notes-2" (or -3, … until it's free). */
export function uniqueName(name: string, skills: Skill[]): string {
  const taken = new Set(skills.map((s) => s.name))
  if (!taken.has(name)) return name
  const base = name.replace(/-\d+$/, '')
  for (let n = 2; ; n++) {
    const suffix = `-${n}`
    const candidate = base.slice(0, NAME_MAX - suffix.length).replace(/-+$/, '') + suffix
    if (!taken.has(candidate)) return candidate
  }
}

/* -------------------------------------------------------------------------- */
/* SKILL.md                                                                   */
/* -------------------------------------------------------------------------- */

/** Reads one YAML scalar (plain, 'single' or "double" quoted). */
function readScalar(raw: string): string {
  const v = raw.trim()
  if (v.startsWith('"')) {
    const end = findClosingQuote(v)
    const inner = v.slice(0, end + 1)
    try {
      return JSON.parse(inner) as string
    } catch {
      // YAML allows escapes JSON doesn't (\x, \e …); keep the text readable instead of failing.
      return inner.slice(1, -1).replace(/\\(["\\/])/g, '$1').replace(/\\n/g, '\n').replace(/\\t/g, '\t')
    }
  }
  if (v.startsWith("'")) {
    let out = ''
    for (let i = 1; i < v.length; i++) {
      if (v[i] === "'") {
        if (v[i + 1] === "'") {
          out += "'"
          i++
        } else break
      } else out += v[i]
    }
    return out
  }
  // Plain scalar: a " #" starts a comment.
  return v.replace(/\s+#.*$/, '').trim()
}

function findClosingQuote(v: string): number {
  for (let i = 1; i < v.length; i++) {
    if (v[i] === '\\') i++
    else if (v[i] === '"') return i
  }
  return v.length - 1
}

/** Joins the lines of a `>` (folded) or `|` (literal) block. */
function readBlock(indicator: string, lines: string[]): string {
  const indents = lines.filter((l) => l.trim()).map((l) => l.match(/^ */)![0].length)
  const indent = indents.length ? Math.min(...indents) : 0
  const body = lines.map((l) => l.slice(indent))
  while (body.length && !body[body.length - 1].trim()) body.pop()
  const literal = indicator.startsWith('|')
  let text: string
  if (literal) text = body.join('\n')
  else {
    // Folded: single newlines become spaces; blank lines stay as paragraph breaks.
    text = ''
    for (let i = 0; i < body.length; i++) {
      const line = body[i]
      if (!line.trim()) text += '\n'
      else if (!text || text.endsWith('\n')) text += line
      else text += ` ${line}`
    }
  }
  return indicator.endsWith('-') ? text.replace(/\n+$/, '') : text
}

/** A small YAML subset: top-level `key: value` pairs. Nested maps, lists and unknown keys are skipped. */
function readFrontmatter(src: string): Record<string, string> {
  const lines = src.split('\n')
  const out: Record<string, string> = {}
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim() || /^\s*#/.test(line) || /^\s/.test(line)) continue
    const m = line.match(/^([A-Za-z0-9_.-]+)\s*:(?:\s+(.*)|\s*)$/)
    if (!m) continue
    const key = m[1].toLowerCase()
    const rest = (m[2] ?? '').trim()

    // Collect the indented (or blank) lines that belong to this key.
    const more: string[] = []
    while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || !lines[i + 1].trim())) more.push(lines[++i])
    while (more.length && !more[more.length - 1].trim()) more.pop()

    if (/^[>|][+-]?\d?\s*(#.*)?$/.test(rest)) out[key] = readBlock(rest.replace(/\s*#.*$/, '').replace(/\d/, ''), more)
    else if (rest.startsWith('"') || rest.startsWith("'")) {
      // A quoted value may run over several lines.
      const joined = [rest, ...more.map((l) => l.trim())].join(' ')
      out[key] = readScalar(joined)
    } else if (rest) {
      // A plain value can continue on indented lines (folded with spaces).
      out[key] = [readScalar(rest), ...more.map((l) => l.trim()).filter(Boolean)].join(' ')
    } else if (more.length && !/^\s*-\s/.test(more[0]) && !/^\s*[A-Za-z0-9_.-]+\s*:/.test(more[0])) {
      out[key] = more.map((l) => l.trim()).filter(Boolean).join(' ')
    }
    // else: a nested map or list (e.g. metadata:) — ignored.
  }
  return out
}

/** Parses a SKILL.md. Tolerant of CRLF, a BOM, quoting, folded descriptions and extra keys. */
export function parseSkillMd(text: string): ParseResult {
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const lead = src.match(/^\s*/)![0]
  const rest = src.slice(lead.length)
  if (!/^---[ \t]*\n/.test(rest)) {
    const body = src.trim()
    const heading = body.match(/^#\s+(.+)$/m)?.[1]
    return {
      error: 'This file has no frontmatter. A SKILL.md starts with a --- block holding its name and description.',
      partial: { name: heading ? slugify(heading) : undefined, body },
    }
  }
  const afterOpen = rest.replace(/^---[ \t]*\n/, '')
  const close = afterOpen.match(/^(?:---|\.\.\.)[ \t]*$/m)
  if (!close || close.index === undefined) {
    return { error: 'The frontmatter never closes. Add a line with --- after the description.', partial: { body: afterOpen.trim() } }
  }
  const fm = readFrontmatter(afterOpen.slice(0, close.index))
  const body = afterOpen
    .slice(close.index + close[0].length)
    .replace(/^\n+/, '')
    .trimEnd()
  const name = (fm.name ?? '').trim()
  const description = (fm.description ?? '').replace(/\s+$/, '').replace(/^\s+/, '')
  const partial: Partial<SkillFields> = { name: name || undefined, description: description || undefined, body }

  if (!name) return { error: 'The frontmatter has no name. Add a line like “name: my-skill”.', partial }
  if (!description) return { error: 'The frontmatter has no description. Add one that says what the skill does and when to use it.', partial }
  if (!NAME_RE.test(name) || name.length > NAME_MAX) {
    const suggestedName = slugify(name)
    return {
      error: `“${name}” isn’t a valid skill name. Names use lowercase letters, digits and hyphens.`,
      suggestedName: suggestedName || undefined,
      partial: { ...partial, name: suggestedName || undefined },
    }
  }
  const dp = descriptionProblem(description)
  if (dp) return { error: dp, partial }
  const bp = bodyProblem(body)
  if (bp) return { error: body.trim() ? bp : 'The file has no instructions after the frontmatter.', partial }
  return { name, description, body }
}

/** Needs quotes to survive as a plain YAML scalar? */
function yamlValue(v: string): string {
  const plain = /^[^\s\-?:,[\]{}#&*!|>'"%@`][^\n]*$/.test(v) && !/: |\s#|:$|\s$/.test(v)
  return plain ? v : JSON.stringify(v)
}

/** The skill as a SKILL.md file, ready to download. */
export function toSkillMd(skill: SkillFields): string {
  return `---\nname: ${skill.name}\ndescription: ${yamlValue(skill.description.trim())}\n---\n\n${skill.body.trim()}\n`
}

/* -------------------------------------------------------------------------- */
/* Store                                                                      */
/* -------------------------------------------------------------------------- */

function isSkill(x: unknown): x is Skill {
  const s = x as Skill
  return !!s && typeof s.id === 'string' && typeof s.name === 'string' && typeof s.description === 'string' && typeof s.body === 'string'
}

function load(): Skill[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const data = JSON.parse(raw) as unknown
    if (!Array.isArray(data)) return []
    return data.filter(isSkill).map((s) => ({
      ...s,
      source: s.source === 'gallery' || s.source === 'upload' ? s.source : 'written',
      enabled: s.enabled !== false,
      createdAt: Number(s.createdAt) || Date.now(),
      updatedAt: Number(s.updatedAt) || Date.now(),
    }))
  } catch {
    return []
  }
}

let current: Skill[] = typeof localStorage === 'undefined' ? [] : load()
const listeners = new Set<() => void>()

function emit() {
  for (const l of listeners) l()
}

/** Saves the list, or explains why it can't (store cap, storage full). */
function commit(next: Skill[]): string | null {
  const json = JSON.stringify(next)
  if (byteSize(json) > STORE_MAX_BYTES && byteSize(json) > byteSize(JSON.stringify(current))) {
    return `Your skills are full (${formatBytes(STORE_MAX_BYTES)} in total). Delete one to make room.`
  }
  try {
    localStorage.setItem(STORAGE_KEY, json)
  } catch {
    return 'The browser’s storage is full, so this couldn’t be saved.'
  }
  current = next
  emit()
  return null
}

// Another window or tab changed the skills.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== STORAGE_KEY) return
    current = load()
    emit()
  })
}

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** The current skills, outside React (e.g. in a tool runner). */
export const getSkills = () => current

export interface SkillInput extends SkillFields {
  source: Skill['source']
  galleryId?: string
  enabled?: boolean
}

/** ask: report a clash · replace: overwrite the skill with that name · keep-both: save the new one as name-2. */
export type ConflictMode = 'ask' | 'replace' | 'keep-both'

export type SaveResult = { ok: true; skill: Skill } | { ok: false; error: string } | { ok: false; conflict: Skill; error: string }

/** Adds a skill. With mode "ask", a name that exists comes back as a conflict to resolve. */
export function addSkill(input: SkillInput, mode: ConflictMode = 'ask'): SaveResult {
  const fields = { name: input.name.trim(), description: input.description.trim(), body: input.body.trim() }
  const problem = nameProblem(fields.name) ?? descriptionProblem(fields.description) ?? bodyProblem(fields.body)
  if (problem) return { ok: false, error: problem }

  const existing = current.find((s) => s.name === fields.name)
  const now = Date.now()
  if (existing && mode === 'ask') return { ok: false, conflict: existing, error: `You already have a skill called “${fields.name}”.` }

  if (existing && mode === 'replace') {
    const skill: Skill = {
      ...existing,
      ...fields,
      source: input.source,
      galleryId: input.galleryId,
      enabled: input.enabled ?? existing.enabled,
      updatedAt: now,
    }
    const error = commit(current.map((s) => (s.id === existing.id ? skill : s)))
    return error ? { ok: false, error } : { ok: true, skill }
  }

  const skill: Skill = {
    id: uid(),
    ...fields,
    name: existing ? uniqueName(fields.name, current) : fields.name,
    source: input.source,
    galleryId: input.galleryId,
    enabled: input.enabled ?? true,
    createdAt: now,
    updatedAt: now,
  }
  const error = commit([skill, ...current])
  return error ? { ok: false, error } : { ok: true, skill }
}

/** Changes a skill. Renaming onto another skill's name is refused. */
export function updateSkill(id: string, patch: Partial<SkillFields>): SaveResult {
  const old = current.find((s) => s.id === id)
  if (!old) return { ok: false, error: 'That skill no longer exists.' }
  const next = {
    ...old,
    ...patch,
    name: (patch.name ?? old.name).trim(),
    description: (patch.description ?? old.description).trim(),
    body: (patch.body ?? old.body).trim(),
  }
  const problem = nameProblem(next.name, current, id) ?? descriptionProblem(next.description) ?? bodyProblem(next.body)
  if (problem) return { ok: false, error: problem }
  const changed = next.name !== old.name || next.description !== old.description || next.body !== old.body
  const skill: Skill = {
    ...next,
    updatedAt: changed ? Date.now() : old.updatedAt,
  }
  const error = commit(current.map((s) => (s.id === id ? skill : s)))
  return error ? { ok: false, error } : { ok: true, skill }
}

export function removeSkill(id: string) {
  commit(current.filter((s) => s.id !== id))
}

export function toggleSkill(id: string, on?: boolean) {
  commit(current.map((s) => (s.id === id ? { ...s, enabled: on ?? !s.enabled } : s)))
}

export type ImportResult = SaveResult | ({ ok: false } & ParseError & { parse: true })

/** Parses a SKILL.md and adds it. Errors come back with whatever could be read. */
export function importSkill(text: string, mode: ConflictMode = 'ask', source: Skill['source'] = 'upload'): ImportResult {
  const parsed = parseSkillMd(text)
  if (isParseError(parsed)) return { ok: false, parse: true, ...parsed }
  return addSkill({ ...parsed, source }, mode)
}

/** All skills plus the actions; every component using it stays in sync. */
export function useSkills() {
  const skills = useSyncExternalStore(subscribe, getSkills, getSkills)
  return {
    skills,
    add: addSkill,
    update: updateSkill,
    remove: removeSkill,
    toggle: toggleSkill,
    import: importSkill,
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers for the chat                                                       */
/* -------------------------------------------------------------------------- */

/** The skill list for the system message, or null when no skill is enabled. Static text, the same on every round. */
export function skillsSystemMessage(skills: Skill[]): string | null {
  const on = skills.filter((s) => s.enabled)
  if (!on.length) return null
  const list = on.map((s) => `- ${s.name}: ${s.description.replace(/\s+/g, ' ').trim()}`).join('\n')
  return [
    'You have skills: saved instructions for particular kinds of tasks. Each one is listed by name with a description of when it applies.',
    'When a request matches a skill, call `use_skill` with its name before answering, then follow its instructions.',
    'Don’t mention skills that don’t apply, and don’t call `use_skill` for a skill that isn’t listed.',
    '',
    'Available skills:',
    list,
  ].join('\n')
}

/** Normalises a name for loose matching: "Meeting Notes", "/meeting_notes" and "meeting-notes" are the same. */
const loose = (name: string) => slugify(name.replace(/^\s*\//, ''))

/** Finds a skill by name: case-insensitive, spaces/underscores count as hyphens. Exact matches win. */
export function findSkill(skills: Skill[], name: string): Skill | undefined {
  const exact = skills.find((s) => s.name === name.trim())
  if (exact) return exact
  const key = loose(name)
  if (!key) return undefined
  return skills.find((s) => loose(s.name) === key)
}

/** The extra system message for a skill picked by hand with "/" (that turn only). */
export function skillTurnMessage(skill: Pick<Skill, 'name' | 'body'>): string {
  return `The user chose the skill “${skill.name}” for this message. Follow its instructions:\n\n${skill.body}`
}

/** What the use_skill tool returns: the body, or an error naming the skills that exist. */
export function skillToolResult(skills: Skill[], name: unknown): { ok: true; skill: Skill; text: string } | { ok: false; text: string } {
  const on = skills.filter((s) => s.enabled)
  const skill = typeof name === 'string' ? findSkill(on, name) : undefined
  if (!skill) {
    const names = on.map((s) => s.name).join(', ')
    return { ok: false, text: `No enabled skill is called “${String(name ?? '')}”.${names ? ` Available: ${names}.` : ' No skills are enabled.'}` }
  }
  return { ok: true, skill, text: skill.body }
}
