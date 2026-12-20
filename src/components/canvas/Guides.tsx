import { useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { uid } from '../../lib/types'
import { RULER, type PageLayout } from './DeviceFrame'

/*
 * Guide lines. The page itself is a native webview above all HTML, so the HTML here can't draw
 * over it: a guide is a marker on the ruler plus a thin line through the stage's margins (the
 * part over the page is hidden by the page). The line across the page itself is drawn inside
 * the page, over it, by the preview's isolated-world overlay (`preview_guides`, sent by
 * `PreviewPanel` on every change and on every frame of a drag).
 *
 * `axis: 'y'` is a horizontal line at page y (pulled from the top ruler); `axis: 'x'` a
 * vertical line at page x (pulled from the left ruler). Dragging one back onto the ruler it
 * came from removes it.
 */

export interface Guide {
  id: string
  axis: 'x' | 'y'
  /** Page pixels. */
  pos: number
}

export interface Drag {
  id: string
  axis: 'x' | 'y'
  pos: number
  /** The pointer is over the ruler it came from: letting go there removes it. */
  removing: boolean
  isNew: boolean
}

/** Drag logic: start from a ruler (new guide) or from a guide's line (move it). */
export function useGuideDrag(opts: {
  stage: RefObject<HTMLDivElement | null>
  page: PageLayout
  guides: Guide[]
  setGuides: (next: Guide[]) => void
  onDragStart?: () => void
  onDragEnd?: () => void
}) {
  const { stage, page, guides, setGuides, onDragStart, onDragEnd } = opts
  const [drag, setDrag] = useState<Drag | null>(null)
  const dragRef = useRef<Drag | null>(null)
  const pageRef = useRef(page)
  pageRef.current = page
  const guidesRef = useRef(guides)
  guidesRef.current = guides

  const measure = (axis: 'x' | 'y', e: { clientX: number; clientY: number }) => {
    const r = stage.current?.getBoundingClientRect()
    const p = pageRef.current
    if (!r) return { pos: 0, removing: true }
    const sx = e.clientX - r.left
    const sy = e.clientY - r.top
    const pos = axis === 'y' ? (sy - p.y) / p.scale : (sx - p.x) / p.scale
    const removing = axis === 'y' ? sy < RULER : sx < RULER
    return { pos: Math.max(0, Math.round(pos)), removing }
  }

  const begin = (d: Drag, e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const target = e.currentTarget
    target.setPointerCapture(e.pointerId)
    dragRef.current = d
    setDrag(d)
    onDragStart?.()

    const move = (ev: PointerEvent) => {
      const cur = dragRef.current
      if (!cur) return
      const next = { ...cur, ...measure(cur.axis, ev) }
      dragRef.current = next
      setDrag(next)
    }
    const end = () => {
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', end)
      target.removeEventListener('pointercancel', end)
      const cur = dragRef.current
      dragRef.current = null
      setDrag(null)
      onDragEnd?.()
      if (!cur) return
      const rest = guidesRef.current.filter((g) => g.id !== cur.id)
      setGuides(cur.removing ? rest : [...rest, { id: cur.id, axis: cur.axis, pos: cur.pos }])
    }
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', end)
    target.addEventListener('pointercancel', end)
  }

  const fromRuler = (axis: 'x' | 'y', e: ReactPointerEvent<HTMLElement>) => begin({ id: uid(), axis, isNew: true, ...measure(axis, e) }, e)
  const fromGuide = (g: Guide, e: ReactPointerEvent<HTMLElement>) => begin({ id: g.id, axis: g.axis, pos: g.pos, removing: false, isNew: false }, e)

  return { drag, fromRuler, fromGuide }
}

interface Props {
  page: PageLayout
  stageW: number
  stageH: number
  guides: Guide[]
  drag: Drag | null
  onGuideDown: (g: Guide, e: ReactPointerEvent<HTMLElement>) => void
}

export type ShownGuide = Guide & { live?: boolean; removing?: boolean }

/**
 * The guides as they show now: the one being dragged comes from the drag state, in its own
 * place in the list (moving its element in the DOM would drop the pointer capture).
 */
export function shownGuides(guides: Guide[], drag: Drag | null): ShownGuide[] {
  const live = drag ? { id: drag.id, axis: drag.axis, pos: drag.pos, live: true, removing: drag.removing } : null
  const shown: ShownGuide[] = guides.map((g) => (live && g.id === live.id ? live : g))
  if (live && drag?.isNew) shown.push(live)
  return shown
}

/** The lines, their ruler markers, and a label while one is dragged. */
export function Guides({ page, stageW, stageH, guides, drag, onGuideDown }: Props) {
  const shown = shownGuides(guides, drag)

  return (
    <div className="pv-guides" style={{ width: stageW, height: stageH }}>
      <AnimatePresence initial={false}>
        {shown.map((g) => {
          const at = (g.axis === 'y' ? page.y : page.x) + g.pos * page.scale
          const horizontal = g.axis === 'y'
          return (
            <motion.div
              key={g.id}
              className={`pv-guide ${horizontal ? 'pv-guide--h' : 'pv-guide--v'} ${g.live ? 'pv-guide--live' : ''} ${g.removing ? 'pv-guide--removing' : ''}`}
              style={horizontal ? { top: at } : { left: at }}
              initial={{ opacity: 0 }}
              animate={{ opacity: g.removing ? 0.35 : 1 }}
              exit={{ opacity: 0, transition: { duration: 0.15 } }}
              onPointerDown={(e) => !g.live && onGuideDown(g, e)}
              title={g.live ? undefined : `${horizontal ? 'y' : 'x'} ${g.pos} px: drag to move, drag onto the ruler to remove`}
            >
              <i className="pv-guide__line" />
              <i className="pv-guide__mark" />
              {g.live && (
                <span className="pv-guide__label">
                  {g.removing ? 'Remove' : `${horizontal ? 'y' : 'x'} ${g.pos}`}
                </span>
              )}
            </motion.div>
          )
        })}
      </AnimatePresence>
    </div>
  )
}
