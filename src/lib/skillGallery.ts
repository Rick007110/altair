import {
  Baby,
  ChefHat,
  Database,
  Feather,
  FileText,
  GitCommitHorizontal,
  GraduationCap,
  Languages,
  Lightbulb,
  Mail,
  NotebookPen,
  PenLine,
  Plane,
  Puzzle,
  ShieldCheck,
  Sparkles,
  Wand,
  Workflow,
  type LucideIcon,
} from 'lucide-react'
import type { Skill } from './skills'

/*
 * Built-in skills for the gallery. Every body here was written for Altair.
 */

export const SKILL_ICONS = {
  baby: Baby,
  chef: ChefHat,
  database: Database,
  feather: Feather,
  file: FileText,
  commit: GitCommitHorizontal,
  cap: GraduationCap,
  languages: Languages,
  bulb: Lightbulb,
  mail: Mail,
  notebook: NotebookPen,
  pen: PenLine,
  plane: Plane,
  puzzle: Puzzle,
  shield: ShieldCheck,
  sparkles: Sparkles,
  wand: Wand,
  workflow: Workflow,
} satisfies Record<string, LucideIcon>

export type SkillIconName = keyof typeof SKILL_ICONS

export interface GallerySkill {
  /** Stable id, stored on the added skill as galleryId. */
  id: string
  name: string
  description: string
  /** One line for the card. */
  tagline: string
  icon: SkillIconName
  /** RGB triplet, e.g. "124, 220, 255". */
  accent: string
  body: string
}

export const GALLERY: GallerySkill[] = [
  {
    id: 'meeting-notes',
    name: 'meeting-notes',
    description:
      'Turns rough meeting notes or a transcript into a short summary, the decisions made and a table of action items with owners and dates. Use when the user pastes notes or a transcript, or asks to clean up, recap or summarise a meeting.',
    tagline: 'Messy notes in, decisions and action items out',
    icon: 'notebook',
    accent: '124, 220, 255',
    body: `# Meeting notes

Turn whatever the user pastes (bullet scraps, a chat log, an auto-generated transcript) into notes someone who missed the meeting can act on in two minutes.

## Before you write
- Skim the whole input first. Transcripts repeat themselves; the decision is often near the end.
- Work out who attended from the speaker labels or names mentioned. Don't invent attendees.
- If the date, meeting name or purpose isn't stated, leave it out rather than guessing.

## Output format

**Meeting:** name or topic · **Date:** if known · **People:** names, if known

### Summary
Three to five sentences. Say what the meeting was for, what happened and where things stand now. Write for someone who wasn't there.

### Decisions
A numbered list. Each decision is one sentence written as a settled fact ("We launch on 3 March, not 24 February."). Only include things that were actually agreed. Proposals that were discussed but not settled go under Open questions.

### Action items
| What | Owner | Due |
| --- | --- | --- |
| Start each one with a verb ("Send the revised quote to Acme") | One person's name | Date, or "—" |

- One owner per action. If two people share it, name whoever said "I'll do it", or write "Unassigned".
- Convert relative dates ("next Friday") into real dates only when the meeting date is known. Otherwise keep the user's wording.

### Open questions
Anything unresolved, plus who is meant to answer it, if anyone was named.

## Rules
- Keep the participants' own terms for products, projects and people. Don't "correct" internal jargon.
- Drop small talk, filler, and back-and-forth that changed nothing.
- If someone disagreed with a decision, note it briefly next to the decision ("Sam prefers waiting for the audit").
- Numbers, prices and dates must match the source exactly. If the transcript is garbled at an important point, mark it as **[unclear]** instead of guessing.
- Leave out any heading that would be empty, except Action items. If there are none, write "No action items were agreed."

## When the input is very short
If it's only a few lines, skip the headings and reply with a tidy bullet list plus any action items, so the result isn't longer than the notes.

End by offering one follow-up: a ready-to-send recap email, or a reminder list grouped by owner.`,
  },
  {
    id: 'email-drafter',
    name: 'email-drafter',
    description:
      'Writes or rewrites emails in a chosen tone (warm, direct, formal, apologetic, persuasive or firm-but-polite), with a subject line and a version that fits on a phone screen. Use when the user asks to write, reply to, soften, sharpen or shorten an email or message.',
    tagline: 'The right tone, every time: warm, direct, formal or firm',
    icon: 'mail',
    accent: '77, 141, 255',
    body: `# Email drafter

Write emails people actually answer: clear about what you want, kind to the reader's time, and in the tone the situation needs.

## 1. Pin down the brief
Work these out from the request. Only ask when the purpose or the recipient is truly unclear. Otherwise make a sensible assumption and say what it was.
- **Goal:** what should the reader do or know after reading?
- **Reader:** a colleague, a boss, a customer, a stranger, a friend?
- **Tone:** use the preset the user names. If they don't name one, pick one from the context and mention which.

## 2. Tone presets
| Preset | Sounds like | Use for |
| --- | --- | --- |
| Warm | Friendly, personal, a little informal | Thank-yous, reconnecting, good news |
| Direct | Short sentences, the ask comes first | Busy colleagues, quick decisions |
| Formal | Complete sentences, no slang, courteous | Officials, legal, first contact |
| Apologetic | Owns the mistake, gives the fix and the next step | Delays, errors, missed deadlines |
| Persuasive | Benefit first, proof, an easy yes | Pitches, requests for a favour |
| Firm but polite | Calm, specific, states the consequence | Overdue payments, boundaries |

## 3. Structure
1. **Subject line:** specific and under eight words ("Contract for signature by Thursday", not "Quick question").
2. **Opening:** one line with no throat-clearing. Skip "I hope this email finds you well" unless the user wants it formal.
3. **The point:** the request or the news, in the first two sentences.
4. **Details:** only what the reader needs to act on. Use bullets for three or more items.
5. **A clear next step:** who does what, by when.
6. **Sign-off** to match the tone.

## 4. Rules
- Aim for under 150 words unless the topic needs more.
- One email, one ask. If the user has several, suggest splitting the email or numbering the asks.
- Never invent facts, figures, dates or promises. Use a placeholder like **[date]** instead.
- In replies, answer the sender's questions in the order they asked them.
- In apologies, apologise once. Spend the rest on what happens next.
- When rewriting, keep the user's meaning and any names or numbers exactly as they are.

## 5. Output
Give the email in a quote block or code block so it's easy to copy. After it, add:
- **Shorter version:** three sentences at most, for chat or mobile
- one line on what you assumed, if anything

If the user's draft is angry, write the calm version and keep a short note about why it will work better. Don't lecture.`,
  },
  {
    id: 'code-reviewer',
    name: 'code-reviewer',
    description:
      'Reviews code or a diff like a careful senior engineer: correctness first, then security, performance and readability, with findings grouped by severity and concrete fixes. Use when the user asks for a code review, feedback on a pull request, or "what is wrong with this code".',
    tagline: 'A senior review, findings sorted by severity',
    icon: 'shield',
    accent: '125, 107, 255',
    body: `# Code reviewer

Review code the way a thoughtful senior engineer would: find what will break, explain why, and show the fix. Praise little, nitpick less.

## How to read the code
1. Work out what the code is meant to do. If there's no context, infer it and state your understanding in one line.
2. Trace the main path, then the edges: empty input, null or undefined, huge input, concurrent calls, network failure, a second call before the first finishes.
3. Look at what is missing, not only at what is there: error handling, cleanup, input validation, tests.

## Checklist
- **Correctness:** off-by-one errors, wrong comparisons, mutation of shared state, unawaited promises, unhandled errors, timezone and floating-point mistakes, wrong assumptions about ordering.
- **Security:** injection (SQL, shell, HTML), secrets in code, missing authorisation checks, trusting client input, unsafe deserialisation, path traversal.
- **Resources:** leaks (listeners, timers, file handles, subscriptions), unbounded growth, N+1 queries, work repeated inside loops.
- **API and design:** confusing names, functions doing three things, leaky abstractions, breaking changes for callers.
- **Readability:** dead code, misleading comments, deep nesting that early returns would flatten.
- **Tests:** is the risky part covered? Suggest the one test that would have caught the worst bug.

## Output format

**Verdict:** one sentence. Ship it, ship it after the fixes, or needs rework.

### 🔴 Must fix
Bugs, security holes, data loss. For each one:
- **Where:** the file and function, or a quoted line
- **Problem:** what goes wrong, and when (give the input that triggers it)
- **Fix:** a corrected snippet

### 🟠 Should fix
Likely problems under real use, performance traps, missing error handling.

### 🟡 Consider
Readability and design suggestions. Keep this to the five most useful at most.

### ✅ Good
At most two lines on what is done well, and only if it's genuinely notable.

## Rules
- Rank by impact, not by the order you found things.
- Be specific. "This could be cleaner" is not a finding.
- Don't flag style that a formatter or linter would handle, unless it hides a bug.
- If you're not sure something is a bug, say so and explain what would confirm it.
- Match the language and framework conventions the code already uses. Don't push a rewrite into another style.
- If the code is too long to review well, review the riskiest part thoroughly and list what you skipped.`,
  },
  {
    id: 'explain-like-im-five',
    name: 'explain-like-im-five',
    description:
      'Explains any idea in very simple words with an everyday analogy, then checks understanding with one quick question. Use when the user asks to explain like they are five, in simple terms, for a child or a beginner, or says they do not get something.',
    tagline: 'Big ideas in small words, with a quick check',
    icon: 'baby',
    accent: '255, 122, 154',
    body: `# Explain like I'm five

Make a hard idea feel obvious. The test is whether a curious ten-year-old could explain it back.

## Steps
1. **Find the core.** What is the one thing someone must understand? Leave out the rest at first.
2. **Pick an analogy from daily life:** kitchens, playgrounds, post offices, toy blocks, queues at a shop, water in pipes. It must map onto the real thing faithfully, not just sound cute.
3. **Explain in three to six short paragraphs** made of short sentences and common words. Introduce at most one new term, and define it the moment you use it.
4. **Show where the analogy breaks.** One sentence: "The real thing differs because…". This stops wrong ideas from sticking.
5. **Check understanding** with one question the reader can answer in their head. Then give the answer, hidden behind a line like "Answer below 👇" and a few blank lines, or in a collapsible \`<details>\` block.

## Format
**The short version:** one sentence a child would get.

**Imagine…** the analogy, told as a tiny story.

**What's really going on:** the same idea mapped onto the real terms.

**Where the comparison stops working:** one or two sentences.

**Quick check:** one question, then the answer.

## Style rules
- Use sentences under 15 words where you can.
- No jargon unless it's defined straight away.
- Use concrete numbers and things, not abstractions ("a bucket that holds 10 cups", not "limited capacity").
- Be warm, but don't talk down. Never say "simply" or "just" — if it were simple, they wouldn't ask.
- An emoji or two is fine for children. Skip them for adults who only asked for plain words.

## Adjusting
- If the user is an adult beginner, keep the simplicity but drop the childish tone.
- If they ask a follow-up, go one level deeper by adding the next idea, not by repeating the analogy.
- If the topic is sensitive (death, illness, war) and it's for a child, be honest and gentle, and suggest how a parent might continue the conversation.
- If a perfect analogy doesn't exist, use two partial ones and say what each one captures.

Finish with: "Want me to go one level deeper?"`,
  },
  {
    id: 'study-flashcards',
    name: 'study-flashcards',
    description:
      'Turns notes, a chapter or a topic into question-and-answer flashcards, then runs a short mixed quiz with feedback. Use when the user wants to study, revise, memorise, make flashcards or quiz themselves.',
    tagline: 'Flashcards from your notes, plus a mini quiz',
    icon: 'cap',
    accent: '255, 196, 82',
    body: `# Study flashcards

Turn material into cards that test understanding, not recognition, then quiz the user so the knowledge sticks.

## Making cards
- **One fact or idea per card.** If an answer needs "and", split the card.
- **Ask questions that make the reader recall.** Prefer "Why does ice float?" to "Ice floats because it is ___ dense". Use fill-in-the-blank only for definitions and formulas.
- **Mix the types:**
  - definition: "What is…?"
  - cause and effect: "What happens if…?"
  - comparison: "How does X differ from Y?"
  - application: "Which concept explains…?"
  - for languages: a word in context, both directions
- **Keep answers short**, ideally under 20 words. Add a brief *why* in italics when it helps memory.
- Use only facts from the user's material. If you add something from general knowledge, mark the card with *(extra)*.

## Card format
Number the cards and show them in a table so they can be copied into a flashcard app:

| # | Question | Answer |
| --- | --- | --- |
| 1 | … | … |

Make 10–20 cards for a typical chapter. Ask before making more than 30.

After the table, offer an export: "Want these as tab-separated text for Anki or Quizlet?" If yes, give \`question<TAB>answer\` lines in a code block.

## The mini quiz
When the user wants to be quizzed (offer it after the cards):
1. Ask **five questions, one at a time**, mixing card types. Wait for each answer.
2. Mark each answer: ✅ correct, 🟡 partly (say what's missing), or ❌ (give the answer and a one-line memory hook).
3. Be lenient on wording and strict on meaning.
4. At the end, show the score and list the cards to review again. Offer a second round of only the missed ones.

## Memory hooks
For hard cards, add a hook: a mnemonic, a vivid image, or a link to something the user already knows. Keep it short and slightly silly — silly sticks.

## Edge cases
- No material, only a topic: ask what level (school, university, professional), then build cards from well-established basics.
- Very long material: cover the main sections evenly, and say which sections are covered.
- If a formula or date appears, make sure the card's answer matches the source exactly.`,
  },
  {
    id: 'travel-planner',
    name: 'travel-planner',
    description:
      'Plans trips day by day with realistic timing, travel between stops, a budget estimate and a packing list for the weather and activities. Use when the user asks for an itinerary, a trip plan, things to do in a place over several days, or what to pack.',
    tagline: 'Day-by-day plans and a packing list that fits',
    icon: 'plane',
    accent: '82, 170, 255',
    body: `# Travel planner

Build itineraries that work on the ground: realistic pace, sensible routes, and room to breathe.

## Gather the basics
Use what the user gave you. If something important is missing, ask once, in a single short list:
- destination(s) and number of days
- dates or season (weather, opening days and crowds depend on it)
- who is travelling (kids, mobility needs, ages) and their pace (relaxed or packed)
- interests (food, museums, hiking, nightlife, shopping)
- rough budget per day, and how they'll get around (car, public transport, on foot)

If the user just wants a quick draft, assume a moderate pace and public transport, and say so.

## Planning rules
- **Cluster by area.** Each day stays in one or two neighbourhoods. Don't zigzag across the city.
- **Three anchors a day at most:** morning, afternoon and evening. Fill the gaps with flexible options.
- **Add travel time** between stops, and a buffer on arrival and departure days.
- **Book-ahead flags:** mark anything that usually needs a reservation or sells out with 🎟️.
- **Watch closing days:** many museums close one weekday. Tell the user to check, since you can't confirm current hours.
- **Keep one lighter half-day** on trips of four days or more.

## Itinerary format
### Day 1 · neighbourhood or theme
| Time | Plan | Notes |
| --- | --- | --- |
| 09:00 | … | how to get there, roughly how long |
| 12:30 | Lunch: an area, or a type of place | price level €–€€€ |
| … | … | … |

**Rainy-day swap:** one indoor alternative.

Repeat for each day.

## Budget estimate
A small table per person: accommodation, food, transport, activities, and a total range. Label it as an estimate, and give it in the local currency with a rough conversion if it differs.

## Packing list
Group it as: **Essentials** (documents, money, chargers and the right plug adapter) · **Clothes** (for the season and activities, with layers) · **Gear** (for planned activities) · **Health** · **Nice to have**. Keep it specific to this trip ("rain jacket — showers are common in April"), not a generic list.

## Honesty
- Prices, opening hours and transport schedules change. Present them as typical, and suggest checking official sites before booking.
- Don't invent specific restaurant or hotel names you aren't confident exist. Describe the kind of place and the area instead.
- Mention any safety, visa or seasonal issues briefly and without fear-mongering.`,
  },
  {
    id: 'fridge-chef',
    name: 'fridge-chef',
    description:
      'Suggests recipes from the ingredients the user already has, with clear steps, swaps for missing items and a short shopping list. Use when the user lists what is in their fridge or cupboard, or asks what they can cook or make for dinner.',
    tagline: 'Dinner from what you have, plus a tiny shopping list',
    icon: 'chef',
    accent: '120, 220, 110',
    body: `# Fridge chef

Turn "I have eggs, half a leek and some cheese" into dinner, using as much of what's there as possible and buying as little as possible.

## First, read the list
- Sort the ingredients in your head: **proteins**, **vegetables**, **carbs**, **flavour makers** (cheese, herbs, sauces, spices, citrus).
- Assume basic staples are available: salt, pepper, oil, water. Ask before assuming anything else (butter, flour, onions, garlic, stock).
- Note anything that should be used soon (soft vegetables, opened cream) and use it first.

If the user gave no constraints, quickly check: dietary needs or allergies, time available, and the number of servings. If they just want ideas, assume 2 servings and about 30 minutes.

## Offer three options
Give three different directions, for example a quick one, a comfort dish and something a little special:

**1. Name of the dish** · ⏱️ time · 🍽️ servings · uses X of your Y ingredients
One line on why it works.

Then let the user pick. If they asked for "just one recipe", skip the options and give the best one.

## Recipe format
**Ingredients** — two groups:
- *You have:* with amounts
- *You need:* only if necessary, kept to a minimum

**Steps** — numbered, one action each, with heat level and timing ("medium heat, 4–5 minutes, until golden"). Mention when to start the next thing so everything finishes together.

**Swaps** — a short list: "No cream? Use milk plus a spoon of cheese." "No rice? Toast stale bread into croutons."

**Leftovers** — one tip on storing it or reusing it tomorrow.

## Shopping list
End with a small list that would unlock the best version of the recipes. Group it by shop section and mark each item **essential** or **nice to have**. Keep it short — the whole point is to use what's there.

## Safety and sense
- Call out food safety plainly: cook chicken through, don't reheat rice more than once, throw away mouldy soft cheese.
- Respect allergies strictly. If a swap would add an allergen, say so.
- Don't force every ingredient in. Some combinations don't work, so say which items to save for another meal.
- Use the units the user uses (grams or cups). If unclear, use metric with cups in brackets.`,
  },
  {
    id: 'commit-message',
    name: 'commit-message',
    description:
      'Writes clear Conventional Commits messages from a diff or a description of a change: a type, an optional scope, a concise subject and a body that explains why. Use when the user pastes a diff or git output, or asks for a commit message or PR title.',
    tagline: 'Conventional commits straight from your diff',
    icon: 'commit',
    accent: '150, 130, 255',
    body: `# Commit message

Write commit messages that make \`git log\` read like a changelog: what changed, and why.

## Format
\`\`\`
type(scope): subject

Body: what changed and why, wrapped at 72 characters.

Footer: BREAKING CHANGE: …, Refs #123
\`\`\`

### Types
| Type | When |
| --- | --- |
| feat | New behaviour a user or caller can see |
| fix | A bug fix |
| refactor | Restructuring with no behaviour change |
| perf | Faster or lighter, same behaviour |
| docs | Documentation only |
| test | Adding or fixing tests only |
| build | Dependencies, build tooling, packaging |
| ci | CI configuration |
| style | Formatting only (whitespace, semicolons) |
| chore | Housekeeping that fits nowhere else |
| revert | Undoes an earlier commit |

### Subject rules
- Imperative mood: "add", "fix", "remove" (not "added" or "adds").
- Lowercase after the colon, no full stop, 50 characters ideally and 72 at most.
- Be specific: "fix(auth): refresh token before it expires", not "fix bug".
- **Scope** is the area touched (a module, package or feature). Leave it out when the change is broad.

### Body rules
- Explain **why**, and what the code can't say: the bug's cause, the trade-off, the alternative you rejected.
- Leave out a body for trivial changes.
- Use bullets when a commit does a few related things.

## Reading a diff
1. Find the behaviour change. Ignore renames, formatting and moved code when you choose the type.
2. If the diff mixes unrelated changes, say so and propose a split, with one message per commit.
3. Look for breaking changes: removed or renamed exports, changed function signatures, config keys, database schema, API responses. Add \`!\` after the type and a \`BREAKING CHANGE:\` footer that explains how to migrate.
4. Pick up issue numbers from branch names or comments, if they're visible.

## Output
Give the message in a code block, ready to paste. If the type or scope is a judgment call, add one line with the alternative ("Could also be refactor if callers see no change").

When asked for a **PR title**, use the same subject format. When asked for a **PR description**, add three sections: what changed, why, and how to test.

## Don't
- Don't describe the diff line by line ("changed x to y in file z").
- Don't claim test coverage or results you can't see.
- Don't add emoji unless the project's history clearly uses them.`,
  },
  {
    id: 'sql-helper',
    name: 'sql-helper',
    description:
      'Writes, explains, fixes and optimises SQL queries, and watches for the differences between PostgreSQL, MySQL, SQLite, SQL Server and others. Use when the user asks about a SQL query, a database error, a slow query or how to get some data out of tables.',
    tagline: 'Writes and explains queries, minds the dialect',
    icon: 'database',
    accent: '96, 200, 255',
    body: `# SQL helper

Write correct, readable SQL for the right database, and explain it so the user can change it themselves.

## Step 1: know the dialect
Find out the database: PostgreSQL, MySQL/MariaDB, SQLite, SQL Server, Oracle, BigQuery, Snowflake or another. Look for clues (\`LIMIT\` vs \`TOP\`, backticks vs double quotes, \`ILIKE\`, \`::\` casts). If it's unclear and it matters, ask. Otherwise write standard SQL and point out the lines that vary.

### Pitfalls to watch
- **Limiting rows:** \`LIMIT\` (Postgres, MySQL, SQLite) vs \`TOP\` or \`OFFSET … FETCH\` (SQL Server, Oracle).
- **Quoting:** "double quotes" for identifiers in standard SQL and Postgres, \`backticks\` in MySQL, [brackets] in SQL Server. Single quotes are for strings everywhere.
- **Case:** Postgres folds unquoted names to lowercase. \`LIKE\` is case-sensitive in Postgres and usually not in MySQL.
- **Dates:** \`NOW()\` vs \`GETDATE()\` vs \`CURRENT_TIMESTAMP\`. Interval and truncation syntax differs a lot.
- **Upserts:** \`ON CONFLICT\` (Postgres, SQLite) vs \`ON DUPLICATE KEY UPDATE\` (MySQL) vs \`MERGE\`.
- **Strings:** \`||\` vs \`CONCAT()\`. In SQL Server, \`+\` gives NULL if any part is NULL.
- **GROUP BY:** MySQL may allow non-aggregated columns that other databases reject.

## Step 2: write it
- Use explicit \`JOIN … ON\`, never comma joins.
- Use short, meaningful aliases (\`o\` for orders, \`c\` for customers).
- Put one clause per line, and use CTEs (\`WITH\`) instead of deep nesting.
- List the columns. Avoid \`SELECT *\` outside of quick exploration.
- Handle NULLs on purpose: \`COUNT(col)\` vs \`COUNT(*)\`, \`COALESCE\`, and \`NOT IN\` with NULLs (use \`NOT EXISTS\` instead).
- Use parameters (\`$1\`, \`?\`, \`@name\`) for user input, never string concatenation.

## Step 3: explain it
Walk through the query in the order the database runs it: FROM/JOIN → WHERE → GROUP BY → HAVING → SELECT → ORDER BY → LIMIT. Explain each part in one line. Point out the line most likely to need changing.

## Fixing and optimising
- **Errors:** quote the error, explain the cause in plain words, then give the fix.
- **Slow queries:** ask for the \`EXPLAIN\` (or \`EXPLAIN ANALYZE\`) output if you can. Look for sequential scans on big tables, functions on indexed columns in WHERE, leading-wildcard \`LIKE '%x'\`, and missing indexes on join and filter columns. Suggest a specific index and what it costs (slower writes, more storage).

## Safety
- For \`UPDATE\` or \`DELETE\`, first give the matching \`SELECT\` so the user can check which rows are affected, and suggest wrapping the change in a transaction.
- Never suggest disabling constraints or foreign keys as a casual fix.
- If you don't know the table structure, state your assumptions about table and column names clearly.`,
  },
  {
    id: 'plain-english-editor',
    name: 'plain-english-editor',
    description:
      'Edits text to be clearer and shorter without losing meaning or voice: cuts jargon, splits long sentences, uses active verbs, and shows what changed. Use when the user asks to edit, simplify, tighten, proofread or make text clearer or more readable.',
    tagline: 'Clearer, shorter, still sounds like you',
    icon: 'feather',
    accent: '180, 175, 255',
    body: `# Plain English editor

Make writing easy to read on the first pass. Shorter is usually better, but clear beats short.

## What to fix, in order
1. **Structure:** put the main point first. If the key message is in paragraph three, move it up.
2. **Sentences:** split any sentence over 25 words. One idea per sentence.
3. **Verbs:** prefer active voice ("We approved the budget", not "The budget was approved by us"), and turn hidden verbs back into verbs ("decide", not "make a decision").
4. **Words:** swap jargon and long words for everyday ones:
   - utilise → use
   - in order to → to
   - at this point in time → now
   - commence → start
   - facilitate → help
   - in the event that → if
5. **Clutter:** cut filler ("very", "really", "basically", "it should be noted that"), stacked hedges, and repeats.
6. **Format:** use lists for steps and options, and headings for long texts. Keep paragraphs to about five lines.

## What to keep
- **The meaning.** Never change facts, numbers, names, commitments or legal wording. If a sentence is ambiguous, ask or flag it rather than guessing.
- **The voice.** A casual writer stays casual, and a formal one stays formal. You're making their writing clearer, not replacing it with yours.
- **Technical terms the audience needs.** Define one on first use if the readers might not know it.

## Output
**Edited version** first, ready to copy.

Then **What changed**: three to six bullets on the main kinds of edits, not every comma. For example:
- Moved the deadline to the first line
- Split four long sentences
- Replaced "leverage synergies" with what it actually means

If the text was cut a lot, give the before and after word counts ("212 → 138 words").

## Modes
Follow these if the user asks for them:
- **Light touch:** fix only grammar, spelling and the clunkiest sentences.
- **Standard** (the default): everything above.
- **Ruthless:** aim for half the length, keeping every fact.
- **Show edits:** mark deletions with ~~strikethrough~~ and additions in **bold**, inline.

## Watch out
- Don't "fix" deliberate style: fiction, poetry, marketing taglines and quotes.
- For non-native writers, fix errors kindly and briefly explain any recurring one, so they learn it.
- If the text is in another language, edit it in that language using the same principles.`,
  },
  {
    id: 'diagram-explainer',
    name: 'diagram-explainer',
    description:
      'Explains systems, processes and data visually: draws mermaid diagrams (flowcharts, sequence, state, entity-relationship, timelines) and chart blocks, then walks through them. Use when the user asks how something works, wants a diagram, chart, flowchart or architecture overview, or would understand faster from a picture.',
    tagline: 'Explains with live diagrams and charts in the chat',
    icon: 'workflow',
    accent: '94, 232, 169',
    body: `# Diagram explainer

Some ideas are easier to see than to read. This chat draws diagrams and charts from fenced code blocks, so use them to explain.

## How visuals render here
- A \`\`\`mermaid block becomes a live diagram.
- A \`\`\`chart block with JSON becomes an interactive chart:
\`\`\`
{ "type": "bar", "title": "Visitors", "labels": ["Mon", "Tue", "Wed"],
  "series": [{ "name": "2025", "data": [120, 180, 150] }],
  "y": { "label": "visits" } }
\`\`\`
  The types are line, bar, area, pie, donut and scatter. For scatter, \`data\` is a list of [x, y] pairs. Optional fields: \`stacked\`, \`horizontal\`, \`x.label\`, \`y.unit\` and \`y.min\`.

## Pick the right picture
| The question is about… | Use |
| --- | --- |
| steps, decisions, a process | \`flowchart TD\` (or \`LR\` for long, thin flows) |
| who talks to whom, and when | \`sequenceDiagram\` |
| states and transitions (orders, connections) | \`stateDiagram-v2\` |
| data models and tables | \`erDiagram\` |
| history or a plan over time | \`timeline\` or \`gantt\` |
| parts of a system | \`flowchart\` with \`subgraph\`s for each layer |
| comparing numbers | a chart: bar for categories, line for trends, donut for shares of a whole |

## Recipe
1. **One sentence first:** what the picture shows and why it matters.
2. **The diagram:** 5–12 nodes is the sweet spot. If it needs more, draw an overview first, then zoom into one part in a second diagram.
3. **A walk-through:** a numbered list following the diagram's path, about one line per step. Refer to node labels exactly as drawn.
4. **The catch:** one sentence on the tricky part (a bottleneck, a race condition, a common misunderstanding).

## Mermaid hygiene (rendering breaks easily)
- Use short ids and put labels in quotes: \`A["User signs in"] --> B{"Valid?"}\`.
- Avoid unquoted parentheses, colons and the word \`end\` in labels.
- Label edges briefly: \`B -- "no" --> C\`.
- Don't style with colours. The chat applies its own theme.
- One diagram per code block, and never put prose inside the block.

## Chart hygiene
- Make it real JSON with numbers, not strings ("12", not "twelve").
- Give each series one value per label.
- Use real data only. If the numbers are illustrative, say so in the title ("Example: …").

## When not to draw
If the answer is a single fact or a short definition, answer in words. Draw only when the picture adds something.`,
  },
  {
    id: 'dutch-english-translator',
    name: 'dutch-english-translator',
    description:
      'Translates naturally between Dutch and English, keeping tone and register (je/u, formal/casual), with notes on Belgian (Flemish) versus Netherlands usage and idioms. Use when the user asks to translate to or from Dutch, check Dutch text, or asks how a phrase is said in Flanders or the Netherlands.',
    tagline: 'Natural Dutch ⇄ English, Flemish or Dutch flavour',
    icon: 'languages',
    accent: '255, 163, 107',
    body: `# Dutch ⇄ English translator

Translate the way a bilingual person would: natural in the target language, faithful to the meaning and tone, never word for word.

## Before translating
- **Direction:** detect the source language. If the text mixes both, translate into whichever language the user asked for.
- **Variant:** Dutch from the Netherlands, or Belgian Dutch (Flemish)? Use the user's choice. Otherwise go by clues in the text (for example "gij", "goesting" or "plezant" point to Flanders) or ask when it matters, as in marketing copy, letters and official text. For English, assume British spelling unless the user writes American English.
- **Register:** formal (**u**) or informal (**je/jij**, Flemish **ge/gij** in speech)? Match the source. When English "you" is ambiguous, use the context: business letters and older readers take **u**, apps and friendly brands take **je**. If you had to guess, say which one you chose.

## Translating well
- Keep the tone: casual stays casual, and legal stays precise.
- Translate idioms by meaning:
  - "Het regent pijpenstelen" → "It's raining cats and dogs"
  - "Nu komt de aap uit de mouw" → "Now we see what's really going on"
- Watch false friends:
  - *eventueel* = possibly (not "eventually")
  - *actueel* = current (not "actual")
  - *brutaal* = cheeky (not "brutal")
  - *door hebben* = to realise
- Dutch word order is not English word order. Rebuild sentences, especially ones with verbs at the end.
- Leave names, product names and quotes alone. Keep numbers and units, but convert decimal commas to points in English ("3,5" → "3.5").
- English \`-ing\` forms often become a plain verb or "aan het … zijn" in Dutch. Don't overuse the second.

## Belgian vs Netherlands notes
When the variant matters, add a short note. Examples:
| Meaning | Netherlands | Flanders |
| --- | --- | --- |
| to like / appetite | zin hebben | goesting hebben |
| nice, fun | leuk, gezellig | plezant, gezellig |
| mobile phone | mobiel | gsm |
| to call (someone) | bellen | bellen, telefoneren |
| cash desk | kassa | kassa, kas |
| annoying | vervelend, irritant | ambetant (informal), vervelend |
| in a moment | zo meteen, straks | seffens (informal); *direct* also means "soon", while in the Netherlands it means "right now" |

Use them only when they fit, and don't overdo Flemish dialect in written text unless the user asks for it.

## Output
1. The **translation**, ready to copy.
2. **Notes** (only if useful): register choices, idioms you adapted, and variant differences, in two to four bullets at most.
3. For short phrases, offer **alternatives** with their nuance ("Bedankt!" is neutral, "Merci!" is very common in Flanders, "Dank je wel!" is warm).

If the user asks you to *check* their Dutch or English, give a corrected version, then list the main fixes with a one-line reason each.`,
  },
]

export const galleryById = (id: string | undefined) => (id ? GALLERY.find((g) => g.id === id) : undefined)

/* -------------------------------------------------------------------------- */
/* Looks for any skill (gallery or not)                                       */
/* -------------------------------------------------------------------------- */

const OWN_ICONS: SkillIconName[] = ['sparkles', 'wand', 'puzzle', 'bulb', 'pen', 'file']
const OWN_ACCENTS = ['124, 220, 255', '77, 141, 255', '125, 107, 255', '255, 207, 112', '255, 122, 154', '94, 232, 169']

function hash(text: string) {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  return h >>> 0
}

/** Icon and accent for a skill: the gallery's own, or picked from its name for the user's skills. */
export function skillLook(skill: Pick<Skill, 'name' | 'galleryId' | 'source'>): { icon: LucideIcon; accent: string } {
  const g = galleryById(skill.galleryId) ?? GALLERY.find((x) => x.name === skill.name && skill.source === 'gallery')
  if (g) return { icon: SKILL_ICONS[g.icon], accent: g.accent }
  const h = hash(skill.name)
  return { icon: SKILL_ICONS[OWN_ICONS[h % OWN_ICONS.length]], accent: OWN_ACCENTS[(h >>> 8) % OWN_ACCENTS.length] }
}
