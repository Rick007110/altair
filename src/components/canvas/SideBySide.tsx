import { useCallback, useEffect, useRef, type RefObject } from 'react'
import { motion, useReducedMotion } from 'motion/react'
import { Columns3, Globe } from 'lucide-react'
import { SBS_LABEL, previewSbsBounds, previewSbsClose, previewSbsOpen, setSideBySide, type SbsFrameArg, type SbsLayout } from '../../lib/sideBySide'
import './checks.css'

/*
 * Devices side by side (docs/CONTRACT-canvas.md §7): the frames, labels and the places the two
 * extra native pages sit on. The main page (Desktop) is placed by PreviewPanel like always; the
 * extras are placed from here, in step with it (PreviewPanel calls `sync` whenever it places
 * the main one, so covers, animations and drags hide all three together).
 */

export interface SbsHandle {
  /** Sends the extras' places and visibility to Rust (at most once a frame unless `now`). */
  sync: (visible: boolean, now?: boolean) => void
}

interface Props {
  layout: SbsLayout
  /** The main page is open and showing a page: the extras may open. */
  live: boolean
  /** Whether the pages may show now (nothing covers them, nothing animates). */
  visible: () => boolean
  handle: RefObject<SbsHandle | null>
  onError: (message: string) => void
}


export function SideBySide({ layout, live, visible, handle, onError }: Props) {
  const reduce = useReducedMotion()
  const slots = useRef(new Map<string, HTMLDivElement>())
  const ready = useRef(false)
  const lastSent = useRef('')
  const frame = useRef(0)
  const wantVisible = useRef(false)
  const layoutRef = useRef(layout)
  layoutRef.current = layout
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError

  /** The extras' rects in the window, from their slots. */
  const frames = (): SbsFrameArg[] =>
    layoutRef.current.frames.flatMap((f) => {
      if (f.webview === 'preview') return []
      const el = slots.current.get(f.webview)
      if (!el) return []
      const r = el.getBoundingClientRect()
      return [{ label: f.webview, bounds: { x: r.left, y: r.top, width: r.width, height: r.height }, scale: layoutRef.current.scale }]
    })

  const sync = useCallback((vis: boolean, now = false) => {
    wantVisible.current = vis
    const run = () => {
      frame.current = 0
      if (!ready.current) return
      const f = frames()
      const show = wantVisible.current && layoutRef.current.fits
      const key = JSON.stringify(f) + show
      if (key === lastSent.current) return
      lastSent.current = key
      previewSbsBounds(f, show).catch(() => {})
    }
    if (now) {
      cancelAnimationFrame(frame.current)
      run()
    } else if (!frame.current) frame.current = requestAnimationFrame(run)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    handle.current = { sync }
    return () => {
      handle.current = null
    }
  }, [handle, sync])

  // Open the extra pages while the main one is live; close them when that ends or this unmounts.
  useEffect(() => {
    if (!live) return
    let alive = true
    ready.current = false
    lastSent.current = ''
    previewSbsOpen(frames(), false).then(
      () => {
        if (!alive) return
        ready.current = true
        sync(visibleRef.current(), true)
      },
      (e) => {
        if (alive) onErrorRef.current(`Side by side didn't open: ${(e as Error).message}`)
      },
    )
    return () => {
      alive = false
      ready.current = false
      cancelAnimationFrame(frame.current)
      frame.current = 0
      void previewSbsClose().catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live])

  // The tools read the labels and widths.
  useEffect(() => {
    setSideBySide({ frames: layout.frames })
    sync(visibleRef.current())
  }, [layout, sync])

  return (
    <>
      {layout.frames.map((f, i) => (
        <motion.div
          key={f.key}
          className={`pv-sbs__frame pv-sbs__frame--${f.key}`}
          style={{ left: f.x, top: f.y, width: f.w, height: f.h }}
          // Opacity only: a transform would move the slots without a resize to notice it.
          initial={reduce ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.22, delay: reduce ? 0 : i * 0.05 }}
          aria-hidden
        >
          <span className="pv-sbs__label" style={{ height: SBS_LABEL }}>
            <b>{f.label}</b> {f.viewportW} px
            {f.webview === 'preview' && <i className="pv-sbs__main" title="Rulers, guides and pick mode work on this one" />}
          </span>
          {f.webview !== 'preview' && (
            <div
              className="pv-sbs__slot"
              ref={(el) => {
                if (el) slots.current.set(f.webview, el)
                else slots.current.delete(f.webview)
              }}
            >
              <div className="pv-placeholder">
                <Globe size={18} />
              </div>
            </div>
          )}
        </motion.div>
      ))}
      {!layout.fits && (
        <div className="pv-sbs__narrow" role="status">
          <Columns3 size={18} aria-hidden />
          <span>Widen the preview to see Mobile, Tablet and Desktop side by side.</span>
        </div>
      )}
    </>
  )
}
