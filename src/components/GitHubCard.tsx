import { useCallback, useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Check, CircleHelp, ExternalLink, GitBranch, LoaderCircle, TriangleAlert, X } from 'lucide-react'
import { GIT_DOWNLOAD, NEW_CLASSIC_TOKEN, NEW_TOKEN, arrivedAtGitHub, cameForGitHub, githubConnect, githubDisconnect, githubStatus, openPage, type GitHubStatus } from '../lib/github'
import { KeyField } from './KeyField'
import './github.css'

/*
 * Settings, Workspace: the GitHub connection. The sign-in git already has on this PC is shown and
 * used as it is; a pasted token goes to Rust and is never shown again.
 */

const spring = { type: 'spring', stiffness: 380, damping: 32 } as const
const fold = { initial: { height: 0, opacity: 0 }, animate: { height: 'auto', opacity: 1 }, exit: { height: 0, opacity: 0 }, transition: spring } as const
const VIA = { gcm: 'Git Credential Manager', gh: 'GitHub CLI', other: 'your git settings' } as const

/** `2026-03-01 12:00:00 UTC` as a date in the user's own format. */
function expiry(text?: string) {
  if (!text) return null
  const d = new Date(text.replace(' UTC', 'Z').replace(' ', 'T'))
  if (Number.isNaN(d.getTime())) return null
  const days = Math.ceil((d.getTime() - Date.now()) / 86_400_000)
  return { date: d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' }), soon: days <= 7 }
}

function Avatar({ src, login }: { src?: string; login?: string }) {
  const [failed, setFailed] = useState(false)
  return (
    <motion.span className="gh__avatar" initial={{ scale: 0.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={spring} aria-hidden>
      {src && !failed ? <img src={src} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} /> : login ? login[0].toUpperCase() : <GitBranch size={17} />}
    </motion.span>
  )
}

export function GitHubCard() {
  const [status, setStatus] = useState<GitHubStatus | null>(null)
  const [error, setError] = useState('')
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    setError('')
    try {
      setStatus(await githubStatus())
    } catch (e) {
      setError((e as Error).message)
    }
  }, [])
  useEffect(() => void load(), [load])

  // Sent here by the Changes drawer: this card is what they came for.
  const box = useRef<HTMLDivElement>(null)
  const loaded = Boolean(status)
  useEffect(() => {
    if (!loaded || !cameForGitHub()) return
    const t = window.setTimeout(() => {
      arrivedAtGitHub()
      box.current?.closest('section')?.scrollIntoView({ block: 'start' })
    }, 60)
    return () => window.clearTimeout(t)
  }, [loaded])

  const disconnect = async () => {
    setBusy(true)
    try {
      await githubDisconnect()
      await load()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const c = status?.connection
  const signin = status?.signin
  const until = expiry(c?.expires)
  const login = c?.account.login ?? (status?.token ? undefined : signin?.account)

  return (
    <div className="gh" ref={box}>
      <div className="gh__head">
        <Avatar key={login ?? 'none'} src={c ? c.account.avatar : login && `https://github.com/${login}.png?size=80`} login={login} />
        <div className="gh__who">
          <span className="gh__name">{c?.account.name ?? login ?? (status?.token ? 'Token saved' : status ? 'Not connected' : 'Looking…')}</span>
          <span className="gh__sub">
            {c ? (
              <>
                @{c.account.login} · connected with a {c.kind} token
              </>
            ) : status?.token ? (
              'Altair has a token, but couldn’t check it.'
            ) : signin ? (
              <>Signed in on this PC through {VIA[signin.via]}. Push and pull use it as it is.</>
            ) : status ? (
              'Connect to push, pull and create repositories from the Changes drawer.'
            ) : null}
          </span>
        </div>
        {status?.token ? (
          <button type="button" className="pill-btn" onClick={disconnect} disabled={busy}>
            {busy && <LoaderCircle size={13} className="spin" />} Disconnect
          </button>
        ) : (
          status &&
          !editing && (
            <button type="button" className="pill-btn" onClick={() => setEditing(true)}>
              {signin ? 'Use a token instead' : 'Connect'}
            </button>
          )
        )}
      </div>

      {status && !status.git && (
        <p className="gh__warn">
          <TriangleAlert size={14} aria-hidden />
          <span>
            Git isn’t installed on this PC, and push and pull need it.{' '}
            <button type="button" className="gh__link" onClick={() => openPage(GIT_DOWNLOAD)}>
              Download git <ExternalLink size={11} aria-hidden />
            </button>
          </span>
        </p>
      )}
      {(error || status?.problem) && (
        <p className="gh__warn" role="alert">
          <TriangleAlert size={14} aria-hidden />
          <span>{error || status?.problem?.message}</span>
          <button type="button" className="gh__link" onClick={() => void load()}>
            Try again
          </button>
        </p>
      )}

      <AnimatePresence initial={false}>
        {c && (
          <motion.div key="can" className="gh__fold" {...fold}>
            <ul className="gh__can" aria-label="What this token may do">
              {c.can.map((a) => (
                <li key={a.what} className={a.ok === false ? 'is-no' : a.ok ? 'is-yes' : ''}>
                  {a.ok === false ? <X size={13} aria-label="Not allowed:" /> : a.ok ? <Check size={13} aria-label="Allowed:" /> : <CircleHelp size={13} aria-label="Not known:" />}
                  {a.what}
                </li>
              ))}
            </ul>
            {c.kind === 'fine-grained' && <p className="field-help">GitHub doesn’t tell apps what a fine-grained token may do. If something isn’t allowed, Altair says so when you try it.</p>}
            {c.can.some((a) => a.ok === false) && <p className="field-help">To allow the rest, make a new token with more permissions and connect again.</p>}
            {c.extra.length > 0 && <p className="field-help">This token may also do things Altair never does: {c.extra.join(', ')}. A token without those is safer.</p>}
            {until && <p className={`field-help ${until.soon ? 'gh__soon' : ''}`}>The token works until {until.date}.</p>}
            <p className="field-help">Disconnect removes the token from this PC. To end it everywhere, also delete it on GitHub.</p>
          </motion.div>
        )}

        {editing && !status?.token && (
          <motion.div key="edit" className="gh__fold" {...fold}>
            <ol className="gh__steps">
              <li>
                <button type="button" className="pill-btn" onClick={() => openPage(NEW_TOKEN)}>
                  Open GitHub’s token page <ExternalLink size={12} aria-hidden />
                </button>
              </li>
              <li>
                Under <b>Repository access</b>, choose <b>All repositories</b>, or only the ones Altair may use.
              </li>
              <li>
                Check that these <b>permissions</b> are on. The link fills them in.
                <ul className="gh__perms">
                  <li>
                    <b>Contents: Read and write</b>, to push and pull
                  </li>
                  <li>
                    <b>Administration: Read and write</b>, only to create repositories (needs All repositories)
                  </li>
                  <li>
                    <b>Workflows: Read and write</b>, only if your project uses GitHub Actions
                  </li>
                </ul>
              </li>
              <li>
                Press <b>Generate token</b>, copy it and paste it here.
              </li>
            </ol>
            <KeyField
              provider="github"
              name="GitHub"
              placeholder="github_pat_…"
              compact
              autoFocus
              save={async (t) => void (await githubConnect(t))}
              onSaved={() => {
                setEditing(false)
                void load()
              }}
              onCancel={() => setEditing(false)}
            />
            <p className="field-help">
              The token is kept in Windows Credential Manager. The AI never sees it. A{' '}
              <button type="button" className="gh__link" onClick={() => openPage(NEW_CLASSIC_TOKEN)}>
                classic token <ExternalLink size={11} aria-hidden />
              </button>{' '}
              with <b>repo</b> and <b>workflow</b> ticked works too. It’s simpler, but it opens all your repositories.
            </p>
            <button type="button" className="gh__link" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
