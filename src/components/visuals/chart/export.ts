import { BG, FONT_BODY, FONT_DISPLAY, INK, measure } from './common'

const NS = 'http://www.w3.org/2000/svg'

export interface ExportInfo {
  title?: string
  legend: { name: string; color: string; hidden: boolean }[]
}

const el = (name: string, attrs: Record<string, string | number>) => {
  const e = document.createElementNS(NS, name)
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v))
  return e
}

/**
 * The chart as a standalone SVG file: the live drawing (everything is in presentation attributes,
 * so no styles to chase), minus pointer-only bits, with a background, the title and the legend.
 */
export function exportSvg(svg: SVGSVGElement, info: ExportInfo): Blob {
  const w = Number(svg.getAttribute('width')) || svg.clientWidth
  const h = Number(svg.getAttribute('height')) || svg.clientHeight
  const pad = 16
  const clone = svg.cloneNode(true) as SVGSVGElement
  clone.querySelectorAll('[data-export="skip"]').forEach((n) => n.remove())
  // Drawn-on lines leave dash settings behind; strip them so every viewer shows solid lines.
  clone.querySelectorAll('[pathLength]').forEach((n) => {
    n.removeAttribute('pathLength')
    n.removeAttribute('stroke-dasharray')
    n.removeAttribute('stroke-dashoffset')
    const s = (n as SVGElement).style
    s.removeProperty('stroke-dasharray')
    s.removeProperty('stroke-dashoffset')
  })

  // Header: title, then legend chips that wrap.
  let y = pad
  const head: Element[] = []
  if (info.title) {
    head.push(el('text', { x: pad, y: y + 15, fill: INK.text, 'font-family': FONT_DISPLAY, 'font-size': 16, 'font-weight': 600 }))
    head[head.length - 1].textContent = info.title
    y += 28
  }
  const items = info.legend.filter((l) => !l.hidden)
  if (items.length > 1) {
    let x = pad
    for (const it of items) {
      const tw = measure(it.name, 12)
      if (x + tw + 22 > w - pad && x > pad) {
        x = pad
        y += 20
      }
      head.push(el('circle', { cx: x + 4, cy: y + 7, r: 4, fill: it.color }))
      const t = el('text', { x: x + 13, y: y + 11, fill: INK.label, 'font-family': FONT_BODY, 'font-size': 12 })
      t.textContent = it.name
      head.push(t)
      x += tw + 30
    }
    y += 24
  }
  const top = y + (head.length ? 4 : 0)

  const out = el('svg', { xmlns: NS, width: w + pad * 2, height: h + top + pad, viewBox: `0 0 ${w + pad * 2} ${h + top + pad}` })
  out.appendChild(el('rect', { width: '100%', height: '100%', fill: BG, rx: 12 }))
  head.forEach((n) => out.appendChild(n))
  const g = el('g', { transform: `translate(${pad},${top})` })
  while (clone.firstChild) g.appendChild(clone.firstChild)
  out.appendChild(g)
  const text = '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(out)
  return new Blob([text], { type: 'image/svg+xml' })
}
