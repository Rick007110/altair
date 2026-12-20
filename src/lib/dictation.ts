import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, transcribe } from './api'

/*
 * Speech to text with Groq Whisper. Whisper isn't a live stream, so the mic is
 * recorded in short segments that end at natural pauses. Each segment is
 * transcribed as soon as you pause, so text lands phrase by phrase while you
 * keep talking. Results are delivered in order even if they come back out of order.
 */

export type DictationState = 'idle' | 'starting' | 'listening' | 'finishing'

interface Options {
  /** Called with each new piece of text, in spoken order. */
  onText: (text: string) => void
  /** Recent text, given to Whisper as context so spelling and punctuation stay consistent. */
  getContext: () => string
  onError: (message: string) => void
}

const MODELS = ['whisper-large-v3-turbo', 'whisper-large-v3']
/** End a segment at a pause this long… */
const PAUSE_MS = 650
/** …but only once it's at least this long, to stay well under Groq's requests per minute. */
const MIN_SEGMENT_MS = 2200
/** A long pause always ends the segment. */
const LONG_PAUSE_MS = 1400
const MAX_SEGMENT_MS = 14000
/** Segments with less voice than this are noise and are skipped. */
const MIN_VOICE_MS = 250

/** Phrases Whisper invents on near-silence. */
const HALLUCINATIONS =
  /^(thank you\.?|thanks for watching!?|thank you for watching\.?|bedankt voor het kijken\.?|ondertiteling .*|subtitles by .*|\.+|you)$/i

export const dictationSupported = () =>
  typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined'

/** The best audio format MediaRecorder offers here (webm/opus when it can), or '' for its default. */
export function pickMime() {
  for (const m of ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']) {
    if (MediaRecorder.isTypeSupported(m)) return m
  }
  return ''
}

/** The Whisper models to try, best first (turbo may not be on every account). */
export const WHISPER_MODELS = MODELS

/** Opens the microphone, with the same cleanup the dictation uses. Throws with a friendly message. */
export async function openMic(): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
  } catch (e) {
    throw new Error(micError(e))
  }
}

/** What went wrong opening the microphone, for a toast. */
export function micError(e: unknown) {
  const name = (e as DOMException)?.name
  return name === 'NotAllowedError'
    ? 'Microphone access was blocked. Allow it and try again.'
    : name === 'NotFoundError'
      ? 'No microphone found.'
      : `Could not open the microphone: ${(e as Error)?.message ?? e}`
}

/** A level meter on a stream: call `read()` for the current level (0..1); `close()` when done. */
export function micLevel(stream: MediaStream) {
  const ctx = new AudioContext()
  const source = ctx.createMediaStreamSource(stream)
  const analyser = ctx.createAnalyser()
  analyser.fftSize = 1024
  analyser.smoothingTimeConstant = 0.6
  source.connect(analyser)
  const samples = new Float32Array(analyser.fftSize)
  let level = 0
  return {
    read() {
      analyser.getFloatTimeDomainData(samples)
      let sum = 0
      for (const v of samples) sum += v * v
      level = level * 0.6 + Math.min(1, Math.sqrt(sum / samples.length) * 9) * 0.4
      return level
    },
    close() {
      void ctx.close().catch(() => {})
    },
  }
}

/** Whisper invents these on near-silence. */
export const isHallucination = (text: string) => HALLUCINATIONS.test(text.trim())

export function useDictation({ onText, getContext, onError }: Options) {
  const [state, setState] = useState<DictationState>('idle')
  const [pending, setPending] = useState(0)
  /** True while you're talking (debounced), for the little "hearing you" indicator. */
  const [talking, setTalking] = useState(false)
  /** Live mic level 0..1, read every frame by the visuals (no re-renders). */
  const level = useRef(0)
  /** True while the voice detector hears speech. */
  const speaking = useRef(false)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const startedAt = useRef(0)

  const opts = useRef({ onText, getContext, onError })
  opts.current = { onText, getContext, onError }

  const session = useRef<{ stop: () => void } | null>(null)

  // In-order delivery.
  const nextSeq = useRef(0)
  const deliverSeq = useRef(0)
  const results = useRef(new Map<number, string>())
  const model = useRef(0)
  const lastText = useRef('')

  const flush = useCallback(() => {
    while (results.current.has(deliverSeq.current)) {
      const text = results.current.get(deliverSeq.current)!
      results.current.delete(deliverSeq.current)
      deliverSeq.current++
      if (text) opts.current.onText(text)
    }
  }, [])

  const send = useCallback(
    async (blob: Blob) => {
      const seq = nextSeq.current++
      setPending((n) => n + 1)
      let text = ''
      try {
        const context = `${opts.current.getContext()} ${lastText.current}`.trim()
        let result
        for (let attempt = 0; ; attempt++) {
          try {
            result = await transcribe(blob, { model: MODELS[model.current], prompt: context })
            break
          } catch (e) {
            const err = e as ApiError
            // Turbo not on this account: fall back to the full model once.
            if (/model/i.test(err.message) && (err.status === 404 || err.status === 400) && model.current < MODELS.length - 1) {
              model.current++
              continue
            }
            if (err.status === 429 && attempt < 2) {
              await new Promise((r) => setTimeout(r, 2500 * (attempt + 1)))
              continue
            }
            throw e
          }
        }
        const segs = result.segments
        text = segs?.length
          ? segs
              .filter((s) => (s.no_speech_prob ?? 0) < 0.6)
              .map((s) => s.text)
              .join('')
              .trim()
          : result.text.trim()
        if (HALLUCINATIONS.test(text)) text = ''
        if (text) lastText.current = text
      } catch (e) {
        opts.current.onError(`Speech to text failed: ${(e as Error).message}`)
      } finally {
        results.current.set(seq, text)
        flush()
        setPending((n) => n - 1)
      }
    },
    [flush],
  )

  const stop = useCallback(() => {
    session.current?.stop()
  }, [])

  const start = useCallback(async () => {
    if (session.current) return
    setState('starting')
    let stream: MediaStream
    try {
      stream = await openMic()
    } catch (e) {
      setState('idle')
      opts.current.onError((e as Error).message)
      return
    }

    const ctx = new AudioContext()
    const source = ctx.createMediaStreamSource(stream)
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 1024
    analyser.smoothingTimeConstant = 0.6
    source.connect(analyser)
    analyserRef.current = analyser

    const mime = pickMime()
    const samples = new Float32Array(analyser.fftSize)
    let segStart = 0
    let voiceMs = 0
    let lastVoice = 0
    let floor = 0.01
    let running = true
    let timer = 0
    let closeSegment = () => {}
    let wasTalking = false

    /** Each segment gets its own recorder, so every upload is a complete audio file. */
    const openSegment = () => {
      const chunks: Blob[] = []
      const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined)
      let keep = false
      rec.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data)
      }
      rec.onstop = () => {
        if (keep && chunks.length) send(new Blob(chunks, { type: rec.mimeType || mime || 'audio/webm' }))
      }
      rec.start()
      segStart = performance.now()
      voiceMs = 0
      lastVoice = 0
      closeSegment = () => {
        keep = voiceMs >= MIN_VOICE_MS
        if (rec.state !== 'inactive') rec.stop()
      }
    }

    const tick = () => {
      if (!running) return
      analyser.getFloatTimeDomainData(samples)
      let sum = 0
      for (const v of samples) sum += v * v
      const rms = Math.sqrt(sum / samples.length)
      // Track background noise slowly; speech is well above it.
      floor = rms < floor ? floor * 0.9 + rms * 0.1 : floor * 0.995 + rms * 0.005
      const voiced = rms > Math.max(0.012, floor * 2.6)
      const now = performance.now()
      speaking.current = voiced
      level.current = level.current * 0.6 + Math.min(1, rms * 9) * 0.4
      if (voiced) {
        voiceMs += 50
        lastVoice = now
      }

      const isTalking = lastVoice > 0 && now - lastVoice < 450
      if (isTalking !== wasTalking) setTalking((wasTalking = isTalking))

      const length = now - segStart
      const silence = lastVoice ? now - lastVoice : 0
      const shouldCut =
        voiceMs >= MIN_VOICE_MS &&
        ((silence > PAUSE_MS && length > MIN_SEGMENT_MS) || silence > LONG_PAUSE_MS || length > MAX_SEGMENT_MS)
      if (shouldCut) {
        closeSegment()
        openSegment()
      } else if (!voiceMs && length > MAX_SEGMENT_MS) {
        // Nothing said for a while: drop the silent audio and start fresh.
        closeSegment()
        openSegment()
      }
    }

    openSegment()
    timer = window.setInterval(tick, 50)
    startedAt.current = Date.now()
    setState('listening')

    session.current = {
      stop: () => {
        if (!running) return
        running = false
        clearInterval(timer)
        session.current = null
        closeSegment()
        setState('finishing')
        level.current = 0
        speaking.current = false
        setTalking(false)
        // Give the recorder a moment to hand over its last chunk.
        setTimeout(() => {
          stream.getTracks().forEach((t) => t.stop())
          ctx.close().catch(() => {})
          analyserRef.current = null
        }, 300)
      },
    }
  }, [send])

  // "finishing" becomes idle once the last segment is back.
  useEffect(() => {
    if (state === 'finishing' && pending === 0) {
      const t = setTimeout(() => setState((s) => (s === 'finishing' ? 'idle' : s)), 350)
      return () => clearTimeout(t)
    }
  }, [state, pending])

  useEffect(() => () => session.current?.stop(), [])

  return { state, pending, talking, level, speaking, analyser: analyserRef, startedAt, start, stop }
}
