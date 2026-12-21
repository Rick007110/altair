import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { useSkills, type Skill } from '../lib/skills'
import { SkillChip, SkillMenu, matchSkills } from './skills/SkillMenu'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowUp, ListPlus, Paperclip, Square } from 'lucide-react'
import { dictationSupported, useDictation } from '../lib/dictation'
import { MicButton, VoiceWave } from './Voice'
import { PromptsButton } from './Prompts'
import { matchPrompts, nextBlank, usePrompts, type SavedPrompt } from '../lib/prompts'
import { stopSpeaking } from '../lib/speech'
import { ComposerAttachments, DropOverlay, type PendingAttachment } from './Attachments'
import { keepPdf, readPdf } from '../lib/pdf'
import { MAX_ATTACHMENTS, MAX_PDF_BYTES, MAX_TEXT_BYTES, formatBytes, kindOf, prepareImage, readTextFile, removeAttachments, storeAttachment } from '../lib/attachments'
import { uid, type Attachment, type Pick, type Recording } from '../lib/types'
import { picksSettled, removePick, takePicks, usePendingPicks } from '../lib/picks'
import { ComposerPicks } from './canvas/Picks'
import { clipSettled, takeClip, usePendingClip } from '../lib/recording'
import { ComposerClip } from './canvas/RecordingPlayer'

export interface ComposerHandle {
  focus: () => void
  fill: (text: string) => void
}

interface Props {
  /** A reply runs (in any chat): what's sent now goes in the queue. */
  streaming: boolean
  disabled?: boolean
  /** Why dictation can't be used right now (e.g. no Groq key); disables the mic. */
  dictationBlocked?: string
  /** `skill`: the name of a skill picked with "/" for this message. */
  onSend: (text: string, skill?: string, attachments?: Attachment[], picks?: Pick[], recording?: Recording) => void
  /** Opens the Skills panel (from the "/" menu when there's nothing to pick). */
  onOpenSkills?: () => void
  onStop: () => void
  onError: (message: string) => void
  /** Tells the app dictation is on, so the background can react. */
  onListening?: (on: boolean) => void
  /** Shown just above the message box (the workspace chip). */
  above?: ReactNode
  /** The picked model can see images (`vision: true`); otherwise image chips carry a warning. */
  canSee?: boolean
  /** Shown first among the buttons by Send (the context meter). */
  meter?: ReactNode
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
  { streaming, disabled, dictationBlocked, onSend, onOpenSkills, onStop, onError, onListening, above, canSee, meter },
  ref,
) {
  const [text, setText] = useState('')
  const att = useAttachments(onError)
  // Elements picked in the preview wait here as numbered chips.
  const picks = usePendingPicks()
  const picksRef = useRef(picks)
  picksRef.current = picks
  // A screen recording of the preview waits here too, until it's sent.
  const clip = usePendingClip()
  const clipRef = useRef(clip)
  clipRef.current = clip
  /** Clips whose transcript already went into the message box (it's only filled in once). */
  const filled = useRef(new Set<string>())
  const [dragging, setDragging] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  /** Send was pressed while files were still saving. */
  const [waitingUpload, setWaitingUpload] = useState(false)
  const waitingRef = useRef(false)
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
  // Saved prompts sit under the skills in the same menu; picking one fills the box.
  const prompts = usePrompts()
  const menuPrompts = slash ? matchPrompts(prompts, slash[1]).slice(0, 8) : []
  const menuCount = menuItems.length + menuPrompts.length
  /** A prompt was just filled in: Tab goes to its next {blank}. */
  const filling = useRef(false)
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

  // The transcript becomes the message when the box is empty (it can be edited before sending).
  useEffect(() => {
    const t = clip?.rec.transcript
    if (!clip || !t || filled.current.has(clip.key)) return
    filled.current.add(clip.key)
    if (textRef.current.trim() || dict.state !== 'idle') return
    textRef.current = t
    setText(t)
    setChunks([{ id: ++chunkId.current, start: 0 }])
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clip?.key, clip?.rec.transcript])

  const clipUsable = Boolean(clip && clip.status !== 'error')
  const hasContent = text.trim().length > 0 || att.items.length > 0 || picks.length > 0 || clipUsable
  const canSend = hasContent && !disabled && !waitingUpload

  const submit = useCallback(async () => {
    if (dict.state !== 'idle') {
      // Finish transcribing what you just said, then send it all.
      sendWhenDone.current = true
      dict.stop()
      return
    }
    if (waitingRef.current || disabled) return
    const clipWaiting = () => Boolean(clipRef.current && clipRef.current.status !== 'error')
    if (!textRef.current.trim() && !att.itemsRef.current.length && !picksRef.current.length && !clipWaiting()) return
    // Send waits for files (and picked elements' crops) that are still being saved, and for
    // a recording that's still being saved or transcribed.
    const clipBusy = clipRef.current?.status === 'saving' || clipRef.current?.status === 'transcribing'
    if (att.itemsRef.current.some((a) => a.status === 'saving') || picksRef.current.some((p) => p.status === 'saving') || clipBusy) {
      waitingRef.current = true
      setWaitingUpload(true)
      await Promise.all([att.settled(), picksSettled(), clipSettled()])
      waitingRef.current = false
      setWaitingUpload(false)
    }
    // A transcript that landed while waiting fills an empty box first; send it as it is.
    const body = textRef.current.trim()
    if (!body && !att.itemsRef.current.length && !picksRef.current.length && !clipWaiting()) return
    const files = att.take()
    const picked = takePicks()
    const recording = takeClip()
    if (!body && !files.length && !picked.length && !recording) return
    onSend(body, pickedRef.current?.name, files.length ? files : undefined, picked.length ? picked : undefined, recording)
    filling.current = false
    setPicked(null)
    setText('')
    setChunks([])
    setBurst((b) => b + 1)
  }, [dict, disabled, onSend, att])

  // Files dragged over the window: a full-window overlay, and a drop anywhere attaches them.
  const addRef = useRef(att.add)
  addRef.current = att.add
  useEffect(() => {
    let depth = 0
    let timer = 0
    const hasFiles = (e: DragEvent) => Boolean(e.dataTransfer?.types.includes('Files'))
    const hide = () => {
      depth = 0
      window.clearTimeout(timer)
      setDragging(false)
    }
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      depth++
      setDragging(true)
    }
    const onOver = (e: DragEvent) => {
      if (!hasFiles(e)) return
      // Without this the webview would open a dropped file instead of handing it to us.
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
      setDragging(true)
      // dragover keeps firing while files are over the window; when it stops, they left.
      window.clearTimeout(timer)
      timer = window.setTimeout(hide, 700)
    }
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return
      depth = Math.max(0, depth - 1)
      if (!depth) hide()
    }
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      hide()
      const files = [...(e.dataTransfer?.files ?? [])]
      if (files.length) {
        addRef.current(files)
        area.current?.focus()
      }
    }
    window.addEventListener('dragenter', onEnter)
    window.addEventListener('dragover', onOver)
    window.addEventListener('dragleave', onLeave)
    window.addEventListener('drop', onDrop)
    window.addEventListener('dragend', hide)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('dragenter', onEnter)
      window.removeEventListener('dragover', onOver)
      window.removeEventListener('dragleave', onLeave)
      window.removeEventListener('drop', onDrop)
      window.removeEventListener('dragend', hide)
    }
  }, [])

  // Ctrl+V with a picture or files: in the message box, or anywhere that isn't another text field.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const t = e.target as HTMLElement | null
      const editable = t && (t.isContentEditable || t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement)
      if (editable && t !== area.current) return
      const files = [...(e.clipboardData?.files ?? [])]
      if (!files.length) return
      // Apps that copy text often add a picture of it too (Word, Excel): the text wins.
      if (e.clipboardData?.getData('text/plain').trim()) return
      e.preventDefault()
      addRef.current(files, true)
      if (t !== area.current) area.current?.focus()
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [])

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
      // Otherwise the microphone hears the reply being read.
      stopSpeaking()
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

  const pickPrompt = (p: SavedPrompt) => {
    // From the "/" menu the box only holds the search; otherwise what's typed stays, above it.
    const before = slash ? '' : textRef.current.trimEnd()
    const start = before ? before.length + 2 : 0
    const next = before ? `${before}\n\n${p.text}` : p.text
    const blank = /\{[^{}\n]{1,60}\}/.test(p.text) ? nextBlank(next, start) : null
    filling.current = Boolean(blank)
    setChunks([])
    setText(next)
    setMenuActive(0)
    setMenuDismissed(next)
    requestAnimationFrame(() => {
      area.current?.focus()
      area.current?.setSelectionRange(blank?.[0] ?? next.length, blank?.[1] ?? next.length)
    })
  }

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (menuOpen) {
      const n = menuCount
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
        const i = Math.min(menuActive, n - 1)
        if (i < menuItems.length) pickSkill(menuItems[i])
        else pickPrompt(menuPrompts[i - menuItems.length])
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        setMenuDismissed(text)
        return
      }
    }
    if (e.key === 'Tab' && !e.shiftKey && filling.current) {
      const blank = nextBlank(text, e.currentTarget.selectionEnd)
      filling.current = Boolean(blank)
      if (blank) {
        e.preventDefault()
        e.currentTarget.setSelectionRange(blank[0], blank[1])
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
        : streaming
          ? 'Type your next message, it waits its turn…'
          : 'Ask anything, or type / for skills and prompts…'

  return (
    <div className="composer-wrap">
      <SkillMenu
        open={menuOpen}
        items={menuItems}
        prompts={menuPrompts}
        onPickPrompt={pickPrompt}
        active={Math.min(menuActive, Math.max(0, menuCount - 1))}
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

        <ComposerAttachments items={att.items} onRemove={att.remove} visionWarning={!canSee} />
        <ComposerPicks items={picks} onRemove={removePick} />
        <ComposerClip />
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
                {streaming ? (
                  <>
                    <kbd>Enter</kbd> to queue · <kbd>Esc</kbd> to stop
                  </>
                ) : (
                  <>
                    <kbd>Enter</kbd> to send · <kbd>Shift</kbd>+<kbd>Enter</kbd> for a new line
                  </>
                )}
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
            {meter}
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              tabIndex={-1}
              onChange={(e) => {
                const files = [...(e.target.files ?? [])]
                e.target.value = ''
                if (files.length) att.add(files)
                area.current?.focus()
              }}
            />
            <motion.button
              type="button"
              className="clip"
              onClick={() => fileInput.current?.click()}
              disabled={att.items.length >= MAX_ATTACHMENTS}
              aria-label="Attach images, PDFs or text files"
              title={att.items.length >= MAX_ATTACHMENTS ? `At most ${MAX_ATTACHMENTS} files per message` : 'Attach images, PDFs or text files (or paste, or drop them anywhere)'}
              whileHover={{ rotate: -18 }}
              whileTap={{ scale: 0.88 }}
              transition={{ type: 'spring', stiffness: 500, damping: 18 }}
            >
              <Paperclip size={17} />
              <AnimatePresence>
                {att.items.length > 0 && (
                  <motion.span
                    key="count"
                    className="clip__count"
                    initial={{ scale: 0 }}
                    animate={{ scale: 1 }}
                    exit={{ scale: 0 }}
                    transition={{ type: 'spring', stiffness: 600, damping: 20 }}
                  >
                    {att.items.length}
                  </motion.span>
                )}
              </AnimatePresence>
            </motion.button>
            <PromptsButton text={text} onPick={pickPrompt} disabled={disabled} />
            {CAN_DICTATE && <MicButton state={dict.state} onClick={toggleDictation} disabled={disabled || Boolean(dictationBlocked)} blockedReason={dictationBlocked} />}
            {/* While a reply runs, Stop keeps its place and what's typed gets its own button. */}
            <AnimatePresence initial={false}>
              {streaming && (hasContent || waitingUpload) && (
                <motion.div
                  key="queue"
                  className="send-slot"
                  initial={{ scale: 0, width: 0, marginLeft: -8 }}
                  animate={{ scale: 1, width: 38, marginLeft: 0 }}
                  exit={{ scale: 0, width: 0, marginLeft: -8 }}
                  transition={{ type: 'spring', stiffness: 500, damping: 34 }}
                >
                  {waitingUpload ? (
                    <button type="button" className="send send--waiting" disabled aria-label="Getting attachments ready, queues when done" title="Getting attachments ready… queues when done">
                      <span className="att-spinner" />
                    </button>
                  ) : (
                    <button type="submit" className={`send ${canSend ? 'send--ready' : ''}`} disabled={!canSend} aria-label="Add to queue" title="Add to queue (Enter): sent at the next good moment">
                      <ListPlus size={18} strokeWidth={2.3} />
                    </button>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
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
                {waitingUpload && !streaming ? (
                  <motion.button
                    key="waiting"
                    type="button"
                    className="send send--waiting"
                    disabled
                    aria-label="Getting attachments ready, sends when done"
                    title={clip && clip.status !== 'ready' ? 'Preparing the recording… sends when done' : 'Saving attachments… sends when done'}
                    initial={{ scale: 0 }}
                    animate={{ scale: 1 }}
                    exit={{ scale: 0 }}
                    transition={{ type: 'spring', stiffness: 500, damping: 26 }}
                  >
                    <span className="att-spinner" />
                  </motion.button>
                ) : streaming ? (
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
      <DropOverlay show={dragging} full={att.items.length >= MAX_ATTACHMENTS} />
    </div>
  )
})

/** "image.png" from the clipboard gets a friendlier name. */
const pastedName = (file: File, n: number) => {
  if (!/^image\.(png|jpe?g|gif|webp)$/i.test(file.name)) return file.name
  const t = new Date()
  const pad = (x: number) => String(x).padStart(2, '0')
  return `Pasted image ${pad(t.getHours())}.${pad(t.getMinutes())}.${pad(t.getSeconds())}${n ? ` (${n + 1})` : ''}.${file.name.split('.').pop()}`
}

/**
 * The composer's attachments: each file is checked, shrunk (images) or read (text), then
 * saved in Rust right away; the chip shows a spinner until then.
 */
function useAttachments(onError: (message: string) => void) {
  const [items, setItems] = useState<PendingAttachment[]>([])
  const itemsRef = useRef(items)
  itemsRef.current = items
  /** The save of each chip still in progress, by key. */
  const jobs = useRef(new Map<string, Promise<void>>())
  /** Keys removed before their save finished: the saved file is deleted when it lands. */
  const dropped = useRef(new Set<string>())

  const patch = (key: string, p: Partial<PendingAttachment>) =>
    setItems((list) => {
      const next = list.map((a) => (a.key === key ? { ...a, ...p } : a))
      itemsRef.current = next
      return next
    })

  const forget = (key: string) =>
    setItems((list) => {
      const gone = list.find((a) => a.key === key)
      if (gone?.preview) URL.revokeObjectURL(gone.preview)
      const next = list.filter((a) => a.key !== key)
      itemsRef.current = next
      return next
    })

  const add = useCallback(
    (files: File[], pasted = false) => {
      const room = MAX_ATTACHMENTS - itemsRef.current.length
      if (room <= 0) return onError(`A message can carry at most ${MAX_ATTACHMENTS} files.`)
      const refused: string[] = []
      const accepted: { file: File; kind: Attachment['kind']; name: string }[] = []
      files.forEach((file, i) => {
        const kind = kindOf(file)
        if (!kind) return refused.push(file.name || 'That file')
        // Too big to send: refused straight away, without a chip.
        if (kind === 'text' && file.size > MAX_TEXT_BYTES)
          return onError(`${file.name} is ${formatBytes(file.size)}; text files can be at most ${formatBytes(MAX_TEXT_BYTES)}.`)
        if (kind === 'pdf' && file.size > MAX_PDF_BYTES)
          return onError(`${file.name} is ${formatBytes(file.size)}; a PDF can be at most ${formatBytes(MAX_PDF_BYTES)}. Split it, or save a smaller copy.`)
        accepted.push({ file, kind, name: pasted ? pastedName(file, i) : file.name })
      })
      if (refused.length) {
        const names = refused.length > 3 ? `${refused.slice(0, 3).join(', ')} and ${refused.length - 3} more` : refused.join(', ')
        onError(`${names}: only images, PDFs and text files can be attached.`)
      }
      if (accepted.length > room) onError(`A message can carry at most ${MAX_ATTACHMENTS} files; ${accepted.length - room} left out.`)

      const fresh: PendingAttachment[] = accepted.slice(0, room).map(({ file, kind, name }) => ({
        key: uid(),
        kind,
        name,
        mime: file.type || (kind === 'text' ? 'text/plain' : ''),
        size: file.size,
        preview: kind === 'image' ? URL.createObjectURL(file) : undefined,
        status: 'saving',
      }))
      if (!fresh.length) return
      const next = [...itemsRef.current, ...fresh]
      itemsRef.current = next
      setItems(next)

      fresh.forEach((item, i) => {
        const { file } = accepted[i]
        const job = (async () => {
          try {
            let saved: Partial<PendingAttachment>
            if (item.kind === 'image') {
              const img = await prepareImage(file)
              const bytes = new Uint8Array(await img.blob.arrayBuffer())
              const r = await storeAttachment(bytes, img.mime, item.name)
              saved = { id: r.id, mime: r.mime || img.mime, size: r.size || bytes.length, width: img.width, height: img.height }
            } else if (item.kind === 'pdf') {
              // Read first: a locked or broken PDF is refused before anything is saved.
              const bytes = new Uint8Array(await file.arrayBuffer())
              const pdf = await readPdf(bytes)
              const r = await storeAttachment(bytes, 'application/pdf', item.name)
              keepPdf(r.id, pdf)
              const scans = pdf.pages.filter((p) => p.picture).length
              const chars = pdf.pages.reduce((n, p) => n + p.text.length, 0)
              saved = { id: r.id, mime: 'application/pdf', size: r.size || bytes.length, pages: pdf.total, chars, ...(scans ? { scans } : {}) }
            } else {
              const content = await readTextFile(file)
              const bytes = new TextEncoder().encode(content)
              const r = await storeAttachment(bytes, 'text/plain', item.name)
              saved = { id: r.id, mime: 'text/plain', size: r.size || bytes.length }
            }
            if (dropped.current.has(item.key)) {
              dropped.current.delete(item.key)
              removeAttachments([saved.id!])
              return
            }
            patch(item.key, { ...saved, status: 'ready' })
          } catch (e) {
            dropped.current.delete(item.key)
            onError(`Couldn't attach ${item.name}: ${(e as Error).message}`)
            forget(item.key)
          } finally {
            jobs.current.delete(item.key)
          }
        })()
        jobs.current.set(item.key, job)
      })
    },
    [onError],
  )

  const remove = useCallback((key: string) => {
    const item = itemsRef.current.find((a) => a.key === key)
    if (!item) return
    if (item.status === 'saving') dropped.current.add(key)
    else if (item.id) removeAttachments([item.id])
    forget(key)
  }, [])

  /** Resolves once every save in progress has finished (or failed). */
  const settled = useCallback(async () => {
    while (jobs.current.size) await Promise.all([...jobs.current.values()])
  }, [])

  /** The saved attachments, for sending; the composer is cleared. */
  const take = useCallback((): Attachment[] => {
    const ready = itemsRef.current.filter((a) => a.status === 'ready' && a.id)
    for (const a of itemsRef.current) if (a.preview) URL.revokeObjectURL(a.preview)
    itemsRef.current = []
    setItems([])
    return ready.map((a) => ({
      id: a.id!,
      kind: a.kind,
      name: a.name,
      mime: a.mime,
      size: a.size,
      ...(a.width && a.height ? { width: a.width, height: a.height } : {}),
      ...(a.kind === 'pdf' ? { pages: a.pages, chars: a.chars, ...(a.scans ? { scans: a.scans } : {}) } : {}),
    }))
  }, [])

  return { items, itemsRef, add, remove, settled, take }
}
