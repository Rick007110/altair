import { useEffect, useMemo, useRef, useState } from 'react'
import { motion, useReducedMotion } from 'motion/react'
import type { VisualProps } from './types'
import { getLook, useLook, type Look } from '../../lib/theme'
import './widget.css'

/**
 * No network at all: only inline scripts and styles, and data/blob images, fonts and media.
 * `base-uri` and `form-action` aren't covered by `default-src`, so they're closed explicitly.
 */
const CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'"

/** Browser features a widget never gets, whatever the sandbox would otherwise allow. */
const DENY =
  "camera 'none'; microphone 'none'; geolocation 'none'; display-capture 'none'; clipboard-read 'none'; clipboard-write 'none'; payment 'none'; usb 'none'; serial 'none'; hid 'none'; bluetooth 'none'"

/** Inline height bounds; the enlarged view fills the overlay instead. */
const MIN_H = 80
const MAX_H = 640

/** The app's colors, by theme. They're in a style element of their own, so a switch can swap them while the widget runs. */
const COLORS: Record<Look, string> = {
  dark: `:root{--bg:#080b15;--text:#eaf0fa;--text-2:#c0c9db;--muted:#8792a9;--border:rgba(255,255,255,.1);--surface:rgba(255,255,255,.04);
--ember:#7cdcff;--pink:#4d8dff;--violet:#7d6bff;--teal:#ffcf70;
--hover:rgba(255,255,255,.08);--edge:rgba(255,255,255,.2);--rail:rgba(255,255,255,.12);--glow:rgba(124,220,255,.45);color-scheme:dark}`,
  light: `:root{--bg:#f8fbfe;--text:#12233d;--text-2:#3b4d6a;--muted:#46566f;--border:rgba(20,54,108,.16);--surface:#fff;
--ember:#04699a;--pink:#1d57cf;--violet:#5743cf;--teal:#865800;
--hover:rgba(20,54,108,.06);--edge:rgba(20,54,108,.3);--rail:rgba(20,54,108,.16);--glow:rgba(4,116,170,.3);color-scheme:light}`,
}

/** Looks at home without trying: app colors and fonts, and calm defaults for controls. Zero specificity, so the widget's own CSS wins. */
const BASE_CSS = `
:root{--accent:var(--ember);--radius:12px;
--font-body:'Manrope Variable','Manrope','Segoe UI',system-ui,-apple-system,sans-serif;
--font-display:'Bricolage Grotesque Variable','Bricolage Grotesque','Segoe UI',system-ui,sans-serif;
--font-mono:'JetBrains Mono Variable','JetBrains Mono',ui-monospace,Consolas,monospace}
:where(*,*::before,*::after){box-sizing:border-box}
:where(html){color:var(--text);font:15px/1.55 var(--font-body);-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%}
/* On body, not html, so a widget's own body background fills the whole frame (it spreads to the canvas). */
:where(body){margin:0;padding:16px;background:var(--bg)}
:where(h1,h2,h3,h4,h5){font-family:var(--font-display);font-weight:650;line-height:1.2;margin:0 0 .5em;letter-spacing:-.01em}
:where(p){margin:0 0 .75em}
:where(a){color:var(--teal)}
:where(code,pre,kbd){font-family:var(--font-mono);font-size:.92em}
:where(button){font:inherit;font-weight:600;color:var(--text);background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:8px 14px;cursor:pointer;transition:background .15s,border-color .15s,transform .12s}
:where(button:hover){background:var(--hover);border-color:var(--edge)}
:where(button:active){transform:scale(.97)}
:where(button:disabled){opacity:.45;cursor:default;transform:none}
:where(input:not([type=range]):not([type=checkbox]):not([type=radio]):not([type=color]),select,textarea){font:inherit;color:var(--text);background:var(--surface);border:1px solid var(--border);border-radius:10px;padding:8px 10px;transition:border-color .15s,background .15s}
:where(input:focus,select:focus,textarea:focus){outline:none;border-color:rgba(125,107,255,.7);background:rgba(125,107,255,.06)}
:where(button,input,select,textarea,[tabindex]):focus-visible{outline:2px solid var(--violet);outline-offset:2px}
:where(input[type=checkbox],input[type=radio]){accent-color:var(--ember);width:16px;height:16px}
:where(input[type=range]){-webkit-appearance:none;appearance:none;width:100%;height:6px;margin:10px 0;border-radius:99px;background:var(--rail);cursor:pointer}
:where(input[type=range])::-webkit-slider-thumb{-webkit-appearance:none;width:18px;height:18px;border-radius:50%;background:var(--ember);border:3px solid var(--bg);box-shadow:0 0 0 1px var(--ember),0 4px 14px var(--glow);transition:transform .15s}
:where(input[type=range]):active::-webkit-slider-thumb{transform:scale(1.15)}
:where(input[type=range])::-moz-range-thumb{width:14px;height:14px;border-radius:50%;background:var(--ember);border:3px solid var(--bg);box-shadow:0 0 0 1px var(--ember)}
:where(table){border-collapse:collapse;width:100%}
:where(th,td){padding:6px 10px;border-bottom:1px solid var(--border);text-align:left}
:where(th){color:var(--muted);font-weight:600;font-size:.9em}
:where(hr){border:0;border-top:1px solid var(--border);margin:16px 0}
:where(svg,canvas,img){max-width:100%}
::selection{background:rgba(125,107,255,.4)}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{transition-duration:.01ms!important;animation-duration:.01ms!important}}
`

/**
 * Reports the content's height to the parent as a bare number. Measures the content, not the
 * viewport, so the frame can shrink as well as grow (a body with min-height:100vh just stays put).
 */
const HELPER = `(function(){
var last=0,queued=false,post=window.parent.postMessage.bind(window.parent);
function measure(){
var de=document.documentElement,b=document.body,h=de.getBoundingClientRect().height,sy=window.scrollY||0;
if(b){var cs=getComputedStyle(b),pad=(parseFloat(cs.paddingBottom)||0)+(parseFloat(cs.marginBottom)||0)+(parseFloat(cs.borderBottomWidth)||0);
for(var i=0;i<b.children.length;i++){var k=b.children[i],ks=getComputedStyle(k);if(ks.position==='fixed'||ks.display==='none')continue;
var r=k.getBoundingClientRect();h=Math.max(h,r.bottom+sy+(parseFloat(ks.marginBottom)||0)+pad);}}
return Math.ceil(h);}
function send(){queued=false;var h=measure();if(Math.abs(h-last)<1)return;last=h;try{post(h,'*')}catch(e){}}
function schedule(){if(!queued){queued=true;requestAnimationFrame(send)}}
function watch(){try{var ro=new ResizeObserver(schedule);ro.observe(document.documentElement);if(document.body)ro.observe(document.body);}catch(e){}
try{new MutationObserver(schedule).observe(document.documentElement,{subtree:true,childList:true,attributes:true,characterData:true});}catch(e){}
schedule();}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',watch);else watch();
window.addEventListener('load',schedule);
if(document.fonts&&document.fonts.ready)document.fonts.ready.then(schedule);
setTimeout(schedule,250);setTimeout(schedule,1000);
})();`

/** Swaps the colors when the app's theme changes. Only the app itself can ask, and only for one of its two themes. */
const THEMER = `(function(){var c=${JSON.stringify(COLORS)};
window.addEventListener('message',function(e){var k=e.source===window.parent&&e.data&&e.data.altairLook,s=document.getElementById('altair-colors');
if(s&&(k==='dark'||k==='light')&&s.textContent!==c[k])s.textContent=c[k]});
})();`

/**
 * The desktop app's webview puts Tauri's bridge (`__TAURI_INTERNALS__`, `chrome.webview`) into
 * every frame, this one too. It can't reach the app from here: wry only listens to messages from
 * the top-level page (CoreWebView2.WebMessageReceived), so a call just hangs, and the CSP blocks
 * the http://ipc.localhost route. Still, this runs before any widget code and removes what it
 * can (`chrome.webview` goes; `__TAURI_INTERNALS__` is non-configurable and stays, inert).
 * Verified in the app (2026-12-19). A nested srcdoc frame gets a fresh copy, equally inert.
 */
const STRIP = `(function(){var w=window;
['__TAURI_INTERNALS__','__TAURI__','__TAURI_IPC__','__TAURI_PATTERN__','__TAURI_EVENT_PLUGIN_INTERNALS__','__TAURI_METADATA__','ipc'].forEach(function(k){
try{delete w[k]}catch(e){}try{Object.defineProperty(w,k,{value:undefined,writable:false,configurable:false})}catch(e){}});
try{if(w.chrome){try{delete w.chrome.webview}catch(e){}try{Object.defineProperty(w.chrome,'webview',{value:undefined,writable:false,configurable:false})}catch(e){}}}catch(e){}
})();`

/**
 * The whole document the iframe gets. Our head goes first, so the CSP is in force before any of the
 * widget's markup is parsed. The widget follows as-is: a fragment lands in the body, and a full
 * document's own `<html>`, `<head>` and `<body>` tags merge into ours (the HTML parser does that).
 */
function buildDoc(source: string, look: Look) {
  return (
    '<!DOCTYPE html><html><head>' +
    `<meta http-equiv="Content-Security-Policy" content="${CSP}">` +
    '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<script>${STRIP}</script><style id="altair-colors">${COLORS[look]}</style><style>${BASE_CSS}</style><script>${HELPER}${THEMER}</script>` +
    source.replace(/^\s*<!doctype[^>]*>/i, '')
  )
}

/**
 * The sandbox can't stop a frame from navigating itself, and a navigation carries its URL out (a
 * prompt-injected widget could put the chat in a query string). A `frame-src` policy on the app's
 * page blocks such navigations before any request is made. A CSP meta added at runtime is
 * enforced, so it's added once, when the first widget mounts. It only allows frames from the app's
 * own origin; `srcdoc` frames aren't affected.
 */
const GUARD_ID = 'widget-frame-guard'
function guardFrames() {
  if (document.getElementById(GUARD_ID)) return
  const meta = document.createElement('meta')
  meta.id = GUARD_ID
  meta.httpEquiv = 'Content-Security-Policy'
  meta.content = "frame-src 'self' blob: data:"
  document.head.appendChild(meta)
}

/** A widget that keeps trying to leave its frame gets shown as source instead. */
const MAX_RESETS = 3

/** A small, self-contained page in a locked-down iframe that sizes itself to its content. */
export default function Widget({ source, animate, expanded, onError, setDownload }: VisualProps) {
  const frame = useRef<HTMLIFrameElement>(null)
  const wrap = useRef<HTMLDivElement>(null)
  // Built once in the look of that moment: a new document would restart the widget. Later switches are sent in.
  const doc = useMemo(() => buildDoc(source, getLook()), [source])
  const look = useLook()
  const [height, setHeight] = useState<number | null>(null)
  const [ready, setReady] = useState(false)
  const reduce = useReducedMotion()
  // Background effects off: no entrance, like the rest of the app.
  const [calm, setCalm] = useState(false)
  // Saved chats snap to their first height; later changes (a quiz moving on) glide.
  const sized = useRef(false)
  // Each blocked navigation brings the widget back as it was (a remount with the same document).
  const [generation, setGeneration] = useState(0)
  const loads = useRef(0)

  // Before the frame exists, so its very first navigation is already covered.
  if (typeof document !== 'undefined') guardFrames()

  const dress = () => frame.current?.contentWindow?.postMessage({ altairLook: getLook() }, '*')
  useEffect(() => void dress(), [look])

  const onLoad = () => {
    dress()
    loads.current += 1
    // The first load is our document; any later one means the frame went somewhere else.
    if (loads.current === 1) return
    loads.current = 0
    if (generation + 1 >= MAX_RESETS) onError('it kept trying to open another page, which widgets are not allowed to do.')
    else setGeneration((g) => g + 1)
  }

  useEffect(() => setCalm(Boolean(wrap.current?.closest('.no-fx'))), [])

  useEffect(() => {
    setDownload({ filename: 'widget.html', data: new Blob([source], { type: 'text/html;charset=utf-8' }) })
  }, [source, setDownload])

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      // Only our own frame, and only a number; anything else is ignored.
      const win = frame.current?.contentWindow
      if (!win || e.source !== win) return
      if (typeof e.data !== 'number' || !Number.isFinite(e.data)) return
      setHeight(Math.round(Math.min(MAX_H, Math.max(MIN_H, e.data))))
      setReady(true)
    }
    window.addEventListener('message', onMessage)
    const fallback = window.setTimeout(() => setReady(true), 1500)
    return () => {
      window.removeEventListener('message', onMessage)
      window.clearTimeout(fallback)
    }
  }, [])

  const entrance = animate && !reduce && !calm
  const first = !sized.current && height !== null
  if (height !== null) sized.current = true
  const heightTransition =
    reduce || (first && !animate) ? { duration: 0 } : ({ type: 'spring', stiffness: 260, damping: 30 } as const)

  return (
    <motion.div
      ref={wrap}
      className={`widget ${expanded ? 'widget--big' : ''}`}
      initial={false}
      animate={expanded ? undefined : { height: height ?? MIN_H }}
      transition={heightTransition}
    >
      {!ready && <div className="widget__wait" aria-hidden="true" />}
      <motion.iframe
        key={generation}
        ref={frame}
        onLoad={onLoad}
        className="widget__frame"
        title="Interactive widget"
        // Scripts only: no same-origin, top navigation, popups, forms or modals. Never widen this.
        sandbox="allow-scripts"
        // Chromium (and WebView2) also enforce this on anything the frame navigates to.
        {...{ csp: CSP }}
        allow={DENY}
        referrerPolicy="no-referrer"
        srcDoc={doc}
        initial={false}
        animate={ready ? { opacity: 1, filter: 'blur(0px)', scale: 1 } : { opacity: 0, filter: entrance ? 'blur(6px)' : 'blur(0px)', scale: entrance ? 0.985 : 1 }}
        transition={entrance ? { duration: 0.35, ease: [0.16, 1, 0.3, 1] } : { duration: 0 }}
      />
    </motion.div>
  )
}
