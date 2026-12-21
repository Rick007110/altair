import { memo, useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Brain, ChevronDown, Hand, Info, Repeat, RotateCcw, Scissors, Zap, type LucideIcon } from 'lucide-react'
import type { Msg, ToolRun } from '../lib/types'
import { splitThink } from '../lib/api'
import { prettyModel } from '../lib/storage'
import { Markdown } from './Markdown'
import { Orb } from './Orb'
import { ToolCard } from './ToolCard'
import { ReplyChanges } from './Changes'
import { CopyButton, CountUp } from './bits'
import { skillLook } from '../lib/skillGallery'
import { findSkill, getSkills } from '../lib/skills'
import { MessageAttachments } from './Attachments'
import { MessagePicks } from './canvas/Picks'
import { RecordingPlayer } from './canvas/RecordingPlayer'
import { AutoFixCard, PreviewCheckNote } from './AutoFix'
import { BeforeAfter } from './BeforeAfter'
import { ErrorExtras } from './ErrorExtras'
import { ReplyUsage } from './Usage'
import { SpeakButton } from './Speak'
import { BranchButton, EditButton, MessageEditor, SummaryNote, type MessageActions } from './MessageActions'
import './skills/skillMenu.css'

const spring = { type: 'spring', stiffness: 380, damping: 30 } as const

/** The skill picked with "/" for a message, above its bubble. */
function SkillTag({ name }: { name: string }) {
  const look = skillLook(findSkill(getSkills(), name) ?? { name, source: 'written' })
  const Icon = look.icon
  return (
    <span className="msg-skill" style={{ '--tone': look.accent } as React.CSSProperties} title={`Sent with the skill “${name}”`}>
      <Icon size={12} />
      {name}
    </span>
  )
}

interface Props {
  msg: Msg
  streaming: boolean
  isLast: boolean
  onRegenerate?: () => void
  /** Draw diagrams, charts and widgets; off shows their blocks as plain code. */
  visuals?: boolean
  /** The preview is being checked after this reply. */
  checking?: boolean
  /** Asks the model to fix the errors the check found. */
  onFix?: () => void
  /** Editing, branching and the chat's summary. */
  actions: MessageActions
  /** A reply is running (in any chat). */
  busy: boolean
  /** What the reply is doing before it writes ("Summarizing earlier messages…"). */
  status?: string
}

export const Message = memo(function Message({ msg, streaming, isLast, onRegenerate, visuals = true, checking = false, onFix, actions, busy, status }: Props) {
  // Only messages created just now fly in; history appears instantly.
  const [fresh] = useState(() => Date.now() - msg.createdAt < 4000)
  const [editing, setEditing] = useState(false)

  if (msg.role === 'user') {
    return (
      <motion.div
        className="msg msg--user"
        initial={fresh ? { opacity: 0, y: 18, scale: 0.94, filter: 'blur(6px)' } : false}
        animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
        transition={spring}
        style={{ transformOrigin: 'bottom right' }}
      >
        {msg.skill && <SkillTag name={msg.skill} />}
        {msg.attachments?.length ? <MessageAttachments msgId={msg.id} items={msg.attachments} /> : null}
        {msg.picks?.length ? <MessagePicks msgId={msg.id} picks={msg.picks} /> : null}
        {msg.recording ? <RecordingPlayer msgId={msg.id} rec={msg.recording} /> : null}
        {msg.auto === 'fix' ? <AutoFixCard check={msg.check} content={msg.content} /> : null}
        {editing ? (
          <MessageEditor msg={msg} busy={busy} actions={actions} onClose={() => setEditing(false)} />
        ) : (
          <>
            {msg.content && !msg.auto && <div className="bubble">{msg.content}</div>}
            <div className="msg__actions msg__actions--user">
              {msg.content && !msg.auto && <CopyButton text={msg.content} />}
              {!msg.auto && <EditButton busy={busy} onClick={() => setEditing(true)} />}
              <BranchButton msgId={msg.id} actions={actions} />
            </div>
          </>
        )}
      </motion.div>
    )
  }

  const rounds = msg.rounds ?? []
  // A card is waiting on the user, not on the model.
  const waiting = rounds.some((r) => r.tools.some((t) => t.status === 'waiting'))
  const inline = splitThink(msg.content)
  const reasoning = (msg.reasoning ?? '') + inline.think
  const answer = inline.answer
  const reasoningLive = streaming && !answer && (inline.thinking || Boolean(msg.reasoning))
  const toolsBusy = rounds.some((r) => r.tools.some((t) => t.status === 'running'))
  const pending = streaming && !answer && !reasoning && !toolsBusy
  const orbState = pending || reasoningLive || toolsBusy ? 'thinking' : streaming ? 'streaming' : 'idle'
  // Ended after its tools because a queued message went in: complete, though it has no answer.
  const settled = Boolean(answer || msg.stats || msg.stopped || msg.stop === 'queued')
  // The round whose tool calls the model is still writing.
  const writingRound = streaming && rounds.length && rounds[rounds.length - 1].tools.some((t) => t.streaming) ? rounds.length - 1 : -1

  return (
    <motion.div
      className="msg msg--assistant"
      initial={fresh ? { opacity: 0, y: 14 } : false}
      animate={{ opacity: 1, y: 0 }}
      transition={spring}
    >
      <div className="msg__avatar">
        <Orb size={30} state={orbState} />
      </div>
      <div className="msg__body">
        <div className="msg__meta">
          <span className="msg__model">{prettyModel(msg.model ?? 'assistant')}</span>
        </div>

        {/*
          One segment per model turn: its thinking, its text, then its tool cards. A turn keeps
          the same key when its text moves from the answer into a round, so nothing remounts.
        */}
        {rounds.map((r, i) => (
          <Segment key={i} content={r.content} reasoning={r.reasoning} thinkMs={r.thinkMs} tools={r.tools} live={i === writingRound} cardsAnimate={streaming} visuals={visuals} />
        ))}
        <Segment key={rounds.length} content={msg.content} reasoning={msg.reasoning} thinkMs={msg.thinkMs} live={streaming} cardsAnimate={false} visuals={visuals} />

        <AnimatePresence initial={false}>
          {pending && (
            <motion.div
              key="pending"
              className="pending"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
            >
              <span className="dots">
                <i />
                <i />
                <i />
              </span>
              <span className="shimmer-text">{status ?? (waiting ? 'Waiting for your OK…' : rounds.length ? 'Reading the results…' : 'Thinking…')}</span>
            </motion.div>
          )}
        </AnimatePresence>

        {msg.stopped && <div className="note">Stopped by you</div>}

        <ReplyNotes msg={msg} streaming={streaming} />

        {!streaming && msg.checkpoint ? <ReplyChanges msg={msg} /> : null}
        {!streaming && msg.compare ? <BeforeAfter pair={msg.compare} /> : null}
        {!streaming ? <PreviewCheckNote check={msg.check} checking={checking} onFix={onFix} /> : null}

        {msg.error && (
          <motion.div className="error-card" initial={{ opacity: 0, x: -8 }} animate={{ opacity: 1, x: [-8, 6, -4, 2, 0] }} transition={{ duration: 0.45 }}>
            <strong>Something went wrong.</strong>
            <span>{msg.error}</span>
            <ErrorExtras msg={msg} onRegenerate={onRegenerate} />
          </motion.div>
        )}

        <AnimatePresence>
          {!streaming && settled && !msg.error && (
            <motion.div
              className="msg__actions"
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.1, ...spring }}
            >
              {answer && <CopyButton text={answer} />}
              {answer && <SpeakButton id={msg.id} text={answer} />}
              <BranchButton msgId={msg.id} actions={actions} />
              {isLast && onRegenerate && (
                <button className="icon-btn icon-btn--spin" onClick={onRegenerate} aria-label="Regenerate" title="Regenerate">
                  <RotateCcw size={15} />
                </button>
              )}
              {msg.stats && (
                <span className="stat" title={`${msg.stats.tokens} tokens in ${(msg.stats.ms / 1000).toFixed(2)} s`}>
                  <Zap size={13} />
                  <span className="stat__num">
                    <CountUp value={msg.stats.tps} />
                  </span>
                  tok/s
                  <span className="stat__sep">·</span>
                  {(msg.stats.ms / 1000).toFixed(2)} s
                </span>
              )}
              {msg.stats?.ttft !== undefined && msg.stats.ttft > 300 && (
                <span className="stat-ttft" title="How long the model read the conversation before it wrote anything">
                  · {(msg.stats.ttft / 1000).toFixed(1)} s to first word
                </span>
              )}
              {msg.usage && <ReplyUsage usage={msg.usage} model={msg.model ?? ''} />}
              {msg.summarized ? <SummaryNote count={msg.summarized} actions={actions} /> : null}
              {msg.trimmed ? (
                <span className="stat stat--muted" title="Your plan limits tokens per minute, so the oldest messages weren't sent with this one.">
                  {msg.trimmed} older {msg.trimmed === 1 ? 'message' : 'messages'} left out
                </span>
              ) : null}
            </motion.div>
          )}
        </AnimatePresence>
        {/* A reply without the row above (an error) can still be branched from. */}
        {!streaming && (msg.error || !settled) && (
          <div className="msg__actions">
            <BranchButton msgId={msg.id} actions={actions} />
          </div>
        )}
      </div>
    </motion.div>
  )
})

interface SegmentProps {
  content: string
  reasoning?: string
  thinkMs?: number
  tools?: ToolRun[]
  /** This turn is still arriving. */
  live: boolean
  /** Cards that mount now fly in (they belong to a reply in progress). */
  cardsAnimate: boolean
  visuals: boolean
}

/** One model turn: thinking, text, then the tools it called. */
function Segment({ content, reasoning, thinkMs, tools, live, cardsAnimate, visuals }: SegmentProps) {
  const inline = splitThink(content)
  const thought = (reasoning ?? '') + inline.think
  const answer = inline.answer
  const thinkingLive = live && !answer && !tools?.length && (inline.thinking || Boolean(reasoning))
  return (
    <>
      {thought && <Thinking text={thought} live={thinkingLive} ms={thinkMs} step={Boolean(tools?.length)} />}
      {answer && <Markdown text={answer} streaming={live} visuals={visuals} />}
      {tools?.length ? (
        <div className="tool-stack">
          <AnimatePresence initial={false}>
            {tools.map((t, i) => (
              <ToolCard key={i} run={t} index={i} animateIn={cardsAnimate} />
            ))}
          </AnimatePresence>
        </div>
      ) : null}
    </>
  )
}

type Note = { key: string; icon: LucideIcon; text: string; tone?: 'warn' }

/** Why a reply looks the way it does: refused, cut off, or answered by a fallback model. */
function notesFor(msg: Msg, streaming: boolean): Note[] {
  const notes: Note[] = []
  if (msg.notice) notes.push({ key: 'notice', icon: Info, text: msg.notice })
  if (streaming || msg.error) return notes
  if (msg.stop === 'refusal') notes.push({ key: 'refusal', icon: Hand, text: 'Claude declined to answer this.', tone: 'warn' })
  if (msg.stop === 'max_tokens' || msg.stop === 'length')
    notes.push({ key: 'cut', icon: Scissors, text: 'The reply hit its length limit and was cut off.', tone: 'warn' })
  if (msg.stop === 'tool_rounds') notes.push({ key: 'rounds', icon: Repeat, text: 'Stopped after 10 rounds of tool use.', tone: 'warn' })
  return notes
}

function ReplyNotes({ msg, streaming }: { msg: Msg; streaming: boolean }) {
  const notes = notesFor(msg, streaming)
  return (
    // initial={false}: notes on saved messages are just there; only new ones fly in.
    <AnimatePresence initial={false}>
      {notes.map((n, i) => (
        <motion.div
          key={n.key}
          className={`reply-note ${n.tone === 'warn' ? 'reply-note--warn' : ''}`}
          role="note"
          initial={{ opacity: 0, y: 8, scale: 0.94, filter: 'blur(8px)' }}
          animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
          exit={{ opacity: 0, scale: 0.96, filter: 'blur(6px)', transition: { duration: 0.15 } }}
          transition={{ type: 'spring', stiffness: 420, damping: 30, delay: 0.08 + i * 0.07 }}
        >
          <motion.span
            className="reply-note__icon"
            initial={{ rotate: -25, scale: 0.4 }}
            animate={{ rotate: 0, scale: 1 }}
            transition={{ type: 'spring', stiffness: 500, damping: 14, delay: 0.16 + i * 0.07 }}
          >
            <n.icon size={13} />
          </motion.span>
          <span className="reply-note__text">{n.text}</span>
        </motion.div>
      ))}
    </AnimatePresence>
  )
}

/** `step`: the thinking of a tool round, drawn lighter so the cards stand out. */
function Thinking({ text, live, ms, step }: { text: string; live: boolean; ms?: number; step?: boolean }) {
  const [open, setOpen] = useState(false)
  const [elapsed, setElapsed] = useState(0)

  useEffect(() => {
    if (!live) return
    const start = Date.now()
    const id = window.setInterval(() => setElapsed((Date.now() - start) / 1000), 100)
    return () => window.clearInterval(id)
  }, [live])

  const seconds = live ? elapsed : (ms ?? elapsed * 1000) / 1000

  return (
    <div className={`thinking ${live ? 'thinking--live' : ''} ${step ? 'thinking--step' : ''}`}>
      <button className="thinking__head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <Brain size={15} />
        <span className={live ? 'shimmer-text' : ''}>{live ? 'Thinking' : 'Thought for'}</span>
        <span className="thinking__time">{seconds.toFixed(1)} s</span>
        <motion.span animate={{ rotate: open ? 180 : 0 }} transition={spring} className="thinking__chev">
          <ChevronDown size={15} />
        </motion.span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            className="thinking__body"
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.3, ease: [0.2, 0.8, 0.2, 1] }}
          >
            <div className="thinking__text">{text.trim()}</div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
