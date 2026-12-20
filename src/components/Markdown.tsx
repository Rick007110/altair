import { createContext, memo, useContext, useMemo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { openUrl } from '@tauri-apps/plugin-opener'
import { CopyButton } from './bits'
import { VisualBlock } from './visuals/VisualBlock'
import { visualKind, type VISUAL_LANGS } from './visuals/types'
import { prepareMath, useMath } from './visuals/math'

/** The raw markdown and whether it's still arriving, for blocks that need to know if they're complete. */
const SourceCtx = createContext<{ text: string; streaming: boolean; visuals: boolean }>({ text: '', streaming: false, visuals: true })

type HastNode = {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

/**
 * While streaming, wrap every word in a span so newly arrived words can
 * animate in. React keeps existing spans mounted, so only new words animate.
 */
function rehypeWordFade() {
  const walk = (node: HastNode, inCode: boolean) => {
    if (!node.children) return
    const codeish = inCode || (node.type === 'element' && (node.tagName === 'pre' || node.tagName === 'code'))
    const out: HastNode[] = []
    for (const child of node.children) {
      if (child.type === 'text' && !codeish && child.value) {
        for (const part of child.value.split(/(\s+)/)) {
          if (!part) continue
          if (/^\s+$/.test(part)) out.push({ type: 'text', value: part })
          else out.push({ type: 'element', tagName: 'span', properties: { className: ['w'] }, children: [{ type: 'text', value: part }] })
        }
      } else {
        walk(child, codeish)
        out.push(child)
      }
    }
    node.children = out
  }
  return (tree: HastNode) => walk(tree, false)
}

function textOf(node: HastNode | undefined): string {
  if (!node) return ''
  if (node.type === 'text') return node.value ?? ''
  return (node.children ?? []).map(textOf).join('')
}

const components: Components = {
  pre({ node, children }) {
    const code = (node as HastNode | undefined)?.children?.find((c) => c.tagName === 'code')
    const cls = (code?.properties?.className as string[] | undefined) ?? []
    const tag = cls.find((c) => c.startsWith('language-'))?.slice(9)
    const lang = tag ?? 'code'
    const source = textOf(code).replace(/\n$/, '')
    const visual = visualKind(tag, source)
    if (visual) return <Visual node={node as HastNode & Positioned} kind={visual} source={source} fallback={children} lang={lang} />
    return (
      <div className="codeblock">
        <div className="codeblock__head">
          <span className="codeblock__lang">
            <span className="codeblock__dots" aria-hidden>
              <i />
              <i />
              <i />
            </span>
            {lang}
          </span>
          <CopyButton text={textOf(code)} label="Copy code" className="icon-btn icon-btn--sm" />
        </div>
        <pre>{children}</pre>
      </div>
    )
  },
  a({ children, href }) {
    // Links open in the user's default browser, not in the app window.
    const onClick = (e: React.MouseEvent) => {
      if (!href || !/^https?:/i.test(href)) return
      e.preventDefault()
      void openUrl(href)
    }
    return (
      <a href={href} target="_blank" rel="noreferrer noopener" onClick={onClick}>
        {children}
      </a>
    )
  },
  table({ children }) {
    return (
      <div className="table-wrap">
        <table>{children}</table>
      </div>
    )
  },
}

type Positioned = { position?: { start?: { offset?: number }; end?: { offset?: number } } }

/** A fenced block that draws something: a frame with the drawing, or plain code when visuals are off. */
function Visual({ node, kind, source, fallback, lang }: { node: HastNode & Positioned; kind: (typeof VISUAL_LANGS)[string]; source: string; fallback: React.ReactNode; lang: string }) {
  const { text, streaming, visuals } = useContext(SourceCtx)
  if (!visuals) {
    return (
      <div className="codeblock">
        <div className="codeblock__head">
          <span className="codeblock__lang">{lang}</span>
          <CopyButton text={source} label="Copy code" className="icon-btn icon-btn--sm" />
        </div>
        <pre>{fallback}</pre>
      </div>
    )
  }
  // While a reply streams, a block is complete once its closing fence has arrived.
  const raw = text.slice(node.position?.start?.offset ?? 0, node.position?.end?.offset ?? text.length).trimEnd()
  const fence = raw.match(/^(`{3,}|~{3,})/)?.[1]
  const complete = !streaming || (!!fence && raw.length > fence.length && raw.endsWith(fence) && raw.split('\n').length > 1)
  return <VisualBlock kind={kind} source={source} complete={complete} live={streaming} />
}

const plainPlugins = [rehypeHighlight]
const streamPlugins = [rehypeHighlight, rehypeWordFade]
const remarkPlugins = [remarkGfm]
// With math loaded: KaTeX runs after the word fade (which leaves math, still code, alone) and before highlighting.
type Plugins = NonNullable<Parameters<typeof ReactMarkdown>[0]['rehypePlugins']>
const withMath = (math: ReturnType<typeof useMath>) =>
  math && {
    remark: [remarkGfm, ...math.remark] as Plugins,
    plain: [...math.rehype, rehypeHighlight] as Plugins,
    stream: [rehypeWordFade, ...math.rehype, rehypeHighlight] as Plugins,
  }

export const Markdown = memo(function Markdown({ text: raw, streaming, visuals = true }: { text: string; streaming: boolean; visuals?: boolean }) {
  const math = useMath(raw)
  const mathPlugins = useMemo(() => withMath(math), [math])
  const text = useMemo(() => (math ? prepareMath(raw) : raw), [math, raw])
  return (
    <SourceCtx.Provider value={{ text, streaming, visuals }}>
      <div className={`md ${streaming ? 'md--streaming' : ''}`}>
        <ReactMarkdown
          remarkPlugins={mathPlugins?.remark ?? remarkPlugins}
          rehypePlugins={mathPlugins ? (streaming ? mathPlugins.stream : mathPlugins.plain) : streaming ? streamPlugins : plainPlugins}
          components={components}
        >
          {text}
        </ReactMarkdown>
      </div>
    </SourceCtx.Provider>
  )
})
