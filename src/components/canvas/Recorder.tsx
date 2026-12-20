import { useEffect, useRef, useState, type Ref } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Check, ChevronDown, Mic, Square, Video } from 'lucide-react'
import {
  COUNTDOWN_MS,
  REC_MODES,
  clock,
  getRecorder,
  recBusy,
  recLevel,
  startRecording,
  stopRecording,
  toggleRecording,
  useRecorder,
  type RecMode,
} from '../../lib/recording'
import { isPreviewCovered, useCoverPreview } from '../../lib/previewCover'
import './recording.css'

/*
 * The record button in the preview toolbar (docs/CONTRACT-recording.md §1, §3): a red dot
 * that starts a clip with the last mode, a chevron with the two modes, and while recording a
 * pill with a pulsing dot, the timer, the mic level and a stop square. ⇧⌥R starts and stops;
 * Esc stops.
 */

const snappy = { type: 'spring', stiffness: 520, damping: 34 } as const
const pop = { type: 'spring', stiffness: 600, damping: 30 } as const

const MODE_ICON: Record<RecMode, typeof Mic> = { silent: Video, voice: Mic }
const MODE_ORDER: RecMode[] = ['silent', 'voice']

interface Props {
  /** The preview shows a page (there is something to record). */
  live: boolean
  onError: (message: string) => void
}

export function Recorder({ live, onError }: Props) {
  const rec = useRecorder()
  const [menu, setMenu] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError

  const recording = rec.phase === 'recording'
  const switching = rec.phase === 'starting' || rec.phase === 'stopping'
  const preparing = rec.phase === 'saving' || rec.phase === 'transcribing'
  const canStart = live && !recBusy(rec.phase)

  // The menu drops over the page area, where the native webview would hide it.
  useCoverPreview(menu, 160)

  const start = (mode: RecMode) => {
    setMenu(false)
    void startRecording(mode, onErrorRef.current)
  }

  // ⇧⌥R anywhere starts and stops; Esc stops (before the app's own Esc stops a reply).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.shiftKey && e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'KeyR') {
        e.preventDefault()
        if (getRecorder().phase !== 'recording' && !live) return
        toggleRecording(onErrorRef.current)
        return
      }
      if (e.key === 'Escape' && getRecorder().phase === 'recording' && !isPreviewCovered()) {
        e.preventDefault()
        e.stopPropagation()
        void stopRecording()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [live])

  // The panel goes away (closed, or a chat without a preview): the clip ends there.
  useEffect(
    () => () => {
      const p = getRecorder().phase
      if (p === 'recording' || p === 'starting') void stopRecording()
    },
    [],
  )

  // The menu closes on a click elsewhere and on Esc.
  useEffect(() => {
    if (!menu) return
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setMenu(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setMenu(false)
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [menu])

  useEffect(() => {
    if (recBusy(rec.phase)) setMenu(false)
  }, [rec.phase])

  const Icon = MODE_ICON[rec.mode]
  const title = preparing
    ? 'Preparing the last clip…'
    : !live
      ? 'Open a page to record it'
      : `Record the preview: ${REC_MODES[rec.mode].label.toLowerCase()} (Shift+Alt+R)`

  return (
    <div ref={wrap} className="rec">
      <motion.div
        layout
        className={`rec__shell ${recording ? 'rec__shell--on' : ''}`}
        initial={false}
        animate={{ borderRadius: recording ? 14 : 10 }}
        transition={snappy}
      >
        <AnimatePresence mode="popLayout" initial={false}>
          {recording ? (
            <Pill key="pill" t0={rec.t0} maxMs={rec.maxMs} voice={rec.voice} />
          ) : (
            <motion.div
              key="idle"
              className="rec__idle"
              initial={{ opacity: 0, scale: 0.7 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.7, transition: { duration: 0.12 } }}
              transition={pop}
            >
              <motion.button
                type="button"
                className="rec__go"
                onClick={() => canStart && start(rec.mode)}
                disabled={!canStart}
                aria-label={title}
                title={title}
                whileTap={canStart ? { scale: 0.86 } : undefined}
              >
                {switching || preparing ? (
                  <span className="rec__spin" aria-hidden />
                ) : (
                  <span className="rec__ico" aria-hidden>
                    <i />
                    <Icon size={9} strokeWidth={2.6} className="rec__ico-mode" />
                  </span>
                )}
              </motion.button>
              <button
                type="button"
                className={`rec__more ${menu ? 'rec__more--on' : ''}`}
                onClick={() => setMenu((o) => !o)}
                disabled={!canStart}
                aria-haspopup="menu"
                aria-expanded={menu}
                aria-label="Recording mode"
                title="Recording mode"
              >
                <motion.span animate={{ rotate: menu ? 180 : 0 }} transition={snappy} style={{ display: 'grid' }}>
                  <ChevronDown size={12} strokeWidth={2.6} />
                </motion.span>
              </button>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>

      <AnimatePresence>
        {menu && (
          <motion.div
            key="menu"
            className="rec-menu"
            role="menu"
            aria-label="Record the preview"
            initial={{ opacity: 0, y: -6, scale: 0.96, filter: 'blur(4px)' }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: -4, scale: 0.97, filter: 'blur(3px)', transition: { duration: 0.12 } }}
            transition={snappy}
          >
            <div className="rec-menu__head">Record the preview</div>
            {MODE_ORDER.map((m, i) => {
              const M = MODE_ICON[m]
              const on = rec.mode === m
              return (
                <motion.button
                  key={m}
                  type="button"
                  role="menuitemradio"
                  aria-checked={on}
                  className={`rec-menu__item ${on ? 'rec-menu__item--on' : ''}`}
                  onClick={() => start(m)}
                  autoFocus={on}
                  initial={{ opacity: 0, x: -6 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ ...snappy, delay: 0.03 + i * 0.04 }}
                >
                  <span className={`rec-menu__icon rec-menu__icon--${m}`}>
                    <M size={14} />
                  </span>
                  <span className="rec-menu__text">
                    <b>{REC_MODES[m].label}</b>
                    <small>{REC_MODES[m].hint}</small>
                  </span>
                  <AnimatePresence>
                    {on && (
                      <motion.span key="check" className="rec-menu__check" initial={{ scale: 0 }} animate={{ scale: 1 }} exit={{ scale: 0 }} transition={pop}>
                        <Check size={13} strokeWidth={3} />
                      </motion.span>
                    )}
                  </AnimatePresence>
                </motion.button>
              )
            })}
            <div className="rec-menu__foot">
              <kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>R</kbd> starts and stops · <kbd>Esc</kbd> stops
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

/** The button while recording: pulsing dot, timer (a countdown at the end), mic level, stop. */
function Pill({ t0, maxMs, voice, ref }: { t0: number; maxMs: number; voice: boolean; ref?: Ref<HTMLButtonElement> }) {
  const [elapsed, setElapsed] = useState(() => performance.now() - t0)
  const meter = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    const id = window.setInterval(() => setElapsed(performance.now() - t0), 200)
    return () => window.clearInterval(id)
  }, [t0])

  // The mic level goes straight into CSS every frame (no re-renders).
  useEffect(() => {
    if (!voice) return
    let frame = 0
    const tick = () => {
      meter.current?.style.setProperty('--lvl', recLevel().toFixed(3))
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [voice])

  const left = maxMs - elapsed
  const counting = left <= COUNTDOWN_MS
  const n = Math.max(1, Math.ceil(left / 1000))
  const label = counting ? `Recording, stops in ${n} seconds. Stop (Esc)` : `Recording ${clock(elapsed)} of ${clock(maxMs)}. Stop (Esc)`

  return (
    <motion.button
      ref={ref}
      type="button"
      className={`rec__pill ${counting ? 'rec__pill--ending' : ''}`}
      onClick={() => void stopRecording()}
      aria-label={label}
      title="Stop recording (Esc or Shift+Alt+R)"
      initial={{ opacity: 0, scale: 0.7 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.7, transition: { duration: 0.12 } }}
      whileTap={{ scale: 0.94 }}
      transition={pop}
    >
      <span className="rec__dot" aria-hidden />
      <span className="rec__time" aria-hidden>
        <AnimatePresence mode="popLayout" initial={false}>
          {counting ? (
            <motion.span key={`n${n}`} className="rec__count" initial={{ y: 8, opacity: 0, scale: 1.4 }} animate={{ y: 0, opacity: 1, scale: 1 }} exit={{ y: -8, opacity: 0 }} transition={pop}>
              Stops in {n}
            </motion.span>
          ) : (
            <motion.span key="clock" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
              {clock(elapsed)}
              <span className="rec__max"> / {clock(maxMs)}</span>
            </motion.span>
          )}
        </AnimatePresence>
      </span>
      {voice && (
        <span ref={meter} className="rec__meter" aria-hidden>
          <i />
          <i />
          <i />
          <i />
          <i />
        </span>
      )}
      <span className="rec__stop" aria-hidden>
        <Square size={8} fill="currentColor" strokeWidth={0} />
      </span>
      {/* How much of the limit is used: a thin line along the bottom. */}
      <span className="rec__used" style={{ transform: `scaleX(${Math.min(1, elapsed / maxMs)})` }} aria-hidden />
    </motion.button>
  )
}
