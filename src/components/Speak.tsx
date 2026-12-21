import { useEffect, useMemo } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Square, Volume2 } from 'lucide-react'
import { speak, speakable, stopSpeaking, useSpeaking, useSpeechProblem, useVoices } from '../lib/speech'
import './speak.css'

/** Reads a reply aloud, and stops it. Leaving the chat (or deleting it) stops it too. */
export function SpeakButton({ id, text }: { id: string; text: string }) {
  const on = useSpeaking() === id
  const problem = useSpeechProblem(id)
  const readable = useMemo(() => Boolean(speakable(text)), [text])
  useEffect(() => () => stopSpeaking(id), [id])
  if (!readable) return null
  const label = on ? 'Stop reading aloud' : 'Read aloud'
  return (
    <>
      <button type="button" className={`icon-btn ${on ? 'speak--on' : ''}`} onClick={() => (on ? stopSpeaking(id) : speak(id, text))} aria-label={label} title={label}>
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.span
            key={on ? 'stop' : 'read'}
            className="icon-swap"
            initial={{ scale: 0.3, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.3, opacity: 0 }}
            transition={{ type: 'spring', stiffness: 500, damping: 25 }}
          >
            {on ? <Square size={13} fill="currentColor" /> : <Volume2 size={16} />}
          </motion.span>
        </AnimatePresence>
      </button>
      {problem && (
        <span className="speak__problem" role="alert">
          {problem}
        </span>
      )}
    </>
  )
}

const LANGS = typeof Intl.DisplayNames === 'function' ? new Intl.DisplayNames('en', { type: 'language' }) : undefined
const langName = (code: string) => {
  try {
    return LANGS?.of(code.replace('_', '-')) ?? code
  } catch {
    return code
  }
}

/** The voices Windows has, by language. */
export function VoiceSelect({ value, onChange }: { value: string; onChange: (voice: string) => void }) {
  const voices = useVoices()
  const gone = value && !voices.some((v) => v.voiceURI === value)
  return (
    <select className="voice-select" aria-label="Voice" value={gone ? '' : value} onChange={(e) => onChange(e.target.value)}>
      <option value="">Automatic</option>
      {voices.map((v) => (
        <option key={v.voiceURI} value={v.voiceURI}>
          {v.name.replace(/^Microsoft /, '').replace(/ - .*$/, '')} · {langName(v.lang)}
        </option>
      ))}
    </select>
  )
}

/** What's missing, if anything: no voices at all, or none for Dutch or English. */
export function VoiceHint() {
  const voices = useVoices()
  const missing = (['nl', 'en'] as const).filter((l) => !voices.some((v) => v.lang.toLowerCase().startsWith(l))).map((l) => (l === 'nl' ? 'Dutch' : 'English'))
  if (!missing.length) return null
  return (
    <p className="field-help speak__hint">
      Windows has no {missing.join(' or ')} voice yet{voices.length ? `, so ${missing.join(' and ')} answers are read with another voice` : ''}. Add one in Windows Settings, under Time &amp; language, Speech, then restart Altair.
    </p>
  )
}

export function SpeedSlider({ value, onChange }: { value: number; onChange: (rate: number) => void }) {
  return (
    <span className="speed">
      <input
        type="range"
        className="range"
        min={0.5}
        max={2}
        step={0.1}
        value={value}
        aria-label="Reading speed"
        aria-valuetext={`${value.toFixed(1)} times`}
        style={{ '--pct': `${((value - 0.5) / 1.5) * 100}%` } as React.CSSProperties}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="speed__num">{value.toFixed(1)}×</span>
    </span>
  )
}

const SAMPLE = { nl: 'Hallo, zo klinkt deze stem als ik een antwoord voorlees.', en: 'Hello, this is how this voice sounds when I read an answer to you.' }

export function TestVoice({ voice }: { voice: string }) {
  const voices = useVoices()
  const picked = voices.find((v) => v.voiceURI === voice)
  return <SpeakButton id="voice-test" text={picked?.lang.toLowerCase().startsWith('nl') ? SAMPLE.nl : SAMPLE.en} />
}
