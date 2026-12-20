import { useCallback, useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { ChevronDown, ClipboardCheck, Gauge, LocateFixed, RotateCw, X } from 'lucide-react'
import { auditMobile, formatBytes, formatMs, previewAudit, previewHighlight, type AuditGroup, type AuditIssue, type AuditPerf, type AuditReport } from '../../lib/previewChecks'
import './checks.css'

/*
 * The preview's "Check" results (docs/CONTRACT-canvas.md §6): a pane under the page (never
 * over it: the page is a native webview above all HTML) with the measurements and the
 * problems grouped by check, each with "Show" to outline its element in the page.
 */

const snappy = { type: 'spring', stiffness: 520, damping: 36 } as const

interface Props {
  /** The preview shows a page (a check can run). */
  live: boolean
  onClose: () => void
}

type Grade = 'good' | 'ok' | 'poor' | 'none'

const grade = (v: number | null | undefined, good: number, poor: number): Grade => (v == null ? 'none' : v <= good ? 'good' : v <= poor ? 'ok' : 'poor')

function Metrics({ perf }: { perf: AuditPerf }) {
  const lt = perf.longTasks
  const items: { k: string; v: string; g: Grade; title: string }[] = [
    { k: 'Load', v: formatMs(perf.loadMs), g: 'none', title: 'Until the load event' },
    { k: 'FCP', v: formatMs(perf.fcpMs), g: grade(perf.fcpMs, 1800, 3000), title: 'First contentful paint' },
    { k: 'LCP', v: formatMs(perf.lcpMs), g: grade(perf.lcpMs, 2500, 4000), title: `Largest contentful paint${perf.lcpName ? `: ${perf.lcpName}` : ''}` },
    { k: 'CLS', v: perf.cls == null ? '–' : perf.cls.toFixed(3), g: grade(perf.cls, 0.1, 0.25), title: 'Cumulative layout shift' },
    { k: 'Long tasks', v: lt ? String(lt.count) : '–', g: lt ? grade(Math.max(0, lt.totalMs - 50 * lt.count), 200, 600) : 'none', title: lt ? `${formatMs(lt.totalMs)} in all, the longest ${formatMs(lt.longestMs)}` : 'Not measured' },
    { k: 'Transfer', v: formatBytes(perf.transferBytes), g: grade(perf.transferBytes, 2 * 1048576, 5 * 1048576), title: `${perf.requests} requests${perf.largest.length ? `. Largest: ${perf.largest.map((r) => `${r.name} ${formatBytes(r.bytes)}`).join(', ')}` : ''}` },
  ]
  return (
    <div className="pv-audit__metrics">
      {items.map((m) => (
        <span key={m.k} className={`pv-audit__metric pv-audit__metric--${m.g}`} title={m.title}>
          <small>{m.k}</small>
          <b>{m.v}</b>
        </span>
      ))}
    </div>
  )
}

function Issue({ issue, live }: { issue: AuditIssue; live: boolean }) {
  const [problem, setProblem] = useState('')
  const show = () => {
    setProblem('')
    previewHighlight(issue.selector).catch((e) => setProblem((e as Error).message))
  }
  return (
    <li className={`pv-audit__issue pv-audit__issue--${issue.severity}`}>
      <i className="pv-audit__dot" aria-label={issue.severity === 'error' ? 'Error' : issue.severity === 'warn' ? 'Warning' : 'Note'} />
      <div className="pv-audit__body">
        {issue.selector && (
          <code className="pv-audit__sel" title={issue.selector}>
            {issue.name || issue.selector}
          </code>
        )}
        <span className="pv-audit__msg">{issue.message}</span>
        {problem && <span className="pv-audit__problem">{problem}</span>}
      </div>
      {issue.selector && (
        <button type="button" className="pv-btn pv-audit__show" onClick={show} disabled={!live} title={`Outline ${issue.selector} in the page`}>
          <LocateFixed size={12} /> Show
        </button>
      )}
    </li>
  )
}

function Group({ group, live, open, onToggle }: { group: AuditGroup; live: boolean; open: boolean; onToggle: () => void }) {
  const worst = group.issues.some((i) => i.severity === 'error') ? 'error' : group.issues.some((i) => i.severity === 'warn') ? 'warn' : 'info'
  return (
    <section className="pv-audit__group">
      <button type="button" className="pv-audit__ghead" onClick={onToggle} aria-expanded={open}>
        <i className={`pv-audit__dot pv-audit__dot--${worst}`} aria-hidden />
        <span>{group.title}</span>
        <em>{group.issues.length}</em>
        <ChevronDown size={13} className={`pv-audit__chev ${open ? 'pv-audit__chev--open' : ''}`} aria-hidden />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.ul key="list" className="pv-audit__list" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={snappy}>
            {group.issues.map((issue, n) => (
              <Issue key={`${issue.selector}|${issue.message}|${n}`} issue={issue} live={live} />
            ))}
          </motion.ul>
        )}
      </AnimatePresence>
    </section>
  )
}

export function AuditPanel({ live, onClose }: Props) {
  const reduce = useReducedMotion()
  const [report, setReport] = useState<AuditReport | null>(null)
  const [running, setRunning] = useState<'' | 'check' | 'reload'>('')
  const [error, setError] = useState('')
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const ticket = useRef(0)
  /** Mounted (results that arrive after the pane closed are dropped). */
  const mounted = useRef(true)

  const run = useCallback(async (reload: boolean) => {
    const t = ++ticket.current
    setRunning(reload ? 'reload' : 'check')
    setError('')
    try {
      const r = await previewAudit({ kind: 'all', reload, mobile: auditMobile() })
      if (t !== ticket.current || !mounted.current) return
      setReport(r)
      // The first three groups start open.
      setOpen(Object.fromEntries(r.groups.map((g, i) => [g.check, i < 3])))
    } catch (e) {
      if (t === ticket.current && mounted.current) setError((e as Error).message)
    } finally {
      if (t === ticket.current && mounted.current) setRunning('')
    }
  }, [])

  // A check runs as the pane opens (and once the page is there).
  const ran = useRef(false)
  useEffect(() => {
    if (!live || ran.current) return
    ran.current = true
    void run(false)
  }, [live, run])
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const busy = running !== ''
  const total = report ? report.groups.reduce((n, g) => n + g.issues.length, 0) : 0

  return (
    <motion.div
      className="pv-audit"
      role="region"
      aria-label="Check results"
      initial={reduce ? false : { height: 0, opacity: 0 }}
      animate={{ height: 'auto', opacity: 1 }}
      exit={{ height: 0, opacity: 0 }}
      transition={snappy}
    >
      <div className="pv-audit__inner">
        <header className="pv-audit__head">
          <ClipboardCheck size={14} className="pv-audit__icon" aria-hidden />
          <b>Check</b>
          {report && !busy && (
            <span className="pv-audit__counts">
              {report.errors > 0 && <span className="pv-audit__count pv-audit__count--error">{report.errors} error{report.errors === 1 ? '' : 's'}</span>}
              {report.warnings > 0 && <span className="pv-audit__count pv-audit__count--warn">{report.warnings} warning{report.warnings === 1 ? '' : 's'}</span>}
              {report.errors + report.warnings === 0 && <span className="pv-audit__count pv-audit__count--good">No problems</span>}
            </span>
          )}
          {busy && (
            <span className="pv-audit__running">
              <span className="att-spinner" aria-hidden /> {running === 'reload' ? 'Reloading and measuring…' : 'Checking…'}
            </span>
          )}
          <span className="pv-audit__spacer" />
          <button type="button" className="icon-btn icon-btn--sm" onClick={() => void run(false)} disabled={!live || busy} aria-label="Check again" title="Check again">
            <RotateCw size={13} />
          </button>
          <button type="button" className="icon-btn icon-btn--sm" onClick={() => void run(true)} disabled={!live || busy} aria-label="Reload and measure" title="Reload the page (without its cache) for a clean measurement">
            <Gauge size={14} />
          </button>
          <button type="button" className="icon-btn icon-btn--sm" onClick={onClose} aria-label="Close the check" title="Close">
            <X size={14} />
          </button>
        </header>

        <div className="pv-audit__scroll">
          {error && <p className="pv-audit__error">{error}</p>}
          {!report && !error && !busy && <p className="pv-audit__empty">{live ? 'Run a check of the page.' : 'Open a page to check it.'}</p>}
          {report?.perf && <Metrics perf={report.perf} />}
          {report && total === 0 && <p className="pv-audit__empty">Nothing to fix: contrast, names, labels, headings and the page's speed all look fine.</p>}
          {report?.groups.map((g) => (
            <Group key={g.check} group={g} live={live} open={!!open[g.check]} onToggle={() => setOpen((o) => ({ ...o, [g.check]: !o[g.check] }))} />
          ))}
          {report && report.notes.length > 0 && (
            <ul className="pv-audit__notes">
              {report.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </motion.div>
  )
}
