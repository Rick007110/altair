import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { AnimatePresence, animate, motion, useAnimate, useIsPresent, useMotionValue, useReducedMotion } from 'motion/react'
import { listen } from '@tauri-apps/api/event'
import {
  ArrowLeft,
  ArrowRight,
  ClipboardCheck,
  Columns3,
  Crosshair,
  ExternalLink,
  Globe,
  Laptop,
  Monitor,
  Play,
  RefreshCw,
  RotateCw,
  Ruler,
  Smartphone,
  Tablet,
  TriangleAlert,
  X,
  type LucideIcon,
} from 'lucide-react'
import {
  ApiError,
  findDevCommand,
  previewBounds,
  previewClose,
  previewGuides,
  previewNav,
  previewOpen,
  previewPick,
  previewScreenshot,
  previewState,
  type PickedElement,
  type PreviewPageState,
} from '../../lib/api'
import {
  DEVICES,
  DEVICE_ORDER,
  NOT_LOCAL,
  isLocalUrl,
  normalizeLocalUrl,
  rememberPreviewUrl,
  saveRulers,
  savePanelWidth,
  savedPanelWidth,
  savedRulers,
  setPreviewLive,
  shortLocal,
} from '../../lib/preview'
import { isPreviewCovered, subscribeCover, usePreviewCovered } from '../../lib/previewCover'
import { MAX_PICKS, addPick } from '../../lib/picks'
import { DevServerError, isKnownServerUrl, probe, rememberServer, startDevServer } from '../../lib/devServer'
import { folderName } from '../WorkspaceChip'
import { refreshProcesses } from '../Processes'
import type { ChatPreview, PreviewDevice } from '../../lib/types'
import { DeviceFrame, RULER, layoutPage } from './DeviceFrame'
import { Recorder } from './Recorder'
import { getRecorder, stopRecording, toggleRecording, useRecorder } from '../../lib/recording'
import { Rulers } from './Rulers'
import { Guides, shownGuides, useGuideDrag, type Guide } from './Guides'
import { setPageGuides } from '../../lib/rulerImage'
import { getSideBySide, layoutSideBySide, setSideBySide, useSideBySide } from '../../lib/sideBySide'
import { SideBySide, type SbsHandle } from './SideBySide'
import { AuditPanel } from './Audit'
import './canvas.css'

/*
 * The design canvas (docs/CONTRACT-canvas.md §1, §3): a panel beside the chat that shows a
 * local web app. The page is a native child webview (Rust), positioned over `.pv-page` here
 * and kept in step with it. Everything else (toolbar, device frame, rulers, guides, status
 * screens) is HTML around it, because the webview sits above all HTML.
 */

const MIN_PANEL = 320
const MIN_CHAT = 340
const spring = { type: 'spring', stiffness: 300, damping: 34 } as const
const snappy = { type: 'spring', stiffness: 520, damping: 32 } as const
/** How long a device switch animates the frame (the webview stays hidden meanwhile). */
const MORPH_MS = 360

const DEVICE_ICON: Record<PreviewDevice, LucideIcon> = { desktop: Monitor, laptop: Laptop, tablet: Tablet, mobile: Smartphone }

type Status = 'empty' | 'probing' | 'down' | 'starting' | 'live' | 'failed'

/** Guides are kept per chat while the app runs. */
const guideStore = new Map<string, Guide[]>()

/** The sidebar's width when it takes room beside the chat (not when it floats over it). */
function sidebarWidth() {
  const el = document.querySelector<HTMLElement>('.sidebar-shell')
  if (!el || getComputedStyle(el).position === 'fixed') return 0
  return el.getBoundingClientRect().width
}

const maxPanel = () => Math.max(MIN_PANEL, window.innerWidth - sidebarWidth() - MIN_CHAT)
const clampPanel = (w: number) => Math.round(Math.min(maxPanel(), Math.max(MIN_PANEL, w)))
const defaultPanel = () => clampPanel((window.innerWidth - sidebarWidth()) * 0.52)

interface Props {
  preview: ChatPreview
  /** The open chat ('new' before the first message). Guides belong to it. */
  chatKey: string
  /** The chat's workspace folder: "Start the dev server" runs there. */
  workspace?: string
  onChange: (next: ChatPreview) => void
  onClose: () => void
  onError: (message: string) => void
  /** An element was picked (the composer takes focus). */
  onPicked?: () => void
}

export function PreviewPanel({ preview, chatKey, workspace, onChange, onClose, onError, onPicked }: Props) {
  const reduce = useReducedMotion()
  const present = useIsPresent()
  const covered = usePreviewCovered()

  // Latest props for callbacks that outlive a render (events, timers).
  const previewRef = useRef(preview)
  previewRef.current = preview
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  const onPickedRef = useRef(onPicked)
  onPickedRef.current = onPicked

  /* ---------- the split: the panel's width ---------- */
  const width = useMotionValue(0)
  const [animDone, setAnimDone] = useState(false)
  const [splitDrag, setSplitDrag] = useState(false)

  useEffect(() => {
    const target = clampPanel(savedPanelWidth() ?? defaultPanel())
    let live = true
    const c = animate(width, target, reduce ? { duration: 0 } : spring)
    void c.then(() => live && setAnimDone(true))
    return () => {
      live = false
      c.stop()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Toasts and the update card move left of the panel (they'd be under the webview).
  useEffect(() => {
    const root = document.documentElement
    const set = (v: number) => root.style.setProperty('--preview-w', `${Math.round(v)}px`)
    set(width.get())
    const off = width.on('change', set)
    return () => {
      off()
      root.style.removeProperty('--preview-w')
    }
  }, [width])

  // The window got narrower: keep room for the chat.
  useEffect(() => {
    const onResize = () => {
      if (!animDone) return
      const w = width.get()
      const c = clampPanel(w)
      if (c !== w) width.set(c)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [animDone, width])

  /* ---------- layout of the page in the stage ---------- */
  const stageRef = useRef<HTMLDivElement>(null)
  const pageRef = useRef<HTMLDivElement>(null)
  const [stage, setStage] = useState({ w: 0, h: 0 })
  const [rulers, setRulers] = useState(savedRulers)
  // Side by side (contract §7): the main page is the Desktop one of three, and has no rulers.
  const sideBySide = useSideBySide().on
  const sbsLayout = useMemo(() => layoutSideBySide(stage.w, stage.h), [stage.w, stage.h])
  const page = useMemo(() => {
    if (!sideBySide) return layoutPage(stage.w, stage.h, preview.device, rulers)
    const f = sbsLayout.frames.find((d) => d.webview === 'preview')!
    return { x: f.x, y: f.y, w: f.w, h: f.h, scale: sbsLayout.scale, viewportW: f.viewportW, viewportH: f.viewportH, bez: { l: 0, r: 0, t: 0, b: 0 } }
  }, [stage.w, stage.h, preview.device, rulers, sideBySide, sbsLayout])
  // Side by side ends with the panel.
  useEffect(() => () => setSideBySide({ on: false, frames: [] }), [])
  // Another device chosen (here or by the model): back to one page.
  const shownDevice = useRef(preview.device)
  useEffect(() => {
    if (shownDevice.current === preview.device) return
    shownDevice.current = preview.device
    if (getSideBySide().on) setSideBySide({ on: false })
  }, [preview.device])
  const layoutRef = useRef(page)
  layoutRef.current = page

  // A device switch animates the frame; the webview waits until it lands.
  const [morphing, setMorphing] = useState(false)
  const firstDevice = useRef(true)
  useLayoutEffect(() => {
    if (firstDevice.current) {
      firstDevice.current = false
      return
    }
    if (reduce) return
    setMorphing(true)
    const t = window.setTimeout(() => setMorphing(false), MORPH_MS)
    return () => window.clearTimeout(t)
  }, [preview.device, rulers, sideBySide, reduce])

  useEffect(() => {
    setPreviewLive({ device: preview.device, viewportWidth: page.viewportW, viewportHeight: page.viewportH, scale: page.scale })
  }, [preview.device, page.viewportW, page.viewportH, page.scale])

  /* ---------- status, the snapshot, and keeping the webview in place ---------- */
  const [status, setStatus] = useState<Status>(preview.url ? 'probing' : 'empty')
  const [failure, setFailure] = useState('')
  const [pageState, setPageState] = useState<PreviewPageState | null>(null)
  const [snap, setSnap] = useState<string | null>(null)
  const [frozen, setFrozen] = useState(false)

  /** The webview exists (preview_open succeeded and it wasn't closed since). */
  const webview = useRef(false)
  /** Counts successful opens: what's kept in Rust for the page (guides) is sent again then. */
  const [opened, setOpened] = useState(0)
  /** The address the webview shows now; a chat's url that differs means "go there". */
  const shownUrl = useRef('')
  /** Addresses that need no probe (a dev server printed it, or the page went there itself). */
  const trusted = useRef(new Set<string>())

  const statusRef = useRef(status)
  statusRef.current = status
  /** Side by side doesn't fit the panel: no page shows. */
  const sbsNarrow = sideBySide && !sbsLayout.fits
  const flags = useRef({ animDone, present, frozen, morphing, splitDrag, sbsNarrow })
  flags.current = { animDone, present, frozen, morphing, splitDrag, sbsNarrow }

  const visibleNow = () => {
    const f = flags.current
    return webview.current && statusRef.current === 'live' && f.animDone && f.present && !f.frozen && !f.morphing && !f.sbsNarrow && !isPreviewCovered()
  }
  /** The side-by-side pages are placed and hidden together with the main one. */
  const sbsHandle = useRef<SbsHandle | null>(null)

  const lastSent = useRef('')
  const frame = useRef(0)
  /** Sends the page area's rect, scale and visibility to Rust when they changed. */
  const sync = useCallback((now = false) => {
    const run = () => {
      frame.current = 0
      if (!webview.current) return
      const el = pageRef.current
      if (!el) return
      const r = el.getBoundingClientRect()
      const visible = visibleNow()
      sbsHandle.current?.sync(visible, now)
      const scale = layoutRef.current.scale
      const bounds = { x: r.left, y: r.top, width: r.width, height: r.height }
      const key = `${r.left}|${r.top}|${r.width}|${r.height}|${scale}|${visible}`
      if (key === lastSent.current) return
      lastSent.current = key
      setPreviewLive({ visible })
      previewBounds(bounds, scale, visible).catch(() => {})
    }
    if (now) {
      cancelAnimationFrame(frame.current)
      run()
    } else if (!frame.current) frame.current = requestAnimationFrame(run)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Hide at once when something covers the preview (before the overlay's first frame).
  useEffect(() => subscribeCover(() => sync(true)), [sync])
  useEffect(() => sync(true), [status, animDone, present, frozen, morphing, splitDrag, covered, sbsNarrow, sync])

  // Size and position: the stage's size, and anything that moves the panel (the sidebar).
  useLayoutEffect(() => {
    const el = stageRef.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect()
      setStage((s) => (s.w === Math.round(r.width) && s.h === Math.round(r.height) ? s : { w: Math.round(r.width), h: Math.round(r.height) }))
      sync()
    })
    ro.observe(el)
    const main = document.querySelector('.main')
    if (main) ro.observe(main)
    if (pageRef.current) ro.observe(pageRef.current)
    return () => ro.disconnect()
  }, [sync])
  useEffect(() => sync(), [page, sync])

  /* ---------- closing ---------- */
  const picking = useRef(false)
  const [pickOn, setPickOn] = useState(false)
  const shutdown = useCallback(() => {
    if (!webview.current) return
    webview.current = false
    shownUrl.current = ''
    lastSent.current = ''
    setPreviewLive({ open: false, visible: false, url: '', title: '', loading: false, canBack: false, canForward: false })
    void previewClose().catch(() => {})
  }, [])

  // The panel animates out: the webview goes at once.
  useEffect(() => {
    if (!present) shutdown()
  }, [present, shutdown])
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      shutdown()
    }
  }, [shutdown])

  /* ---------- opening an address ---------- */
  const [epoch, setEpoch] = useState(0)
  const retry = () => setEpoch((n) => n + 1)
  const opening = useRef(0)

  const openUrl = useCallback(
    async (url: string) => {
      const ticket = ++opening.current
      const el = pageRef.current
      const r = el?.getBoundingClientRect()
      const bounds = r ? { x: r.left, y: r.top, width: r.width, height: r.height } : { x: 0, y: 0, width: 1, height: 1 }
      try {
        const res = await previewOpen(url, bounds, layoutRef.current.scale)
        if (!mounted.current || !flags.current.present) {
          // Closed while it opened: don't leave a webview behind.
          void previewClose().catch(() => {})
          return
        }
        if (ticket !== opening.current) return
        webview.current = true
        setOpened((n) => n + 1)
        shownUrl.current = res?.url || url
        // Rust may tidy the address (a trailing slash): the chat keeps its version.
        if (shownUrl.current !== previewRef.current.url) {
          trusted.current.add(shownUrl.current)
          onChangeRef.current({ ...previewRef.current, url: shownUrl.current })
        }
        lastSent.current = ''
        rememberPreviewUrl(url)
        setPreviewLive({ open: true, url: shownUrl.current })
        setStatus('live')
        setFailure('')
        sync(true)
        previewState()
          .then((s) => ticket === opening.current && applyState(s))
          .catch(() => {})
      } catch (e) {
        if (ticket !== opening.current) return
        const msg = e instanceof ApiError && e.status === 400 ? NOT_LOCAL : (e as Error).message || 'The preview could not open.'
        setFailure(msg)
        setStatus('failed')
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sync],
  )

  /** What the page reports (navigation, title): the toolbar follows, the chat keeps the address. */
  const applyState = useCallback((s: PreviewPageState) => {
    if (!webview.current) return
    setPageState(s)
    setPreviewLive({ url: s.url || shownUrl.current, title: s.title ?? '', loading: Boolean(s.loading), canBack: Boolean(s.canBack), canForward: Boolean(s.canForward) })
    if (s.url && s.url !== shownUrl.current && isLocalUrl(s.url)) {
      shownUrl.current = s.url
      trusted.current.add(s.url)
      if (s.url !== previewRef.current.url) onChangeRef.current({ ...previewRef.current, url: s.url })
    }
  }, [])

  // The chat's address changed (typed, from a dev server, another chat): go there.
  useEffect(() => {
    if (!animDone || !present) return
    const url = preview.url
    if (!url) {
      setStatus('empty')
      return
    }
    if (url === shownUrl.current && webview.current && statusRef.current === 'live') return
    let live = true
    setPageState(null)
    setStatus((s) => (s === 'starting' ? s : 'probing'))
    void (async () => {
      const ok = trusted.current.has(url) || isKnownServerUrl(url) || (await probe(url))
      if (!live) return
      if (ok) void openUrl(url)
      else setStatus('down')
    })()
    return () => {
      live = false
    }
  }, [preview.url, animDone, present, epoch, openUrl])

  /* ---------- events from the page ---------- */
  useEffect(() => {
    let disposed = false
    const offs: (() => void)[] = []
    const keep = (p: Promise<() => void>) =>
      void p.then(
        (off) => (disposed ? off() : offs.push(off)),
        () => {},
      )
    keep(listen<PreviewPageState>('preview://state', (e) => applyState(e.payload)))
    keep(
      listen<PickedElement>('preview://picked', (e) => {
        if (!addPick(e.payload)) onErrorRef.current(`A message can carry at most ${MAX_PICKS} picked elements.`)
        setPick(false)
        onPickedRef.current?.()
      }),
    )
    keep(listen('preview://pick-cancelled', () => setPick(false, false)))
    // Shortcuts pressed inside the page (it has the keyboard then): P, ⇧R, and for recording
    // ⇧⌥R and Esc (when Rust passes them on).
    keep(
      listen<{ key: string; shift?: boolean; alt?: boolean }>('preview://key', (e) => {
        const k = e.payload?.key
        if (k?.toLowerCase() === 'r' && e.payload?.alt) {
          if (getSideBySide().on && getRecorder().phase !== 'recording') onErrorRef.current('Recording works on one device: turn off side by side first.')
          else toggleRecording((m) => onErrorRef.current(m))
        }
        else if (k === 'Escape') {
          if (getRecorder().phase === 'recording') void stopRecording()
        } else if (k === 'R') toggleRulersRef.current()
        else if (k === 'p') setPick(!picking.current)
      }),
    )
    // The page tried to leave this PC (a link, a redirect, a new window): it stays put.
    keep(
      listen<{ url: string }>('preview://blocked', (e) => {
        setAddrError(NOT_LOCAL)
        window.clearTimeout(blockedTimer.current)
        blockedTimer.current = window.setTimeout(() => setAddrError((m) => (m === NOT_LOCAL ? '' : m)), 5000)
        if (e.payload?.url) onErrorRef.current(`${NOT_LOCAL}: ${e.payload.url} was not opened.`)
      }),
    )
    return () => {
      disposed = true
      offs.forEach((off) => off())
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyState])

  /* ---------- pick mode ---------- */
  const setPick = useCallback((on: boolean, tell = true) => {
    if (on && (statusRef.current !== 'live' || !webview.current)) return
    if (picking.current === on) return
    picking.current = on
    setPickOn(on)
    if (tell)
      previewPick(on).catch((e) => {
        if (!on) return
        picking.current = false
        setPickOn(false)
        onErrorRef.current(`Pick mode didn't start: ${(e as Error).message}`)
      })
  }, [])

  useEffect(() => {
    if (status !== 'live' && picking.current) setPick(false)
  }, [status, setPick])

  // Esc leaves pick mode wherever the focus is (before the app's own Esc stops a reply).
  useEffect(() => {
    if (!pickOn) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setPick(false)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [pickOn, setPick])

  // ⇧R toggles rulers and guides (not while typing).
  const toggleRulers = useCallback(() => {
    setRulers((r) => {
      saveRulers(!r)
      return !r
    })
  }, [])
  const toggleRulersRef = useRef(toggleRulers)
  toggleRulersRef.current = toggleRulers
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.key.toLowerCase() !== 'r') return
      const t = e.target as HTMLElement | null
      if (t && (t.isContentEditable || t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement)) return
      e.preventDefault()
      toggleRulers()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggleRulers])

  /** P (with the panel focused, not in the address bar) toggles pick mode. */
  const onPanelKey = (e: ReactKeyboardEvent) => {
    const t = e.target as HTMLElement
    if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) return
    if (e.key.toLowerCase() === 'p' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      e.preventDefault()
      setPick(!picking.current)
    }
  }

  /* ---------- the snapshot while the split is dragged ---------- */
  const freezeTicket = useRef(0)
  /** A drag is on: a snapshot that lands now may replace the page. */
  const freezing = useRef(false)
  const freeze = useCallback(() => {
    const ticket = ++freezeTicket.current
    if (!webview.current || statusRef.current !== 'live') return
    freezing.current = true
    previewScreenshot({})
      .then((s) => ticket === freezeTicket.current && setSnap(`data:${s.mime};base64,${s.data}`))
      .catch(() => {})
    // Without a picture in time, hide anyway (a placeholder shows).
    window.setTimeout(() => ticket === freezeTicket.current && setFrozen(true), 450)
  }, [])
  const unfreeze = useCallback(() => {
    const ticket = ++freezeTicket.current
    freezing.current = false
    setFrozen(false)
    // The page paints first, then the picture goes.
    window.setTimeout(() => ticket === freezeTicket.current && setSnap(null), 160)
  }, [])

  /* ---------- guides ---------- */
  const [guides, setGuidesState] = useState<Guide[]>(() => guideStore.get(chatKey) ?? [])
  useEffect(() => setGuidesState(guideStore.get(chatKey) ?? []), [chatKey])
  const setGuides = useCallback(
    (next: Guide[]) => {
      guideStore.set(chatKey, next)
      setGuidesState(next)
    },
    [chatKey],
  )
  const guideDrag = useGuideDrag({ stage: stageRef, page, guides, setGuides })

  // The lines across the page are drawn inside it (the HTML ones are hidden under the native
  // page): sent on every change, at most once a frame and one call at a time, latest wins.
  const guideLines = useMemo(
    () => shownGuides(guides, guideDrag.drag).map((g) => ({ axis: (g.axis === 'y' ? 'h' : 'v') as 'h' | 'v', pos: g.pos, live: !!g.live, removing: !!g.removing })),
    [guides, guideDrag.drag],
  )
  const guidesShown = rulers && status === 'live' && !sideBySide
  const guideSend = useRef<{ next: Parameters<typeof previewGuides>[0] | null; busy: boolean; frame: number }>({ next: null, busy: false, frame: 0 })
  const pumpGuides = useCallback(() => {
    const q = guideSend.current
    if (q.frame || q.busy || !q.next) return
    q.frame = requestAnimationFrame(() => {
      q.frame = 0
      const next = q.next
      if (!next || !webview.current) return
      q.next = null
      q.busy = true
      previewGuides(next)
        .catch(() => {})
        .finally(() => {
          q.busy = false
          pumpGuides()
        })
    })
  }, [])
  useEffect(() => {
    if (!webview.current) return
    guideSend.current.next = { guides: guideLines, visible: guidesShown }
    pumpGuides()
  }, [guideLines, guidesShown, opened, pumpGuides])
  useEffect(() => () => cancelAnimationFrame(guideSend.current.frame), [])
  // The pictures the model gets carry the guides the user sees.
  useEffect(() => {
    setPageGuides(rulers && !sideBySide ? guides.map((g) => ({ axis: g.axis === 'y' ? 'h' : 'v', pos: g.pos })) : [])
  }, [guides, rulers, sideBySide])
  useEffect(() => () => setPageGuides([]), [])

  /* ---------- the split handle ---------- */
  const onSplitDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    const handle = e.currentTarget
    handle.setPointerCapture(e.pointerId)
    const startX = e.clientX
    const startW = width.get()
    setSplitDrag(true)
    freeze()
    const move = (ev: PointerEvent) => {
      width.set(clampPanel(startW + startX - ev.clientX))
      sync()
    }
    const up = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
      handle.removeEventListener('pointercancel', up)
      savePanelWidth(width.get())
      setSplitDrag(false)
      unfreeze()
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
    handle.addEventListener('pointercancel', up)
  }

  const onSplitKey = (e: ReactKeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const next = clampPanel(width.get() + (e.key === 'ArrowLeft' ? 40 : -40))
    width.set(next)
    savePanelWidth(next)
  }

  const resetSplit = () => {
    const target = defaultPanel()
    savePanelWidth(target)
    void animate(width, target, reduce ? { duration: 0 } : spring)
  }

  /* ---------- address bar ---------- */
  const [draft, setDraft] = useState<string | null>(null)
  const [addrError, setAddrError] = useState('')
  const blockedTimer = useRef(0)
  const [addrScope, animateAddr] = useAnimate<HTMLFormElement>()
  const shownAddress = draft ?? (pageState?.url || preview.url)

  const submitAddress = (e: FormEvent) => {
    e.preventDefault()
    const url = normalizeLocalUrl(draft ?? shownAddress)
    if (!url) {
      setAddrError(NOT_LOCAL)
      if (!reduce && addrScope.current) void animateAddr(addrScope.current, { x: [0, -7, 6, -4, 3, 0] }, { duration: 0.4 })
      return
    }
    setAddrError('')
    setDraft(null)
    ;(document.activeElement as HTMLElement | null)?.blur()
    if (url === shownUrl.current && webview.current && status === 'live') void previewNav({ action: 'reload' }).catch(() => {})
    else if (url === preview.url) retry()
    else onChange({ ...preview, url })
  }

  const nav = (action: 'back' | 'forward' | 'reload') => {
    if (status !== 'live') return action === 'reload' ? retry() : undefined
    previewNav({ action }).catch((e) => onError((e as Error).message))
  }

  /* ---------- start the dev server ---------- */
  const [dev, setDev] = useState<{ command: string; script: string } | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [starter, setStarter] = useState<{ log: string; error?: string } | null>(null)
  const starterLive = useRef(0)

  useEffect(() => {
    setDev(null)
    setConfirming(false)
    if (!workspace) return
    let live = true
    findDevCommand(workspace).then(
      (d) => live && setDev(d ?? null),
      () => live && setDev(null),
    )
    return () => {
      live = false
    }
  }, [workspace])

  // Unmounting stops watching (the server keeps running; it's in Processes).
  useEffect(
    () => () => {
      starterLive.current++
    },
    [],
  )

  const startDev = async () => {
    if (!workspace || !dev) return
    setConfirming(false)
    const ticket = ++starterLive.current
    let log = ''
    setStatus('starting')
    setStarter({ log: '' })
    const alive = () => ticket === starterLive.current
    try {
      const url = await startDevServer(workspace, dev.command, {
        alive,
        onLog: (l) => {
          log = l
          if (alive()) setStarter((s) => (s ? { ...s, log: l.slice(-6000) } : s))
        },
        onStarted: () => refreshProcesses(),
      })
      if (!url) return
      trusted.current.add(url)
      rememberServer(workspace, url)
      if (!alive()) return
      setStarter(null)
      setStatus('probing')
      if (url === previewRef.current.url) retry()
      else onChangeRef.current({ ...previewRef.current, url })
    } catch (e) {
      if (!alive()) return
      const error =
        e instanceof DevServerError && e.problem === 'timeout'
          ? "It's running, but no local address showed up in its output yet. Type the address above when it's ready."
          : (e as Error).message || "The command didn't start."
      setStarter({ log: log.slice(-6000), error })
    }
  }

  /* ---------- the check pane ---------- */
  const [checkOpen, setCheckOpen] = useState(false)

  /* ---------- render ---------- */
  const recording = useRecorder().phase === 'recording'
  const title = pageState?.title?.trim() || (preview.url ? shortLocal(preview.url) : 'Preview')
  const isLive = status === 'live'
  const showPage = isLive || status === 'probing'
  const zoom = Math.round(page.scale * 100)

  return (
    <motion.aside
      className={`pv-shell ${splitDrag ? 'pv-shell--drag' : ''}`}
      style={{ width }}
      exit={{ width: 0, opacity: 0, transition: reduce ? { duration: 0 } : spring }}
      aria-label="Preview"
      onKeyDown={onPanelKey}
    >
      <div
        className="pv-split"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize the preview (Arrow keys; double-click resets)"
        tabIndex={0}
        onPointerDown={onSplitDown}
        onDoubleClick={resetSplit}
        onKeyDown={onSplitKey}
      >
        <i />
      </div>

      {/* Opacity only: a transform here would move the page area without a resize to notice it. */}
      <motion.div className="pv" initial={reduce ? false : { opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.25, delay: 0.04 }}>
        {/* Title row: doubles as a drag region for the frameless window. */}
        <header className="pv-head" data-tauri-drag-region>
          <motion.button
            type="button"
            className="icon-btn icon-btn--sm pv-close"
            onClick={onClose}
            aria-label="Close the preview"
            title="Close the preview"
            whileHover={{ rotate: 90 }}
            transition={snappy}
          >
            <X size={15} />
          </motion.button>
          <span className={`pv-head__dot ${isLive ? 'pv-head__dot--live' : ''}`} aria-hidden />
          <span className="pv-head__title" data-tauri-drag-region title={pageState?.url || preview.url}>
            {title}
          </span>
          <span className="pv-head__spacer" data-tauri-drag-region />
          <div className="pv-devices" role="radiogroup" aria-label="Device">
            {DEVICE_ORDER.map((d) => {
              const Icon = DEVICE_ICON[d]
              const on = preview.device === d && !sideBySide
              const w = DEVICES[d].width
              return (
                <button
                  key={d}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  className={`pv-devices__opt ${on ? 'pv-devices__opt--on' : ''}`}
                  onClick={() => {
                    if (sideBySide) setSideBySide({ on: false })
                    onChange({ ...preview, device: d })
                  }}
                  title={`${DEVICES[d].label}${w ? ` · ${w} px` : ' · fills the panel'}`}
                >
                  {on && <motion.span layoutId="pv-device-glow" className="pv-devices__glow" transition={snappy} />}
                  <Icon size={14} strokeWidth={2.1} aria-hidden />
                  <span className="pv-devices__label">{DEVICES[d].label}</span>
                </button>
              )
            })}
          </div>
          <AnimatePresence initial={false}>
            {zoom < 100 && (
              <motion.span
                key="zoom"
                className="pv-zoom"
                title={`The ${page.viewportW} px page is scaled to fit the panel`}
                initial={{ opacity: 0, scale: 0.6 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.6 }}
                transition={snappy}
              >
                <AnimatePresence mode="popLayout" initial={false}>
                  <motion.span key={zoom} initial={{ y: 6, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: -6, opacity: 0 }} transition={snappy}>
                    {zoom}%
                  </motion.span>
                </AnimatePresence>
              </motion.span>
            )}
          </AnimatePresence>
        </header>

        {/* Address bar */}
        <div className="pv-bar">
          <button type="button" className="icon-btn icon-btn--sm" onClick={() => nav('back')} disabled={!isLive || !pageState?.canBack} aria-label="Back" title="Back">
            <ArrowLeft size={15} />
          </button>
          <button type="button" className="icon-btn icon-btn--sm" onClick={() => nav('forward')} disabled={!isLive || !pageState?.canForward} aria-label="Forward" title="Forward">
            <ArrowRight size={15} />
          </button>
          <button type="button" className="icon-btn icon-btn--sm" onClick={() => nav('reload')} disabled={!preview.url} aria-label="Reload" title="Reload">
            <RotateCw size={14} className={pageState?.loading && isLive ? 'pv-spin' : ''} />
          </button>
          <form ref={addrScope} className={`pv-addr ${addrError ? 'pv-addr--error' : ''}`} onSubmit={submitAddress}>
            <Globe size={13} className="pv-addr__icon" aria-hidden />
            <input
              value={shownAddress}
              onChange={(e) => {
                setDraft(e.target.value)
                if (addrError) setAddrError('')
              }}
              onFocus={(e) => e.currentTarget.select()}
              onBlur={() =>
                window.setTimeout(() => {
                  setDraft(null)
                  setAddrError('')
                }, 160)
              }
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setDraft(null)
                  setAddrError('')
                  e.currentTarget.blur()
                }
              }}
              placeholder="localhost:5173"
              spellCheck={false}
              aria-label="Address (local only)"
              aria-invalid={Boolean(addrError)}
            />
          </form>
          <motion.button
            type="button"
            className={`icon-btn icon-btn--sm pv-tool ${pickOn ? 'pv-tool--on' : ''}`}
            onClick={() => setPick(!picking.current)}
            disabled={!isLive}
            aria-pressed={pickOn}
            aria-label="Pick an element (P)"
            title={pickOn ? 'Picking: click an element in the page (Esc stops)' : 'Pick an element (P)'}
            whileTap={{ scale: 0.88 }}
          >
            <Crosshair size={15} />
          </motion.button>
          <motion.button
            type="button"
            className={`icon-btn icon-btn--sm pv-tool ${rulers && !sideBySide ? 'pv-tool--on' : ''}`}
            onClick={toggleRulers}
            disabled={sideBySide}
            aria-pressed={rulers && !sideBySide}
            aria-label="Rulers and guides (Shift+R)"
            title={sideBySide ? 'Rulers and guides show on one device (turn off side by side)' : 'Rulers and guides (Shift+R)'}
            whileTap={{ scale: 0.88 }}
          >
            <Ruler size={15} />
          </motion.button>
          <motion.button
            type="button"
            className={`icon-btn icon-btn--sm pv-tool ${sideBySide ? 'pv-tool--on' : ''}`}
            onClick={() => setSideBySide({ on: !sideBySide })}
            disabled={(!isLive && !sideBySide) || recording}
            aria-pressed={sideBySide}
            aria-label="Side by side: Mobile, Tablet and Desktop"
            title={recording ? 'Not while recording' : sideBySide ? 'Back to one device' : 'Side by side: Mobile, Tablet and Desktop'}
            whileTap={{ scale: 0.88 }}
          >
            <Columns3 size={15} />
          </motion.button>
          <motion.button
            type="button"
            className={`icon-btn icon-btn--sm pv-tool ${checkOpen ? 'pv-tool--on' : ''}`}
            onClick={() => setCheckOpen((o) => !o)}
            disabled={!isLive && !checkOpen}
            aria-pressed={checkOpen}
            aria-label="Check accessibility and performance"
            title="Check accessibility and performance"
            whileTap={{ scale: 0.88 }}
          >
            <ClipboardCheck size={15} />
          </motion.button>
          <Recorder live={isLive && !sideBySide} onError={onError} />
          <AnimatePresence>{isLive && pageState?.loading && <motion.i key="load" className="pv-loading" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} />}</AnimatePresence>
          <AnimatePresence>
            {addrError && (
              <motion.p
                key="err"
                className="pv-addr__error"
                role="alert"
                initial={{ opacity: 0, y: -4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -4 }}
                transition={snappy}
              >
                <TriangleAlert size={12} aria-hidden /> {addrError}
              </motion.p>
            )}
          </AnimatePresence>
        </div>

        <AnimatePresence>
          {pickOn && (
            <motion.div
              key="pickhint"
              className="pv-pickhint"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              transition={snappy}
            >
              <Crosshair size={12} aria-hidden /> Click an element in the page to add it to your message. <kbd>Esc</kbd> stops.
            </motion.div>
          )}
        </AnimatePresence>

        {/* The stage: rulers, frame, the page area the webview sits on, guides. */}
        <div ref={stageRef} className={`pv-stage ${morphing ? 'pv-stage--morph' : ''} ${pickOn ? 'pv-stage--picking' : ''} ${recording ? 'pv-stage--rec' : ''}`}>
          {rulers && showPage && !sideBySide && <Rulers stageW={stage.w} stageH={stage.h} page={page} onRulerDown={guideDrag.fromRuler} />}
          {showPage && !sideBySide && <DeviceFrame device={preview.device} page={page} />}
          {showPage && sideBySide && <SideBySide layout={sbsLayout} live={isLive} visible={visibleNow} handle={sbsHandle} onError={onError} />}

          <div
            ref={pageRef}
            className={`pv-page ${showPage ? '' : 'pv-page--off'} ${covered && isLive && !frozen ? 'pv-page--covered' : ''}`}
            style={{ left: page.x, top: page.y, width: page.w, height: page.h }}
          >
            {/* Seen only while the webview is hidden: the snapshot, or a quiet placeholder. */}
            {snap && <img className="pv-snap" src={snap} alt="" draggable={false} onLoad={() => freezing.current && setFrozen(true)} />}
            {!snap && (
              <div className="pv-placeholder" aria-hidden>
                <Globe size={22} />
                <span>{status === 'probing' ? `Looking for ${shortLocal(preview.url)}…` : title}</span>
              </div>
            )}
          </div>

          {rulers && showPage && !sideBySide && (
            <Guides page={page} stageW={stage.w} stageH={stage.h} guides={guides} drag={guideDrag.drag} onGuideDown={guideDrag.fromGuide} />
          )}

          <AnimatePresence mode="wait" initial={false}>
            {!showPage && (
              <motion.div
                key={status}
                className="pv-status"
                initial={{ opacity: 0, y: 10, filter: 'blur(6px)' }}
                animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                exit={{ opacity: 0, y: -8, filter: 'blur(4px)' }}
                transition={snappy}
              >
                <StatusScreen
                  status={status}
                  url={preview.url}
                  failure={failure}
                  workspace={workspace}
                  dev={dev}
                  confirming={confirming}
                  starter={starter}
                  onConfirm={() => setConfirming(true)}
                  onCancelConfirm={() => setConfirming(false)}
                  onStart={() => void startDev()}
                  onRetry={retry}
                  onOpenAnyway={() => preview.url && void openUrl(preview.url)}
                />
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        <AnimatePresence>{checkOpen && <AuditPanel key="check" live={isLive} onClose={() => setCheckOpen(false)} />}</AnimatePresence>
      </motion.div>
    </motion.aside>
  )
}

interface StatusProps {
  status: Status
  url: string
  failure: string
  workspace?: string
  dev: { command: string; script: string } | null
  confirming: boolean
  starter: { log: string; error?: string } | null
  onConfirm: () => void
  onCancelConfirm: () => void
  onStart: () => void
  onRetry: () => void
  onOpenAnyway: () => void
}

/** What the stage shows when there's no page to show. */
function StatusScreen(p: StatusProps) {
  const logRef = useRef<HTMLPreElement>(null)
  useLayoutEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [p.starter?.log])

  if (p.status === 'starting' && p.starter) {
    return (
      <div className="pv-card pv-card--wide">
        <div className="pv-card__head">
          {p.starter.error ? <TriangleAlert size={18} className="pv-card__warn" aria-hidden /> : <span className="att-spinner" aria-hidden />}
          <b>{p.starter.error ? "The dev server didn't come up" : 'Starting the dev server…'}</b>
        </div>
        <p className="pv-card__sub">{p.starter.error ?? 'Waiting for it to print its local address. It also shows in Processes in the top bar.'}</p>
        <div className="term term--drawer pv-term">
          <div className="term__bar" aria-hidden>
            <i />
            <i />
            <i />
            <span>{p.dev?.command ?? 'dev server'}</span>
            {!p.starter.error && <span className="term__live">live</span>}
          </div>
          <pre ref={logRef} className="term__out">
            {p.starter.log || <span className="term__wait">(no output yet)</span>}
            {!p.starter.error && <span className="term__cursor" aria-hidden />}
          </pre>
        </div>
        {p.starter.error && (
          <div className="pv-card__actions">
            <button type="button" className="pv-btn" onClick={p.onRetry}>
              <RefreshCw size={13} /> Try the address again
            </button>
          </div>
        )}
      </div>
    )
  }

  if (p.status === 'failed') {
    return (
      <div className="pv-card">
        <div className="pv-card__head">
          <TriangleAlert size={18} className="pv-card__warn" aria-hidden />
          <b>{p.failure === NOT_LOCAL ? NOT_LOCAL : "The preview couldn't open"}</b>
        </div>
        {p.failure !== NOT_LOCAL && <p className="pv-card__sub">{p.failure}</p>}
        <div className="pv-card__actions">
          <button type="button" className="pv-btn" onClick={p.onRetry}>
            <RefreshCw size={13} /> Try again
          </button>
        </div>
      </div>
    )
  }

  const down = p.status === 'down'
  return (
    <div className="pv-card">
      <motion.span
        className="pv-card__orb"
        aria-hidden
        animate={{ scale: [1, 1.06, 1], opacity: [0.8, 1, 0.8] }}
        transition={{ duration: 3.2, repeat: Infinity, ease: 'easeInOut' }}
      >
        <Globe size={22} />
      </motion.span>
      <b className="pv-card__title">{down ? `Nothing answers at ${shortLocal(p.url)}` : 'Preview a local web app'}</b>
      <p className="pv-card__sub">
        {down
          ? 'The dev server may not be running yet.'
          : 'Type its address above, like localhost:5173. Only addresses on this PC open here.'}
      </p>

      {p.workspace && p.dev && (
        <div className="pv-start">
          <AnimatePresence mode="wait" initial={false}>
            {!p.confirming ? (
              <motion.button
                key="start"
                type="button"
                className="pv-btn pv-btn--primary"
                onClick={p.onConfirm}
                initial={{ opacity: 0, scale: 0.96 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.96 }}
                whileHover={{ y: -1 }}
                whileTap={{ scale: 0.96 }}
                transition={snappy}
              >
                <Play size={13} fill="currentColor" /> Start the dev server
              </motion.button>
            ) : (
              <motion.div
                key="confirm"
                className="pv-confirm"
                role="group"
                aria-label="Run the dev server?"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={snappy}
              >
                <span className="pv-confirm__q">Run this in {folderName(p.workspace)} and keep it running?</span>
                <div className="pv-card__actions">
                  <button type="button" className="pv-btn pv-btn--primary" onClick={p.onStart} autoFocus>
                    <Play size={12} fill="currentColor" /> Run
                  </button>
                  <button type="button" className="pv-btn" onClick={p.onCancelConfirm}>
                    Cancel
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
          <code className="pv-start__cmd" title={`From package.json: the "${p.dev.script}" script`}>
            <span>PS&gt;</span> {p.dev.command}
          </code>
        </div>
      )}
      {p.workspace && !p.dev && down && <p className="pv-card__hint">No dev or start script was found in {folderName(p.workspace)}’s package.json.</p>}
      {!p.workspace && <p className="pv-card__hint">Pick a workspace folder (above the message box) to start its dev server from here.</p>}

      {down && (
        <div className="pv-card__actions">
          <button type="button" className="pv-btn" onClick={p.onRetry}>
            <RefreshCw size={13} /> Try again
          </button>
          <button type="button" className="pv-btn pv-btn--ghost" onClick={p.onOpenAnyway} title="Open it in the preview anyway">
            <ExternalLink size={13} /> Open anyway
          </button>
        </div>
      )}
    </div>
  )
}
