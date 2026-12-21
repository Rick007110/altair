import { useEffect, useRef, useState, type RefObject } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { LoaderCircle, Mic, Square } from 'lucide-react'
import type { DictationState } from '../lib/dictation'

const spring = { type: 'spring', stiffness: 520, damping: 26 } as const

/** Mic toggle: rings swell with your voice while it listens. */
export function MicButton({
  state,
  onClick,
  disabled,
  blockedReason,
}: {
  state: DictationState
  onClick: () => void
  disabled?: boolean
  /** Shown as the tooltip while dictation is unavailable. */
  blockedReason?: string
}) {
  const live = state === 'listening'
  const busy = state === 'starting' || state === 'finishing'
  return (
    <motion.button
      type="button"
      className={`mic mic--${state}`}
      onClick={onClick}
      disabled={disabled || busy}
      aria-pressed={live}
      aria-label={live ? 'Stop dictation' : 'Dictate'}
      title={blockedReason && !live ? blockedReason : live ? 'Stop dictation (Ctrl+M)' : 'Dictate (Ctrl+M)'}
      whileHover={!busy ? { scale: 1.08 } : undefined}
      whileTap={!busy ? { scale: 0.86 } : undefined}
      transition={spring}
    >
      <span className="mic__aura" />
      <span className="mic__ring mic__ring--1" />
      <span className="mic__ring mic__ring--2" />
      <span className="mic__ring mic__ring--3" />
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={busy ? 'busy' : live ? 'live' : 'idle'}
          className="mic__icon"
          initial={{ scale: 0, rotate: -120, opacity: 0 }}
          animate={{ scale: 1, rotate: 0, opacity: 1 }}
          exit={{ scale: 0, rotate: 120, opacity: 0 }}
          transition={spring}
        >
          {busy ? <LoaderCircle size={17} className="spin" /> : live ? <Square size={12} fill="currentColor" /> : <Mic size={17} />}
        </motion.span>
      </AnimatePresence>
    </motion.button>
  )
}

const BARS = 34

/** Live mirrored spectrum of your voice, with a timer. */
export function VoiceWave({
  analyser,
  state,
  startedAt,
  pending,
}: {
  analyser: RefObject<AnalyserNode | null>
  state: DictationState
  startedAt: number
  pending: number
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [secs, setSecs] = useState(0)
  const live = state === 'listening'

  useEffect(() => {
    if (!live) return
    const t = setInterval(() => setSecs(Math.floor((Date.now() - startedAt) / 1000)), 250)
    return () => clearInterval(t)
  }, [live, startedAt])

  useEffect(() => {
    const c = canvas.current
    const ctx = c?.getContext('2d')
    if (!c || !ctx) return
    const dpr = Math.min(2, devicePixelRatio || 1)
    const w = c.clientWidth
    const h = c.clientHeight
    c.width = w * dpr
    c.height = h * dpr
    ctx.scale(dpr, dpr)
    const heights = new Float32Array(BARS)
    let bins: Uint8Array<ArrayBuffer> | null = null
    let frame = 0
    const grad = ctx.createLinearGradient(0, 0, w, 0)
    const css = getComputedStyle(c)
    const color = (name: string) => css.getPropertyValue(name).trim()
    grad.addColorStop(0, color('--a1'))
    grad.addColorStop(0.35, color('--a2'))
    grad.addColorStop(0.7, color('--a3'))
    grad.addColorStop(1, color('--a4'))

    const draw = (now: number) => {
      frame = requestAnimationFrame(draw)
      const a = analyser.current
      if (a && (!bins || bins.length !== a.frequencyBinCount)) bins = new Uint8Array(a.frequencyBinCount)
      if (a && bins) a.getByteFrequencyData(bins)
      ctx.clearRect(0, 0, w, h)
      const gap = 3
      const bw = (w - gap * (BARS - 1)) / BARS
      const half = BARS / 2
      for (let i = 0; i < BARS; i++) {
        // Mirror around the centre: the middle bars carry the low voice band.
        const d = Math.abs(i - half + 0.5) / half
        let target = 0.06 + 0.05 * Math.sin(now / 260 + i * 0.7)
        if (live && a && bins) {
          const bin = Math.floor(2 + d * 56)
          target = Math.max(target, (bins[bin] / 255) ** 1.4 * (1.15 - d * 0.5))
        } else if (pending > 0) {
          target = 0.12 + 0.1 * Math.sin(now / 140 - i * 0.5)
        }
        heights[i] += (target - heights[i]) * (target > heights[i] ? 0.55 : 0.18)
        const bh = Math.max(3, heights[i] * h)
        const x = i * (bw + gap)
        ctx.fillStyle = grad
        ctx.globalAlpha = 0.45 + heights[i] * 0.55
        ctx.beginPath()
        ctx.roundRect(x, (h - bh) / 2, bw, bh, bw / 2)
        ctx.fill()
      }
      ctx.globalAlpha = 1
    }
    frame = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(frame)
  }, [analyser, live, pending])

  const label = live ? 'Listening' : pending > 0 || state === 'finishing' ? 'Transcribing' : 'Starting'
  return (
    <div className="voice">
      <span className={`voice__dot ${live ? 'voice__dot--live' : ''}`} />
      <span className="voice__label shimmer-text">{label}</span>
      <canvas ref={canvas} className="voice__wave" />
      <span className="voice__time">
        {Math.floor(secs / 60)}:{String(secs % 60).padStart(2, '0')}
      </span>
    </div>
  )
}
