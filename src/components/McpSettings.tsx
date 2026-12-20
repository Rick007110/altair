import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { Blocks, ChevronDown, Globe, Import, KeyRound, Lock, LockOpen, Pencil, Plus, RotateCw, ScrollText, SquareTerminal, Trash2, X } from 'lucide-react'
import {
  importMcp,
  mcpLog,
  removeMcpServer,
  restartMcp,
  saveMcpServer,
  setMcpAlways,
  setMcpEnabled,
  setMcpTool,
  useMcpServers,
  type McpServer,
  type McpServerInput,
  type McpVar,
} from '../lib/mcp'
import './mcp.css'

/*
 * Settings → MCP servers (docs/CONTRACT-mcp.md §5): the list with each server's state, its tools
 * with a switch each, add / edit / remove, import from JSON, and the server's log.
 */

const spring = { type: 'spring', stiffness: 380, damping: 32 } as const
const fold = {
  initial: { height: 0, opacity: 0, filter: 'blur(6px)' },
  animate: { height: 'auto', opacity: 1, filter: 'blur(0px)' },
  exit: { height: 0, opacity: 0, filter: 'blur(6px)' },
  transition: { type: 'spring', stiffness: 300, damping: 34 },
} as const

function Switch({ on, label, onToggle, small }: { on: boolean; label: string; onToggle: () => void; small?: boolean }) {
  return (
    <button type="button" className={`switch ${on ? 'switch--on' : ''} ${small ? 'switch--sm' : ''}`} role="switch" aria-checked={on} aria-label={label} onClick={onToggle}>
      <motion.span layout className="switch__knob" transition={{ type: 'spring', stiffness: 700, damping: 30 }} />
    </button>
  )
}

const errText = (e: unknown) => (e as Error)?.message || String(e)

export function McpSettings({ toast }: { toast: (text: string) => void }) {
  const servers = useMcpServers()
  /** The form: a new server, or the id of the one being edited. */
  const [editing, setEditing] = useState<'new' | string | null>(null)
  const [importing, setImporting] = useState(false)

  return (
    <div className="mcp">
      <div className="field-row">
        <div>
          <div className="field-label">
            <Blocks size={15} /> MCP servers
          </div>
          <p className="field-help">
            Tools from MCP servers, on this PC or on the web. The AI asks before each call unless you allow it. Light mode for local models leaves them out.
          </p>
        </div>
      </div>

      <div className="mcp__bar">
        <button type="button" className="mcp-btn mcp-btn--primary" onClick={() => (setEditing('new'), setImporting(false))} disabled={editing === 'new'}>
          <Plus size={14} /> Add server
        </button>
        <button type="button" className={`mcp-btn ${importing ? 'mcp-btn--on' : ''}`} onClick={() => (setImporting((v) => !v), setEditing(null))}>
          <Import size={14} /> Import JSON
        </button>
      </div>

      <AnimatePresence initial={false}>
        {importing && (
          <motion.div key="import" className="mcp__fold" {...fold}>
            <ImportPanel
              onDone={(r) => {
                setImporting(false)
                toast(
                  r.added.length
                    ? `Added ${r.added.join(', ')}${r.skipped.length ? `. Skipped ${r.skipped.join('; ')}` : ''}`
                    : `Nothing added: ${r.skipped.join('; ') || 'no servers'}`,
                )
              }}
              onCancel={() => setImporting(false)}
            />
          </motion.div>
        )}
        {editing === 'new' && (
          <motion.div key="new" className="mcp__fold" {...fold}>
            <ServerForm
              onSaved={(name) => {
                setEditing(null)
                toast(`Added ${name}`)
              }}
              onCancel={() => setEditing(null)}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {servers.length === 0 && editing !== 'new' && !importing && (
        <p className="mcp__empty">No servers yet. Add one, or paste the JSON a server's instructions give you.</p>
      )}

      <ul className="mcp__list">
        <AnimatePresence initial={false}>
          {servers.map((s, i) => (
            <motion.li
              key={s.id}
              layout="position"
              initial={{ opacity: 0, y: 10, filter: 'blur(6px)' }}
              animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
              exit={{ opacity: 0, x: -16, filter: 'blur(6px)', transition: { duration: 0.18 } }}
              transition={{ ...spring, delay: Math.min(i, 6) * 0.03 }}
            >
              {editing === s.id ? (
                <ServerForm
                  server={s}
                  onSaved={() => {
                    setEditing(null)
                    toast(`Saved ${s.name}; it restarts now`)
                  }}
                  onCancel={() => setEditing(null)}
                />
              ) : (
                <ServerCard server={s} onEdit={() => (setEditing(s.id), setImporting(false))} toast={toast} />
              )}
            </motion.li>
          ))}
        </AnimatePresence>
      </ul>
    </div>
  )
}

/* ---------- one server ---------- */

function statusLine(s: McpServer) {
  switch (s.status.state) {
    case 'off':
      return 'Off'
    case 'starting':
      return 'Starting…'
    case 'connected': {
      const n = s.tools.length
      const on = s.tools.filter((t) => t.enabled).length
      return `Connected · ${n === on ? `${n} ${n === 1 ? 'tool' : 'tools'}` : `${on} of ${n} tools on`}`
    }
    case 'error':
      return 'Error'
  }
}

function ServerCard({ server: s, onEdit, toast }: { server: McpServer; onEdit: () => void; toast: (t: string) => void }) {
  const [open, setOpen] = useState(false)
  const [log, setLog] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const where = s.kind === 'stdio' ? [s.command, ...s.args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ') : s.url
  const act = (p: Promise<unknown>) => void p.catch((e) => toast(errText(e)))

  return (
    <div className={`mcp-server mcp-server--${s.status.state} ${s.enabled ? '' : 'mcp-server--disabled'}`}>
      <div className="mcp-server__head">
        <span className="mcp-server__dot" aria-hidden />
        <span className="mcp-server__icon" aria-hidden>
          {s.kind === 'stdio' ? <SquareTerminal size={14} /> : <Globe size={14} />}
        </span>
        <div className="mcp-server__text">
          <span className="mcp-server__name">
            {s.name}
            <span className="mcp-chip">{s.kind === 'stdio' ? 'Local' : 'Remote'}</span>
          </span>
          <span className="mcp-server__where" title={where}>
            {where}
          </span>
        </div>
        <span className="mcp-server__state" aria-live="polite">
          {statusLine(s)}
        </span>
        <Switch small on={s.enabled} label={`Use ${s.name}`} onToggle={() => act(setMcpEnabled(s.id, !s.enabled))} />
      </div>

      <AnimatePresence initial={false}>
        {s.status.state === 'error' && s.enabled && (
          <motion.div key="err" className="mcp__fold" {...fold}>
            <div className="mcp-server__error" role="alert">
              <span>{s.status.message}</span>
              <span className="mcp-server__error-actions">
                <button type="button" className="mcp-btn mcp-btn--small" onClick={() => act(restartMcp(s.id))}>
                  <RotateCw size={12} /> Retry
                </button>
                {!log && (
                  <button type="button" className="mcp-btn mcp-btn--small" onClick={() => setLog(true)}>
                    <ScrollText size={12} /> Show log
                  </button>
                )}
              </span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <div className="mcp-server__actions">
        <button type="button" className={`mcp-btn mcp-btn--small ${open ? 'mcp-btn--on' : ''}`} onClick={() => setOpen((o) => !o)} disabled={!s.tools.length} aria-expanded={open}>
          Tools{s.tools.length ? ` (${s.tools.length})` : ''}
          <motion.span initial={false} animate={{ rotate: open ? 180 : 0 }} transition={spring} style={{ display: 'inline-flex' }}>
            <ChevronDown size={12} />
          </motion.span>
        </button>
        <button type="button" className="mcp-btn mcp-btn--small" onClick={onEdit}>
          <Pencil size={12} /> Edit
        </button>
        <button type="button" className={`mcp-btn mcp-btn--small ${log ? 'mcp-btn--on' : ''}`} onClick={() => setLog((l) => !l)}>
          <ScrollText size={12} /> {log ? 'Hide log' : 'Show log'}
        </button>
        {s.enabled && s.status.state !== 'error' && (
          <button type="button" className="mcp-btn mcp-btn--small" onClick={() => act(restartMcp(s.id))} title="Stop the server and start it again">
            <RotateCw size={12} /> Restart
          </button>
        )}
        <button
          type="button"
          className={`mcp-btn mcp-btn--small mcp-btn--danger ${confirm ? 'mcp-btn--confirm' : ''}`}
          onClick={() => (confirm ? act(removeMcpServer(s.id)) : setConfirm(true))}
          onMouseLeave={() => setConfirm(false)}
          onBlur={() => setConfirm(false)}
        >
          <Trash2 size={12} /> {confirm ? 'Click again to remove' : 'Remove'}
        </button>
      </div>

      <div className="mcp-server__always">
        <span>
          <strong>Always allow</strong> — its tools run without asking, in every chat.
        </span>
        <Switch small on={s.alwaysAllow} label={`Always allow ${s.name}`} onToggle={() => act(setMcpAlways(s.id, !s.alwaysAllow))} />
      </div>

      <AnimatePresence initial={false}>
        {log && (
          <motion.div key="log" className="mcp__fold" {...fold}>
            <LogView id={s.id} state={s.status.state} />
          </motion.div>
        )}
        {open && s.tools.length > 0 && (
          <motion.div key="tools" className="mcp__fold" {...fold}>
            <ul className="mcp-tools">
              {s.tools.map((t) => (
                <li key={t.tool} className={`mcp-tool ${t.enabled ? 'mcp-tool--on' : ''}`}>
                  <span className="mcp-tool__text">
                    <span className="mcp-tool__name">
                      {t.title || t.tool}
                      {t.readOnly && <span className="mcp-chip mcp-chip--read">reads only</span>}
                    </span>
                    {t.description && <span className="mcp-tool__desc">{t.description}</span>}
                    <code className="mcp-tool__id">{t.name}</code>
                  </span>
                  <Switch small on={t.enabled} label={t.title || t.tool} onToggle={() => act(setMcpTool(s.id, t.tool, !t.enabled))} />
                </li>
              ))}
            </ul>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

/** The server's stderr and Altair's notes, refreshed while it's open. */
function LogView({ id, state }: { id: string; state: string }) {
  const [text, setText] = useState<string | null>(null)
  const pre = useRef<HTMLPreElement>(null)
  useEffect(() => {
    let live = true
    const read = () =>
      mcpLog(id).then(
        (t) => live && setText(t),
        () => live && setText(''),
      )
    void read()
    const timer = window.setInterval(read, 1500)
    return () => {
      live = false
      window.clearInterval(timer)
    }
  }, [id, state])
  useEffect(() => {
    const el = pre.current
    if (el) el.scrollTop = el.scrollHeight
  }, [text])
  return (
    <pre ref={pre} className="mcp-log" aria-label="Server log">
      {text === null ? 'Loading…' : text.trim() || '(The server has written nothing yet.)'}
    </pre>
  )
}

/* ---------- add / edit ---------- */

const emptyVar = (): McpVar => ({ name: '', value: '', secret: false })

function ServerForm({ server, onSaved, onCancel }: { server?: McpServer; onSaved: (name: string) => void; onCancel: () => void }) {
  const [name, setName] = useState(server?.name ?? '')
  const [kind, setKind] = useState<'stdio' | 'http'>(server?.kind ?? 'stdio')
  const [command, setCommand] = useState(server?.command ?? '')
  const [args, setArgs] = useState((server?.args ?? []).join('\n'))
  const [cwd, setCwd] = useState(server?.cwd ?? '')
  const [env, setEnv] = useState<McpVar[]>(server?.env ?? [])
  const [url, setUrl] = useState(server?.url ?? '')
  const [headers, setHeaders] = useState<McpVar[]>(server?.headers ?? [])
  const [initTimeout, setInitTimeout] = useState(String(server?.initTimeout ?? 30))
  const [callTimeout, setCallTimeout] = useState(String(server?.callTimeout ?? 120))
  const [more, setMore] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const first = useRef<HTMLInputElement>(null)
  useEffect(() => first.current?.focus(), [])

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    const input: McpServerInput = {
      id: server?.id,
      name,
      kind,
      command,
      args: args.split(/\r?\n/).filter((a) => a.trim()),
      cwd: cwd.trim() || undefined,
      env: env.filter((v) => v.name.trim() || v.value),
      url,
      headers: headers.filter((v) => v.name.trim() || v.value),
      initTimeout: Number(initTimeout) || undefined,
      callTimeout: Number(callTimeout) || undefined,
    }
    try {
      await saveMcpServer(input)
      onSaved(name.trim())
    } catch (err) {
      setError(errText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="mcp-form" onSubmit={submit} onKeyDown={(e) => e.key === 'Escape' && (e.stopPropagation(), onCancel())}>
      <div className="mcp-form__title">{server ? `Edit ${server.name}` : 'Add an MCP server'}</div>
      <label className="mcp-form__field">
        <span>Name</span>
        <input ref={first} className="mcp-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Files" maxLength={40} />
      </label>

      <div className="file-mode__seg mcp-form__kind" role="radiogroup" aria-label="Kind of server">
        {(
          [
            ['stdio', 'Local program', SquareTerminal],
            ['http', 'Remote (URL)', Globe],
          ] as const
        ).map(([k, label, Icon]) => (
          <button key={k} type="button" role="radio" aria-checked={kind === k} className={`file-mode__opt ${kind === k ? 'file-mode__opt--on' : ''}`} onClick={() => setKind(k)}>
            {kind === k && <motion.span layoutId={`mcp-kind-${server?.id ?? 'new'}`} className="file-mode__glow" transition={{ type: 'spring', stiffness: 520, damping: 38 }} />}
            <Icon size={14} aria-hidden />
            <span>{label}</span>
          </button>
        ))}
      </div>

      <AnimatePresence mode="popLayout" initial={false}>
        {kind === 'stdio' ? (
          <motion.div key="stdio" className="mcp-form__group" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.18 }}>
            <label className="mcp-form__field">
              <span>Command</span>
              <input className="mcp-input mcp-input--mono" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx, uvx, node or a full path" spellCheck={false} />
            </label>
            <label className="mcp-form__field">
              <span>Arguments, one per line</span>
              <textarea className="mcp-input mcp-input--mono" rows={3} value={args} onChange={(e) => setArgs(e.target.value)} placeholder={'-y\n@scope/some-mcp-server'} spellCheck={false} />
            </label>
            <label className="mcp-form__field">
              <span>Working folder (optional)</span>
              <input className="mcp-input mcp-input--mono" value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="C:\path\to\folder" spellCheck={false} />
            </label>
            <VarRows label="Environment variables" noun="variable" vars={env} onChange={setEnv} />
            <p className="mcp-form__help">It runs without a window and stops when Altair closes. What it prints to stderr is in its log.</p>
          </motion.div>
        ) : (
          <motion.div key="http" className="mcp-form__group" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -8 }} transition={{ duration: 0.18 }}>
            <label className="mcp-form__field">
              <span>URL</span>
              <input className="mcp-input mcp-input--mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/mcp" spellCheck={false} />
            </label>
            <VarRows label="Headers" noun="header" vars={headers} onChange={setHeaders} />
            <p className="mcp-form__help">For servers that take a token or header, e.g. Authorization: Bearer … (lock it to keep it in Windows Credential Manager). Sign-in pages (OAuth) aren't supported.</p>
          </motion.div>
        )}
      </AnimatePresence>

      <button type="button" className="mcp-form__more" onClick={() => setMore((m) => !m)} aria-expanded={more}>
        <motion.span initial={false} animate={{ rotate: more ? 180 : 0 }} transition={spring} style={{ display: 'inline-flex' }}>
          <ChevronDown size={13} />
        </motion.span>
        Timeouts
      </button>
      <AnimatePresence initial={false}>
        {more && (
          <motion.div key="more" className="mcp__fold" {...fold}>
            <div className="mcp-form__row">
              <label className="mcp-form__field">
                <span>Start (s)</span>
                <input className="mcp-input" type="number" min={5} max={3600} value={initTimeout} onChange={(e) => setInitTimeout(e.target.value)} />
              </label>
              <label className="mcp-form__field">
                <span>Each call (s)</span>
                <input className="mcp-input" type="number" min={5} max={3600} value={callTimeout} onChange={(e) => setCallTimeout(e.target.value)} />
              </label>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <AnimatePresence initial={false}>
        {error && (
          <motion.p key="e" className="mcp-form__error" role="alert" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}>
            {error}
          </motion.p>
        )}
      </AnimatePresence>

      <div className="mcp-form__buttons">
        <button type="submit" className="mcp-btn mcp-btn--primary" disabled={busy}>
          {busy ? 'Saving…' : server ? 'Save and restart' : 'Add and start'}
        </button>
        <button type="button" className="mcp-btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  )
}

/** Name / value rows; a locked row is a secret (kept in Credential Manager, never shown again). */
function VarRows({ label, noun, vars, onChange }: { label: string; noun: string; vars: McpVar[]; onChange: (v: McpVar[]) => void }) {
  const set = (i: number, patch: Partial<McpVar>) => onChange(vars.map((v, j) => (j === i ? { ...v, ...patch } : v)))
  return (
    <div className="mcp-vars">
      <span className="mcp-vars__label">{label}</span>
      <AnimatePresence initial={false}>
        {vars.map((v, i) => (
          <motion.div
            key={i}
            className="mcp-var"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.18 }}
          >
            <input className="mcp-input mcp-input--mono" value={v.name} onChange={(e) => set(i, { name: e.target.value })} placeholder="NAME" spellCheck={false} aria-label={`${noun} name`} />
            <input
              className="mcp-input mcp-input--mono"
              type={v.secret ? 'password' : 'text'}
              value={v.value}
              onChange={(e) => set(i, { value: e.target.value })}
              placeholder={v.secret && v.saved ? 'saved' : 'value'}
              spellCheck={false}
              autoComplete="off"
              aria-label={`${noun} value`}
            />
            <button
              type="button"
              className={`mcp-icon-btn ${v.secret ? 'mcp-icon-btn--on' : ''}`}
              onClick={() => set(i, { secret: !v.secret, value: v.secret && v.saved && !v.value ? '' : v.value })}
              title={v.secret ? 'Secret: kept in Windows Credential Manager, never shown again' : 'Make it a secret'}
              aria-pressed={v.secret}
            >
              {v.secret ? <Lock size={13} /> : <LockOpen size={13} />}
            </button>
            <button type="button" className="mcp-icon-btn" onClick={() => onChange(vars.filter((_, j) => j !== i))} title={`Remove this ${noun}`}>
              <X size={13} />
            </button>
            {v.secret && v.saved && !v.value && (
              <span className="mcp-var__saved">
                <KeyRound size={11} /> saved — leave empty to keep it
              </span>
            )}
          </motion.div>
        ))}
      </AnimatePresence>
      <button type="button" className="mcp-btn mcp-btn--small mcp-btn--ghost" onClick={() => onChange([...vars, emptyVar()])}>
        <Plus size={12} /> Add {noun}
      </button>
    </div>
  )
}

/* ---------- import ---------- */

const EXAMPLE = `{
  "mcpServers": {
    "files": { "command": "npx", "args": ["-y", "some-mcp-server"], "env": {} },
    "remote": { "url": "https://example.com/mcp", "headers": { "Authorization": "Bearer …" } }
  }
}`

function ImportPanel({ onDone, onCancel }: { onDone: (r: { added: string[]; skipped: string[] }) => void; onCancel: () => void }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const go = async () => {
    setBusy(true)
    setError('')
    try {
      onDone(await importMcp(text))
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="mcp-form">
      <div className="mcp-form__title">Import servers from JSON</div>
      <textarea className="mcp-input mcp-input--mono" rows={7} value={text} onChange={(e) => setText(e.target.value)} placeholder={EXAMPLE} spellCheck={false} autoFocus />
      <p className="mcp-form__help">Values of keys, tokens and Authorization headers are moved into Windows Credential Manager.</p>
      {error && (
        <p className="mcp-form__error" role="alert">
          {error}
        </p>
      )}
      <div className="mcp-form__buttons">
        <button type="button" className="mcp-btn mcp-btn--primary" disabled={busy || !text.trim()} onClick={go}>
          {busy ? 'Importing…' : 'Import'}
        </button>
        <button type="button" className="mcp-btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  )
}
