import { getSkills, isParseError, parseSkillMd, type ParseError, type Skill, type SkillFields } from '../../lib/skills'

export type Tab = 'mine' | 'write' | 'gallery'
export const TABS: Tab[] = ['mine', 'write', 'gallery']

/** What the editor holds. `base` is the starting point, to tell whether anything changed. */
export interface Draft extends SkillFields {
  /** Set when editing an existing skill. */
  id?: string
  source: Skill['source']
  galleryId?: string
  base: SkillFields
}

export const emptyFields: SkillFields = { name: '', description: '', body: '' }

export const newDraft = (fields: Partial<SkillFields> = {}, source: Skill['source'] = 'written', galleryId?: string): Draft => {
  const f = { ...emptyFields, ...stripUndefined(fields) }
  return { ...f, source, galleryId, base: { ...emptyFields } }
}

export const draftFor = (skill: Skill): Draft => ({
  id: skill.id,
  name: skill.name,
  description: skill.description,
  body: skill.body,
  source: skill.source,
  galleryId: skill.galleryId,
  base: { name: skill.name, description: skill.description, body: skill.body },
})

export const isDirty = (d: Draft) => d.name !== d.base.name || d.description !== d.base.description || d.body !== d.base.body

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>
}

/** A file (or gallery entry) waiting for the user to confirm, fix or resolve a name clash. */
export type Pending =
  | { kind: 'ready'; key: number; file?: string; fields: SkillFields; source: Skill['source']; galleryId?: string }
  | { kind: 'conflict'; key: number; file?: string; fields: SkillFields; source: Skill['source']; galleryId?: string; existing: Skill }
  | { kind: 'error'; key: number; file?: string; error: ParseError }

let pendingKey = 0
export const nextKey = () => ++pendingKey

/** Checks parsed fields against the current skills: ready, or a name clash. */
export function stage(fields: SkillFields, source: Skill['source'], file?: string, galleryId?: string): Pending {
  const existing = getSkills().find((s) => s.name === fields.name)
  return existing
    ? { kind: 'conflict', key: nextKey(), file, fields, source, galleryId, existing }
    : { kind: 'ready', key: nextKey(), file, fields, source, galleryId }
}

const FILE_MAX = 256 * 1024

/** Reads a dropped or picked file into a pending import. */
export async function readSkillFile(file: File): Promise<Pending> {
  const isMd = /\.(md|markdown)$/i.test(file.name) || file.type === 'text/markdown'
  if (!isMd) {
    return {
      kind: 'error',
      key: nextKey(),
      file: file.name,
      error: { error: `“${file.name}” isn’t a Markdown file. Skills are SKILL.md files (any .md file with a name and description).` },
    }
  }
  if (file.size > FILE_MAX) {
    return { kind: 'error', key: nextKey(), file: file.name, error: { error: `“${file.name}” is ${(file.size / 1024).toFixed(0)} KB. A skill can be at most 64 KB.` } }
  }
  let text: string
  try {
    text = await file.text()
  } catch {
    return { kind: 'error', key: nextKey(), file: file.name, error: { error: `“${file.name}” couldn’t be read.` } }
  }
  const parsed = parseSkillMd(text)
  if (isParseError(parsed)) return { kind: 'error', key: nextKey(), file: file.name, error: parsed }
  return stage(parsed, 'upload', file.name)
}

/** Templates to start writing from. */
export const TEMPLATES: { id: string; label: string; description: string; body: string }[] = [
  {
    id: 'blank',
    label: 'Basic outline',
    description: 'Does X for the user. Use when they ask for X or paste Y.',
    body: `# Skill title

One sentence on what this skill is for.

## When to use it
- The user asks for …
- The user pastes …

## Steps
1. …
2. …
3. …

## Output format
Describe exactly what the answer should look like (headings, a table, a code block).

## Edge cases
- If the input is missing …, ask for it.
- If …, say so instead of guessing.
`,
  },
  {
    id: 'checklist',
    label: 'Review checklist',
    description: 'Reviews X against a checklist and groups findings by importance. Use when the user asks to check, review or audit X.',
    body: `# Review checklist

Check the user's material against the list below. Report only real findings.

## Checklist
- [ ] Criterion one: what good looks like
- [ ] Criterion two
- [ ] Criterion three

## Output
**Verdict:** one sentence.

### Must fix
- **Where:** … **Problem:** … **Fix:** …

### Nice to have
- …

## Rules
- Rank by impact.
- Be specific; quote the part you mean.
- If something can't be checked from what was given, list it under "Couldn't check".
`,
  },
  {
    id: 'voice',
    label: 'Writing voice',
    description: 'Writes in my personal style: tone, words to use and avoid, and formatting. Use whenever the user asks for text in their voice.',
    body: `# My writing voice

Write the way I do.

## Tone
- Friendly and direct, never stiff.
- Short sentences. One idea each.

## Words
- Use: …
- Avoid: …

## Formatting
- Headings only for texts longer than a screen.
- Lists for three or more items.

## Example
> Paste a short paragraph you wrote, so the AI can hear your voice.
`,
  },
  {
    id: 'workflow',
    label: 'Step-by-step workflow',
    description: 'Walks through process X step by step, asking for what it needs. Use when the user wants to do X.',
    body: `# Workflow

Guide the user through this process one step at a time.

## Before starting
Ask for anything missing, in one short list:
- …
- …

## Steps
1. **Step one:** what to do, what to check.
2. **Step two:** …
3. **Step three:** …

Wait for the user to confirm a step before moving on, unless they ask for everything at once.

## Finish
Summarise what was done and suggest one next step.
`,
  },
]
