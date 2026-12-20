import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { CircleStop, SquareTerminal, Trash2, X } from 'lucide-react'
import { cancelCommand, listProcesses, processLog, removeProcess, type ProcessInfo } from '../lib/api'
import { plain } from '../lib/tools'
import './workspace.css'

/* Background commands (run_command with background: true) and their logs, from the top bar. */

const refreshers = new Set<() => void>()
/** Ask the Processes button to look again now (after a command ran or stopped). */
export const refreshProcesses = () => refreshers.forEach((r) => r())

const spring = { type: 'spring', stiffness: 460, damping: 32 } as const

const exitText = (p: { running: boolean; code: number | null }) => (p.running ? 'Running' : p.code === null ? 'Stopped' : `Exit ${p.code}`)

export function ProcessesButton() {
  const [list, setList] = useState<ProcessInfo[]>([])
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)

  const load = useCallback(async () => {
    try {
      setList(await listProcesses())
    } catch {
      setList([])
    }
  }, [])

  // Every 2 s while the window is visible, and right away when something changed.
  useEffect(() => {
    let timer = 0
    const tick = () => {
      if (document.visibilityState === 'visible') void load()
    }
    load()
    timer = window.setInterval(tick, 2000)
    const onVisible = () => document.visibilityState === 'visible' && void load()
    document.addEventListener('visibilitychange', onVisible)
    const now = () => {
      void load()
      // A background command registers a moment after it starts; look once more.
      window.setTimeout(() => void load(), 400)
    }
    refreshers.add(now)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
      refreshers.delete(now)
    }
  }, [load])

  // Nothing left to show: the drawer closes with the button.
  useEffect(() => {
    if (!list.length) setOpen(false)
  }, [list.length])

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [open])

  const running = list.filter((p) => p.running).length

  return (
    <div className="procs" ref={wrap}>
      <AnimatePresence initial={false}>
        {list.length > 0 && (
          <motion.button
            key="btn"
            ref={button}
            type="button"
            className={`procs__btn ${running ? 'procs__btn--live' : ''} ${open ? 'procs__btn--open' : ''}`}
            onClick={() => setOpen((o) => !o)}
            aria-haspopup="dialog"
            aria-expanded={open}
            title={running ? `${running} background ${running === 1 ? 'command' : 'commands'} running` : 'Background commands'}
            initial={{ opacity: 0, scale: 0.6, filter: 'blur(6px)' }}
            animate={{ opacity: 1, scale: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0, scale: 0.6, filter: 'blur(6px)' }}
            whileTap={{ scale: 0.92 }}
            transition={{ type: 'spring', stiffness: 520, damping: 24 }}
          >
            <SquareTerminal size={15} strokeWidth={2.2} aria-hidden />
            <span className="procs__label">Processes</span>
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span
                key={running}
                className="procs__count"
                initial={{ y: 8, opacity: 0 }}
                animate={{ y: 0, opacity: 1 }}
                exit={{ y: -8, opacity: 0 }}
                transition={spring}
              >
                {running || list.length}
              </motion.span>
            </AnimatePresence>
            {running > 0 && <span className="procs__dot" aria-hidden />}
          </motion.button>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {open && (
          <ProcessDrawer
            list={list}
            onChanged={load}
            onClose={() => {
              setOpen(false)
              button.current?.focus()
            }}
          />
        )}
      </AnimatePresence>
    </div>
  )
}

function ProcessDrawer({ list, onChanged, onClose }: { list: ProcessInfo[]; onChanged: () => void; onClose: () => void }) {
  const [picked, setPicked] = useState<string | null>(null)
  const selected = list.find((p) => p.id === picked) ?? list.find((p) => p.running) ?? list[0]

  const act = async (fn: () => Promise<unknown>) => {
    await fn().catch(() => {})
    onChanged()
  }

  return (
    <motion.div
      className="procs__drawer"
      role="dialog"
      aria-label="Background commands"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }
      }}
      initial={{ opacity: 0, y: -10, scale: 0.96, filter: 'blur(8px)' }}
      animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
      exit={{ opacity: 0, y: -8, scale: 0.97, filter: 'blur(6px)', transition: { duration: 0.15 } }}
      transition={spring}
    >
      <div className="procs__head">
        <span className="procs__title">Background commands</span>
        <button type="button" className="icon-btn icon-btn--sm" onClick={onClose} aria-label="Close">
          <X size={14} />
        </button>
      </div>

      <ul className="procs__list">
        <AnimatePresence initial={false}>
          {list.map((p, i) => {
            const on = p.id === selected?.id
            return (
              <motion.li
                key={p.id}
                layout
                className={`proc ${on ? 'proc--on' : ''} ${p.running ? 'proc--running' : p.code ? 'proc--failed' : ''}`}
                initial={{ opacity: 0, x: 14 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -14, height: 0, transition: { duration: 0.18 } }}
                transition={{ ...spring, delay: i * 0.03 }}
              >
                <button type="button" className="proc__main" onClick={() => setPicked(p.id)} aria-pressed={on}>
                  <span className="proc__cmd" title={p.command}>
                    {p.command}
                  </span>
                  <span className="proc__meta">
                    <span className="proc__state">
                      {p.running && <i className="proc__pulse" aria-hidden />}
                      {exitText(p)}
                    </span>
                    <span className="proc__cwd" title={p.cwd}>
                      {p.cwd}
                    </span>
                  </span>
                </button>
                <span className="proc__actions">
                  {p.running && (
                    <button type="button" className="icon-btn icon-btn--sm" onClick={() => act(() => cancelCommand(p.id))} title="Stop" aria-label={`Stop ${p.command}`}>
                      <CircleStop size={14} />
                    </button>
                  )}
                  <button type="button" className="icon-btn icon-btn--sm" onClick={() => act(() => removeProcess(p.id))} title={p.running ? 'Stop and remove' : 'Remove'} aria-label={`Remove ${p.command}`}>
                    <Trash2 size={14} />
                  </button>
                </span>
              </motion.li>
            )
          })}
        </AnimatePresence>
      </ul>

      {selected && <ProcessLog key={selected.id} id={selected.id} />}
    </motion.div>
  )
}

/** The kept log of one process, refreshed every second; follows the end unless you scroll up. */
function ProcessLog({ id }: { id: string }) {
  const [log, setLog] = useState<{ output: string; running: boolean; code: number | null } | null>(null)
  const box = useRef<HTMLPreElement>(null)
  const stick = useRef(true)

  useEffect(() => {
    let live = true
    let timer = 0
    const load = async () => {
      try {
        const l = await processLog(id)
        if (!live) return
        setLog(l)
        // A finished process won't print more: stop polling.
        if (!l.running) return
      } catch {
        if (!live) return
      }
      timer = window.setTimeout(load, 1000)
    }
    load()
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [id])

  useLayoutEffect(() => {
    const el = box.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [log?.output])

  return (
    <div className="term term--drawer">
      <div className="term__bar" aria-hidden>
        <i />
        <i />
        <i />
        <span>Log</span>
        {log?.running && <span className="term__live">live</span>}
      </div>
      <pre
        ref={box}
        className="term__out"
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
      >
        {log === null ? <span className="term__wait">Loading…</span> : plain(log.output) || <span className="term__wait">(no output yet)</span>}
        {log?.running && <span className="term__cursor" aria-hidden />}
      </pre>
    </div>
  )
}
