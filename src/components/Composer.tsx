import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useSkills, type Skill } from '../lib/skills'
import { SkillChip, SkillMenu, matchSkills } from './skills/SkillMenu'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowUp, Square } from 'lucide-react'
import { dictationSupported, useDictation } from '../lib/dictation'
import { MicButton, VoiceWave } from './Voice'

export interface ComposerHandle {
  focus: () => void
  fill: (text: string) => void
}

interface Props {
  streaming: boolean
  disabled?: boolean
  /** Why dictation can't be used right now (e.g. no Groq key); disables the mic. */
  dictationBlocked?: string
  /** `skill`: the name of a skill picked with "/" for this message. */
  onSend: (text: string, skill?: string) => void
  /** Opens the Skills panel (from the "/" menu when there's nothing to pick). */
  onOpenSkills?: () => void
  onStop: () => void
  onError: (message: string) => void
  /** Tells the app dictation is on, so the background can react. */
  onListening?: (on: boolean) => void
  /** Shown just above the message box (the workspace chip). */
  above?: ReactNode
}

/** A piece of dictated text that is still animating in, from `start` to the next chunk. */
interface Chunk {
  id: number
  start: number
}

const MAX_H = 240
const CAN_DICTATE = dictationSupported()

/** Renders the text with freshly dictated words wrapped so each one can fly in. */
function mirror(text: string, chunks: Chunk[]): ReactNode {
  if (!chunks.length) return text
  const out: ReactNode[] = [text.slice(0, chunks[0].start)]
  chunks.forEach((c, ci) => {
    const piece = text.slice(c.start, chunks[ci + 1]?.start ?? text.length)
    let word = 0
    piece.split(/(\s+)/).forEach((part, pi) => {
      if (!part) return
      if (/^\s+$/.test(part)) out.push(part)
      else
        out.push(
          <span key={`${c.id}-${pi}`} className="dict-word" style={{ ['--i' as string]: word++ }}>
            {part}
          </span>,
        )
    })
  })
  return out
}

export const Composer = forwardRef<ComposerHandle, Props>(function Composer(
  { streaming, disabled, dictationBlocked, onSend, onOpenSkills, onStop, onError, onListening, above },
  ref,
) {
  const [text, setText] = useState('')
  // "/" at the start opens the skill menu; a pick becomes a chip and rides along on send.
  const { skills } = useSkills()
  const [picked, setPicked] = useState<Skill | null>(null)
  const pickedRef = useRef<Skill | null>(null)
  pickedRef.current = picked
  const [menuActive, setMenuActive] = useState(0)
  const [menuDismissed, setMenuDismissed] = useState<string | null>(null)
  const slash = /^\/([^\s]*)$/.exec(text)
  const menuOpen = !!slash && menuDismissed !== text && !disabled
  const menuItems = slash ? matchSkills(skills, slash[1]).slice(0, 8) : []
  const [burst, setBurst] = useState(0)
  const [chunks, setChunks] = useState<Chunk[]>([])
  const area = useRef<HTMLTextAreaElement>(null)
  const mirrorRef = useRef<HTMLDivElement>(null)
  const form = useRef<HTMLFormElement>(null)
  const textRef = useRef('')
  textRef.current = text
  const chunkId = useRef(0)
  const sendWhenDone = useRef(false)

  const dict = useDictation({
    getContext: () => textRef.current.slice(-300),
    onError,
    onText: (t) => {
      const prev = textRef.current
      const sep = prev && !/\s$/.test(prev) ? ' ' : ''
      const next = prev + sep + t
      textRef.current = next
      setText(next)
      setChunks((c) => [...c, { id: ++chunkId.current, start: prev.length + sep.length }])
    },
  })
  const dictating = dict.state !== 'idle'
  const showMirror = dictating || chunks.length > 0

  useEffect(() => onListening?.(dict.state === 'listening'), [dict.state, onListening])

  useImperativeHandle(ref, () => ({
    focus: () => area.current?.focus(),
    fill: (t: string) => {
      setChunks([])
      setText(t)
      requestAnimationFrame(() => {
        area.current?.focus()
        area.current?.setSelectionRange(t.length, t.length)
      })
    },
  }))

  // Auto-grow up to a max height; while dictating, follow the newest words.
  useEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, MAX_H)}px`
    if (dictating) el.scrollTop = el.scrollHeight
    if (mirrorRef.current) mirrorRef.current.scrollTop = el.scrollTop
  }, [text, dictating, showMirror])

  // Let the fly-in finish, then go back to plain text.
  useEffect(() => {
    if (!chunks.length) return
    const t = setTimeout(() => setChunks([]), 1800)
    return () => clearTimeout(t)
  }, [chunks])

  // Feed the live mic level into CSS (--lvl) every frame, without re-rendering.
  useEffect(() => {
    if (dict.state !== 'listening') {
      form.current?.style.setProperty('--lvl', '0')
      return
    }
    let frame = 0
    const loop = () => {
      form.current?.style.setProperty('--lvl', dict.level.current.toFixed(3))
      frame = requestAnimationFrame(loop)
    }
    frame = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(frame)
  }, [dict.state, dict.level])

  const canSend = text.trim().length > 0 && !streaming && !disabled

  const submit = useCallback(() => {
    if (dict.state !== 'idle') {
      // Finish transcribing what you just said, then send it all.
      sendWhenDone.current = true
      dict.stop()
      return
    }
    if (!(textRef.current.trim().length > 0 && !streaming && !disabled)) return
    onSend(textRef.current.trim(), pickedRef.current?.name)
    setPicked(null)
    setText('')
    setChunks([])
    setBurst((b) => b + 1)
  }, [dict, streaming, disabled, onSend])

  // Dictation finished: send if asked to, otherwise hand the cursor back.
  const prevState = useRef(dict.state)
  useEffect(() => {
    const was = prevState.current
    prevState.current = dict.state
    if (dict.state !== 'idle' || was === 'idle') return
    if (sendWhenDone.current) {
      sendWhenDone.current = false
      submit()
    } else {
      const el = area.current
      el?.focus()
      el?.setSelectionRange(el.value.length, el.value.length)
    }
  }, [dict.state, submit])

  const toggleDictation = useCallback(() => {
    if (dict.state === 'listening') dict.stop()
    else if (dict.state === 'idle') {
      if (dictationBlocked) return onError(dictationBlocked)
      sendWhenDone.current = false
      dict.start()
    }
  }, [dict, dictationBlocked, onError])

  // Ctrl+M toggles dictation anywhere; Esc stops it.
  useEffect(() => {
    if (!CAN_DICTATE) return
    const onKey = (e: globalThis.KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'm') {
        e.preventDefault()
        toggleDictation()
      } else if (e.key === 'Escape' && dict.state === 'listening') dict.stop()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggleDictation, dict])

  const pickSkill = (s: Skill) => {
    setPicked(s)
    setText('')
    setMenuActive(0)
    area.current?.focus()
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (menuOpen) {
      const n = menuItems.length
      if (e.key === 'ArrowDown' && n) {
        e.preventDefault()
        setMenuActive((i) => (i + 1) % n)
        return
      }
      if (e.key === 'ArrowUp' && n) {
        e.preventDefault()
        setMenuActive((i) => (i - 1 + n) % n)
        return
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && n) {
        e.preventDefault()
        pickSkill(menuItems[Math.min(menuActive, n - 1)])
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setMenuDismissed(text)
        return
      }
    }
    if (e.key === 'Backspace' && picked && !text) {
      e.preventDefault()
      setPicked(null)
      return
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      submit()
    }
  }

  const placeholder = disabled
    ? 'Pick a model first…'
    : dict.talking || dict.pending > 0
      ? '' // the "hearing you" bars take this spot
      : dict.state === 'listening'
        ? 'Listening… just start talking'
      : 'Ask anything, or type / to use a skill…'

  return (
    <div className="composer-wrap">
      <SkillMenu
        open={menuOpen}
        items={menuItems}
        active={Math.min(menuActive, Math.max(0, menuItems.length - 1))}
        hasSkills={skills.length > 0}
        onPick={pickSkill}
        onHover={setMenuActive}
        onOpenSkills={() => {
          setText('')
          onOpenSkills?.()
        }}
      />
      {above}
      <motion.form
        ref={form}
        className={[
          'composer',
          streaming && 'composer--busy',
          dict.state === 'listening' && 'composer--listening',
          showMirror && 'composer--mirror',
        ]
          .filter(Boolean)
          .join(' ')}
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
        initial={{ y: 30, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ type: 'spring', stiffness: 260, damping: 26, delay: 0.15 }}
      >
        {/* a band of light sweeps across each time words land */}
        <AnimatePresence>
          {chunks.length > 0 && <motion.span key={chunks[chunks.length - 1].id} className="composer__sweep" exit={{ opacity: 0 }} />}
        </AnimatePresence>

        {picked && (
          <div className="skill-chip-row">
            <SkillChip skill={picked} onRemove={() => setPicked(null)} />
          </div>
        )}
        <div className="composer__field">
          <textarea
            ref={area}
            rows={1}
            value={text}
            placeholder={placeholder}
            onChange={(e) => {
              setChunks([])
              setText(e.target.value)
              setMenuActive(0)
            }}
            onScroll={(e) => {
              if (mirrorRef.current) mirrorRef.current.scrollTop = e.currentTarget.scrollTop
            }}
            onKeyDown={onKey}
            aria-label="Message"
          />
          {showMirror && (
            <div ref={mirrorRef} className="composer__mirror" aria-hidden>
              {mirror(text, chunks)}
              <AnimatePresence>
                {(dict.talking || dict.pending > 0) && (
                  <motion.span
                    className={`dict-ghost ${dict.talking ? 'dict-ghost--talking' : ''}`}
                    initial={{ opacity: 0, scale: 0.4 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.4 }}
                    transition={{ type: 'spring', stiffness: 500, damping: 28 }}
                  >
                    <i />
                    <i />
                    <i />
                  </motion.span>
                )}
              </AnimatePresence>
              {'\u200b'}
            </div>
          )}
        </div>

        <div className="composer__bar">
          <AnimatePresence mode="wait" initial={false}>
            {dictating ? (
              <motion.div
                key="voice"
                className="composer__voice"
                initial={{ opacity: 0, y: 8, filter: 'blur(6px)' }}
                animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                exit={{ opacity: 0, y: -8, filter: 'blur(6px)' }}
                transition={{ duration: 0.25 }}
              >
                <VoiceWave analyser={dict.analyser} state={dict.state} startedAt={dict.startedAt.current} pending={dict.pending} />
              </motion.div>
            ) : (
              <motion.span
                key="hint"
                className="composer__hint"
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                transition={{ duration: 0.2 }}
              >
                <kbd>Enter</kbd> to send · <kbd>Shift</kbd>+<kbd>Enter</kbd> for a new line
                {CAN_DICTATE && (
                  <>
                    {' '}
                    · <kbd>Ctrl</kbd>+<kbd>M</kbd> to talk
                  </>
                )}
              </motion.span>
            )}
          </AnimatePresence>

          <div className="composer__actions">
            {CAN_DICTATE && <MicButton state={dict.state} onClick={toggleDictation} disabled={disabled || Boolean(dictationBlocked)} blockedReason={dictationBlocked} />}
            <div className="send-slot">
              {/* little particle burst on send */}
              <AnimatePresence>
                {burst > 0 && (
                  <motion.span key={burst} className="burst" initial={{ opacity: 1 }} animate={{ opacity: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.7 }}>
                    {Array.from({ length: 8 }).map((_, i) => {
                      const a = (i / 8) * Math.PI * 2
                      return (
                        <motion.i
                          key={i}
                          initial={{ x: 0, y: 0, scale: 1 }}
                          animate={{ x: Math.cos(a) * 30, y: Math.sin(a) * 30, scale: 0 }}
                          transition={{ duration: 0.6, ease: [0.2, 0.8, 0.2, 1] }}
                        />
                      )
                    })}
                  </motion.span>
                )}
              </AnimatePresence>
              <AnimatePresence mode="popLayout" initial={false}>
                {streaming ? (
                  <motion.button
                    key="stop"
                    type="button"
                    className="send send--stop"
                    onClick={onStop}
                    aria-label="Stop (Esc)"
                    title="Stop (Esc)"
                    initial={{ scale: 0, rotate: -90 }}
                    animate={{ scale: 1, rotate: 0 }}
                    exit={{ scale: 0, rotate: 90 }}
                    whileTap={{ scale: 0.88 }}
                    transition={{ type: 'spring', stiffness: 500, damping: 26 }}
                  >
                    <Square size={14} fill="currentColor" />
                  </motion.button>
                ) : (
                  <motion.button
                    key="send"
                    type="submit"
                    className={`send ${canSend ? 'send--ready' : ''}`}
                    disabled={!canSend}
                    aria-label="Send"
                    title="Send"
                    initial={{ scale: 0, rotate: 90 }}
                    animate={{ scale: 1, rotate: 0 }}
                    exit={{ scale: 0, rotate: -90 }}
                    whileHover={canSend ? { scale: 1.08 } : undefined}
                    whileTap={canSend ? { scale: 0.88 } : undefined}
                    transition={{ type: 'spring', stiffness: 500, damping: 26 }}
                  >
                    <ArrowUp size={18} strokeWidth={2.5} />
                  </motion.button>
                )}
              </AnimatePresence>
            </div>
          </div>
        </div>
      </motion.form>
      <p className="disclaimer">AI can make mistakes. Double-check anything important.</p>
    </div>
  )
})
