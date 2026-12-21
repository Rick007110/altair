import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { FileDiff, FilePlus2, FileX, GitCommitHorizontal, LoaderCircle, Redo2, TriangleAlert, Undo2, X } from 'lucide-react'
import type { Chat, Checkpoint, Msg } from '../lib/types'
import {
  changedFiles,
  changedReplies,
  checkpointDiff,
  checkpointIds,
  checkpointInfo,
  checkpointRedo,
  checkpointUndo,
  checkpointsUsage,
  gitCommit,
  gitDiff,
  gitStatus,
  ranCommands,
  suggestCommitMessage,
  type CheckpointInfo,
  type FileDiffText,
  type GitStatus,
  type UndoOutcome,
} from '../lib/changes'
import { lineDiff } from '../lib/diff'
import { useCoverPreview } from '../lib/previewCover'
import { BranchButton, GitSync, NoRepository, useSyncState } from './GitSync'
import { DiffView } from './ToolCard'
import './workspace.css'
import './changes.css'

/*
 * Undo per reply and the Changes drawer (docs/CONTRACT-changes.md §1 and §3): the row under a
 * reply that changed files, its confirm panel, and the drawer next to Processes with every file
 * the chat changed, the diffs, and git.
 */

const spring = { type: 'spring', stiffness: 460, damping: 32 } as const
const fold = {
  initial: { height: 0, opacity: 0 },
  animate: { height: 'auto', opacity: 1 },
  exit: { height: 0, opacity: 0, transition: { duration: 0.18, ease: [0.4, 0, 1, 1] } },
  transition: { type: 'spring', stiffness: 320, damping: 34 },
} as const

/* ---------------------------------------------------------- updates --- */

/*
 * Undo and redo save their state on the message through a window event, so the row, the drawer
 * and App don't have to share module state (which a hot reload would split).
 */
const SAVED = 'altair:checkpoint'
type Saved = { msgId: string; checkpoint: Checkpoint }

/** App hands in its chat setter once; the row and the drawer save undo/redo state through it. */
export function useCheckpointUpdater(setChats: React.Dispatch<React.SetStateAction<Chat[]>>) {
  useEffect(() => {
    const on = (e: Event) => {
      const { msgId, checkpoint } = (e as CustomEvent<Saved>).detail
      setChats((cs) =>
        // By undo point too: a branch of the chat has the same reply under another id.
        cs.map((c) => {
          const hit = (m: Msg) => m.id === msgId || m.checkpoint?.id === checkpoint.id
          return c.messages.some(hit) ? { ...c, messages: c.messages.map((m) => (hit(m) ? { ...m, checkpoint } : m)) } : c
        }),
      )
    }
    window.addEventListener(SAVED, on)
    return () => window.removeEventListener(SAVED, on)
  }, [setChats])
}

/** Saves a reply's undo state; files changed on disk too, so an open drawer looks again. */
function saveCheckpoint(msgId: string, checkpoint: Checkpoint) {
  window.dispatchEvent(new CustomEvent<Saved>(SAVED, { detail: { msgId, checkpoint } }))
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const fileName = (p: string) => p.split('/').pop() || p
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/* -------------------------------------------------------- reply row --- */

/** "Changed 3 files · Undo" under a reply, or "Undone · Redo". */
export function ReplyChanges({ msg }: { msg: Msg }) {
  const cp = msg.checkpoint
  const [panel, setPanel] = useState<null | { mode: 'undo' } | { mode: 'redo'; skipped: UndoOutcome['skipped'] }>(null)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  if (!cp?.files.length) return null

  const redo = async () => {
    setBusy(true)
    setNote('')
    try {
      const r = await checkpointRedo(cp.id)
      if (r.skipped.length) setPanel({ mode: 'redo', skipped: r.skipped })
      saveCheckpoint(msg.id, { ...cp, undone: r.skipped.length > 0 })
    } catch (e) {
      setNote(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="chg-reply">
      <div className={`chg-row ${cp.undone ? 'chg-row--undone' : ''}`}>
        <span className="chg-row__icon" aria-hidden>
          {cp.undone ? <Undo2 size={13} /> : <FileDiff size={13} />}
        </span>
        <span className="chg-row__text" title={cp.files.join('\n')}>
          {cp.undone ? 'Undone' : `Changed ${plural(cp.files.length, 'file')}`}
        </span>
        <span className="chg-row__sep" aria-hidden>
          ·
        </span>
        {cp.undone ? (
          <button type="button" className="chg-row__btn" onClick={redo} disabled={busy}>
            {busy ? <LoaderCircle size={12} className="chg-spin" /> : <Redo2 size={12} />} Redo
          </button>
        ) : (
          <button type="button" className="chg-row__btn" onClick={() => setPanel(panel ? null : { mode: 'undo' })} aria-expanded={panel?.mode === 'undo'}>
            <Undo2 size={12} /> Undo
          </button>
        )}
        {note && <span className="chg-row__note">{note}</span>}
      </div>
      <AnimatePresence initial={false}>
        {panel?.mode === 'undo' && <UndoPanel key="undo" msgId={msg.id} cp={cp} onClose={() => setPanel(null)} />}
        {panel?.mode === 'redo' && <RedoConflicts key="redo" msgId={msg.id} cp={cp} skipped={panel.skipped} onClose={() => setPanel(null)} />}
      </AnimatePresence>
    </div>
  )
}

/** Esc cancels, Enter takes the primary answer (as on the approval card). */
function useConfirmKeys(primary: React.RefObject<HTMLButtonElement | null>, onCancel: () => void, onPrimary: () => void) {
  useEffect(() => {
    const t = window.setTimeout(() => primary.current?.focus({ preventScroll: true }), 120)
    return () => window.clearTimeout(t)
  }, [primary])
  return (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onCancel()
    } else if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
      if (e.target instanceof HTMLButtonElement && e.target !== primary.current) return
      e.preventDefault()
      e.stopPropagation()
      onPrimary()
    }
  }
}

/** "Undo the changes to 3 files from this reply?" with the list, conflicts, and the answers. */
function UndoPanel({ msgId, cp, onClose, compact }: { msgId: string; cp: Checkpoint; onClose: () => void; compact?: boolean }) {
  const [info, setInfo] = useState<CheckpointInfo | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<UndoOutcome | null>(null)
  const primary = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    let live = true
    checkpointInfo(cp.id).then(
      (i) => {
        if (!live) return
        // Already undone (the chat's copy fell behind Rust's record): show it as undone.
        if (i.undone && !cp.undone) {
          saveCheckpoint(msgId, { ...cp, undone: true })
          return onClose()
        }
        setInfo(i)
      },
      (e) => live && setError(errText(e)),
    )
    return () => {
      live = false
    }
  }, [cp.id])

  const files = info?.files ?? cp.files.map((path) => ({ path, existed: true, changedSince: false, deleted: false }))
  const conflicts = files.filter((f) => f.changedSince)
  const others = files.filter((f) => !f.changedSince)

  const run = async (a: { force?: boolean; only?: string[] }) => {
    setBusy(true)
    setError('')
    try {
      const r = await checkpointUndo(cp.id, a)
      if (r.restored.length) saveCheckpoint(msgId, { ...cp, undone: true })
      if (r.skipped.length) setResult(r)
      else onClose()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const primaryAction = () => {
    if (busy || !info) return
    if (result) return onClose()
    if (conflicts.length) {
      if (others.length) void run({ only: others.map((f) => f.path) })
    } else void run({})
  }
  const onKeyDown = useConfirmKeys(primary, onClose, primaryAction)

  const question = result
    ? `Undid ${plural(result.restored.length, 'file')}.`
    : `Undo the changes to ${plural(files.length, 'file')} from this reply?`

  return (
    <motion.div className={`chg-confirm ${compact ? 'chg-confirm--compact' : ''}`} {...fold} onKeyDown={onKeyDown}>
      <div className="chg-confirm__inner" role="group" aria-label={question}>
        <div className="approval__q">
          <Undo2 size={14} strokeWidth={2.3} aria-hidden />
          <span>{question}</span>
        </div>
        {result ? (
          <ul className="chg-files">
            {result.skipped.map((s) => (
              <li key={s.path} className="chg-file chg-file--warn">
                <TriangleAlert size={12} aria-hidden />
                <span className="chg-file__path">{s.path}</span>
                <span className="chg-file__tag">{s.reason}</span>
              </li>
            ))}
          </ul>
        ) : (
          <ul className="chg-files">
            {files.map((f) => (
              <li key={f.path} className={`chg-file ${f.changedSince ? 'chg-file--warn' : ''}`}>
                {f.existed ? <FileDiff size={12} aria-hidden /> : <FilePlus2 size={12} aria-hidden />}
                <span className="chg-file__path" title={f.path}>
                  {f.path}
                </span>
                {f.changedSince ? (
                  <span className="chg-file__tag">{f.deleted ? 'deleted since' : 'changed since'}</span>
                ) : !f.existed ? (
                  <span className="chg-file__tag chg-file__tag--muted">new, will be deleted</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {!result && conflicts.length > 0 && (
          <p className="approval__note chg-confirm__note">
            {conflicts.length === 1 ? '1 file was' : `${conflicts.length} files were`} changed again after this reply. Undo the others, or undo all anyway (that overwrites the later
            changes).
          </p>
        )}
        {error && <p className="chg-confirm__error">{error}</p>}
        <div className="approval__actions">
          {result ? (
            <motion.button ref={primary} type="button" className="approval__btn approval__btn--primary" onClick={onClose} whileTap={{ scale: 0.96 }}>
              Close
            </motion.button>
          ) : conflicts.length ? (
            <>
              <motion.button
                ref={primary}
                type="button"
                className="approval__btn approval__btn--primary"
                disabled={busy || !others.length}
                onClick={() => run({ only: others.map((f) => f.path) })}
                whileTap={{ scale: 0.96 }}
              >
                Undo the others
              </motion.button>
              <motion.button type="button" className="approval__btn approval__btn--deny" disabled={busy} onClick={() => run({ force: true })} whileTap={{ scale: 0.96 }}>
                Undo all anyway
              </motion.button>
            </>
          ) : (
            <motion.button
              ref={primary}
              type="button"
              className="approval__btn approval__btn--primary"
              disabled={busy || !info}
              onClick={() => run({})}
              whileTap={{ scale: 0.96 }}
            >
              {busy ? <LoaderCircle size={13} className="chg-spin" /> : <Undo2 size={13} />} Undo <kbd>Enter</kbd>
            </motion.button>
          )}
          {!result && (
            <motion.button type="button" className="approval__btn" onClick={onClose} whileTap={{ scale: 0.96 }}>
              Cancel <kbd>Esc</kbd>
            </motion.button>
          )}
        </div>
      </div>
    </motion.div>
  )
}

/** Redo found files changed after the undo: say which, and offer "Redo anyway". */
function RedoConflicts({ msgId, cp, skipped, onClose, compact }: { msgId: string; cp: Checkpoint; skipped: UndoOutcome['skipped']; onClose: () => void; compact?: boolean }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const primary = useRef<HTMLButtonElement>(null)
  const onKeyDown = useConfirmKeys(primary, onClose, onClose)

  const force = async () => {
    setBusy(true)
    try {
      const r = await checkpointRedo(cp.id, true)
      saveCheckpoint(msgId, { ...cp, undone: r.skipped.length > 0 })
      if (r.skipped.length) setError(r.skipped.map((s) => `${s.path}: ${s.reason}`).join(' '))
      else onClose()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <motion.div className={`chg-confirm ${compact ? 'chg-confirm--compact' : ''}`} {...fold} onKeyDown={onKeyDown}>
      <div className="chg-confirm__inner" role="group" aria-label="Some files weren't redone">
        <div className="approval__q">
          <Redo2 size={14} strokeWidth={2.3} aria-hidden />
          <span>{skipped.length === 1 ? "1 file wasn't redone" : `${skipped.length} files weren't redone`}: changed after the undo.</span>
        </div>
        <ul className="chg-files">
          {skipped.map((s) => (
            <li key={s.path} className="chg-file chg-file--warn">
              <TriangleAlert size={12} aria-hidden />
              <span className="chg-file__path">{s.path}</span>
              <span className="chg-file__tag">{s.reason}</span>
            </li>
          ))}
        </ul>
        {error && <p className="chg-confirm__error">{error}</p>}
        <div className="approval__actions">
          <motion.button ref={primary} type="button" className="approval__btn approval__btn--primary" onClick={onClose} whileTap={{ scale: 0.96 }}>
            Keep them as they are
          </motion.button>
          <motion.button type="button" className="approval__btn approval__btn--deny" disabled={busy} onClick={force} whileTap={{ scale: 0.96 }}>
            Redo anyway
          </motion.button>
        </div>
      </div>
    </motion.div>
  )
}

/* ------------------------------------------------------------ drawer --- */

/** The Changes button in the top bar (with the number of files), and its drawer. */
export function ChangesButton({ chat, model, streaming = false }: { chat?: Chat | null; model: string; streaming?: boolean }) {
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const messages = chat?.messages
  const files = useMemo(() => (messages ? changedFiles(messages) : []), [messages])
  const live = useMemo(() => {
    const set = new Set<string>()
    for (const m of messages ?? []) if (m.checkpoint && !m.checkpoint.undone) m.checkpoint.files.forEach((f) => set.add(f))
    return set.size
  }, [messages])

  // A git folder has something to show (branches, pull) before the chat changes anything.
  const root = chat?.workspace
  const [repo, setRepo] = useState(false)
  useEffect(() => {
    setRepo(false)
    if (!root) return
    let live = true
    gitStatus(root).then(
      (g) => live && setRepo(g.repo),
      () => {},
    )
    return () => {
      live = false
    }
  }, [root])
  const shown = files.length > 0 || repo

  // Another chat, or nothing to show: the drawer closes.
  useEffect(() => {
    if (!shown) setOpen(false)
  }, [shown])
  useEffect(() => setOpen(false), [chat?.id])

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (!wrap.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [open])

  return (
    <div className="procs chg" ref={wrap}>
      <AnimatePresence initial={false}>
        {shown && (
          <motion.button
            key="btn"
            ref={button}
            type="button"
            className={`procs__btn chg__btn ${open ? 'procs__btn--open' : ''}`}
            onClick={() => setOpen((o) => !o)}
            aria-haspopup="dialog"
            aria-expanded={open}
            title={files.length ? `${plural(files.length, 'file')} changed in this chat` : 'Branches, push and pull'}
            initial={{ opacity: 0, scale: 0.6, filter: 'blur(6px)' }}
            animate={{ opacity: 1, scale: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0, scale: 0.6, filter: 'blur(6px)' }}
            whileTap={{ scale: 0.92 }}
            transition={{ type: 'spring', stiffness: 520, damping: 24 }}
          >
            <FileDiff size={15} strokeWidth={2.2} aria-hidden />
            <span className="procs__label">Changes</span>
            <AnimatePresence mode="popLayout" initial={false}>
              {files.length > 0 && (
                <motion.span key={live} className="procs__count" initial={{ y: 8, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: -8, opacity: 0 }} transition={spring}>
                  {live}
                </motion.span>
              )}
            </AnimatePresence>
          </motion.button>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {open && chat && (
          <ChangesDrawer
            chat={chat}
            model={model}
            streaming={streaming}
            onClose={() => {
              setOpen(false)
              button.current?.focus()
            }}
          />
        )}
      </AnimatePresence>
    </div>
  )
}

type FileStat = { diff: FileDiffText; added: number; removed: number } | { error: string }
const MAX_STATS = 80

function ChangesDrawer({ chat, model, streaming, onClose }: { chat: Chat; model: string; streaming: boolean; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  const replies = useMemo(() => changedReplies(chat.messages), [chat.messages])
  const ids = useMemo(() => checkpointIds(chat.messages), [chat.messages])
  const files = useMemo(() => changedFiles(chat.messages), [chat.messages])
  const commands = useMemo(() => ranCommands(chat.messages), [chat.messages])
  const [stats, setStats] = useState<Record<string, FileStat>>({})
  const [epoch, setEpoch] = useState(0)
  const [openFile, setOpenFile] = useState<string | null>(null)
  const [panel, setPanel] = useState<null | { msgId: string; mode: 'undo' } | { msgId: string; mode: 'redo'; skipped: UndoOutcome['skipped'] }>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [git, setGit] = useState<GitStatus | null>(null)

  const refresh = useCallback(() => setEpoch((n) => n + 1), [])
  useEffect(() => {
    window.addEventListener(SAVED, refresh)
    return () => window.removeEventListener(SAVED, refresh)
  }, [refresh])

  // +/− per file: the whole chat's change (before this chat → now), the same as its diff.
  const key = `${ids.join(',')}|${files.join('\n')}`
  useEffect(() => {
    let live = true
    for (const path of files.slice(0, MAX_STATS)) {
      checkpointDiff(ids, path).then(
        (diff) => {
          if (!live) return
          const d = diff.binary ? { added: 0, removed: 0 } : lineDiff(diff.before, diff.after ?? '')
          setStats((s) => ({ ...s, [path]: { diff, added: d.added, removed: d.removed } }))
        },
        (e) => live && setStats((s) => ({ ...s, [path]: { error: errText(e) } })),
      )
    }
    return () => {
      live = false
    }
  }, [key, epoch])

  const root = chat.workspace
  useEffect(() => {
    if (!root) return setGit(null)
    let live = true
    gitStatus(root).then(
      (g) => live && setGit(g),
      () => live && setGit(null),
    )
    return () => {
      live = false
    }
  }, [root, epoch])
  const sync = useSyncState(root, epoch)

  // Covers the preview while they overlap (the preview webview draws above all HTML).
  const [overlap, setOverlap] = useState(false)
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const check = () => {
      const pv = document.querySelector('.pv')
      if (!pv) return setOverlap(false)
      const a = el.getBoundingClientRect()
      const b = pv.getBoundingClientRect()
      setOverlap(a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)
    }
    check()
    const ro = new ResizeObserver(check)
    ro.observe(el)
    window.addEventListener('resize', check)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', check)
    }
  }, [])
  useCoverPreview(overlap, 200)

  const redo = async (msg: Msg) => {
    const cp = msg.checkpoint!
    setBusy(msg.id)
    try {
      const r = await checkpointRedo(cp.id)
      if (r.skipped.length) setPanel({ msgId: msg.id, mode: 'redo', skipped: r.skipped })
      saveCheckpoint(msg.id, { ...cp, undone: r.skipped.length > 0 })
    } catch {
      /* the row shows errors; the drawer just looks again */
      refresh()
    } finally {
      setBusy(null)
    }
  }

  return (
    <motion.div
      ref={box}
      className="procs__drawer chg__drawer"
      role="dialog"
      aria-label="Changes in this chat"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !e.defaultPrevented) {
          e.preventDefault()
          e.stopPropagation()
          onClose()
        }
      }}
      initial={{ opacity: 0, y: -10, scale: 0.96, filter: 'blur(8px)' }}
      animate={{ opacity: 1, y: 0, scale: 1, filter: 'blur(0px)' }}
      exit={{ opacity: 0, y: -8, scale: 0.97, filter: 'blur(6px)', transition: { duration: 0.15 } }}
      transition={spring}
    >
      <div className="procs__head">
        <span className="procs__title">Changes in this chat</span>
        <button type="button" className="icon-btn icon-btn--sm" onClick={onClose} aria-label="Close">
          <X size={14} />
        </button>
      </div>

      {git?.repo && root ? (
        <GitSection root={root} status={git} sync={sync} files={files} model={model} streaming={streaming} onDone={refresh} />
      ) : (
        root && sync.state && !sync.state.repo && <NoRepository root={root} state={sync.state} onDone={refresh} />
      )}

      <div className="chg__body">
        {!files.length && <p className="chg__hint">The AI hasn't changed any files in this chat.</p>}
        {commands && <p className="chg__hint">Changes made by commands (installs, builds) aren't tracked, so they can't be undone here.</p>}
        {replies.map(({ msg, ask, n }) => {
          const cp = msg.checkpoint!
          return (
            <section key={msg.id} className={`chg-group ${cp.undone ? 'chg-group--undone' : ''}`}>
              <div className="chg-group__head">
                <span className="chg-group__title" title={ask}>
                  <span className="chg-group__n">Reply {n}</span>
                  {ask && <span className="chg-group__ask">{ask}</span>}
                </span>
                {cp.undone ? (
                  <button type="button" className="chg-row__btn" onClick={() => redo(msg)} disabled={busy === msg.id}>
                    {busy === msg.id ? <LoaderCircle size={12} className="chg-spin" /> : <Redo2 size={12} />} Redo
                  </button>
                ) : (
                  <button
                    type="button"
                    className="chg-row__btn"
                    onClick={() => setPanel(panel?.msgId === msg.id ? null : { msgId: msg.id, mode: 'undo' })}
                    aria-expanded={panel?.msgId === msg.id}
                  >
                    <Undo2 size={12} /> Undo
                  </button>
                )}
              </div>
              <AnimatePresence initial={false}>
                {panel?.msgId === msg.id && panel.mode === 'undo' && <UndoPanel key="undo" compact msgId={msg.id} cp={cp} onClose={() => setPanel(null)} />}
                {panel?.msgId === msg.id && panel.mode === 'redo' && (
                  <RedoConflicts key="redo" compact msgId={msg.id} cp={cp} skipped={panel.skipped} onClose={() => setPanel(null)} />
                )}
              </AnimatePresence>
              <ul className="chg-list">
                {cp.files.map((path) => {
                  const k = `${msg.id}:${path}`
                  const s = stats[path]
                  const on = openFile === k
                  return (
                    <li key={path} className={`chg-item ${on ? 'chg-item--on' : ''}`}>
                      <button type="button" className="chg-item__main" onClick={() => setOpenFile(on ? null : k)} aria-expanded={on} title={path}>
                        {s && 'diff' in s && s.diff.after === null ? <FileX size={13} aria-hidden /> : <FileDiff size={13} aria-hidden />}
                        <span className="chg-item__name">{fileName(path)}</span>
                        <span className="chg-item__dir">{path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''}</span>
                        {s && 'diff' in s ? (
                          s.diff.binary ? (
                            <span className="chg-item__tag">binary</span>
                          ) : (
                            <span className="diff__stat">
                              <span className="diff__plus">+{s.added}</span>
                              <span className="diff__minus">−{s.removed}</span>
                            </span>
                          )
                        ) : s ? (
                          <span className="chg-item__tag">no copy</span>
                        ) : null}
                      </button>
                      <AnimatePresence initial={false}>
                        {on && (
                          <motion.div key="diff" className="chg-item__diff" {...fold}>
                            <FileDiffPanel path={path} stat={s} />
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </li>
                  )
                })}
              </ul>
            </section>
          )
        })}
      </div>
    </motion.div>
  )
}

function FileDiffPanel({ path, stat }: { path: string; stat?: FileStat }) {
  if (!stat) return <p className="chg__hint">Loading…</p>
  if ('error' in stat) return <p className="chg__hint">{stat.error}</p>
  const { diff } = stat
  if (diff.binary) return <p className="chg__hint">A binary or very large file: no text diff.</p>
  if (diff.after === null) return <p className="chg__hint">{diff.before === null ? 'This file is gone again.' : 'This file was deleted since.'}</p>
  return <DiffView preview={{ path, exists: diff.before !== null, old: diff.before, new: diff.after, hash: null }} />
}

/* --------------------------------------------------------------- git --- */

interface GitSectionProps {
  root: string
  status: GitStatus
  sync: ReturnType<typeof useSyncState>
  files: string[]
  model: string
  streaming: boolean
  onDone: () => void
}

function GitSection({ root, status, sync, files, model, streaming, onDone }: GitSectionProps) {
  const [branches, setBranches] = useState(false)
  const [composing, setComposing] = useState(false)
  const [message, setMessage] = useState('')
  const [writing, setWriting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [output, setOutput] = useState<{ text: string; ok: boolean } | null>(null)
  const typed = useRef(false)
  const ac = useRef<AbortController | null>(null)

  useEffect(() => () => ac.current?.abort(), [])

  // The chat's files that differ from HEAD (git's spelling; Windows ignores case).
  const mine = status.files.filter((f) => files.some((p) => p.toLowerCase() === f.path.toLowerCase()))

  const start = async () => {
    setComposing(true)
    setOutput(null)
    typed.current = false
    setMessage('')
    setWriting(true)
    ac.current?.abort()
    const ctl = new AbortController()
    ac.current = ctl
    try {
      const d = await gitDiff(root, files)
      const m = await suggestCommitMessage(model, d.stat, d.diff, ctl.signal)
      if (!ctl.signal.aborted && !typed.current) setMessage(m)
    } catch {
      /* the field stays empty */
    } finally {
      if (!ctl.signal.aborted) setWriting(false)
    }
  }

  const commit = async () => {
    if (!message.trim() || busy) return
    setBusy(true)
    try {
      const r = await gitCommit(root, files, message.trim())
      setOutput({ text: r.output || `Committed ${r.commit}.`, ok: true })
      setComposing(false)
      onDone()
    } catch (e) {
      setOutput({ text: errText(e), ok: false })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="chg-git">
      <div className="chg-git__bar">
        {sync.state && <BranchButton state={sync.state} open={branches} onToggle={() => setBranches((o) => !o)} />}
        <span className="chg-git__dirty">{status.dirty ? `${plural(status.dirty, 'file')} not committed` : 'Everything is committed'}</span>
        {!composing && (
          <button type="button" className="chg-row__btn chg-git__commit" onClick={start} disabled={!mine.length} title={mine.length ? undefined : 'This chat has no files to commit'}>
            <GitCommitHorizontal size={13} /> Commit{mine.length ? ` ${plural(mine.length, 'file')}` : ''}
          </button>
        )}
      </div>
      <AnimatePresence initial={false}>
        {composing && (
          <motion.div key="form" className="chg-git__form" {...fold}>
            <div className="chg-git__inner">
              <input
                className="chg-git__input"
                value={message}
                maxLength={500}
                autoFocus
                placeholder={writing ? 'Writing a message…' : 'Commit message'}
                onChange={(e) => {
                  typed.current = true
                  setMessage(e.target.value)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void commit()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    ac.current?.abort()
                    setComposing(false)
                  }
                }}
                aria-label="Commit message"
              />
              {writing && <LoaderCircle size={13} className="chg-spin chg-git__wait" aria-hidden />}
              <p className="chg-git__what" title={mine.map((f) => f.path).join('\n')}>
                Adds and commits only {mine.length === 1 ? mine[0].path : `these ${mine.length} files`}. Nothing is pushed.
              </p>
              <div className="approval__actions">
                <motion.button type="button" className="approval__btn approval__btn--primary" disabled={!message.trim() || busy} onClick={commit} whileTap={{ scale: 0.96 }}>
                  {busy ? <LoaderCircle size={13} className="chg-spin" /> : <GitCommitHorizontal size={13} />} Commit
                </motion.button>
                <motion.button
                  type="button"
                  className="approval__btn"
                  onClick={() => {
                    ac.current?.abort()
                    setComposing(false)
                  }}
                  whileTap={{ scale: 0.96 }}
                >
                  Cancel
                </motion.button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      {output && <pre className={`chg-git__out ${output.ok ? '' : 'chg-git__out--error'}`}>{output.text}</pre>}
      {sync.state && (
        <GitSync
          root={root}
          state={sync.state}
          checking={sync.checking}
          check={sync.check}
          mine={mine.map((f) => f.path)}
          model={model}
          streaming={streaming}
          branchesOpen={branches}
          setBranchesOpen={setBranches}
          onDone={onDone}
        />
      )}
    </div>
  )
}

/* --------------------------------------------------------- settings --- */

const formatSize = (b: number) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / (1024 * 1024)).toFixed(1)} MB`)

/** Settings → Data: how much the undo history keeps. `epoch` changes when it may have changed. */
export function CheckpointUsage({ epoch }: { epoch: number }) {
  const [usage, setUsage] = useState<{ count: number; bytes: number } | null>(null)
  useEffect(() => {
    let live = true
    checkpointsUsage().then(
      (u) => live && setUsage(u),
      () => live && setUsage(null),
    )
    return () => {
      live = false
    }
  }, [epoch])
  if (!usage?.count) return null
  return (
    <p className="field-help">
      Undo history for file changes: {plural(usage.count, 'reply', 'replies')} ({formatSize(usage.bytes)}). It goes with the chat it belongs to.
    </p>
  )
}
