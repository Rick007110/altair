import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion, useAnimate, useReducedMotion } from 'motion/react'
import { Ban, Blocks, Check, ChevronDown, FileDiff, FilePlus2, Hand, ShieldQuestion, Wrench, X } from 'lucide-react'
import type { Attachment, ToolRun } from '../lib/types'
import { useAttachmentUrl } from '../lib/attachments'
import { plain, toolByName } from '../lib/tools'
import { decide, useApproval, type Approval } from '../lib/approvals'
import { mcpCardFallback, setMcpAlways } from '../lib/mcp'
import type { FilePreview } from '../lib/api'
import { lineDiff } from '../lib/diff'
import './workspace.css'
import './mcp.css'

const spring = { type: 'spring', stiffness: 420, damping: 30 } as const
const pop = { type: 'spring', stiffness: 600, damping: 16 } as const

const duration = (ms: number) => (ms < 1000 ? `${Math.max(1, Math.round(ms))} ms` : `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`)

/** Pretty-prints the arguments when they're complete JSON; raw text otherwise. */
function prettyArgs(args: string) {
  try {
    return JSON.stringify(JSON.parse(args), null, 2)
  } catch {
    return args
  }
}

interface Props {
  run: ToolRun
  /** Fly in (a card born during this reply) or just be there (a saved message). */
  animateIn: boolean
  /** Place within its round, for a small stagger. */
  index: number
}

/** One tool call: what was asked, whether it worked, and (on click) what came back. */
export const ToolCard = memo(function ToolCard({ run, animateIn, index }: Props) {
  const tool = toolByName(run.name)
  // An MCP tool whose server is gone (a saved chat): its name still says what and where.
  const mcp = tool ? null : mcpCardFallback(run.name)
  const Icon = tool?.icon ?? (mcp ? Blocks : Wrench)
  const label = tool?.label ?? mcp?.label ?? run.name
  const badge = tool?.badge ?? mcp?.badge
  const summary = tool ? tool.summary(run.args) : run.args.slice(0, 80)
  const [open, setOpen] = useState(false)
  const reduce = useReducedMotion()

  // Celebrate (✓ burst) or shake (✕) only when the status changes before our eyes.
  const seen = useRef(run.status)
  const [moment, setMoment] = useState<{ kind: 'done' | 'error'; n: number } | null>(null)
  const [head, animateHead] = useAnimate<HTMLButtonElement>()
  useEffect(() => {
    if (seen.current === 'running' && (run.status === 'done' || run.status === 'error')) {
      setMoment((m) => ({ kind: run.status as 'done' | 'error', n: (m?.n ?? 0) + 1 }))
      if (run.status === 'error' && !reduce && head.current) animateHead(head.current, { x: [0, -7, 6, -4, 3, -1, 0] }, { duration: 0.45, ease: 'easeOut' })
    }
    seen.current = run.status
  }, [run.status, reduce, head, animateHead])

  const ask = useApproval(run.id)
  const running = run.status === 'running'
  const writing = running && run.streaming
  const canOpen = !running && !ask && Boolean(run.result)
  // A command's output while it runs. The finished result holds the full output.
  const live = running && !ask && (run.output !== undefined || run.name === 'run_command') && !run.streaming

  // A command that showed live output opens on its result, so the output doesn't just vanish.
  const hadLive = useRef(false)
  useEffect(() => {
    if (live) hadLive.current = true
    else if (hadLive.current && run.result && run.status !== 'running' && run.status !== 'waiting') {
      hadLive.current = false
      setOpen(true)
    }
  }, [live, run.result, run.status])

  return (
    <motion.div
      className={`tool-card tool-card--${run.status} ${ask ? 'tool-card--asking' : ''} ${writing ? 'tool-card--writing' : ''} ${open ? 'tool-card--open' : ''}`}
      style={{ '--tone': run.status === 'error' ? '255, 84, 112' : (tool?.tone ?? '196, 193, 212') } as React.CSSProperties}
      initial={animateIn ? { opacity: 0, y: 10, scale: 0.95, filter: 'blur(8px)' } : false}
      animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
      exit={{ opacity: 0, scale: 0.96, filter: 'blur(6px)', transition: { duration: 0.15 } }}
      transition={{ ...spring, delay: animateIn ? index * 0.06 : 0 }}
    >
      <button
        ref={head}
        type="button"
        className="tool-card__head"
        onClick={() => canOpen && setOpen((o) => !o)}
        aria-expanded={canOpen ? open : undefined}
        aria-disabled={!canOpen}
        title={canOpen ? (open ? 'Hide the result' : 'Show the result') : undefined}
      >
        <span className="tool-card__icon" aria-hidden>
          <Icon size={14} strokeWidth={2.2} />
        </span>
        <span className={`tool-card__label ${running ? 'shimmer-text' : ''}`}>{label}</span>
        {badge && (
          <span className="tool-card__badge" title={`From the MCP server ${badge}`}>
            {badge}
          </span>
        )}
        <span className="tool-card__args" title={summary}>
          {summary}
          {writing && <i className="tool-card__caret" aria-hidden />}
        </span>
        <span className="tool-card__end">
          <AnimatePresence initial={false}>
            {run.ms !== undefined && !running && (
              <motion.span
                key="ms"
                className="tool-card__ms"
                initial={{ opacity: 0, x: 6 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ ...spring, delay: 0.05 }}
              >
                {duration(run.ms)}
              </motion.span>
            )}
          </AnimatePresence>
          <span className="tool-card__status" aria-label={statusText(run.status)} title={statusText(run.status)}>
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={run.status}
                className={`tool-badge tool-badge--${run.status}`}
                initial={{ scale: 0.2, opacity: 0, rotate: -60 }}
                animate={{ scale: 1, opacity: 1, rotate: 0 }}
                exit={{ scale: 0.2, opacity: 0, transition: { duration: 0.12 } }}
                transition={pop}
              >
                {run.status === 'running' && <span className="tool-spinner" />}
                {run.status === 'waiting' && <Hand size={11} strokeWidth={2.6} />}
                {run.status === 'done' && <Check size={12} strokeWidth={3.2} />}
                {run.status === 'error' && <X size={12} strokeWidth={3.2} />}
                {run.status === 'cancelled' && <Ban size={11} strokeWidth={2.6} />}
              </motion.span>
            </AnimatePresence>
            <AnimatePresence>
              {moment?.kind === 'done' && !reduce && <Burst key={moment.n} />}
            </AnimatePresence>
          </span>
          {canOpen && (
            <motion.span className="tool-card__chev" initial={false} animate={{ rotate: open ? 180 : 0 }} transition={spring}>
              <ChevronDown size={14} />
            </motion.span>
          )}
        </span>
      </button>

      <AnimatePresence initial={false}>
        {ask && <ApprovalPanel key="ask" runId={run.id} info={ask} />}
      </AnimatePresence>

      <AnimatePresence initial={false}>
        {live && <LiveOutput key="live" text={plain(run.output ?? '')} />}
      </AnimatePresence>

      <AnimatePresence initial={false}>
        {open && canOpen && (
          <motion.div
            className="tool-card__body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.3, ease: [0.2, 0.8, 0.2, 1] }}
          >
            <div className="tool-card__io">
              <div className="tool-card__section">
                <span className="tool-card__kicker">Input</span>
                <pre className="tool-card__pre tool-card__pre--args">{prettyArgs(run.args) || '{}'}</pre>
              </div>
              <div className="tool-card__section">
                <span className="tool-card__kicker">{run.status === 'error' ? 'Error' : run.status === 'cancelled' ? 'Not run' : 'Result'}</span>
                <pre className="tool-card__pre">{run.result}</pre>
              </div>
              {run.images?.map((img) => <ToolImage key={img.id} image={img} />)}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
})

/** A picture a tool returned (a preview screenshot). */
function ToolImage({ image }: { image: Attachment }) {
  const { url, missing } = useAttachmentUrl(image.id)
  if (missing) return null
  return (
    <div className="tool-card__section">
      <span className="tool-card__kicker">{image.name}</span>
      <div className="tool-card__shot" style={image.width && image.height ? { aspectRatio: `${image.width} / ${image.height}` } : undefined}>
        {url && <motion.img src={url} alt={image.name} draggable={false} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.25 }} />}
      </div>
    </div>
  )
}

function statusText(s: ToolRun['status']) {
  return s === 'waiting' ? 'Waiting for your OK' : s === 'running' ? 'Running' : s === 'done' ? 'Done' : s === 'error' ? 'Failed' : 'Not run'
}

const fold = {
  initial: { height: 0, opacity: 0 },
  animate: { height: 'auto', opacity: 1 },
  exit: { height: 0, opacity: 0, transition: { duration: 0.2, ease: [0.4, 0, 1, 1] } },
  transition: { type: 'spring', stiffness: 320, damping: 34 },
} as const

/** The question on a card that waits: what would change, and Allow once / for this chat / Deny. */
function ApprovalPanel({ runId, info }: { runId: string; info: Approval }) {
  const primary = useRef<HTMLButtonElement>(null)
  const isFile = info.kind === 'file'

  // The card asks for attention: the primary answer gets focus, so Enter allows and Esc denies.
  // Never from a text field, not even an empty one: the user may be about to type a message for
  // the queue, and a space or Enter would allow this instead.
  useEffect(() => {
    const t = window.setTimeout(() => {
      const at = document.activeElement
      if (at instanceof HTMLTextAreaElement || at instanceof HTMLInputElement) return
      primary.current?.focus({ preventScroll: false })
    }, 120)
    return () => window.clearTimeout(t)
  }, [])

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      // Only this card: the app's Esc would stop the whole reply.
      e.preventDefault()
      e.stopPropagation()
      decide(runId, 'deny')
    } else if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      // A focused button answers for itself (Enter on Deny denies); anywhere else, Enter allows once.
      if (e.target instanceof HTMLButtonElement && e.target !== primary.current) return
      e.preventDefault()
      e.stopPropagation()
      decide(runId, 'once')
    }
  }

  const question = isFile
    ? info.preview.exists
      ? `Change ${info.preview.path}?`
      : `Create ${info.preview.path}?`
    : info.kind === 'mcp'
      ? `Let ${info.server} run ${info.toolTitle}?`
      : info.background
        ? 'Run this command and keep it running?'
        : 'Run this command?'

  return (
    <motion.div className="tool-card__body approval" {...fold} onKeyDown={onKeyDown}>
      <div className="approval__inner" role="group" aria-label={question}>
        <div className="approval__q">
          <ShieldQuestion size={14} strokeWidth={2.3} aria-hidden />
          <span>{question}</span>
        </div>
        {info.kind === 'file' ? (
          <DiffView preview={info.preview} />
        ) : info.kind === 'mcp' ? (
          <div className="approval__cmd">
            <div className="approval__where">
              <span className="approval__prompt">MCP</span>
              <span className="approval__cwd" title="The server and the tool">
                {info.server} · {info.toolTitle}
              </span>
            </div>
            <pre className="approval__code">{info.args === '{}' ? '(no arguments)' : info.args}</pre>
            <p className="approval__note">An MCP server can do anything its program allows.{info.readOnly ? ' This tool says it only reads.' : ''}</p>
          </div>
        ) : (
          <div className="approval__cmd">
            <div className="approval__where">
              <span className="approval__prompt">PS</span>
              <span className="approval__cwd" title="The folder it runs in, inside the workspace">
                {info.cwd === '.' || !info.cwd ? 'workspace folder' : info.cwd}
              </span>
              <span className="approval__prompt">&gt;</span>
            </div>
            <pre className="approval__code">{info.command}</pre>
            {info.background && <p className="approval__note">Keeps running in the background. Stop it any time from Processes in the top bar.</p>}
          </div>
        )}
        <div className="approval__actions">
          <motion.button
            ref={primary}
            type="button"
            className="approval__btn approval__btn--primary"
            onClick={() => decide(runId, 'once')}
            whileHover={{ y: -1 }}
            whileTap={{ scale: 0.96 }}
          >
            Allow once <kbd>Enter</kbd>
          </motion.button>
          {(isFile || info.kind === 'mcp') && (
            <motion.button
              type="button"
              className="approval__btn"
              onClick={() => decide(runId, 'chat')}
              title={isFile ? 'Writes and edits in this chat run without asking again' : 'This tool runs without asking again in this chat'}
              whileHover={{ y: -1 }}
              whileTap={{ scale: 0.96 }}
            >
              Allow for this chat
            </motion.button>
          )}
          {info.kind === 'mcp' && (
            <motion.button
              type="button"
              className="approval__btn"
              onClick={() => {
                void setMcpAlways(info.serverId, true).catch(() => {})
                decide(runId, 'once')
              }}
              title={`Every tool of ${info.server} runs without asking, in every chat. Change it in Settings → MCP servers.`}
              whileHover={{ y: -1 }}
              whileTap={{ scale: 0.96 }}
            >
              Always allow {info.server}
            </motion.button>
          )}
          <motion.button type="button" className="approval__btn approval__btn--deny" onClick={() => decide(runId, 'deny')} whileTap={{ scale: 0.96 }}>
            Deny <kbd>Esc</kbd>
          </motion.button>
        </div>
      </div>
    </motion.div>
  )
}

/** Most lines the diff draws; the rest is summed up. */
const MAX_DIFF_LINES = 600

export function DiffView({ preview }: { preview: FilePreview }) {
  const diff = useMemo(() => lineDiff(preview.old, preview.new), [preview.old, preview.new])
  const isNew = preview.old === null
  const Icon = isNew ? FilePlus2 : FileDiff
  const gutter = `${Math.max(2, String(diff.maxNo).length)}ch`
  let budget = MAX_DIFF_LINES
  let hidden = 0

  return (
    <div className="diff">
      <div className="diff__head">
        <Icon size={13} aria-hidden />
        <span className="diff__path" title={preview.path}>
          {preview.path}
        </span>
        {isNew && <span className="diff__tag">new file</span>}
        <span className="diff__stat">
          <span className="diff__plus">+{diff.added}</span>
          <span className="diff__minus">−{diff.removed}</span>
        </span>
      </div>
      <div className="diff__body" style={{ '--gutter': gutter } as React.CSSProperties}>
        {!diff.hunks.length && <div className="diff__skip">{isNew ? 'An empty file.' : 'No changes: the file stays the same.'}</div>}
        {diff.hunks.map((h, hi) => {
          if (budget <= 0) {
            hidden += h.lines.length
            return null
          }
          const shown = h.lines.slice(0, budget)
          hidden += h.lines.length - shown.length
          budget -= shown.length
          return (
            <div key={hi} className="diff__hunk">
              {h.skipped > 0 && <div className="diff__skip">⋯ {h.skipped} unchanged {h.skipped === 1 ? 'line' : 'lines'}</div>}
              {shown.map((l, li) => (
                <div key={li} className={`diff__line diff__line--${l.kind === '+' ? 'add' : l.kind === '-' ? 'del' : 'ctx'}`}>
                  <span className="diff__no">{l.a ?? ''}</span>
                  <span className="diff__no">{l.b ?? ''}</span>
                  <span className="diff__sign" aria-hidden>
                    {l.kind === ' ' ? '' : l.kind === '-' ? '−' : '+'}
                  </span>
                  <span className="diff__text">{l.text || ' '}</span>
                </div>
              ))}
            </div>
          )
        })}
        {hidden > 0 && <div className="diff__skip">… and {hidden} more changed or nearby lines</div>}
        {diff.skippedAfter > 0 && hidden === 0 && <div className="diff__skip">⋯ {diff.skippedAfter} unchanged {diff.skippedAfter === 1 ? 'line' : 'lines'}</div>}
      </div>
    </div>
  )
}

/** A running command's output, terminal style; follows the end unless you scroll up. */
function LiveOutput({ text }: { text: string }) {
  const box = useRef<HTMLPreElement>(null)
  const stick = useRef(true)
  useLayoutEffect(() => {
    const el = box.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [text])
  return (
    <motion.div className="tool-card__body" {...fold}>
      <div className="term">
        <div className="term__bar" aria-hidden>
          <i />
          <i />
          <i />
          <span>PowerShell</span>
          <span className="term__live">live</span>
        </div>
        <pre
          ref={box}
          className="term__out"
          aria-live="off"
          onScroll={(e) => {
            const el = e.currentTarget
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
          }}
        >
          {text || <span className="term__wait">Waiting for output…</span>}
          <span className="term__cursor" aria-hidden />
        </pre>
      </div>
    </motion.div>
  )
}

/** A ring of sparks flying out of the check mark. */
function Burst() {
  const n = 10
  return (
    <motion.span className="tool-burst" aria-hidden initial={{ opacity: 1 }} animate={{ opacity: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.7, delay: 0.1 }}>
      {Array.from({ length: n }).map((_, i) => {
        const a = (i / n) * Math.PI * 2 + 0.3
        const r = i % 2 ? 15 : 21
        return (
          <motion.i
            key={i}
            initial={{ x: 0, y: 0, scale: 1.1 }}
            animate={{ x: Math.cos(a) * r, y: Math.sin(a) * r, scale: 0 }}
            transition={{ duration: 0.55, ease: [0.2, 0.8, 0.2, 1] }}
          />
        )
      })}
    </motion.span>
  )
}
