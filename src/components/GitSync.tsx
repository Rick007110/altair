import { useCallback, useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpFromLine,
  Check,
  ChevronDown,
  CloudUpload,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  Globe,
  LoaderCircle,
  Lock,
  Plus,
  RefreshCw,
  TriangleAlert,
} from 'lucide-react'
import type { ApiError } from '../lib/api'
import { gitCommit, gitDiff, suggestCommitMessage } from '../lib/changes'
import {
  GIT_DOWNLOAD,
  branchName,
  fetchDue,
  gitBranches,
  gitCreateBranch,
  gitFetch,
  gitInit,
  gitPull,
  gitPush,
  gitSwitch,
  gitSyncState,
  githubCreateRepo,
  githubStatus,
  onAccountChange,
  openGitHubSettings,
  openPage,
  placeName,
  repoName,
  type Branch,
  type GitHubStatus,
  type Moved,
  type SyncState,
} from '../lib/github'
import './github.css'

/*
 * The part of the Changes drawer that goes beyond this PC: the branch menu, how far the folder
 * and the online repository are apart, Push, Pull, Publish, and a new GitHub repository.
 * Everything here is the user's own click.
 */

const fold = {
  initial: { height: 0, opacity: 0 },
  animate: { height: 'auto', opacity: 1 },
  exit: { height: 0, opacity: 0, transition: { duration: 0.18, ease: [0.4, 0, 1, 1] } },
  transition: { type: 'spring', stiffness: 320, damping: 34 },
} as const

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`
const WAIT = 'Wait until the AI is done'

function ago(time: number) {
  const min = Math.max(0, Date.now() / 1000 - time) / 60
  const f = new Intl.RelativeTimeFormat('en', { numeric: 'auto', style: 'short' })
  if (min < 60) return f.format(-Math.round(min), 'minute')
  if (min < 60 * 24) return f.format(-Math.round(min / 60), 'hour')
  if (min < 60 * 24 * 60) return f.format(-Math.round(min / 60 / 24), 'day')
  return f.format(-Math.round(min / 60 / 24 / 30), 'month')
}

/** Where the folder stands next to its online repository. Looks online once in a while. */
export function useSyncState(root: string | undefined, epoch: number) {
  const [state, setState] = useState<SyncState | null>(null)
  const [checking, setChecking] = useState(false)
  const current = useRef(root)
  current.current = root

  /** `quiet`: nobody asked, so being offline isn't worth a message. */
  const check = useCallback(async (quiet = false) => {
    const at = current.current
    if (!at) return
    setChecking(true)
    try {
      const s = await gitFetch(at)
      if (current.current === at) setState(s)
    } catch (e) {
      if (!quiet) throw e
    } finally {
      setChecking(false)
    }
  }, [])

  const [account, setAccount] = useState(0)
  useEffect(() => onAccountChange(() => setAccount((n) => n + 1)), [])
  useEffect(() => setState(null), [root])
  useEffect(() => {
    if (!root) return
    let live = true
    gitSyncState(root).then(
      (s) => {
        if (!live) return
        setState(s)
        if (s.remote && fetchDue(root)) void check(true)
      },
      () => live && setState(null),
    )
    return () => {
      live = false
    }
  }, [root, epoch, account, check])
  return { state, checking, check }
}

/** Shown instead of the git section when there's no repository to work with. */
export function NoRepository({ root, state, onDone }: { root: string; state: SyncState; onDone: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const start = async () => {
    setBusy(true)
    try {
      await gitInit(root)
      onDone()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="chg-git gs-none">
      <GitBranch size={13} aria-hidden />
      <span>
        {!state.git
          ? 'Install git to save versions of this folder and put it on GitHub.'
          : state.nested
            ? 'This folder is part of a larger git project. Open that folder in the chat to commit and push.'
            : 'This folder has no version history yet. With git you can save versions and put it on GitHub.'}
        {error && <span className="gs-none__error"> {error}</span>}
      </span>
      {!state.git ? (
        <button type="button" className="chg-row__btn" onClick={() => openPage(GIT_DOWNLOAD)}>
          <ExternalLink size={12} /> Download git
        </button>
      ) : (
        !state.nested && (
          <button type="button" className="chg-row__btn" onClick={start} disabled={busy}>
            {busy ? <LoaderCircle size={12} className="chg-spin" /> : <Plus size={12} />} Start using git
          </button>
        )
      )}
    </div>
  )
}

/** The branch's name as a button that opens the branch list. */
export function BranchButton({ state, open, onToggle }: { state: SyncState; open: boolean; onToggle: () => void }) {
  return (
    <button type="button" className={`gs-branch ${open ? 'gs-branch--open' : ''}`} onClick={onToggle} aria-expanded={open} title="Switch or create a branch">
      <GitBranch size={13} aria-hidden />
      <span className="gs-branch__name">{state.branch ?? `Old commit ${state.head ?? ''}`}</span>
      <ChevronDown size={12} aria-hidden className="gs-branch__chev" />
    </button>
  )
}

type Waiting = { files: string[]; what: 'switch' | 'pull'; then: () => Promise<void> }
type Panel = null | 'branches' | 'create' | Waiting
type Notice = { ok: boolean; text: string; detail?: string; code?: string; page?: string }

interface Props {
  root: string
  state: SyncState
  checking: boolean
  check: () => Promise<void>
  /** The chat's own files that aren't committed yet, new ones too. */
  mine: string[]
  model: string
  /** The AI is working: files shouldn't change under it. */
  streaming: boolean
  branchesOpen: boolean
  setBranchesOpen: (open: boolean) => void
  onDone: () => void
}

export function GitSync({ root, state: s, checking, check, mine, model, streaming, branchesOpen, setBranchesOpen, onDone }: Props) {
  const [panel, setPanel] = useState<Exclude<Panel, 'branches'>>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  // What was wrong before may be fine with another account.
  useEffect(() => onAccountChange(() => setNotice(null)), [])
  const place = placeName(s)
  const shown: Panel = branchesOpen ? 'branches' : panel
  const show = (p: Panel) => {
    setBranchesOpen(p === 'branches')
    setPanel(p === 'branches' ? null : p)
  }

  /** Runs one action: its button spins, what it says is shown, and the drawer looks again. */
  const act = async (id: 'push' | 'pull' | 'switch' | 'create', run: () => Promise<Notice>) => {
    if (busy) return
    setBusy(id)
    setNotice(null)
    try {
      setNotice(await run())
      show(null)
    } catch (e) {
      const err = e as ApiError
      if (err.code === 'dirty' && (id === 'pull' || id === 'switch')) {
        show({ files: [...new Set([...(err.detail?.split('\n') ?? []), ...mine])], what: id, then: () => act(id, run) })
      } else setNotice({ ok: false, text: err.message, detail: err.detail, code: err.code })
    } finally {
      setBusy(null)
      onDone()
    }
  }

  const push = () =>
    act('push', async () => {
      const r = await gitPush(root)
      const text = !s.upstream ? `${r.branch} is on ${place} now.` : r.commits ? `Sent ${plural(r.commits, 'commit')} to ${place}.` : `${place} already has everything.`
      return { ok: true, text, page: s.page ?? undefined }
    })

  const pull = () =>
    act('pull', async () => {
      const m = await gitPull(root)
      if (!m.commits) return { ok: true, text: 'You already have the newest version.' }
      const merged = m.merged ? ' They were combined with your own commits, so push again to share those.' : ''
      return { ok: true, text: `Got ${plural(m.commits, 'commit')}: ${plural(m.files.length, 'file')} changed.${merged}${submodules(m)}` }
    })

  const doSwitch = (b: Branch) =>
    act('switch', async () => {
      const m = await gitSwitch(root, b.name, b.remote)
      return { ok: true, text: `You’re on ${b.name} now.${m.files.length ? ` ${plural(m.files.length, 'file')} changed.` : ''}${submodules(m)}` }
    })
  // The chat's new files too: git would take them along to the other branch, which nobody expects.
  const askSwitch = (b: Branch) => {
    const files = [...new Set([...s.changed, ...mine])]
    if (files.length) show({ files, what: 'switch', then: () => doSwitch(b) })
    else void doSwitch(b)
  }

  const create = (name: string) =>
    act('switch', async () => {
      await gitCreateBranch(root, name)
      return { ok: true, text: `Made ${name}, and you’re on it now.${s.changed.length ? ' Your uncommitted changes came along.' : ''}` }
    })

  const look = async () => {
    setNotice(null)
    try {
      await check()
    } catch (e) {
      const err = e as ApiError
      setNotice({ ok: false, text: err.message, detail: err.detail, code: err.code })
    }
  }

  const spin = <LoaderCircle size={12} className="chg-spin" />
  const blocked = Boolean(busy) || Boolean(s.unfinished)
  const offer = (...codes: string[]) => codes.includes(notice?.code ?? '')

  return (
    <>
      <AnimatePresence initial={false}>
        {shown === 'branches' && (
          <motion.div key="branches" className="gs-fold" {...fold}>
            <Branches root={root} locked={streaming} busy={busy === 'switch'} state={s} onSwitch={askSwitch} onCreate={create} onClose={() => show(null)} />
          </motion.div>
        )}
      </AnimatePresence>

      <div className="gs-bar">
        {s.unfinished ? (
          <span className="gs-bar__text gs-warn">A {s.unfinished} isn’t finished in this folder. Finish or cancel it with git first.</span>
        ) : !s.remote ? (
          <>
            <span className="gs-bar__text">{s.head ? 'Only on this PC' : 'Commit something first, then you can put it on GitHub.'}</span>
            {s.head && s.branch && (
              <button type="button" className="chg-row__btn" onClick={() => show(shown === 'create' ? null : 'create')} aria-expanded={shown === 'create'} disabled={blocked}>
                <CloudUpload size={13} /> Put on GitHub
              </button>
            )}
          </>
        ) : !s.branch ? (
          <span className="gs-bar__text">You’re looking at an old commit. Make a branch to go on from here.</span>
        ) : (
          <>
            <span className="gs-bar__text" title={s.upstream ? `${s.branch} follows ${s.upstream}` : undefined}>
              {!s.upstream ? (
                `This branch isn’t on ${place} yet`
              ) : s.ahead || s.behind ? (
                <>
                  {s.ahead > 0 && (
                    <span className="gs-count" title={`${plural(s.ahead, 'commit')} to push`}>
                      <ArrowUp size={12} aria-hidden /> {s.ahead} to push
                    </span>
                  )}
                  {s.behind > 0 && (
                    <span className="gs-count gs-count--in" title={`${plural(s.behind, 'newer commit')} on ${place}`}>
                      <ArrowDown size={12} aria-hidden /> {s.behind} to pull
                    </span>
                  )}
                </>
              ) : (
                `Same as on ${place}`
              )}
            </span>
            {s.page && (
              <button type="button" className="gs-icon" onClick={() => openPage(s.page!)} aria-label="Open on GitHub" title="Open on GitHub">
                <ExternalLink size={13} />
              </button>
            )}
            <button
              type="button"
              className="gs-icon"
              onClick={look}
              disabled={checking || Boolean(busy)}
              aria-label={`Check ${place} for newer commits`}
              title={`Check ${place} for newer commits`}
            >
              <RefreshCw size={13} className={checking ? 'chg-spin' : undefined} />
            </button>
            {s.behind > 0 && (
              <button type="button" className="chg-row__btn gs-main" onClick={pull} disabled={blocked || streaming} title={streaming ? WAIT : undefined}>
                {busy === 'pull' ? spin : <ArrowDownToLine size={13} />} Pull
              </button>
            )}
            {s.head && !s.upstream && (
              <button type="button" className="chg-row__btn gs-main" onClick={push} disabled={blocked}>
                {busy === 'push' ? spin : <CloudUpload size={13} />} Publish branch
              </button>
            )}
            {s.upstream && s.ahead > 0 && !s.behind && (
              <button type="button" className="chg-row__btn gs-main" onClick={push} disabled={blocked}>
                {busy === 'push' ? spin : <ArrowUpFromLine size={13} />} Push
              </button>
            )}
          </>
        )}
      </div>

      {s.auth === 'none' && !notice && (
        <p className="gs-hint">
          You’re not signed in to GitHub.{' '}
          <button type="button" className="gh__link" onClick={openGitHubSettings}>
            Connect GitHub
          </button>
        </p>
      )}

      <AnimatePresence initial={false}>
        {shown === 'create' && (
          <motion.div key="create" className="gs-fold" {...fold}>
            <CreateRepo
              root={root}
              state={s}
              busy={busy === 'create'}
              onClose={() => show(null)}
              onCreate={(name, isPrivate) =>
                act('create', async () => {
                  const r = await githubCreateRepo(root, name, isPrivate)
                  if (r.pushed) return { ok: true, text: `${r.name} is on GitHub now.`, page: r.url }
                  return { ok: false, text: `${r.name} was made on GitHub, but your commits weren’t sent. ${r.problem} After that, use Publish branch.`, page: r.url }
                })
              }
            />
          </motion.div>
        )}
        {shown && typeof shown === 'object' && (
          <motion.div key="commit" className="gs-fold" {...fold}>
            <CommitFirst root={root} model={model} waiting={shown} onDone={onDone} onClose={() => show(null)} />
          </motion.div>
        )}
        {notice && (
          <motion.div key="notice" className="gs-fold" {...fold}>
            <div className={`gs-note ${notice.ok ? '' : 'gs-note--bad'}`} role={notice.ok ? 'status' : 'alert'}>
              {notice.ok ? <Check size={14} aria-hidden /> : <TriangleAlert size={14} aria-hidden />}
              <div className="gs-note__text">
                <span>{notice.text}</span>
                {notice.detail && (
                  <details>
                    <summary>Details</summary>
                    <pre>{notice.detail}</pre>
                  </details>
                )}
                <span className="gs-note__do">
                  {notice.page && (
                    <button type="button" className="gh__link" onClick={() => openPage(notice.page!)}>
                      Open on GitHub <ExternalLink size={11} aria-hidden />
                    </button>
                  )}
                  {offer('auth', 'permission', 'workflow') && (s.kind === 'github' || !s.kind) && (
                    <button type="button" className="gh__link" onClick={openGitHubSettings}>
                      GitHub settings
                    </button>
                  )}
                  {offer('protected', 'conflicts', 'detached') && (
                    <button type="button" className="gh__link" onClick={() => show('branches')}>
                      Make a new branch
                    </button>
                  )}
                </span>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  )
}

const submodules = (m: Moved) => (m.submodules ? ' A submodule should be updated too: run git submodule update in a terminal.' : '')

/** Esc closes this part, not the whole drawer. */
const escape = (close: () => void) => (e: React.KeyboardEvent) => {
  if (e.key !== 'Escape') return
  e.preventDefault()
  e.stopPropagation()
  close()
}

/* ------------------------------------------------------- branches --- */

interface BranchesProps {
  root: string
  state: SyncState
  locked: boolean
  busy: boolean
  onSwitch: (b: Branch) => void
  onCreate: (name: string) => void
  onClose: () => void
}

function Branches({ root, state, locked, busy, onSwitch, onCreate, onClose }: BranchesProps) {
  const [all, setAll] = useState<Branch[] | null>(null)
  const [error, setError] = useState('')
  const [text, setText] = useState('')

  useEffect(() => {
    let live = true
    gitBranches(root).then(
      (b) => live && setAll(b),
      (e) => live && setError((e as Error).message),
    )
    return () => {
      live = false
    }
  }, [root, state.branch, state.head, state.behind])

  const name = branchName(text)
  const q = name.toLowerCase()
  const found = (all ?? []).filter((b) => b.name.toLowerCase().includes(q))
  const exact = found.find((b) => b.name.toLowerCase() === q)
  const off = locked || busy || Boolean(state.unfinished)

  const enter = () => {
    if (off || !q || !all) return
    if (!exact) onCreate(name)
    else if (!exact.current && !exact.elsewhere) onSwitch(exact)
  }

  return (
    <div className="gs-box" onKeyDown={escape(onClose)} role="group" aria-label="Branches">
      <input
        className="chg-git__input"
        value={text}
        autoFocus
        maxLength={100}
        spellCheck={false}
        placeholder="Find a branch, or name a new one"
        aria-label="Find a branch, or name a new one"
        onChange={(e) => setText(branchName(e.target.value))}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            enter()
          }
        }}
      />
      {locked && <p className="gs-hint">{WAIT}: switching changes the files it’s working on.</p>}
      {error && <p className="gs-hint gs-warn">{error}</p>}
      <ul className="gs-list">
        {q && all && !exact && (
          <li>
            <button type="button" className="gs-item gs-item--new" onClick={() => onCreate(name)} disabled={off}>
              {busy ? <LoaderCircle size={13} className="chg-spin" /> : <Plus size={13} aria-hidden />}
              <span className="gs-item__name">Create {name}</span>
              <span className="gs-item__tag">from {state.branch ?? 'here'}</span>
            </button>
          </li>
        )}
        {found.map((b) => (
          <li key={`${b.remote ?? ''}/${b.name}`}>
            <button
              type="button"
              className={`gs-item ${b.current ? 'gs-item--on' : ''}`}
              onClick={() => onSwitch(b)}
              disabled={off || b.current || b.elsewhere}
              aria-current={b.current || undefined}
              title={b.elsewhere ? 'Open in another folder on this PC' : b.name}
            >
              {b.current ? <Check size={13} aria-hidden /> : b.remote ? <Globe size={13} aria-hidden /> : <GitBranch size={13} aria-hidden />}
              <span className="gs-item__name">{b.name}</span>
              <span className="gs-item__tag">{b.current ? 'You’re here' : b.elsewhere ? 'open elsewhere' : `${b.remote ? 'online · ' : ''}${ago(b.time)}`}</span>
            </button>
          </li>
        ))}
        {!all && !error && <li className="gs-hint">Loading…</li>}
      </ul>
    </div>
  )
}

/* --------------------------------------------------- commit first --- */

function CommitFirst({ root, model, waiting, onDone, onClose }: { root: string; model: string; waiting: Waiting; onDone: () => void; onClose: () => void }) {
  const { files, what, then } = waiting
  const [message, setMessage] = useState('')
  const [writing, setWriting] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const typed = useRef(false)

  useEffect(() => {
    const ac = new AbortController()
    gitDiff(root, files)
      .then((d) => suggestCommitMessage(model, d.stat, d.diff, ac.signal))
      .then(
        (m) => {
          if (!ac.signal.aborted && !typed.current) setMessage(m)
        },
        () => {},
      )
      .finally(() => {
        if (!ac.signal.aborted) setWriting(false)
      })
    return () => ac.abort()
  }, [])

  const go = async () => {
    if (!message.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await gitCommit(root, files, message.trim())
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
      return onDone()
    }
    onClose()
    await then()
  }

  return (
    <div className="gs-box" onKeyDown={escape(onClose)} role="group" aria-label={`Commit first, then ${what}`}>
      <p className="gs-ask">
        <TriangleAlert size={14} aria-hidden />
        <span>
          {files.length === 1 ? '1 file has changes that aren’t committed. Commit it first, so nothing gets lost.' : `${files.length} files have changes that aren’t committed. Commit them first, so nothing gets lost.`}
        </span>
      </p>
      <ul className="chg-files gs-files">
        {files.map((f) => (
          <li key={f} className="chg-file">
            <span className="chg-file__path" title={f}>
              {f}
            </span>
          </li>
        ))}
      </ul>
      <input
        className="chg-git__input"
        value={message}
        maxLength={500}
        autoFocus
        placeholder={writing ? 'Writing a message…' : 'What did you change?'}
        aria-label="Commit message"
        onChange={(e) => {
          typed.current = true
          setMessage(e.target.value)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            void go()
          }
        }}
      />
      {error && <p className="gs-hint gs-warn">{error}</p>}
      <div className="approval__actions">
        <motion.button type="button" className="approval__btn approval__btn--primary" disabled={!message.trim() || busy} onClick={go} whileTap={{ scale: 0.96 }}>
          {busy ? <LoaderCircle size={13} className="chg-spin" /> : <GitCommitHorizontal size={13} />} Commit, then {what}
        </motion.button>
        <motion.button type="button" className="approval__btn" onClick={onClose} whileTap={{ scale: 0.96 }}>
          Cancel
        </motion.button>
      </div>
    </div>
  )
}

/* ------------------------------------------------- new repository --- */

interface CreateRepoProps {
  root: string
  state: SyncState
  busy: boolean
  onCreate: (name: string, isPrivate: boolean) => void
  onClose: () => void
}

function CreateRepo({ root, state, busy, onCreate, onClose }: CreateRepoProps) {
  const [name, setName] = useState(() => repoName(root))
  const [isPrivate, setPrivate] = useState(true)
  const [gh, setGh] = useState<GitHubStatus | null>(null)

  useEffect(() => {
    let live = true
    const load = () =>
      void githubStatus().then(
        (s) => live && setGh(s),
        () => {},
      )
    load()
    const off = onAccountChange(load)
    return () => {
      live = false
      off()
    }
  }, [])

  const who = gh?.connection?.account.login ?? (gh?.token ? undefined : gh?.signin?.account)
  if (gh && !gh.token && !gh.signin)
    return (
      <div className="gs-box" onKeyDown={escape(onClose)}>
        <p className="gs-hint">Connect your GitHub account first. Then you can put this folder on GitHub.</p>
        <div className="approval__actions">
          <button type="button" className="approval__btn approval__btn--primary" autoFocus onClick={openGitHubSettings}>
            Connect GitHub
          </button>
          <button type="button" className="approval__btn" onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    )

  return (
    <div className="gs-box" onKeyDown={escape(onClose)} role="group" aria-label="New GitHub repository">
      <label className="gs-label" htmlFor="gs-repo">
        Name on GitHub
      </label>
      <input
        id="gs-repo"
        className="chg-git__input"
        value={name}
        maxLength={100}
        autoFocus
        spellCheck={false}
        onChange={(e) => setName(e.target.value.replace(/[^A-Za-z0-9._-]+/g, '-'))}
      />
      <div className="gs-choice" role="radiogroup" aria-label="Who can see it">
        {[true, false].map((p) => (
          <label key={String(p)} className={`gs-choice__one ${isPrivate === p ? 'is-on' : ''}`}>
            <input type="radio" name="gs-visibility" checked={isPrivate === p} onChange={() => setPrivate(p)} />
            {p ? <Lock size={13} aria-hidden /> : <Globe size={13} aria-hidden />}
            <span>
              <b>{p ? 'Private' : 'Public'}</b> {p ? 'Only you, and people you invite' : 'Everyone on the internet'}
            </span>
          </label>
        ))}
      </div>
      <p className="gs-hint">
        This makes the repository{who ? ` on @${who}` : ''} and sends the branch {state.branch} with its {plural(state.ahead, 'commit')}, including every file in{' '}
        {state.ahead === 1 ? 'it' : 'them'}. Files you haven’t committed stay on this PC.
      </p>
      {!isPrivate && <p className="gs-hint gs-warn">Anyone can read and copy a public repository. Check first that there are no passwords or keys in it.</p>}
      <div className="approval__actions">
        <motion.button type="button" className="approval__btn approval__btn--primary" disabled={!name || busy || !gh} onClick={() => onCreate(name, isPrivate)} whileTap={{ scale: 0.96 }}>
          {busy ? <LoaderCircle size={13} className="chg-spin" /> : <CloudUpload size={13} />} Create {isPrivate ? 'private' : 'public'} repository and push
        </motion.button>
        <motion.button type="button" className="approval__btn" onClick={onClose} disabled={busy} whileTap={{ scale: 0.96 }}>
          Cancel
        </motion.button>
      </div>
    </div>
  )
}
