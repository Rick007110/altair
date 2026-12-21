import { useEffect, useRef } from 'react'
import { getLook } from '../lib/theme'

/*
 * Aurora blobs and the cursor spotlight are drawn into one tiny canvas (1/6 of
 * the window) and stretched to fill it. They're soft gradients, so the low
 * resolution doesn't show, and the GPU holds one small texture instead of
 * three window-sized layers. The grid and film grain are static CSS.
 */

const SCALE = 1 / 6
const FPS = 30

type Rgb = readonly [number, number, number]
interface Blob {
  color: Rgb
  /** Centre alpha at rest and while a reply streams. */
  alpha: readonly [number, number]
  /** Diameter as a fraction of the window's longer side. */
  size: number
  /** Seconds for one sweep; the second value applies while streaming. */
  period: readonly [number, number]
  /** Keyframes: centre x, y in px for a w×h window, and scale. */
  at: (w: number, h: number) => readonly (readonly [number, number, number])[]
}

const BLOBS: Blob[] = [
  {
    color: [124, 220, 255],
    alpha: [0.18, 0.28],
    size: 0.7,
    period: [26, 26],
    at: (w, h) => {
      const m = Math.max(w, h)
      return [
        [0.15 * m, 0, 1],
        [0.15 * m + 0.18 * w, 0.14 * h, 1.15],
      ]
    },
  },
  {
    color: [125, 107, 255],
    alpha: [0.19, 0.3],
    size: 0.7,
    period: [32, 32],
    at: (w, h) => {
      const m = Math.max(w, h)
      return [
        [w - 0.1 * m, h + 0.05 * m, 1],
        [w - 0.1 * m - 0.22 * w, h + 0.05 * m - 0.12 * h, 1.1],
      ]
    },
  },
  {
    color: [77, 141, 255],
    alpha: [0.08, 0.14],
    size: 0.5,
    period: [22, 8],
    at: (w, h) => {
      const m = Math.max(w, h)
      const x = 0.35 * w + 0.25 * m
      const y = 0.2 * h + 0.25 * m
      return [
        [x, y, 1],
        [x - 0.2 * w, y + 0.1 * h, 1.2],
        [x + 0.1 * w, y - 0.15 * h, 0.9],
      ]
    },
  },
]

/**
 * On paper the same light reads as a wash of watercolor: deeper colors, or they'd vanish into the
 * white, and a little more of them. Per blob, in the order above: color and strength.
 */
const PAPER: readonly { color: Rgb; strength: number }[] = [
  { color: [86, 190, 236], strength: 1.9 },
  { color: [150, 132, 244], strength: 1.35 },
  { color: [96, 158, 250], strength: 1.7 },
]

const ease = (p: number) => 0.5 - 0.5 * Math.cos(Math.PI * p)

/** Position along a ping-pong path through the keyframes, eased per segment like a CSS animation. */
function along(keys: readonly (readonly [number, number, number])[], phase: number) {
  let p = phase % 2
  if (p > 1) p = 2 - p
  const segs = keys.length - 1
  const i = Math.min(segs - 1, Math.floor(p * segs))
  const local = ease(p * segs - i)
  const a = keys[i]
  const b = keys[i + 1]
  return [a[0] + (b[0] - a[0]) * local, a[1] + (b[1] - a[1]) * local, a[2] + (b[2] - a[2]) * local] as const
}

export function Background({ energized }: { energized: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const energy = useRef(energized)
  energy.current = energized

  useEffect(() => {
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d', { alpha: true })
    if (!canvas || !ctx) return

    const still = matchMedia('(prefers-reduced-motion: reduce)').matches
    let w = 0
    let h = 0
    let mx = innerWidth / 2
    let my = innerHeight * 0.3
    let level = energy.current ? 1 : 0
    const phases = BLOBS.map(() => 0)
    let last = performance.now()
    let frame = 0

    const resize = () => {
      w = innerWidth
      h = innerHeight
      canvas.width = Math.max(1, Math.ceil(w * SCALE))
      canvas.height = Math.max(1, Math.ceil(h * SCALE))
    }

    const draw = () => {
      ctx.setTransform(SCALE, 0, 0, SCALE, 0, 0)
      ctx.clearRect(0, 0, w, h)
      const m = Math.max(w, h)
      const light = getLook() === 'light'
      BLOBS.forEach((b, i) => {
        const [x, y, s] = along(b.at(w, h), phases[i])
        // CSS radial-gradient(circle, c, transparent 60%) on a square of side d fades out at 0.6·d/√2.
        const r = 0.424 * b.size * m * s
        const a = (b.alpha[0] + (b.alpha[1] - b.alpha[0]) * level) * (light ? PAPER[i].strength : 1)
        const color = (light ? PAPER[i].color : b.color).join(',')
        const g = ctx.createRadialGradient(x, y, 0, x, y, r)
        g.addColorStop(0, `rgba(${color},${a})`)
        g.addColorStop(1, `rgba(${color},0)`)
        ctx.fillStyle = g
        ctx.fillRect(x - r, y - r, r * 2, r * 2)
      })
      const g = ctx.createRadialGradient(mx, my, 0, mx, my, 300)
      const spot = light ? '60,170,230' : '124,220,255'
      g.addColorStop(0, `rgba(${spot},${light ? 0.12 : 0.07})`)
      g.addColorStop(1, `rgba(${spot},0)`)
      ctx.fillStyle = g
      ctx.fillRect(mx - 300, my - 300, 600, 600)
    }

    const tick = (now: number) => {
      frame = requestAnimationFrame(tick)
      const dt = (now - last) / 1000
      if (dt < 1 / FPS - 0.002) return
      last = now
      const step = Math.min(dt, 0.1)
      // Ease the streaming glow in and out over about a second.
      level += ((energy.current ? 1 : 0) - level) * Math.min(1, step * 3)
      if (!still) BLOBS.forEach((b, i) => (phases[i] += step / (b.period[0] + (b.period[1] - b.period[0]) * level)))
      draw()
    }

    const onMove = (e: PointerEvent) => {
      mx = e.clientX
      my = e.clientY
    }

    resize()
    draw()
    frame = requestAnimationFrame(tick)
    addEventListener('resize', resize)
    addEventListener('pointermove', onMove, { passive: true })
    return () => {
      cancelAnimationFrame(frame)
      removeEventListener('resize', resize)
      removeEventListener('pointermove', onMove)
    }
  }, [])

  return (
    <div className="bg" aria-hidden>
      <canvas ref={canvasRef} className="bg__aurora" />
      <div className="bg__stars" />
      <div className="bg__grid" />
      <div className="bg__noise" />
    </div>
  )
}
