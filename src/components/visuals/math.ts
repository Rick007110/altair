import { useEffect, useState } from 'react'
import type { Options } from 'react-markdown'

type PluggableList = NonNullable<Options['remarkPlugins']>

/**
 * Math in replies: `$…$`, `$$…$$`, `\(…\)` and `\[…\]`, drawn with KaTeX.
 * remark-math, rehype-katex and KaTeX's CSS load only once a reply contains math markers.
 */

export interface MathPlugins {
  remark: PluggableList
  rehype: PluggableList
}

let loaded: MathPlugins | null = null
let loading: Promise<MathPlugins> | null = null

function loadMath(): Promise<MathPlugins> {
  loading ??= Promise.all([import('remark-math'), import('rehype-katex'), import('katex/dist/katex.min.css'), import('./math.css')]).then(
    ([{ default: remarkMath }, { default: rehypeKatex }]) => {
      loaded = {
        remark: [remarkMath],
        // Unfinished math while a reply streams shows quietly in the muted color, never as a red error.
        rehype: [[rehypeKatex, { throwOnError: false, errorColor: 'var(--muted)', strict: 'ignore' }]],
      }
      return loaded
    },
    (e) => {
      loading = null // try again on the next reply
      throw e
    },
  )
  return loading
}

/** Anything that could be math, outside code. A `$` followed by a digit is a price, not math. */
const MATH_HINT = /\$\$|\\\(|\\\[|(?<![\\$])\$(?![\s\d$])[^$\n]*[^\s\\$]\$/

/** The math plugins once `text` contains math (they load on first need, then stay). */
export function useMath(text: string): MathPlugins | null {
  const needed = loaded === null && MATH_HINT.test(stripCode(text))
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!needed) return
    let live = true
    loadMath().then(
      () => live && setTick((t) => t + 1),
      () => {},
    )
    return () => {
      live = false
    }
  }, [needed])
  return loaded
}

/* ---------- Text preparation ---------- */

/** Splits markdown into code (fenced blocks, inline code spans) and prose, in order. */
function segments(text: string): { code: boolean; text: string }[] {
  const out: { code: boolean; text: string }[] = []
  const push = (code: boolean, t: string) => {
    if (!t) return
    const last = out[out.length - 1]
    if (last && last.code === code) last.text += t
    else out.push({ code, text: t })
  }
  const lines = text.split(/(?<=\n)/)
  let fence: { char: string; len: number } | null = null
  let prose = ''
  const flushProse = () => {
    // Inline code spans: a run of backticks up to the next run of the same length.
    let i = 0
    const re = /`+/g
    let m: RegExpExecArray | null
    while ((m = re.exec(prose))) {
      const run = m[0]
      const close = new RegExp(`(?<!\`)${run}(?!\`)`, 'g')
      close.lastIndex = m.index + run.length
      const c = close.exec(prose)
      if (!c) continue // an unmatched run is literal backticks
      push(false, prose.slice(i, m.index))
      push(true, prose.slice(m.index, c.index + run.length))
      i = c.index + run.length
      re.lastIndex = i
    }
    push(false, prose.slice(i))
    prose = ''
  }
  for (const line of lines) {
    const open = line.match(/^ {0,3}(`{3,}|~{3,})/)
    if (fence) {
      push(true, line)
      const close = line.match(/^ {0,3}(`{3,}|~{3,})\s*$/)
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) fence = null
    } else if (open && !(open[1][0] === '`' && line.slice(line.indexOf(open[1]) + open[1].length).includes('`'))) {
      flushProse()
      fence = { char: open[1][0], len: open[1].length }
      push(true, line)
    } else {
      prose += line
    }
  }
  flushProse()
  return out
}

function stripCode(text: string): string {
  if (!text.includes('`') && !text.includes('~~~')) return text
  return segments(text)
    .filter((s) => !s.code)
    .map((s) => s.text)
    .join('')
}

function prepareProse(t: string): string {
  // A `$` directly followed by a digit is a price ($5, $10): escape it so it never opens math.
  // `$$` (display math) is left alone, as is an already escaped `\$`.
  t = t.replace(/(?<![\\$])\$(?=\d)/g, '\\$')
  // `\[ … \]` on its own lines → display math; elsewhere → inline math.
  t = t.replace(/(^|\n)([ \t]*(?:[-*+]|\d+[.)])?[ \t]*)\\\[([\s\S]+?)\\\]/g, (_, nl: string, lead: string, body: string) => {
    const indent = lead.replace(/\S/g, ' ')
    return `${nl}${lead}$$\n${indent}${body.trim()}\n${indent}$$`
  })
  t = t.replace(/\\\[([\s\S]+?)\\\]/g, (_, body: string) => `$$${body.trim()}$$`)
  // `\( … \)` → inline math. `$$…$$` in running text is inline too, and digits can't trip it.
  t = t.replace(/\\\(([\s\S]+?)\\\)/g, (_, body: string) => `$$${body.trim()}$$`)
  // A line that is only `$$…$$` is meant as display math: give it its own fence lines.
  t = t.replace(/^([ \t]*)\$\$([^\n$]+?)\$\$[ \t]*$/gm, (_, indent: string, body: string) => `${indent}$$\n${indent}${body.trim()}\n${indent}$$`)
  return t
}

/** Prepares markdown for remark-math: escapes prices, converts `\(…\)` and `\[…\]`. Code is untouched. */
export function prepareMath(text: string): string {
  if (!text.includes('$') && !text.includes('\\(') && !text.includes('\\[')) return text
  return segments(text)
    .map((s) => (s.code ? s.text : prepareProse(s.text)))
    .join('')
}
