import type { ImageMime } from './api'
import { fromBase64, toBase64 } from './attachments'

/*
 * Rulers and guides on the pictures the model gets of the preview (screenshots, pick crops,
 * recording frames), so it can work with them ("center the buttons on the ruler's middle"):
 * a top and a left ruler band in page CSS pixels (the coordinates of the panel's rulers, of
 * the guides and of preview_inspect's boxes), and the user's guide lines across the picture.
 * The in-page overlay that shows the guides to the user is hidden while a picture is taken,
 * so nothing is drawn twice. `rulerNote` says the same numbers in words.
 */

export interface PageGuide {
  /** `h`: a horizontal line at y = pos; `v`: a vertical line at x = pos (viewport CSS px). */
  axis: 'h' | 'v'
  pos: number
}

/* ---------- the guides the user has now (kept by PreviewPanel) ---------- */

let current: PageGuide[] = []

/** PreviewPanel: the open chat's guides, or none while they're hidden (⇧R). */
export function setPageGuides(guides: PageGuide[]) {
  current = guides.map((g) => ({ axis: g.axis, pos: g.pos }))
}

/** The guides shown in the preview now. */
export const pageGuides = (): PageGuide[] => current.slice()

/* ---------- what a picture shows ---------- */

export interface RulerSpec {
  /** Ruler coordinates (page CSS px) of the picture's left and top edge. */
  x: number
  y: number
  /** The picture's size in page CSS px. */
  width: number
  height: number
  /** The page's viewport in CSS px (the rulers' middle is marked from it). */
  pageWidth: number
  pageHeight: number
  /** Guides, in the same coordinates. */
  guides: PageGuide[]
  /** The left ruler counts document pixels (a full-page picture). */
  document?: boolean
}

/** Picture of the viewport area `area` (viewport CSS px), taken with the viewport scrolled to `scroll`. */
export function specFor(
  area: { x: number; y: number; width: number; height: number },
  viewport: { x: number; y: number; width: number; height: number },
  guides: PageGuide[],
  fullPage = false,
): RulerSpec {
  if (fullPage) {
    // Document coordinates: horizontal guides sit where they are on screen now.
    return {
      x: area.x + viewport.x,
      y: area.y + viewport.y,
      width: area.width,
      height: area.height,
      pageWidth: viewport.width,
      pageHeight: viewport.height,
      guides: guides.map((g) => (g.axis === 'h' ? { axis: 'h', pos: g.pos + viewport.y } : { axis: 'v', pos: g.pos + viewport.x })),
      document: true,
    }
  }
  return { x: area.x, y: area.y, width: area.width, height: area.height, pageWidth: viewport.width, pageHeight: viewport.height, guides }
}

const r = (n: number) => Math.round(n)

/** The rulers' numbers in words, for the text beside the picture (and models that can't see it). */
export function rulerNote(s: RulerSpec): string {
  const whole = r(s.x) === 0 && r(s.y) === 0 && r(s.width) === r(s.pageWidth) && r(s.height) === r(s.pageHeight)
  const parts = [`Rulers (page CSS px, the coordinates of preview_inspect boxes and preview_click): page width ${r(s.pageWidth)} px (center ${r(s.pageWidth / 2)} px), viewport height ${r(s.pageHeight)} px (middle ${r(s.pageHeight / 2)} px).`]
  if (s.document) parts.push(`This picture shows the whole document, x ${r(s.x)} to ${r(s.x + s.width)}, document y ${r(s.y)} to ${r(s.y + s.height)} (the left ruler counts from the top of the document).`)
  else if (!whole) parts.push(`This picture shows x ${r(s.x)} to ${r(s.x + s.width)}, y ${r(s.y)} to ${r(s.y + s.height)}.`)
  const v = s.guides.filter((g) => g.axis === 'v').map((g) => `${r(g.pos)} px`)
  const h = s.guides.filter((g) => g.axis === 'h').map((g) => `${r(g.pos)} px`)
  if (v.length || h.length) {
    const list = [v.length ? `vertical at ${v.join(', ')}` : '', h.length ? `horizontal at ${h.join(', ')}` : ''].filter(Boolean).join('; ')
    parts.push(`The user's guides: ${list}.`)
  }
  return parts.join(' ')
}

/* ---------- drawing ---------- */

/** The bands' thickness in picture pixels. */
export const BAND = 22
const BG = '#0a0d16'
const EDGE = 'rgba(255, 255, 255, 0.14)'
const TICK = 'rgba(192, 201, 219, 0.6)'
const NUM = '#a4adc2'
const GUIDE = '#ff4fb4'
const GUIDE_LABEL = '#c2338a'
const CENTER = '#7cdcff'
const FONT = 'ui-monospace, "Cascadia Mono", Consolas, monospace'

type AnyCanvas = OffscreenCanvas | HTMLCanvasElement
type Ctx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D

function makeCanvas(w: number, h: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h)
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return c
}

function encode(c: AnyCanvas, mime: ImageMime): Promise<Blob> {
  const quality = mime === 'image/jpeg' ? 0.85 : undefined
  if ('convertToBlob' in c) return c.convertToBlob({ type: mime, quality })
  return new Promise((ok, fail) => c.toBlob((b) => (b ? ok(b) : fail(new Error("Couldn't encode the picture"))), mime, quality))
}

/** The smallest step whose ticks are at least `min` picture pixels apart. */
const pick = (steps: number[], scale: number, min: number) => steps.find((s) => s * scale >= min) ?? steps[steps.length - 1]

function pill(g: Ctx, text: string, x: number, y: number, bg: string, maxX: number, maxY: number) {
  g.font = `600 10px ${FONT}`
  const w = Math.ceil(g.measureText(text).width) + 8
  const h = 14
  const px = Math.max(0, Math.min(x, maxX - w))
  const py = Math.max(0, Math.min(y, maxY - h))
  g.fillStyle = bg
  g.beginPath()
  g.roundRect(px, py, w, h, 4)
  g.fill()
  g.fillStyle = '#fff'
  g.textBaseline = 'middle'
  g.textAlign = 'left'
  g.fillText(text, px + 4, py + h / 2 + 0.5)
}

/**
 * Draws `img` (`imgW`×`imgH` picture pixels showing `spec`) with a ruler band on top and on the
 * left and the guide lines across it, onto a new canvas `BAND` px wider and taller.
 */
export function drawWithRulers(img: CanvasImageSource, imgW: number, imgH: number, spec: RulerSpec): AnyCanvas {
  const W = imgW + BAND
  const H = imgH + BAND
  const c = makeCanvas(W, H)
  const g = c.getContext('2d') as Ctx | null
  if (!g) throw new Error('No canvas')
  const sx = spec.width > 0 ? imgW / spec.width : 1
  const sy = spec.height > 0 ? imgH / spec.height : 1
  // Picture position of page coordinate u.
  const px = (u: number) => BAND + (u - spec.x) * sx
  const py = (u: number) => BAND + (u - spec.y) * sy

  g.drawImage(img, BAND, BAND, imgW, imgH)
  g.fillStyle = BG
  g.fillRect(0, 0, W, BAND)
  g.fillRect(0, 0, BAND, H)

  // Ticks every 10 page px (fewer when scaled down), longer every 50, numbered every 100.
  const axis = (horizontal: boolean) => {
    const scale = horizontal ? sx : sy
    const from = horizontal ? spec.x : spec.y
    const to = from + (horizontal ? spec.width : spec.height)
    const minor = pick([10, 50, 100, 500, 1000], scale, 4)
    const mid = minor * 5
    const label = pick([100, 200, 500, 1000, 2000, 5000], scale, 34)
    g.strokeStyle = TICK
    g.lineWidth = 1
    g.beginPath()
    for (let u = Math.ceil(from / minor) * minor; u <= to; u += minor) {
      const len = u % label === 0 ? 12 : u % mid === 0 ? 7 : 4
      const p = Math.round(horizontal ? px(u) : py(u)) + 0.5
      if (horizontal) {
        g.moveTo(p, BAND)
        g.lineTo(p, BAND - len)
      } else {
        g.moveTo(BAND, p)
        g.lineTo(BAND - len, p)
      }
    }
    g.stroke()
    g.fillStyle = NUM
    g.font = `9px ${FONT}`
    g.textBaseline = 'alphabetic'
    for (let u = Math.ceil(from / label) * label; u <= to; u += label) {
      const p = Math.round(horizontal ? px(u) : py(u))
      if (horizontal) {
        g.textAlign = 'left'
        g.fillText(String(u), p + 3, 10)
      } else {
        g.save()
        g.translate(10, p + 3)
        g.rotate(-Math.PI / 2)
        g.textAlign = 'right'
        g.fillText(String(u), 0, 0)
        g.restore()
      }
    }
    // The middle of the page, marked: "center 720".
    const middle = (horizontal ? spec.pageWidth : spec.pageHeight) / 2
    const centerAt = horizontal || !spec.document ? middle : undefined
    if (centerAt !== undefined && centerAt >= from && centerAt <= to) {
      const p = Math.round(horizontal ? px(centerAt) : py(centerAt)) + 0.5
      g.fillStyle = CENTER
      g.beginPath()
      if (horizontal) {
        g.moveTo(p - 5, BAND - 6)
        g.lineTo(p + 5, BAND - 6)
        g.lineTo(p, BAND)
      } else {
        g.moveTo(BAND - 6, p - 5)
        g.lineTo(BAND - 6, p + 5)
        g.lineTo(BAND, p)
      }
      g.closePath()
      g.fill()
      g.font = `600 9px ${FONT}`
      const text = `center ${Math.round(centerAt)}`
      const tw = g.measureText(text).width
      if (horizontal) {
        const x = Math.max(BAND, Math.min(p + 6, W - tw - 4))
        g.fillStyle = BG
        g.fillRect(x - 2, 1, tw + 4, 11)
        g.fillStyle = CENTER
        g.textAlign = 'left'
        g.fillText(text, x, 10)
      } else {
        g.save()
        g.translate(10, Math.max(tw + 4 + BAND, Math.min(p - 6, H - 2)))
        g.rotate(-Math.PI / 2)
        g.fillStyle = BG
        g.fillRect(-2, -9, tw + 4, 11)
        g.fillStyle = CENTER
        g.textAlign = 'left'
        g.fillText(text, 0, 0)
        g.restore()
      }
    }
  }
  axis(true)
  axis(false)

  // The bands' inner edges and the corner.
  g.fillStyle = EDGE
  g.fillRect(BAND - 1, 0, 1, H)
  g.fillRect(0, BAND - 1, W, 1)
  g.fillStyle = BG
  g.fillRect(0, 0, BAND - 1, BAND - 1)
  g.fillStyle = NUM
  g.font = `8px ${FONT}`
  g.textAlign = 'center'
  g.textBaseline = 'middle'
  g.fillText('px', BAND / 2, BAND / 2)

  // The guides: a line across the picture, a notch on the ruler and the position.
  for (const gd of spec.guides) {
    const vertical = gd.axis === 'v'
    const p = Math.round(vertical ? px(gd.pos) : py(gd.pos))
    if (vertical ? p < BAND || p >= W : p < BAND || p >= H) continue
    g.fillStyle = GUIDE
    if (vertical) {
      g.fillRect(p, BAND, 1, H - BAND)
      g.fillRect(p - 3, BAND - 7, 7, 7)
    } else {
      g.fillRect(BAND, p, W - BAND, 1)
      g.fillRect(BAND - 7, p - 3, 7, 7)
    }
    const text = `${vertical ? 'x' : 'y'} ${Math.round(gd.pos)}`
    if (vertical) pill(g, text, p + 4, BAND + 4, GUIDE_LABEL, W, H)
    else pill(g, text, BAND + 4, p - 17 >= BAND ? p - 17 : p + 3, GUIDE_LABEL, W, H)
  }
  return c
}

export interface RuledImage {
  mime: ImageMime
  /** base64 */
  data: string
  bytes: Uint8Array
  width: number
  height: number
}

/** A picture (base64) with the rulers and guides drawn on. PNG stays PNG; anything else becomes JPEG. */
export async function addRulers(data: string, mime: string, spec: RulerSpec): Promise<RuledImage> {
  const raw = fromBase64(data)
  const bmp = await createImageBitmap(new Blob([raw as BlobPart], { type: mime || 'image/jpeg' }))
  try {
    const c = drawWithRulers(bmp, bmp.width, bmp.height, spec)
    const out: ImageMime = mime === 'image/png' ? 'image/png' : 'image/jpeg'
    const bytes = new Uint8Array(await (await encode(c, out)).arrayBuffer())
    return { mime: out, data: toBase64(bytes), bytes, width: c.width, height: c.height }
  } finally {
    bmp.close()
  }
}
