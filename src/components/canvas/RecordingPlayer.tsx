import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type Ref,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion, useMotionValue, useTransform } from 'motion/react'
import { Captions, CaptionsOff, Maximize2, Mic, MousePointerClick, Pause, Play, TriangleAlert, Video, VideoOff, X } from 'lucide-react'
import { useAttachmentUrl } from '../../lib/attachments'
import { clipVideoUrl, clock, discardClip, usePendingClip, type PendingClip } from '../../lib/recording'
import { useCoverPreview } from '../../lib/previewCover'
import type { Recording } from '../../lib/types'
import './recording.css'

/*
 * A screen recording in the chat (docs/CONTRACT-recording.md §1, §3): the chip in the
 * composer, the inline player on a message (custom controls, captions from the transcript,
 * click markers on the timeline) and a big player in a lightbox.
 */

const pop = { type: 'spring', stiffness: 520, damping: 26 } as const
const soft = { type: 'spring', stiffness: 380, damping: 32 } as const

const CC_KEY = 'harness.recording.captions'
const captionsPref = () => localStorage.getItem(CC_KEY) !== '0'
const saveCaptions = (on: boolean) => {
  try {
    localStorage.setItem(CC_KEY, on ? '1' : '0')
  } catch {
    /* storage blocked */
  }
}

const ratioOf = (r: Recording) => {
  const w = r.frameWidth || r.width
  const h = r.frameHeight || r.height
  return w && h ? Math.min(2.4, Math.max(0.45, w / h)) : 16 / 10
}

/* ==========================================================================
   Composer: the clip waiting to be sent
   ========================================================================== */

export function ComposerClip() {
  const clip = usePendingClip()
  const [open, setOpen] = useState(false)
  const opener = useRef<HTMLButtonElement>(null)
  return (
    <>
      <AnimatePresence initial={false}>
        {clip && (
          <motion.div
            key="clip-row"
            className="clip-row-wrap"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={soft}
          >
            <div className="clip-row" role="list" aria-label="Screen recording">
              <AnimatePresence mode="popLayout" initial={false}>
                <ClipChip key={clip.key} clip={clip} opener={opener} onOpen={() => setOpen(true)} />
              </AnimatePresence>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      {createPortal(
        <AnimatePresence>
          {open && clip && (
            <RecordingLightbox
              key="clip-lightbox"
              layoutId={`rec-clip-${clip.key}`}
              rec={clip.rec}
              poster={clip.posterUrl}
              startAt={0}
              onClose={() => {
                setOpen(false)
                requestAnimationFrame(() => opener.current?.focus())
              }}
            />
          )}
        </AnimatePresence>,
        document.body,
      )}
    </>
  )
}

function ClipChip({
  clip,
  opener,
  onOpen,
  ref,
}: {
  clip: PendingClip
  opener: RefObject<HTMLButtonElement | null>
  onOpen: () => void
  ref?: Ref<HTMLDivElement>
}) {
  const { rec, status } = clip
  const busy = status === 'saving' || status === 'transcribing'
  const clicks = rec.clicks?.length ?? 0
  const playable = Boolean(clip.videoUrl)
  const statusText =
    status === 'saving' ? (
      <span className="shimmer-text">Saving…</span>
    ) : status === 'transcribing' ? (
      <span className="shimmer-text">Transcribing…</span>
    ) : status === 'error' ? (
      <span className="rec-chip__err">
        <TriangleAlert size={11} aria-hidden /> Couldn’t prepare it
      </span>
    ) : (
      <>
        {rec.hasVoice ? (rec.transcript ? 'Voice, transcribed' : 'Voice') : 'Silent'}
        {clicks ? ` · ${clicks} click${clicks === 1 ? '' : 's'}` : ''}
      </>
    )
  return (
    <motion.div
      ref={ref}
      layout
      role="listitem"
      className={`rec-chip ${busy ? 'rec-chip--busy' : ''} ${status === 'error' ? 'rec-chip--error' : ''}`}
      initial={{ opacity: 0, scale: 0.5, y: 10 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.5, transition: { duration: 0.16 } }}
      transition={pop}
    >
      <motion.button
        ref={opener}
        type="button"
        className="rec-chip__thumb"
        layoutId={`rec-clip-${clip.key}`}
        onClick={() => playable && onOpen()}
        disabled={!playable}
        aria-label={`Play the screen recording, ${clock(rec.durationMs)}`}
        title={playable ? 'Play' : 'The video is still being made'}
        transition={{ layout: soft }}
      >
        {clip.posterUrl ? <img src={clip.posterUrl} alt="" draggable={false} /> : <Video size={16} aria-hidden />}
        <span className="rec-chip__play" aria-hidden>
          {busy ? <span className="att-spinner rec-chip__spin" /> : <Play size={10} fill="currentColor" strokeWidth={0} />}
        </span>
        <span className="rec-chip__len">{clock(rec.durationMs)}</span>
      </motion.button>
      <span className="rec-chip__text">
        <span className="rec-chip__name">
          {rec.hasVoice ? <Mic size={11} aria-hidden /> : <Video size={11} aria-hidden />}
          Screen recording
        </span>
        <span className="rec-chip__status" aria-live="polite">
          {statusText}
        </span>
      </span>
      <motion.button
        type="button"
        className="rec-chip__x"
        onClick={discardClip}
        aria-label="Remove the screen recording"
        title="Remove"
        whileHover={{ scale: 1.15 }}
        whileTap={{ scale: 0.85 }}
      >
        <X size={11} strokeWidth={3} />
      </motion.button>
    </motion.div>
  )
}

/* ==========================================================================
   In the chat: the inline player
   ========================================================================== */

export function RecordingPlayer({ msgId, rec }: { msgId: string; rec: Recording }) {
  const { url: poster } = useAttachmentUrl(rec.poster || undefined)
  const [big, setBig] = useState<number | null>(null)
  const [resumeAt, setResumeAt] = useState<number | undefined>(undefined)
  const layoutId = `rec-${msgId}`
  return (
    <div className="rec-msg">
      <Player
        rec={rec}
        poster={poster}
        layoutId={layoutId}
        hidden={big !== null}
        seekTo={resumeAt}
        onExpand={(t) => {
          setResumeAt(undefined)
          setBig(t)
        }}
      />
      {createPortal(
        <AnimatePresence>
          {big !== null && (
            <RecordingLightbox
              key="rec-lightbox"
              layoutId={layoutId}
              rec={rec}
              poster={poster}
              startAt={big}
              onClose={(t) => {
                setBig(null)
                setResumeAt(t)
              }}
            />
          )}
        </AnimatePresence>,
        document.body,
      )}
    </div>
  )
}

/* ==========================================================================
   The lightbox: the same player, big
   ========================================================================== */

function RecordingLightbox({ layoutId, rec, poster, startAt, onClose }: { layoutId: string; rec: Recording; poster?: string; startAt: number; onClose: (time: number) => void }) {
  useCoverPreview(true, 300)
  const time = useRef(startAt)
  const closeBtn = useRef<HTMLButtonElement>(null)
  const close = useCallback(() => onClose(time.current), [onClose])

  useEffect(() => {
    closeBtn.current?.focus({ preventScroll: true })
    // Capture phase, so the app's own Esc (stop the reply) doesn't also fire.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      close()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [close])

  const ratio = ratioOf(rec)
  return (
    <motion.div className="lightbox rec-lightbox" role="dialog" aria-modal="true" aria-label="Screen recording" onClick={close}>
      <motion.div className="lightbox__scrim" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.25 }} />
      <div className="rec-lightbox__stage">
        <div className="rec-lightbox__box" style={{ aspectRatio: `${ratio}`, ['--ratio' as string]: ratio }} onClick={(e) => e.stopPropagation()}>
          <Player rec={rec} poster={poster} layoutId={layoutId} big startAt={startAt} autoPlay onTime={(t) => (time.current = t)} />
        </div>
      </div>
      <motion.button
        ref={closeBtn}
        type="button"
        className="lightbox__btn lightbox__close"
        onClick={close}
        aria-label="Close (Esc)"
        title="Close (Esc)"
        initial={{ opacity: 0, scale: 0.6 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.6 }}
        whileHover={{ rotate: 90 }}
        transition={pop}
      >
        <X size={18} />
      </motion.button>
    </motion.div>
  )
}

/* ==========================================================================
   The player
   ========================================================================== */

interface PlayerProps {
  rec: Recording
  poster?: string
  layoutId: string
  /** The lightbox's copy. */
  big?: boolean
  /** Kept in place (for the shared layout) but not shown: the lightbox has it. */
  hidden?: boolean
  startAt?: number
  /** Jump here (ms) when it changes, e.g. where the lightbox left off. */
  seekTo?: number
  autoPlay?: boolean
  onExpand?: (time: number) => void
  onTime?: (time: number) => void
}

type Load = 'none' | 'loading' | 'ready' | 'missing'

function Player({ rec, poster, layoutId, big, hidden, startAt = 0, seekTo, autoPlay, onExpand, onTime }: PlayerProps) {
  const video = useRef<HTMLVideoElement>(null)
  const [src, setSrc] = useState<string | null>(null)
  const [load, setLoad] = useState<Load>('none')
  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(startAt)
  const [cc, setCc] = useState(captionsPref)
  const [scrubbing, setScrubbing] = useState(false)
  const [hover, setHover] = useState<{ ratio: number } | null>(null)
  const duration = Math.max(1, rec.durationMs)
  const progress = useMotionValue(startAt / duration)
  const width = useTransform(progress, (p) => `${Math.min(100, Math.max(0, p * 100))}%`)
  const left = useTransform(progress, (p) => `${Math.min(100, Math.max(0, p * 100))}%`)
  /** Where to go once the video can play. */
  const pendingSeek = useRef<number | null>(startAt > 0 ? startAt : null)
  const wantPlay = useRef(false)
  /** Working out the webm's duration (see onMeta): ignore the events that causes. */
  const fixing = useRef(false)
  const onTimeRef = useRef(onTime)
  onTimeRef.current = onTime
  const ratio = ratioOf(rec)

  const setT = useCallback(
    (ms: number) => {
      const t = Math.min(duration, Math.max(0, ms))
      progress.set(t / duration)
      setTime((prev) => (Math.abs(prev - t) > 90 ? t : prev))
      onTimeRef.current?.(t)
    },
    [duration, progress],
  )

  /** Loads the video (once); resolves with whether it can play. */
  const ensure = useCallback(async () => {
    if (src) return true
    if (load === 'loading' || load === 'missing') return false
    setLoad('loading')
    try {
      const url = await clipVideoUrl(rec.id)
      setSrc(url)
      return true
    } catch {
      setLoad('missing')
      return false
    }
  }, [src, load, rec.id])

  const play = useCallback(async () => {
    wantPlay.current = true
    const ok = await ensure()
    const v = video.current
    if (!ok || !v || !src) return // the video element plays once it's loaded (onCanPlay)
    if (time >= duration - 60) {
      v.currentTime = 0
      setT(0)
    }
    void v.play().catch(() => setPlaying(false))
  }, [ensure, src, time, duration, setT])

  const pause = useCallback(() => {
    wantPlay.current = false
    video.current?.pause()
  }, [])

  const seek = useCallback(
    (ms: number) => {
      setT(ms)
      const v = video.current
      if (v && src && load === 'ready') v.currentTime = Math.min(duration, Math.max(0, ms)) / 1000
      else {
        pendingSeek.current = ms
        void ensure()
      }
    },
    [setT, src, load, duration, ensure],
  )

  useEffect(() => {
    if (autoPlay) void play()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (seekTo !== undefined) seek(seekTo)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seekTo])

  // Off screen in the lightbox: this copy waits.
  useEffect(() => {
    if (hidden) pause()
  }, [hidden, pause])

  // Smooth progress while playing.
  useEffect(() => {
    if (!playing) return
    let frame = 0
    const tick = () => {
      const v = video.current
      if (v && !scrubbing) setT(v.currentTime * 1000)
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [playing, scrubbing, setT])

  const onMeta = () => {
    const v = video.current
    if (!v) return
    // MediaRecorder's webm has no duration: a seek far ahead makes the browser work it out.
    if (Number.isFinite(v.duration)) return
    fixing.current = true
    let timer = 0
    const back = () => {
      v.removeEventListener('durationchange', back)
      window.clearTimeout(timer)
      if (!fixing.current) return
      fixing.current = false
      setLoad('ready')
      v.currentTime = (pendingSeek.current ?? 0) / 1000
      pendingSeek.current = null
      if (wantPlay.current) void v.play().catch(() => setPlaying(false))
    }
    v.addEventListener('durationchange', back)
    timer = window.setTimeout(back, 1500)
    try {
      v.currentTime = 1e7
    } catch {
      back()
    }
  }

  const onCanPlay = () => {
    const v = video.current
    if (!v || fixing.current) return
    if (load !== 'ready') setLoad('ready')
    if (pendingSeek.current !== null) {
      const t = pendingSeek.current
      pendingSeek.current = null
      v.currentTime = t / 1000
    }
    if (wantPlay.current && v.paused) void v.play().catch(() => setPlaying(false))
  }

  /* ---------- the scrubber ---------- */
  const track = useRef<HTMLDivElement>(null)
  const ratioAt = (clientX: number) => {
    const r = track.current?.getBoundingClientRect()
    if (!r || !r.width) return 0
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width))
  }
  const onScrubDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    const el = e.currentTarget
    el.setPointerCapture(e.pointerId)
    el.focus({ preventScroll: true })
    setScrubbing(true)
    const was = !video.current?.paused
    if (was) video.current?.pause()
    seek(ratioAt(e.clientX) * duration)
    const move = (ev: PointerEvent) => seek(ratioAt(ev.clientX) * duration)
    const up = () => {
      el.removeEventListener('pointermove', move)
      el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', up)
      setScrubbing(false)
      if (was) void video.current?.play().catch(() => {})
    }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
  }
  const onScrubKey = (e: ReactKeyboardEvent) => {
    const step = e.shiftKey ? 5000 : 1000
    let to: number | null = null
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') to = time + step
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') to = time - step
    else if (e.key === 'Home') to = 0
    else if (e.key === 'End') to = duration
    if (to === null) return
    e.preventDefault()
    seek(to)
  }

  /** Space / k toggles play on the player itself. */
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.target !== e.currentTarget) return
    if (e.key === ' ' || e.key.toLowerCase() === 'k') {
      e.preventDefault()
      if (playing) pause()
      else void play()
    }
  }

  const segments = rec.segments ?? []
  const seg = segments.find((s) => time / 1000 >= s.start && time / 1000 <= s.end + 0.25)
  const showCaption = cc && seg && (playing || time > 0)
  const clicks = rec.clicks ?? []
  const started = playing || time > 0 || load === 'ready'

  return (
    <motion.div
      layoutId={layoutId}
      className={`rec-player ${big ? 'rec-player--big' : ''} ${playing ? 'rec-player--playing' : ''} ${hidden ? 'rec-player--away' : ''}`}
      style={big ? undefined : { aspectRatio: `${ratio}` }}
      transition={{ layout: { type: 'spring', stiffness: 340, damping: 32 } }}
      tabIndex={big ? undefined : 0}
      onKeyDown={onKey}
      aria-label={`Screen recording, ${clock(duration)}${rec.hasVoice ? ', with voice' : ''}`}
      role="group"
    >
      <div className="rec-player__screen" onClick={() => (playing ? pause() : void play())}>
        {poster && <img className={`rec-player__poster ${started && src ? 'rec-player__poster--off' : ''}`} src={poster} alt="" draggable={false} />}
        {!poster && <div className="rec-player__blank" aria-hidden />}
        {src && (
          <video
            ref={video}
            className="rec-player__video"
            src={src}
            preload="auto"
            playsInline
            onLoadedMetadata={onMeta}
            onCanPlay={onCanPlay}
            onPlay={() => !fixing.current && setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => {
              if (fixing.current) return
              setPlaying(false)
              wantPlay.current = false
              setT(duration)
            }}
          />
        )}

        <AnimatePresence>
          {showCaption && (
            <motion.div key="cap" className="rec-player__caption" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 4 }} transition={soft}>
              <AnimatePresence mode="popLayout" initial={false}>
                <motion.span key={`${seg!.start}`} initial={{ opacity: 0, y: 6, filter: 'blur(4px)' }} animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }} exit={{ opacity: 0, y: -6, filter: 'blur(4px)' }} transition={soft}>
                  {seg!.text}
                </motion.span>
              </AnimatePresence>
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {!playing && load !== 'missing' && (
            <motion.span
              key="big-play"
              className="rec-player__bigplay"
              initial={{ opacity: 0, scale: 0.6 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 1.3, transition: { duration: 0.18 } }}
              transition={pop}
              aria-hidden
            >
              {load === 'loading' ? <span className="att-spinner" /> : <Play size={big ? 26 : 20} fill="currentColor" strokeWidth={0} />}
            </motion.span>
          )}
        </AnimatePresence>

        {load === 'missing' && (
          <div className="rec-player__missing" role="note">
            <VideoOff size={18} aria-hidden />
            <span>The video is no longer available</span>
          </div>
        )}
      </div>

      <div className="rec-player__bar" onClick={(e) => e.stopPropagation()}>
        <motion.button
          type="button"
          className="rec-player__btn"
          onClick={() => (playing ? pause() : void play())}
          disabled={load === 'missing'}
          aria-label={playing ? 'Pause' : 'Play'}
          title={playing ? 'Pause (Space)' : 'Play (Space)'}
          whileTap={{ scale: 0.85 }}
        >
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span key={playing ? 'pause' : 'play'} initial={{ scale: 0.4, opacity: 0, rotate: -30 }} animate={{ scale: 1, opacity: 1, rotate: 0 }} exit={{ scale: 0.4, opacity: 0 }} transition={pop} style={{ display: 'grid' }}>
              {playing ? <Pause size={14} fill="currentColor" strokeWidth={0} /> : <Play size={14} fill="currentColor" strokeWidth={0} />}
            </motion.span>
          </AnimatePresence>
        </motion.button>

        <div
          ref={track}
          className={`rec-player__track ${scrubbing ? 'rec-player__track--drag' : ''}`}
          role="slider"
          tabIndex={0}
          aria-label="Seek"
          aria-valuemin={0}
          aria-valuemax={Math.round(duration / 1000)}
          aria-valuenow={Math.round(time / 1000)}
          aria-valuetext={`${clock(time)} of ${clock(duration)}`}
          onPointerDown={onScrubDown}
          onKeyDown={onScrubKey}
          onPointerMove={(e) => setHover({ ratio: ratioAt(e.clientX) })}
          onPointerLeave={() => setHover(null)}
        >
          <span className="rec-player__rail" />
          {segments.map((s, i) => (
            <span key={i} className="rec-player__speech" style={{ left: `${((s.start * 1000) / duration) * 100}%`, width: `${(((s.end - s.start) * 1000) / duration) * 100}%` }} />
          ))}
          <motion.span className="rec-player__fill" style={{ width }} />
          {clicks.map((c, i) => (
            <button
              key={i}
              type="button"
              tabIndex={-1}
              className={`rec-player__mark ${Math.abs(c.ms - time) < 400 ? 'rec-player__mark--now' : ''}`}
              style={{ left: `${(c.ms / duration) * 100}%` }}
              title={`${clock(c.ms)} · click ${c.label}`}
              aria-label={`Click at ${clock(c.ms)}: ${c.label}`}
              onPointerDown={(e) => {
                e.stopPropagation()
                seek(Math.max(0, c.ms - 400))
              }}
            />
          ))}
          <motion.span className="rec-player__knob" style={{ left }} />
          <AnimatePresence>
            {hover && !scrubbing && (
              <motion.span
                key="tip"
                className="rec-player__tip"
                style={{ left: `${hover.ratio * 100}%` }}
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 4 }}
                transition={{ duration: 0.12 }}
              >
                {clock(hover.ratio * duration)}
              </motion.span>
            )}
          </AnimatePresence>
        </div>

        <span className="rec-player__time">
          {clock(time)} <span>/ {clock(duration)}</span>
        </span>

        {clicks.length > 0 && !big && (
          <span className="rec-player__clicks" title={`${clicks.length} click${clicks.length === 1 ? '' : 's'}: the dots on the timeline`}>
            <MousePointerClick size={12} aria-hidden />
            {clicks.length}
          </span>
        )}
        {rec.hasVoice && (
          <span className="rec-player__voice" title="Recorded with voice">
            <Mic size={12} aria-hidden />
          </span>
        )}
        {segments.length > 0 && (
          <motion.button
            type="button"
            className={`rec-player__btn ${cc ? 'rec-player__btn--on' : ''}`}
            onClick={() =>
              setCc((on) => {
                saveCaptions(!on)
                return !on
              })
            }
            aria-pressed={cc}
            aria-label="Captions"
            title={cc ? 'Hide captions' : 'Show captions'}
            whileTap={{ scale: 0.85 }}
          >
            {cc ? <Captions size={15} /> : <CaptionsOff size={15} />}
          </motion.button>
        )}
        {onExpand && (
          <motion.button
            type="button"
            className="rec-player__btn"
            onClick={() => onExpand(time)}
            aria-label="Full size"
            title="Full size"
            whileTap={{ scale: 0.85 }}
            whileHover={{ scale: 1.1 }}
          >
            <Maximize2 size={14} />
          </motion.button>
        )}
      </div>
    </motion.div>
  )
}
