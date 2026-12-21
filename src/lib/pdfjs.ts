import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

/*
 * pdf.js, set up for Altair. Only `pdf.ts` imports this, and only when a PDF is used, so the app
 * starts without it. Its data files (character maps for Asian fonts, stand-ins for fonts a PDF
 * doesn't carry, decoders for scanned images) come with the app: nothing is fetched from the web.
 */

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

const urls = {
  ...import.meta.glob<string>('/node_modules/pdfjs-dist/cmaps/*.bcmap', { query: '?url&no-inline', import: 'default', eager: true }),
  ...import.meta.glob<string>('/node_modules/pdfjs-dist/standard_fonts/*.{pfb,ttf}', { query: '?url&no-inline', import: 'default', eager: true }),
  ...import.meta.glob<string>('/node_modules/pdfjs-dist/wasm/{jbig2,openjpeg}.wasm', { query: '?url&no-inline', import: 'default', eager: true }),
}
const byName = new Map(Object.entries(urls).map(([path, url]) => [path.slice(path.lastIndexOf('/') + 1), url]))

/** Hands pdf.js its data files by name. */
class BundledFiles {
  async fetch({ filename }: { kind: string; filename: string }) {
    const url = byName.get(filename)
    if (!url) throw new Error(`pdf.js asked for ${filename}, which isn't bundled`)
    const r = await fetch(url)
    if (!r.ok) throw new Error(`Couldn't load ${filename}`)
    return new Uint8Array(await r.arrayBuffer())
  }
}

/** Opens a PDF. pdf.js takes over `data`, so give it a copy. */
export const openPdf = (data: Uint8Array) =>
  pdfjs.getDocument({
    data,
    BinaryDataFactory: BundledFiles,
    useWorkerFetch: false,
    // Only the file names matter to BundledFiles, but pdf.js wants all three set.
    cMapUrl: 'cmaps/',
    standardFontDataUrl: 'fonts/',
    wasmUrl: 'wasm/',
    // A page can claim a picture of any size; a 600 dpi A3 page is about 70 million pixels.
    maxImageSize: 120_000_000,
    verbosity: 0,
  })

export const { OPS } = pdfjs
