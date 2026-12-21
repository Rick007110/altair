import { useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArchiveRestore, Blocks, CircleCheck, Download, MessagesSquare, Settings2, Sparkles, TriangleAlert } from 'lucide-react'
import { mergePrompts, mergeSkills, openBackup, planChats, restoreBackup, saveBackup, type OpenBackup, type RestoreHost } from '../lib/backup'
import { formatBytes } from '../lib/attachments'
import { getSkills } from '../lib/skills'
import { Card, Row, Switch } from './SettingsPanel'
import './chats.css'

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const and = (parts: string[]) => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`)

const grow = {
  initial: { height: 0, opacity: 0 },
  animate: { height: 'auto', opacity: 1 },
  exit: { height: 0, opacity: 0 },
  transition: { type: 'spring', stiffness: 300, damping: 34 },
} as const

/** Settings, Data: save everything to one file, and restore from one after seeing what's in it. */
export function BackupCard({ host, busy: replying }: { host: RestoreHost; busy: boolean }) {
  const [work, setWork] = useState<'' | 'save' | 'open' | 'restore'>('')
  const [file, setFile] = useState<OpenBackup | null>(null)
  const [message, setMessage] = useState<{ text: string; bad?: boolean } | null>(null)
  const busy = Boolean(work) || replying

  const during = async (kind: typeof work, job: () => Promise<void>) => {
    if (busy) return
    setWork(kind)
    setMessage(null)
    try {
      await job()
    } catch (e) {
      setMessage({ text: (e as Error).message || String(e), bad: true })
    } finally {
      setWork('')
    }
  }

  const save = () =>
    during('save', async () => {
      const saved = await saveBackup(host.chats(), host.settings())
      if (!saved) return
      const missing = saved.missing ? ` ${count(saved.missing, 'file')} a chat mentions ${saved.missing === 1 ? 'was' : 'were'} no longer on this PC.` : ''
      setMessage({ text: `Saved to ${saved.path} (${formatBytes(saved.bytes)}).${missing}` })
    })

  const open = () =>
    during('open', async () => {
      const opened = await openBackup()
      if (opened) setFile(opened)
    })

  const restore = (opened: OpenBackup, take: { settings: boolean; servers: boolean }) =>
    during('restore', async () => {
      const done = await restoreBackup(opened, take, host)
      setFile(null)
      const servers = done.servers.length ? ` ${count(done.servers.length, 'MCP server')} added, switched off: check ${done.servers.length === 1 ? 'it' : 'them'} under MCP servers.` : ''
      setMessage({ text: `${done.chats ? `Restored ${count(done.chats, 'chat')}.` : 'Restored. No new chats in it.'}${servers}` })
    })

  return (
    <Card
      title="Backup and restore"
      help="One file with all your chats, their attachments and recordings, your settings, skills and saved prompts. API keys and undo history aren’t in it."
    >
      <div className="backup__buttons">
        <button type="button" className="pill-btn" onClick={save} disabled={busy}>
          <Download size={14} aria-hidden /> {work === 'save' ? 'Saving…' : 'Save a backup…'}
        </button>
        <button type="button" className="pill-btn" onClick={open} disabled={busy}>
          <ArchiveRestore size={14} aria-hidden /> {work === 'open' ? 'Opening…' : 'Restore from a backup…'}
        </button>
      </div>
      <div aria-live="polite">
        <AnimatePresence initial={false}>
          {(message || replying) && (
            <motion.div key={message?.text ?? 'wait'} className="backup__clip" {...grow}>
              <p className={`backup__message ${message?.bad ? 'backup__message--bad' : ''}`}>
                {message && !message.bad ? <CircleCheck size={15} aria-hidden /> : <TriangleAlert size={15} aria-hidden />}
                <span>{message?.text ?? 'Wait for the reply to finish first.'}</span>
              </p>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
      <AnimatePresence initial={false}>
        {file && (
          <motion.div key={file.token} className="backup__clip" {...grow}>
            <Contents file={file} host={host} busy={busy} restoring={work === 'restore'} onCancel={() => setFile(null)} onRestore={(take) => restore(file, take)} />
          </motion.div>
        )}
      </AnimatePresence>
    </Card>
  )
}

interface ContentsProps {
  file: OpenBackup
  host: RestoreHost
  busy: boolean
  restoring: boolean
  onCancel: () => void
  onRestore: (take: { settings: boolean; servers: boolean }) => void
}

/** What's in the file and what restoring it would do. */
function Contents({ file, host, busy, restoring, onCancel, onRestore }: ContentsProps) {
  const plan = useMemo(() => {
    const current = host.chats()
    return { chats: planChats(current, file.chats), skills: mergeSkills(getSkills(), file.skills).changed, prompts: mergePrompts(file.prompts).changed, empty: !current.length && !host.settings().systemPrompt.trim() }
  }, [file, host])
  // On a fresh Altair the settings come along; otherwise yours stay unless you ask.
  const [settings, setSettings] = useState(plan.empty && Boolean(file.settings))
  const [servers, setServers] = useState(false)
  const newServers = file.servers.filter((s) => !s.known).map((s) => s.name)
  const { added, newer, kept } = plan.chats

  const chatLine = [
    added.length ? `${added.length} new` : '',
    newer.length ? `${newer.length} newer than yours, which ${newer.length === 1 ? 'it replaces' : 'they replace'}` : '',
    kept ? `${kept} you already have` : '',
  ].filter(Boolean)
  const extras = [file.attachments ? count(file.attachments, 'attachment') : '', file.recordings ? count(file.recordings, 'recording') : ''].filter(Boolean)
  const lists = [plan.skills ? count(plan.skills, 'skill') : '', plan.prompts ? count(plan.prompts, 'saved prompt') : ''].filter(Boolean)
  const nothing = !added.length && !newer.length && !lists.length && !settings && !(servers && newServers.length)

  return (
    <div className="backup__file" role="group" aria-label="Contents of the backup">
      <div className="backup__name">{file.name}</div>
      <p className="backup__sub">
        {file.createdAt > 0 ? `Made ${new Date(file.createdAt).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}` : 'No date'}
        {file.app ? ` with Altair ${file.app}` : ''} · {formatBytes(file.bytes)}
      </p>
      <Row
        icon={MessagesSquare}
        title={count(file.chats.length, 'chat')}
        help={
          <>
            {chatLine.length ? `${and(chatLine)}.` : 'No chats in this file.'}
            {extras.length ? ` With ${and(extras)}.` : ''}
            {file.damaged ? ` ${count(file.damaged, 'chat')} can’t be read and will be skipped.` : ''}
          </>
        }
      >
        {null}
      </Row>
      {(file.skills.length > 0 || file.prompts.length > 0) && (
        <Row icon={Sparkles} title="Skills and saved prompts" help={lists.length ? `${and(lists)} to add or update. Yours stay.` : 'You already have all of them.'}>
          {null}
        </Row>
      )}
      {file.settings && (
        <Row icon={Settings2} title="Settings and custom instructions" help="Replaces your current settings. “Ask before changes” stays on if you have it on.">
          <Switch on={settings} label="Restore settings and custom instructions" onToggle={() => setSettings((s) => !s)} />
        </Row>
      )}
      {newServers.length > 0 && (
        <Row icon={Blocks} title={count(newServers.length, 'MCP server')} help={`${and(newServers)}. Added switched off and without keys. A server runs a program on this PC, so only turn on ones you know.`}>
          <Switch on={servers} label="Restore MCP servers" onToggle={() => setServers((s) => !s)} />
        </Row>
      )}
      <div className="backup__buttons">
        <button type="button" className="pill-btn" onClick={onCancel} disabled={restoring}>
          Cancel
        </button>
        <button type="button" className="pill-btn backup__go" disabled={busy || nothing} onClick={() => onRestore({ settings, servers })}>
          <ArchiveRestore size={14} aria-hidden /> {restoring ? 'Restoring…' : nothing ? 'Nothing to restore' : 'Restore'}
        </button>
      </div>
    </div>
  )
}
