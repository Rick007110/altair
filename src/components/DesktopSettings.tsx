import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { BellRing, Check, Keyboard, ShieldQuestion, X } from 'lucide-react'
import type { Settings } from '../lib/types'
import { heldModifiers, keycaps, readShortcut, registerShortcut, useShortcutState } from '../lib/shortcut'
import { Card, Row, Switch } from './SettingsPanel'
import './desktop.css'

type Set = <K extends keyof Settings>(k: K, v: Settings[K]) => void

/* ---------- Theme ---------- */

const THEMES: { id: Settings['theme']; label: string; help: string }[] = [
  { id: 'dark', label: 'Dark', help: 'Night sky' },
  { id: 'light', label: 'Light', help: 'Cool paper' },
  { id: 'system', label: 'Same as Windows', help: 'Follows along' },
]

/** Altair's window in miniature, always in the look it stands for. */
function Mini({ look }: { look: 'dark' | 'light' }) {
  return (
    <span className="theme-mini" data-look={look}>
      <span className="theme-mini__side">
        <i className="theme-mini__star" />
        <i />
        <i />
        <i />
      </span>
      <span className="theme-mini__main">
        <i className="theme-mini__ask" />
        <i className="theme-mini__line" />
        <i className="theme-mini__line theme-mini__line--short" />
        <i className="theme-mini__box" />
      </span>
    </span>
  )
}

export function ThemeCard({ settings, set }: { settings: Settings; set: Set }) {
  const tiles = useRef<(HTMLButtonElement | null)[]>([])
  const onKeyDown = (e: React.KeyboardEvent) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0
    if (!step) return
    e.preventDefault()
    const next = (THEMES.findIndex((t) => t.id === settings.theme) + step + THEMES.length) % THEMES.length
    set('theme', THEMES[next].id)
    tiles.current[next]?.focus()
  }
  return (
    <Card title="Theme">
      <div className="theme-tiles" role="radiogroup" aria-label="Theme" onKeyDown={onKeyDown}>
        {THEMES.map((t, i) => {
          const on = t.id === settings.theme
          return (
            <motion.button
              key={t.id}
              ref={(el) => {
                tiles.current[i] = el
              }}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on ? 0 : -1}
              className={`theme-tile ${on ? 'is-on' : ''}`}
              onClick={() => set('theme', t.id)}
              whileHover={{ y: -2 }}
              whileTap={{ scale: 0.98 }}
              transition={{ type: 'spring', stiffness: 480, damping: 28 }}
            >
              <span className="theme-tile__pic" aria-hidden>
                <Mini look={t.id === 'light' ? 'light' : 'dark'} />
                {t.id === 'system' && (
                  <span className="theme-tile__half">
                    <Mini look="light" />
                  </span>
                )}
              </span>
              <span className="theme-tile__text">
                <span className="theme-tile__name">{t.label}</span>
                <span className="theme-tile__help">{t.help}</span>
              </span>
              <span className="theme-tile__check" aria-hidden>
                <AnimatePresence initial={false}>
                  {on && (
                    <motion.span key="c" initial={{ scale: 0, rotate: -45 }} animate={{ scale: 1, rotate: 0 }} exit={{ scale: 0 }} transition={{ type: 'spring', stiffness: 600, damping: 22 }}>
                      <Check size={11} strokeWidth={3} />
                    </motion.span>
                  )}
                </AnimatePresence>
              </span>
            </motion.button>
          )
        })}
      </div>
    </Card>
  )
}

/* ---------- Notifications ---------- */

export function NotificationsCard({ settings, set }: { settings: Settings; set: Set }) {
  return (
    <Card title="Notifications" help="From Windows, and only while you’re in another program. Click one to open its chat.">
      <div className="set-card__extra">
        <Row icon={BellRing} title="When a reply is ready" help="Also when it couldn’t finish. Not when you stopped it yourself.">
          <Switch on={settings.notifyDone} label="Notify when a reply is ready" onToggle={() => set('notifyDone', !settings.notifyDone)} />
        </Row>
        <Row icon={ShieldQuestion} title="When the AI needs your approval" help="So a reply doesn’t wait for you unnoticed.">
          <Switch on={settings.notifyApproval} label="Notify when the AI needs your approval" onToggle={() => set('notifyApproval', !settings.notifyApproval)} />
        </Row>
      </div>
    </Card>
  )
}

/* ---------- Global shortcut ---------- */

const Keys = ({ keys }: { keys: string[] }) => (
  <>
    {keys.map((k) => (
      <kbd key={k}>{k}</kbd>
    ))}
  </>
)

export function ShortcutCard({ settings, set }: { settings: Settings; set: Set }) {
  const { shortcut } = settings
  const state = useShortcutState()
  const [recording, setRecording] = useState(false)
  /** Modifiers held down right now, shown while recording. */
  const [held, setHeld] = useState<string[]>([])
  const [problem, setProblem] = useState('')
  const button = useRef<HTMLButtonElement>(null)
  const saved = useRef(shortcut)
  saved.current = shortcut
  const save = useRef(set)
  save.current = set

  useEffect(() => {
    if (!recording) return
    let over = false
    // Off while recording, or pressing the current one would minimize Altair.
    void registerShortcut('')
    const stop = () => {
      over = true
      setRecording(false)
      setHeld([])
    }
    /** Ends without a new shortcut: the saved one works again. */
    const cancel = () => {
      if (over) return
      stop()
      void registerShortcut(saved.current)
    }
    const onDown = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopImmediatePropagation()
      if (over || e.repeat) return
      if (e.key === 'Escape' && !heldModifiers(e).length) {
        setProblem('')
        return cancel()
      }
      setHeld(heldModifiers(e))
      const read = readShortcut(e)
      if (!read) return setProblem('')
      if ('problem' in read) return setProblem(read.problem)
      over = true
      void registerShortcut(read.shortcut).then((result) => {
        stop()
        if (result === 'on') {
          setProblem('')
          return save.current('shortcut', read.shortcut)
        }
        setProblem(`Another program already uses ${keycaps(read.shortcut).join(' + ')}. Press a different one.`)
        void registerShortcut(saved.current)
      })
    }
    const onUp = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopImmediatePropagation()
      if (!over) setHeld(heldModifiers(e))
    }
    window.addEventListener('keydown', onDown, true)
    window.addEventListener('keyup', onUp, true)
    window.addEventListener('blur', cancel)
    return () => {
      window.removeEventListener('keydown', onDown, true)
      window.removeEventListener('keyup', onUp, true)
      window.removeEventListener('blur', cancel)
      // Settings closed halfway: put the saved one back.
      if (!over) {
        over = true
        void registerShortcut(saved.current)
      }
    }
  }, [recording])

  const record = () => {
    setProblem('')
    setRecording((r) => !r)
    button.current?.focus()
  }

  const note = problem || (!recording && shortcut && state === 'taken' ? 'Another program already uses this shortcut, so it doesn’t work now. Press a different one.' : '')

  return (
    <Card>
      <Row icon={Keyboard} title="Bring Altair up from anywhere" help="Works while Altair is running, also when it’s minimized. Press it again to minimize Altair.">
        <div className="keyrec">
          <button
            ref={button}
            type="button"
            className={`keyrec__btn ${recording ? 'is-on' : ''} ${note && !recording ? 'is-bad' : ''}`}
            onClick={record}
            onBlur={() => setRecording(false)}
            aria-label={recording ? 'Press the new shortcut, or Escape to keep the old one' : shortcut ? `Shortcut: ${keycaps(shortcut).join(' + ')}. Change it` : 'Record a shortcut'}
          >
            {recording ? held.length ? <Keys keys={[...held, '…']} /> : 'Press the keys…' : shortcut ? <Keys keys={keycaps(shortcut)} /> : 'Record a shortcut'}
          </button>
          {shortcut && !recording && (
            <button
              type="button"
              className="icon-btn icon-btn--sm"
              aria-label="Remove the shortcut"
              title="Remove the shortcut"
              onClick={() => {
                setProblem('')
                set('shortcut', '')
              }}
            >
              <X size={14} />
            </button>
          )}
        </div>
      </Row>
      <div aria-live="polite">
        <AnimatePresence initial={false}>
          {(note || recording) && (
            <motion.p
              key={note || 'how'}
              className={`keyrec__note ${note ? 'keyrec__note--bad' : ''}`}
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            >
              {note || 'Escape keeps the old one. If nothing happens, another program already uses those keys.'}
            </motion.p>
          )}
        </AnimatePresence>
      </div>
    </Card>
  )
}
