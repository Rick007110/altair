/*
 * A small line diff for the approval card: trims the common start and end, runs an LCS on
 * what's left (or, when that would be too big, shows it as removed then added), and groups
 * the changes into hunks with a few lines of context.
 */

export interface DiffLine {
  kind: ' ' | '+' | '-'
  text: string
  /** Line number in the old file. */
  a?: number
  /** Line number in the new file. */
  b?: number
}

export interface Hunk {
  /** Unchanged lines left out before this hunk. */
  skipped: number
  lines: DiffLine[]
}

export interface Diff {
  hunks: Hunk[]
  /** Unchanged lines left out after the last hunk. */
  skippedAfter: number
  added: number
  removed: number
  /** The highest line number shown, for the gutter width. */
  maxNo: number
}

const CONTEXT = 3
/** Above this many cells the LCS table gets too big; fall back to "all removed, all added". */
const MAX_CELLS = 4_000_000

function lines(text: string): string[] {
  if (!text) return []
  const l = text.split(/\r?\n/)
  if (l[l.length - 1] === '') l.pop()
  return l
}

function middle(a: string[], b: string[]): Array<' ' | '+' | '-'> {
  const n = a.length
  const m = b.length
  if (!n) return Array(m).fill('+')
  if (!m) return Array(n).fill('-')
  if (n * m > MAX_CELLS) return [...Array(n).fill('-'), ...Array(m).fill('+')]
  // dp[i][j]: LCS length of a[i..] and b[j..]. min(n, m) <= 2000 here, so 16 bits are plenty.
  const w = m + 1
  const dp = new Uint16Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1])
    }
  }
  const ops: Array<' ' | '+' | '-'> = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push(' ')
      i++
      j++
    } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
      ops.push('-')
      i++
    } else {
      ops.push('+')
      j++
    }
  }
  while (i++ < n) ops.push('-')
  while (j++ < m) ops.push('+')
  return ops
}

/** `oldText` null: a new file, every line added. */
export function lineDiff(oldText: string | null, newText: string): Diff {
  const a = lines(oldText ?? '')
  const b = lines(newText)
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++

  const all: DiffLine[] = []
  let ai = 0
  let bi = 0
  const push = (kind: DiffLine['kind']) => {
    if (kind === ' ') all.push({ kind, text: a[ai], a: ++ai, b: ++bi })
    else if (kind === '-') all.push({ kind, text: a[ai], a: ++ai })
    else all.push({ kind, text: b[bi], b: ++bi })
  }
  for (let k = 0; k < pre; k++) push(' ')
  for (const op of middle(a.slice(pre, a.length - suf), b.slice(pre, b.length - suf))) push(op)
  for (let k = 0; k < suf; k++) push(' ')

  // Keep every change plus CONTEXT unchanged lines on each side of it.
  const keep = new Uint8Array(all.length)
  let added = 0
  let removed = 0
  all.forEach((l, k) => {
    if (l.kind === ' ') return
    if (l.kind === '+') added++
    else removed++
    for (let c = Math.max(0, k - CONTEXT); c <= Math.min(all.length - 1, k + CONTEXT); c++) keep[c] = 1
  })

  // A gap of one or two unchanged lines between hunks reads better shown than folded.
  for (let k = 0; k < all.length; k++) {
    if (keep[k]) continue
    let e = k
    while (e < all.length && !keep[e]) e++
    if (k > 0 && e < all.length && e - k <= 2) keep.fill(1, k, e)
    k = e
  }

  const hunks: Hunk[] = []
  let skipped = 0
  let current: Hunk | null = null
  let maxNo = 0
  all.forEach((l, k) => {
    if (!keep[k]) {
      skipped++
      current = null
      return
    }
    if (!current) {
      current = { skipped, lines: [] }
      hunks.push(current)
      skipped = 0
    }
    current.lines.push(l)
    maxNo = Math.max(maxNo, l.a ?? 0, l.b ?? 0)
  })
  return { hunks, skippedAfter: skipped, added, removed, maxNo }
}
