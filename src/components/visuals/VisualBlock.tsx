import { Component, lazy, Suspense, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'motion/react'
import { AppWindow, ChartColumn, Code2, Download, Maximize2, TriangleAlert, Workflow, X } from 'lucide-react'
import { CopyButton } from '../bits'
import type { VisualDownload, VisualKind, VisualProps } from './types'
import './visual.css'

/** Each renderer loads only when a reply first contains one (Mermaid alone is large). */
const RENDERERS: Record<VisualKind, ComponentType<VisualProps>> = {
  diagram: lazy(() => import('./Diagram')),
  chart: lazy(() => import('./Chart')),
  widget: lazy(() => import('./Widget')),
}

const META: Record<VisualKind, { label: string; icon: ReactNode; source: string }> = {
  diagram: { label: 'Diagram', icon: <Workflow size={14} />, source: 'mermaid' },
  chart: { label: 'Chart', icon: <ChartColumn size={14} />, source: 'json' },
  widget: { label: 'Widget', icon: <AppWindow size={14} />, source: 'html' },
}

/** A renderer that throws while drawing falls back to the source, like a reported error. */
class Catch extends Component<{ onError: (m: string) => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  componentDidCatch(e: Error) {
    this.props.onError(e.message || 'Something went wrong while drawing.')
  }
  render() {
    return this.state.failed ? null : this.props.children
  }
}

async function save(d: VisualDownload) {
  const blob = typeof d.data === 'function' ? await d.data() : d.data
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = d.filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}

interface Props {
  kind: VisualKind
  source: string
  /** The closing fence has arrived; until then a shimmering placeholder stands in. */
  complete: boolean
  /** The block appeared in a live reply (play entrances), not in a saved chat. */
  live: boolean
}

/**
 * The frame around every drawn block: a header with what it is, a source toggle, copy,
 * download and enlarge; the renderer inside; the source with a note when it can't be drawn.
 */
export function VisualBlock({ kind, source, complete, live }: Props) {
  const meta = META[kind]
  const Renderer = RENDERERS[kind]
  const [showSource, setShowSource] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [download, setDownload] = useState<VisualDownload | null>(null)
  const [expanded, setExpanded] = useState(false)
  // Play the entrance only for a block that was still arriving when this frame mounted.
  const animate = useRef(live || !complete).current

  useEffect(() => setError(null), [source])
  useEffect(() => {
    if (!expanded) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setExpanded(false)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [expanded])

  const sourceView = (
    <pre className="visual__source">
      <code>{source}</code>
    </pre>
  )

  const body = (big: boolean) =>
    !complete ? (
      <div className="visual__pending" aria-label={`Drawing ${meta.label.toLowerCase()}…`}>
        <span className="visual__pending-icon">{meta.icon}</span>
        Drawing {meta.label.toLowerCase()}…
      </div>
    ) : error ? (
      <div className="visual__failed">
        <div className="visual__failed-note">
          <TriangleAlert size={14} /> Couldn't draw this {meta.label.toLowerCase()}: {error}
        </div>
        {sourceView}
      </div>
    ) : (
      <Catch key={source} onError={setError}>
        <Suspense fallback={<div className="visual__pending">Loading…</div>}>
          <Renderer source={source} animate={animate} expanded={big} onError={setError} setDownload={setDownload} />
        </Suspense>
      </Catch>
    )

  return (
    <motion.div
      className={`visual visual--${kind}`}
      initial={animate ? { opacity: 0, y: 8, filter: 'blur(6px)' } : false}
      animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
      transition={{ type: 'spring', stiffness: 260, damping: 26 }}
    >
      <div className="visual__head">
        <span className="visual__label">
          {meta.icon}
          {meta.label}
        </span>
        <span className="visual__actions">
          {complete && !error && (
            <button
              type="button"
              className={`visual__toggle ${showSource ? 'is-on' : ''}`}
              onClick={() => setShowSource((s) => !s)}
              aria-pressed={showSource}
              title={showSource ? `Show the ${meta.label.toLowerCase()}` : 'Show the source'}
            >
              <Code2 size={14} />
              {showSource ? meta.label : 'Source'}
            </button>
          )}
          <CopyButton text={source} label="Copy source" className="icon-btn icon-btn--sm" />
          {download && complete && !error && (
            <button type="button" className="icon-btn icon-btn--sm" onClick={() => void save(download)} aria-label={`Download ${download.filename}`} title={`Download ${download.filename}`}>
              <Download size={15} />
            </button>
          )}
          {complete && !error && kind !== 'chart' && (
            <button type="button" className="icon-btn icon-btn--sm" onClick={() => setExpanded(true)} aria-label="Enlarge" title="Enlarge">
              <Maximize2 size={14} />
            </button>
          )}
        </span>
      </div>

      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={showSource ? 'src' : 'view'}
          className="visual__body"
          initial={{ opacity: 0, filter: 'blur(4px)' }}
          animate={{ opacity: 1, filter: 'blur(0px)' }}
          exit={{ opacity: 0, filter: 'blur(4px)' }}
          transition={{ duration: 0.18 }}
        >
          {showSource ? sourceView : expanded ? <div className="visual__pending">Open in the enlarged view</div> : body(false)}
        </motion.div>
      </AnimatePresence>

      {createPortal(
        <AnimatePresence>
          {expanded && (
            <motion.div className="visual-overlay" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setExpanded(false)}>
              <motion.div
                className={`visual-overlay__panel visual--${kind}`}
                initial={{ scale: 0.94, y: 12, filter: 'blur(8px)' }}
                animate={{ scale: 1, y: 0, filter: 'blur(0px)' }}
                exit={{ scale: 0.96, y: 8, opacity: 0 }}
                transition={{ type: 'spring', stiffness: 320, damping: 30 }}
                onClick={(e) => e.stopPropagation()}
                role="dialog"
                aria-label={meta.label}
              >
                <div className="visual__head">
                  <span className="visual__label">
                    {meta.icon}
                    {meta.label}
                  </span>
                  <button type="button" className="icon-btn icon-btn--sm" onClick={() => setExpanded(false)} aria-label="Close" title="Close (Esc)">
                    <X size={15} />
                  </button>
                </div>
                <div className="visual__body visual__body--big">{body(true)}</div>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </motion.div>
  )
}
