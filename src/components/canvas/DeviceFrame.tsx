import type { PreviewDevice } from '../../lib/types'
import { DEVICES } from '../../lib/preview'

/** Where the page sits in the stage, in stage pixels, and how it's scaled. */
export interface PageLayout {
  x: number
  y: number
  w: number
  h: number
  scale: number
  /** The page's CSS size (what the site sees as its viewport). */
  viewportW: number
  viewportH: number
  /** The device frame's thickness around the page: left, right, top, bottom. */
  bez: { l: number; r: number; t: number; b: number }
}

/** Width of the rulers along the top and left edge. */
export const RULER = 20

const BEZELS: Record<PreviewDevice, PageLayout['bez']> = {
  desktop: { l: 0, r: 0, t: 0, b: 0 },
  laptop: { l: 0, r: 0, t: 0, b: 0 },
  tablet: { l: 10, r: 10, t: 12, b: 12 },
  mobile: { l: 11, r: 11, t: 32, b: 26 },
}

/**
 * Fits the device into the stage: Desktop fills it; a wider device than the stage is scaled
 * down to fit (scale < 1); the page always fills the stage's height.
 */
export function layoutPage(stageW: number, stageH: number, device: PreviewDevice, rulers: boolean): PageLayout {
  const off = rulers ? RULER : 0
  const pad = device === 'desktop' ? 0 : 14
  const bez = BEZELS[device]
  const availW = Math.max(0, stageW - off)
  const availH = Math.max(0, stageH - off)
  const maxW = Math.max(40, availW - pad * 2 - bez.l - bez.r)
  const maxH = Math.max(40, availH - pad * 2 - bez.t - bez.b)
  const devW = DEVICES[device].width ?? Math.round(maxW)
  const scale = Math.min(1, maxW / devW)
  const w = Math.round(devW * scale)
  const h = Math.round(maxH)
  const frameW = w + bez.l + bez.r
  const x = Math.round(off + (availW - frameW) / 2 + bez.l)
  const y = Math.round(off + pad + bez.t)
  return { x, y, w, h, scale, viewportW: devW, viewportH: Math.round(h / scale), bez }
}

/**
 * The frame drawn around the page: a phone for Mobile, a thin tablet for Tablet, a hairline
 * for the rest. It's HTML around the native page, never over it.
 */
export function DeviceFrame({ device, page }: { device: PreviewDevice; page: PageLayout }) {
  const { bez } = page
  return (
    <div
      className={`pv-frame pv-frame--${device}`}
      style={{ left: page.x - bez.l, top: page.y - bez.t, width: page.w + bez.l + bez.r, height: page.h + bez.t + bez.b }}
      aria-hidden
    >
      {device === 'mobile' && (
        <>
          <i className="pv-frame__speaker" />
          <i className="pv-frame__home" />
          <i className="pv-frame__btn pv-frame__btn--power" />
          <i className="pv-frame__btn pv-frame__btn--vol" />
        </>
      )}
      {device === 'tablet' && <i className="pv-frame__cam" />}
    </div>
  )
}
