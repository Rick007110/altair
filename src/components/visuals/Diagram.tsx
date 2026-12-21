import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ImageDown, Minus, Plus, Scan } from 'lucide-react'
import type { VisualProps } from './types'
import { useLook, type Look } from '../../lib/theme'
import { saveFile } from '../../lib/exportFile'
import './diagram.css'

/* ---------- Mermaid, loaded on first use ---------- */

type Mermaid = (typeof import('mermaid'))['default']

const COLORS = {
  dark: {
    bg: '#080b15',
    surface: '#11151f',
    surface2: '#161c2b',
    text: '#eaf0fa',
    line: '#8792a9',
    ember: '#7cdcff',
    pink: '#4d8dff',
    violet: '#7d6bff',
    teal: '#ffcf70',
    second: '#1a2030',
    third: '#10131d',
    faint: '#323b4f',
    note: '#16202a',
    active: '#1f2440',
    grid: '#232b3c',
    taskEdge: '#a89cff',
    activeEdge: '#a8e8ff',
    critEdge: '#8fb6ff',
    cluster: 'rgba(125, 107, 255, 0.06)',
    clusterEdge: 'rgba(125, 107, 255, 0.35)',
    section: 'rgba(125, 107, 255, 0.08)',
    section2: 'rgba(255, 207, 112, 0.06)',
    sectionAlt: 'rgba(255, 255, 255, 0.02)',
    /** Text on the filled task bars of a gantt chart. */
    onTask: '#eaf0fa',
  },
  light: {
    bg: '#f8fbfe',
    surface: '#ffffff',
    surface2: '#ffffff',
    text: '#12233d',
    line: '#5d7090',
    ember: '#3fb4e2',
    pink: '#6b9cf5',
    violet: '#7c6ae6',
    teal: '#d99a1c',
    second: '#edf4fc',
    third: '#f4f8fd',
    faint: '#c9d6e6',
    note: '#fff8e6',
    active: '#e6e2fb',
    grid: '#d5dfeb',
    taskEdge: '#5743cf',
    activeEdge: '#0a7cae',
    critEdge: '#1d57cf',
    cluster: 'rgba(95, 75, 216, 0.05)',
    clusterEdge: 'rgba(95, 75, 216, 0.4)',
    section: 'rgba(95, 75, 216, 0.07)',
    section2: 'rgba(176, 118, 0, 0.08)',
    sectionAlt: 'rgba(20, 54, 108, 0.03)',
    onTask: '#12233d',
  },
}

/** Fill colors for mindmap branches, timeline sections, pie slices and the like. */
const SCALES: Record<Look, string[]> = {
  dark: ['#7d6bff', '#7cdcff', '#ffcf70', '#4d8dff', '#a89cff', '#a8e8ff', '#ffde9a', '#8fb6ff', '#4f45d1', '#2f8fd9', '#c99a3c', '#2d63d1'],
  light: ['#b9aefa', '#9adcf5', '#f7cf7d', '#a3c3fb', '#d6cffc', '#c4ecfa', '#fbe2ae', '#c8dbfd', '#a79cf0', '#8cc8f0', '#e6bd6a', '#94b6f2'],
}

/** Mermaid holds one set of colors at a time: this is the one it was last set up with. */
let mermaidPromise: Promise<Mermaid> | null = null
let mermaidLook: Look | null = null

function cssVar(name: string, fallback: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
}

function loadMermaid(look: Look): Promise<Mermaid> {
  if (mermaidLook !== look) mermaidPromise = null
  mermaidLook = look
  const C = COLORS[look]
  mermaidPromise ??= (async () => {
    const font = cssVar('--font-body', "'Manrope Variable', 'Segoe UI', system-ui, sans-serif")
    // Labels are measured while laying out, so wait for the app's fonts first.
    await document.fonts?.ready
    const { default: mermaid } = await import('mermaid')
    // Dark text on the bright fills, in both looks.
    const onFill = look === 'dark' ? C.bg : C.text
    const vars: Record<string, string | boolean> = {
      darkMode: look === 'dark',
      background: C.bg,
      fontFamily: font,
      fontSize: '14px',
      primaryColor: C.surface2,
      primaryTextColor: C.text,
      primaryBorderColor: C.violet,
      secondaryColor: C.second,
      secondaryTextColor: C.text,
      secondaryBorderColor: C.pink,
      tertiaryColor: C.third,
      tertiaryTextColor: C.text,
      tertiaryBorderColor: C.line,
      mainBkg: C.surface2,
      nodeBorder: C.violet,
      nodeTextColor: C.text,
      textColor: C.text,
      titleColor: C.text,
      lineColor: C.line,
      arrowheadColor: C.line,
      edgeLabelBackground: C.surface,
      clusterBkg: C.cluster,
      clusterBorder: C.clusterEdge,
      // Sequence
      actorBkg: C.surface2,
      actorBorder: C.violet,
      actorTextColor: C.text,
      actorLineColor: C.faint,
      signalColor: C.line,
      signalTextColor: C.text,
      labelBoxBkgColor: C.surface2,
      labelBoxBorderColor: C.pink,
      labelTextColor: C.text,
      loopTextColor: C.text,
      noteBkgColor: C.note,
      noteBorderColor: C.ember,
      noteTextColor: C.text,
      activationBkgColor: C.active,
      activationBorderColor: C.violet,
      sequenceNumberColor: onFill,
      // Gantt
      sectionBkgColor: C.section,
      altSectionBkgColor: C.sectionAlt,
      sectionBkgColor2: C.section2,
      taskBkgColor: C.violet,
      taskBorderColor: C.taskEdge,
      taskTextColor: C.onTask,
      taskTextLightColor: C.text,
      taskTextOutsideColor: C.text,
      taskTextDarkColor: onFill,
      activeTaskBkgColor: C.ember,
      activeTaskBorderColor: C.activeEdge,
      doneTaskBkgColor: C.faint,
      doneTaskBorderColor: C.line,
      critBkgColor: C.pink,
      critBorderColor: C.critEdge,
      gridColor: C.grid,
      todayLineColor: C.teal,
      // State, class, ER
      labelColor: C.text,
      altBackground: C.surface,
      attributeBackgroundColorOdd: C.surface,
      attributeBackgroundColorEven: C.surface2,
      // Pie
      pieTitleTextColor: C.text,
      pieSectionTextColor: onFill,
      pieLegendTextColor: C.text,
      pieStrokeColor: C.bg,
      pieOuterStrokeColor: C.grid,
      pieStrokeWidth: '2px',
      pieOpacity: '0.95',
      // Git graph and charts
      git0: look === 'light' ? SCALES.light[0] : C.violet, // under dark text: also a mind map's center
      git1: C.ember,
      git2: C.teal,
      git3: C.pink,
      scaleLabelColor: onFill,
    }
    SCALES[look].forEach((c, i) => {
      vars[`cScale${i}`] = c
      vars[`cScaleLabel${i}`] = onFill
      vars[`pie${i + 1}`] = c
    })
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      themeVariables: vars,
      fontFamily: font,
    })
    return mermaid
  })().catch((e) => {
    mermaidPromise = null
    throw e
  })
  return mermaidPromise
}

interface Drawn {
  look: Look
  svg: string
  width: number
  height: number
}

/** Renders of the same source are reused (the enlarged view draws the same diagram again). */
const cache = new Map<string, Promise<Drawn>>()
let seq = 0

/** Gantt charts lay out to a fixed 1200 px by default; at the chat's width their text would shrink to nothing. */
const isGantt = (source: string) => /^(?:\s*(?:%%[^\n]*|---[\s\S]*?---))*\s*gantt\b/i.test(source)

function draw(source: string, look: Look, fitWidth?: number): Promise<Drawn> {
  const key = `${look}${fitWidth ?? ''}\u0000${source}`
  let p = cache.get(key)
  if (!p) {
    p = (async () => {
      const mermaid = await loadMermaid(look)
      const id = `harness-diagram-${++seq}`
      try {
        const { svg, width, height } = await mermaid.render(id, source, fitWidth ? { availableWidth: fitWidth } : undefined)
        return { look, svg, width, height }
      } finally {
        // Mermaid 13 renders off-DOM, but never let a stray render (or its error drawing) linger in the page.
        for (const stray of [document.getElementById(id), document.getElementById(`d${id}`)]) if (stray && !stray.closest('.diagram')) stray.remove()
      }
    })()
    cache.set(key, p)
    p.catch(() => cache.delete(key))
    if (cache.size > 40) cache.delete(cache.keys().next().value!)
  }
  return p
}

/** Mermaid's message on one line: "Error at line 2, column 8: Expected a node id, got `(`." */
function oneLine(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e)
  const line = raw.split('\n').map((l) => l.trim()).find(Boolean) ?? 'Mermaid could not read this diagram.'
  return line.length > 220 ? `${line.slice(0, 217)}…` : line
}

/* ---------- Entrance ---------- */

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || !!document.querySelector('.no-fx')

/** The shapes that appear one after another. */
const SHAPES = [
  '.nodes > g',
  '.clusters > g',
  '.participant > .actor-top',
  '.participant > .actor-bottom',
  '.notes > g',
  '.mindmap-node',
  '.timeline-node',
  'rect.task',
  'text.taskText',
  'rect.section',
  'text.sectionTitle',
  'path.pieCircle',
  'text.slice',
  '.legend',
  '.titleText',
  '.pieTitleText',
  '.timeline-title',
].join(',')

/** The connecting lines that draw on after the shapes. */
const LINES = [
  '.edgePaths path:not(.marker)',
  '.edgePaths line',
  '.mindmap-edges path',
  '.messages line',
  '.messages path:not(.arrowhead)',
  '.actor-line',
  '.lineWrapper line',
  '.lineWrapper path:not(.arrowhead)',
].join(',')

/** Bits that belong to the lines and fade in with them: arrowheads and edge labels. */
const WITH_LINES = ['.marker', '.arrowhead', '.edgeLabel', '.messageText', '.edgeLabels > g'].join(',')

function topmost(els: Element[]): Element[] {
  const set = new Set(els)
  return els.filter((el) => {
    for (let p = el.parentElement; p; p = p.parentElement) if (set.has(p)) return false
    return true
  })
}

function matrixOf(el: Element): string {
  const t = (el as SVGGraphicsElement).transform?.baseVal?.consolidate()
  if (!t) return ''
  const m = t.matrix
  return `matrix(${m.a}, ${m.b}, ${m.c}, ${m.d}, ${m.e}, ${m.f}) `
}

/** Nodes fade and scale in one after another (along the diagram's flow), then the lines draw on. */
function playEntrance(svg: SVGSVGElement): Animation[] {
  const anims: Animation[] = []
  const shapes = topmost([...svg.querySelectorAll(SHAPES)])
  const lines = [...svg.querySelectorAll<SVGGeometryElement>(LINES)].filter((l) => typeof l.getTotalLength === 'function')
  const extras = topmost([...svg.querySelectorAll(WITH_LINES)]).filter((el) => !shapes.some((s) => s.contains(el)))

  if (!shapes.length && !lines.length) {
    anims.push(svg.animate([{ opacity: 0, filter: 'blur(6px)', transform: 'scale(0.97)' }, { opacity: 1, filter: 'blur(0)', transform: 'none' }], { duration: 600, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'backwards' }))
    return anims
  }

  // Order shapes along the main direction of the drawing, so the reveal follows the flow.
  const vb = svg.viewBox.baseVal
  const wide = vb && vb.width > vb.height * 1.2
  const placed = shapes.map((el) => {
    const r = (el as SVGGraphicsElement).getBBox?.() ?? { x: 0, y: 0, width: 0, height: 0 }
    const ctm = (el as SVGGraphicsElement).transform?.baseVal?.consolidate()?.matrix
    const cx = r.x + r.width / 2
    const cy = r.y + r.height / 2
    const x = ctm ? ctm.a * cx + ctm.c * cy + ctm.e : cx
    const y = ctm ? ctm.b * cx + ctm.d * cy + ctm.f : cy
    return { el, cx, cy, key: wide ? x * 4 + y : y * 4 + x }
  })
  placed.sort((a, b) => a.key - b.key)

  const n = placed.length
  // Total runs about 0.6–1.2 s: more shapes get a tighter stagger.
  const stagger = n ? Math.max(18, Math.min(70, 420 / n)) : 0
  const nodeDur = 380
  const shapesEnd = n ? stagger * (n - 1) + nodeDur * 0.7 : 0
  const ease = 'cubic-bezier(0.22, 1, 0.36, 1)'

  placed.forEach(({ el, cx, cy }, i) => {
    const base = matrixOf(el)
    const at = (s: number) => `${base}translate(${cx}px, ${cy}px) scale(${s}) translate(${-cx}px, ${-cy}px)`
    const style = (el as SVGElement).style
    style.transformOrigin = '0 0'
    style.transformBox = 'view-box'
    const a = el.animate(
      [
        { opacity: 0, transform: at(0.72) },
        { opacity: 1, transform: at(1.04), offset: 0.7 },
        { opacity: 1, transform: at(1) },
      ],
      { duration: nodeDur, delay: i * stagger, easing: ease, fill: 'backwards' },
    )
    a.onfinish = () => {
      style.transformOrigin = ''
      style.transformBox = ''
    }
    anims.push(a)
  })

  const lineDur = Math.min(520, 300 + lines.length * 12)
  const lineStagger = lines.length ? Math.min(40, 320 / lines.length) : 0
  lines.forEach((line, i) => {
    let len = 0
    try {
      len = line.getTotalLength()
    } catch {
      /* not rendered */
    }
    if (!len) return
    anims.push(
      line.animate(
        [
          { strokeDasharray: `${len} ${len}`, strokeDashoffset: len },
          { strokeDasharray: `${len} ${len}`, strokeDashoffset: 0 },
        ],
        { duration: lineDur, delay: shapesEnd + i * lineStagger, easing: 'cubic-bezier(0.65, 0, 0.35, 1)', fill: 'backwards' },
      ),
    )
  })
  const linesEnd = shapesEnd + (lines.length ? lineStagger * (lines.length - 1) + lineDur : 0)
  extras.forEach((el, i) => {
    anims.push(el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, delay: Math.max(shapesEnd, linesEnd - 300) + Math.min(i * 10, 60), easing: 'ease-out', fill: 'backwards' }))
  })
  return anims
}

/* ---------- Downloads ---------- */

/** A standalone SVG: fixed size, the background baked in. */
function standalone({ look, svg, width, height }: Drawn): string {
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml')
  const root = doc.documentElement
  root.setAttribute('width', String(Math.ceil(width)))
  root.setAttribute('height', String(Math.ceil(height)))
  root.style.backgroundColor = COLORS[look].bg
  root.style.maxWidth = ''
  return new XMLSerializer().serializeToString(root)
}

async function toPng(d: Drawn): Promise<Blob> {
  const scale = 2
  const pad = 24
  const url = URL.createObjectURL(new Blob([standalone(d)], { type: 'image/svg+xml' }))
  try {
    const img = new Image()
    img.decoding = 'async'
    img.src = url
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil((d.width + pad * 2) * scale)
    canvas.height = Math.ceil((d.height + pad * 2) * scale)
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = COLORS[d.look].bg
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(img, pad * scale, pad * scale, d.width * scale, d.height * scale)
    return await new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('PNG export failed'))), 'image/png'))
  } finally {
    URL.revokeObjectURL(url)
  }
}

function saveBlob(blob: Blob, filename: string) {
  return saveFile(filename, blob).catch((e) => console.error('Saving failed', e))
}

/* ---------- Pan and zoom (enlarged view) ---------- */

interface View {
  x: number
  y: number
  k: number
}

const MIN_K = 0.2
const MAX_K = 8

function usePanZoom(box: React.RefObject<HTMLDivElement | null>, size: { width: number; height: number } | null) {
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 })
  const [smooth, setSmooth] = useState(false)
  const pointers = useRef(new Map<number, { x: number; y: number }>())
  const pinch = useRef<{ dist: number; k: number; mid: { x: number; y: number }; view: View } | null>(null)

  const fit = useCallback(
    (animated = true) => {
      const el = box.current
      if (!el || !size) return
      const pad = 32
      const k = Math.min((el.clientWidth - pad * 2) / size.width, (el.clientHeight - pad * 2) / size.height, 2.5)
      setSmooth(animated && !reducedMotion())
      setView({ k, x: (el.clientWidth - size.width * k) / 2, y: (el.clientHeight - size.height * k) / 2 })
    },
    [box, size],
  )

  useLayoutEffect(() => fit(false), [fit])
  useEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => fit(false))
    ro.observe(el)
    return () => ro.disconnect()
  }, [box, fit])

  /** Zooms by `factor` keeping the point (px, py) inside the box still. */
  const zoomAt = useCallback((factor: number, px: number, py: number, animated: boolean) => {
    setSmooth(animated && !reducedMotion())
    setView((v) => {
      const k = Math.min(MAX_K, Math.max(MIN_K, v.k * factor))
      const f = k / v.k
      return { k, x: px - (px - v.x) * f, y: py - (py - v.y) * f }
    })
  }, [])

  // Wheel (and trackpad pinch, which arrives as ctrl+wheel) zooms around the cursor. Needs a non-passive listener.
  useEffect(() => {
    const el = box.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const r = el.getBoundingClientRect()
      const delta = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY
      zoomAt(Math.exp(-delta * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - r.left, e.clientY - r.top, false)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [box, zoomAt])

  const handlers = {
    onPointerDown(e: React.PointerEvent) {
      if (e.button !== 0 && e.pointerType === 'mouse') return
      ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
      pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
      setSmooth(false)
      if (pointers.current.size === 2) {
        const [a, b] = [...pointers.current.values()]
        const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
        pinch.current = { dist: Math.hypot(a.x - b.x, a.y - b.y), k: view.k, mid: { x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top }, view }
      }
    },
    onPointerMove(e: React.PointerEvent) {
      const prev = pointers.current.get(e.pointerId)
      if (!prev) return
      const next = { x: e.clientX, y: e.clientY }
      pointers.current.set(e.pointerId, next)
      if (pointers.current.size >= 2 && pinch.current) {
        const [a, b] = [...pointers.current.values()]
        const p = pinch.current
        const k = Math.min(MAX_K, Math.max(MIN_K, p.k * (Math.hypot(a.x - b.x, a.y - b.y) / p.dist)))
        const f = k / p.view.k
        setView({ k, x: p.mid.x - (p.mid.x - p.view.x) * f, y: p.mid.y - (p.mid.y - p.view.y) * f })
      } else if (pointers.current.size === 1) {
        setView((v) => ({ ...v, x: v.x + next.x - prev.x, y: v.y + next.y - prev.y }))
      }
    },
    onPointerUp(e: React.PointerEvent) {
      pointers.current.delete(e.pointerId)
      if (pointers.current.size < 2) pinch.current = null
    },
    onPointerCancel(e: React.PointerEvent) {
      pointers.current.delete(e.pointerId)
      pinch.current = null
    },
    onDoubleClick() {
      fit(true)
    },
  }

  const zoomBy = (factor: number) => {
    const el = box.current
    if (el) zoomAt(factor, el.clientWidth / 2, el.clientHeight / 2, true)
  }

  return { view, smooth, handlers, fit, zoomBy }
}

/* ---------- The renderer ---------- */

export default function Diagram({ source, animate, expanded, onError, setDownload }: VisualProps) {
  const [drawn, setDrawn] = useState<Drawn | null>(null)
  const host = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const played = useRef(false)
  const look = useLook()

  useEffect(() => setDrawn(null), [source])

  // A theme change draws it again; the old drawing stays until the new one is there.
  useEffect(() => {
    let live = true
    // Gantt: lay out to the frame's width (in 40 px steps, so small resizes reuse the drawing).
    const w = host.current?.clientWidth ?? 0
    const fit = isGantt(source) && w ? Math.max(520, Math.min(1200, Math.floor((w - 32) / 40) * 40)) : undefined
    draw(source, look, fit).then(
      (d) => live && setDrawn(d),
      (e) => live && onError(oneLine(e)),
    )
    return () => {
      live = false
    }
  }, [source, look, onError])

  // Put the SVG in and, for a block that just arrived, play the entrance before the first paint.
  useLayoutEffect(() => {
    const el = host.current
    if (!el || !drawn) return
    el.innerHTML = drawn.svg
    const svg = el.querySelector('svg')
    if (!svg) return
    svg.removeAttribute('height')
    svg.style.maxWidth = ''
    if (!expanded) {
      // Natural size at most, never taller than ~520 px, always within the frame's width.
      const maxW = Math.min(drawn.width, (520 * drawn.width) / Math.max(drawn.height, 1))
      svg.style.width = `${Math.round(maxW)}px`
    } else {
      svg.style.width = `${drawn.width}px`
      svg.style.height = `${drawn.height}px`
    }
    if (animate && !played.current && !reducedMotion()) {
      played.current = true
      const anims = playEntrance(svg)
      return () => {
        anims.forEach((a) => a.cancel())
        played.current = false
      }
    }
    played.current = true
  }, [drawn, animate, expanded])

  useEffect(() => {
    if (!drawn) return
    setDownload({ filename: 'diagram.svg', data: new Blob([standalone(drawn)], { type: 'image/svg+xml' }) })
  }, [drawn, setDownload])

  const size = expanded && drawn ? drawn : null
  const { view, smooth, handlers, fit, zoomBy } = usePanZoom(box, size)
  const [savingPng, setSavingPng] = useState(false)

  if (!expanded) {
    return (
      <div className="diagram">
        <AnimatePresence>{!drawn && <DiagramLoading key="loading" />}</AnimatePresence>
        <div ref={host} className="diagram__svg" />
      </div>
    )
  }

  return (
    <div className="diagram diagram--big">
      <div ref={box} className="diagram__stage" {...handlers}>
        <AnimatePresence>{!drawn && <DiagramLoading key="loading" />}</AnimatePresence>
        <div
          ref={host}
          className={`diagram__svg diagram__svg--pan ${smooth ? 'is-smooth' : ''}`}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}
        />
      </div>
      {drawn && (
        <motion.div className="diagram__tools" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ type: 'spring', stiffness: 380, damping: 30, delay: 0.15 }}>
          <button type="button" className="icon-btn icon-btn--sm" onClick={() => zoomBy(1 / 1.3)} aria-label="Zoom out" title="Zoom out">
            <Minus size={15} />
          </button>
          <span className="diagram__zoom" aria-live="polite">
            {Math.round(view.k * 100)}%
          </span>
          <button type="button" className="icon-btn icon-btn--sm" onClick={() => zoomBy(1.3)} aria-label="Zoom in" title="Zoom in">
            <Plus size={15} />
          </button>
          <button type="button" className="icon-btn icon-btn--sm" onClick={() => fit(true)} aria-label="Fit to view" title="Fit to view (double-click)">
            <Scan size={15} />
          </button>
          <span className="diagram__sep" aria-hidden />
          <button
            type="button"
            className="diagram__png"
            disabled={savingPng}
            onClick={() => {
              setSavingPng(true)
              toPng(drawn)
                .then((b) => saveBlob(b, 'diagram.png'))
                .catch(() => {})
                .finally(() => setSavingPng(false))
            }}
            title="Download diagram.png (2×)"
          >
            <ImageDown size={14} />
            PNG
          </button>
        </motion.div>
      )}
      <div className="diagram__hint" aria-hidden>
        Drag to pan · scroll or pinch to zoom
      </div>
    </div>
  )
}

function DiagramLoading() {
  return (
    <motion.div className="diagram__loading" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: 0.15 } }} transition={{ delay: 0.12 }}>
      <span className="diagram__dots" aria-hidden>
        <i />
        <i />
        <i />
      </span>
      Drawing diagram…
    </motion.div>
  )
}
