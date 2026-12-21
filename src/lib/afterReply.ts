import { previewCompareShot, previewConsole, previewNav, previewProblems, type PreviewProblems, type PreviewShot } from './api'
import { HMR, autoReloadOn, previewSettled } from './autoReload'
import { cleanProblems, newErrors, signature, type PageCheck, type RawProblem } from './autofix'
import { fromBase64, storeAttachment } from './attachments'
import { probe } from './devServer'
import { getPreviewLive, waitForPreview } from './preview'
import { getRecorder } from './recording'
import type { Attachment, BeforeAfter, PageError, PreviewDevice } from './types'

/*
 * Watches the preview around one reply: what was wrong and how it looked just before the
 * reply's first file change, and again once the page has settled at the end. The decisions
 * are in `autofix.ts`. Nothing here may slow a reply down much or make it fail: every step has
 * a time limit and gives up quietly.
 */

/** The first file change waits at most this long for the "before" state. */
const BEFORE_MS = 1200
/** The page counts as settled once this long passes without loading or a new error. */
const QUIET_MS = 900
const SETTLE_MAX_MS = 6000

const sleep = (ms: number) => new Promise<void>((r) => window.setTimeout(r, ms))

/** `work`'s result, or null when it fails or takes longer than `ms`. */
const within = <T>(work: Promise<T>, ms: number): Promise<T | null> => Promise.race([work.catch(() => null), sleep(ms).then(() => null)])

const samePage = (a: string, b: string) => a.split('#')[0] === b.split('#')[0]

const checkOf = (p: PreviewProblems, dead = p.unreachable): PageCheck => ({ url: getPreviewLive().url || p.url, overlay: p.overlay, status: p.status, dead })

/**
 * Where the last check left off. Errors a fix solved stay in the document's list when the page
 * updated itself without a reload; they mustn't count as "already there" for the next reply.
 */
let checked: { doc: number; cursor: number; still: string[] } | null = null

/** The errors in the page now, as signatures. */
function known(p: PreviewProblems) {
  const c = checked && checked.doc === p.doc && checked.cursor <= p.cursor ? checked : null
  const entries = c ? p.entries.filter((e) => e.id > c.cursor) : p.entries
  return [...(c?.still ?? []), ...cleanProblems(entries, checkOf(p)).map(signature)]
}

export interface CheckResult {
  /** The errors the reply caused. */
  errors: PageError[]
  url: string
}

export class ReplyWatch {
  /** Signatures of the errors from before the first change; null while there was no page to look at. */
  before: string[] | null = null
  private shot: { shot: PreviewShot; url: string; device: PreviewDevice } | null = null
  private started: Promise<void> | null = null
  private first: { doc: number; cursor: number } | null = null
  /** Where the page's errors stood just before the latest change, and once the page had taken it in. */
  private last: { doc: number; cursor: number } | null = null
  private taken: { doc: number; cursor: number } | null = null
  private console = -1
  private changes = 0
  /** The page didn't answer in time: don't make later changes wait for it as well. */
  private slow = false

  /** `picture`: take a "before" picture too. */
  constructor(private readonly picture: () => boolean) {}

  /** Awaited right before each file change. Never throws. */
  beforeChange = async () => {
    if (this.started) {
      await this.started
      if (!this.slow) await this.mark()
      return
    }
    this.started = this.start()
    await this.started
  }

  private async start() {
    const s = getPreviewLive()
    if (!s.open || !s.url) return
    const [problems, shot, log] = await Promise.all([
      within(previewProblems(), BEFORE_MS),
      this.picture() && s.visible && getRecorder().phase !== 'recording' ? within(previewCompareShot(), BEFORE_MS) : null,
      within(previewConsole(), BEFORE_MS),
    ])
    // A browser's "can't reach this page" is nothing to compare with.
    if (shot && !problems?.unreachable) this.shot = { shot, url: s.url, device: s.device }
    if (log) this.console = log.cursor
    if (!problems) {
      this.slow = true
      return
    }
    this.before = known(problems)
    this.first = this.last = { doc: problems.doc, cursor: problems.cursor }
  }

  private async mark() {
    if (!getPreviewLive().open) return
    const p = await within(previewProblems(), 400)
    if (p) this.last = { doc: p.doc, cursor: p.cursor }
    else this.slow = true
  }

  /** After each file change: errors from here on, once the page took the change in, are real. */
  changed = () => {
    const n = ++this.changes
    this.taken = null
    void (async () => {
      await previewSettled()
      await sleep(600)
      if (n !== this.changes) return
      const p = await within(previewProblems(), 2000)
      if (p && n === this.changes) this.taken = { doc: p.doc, cursor: p.cursor }
    })()
  }

  /** The page after a load or an update, once nothing happens any more. Null when it's gone. */
  private async settled(alive: () => boolean): Promise<PreviewProblems | null> {
    await waitForPreview((s) => !s.loading || !s.open, 15_000)
    const until = Date.now() + SETTLE_MAX_MS
    let quiet = Date.now()
    let cursor = -1
    let last: PreviewProblems | null = null
    while (alive() && getPreviewLive().open) {
      const p = await within(previewProblems(), 3000)
      if (p) {
        if (p.cursor !== cursor || getPreviewLive().loading) quiet = Date.now()
        cursor = p.cursor
        last = p
      }
      if (Date.now() - quiet >= QUIET_MS || Date.now() > until) return last
      await sleep(200)
    }
    return null
  }

  /** Did the page take the changes in? Only in doubt when "Update the preview" is off. */
  private async updated(p: PreviewProblems) {
    if (autoReloadOn() || !this.first || p.doc !== this.first.doc) return true
    const log = this.console >= 0 ? await within(previewConsole(this.console), 2000) : null
    return Boolean(log?.entries.some((e) => HMR.test(e.text)))
  }

  /**
   * Looks at the page once the reply is done. `before`: the errors that don't count. Null when
   * there's nothing to say (the preview closed, `alive` turned false, the page wasn't updated).
   */
  async check(before: string[], alive: () => boolean): Promise<CheckResult | null> {
    await previewSettled()
    if (!alive() || !getPreviewLive().open) return null
    let p = await this.settled(alive)
    if (!p || !(await this.updated(p))) return null

    // A dev server that restarts (its config changed) is away for a moment.
    let up = false
    for (let i = 0; i < 6 && alive() && !up; i++) {
      up = await probe(getPreviewLive().url || p.url, 3000)
      if (!up) await sleep(800)
    }
    if (!alive() || !getPreviewLive().open) return null
    const reload = async () => {
      await previewNav({ action: 'reload' }).catch(() => {})
      await waitForPreview((s) => s.loading, 1000)
      return this.settled(alive)
    }
    // The server is back, but the page still shows the browser's own error.
    if (up && p.unreachable) {
      p = await reload()
      if (!p) return null
    }

    const pick = (from: PreviewProblems, test: (e: RawProblem) => boolean) => newErrors(cleanProblems(from.entries.filter(test), checkOf(from, !up || from.unreachable)), before)
    const sameDoc = this.last && p.doc === this.last.doc
    // Without a page load since the last change, errors from while the files changed may be about
    // a half-finished state (one file imported another that came a moment later).
    const from = sameDoc ? (this.taken?.doc === p.doc ? this.taken.cursor : Infinity) : 0
    const start = sameDoc && this.first?.doc === p.doc ? this.first.cursor : 0
    let errors = pick(p, (e) => e.id > from)
    if (sameDoc && up && !p.overlay) {
      const sure = new Set(errors.map(signature))
      const doubt = pick(p, (e) => e.id > start && e.id <= from).filter((e) => !sure.has(signature(e)))
      if (doubt.length) {
        // Load the page again: what is really wrong comes back.
        const again = await reload()
        if (!again) return null
        p = again
        const now = pick(again, () => true)
        const both = new Set(now.map(signature))
        errors = [...now, ...errors.filter((e) => !both.has(signature(e)))]
      }
    }
    if (!alive()) return null
    checked = { doc: p.doc, cursor: p.cursor, still: [...before, ...errors.map(signature)] }
    return { errors, url: getPreviewLive().url || p.url }
  }

  /** The before and after pictures, saved; null without a "before", or when nothing visibly changed. */
  async compare(alive: () => boolean): Promise<BeforeAfter | null> {
    const b = this.shot
    if (!b || getRecorder().phase === 'recording') return null
    if (!(await waitForPreview((s) => s.visible || !s.open, 3000))) return null
    const s = getPreviewLive()
    if (!alive() || !s.open || !samePage(s.url, b.url) || !b.shot.viewport) return null
    if ((await within(previewProblems(), 2000))?.unreachable) return null
    const after = await within(previewCompareShot(b.shot.viewport), 5000)
    if (!after || !alive()) return null
    const [one, two] = await Promise.all([bitmap(b.shot), bitmap(after)])
    try {
      if (!looksDifferent(one, two)) return null
      const [x, y] = await Promise.all([smaller(one, b.shot), smaller(two, after)])
      if (!alive()) return null
      const [before, now] = await Promise.all([save(x, 'Before', one), save(y, 'After', two)])
      return { before, after: now, url: s.url }
    } finally {
      one.close()
      two.close()
    }
  }
}

/* ---------- pictures ---------- */

const bitmap = (s: PreviewShot) => createImageBitmap(new Blob([fromBase64(s.data) as BlobPart], { type: s.mime }))

function canvasOf(img: ImageBitmap) {
  const c = new OffscreenCanvas(img.width, img.height)
  const g = c.getContext('2d', { willReadFrequently: true })
  if (!g) throw new Error('No canvas')
  g.drawImage(img, 0, 0)
  return { c, g }
}

/** A handful of clearly different pixels is a change; compression noise isn't. */
const DIFFERENT_BY = 24
const DIFFERENT_PIXELS = 24

function looksDifferent(a: ImageBitmap, b: ImageBitmap) {
  if (a.width !== b.width || a.height !== b.height) return true
  const x = canvasOf(a).g.getImageData(0, 0, a.width, a.height).data
  const y = canvasOf(b).g.getImageData(0, 0, b.width, b.height).data
  let n = 0
  for (let i = 0; i < x.length; i += 4) {
    if (Math.abs(x[i] - y[i]) > DIFFERENT_BY || Math.abs(x[i + 1] - y[i + 1]) > DIFFERENT_BY || Math.abs(x[i + 2] - y[i + 2]) > DIFFERENT_BY) {
      if (++n >= DIFFERENT_PIXELS) return true
    }
  }
  return false
}

/** WebP is about half a JPEG's size for a web page; the original stays when it's smaller. */
async function smaller(img: ImageBitmap, shot: PreviewShot): Promise<{ bytes: Uint8Array; mime: string }> {
  const original = fromBase64(shot.data)
  const blob = await canvasOf(img).c.convertToBlob({ type: 'image/webp', quality: 0.82 })
  if (blob.type !== 'image/webp' || blob.size >= original.length) return { bytes: original, mime: shot.mime }
  return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: blob.type }
}

async function save(file: { bytes: Uint8Array; mime: string }, name: string, img: ImageBitmap): Promise<Attachment> {
  const saved = await storeAttachment(file.bytes, file.mime, `${name}.${file.mime.split('/')[1].replace('jpeg', 'jpg')}`)
  return { id: saved.id, kind: 'image', name, mime: saved.mime || file.mime, size: saved.size ?? file.bytes.length, width: img.width, height: img.height }
}
