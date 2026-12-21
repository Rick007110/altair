# Contract: phase 3c, skills

A **skill** is a set of instructions the AI loads when a task calls for it. It uses the Agent Skills format: one `SKILL.md` file with YAML frontmatter and a markdown body.

```markdown
---
name: meeting-notes            # lowercase letters, digits and hyphens, 1–64 chars, unique
description: Turns rough meeting notes or a transcript into a summary, decisions and action items. Use when the user pastes notes, a transcript or asks to "clean up" a meeting.
---
# Meeting notes
…instructions, examples, templates…
```

## How the AI uses skills (progressive disclosure)

- **The skill list:** every request with at least one enabled skill gets a system message listing each enabled skill's `name` and `description`. It's static text, the same on every round of a reply. It also says: *"When a request matches a skill, call `use_skill` with its name before answering, then follow its instructions."*
- **The `use_skill` tool:** `{ name: string }` returns the skill's body, without its frontmatter. It runs in the UI like `get_datetime`, has its own card ("Used a skill" plus the skill name), and is on whenever tools are on and at least one skill is enabled.
- **Using a skill by hand:** typing `/` at the start of the composer opens a skill menu. Picking one puts a chip above the input. On send, that skill's body goes along as an extra system message for that turn only. It's stored on the user message as `skill: name`, and `toApi` adds it before that user message. This works with models that have no tool support.

## Data (`src/lib/skills.ts`)

```ts
interface Skill {
  id: string            // uid
  name: string          // from frontmatter
  description: string
  body: string          // markdown after the frontmatter
  source: 'gallery' | 'upload' | 'written'
  galleryId?: string    // for gallery skills: lets the gallery show "Added"
  enabled: boolean
  createdAt: number
  updatedAt: number
}
```

- **Storage:** localStorage `harness.skills` (a JSON array). The whole store has a 512 KB cap; a single skill body has a 64 KB cap.
- **Functions:**
  - `parseSkillMd(text) → { name, description, body } | { error }`. Tolerant: CRLF, a BOM, quoted values, folded `>`/`|` descriptions, and unknown frontmatter keys are ignored. It errors clearly on a missing name or description, a bad name (offering the slugified version), or a file with no frontmatter.
  - `toSkillMd(skill)` for download.
  - `slugify`.
  - A hook or store, `useSkills()`, with add, update, remove, toggle and import. Importing a name that already exists asks to replace it or keep both (the copy becomes `name-2`).

## Gallery (built-in, original content written for Harness)

There are 26 skills, each with a real, useful body of 150–600 words and a `group` (`build`, `write`, `learn`, `everyday`) that the gallery filters by. The first twelve were:

| Skill | What it does |
| --- | --- |
| meeting-notes | Summary, decisions and action items |
| email-drafter | Tone presets |
| code-reviewer | A checklist that groups findings by severity |
| explain-like-im-five | Analogies and a quick check question |
| study-flashcards | Q/A cards and a mini quiz |
| travel-planner | Day-by-day tables and a packing list |
| fridge-chef | Recipes from what you have, plus a shopping list |
| commit-message | Conventional commits from a diff |
| sql-helper | Explains or writes a query, watching for dialect pitfalls |
| plain-english-editor | Clearer, shorter rewrites |
| diagram-explainer | Explains systems with mermaid diagrams and charts, using the in-chat visuals |
| dutch-english-translator | Natural Dutch ⇄ English with tone kept, Belgian vs Dutch notes |

Each gallery entry has an icon (lucide), an accent color and a one-line tagline for its card.

## UI (`src/components/skills/…`)

The **Skills** panel is a large sheet like Settings, opened from a **Skills** row in the sidebar footer, above Settings. It has three tabs with a sliding highlight.

### 1. My skills
- A list of cards: icon, name, description, a toggle, and a menu with edit, download `SKILL.md` and delete (delete asks first).
- **Empty state:** a friendly illustration with three buttons (upload, write, browse).
- **Drop zone:** dropping a `.md` file anywhere on the panel shows a glowing overlay saying "Drop SKILL.md to add it". The file is parsed, then a preview card animates in to confirm or fix any errors.
- There's also an "Upload SKILL.md" button that opens a file picker (`.md`, `.markdown`, `text/markdown`).

### 2. Write
An editor with:
- name, slugified as you type, with a live check
- description, with a counter up to 1024
- the body, a monospace textarea with a markdown preview toggle
- a template to start from

Save validates, and Cancel asks before discarding changes. Editing an existing skill opens the same editor.

### 3. Gallery
- A grid of cards with stagger, hover lift and a glow in each card's accent color.
- **Add** gives a burst and turns into "Added ✓". **Preview** opens the full body.
- A search box filters the cards.

### Animation
Everything animates in the app's style: springs, blur-in, `layoutId` highlights. It respects reduced motion and `.no-fx`.

## Desktop note

Tauri's window catches file drops by default. Set `dragDropEnabled: false` on the main window in `tauri.conf.json` so HTML5 drag and drop reaches the page. The coordinator handles this.
