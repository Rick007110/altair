/** The fenced-code languages that draw something instead of showing code. */
export type VisualKind = 'diagram' | 'chart' | 'widget'

export const VISUAL_LANGS: Record<string, VisualKind> = {
  mermaid: 'diagram',
  chart: 'chart',
  html: 'widget',
  widget: 'widget',
}

/** A file the frame's download button saves. */
export interface VisualDownload {
  filename: string
  /** Either ready data, or made on click (e.g. rendering a PNG). */
  data: Blob | (() => Promise<Blob>)
}

/** What every renderer (`Diagram`, `Chart`, `Widget`) receives. */
export interface VisualProps {
  /** The block's source, complete (the frame never mounts a renderer on a half-written block). */
  source: string
  /** True when the block just arrived in a live reply: play the entrance. False for saved chats. */
  animate: boolean
  /** True when the frame is enlarged in its overlay: use the room. */
  expanded: boolean
  /** Report that the source can't be drawn; the frame then shows the source with a note. */
  onError: (message: string) => void
  /** Offer a download (call again to replace it, or with null to remove it). */
  setDownload: (d: VisualDownload | null) => void
}
