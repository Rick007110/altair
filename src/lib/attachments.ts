import { useEffect, useState } from 'react'
import { ApiError, deleteAttachments, readAttachment, saveAttachment, type ImageMime, type Part } from './api'
import { noteImageSize } from './budget'
import { pdfParts, pdfRoom, type PdfRoom } from './pdf'
import type { Attachment, Msg } from './types'

/*
 * Attachments (docs/CONTRACT-attachments.md §5): the UI shrinks images, reads text files,
 * hands the bytes to Rust, and keeps only the details in the saved chat. When a message is
 * sent, the bytes are read back (from a small in-memory cache, or from Rust) to build parts.
 */

export const MAX_ATTACHMENTS = 10
/** Text files up to this size are sent as text. */
export const MAX_TEXT_BYTES = 200 * 1024
/** PDFs are kept as they are, so Rust's own limit applies. */
export const MAX_PDF_BYTES = 10 * 1024 * 1024
/** Longest side of an image after downscaling. */
const MAX_SIDE = 1568
const JPEG_QUALITY = 0.85
/** An image this small (and within MAX_SIDE) is kept exactly as it is. */
const SMALL_IMAGE = 300 * 1024
/** GIFs are kept as they are, up to this size. */
const MAX_GIF = 5 * 1024 * 1024
/** Bigger images aren't even decoded (Rust takes at most 10 MB after shrinking anyway). */
const MAX_IMAGE_INPUT = 60 * 1024 * 1024

const IMAGE_MIMES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

const TEXT_EXTENSIONS = new Set(
  (
    'txt text md markdown mdx rst adoc org log csv tsv json jsonc json5 ndjson jsonl yaml yml toml ini cfg conf env.example properties xml svg html htm css scss sass less ' +
    'js mjs cjs jsx ts mts cts tsx vue svelte astro py pyi rb php pl pm lua r jl go rs java kt kts scala groovy gradle c h cc cpp cxx hpp hh hxx cs fs fsx vb swift m mm dart ' +
    'zig nim ex exs erl hrl hs elm clj cljs edn lisp scm ml mli sql graphql gql proto sh bash zsh fish ps1 psm1 psd1 bat cmd mk cmake dockerfile makefile ' +
    'gitignore gitattributes editorconfig prettierrc eslintrc babelrc npmrc nvmrc lock tex bib srt vtt diff patch'
  ).split(/\s+/),
)
/** Files known by name alone. */
const TEXT_NAMES = new Set(['dockerfile', 'makefile', 'license', 'readme', 'changelog', 'procfile', 'gemfile', 'rakefile', 'cmakelists.txt'])

/** `notes.MD` → `md`; `Dockerfile` → `dockerfile`; no dot → `''`. */
export const extOf = (name: string) => {
  const base = name.toLowerCase().split(/[\\/]/).pop() ?? ''
  const dot = base.lastIndexOf('.')
  if (dot < 0) return TEXT_NAMES.has(base) ? base : ''
  return base.slice(dot + 1)
}

export type FileKind = Attachment['kind']

/** What a file can be sent as, or null when it can't be attached. */
export function kindOf(file: File): FileKind | null {
  if (IMAGE_MIMES.includes(file.type)) return 'image'
  const base = file.name.toLowerCase()
  if (file.type === 'application/pdf' || extOf(base) === 'pdf') return 'pdf'
  if (file.type.startsWith('text/') || file.type === 'application/json') return 'text'
  if (TEXT_EXTENSIONS.has(extOf(base)) || TEXT_NAMES.has(base)) return 'text'
  // Some screenshot tools paste images with no type; trust a known image extension.
  if (!file.type && /\.(png|jpe?g|webp|gif)$/.test(base)) return 'image'
  return null
}

/** `12345` → `12.1 KB` */
export function formatBytes(n: number) {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/* ---------- images ---------- */

export interface PreparedImage {
  blob: Blob
  mime: ImageMime
  width: number
  height: number
}

const guessMime = (file: File): ImageMime => {
  if (IMAGE_MIMES.includes(file.type)) return file.type as ImageMime
  const ext = extOf(file.name)
  return ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg'
}

type AnyCanvas = OffscreenCanvas | HTMLCanvasElement

function makeCanvas(w: number, h: number): AnyCanvas {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h)
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return c
}

const ctx2d = (c: AnyCanvas, readback = false) =>
  c.getContext('2d', readback ? { willReadFrequently: true } : undefined) as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null

function encode(c: AnyCanvas, type: 'image/png' | 'image/jpeg', quality?: number): Promise<Blob> {
  if ('convertToBlob' in c) return c.convertToBlob({ type, quality })
  return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't encode the image"))), type, quality))
}

/** Cheap transparency check: draws a small copy and looks for any pixel that isn't opaque. */
function hasTransparency(bitmap: ImageBitmap) {
  const scale = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height))
  const w = Math.max(1, Math.round(bitmap.width * scale))
  const h = Math.max(1, Math.round(bitmap.height * scale))
  const c = makeCanvas(w, h)
  const g = ctx2d(c, true)
  if (!g) return false
  g.drawImage(bitmap, 0, 0, w, h)
  const px = g.getImageData(0, 0, w, h).data
  for (let i = 3; i < px.length; i += 4) if (px[i] < 250) return true
  return false
}

/**
 * Shrinks an image so its longest side is at most 1568 px and re-encodes it as JPEG 0.85,
 * unless it's a PNG or WebP with transparency (kept as PNG) or already small (kept as is).
 * GIFs are kept as they are.
 */
export async function prepareImage(file: File): Promise<PreparedImage> {
  const mime = guessMime(file)
  if (mime === 'image/gif' && file.size > MAX_GIF) throw new Error(`${file.name} is over ${formatBytes(MAX_GIF)} (GIFs are sent as they are)`)
  if (file.size > MAX_IMAGE_INPUT) throw new Error(`${file.name} is too big (${formatBytes(file.size)})`)

  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new Error(`${file.name} couldn't be read as an image`)
  }
  try {
    const { width, height } = bitmap
    const longest = Math.max(width, height)
    if (mime === 'image/gif') return { blob: file, mime, width, height }
    if (longest <= MAX_SIDE && file.size <= SMALL_IMAGE) return { blob: file, mime, width, height }

    const scale = Math.min(1, MAX_SIDE / longest)
    const w = Math.max(1, Math.round(width * scale))
    const h = Math.max(1, Math.round(height * scale))
    const keepPng = (mime === 'image/png' || mime === 'image/webp') && hasTransparency(bitmap)

    // A high-quality resize from the browser, then one draw onto the canvas.
    let source: ImageBitmap = bitmap
    if (scale < 1) {
      try {
        source = await createImageBitmap(bitmap, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' })
      } catch {
        source = bitmap
      }
    }
    const c = makeCanvas(w, h)
    const g = ctx2d(c)
    if (!g) throw new Error("Couldn't shrink the image")
    if (!keepPng) {
      // JPEG has no alpha: give see-through pixels a dark backdrop instead of black noise.
      g.fillStyle = '#0b0e17'
      g.fillRect(0, 0, w, h)
    }
    g.drawImage(source, 0, 0, w, h)
    if (source !== bitmap) source.close()

    const blob = keepPng ? await encode(c, 'image/png') : await encode(c, 'image/jpeg', JPEG_QUALITY)
    // Same size and the re-encode came out bigger: the original is the better file.
    if (scale === 1 && blob.size >= file.size) return { blob: file, mime, width, height }
    return { blob, mime: keepPng ? 'image/png' : 'image/jpeg', width: w, height: h }
  } finally {
    bitmap.close()
  }
}

/* ---------- text ---------- */

/** Reads a text file as UTF-8. Refuses big files and anything that looks binary. */
export async function readTextFile(file: File): Promise<string> {
  if (file.size > MAX_TEXT_BYTES) throw new Error(`${file.name} is ${formatBytes(file.size)}; text files can be at most ${formatBytes(MAX_TEXT_BYTES)}`)
  const text = await file.text()
  if (text.slice(0, 8192).includes('\u0000')) throw new Error(`${file.name} looks like a binary file, not text`)
  return text.replace(/^\uFEFF/, '')
}

/** How a text file goes to the model (contract §5). */
export const textFilePart = (name: string, content: string) => `File: ${name}\n\`\`\`${extOf(name)}\n${content}\n\`\`\``

/* ---------- saving ---------- */

/** Stores the bytes in Rust and keeps them in the cache, so the first send needs no read back. */
export async function storeAttachment(bytes: Uint8Array, mime: string, name: string) {
  const saved = await saveAttachment(bytes, mime, name)
  cachePut(saved.id, saved.mime || mime, toBase64(bytes))
  return saved
}

/** Deletes attachment files (and forgets them here). Errors are ignored: nothing to do about them. */
export function removeAttachments(ids: string[]) {
  const unique = [...new Set(ids.filter(Boolean))]
  if (!unique.length) return
  for (const id of unique) cacheDrop(id)
  void deleteAttachments(unique).catch(() => {})
}

/**
 * Every file a chat's messages keep: attachments, the crops of picked elements, tool
 * screenshots, a recording's thumbnail and overview frames, and the before/after pictures.
 */
export const attachmentIds = (messages: Msg[]) =>
  messages.flatMap((m) => [
    ...(m.attachments?.map((a) => a.id) ?? []),
    ...(m.picks?.flatMap((p) => (p.attachmentId ? [p.attachmentId] : [])) ?? []),
    ...(m.rounds?.flatMap((r) => r.tools.flatMap((t) => t.images?.map((a) => a.id) ?? [])) ?? []),
    ...(m.recording ? [m.recording.poster, ...(m.recording.overview ?? [])].filter(Boolean) : []),
    ...(m.compare ? [m.compare.before.id, m.compare.after.id] : []),
  ])

/** The screen recordings a chat's messages keep (their folders live in Rust). */
export const recordingIds = (messages: Msg[]) => messages.flatMap((m) => (m.recording?.id ? [m.recording.id] : []))

/* ---------- base64 ---------- */

export function toBase64(bytes: Uint8Array) {
  let out = ''
  const step = 0x8000
  for (let i = 0; i < bytes.length; i += step) out += String.fromCharCode(...bytes.subarray(i, i + step))
  return btoa(out)
}

export function fromBase64(data: string) {
  const bin = atob(data)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/* ---------- in-memory cache (LRU, about 50 MB of base64) ---------- */

interface Entry {
  mime: string
  data: string
  url?: string
}

const CACHE_LIMIT = 50 * 1024 * 1024
const cache = new Map<string, Entry>()
let cacheBytes = 0
const inflight = new Map<string, Promise<Entry>>()

function cachePut(id: string, mime: string, data: string) {
  cacheDrop(id)
  cache.set(id, { mime, data })
  cacheBytes += data.length
  // The oldest entries go first; the newest one always stays.
  for (const [key, e] of cache) {
    if (cacheBytes <= CACHE_LIMIT || key === id) break
    cacheDrop(key, e)
  }
}

function cacheDrop(id: string, e = cache.get(id)) {
  if (!e) return
  cache.delete(id)
  cacheBytes -= e.data.length
  if (e.url) URL.revokeObjectURL(e.url)
}

/** An attachment's bytes (base64). Throws ApiError 404 when the file is gone. */
export function loadAttachment(id: string): Promise<Entry> {
  const hit = cache.get(id)
  if (hit) {
    // Most recently used goes to the end.
    cache.delete(id)
    cache.set(id, hit)
    return Promise.resolve(hit)
  }
  let p = inflight.get(id)
  if (!p) {
    p = readAttachment(id)
      .then((r) => {
        cachePut(id, r.mime, r.data)
        return cache.get(id) ?? { mime: r.mime, data: r.data }
      })
      .finally(() => inflight.delete(id))
    inflight.set(id, p)
  }
  return p
}

/** A URL an <img> can show. Made once per cached entry and revoked when it leaves the cache. */
export async function attachmentUrl(id: string) {
  const e = await loadAttachment(id)
  if (!e.url) e.url = URL.createObjectURL(new Blob([fromBase64(e.data) as BlobPart], { type: e.mime }))
  return e.url
}

export type UrlState = { url?: string; missing?: boolean }

/** Loads an image attachment for display. `missing`: the file is gone (or can't be read). */
export function useAttachmentUrl(id: string | undefined): UrlState {
  const [state, setState] = useState<UrlState>({})
  useEffect(() => {
    if (!id) return
    let live = true
    setState({})
    attachmentUrl(id).then(
      (url) => live && setState({ url }),
      () => live && setState({ missing: true }),
    )
    return () => {
      live = false
    }
  }, [id])
  return state
}

/* ---------- building parts (contract §3) ---------- */

/** What the model gets for a file that was deleted. */
const unavailable = (name: string) => `[Attachment ${name} is no longer available]`

/**
 * A user message with attachments as parts: the typed text, one text part per text file or PDF,
 * then the images (a PDF's scanned pages among them). A file that's gone becomes a short note
 * instead. `room`: how much of a PDF this model takes.
 */
export async function buildParts(text: string, attachments: Attachment[], room: PdfRoom = pdfRoom(false)): Promise<Part[]> {
  const texts: Part[] = []
  const images: Part[] = []
  if (text.trim()) texts.push({ type: 'text', text })
  const loaded = await Promise.all(
    attachments.map((a) =>
      loadAttachment(a.id).then(
        (e) => ({ a, e }),
        (err) => {
          if (!(err instanceof ApiError && err.status === 404)) console.warn(`Couldn't read attachment ${a.name}:`, err)
          return { a, e: null }
        },
      ),
    ),
  )
  for (const { a, e } of loaded) {
    if (!e) {
      texts.push({ type: 'text', text: unavailable(a.name) })
    } else if (a.kind === 'pdf') {
      try {
        const pdf = await pdfParts(a, async () => fromBase64(e.data), room, attachments, images.length)
        texts.push(pdf.text)
        images.push(...pdf.images)
      } catch (err) {
        texts.push({ type: 'text', text: `[The PDF ${a.name} couldn't be read: ${(err as Error).message}]` })
      }
    } else if (a.kind === 'text') {
      texts.push({ type: 'text', text: textFilePart(a.name, new TextDecoder().decode(fromBase64(e.data))) })
    } else {
      const mime = (IMAGE_MIMES.includes(e.mime) ? e.mime : a.mime) as ImageMime
      const part: Part = { type: 'image', mime, data: e.data }
      noteImageSize(part, a.width, a.height)
      images.push(part)
    }
  }
  return [...texts, ...images]
}
