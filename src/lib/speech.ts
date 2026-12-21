import { useSyncExternalStore } from 'react'

/*
 * Reads replies aloud with the voices Windows has (`speechSynthesis`): free and offline.
 * One thing speaks at a time, app-wide. The text goes out in short pieces, one after the
 * other, because the engine cuts long ones off.
 */

/** Which text is being read: a message's id, or 'test' for the button in Settings. */
let speaking: string | null = null
let problem: { id: string; text: string } | null = null
let voices: SpeechSynthesisVoice[] = []
let prefs = { voice: '', rate: 1 }
/** Goes up on every start and stop, so pieces of an earlier reading know they're over. */
let turn = 0
/** Kept here: the engine drops the events of an utterance nobody holds on to. */
let current: SpeechSynthesisUtterance | null = null
let watchdog = 0

const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())
const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

const synth = typeof window !== 'undefined' && 'speechSynthesis' in window ? window.speechSynthesis : undefined

// The list arrives a moment after start. Voices that need the internet are left out: they'd
// send the reply to a company to have it read.
const readVoices = () => {
  const next = synth?.getVoices().filter((v) => v.localService) ?? []
  if (next.length === voices.length && next.every((v, i) => v.voiceURI === voices[i].voiceURI)) return
  voices = next
  emit()
}
readVoices()
synth?.addEventListener?.('voiceschanged', readVoices)

export const useVoices = () => useSyncExternalStore(subscribe, () => voices)
export const useSpeaking = () => useSyncExternalStore(subscribe, () => speaking)
export const useSpeechProblem = (id: string) => useSyncExternalStore(subscribe, () => (problem?.id === id ? problem.text : ''))

/** The voice and speed from Settings. */
export function setSpeechPrefs(voice: string, rate: number) {
  prefs = { voice, rate: Math.min(2, Math.max(0.5, rate || 1)) }
}

/* ---------- which language, which voice ---------- */

const WORDS = {
  nl: 'de het een en van ik je jij niet dat die is zijn met voor op te er maar ook als dan wat hoe naar bij uit wordt worden kan kun deze dit om nog wel geen u we heeft hebben meer over aan of door',
  en: 'the a an and of i you not that this is are with for on to it but also if then what how from by out be can these in more about or have has your will would should they we was were there which',
}
const SETS = { nl: new Set(WORDS.nl.split(' ')), en: new Set(WORDS.en.split(' ')) }

/** Dutch or English, by the small words in it; undefined when it's neither or too short to tell. */
export function languageOf(text: string): 'nl' | 'en' | undefined {
  const words = text.toLowerCase().slice(0, 6000).match(/\p{L}+/gu) ?? []
  let nl = 0
  let en = 0
  for (const w of words) {
    if (SETS.nl.has(w)) nl++
    if (SETS.en.has(w)) en++
  }
  if (Math.max(nl, en) < Math.max(1, words.length * 0.08) || nl === en) return undefined
  return nl > en ? 'nl' : 'en'
}

const speaks = (v: SpeechSynthesisVoice, lang: string) => v.lang.toLowerCase().replace('_', '-').startsWith(lang)

/** The picked voice when it speaks the text's language, else one that does, else any. */
export function voiceFor(text: string, list = voices): SpeechSynthesisVoice | undefined {
  const lang = languageOf(text)
  const picked = list.find((v) => v.voiceURI === prefs.voice)
  if (picked && (!lang || speaks(picked, lang))) return picked
  const usual = picked ?? list.find((v) => v.default) ?? list[0]
  if (!lang || (usual && speaks(usual, lang))) return usual
  return list.find((v) => speaks(v, lang)) ?? usual
}

/* ---------- what is read ---------- */

/** The words of a Markdown reply: no code blocks, diagrams, link addresses or symbols. */
export function speakable(markdown: string): string {
  let s = markdown.replace(/\r\n?/g, '\n')
  // Fenced blocks (code, diagrams, charts, widgets), also one that never closed.
  s = s.replace(/^[ \t>]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t>]*\1[`~]*[ \t]*$|(?![\s\S]))/gm, '\n')
  s = s.replace(/\$\$[\s\S]*?\$\$/g, ' ').replace(/\\\[[\s\S]*?\\\]/g, ' ')
  s = s.replace(/<!--[\s\S]*?-->/g, ' ')
  // Pictures are skipped; links keep their words.
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  s = s.replace(/\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/g, '$1').replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
  s = s.replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, '').replace(/\[\^[^\]]+\]/g, '')
  s = s.replace(/<?\bhttps?:\/\/[^\s<>)]*[^\s<>).,;:!?]>?/gi, ' ')
  const lines = s.split('\n').map((line) => {
    let l = line.replace(/^\s*(?:>\s*)+/, '')
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(l) || /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l)) return ''
    // A table row: its cells with a short pause between them.
    if (/^\s*\|.*\|\s*$/.test(l)) l = l.trim().slice(1, -1).split('|').map((c) => c.trim()).filter(Boolean).join(', ')
    l = l
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/\s+#+\s*$/, '')
      .replace(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/, '')
      .replace(/`+([^`]*)`+/g, '$1')
      .replace(/(\*\*\*|\*\*|\*|~~)(?=\S)(.+?)(?<=\S)\1/g, '$2')
      .replace(/(^|[^\p{L}\p{N}])(__|_)(?=\S)(.+?)(?<=\S)\2(?![\p{L}\p{N}])/gu, '$1$3')
      .replace(/<\/?[a-z][^<>]*>/gi, ' ')
      .replace(/\\([\\`*_{}[\]()#+\-.!|])/g, '$1')
      .replace(/[\p{Extended_Pictographic}\u200d\ufe0f\u20e3]/gu, (c) => (/[\d#*©®™]/.test(c) ? c : ''))
      .replace(/\s*(?:→|⇒|->|=>)\s*/g, ', ')
      .replace(/[ \t]+/g, ' ')
      .replace(/ ([.,;:!?])(?=\s|$)/g, '$1')
      .trim()
    // A heading or list item without an end gets one, so the voice pauses.
    return /[\p{L}\p{N}]/u.test(l) ? (/[.!?…:;,]["'”’)]*$/.test(l) ? l : `${l}.`) : ''
  })
  return lines.filter(Boolean).join('\n')
}

const MAX_PIECE = 220

/** Cuts text into pieces the engine reads to the end: whole sentences, at most ~220 characters. */
export function pieces(text: string): string[] {
  const out: string[] = []
  for (const line of text.split('\n')) {
    let piece = ''
    const push = () => {
      if (piece.trim()) out.push(piece.trim())
      piece = ''
    }
    for (const sentence of line.split(/(?<=[.!?…]["'”’)]*)\s+/)) {
      if (piece && piece.length + sentence.length > MAX_PIECE) push()
      let rest = sentence
      while (rest.length > MAX_PIECE) {
        // At a comma when there's a good one, else between words, else anywhere.
        const head = rest.slice(0, MAX_PIECE)
        const comma = Math.max(head.lastIndexOf(', '), head.lastIndexOf('; '), head.lastIndexOf(': '))
        const cut = comma > 80 ? comma + 1 : head.lastIndexOf(' ') > 0 ? head.lastIndexOf(' ') : MAX_PIECE
        out.push(rest.slice(0, cut).trim())
        rest = rest.slice(cut).trim()
      }
      piece = piece ? `${piece} ${rest}` : rest
    }
    push()
  }
  return out
}

/* ---------- start and stop ---------- */

function end(id: string, why = '') {
  turn++
  window.clearTimeout(watchdog)
  current = null
  if (speaking === id) speaking = null
  problem = why ? { id, text: why } : null
  synth?.cancel()
  emit()
}

/** Stops reading; with an `id`, only when that text is the one being read. */
export function stopSpeaking(id?: string) {
  if (speaking && (!id || id === speaking)) end(speaking)
}

/** Reads a Markdown text aloud, in place of whatever was being read. */
export function speak(id: string, markdown: string) {
  if (!synth) return end(id, 'Reading aloud doesn’t work on this PC.')
  readVoices()
  if (!voices.length) return end(id, 'Windows has no voice installed. Add one in Windows Settings, under Time & language, Speech.')
  const text = speakable(markdown)
  const list = pieces(text)
  if (!list.length) return
  if (speaking) end(speaking)
  synth.cancel()
  const mine = ++turn
  const voice = voiceFor(text)
  speaking = id
  problem = null
  emit()

  const say = (i: number) => {
    if (mine !== turn) return
    if (i >= list.length) return end(id)
    const u = new SpeechSynthesisUtterance(list[i])
    current = u
    if (voice) {
      u.voice = voice
      u.lang = voice.lang
    }
    u.rate = prefs.rate
    const watch = (ms: number) => {
      window.clearTimeout(watchdog)
      watchdog = window.setTimeout(() => mine === turn && end(id, 'The Windows voice stopped answering. Try again, or pick another voice in Settings.'), ms)
    }
    u.onstart = () => mine === turn && watch(15_000 + (list[i].length * 200) / prefs.rate)
    u.onend = () => say(i + 1)
    u.onerror = (e) => {
      if (mine === turn) end(id, e.error === 'canceled' || e.error === 'interrupted' ? '' : 'Windows couldn’t read this aloud. Pick another voice in Settings.')
    }
    watch(10_000)
    synth.speak(u)
  }
  say(0)
}

