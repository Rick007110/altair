import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { AnimatePresence, motion, useAnimate } from 'motion/react'
import { Check, ExternalLink, KeyRound, LoaderCircle, RotateCcw, Trash2, X, Zap } from 'lucide-react'
import { clearKey, openExternal, setProvider, testProvider } from '../lib/api'
import { PROVIDERS, type ProviderMeta, isLocalKeyMissing } from '../lib/providers'
import type { ModelInfo, ProviderProblem, ProviderState } from '../lib/types'
import { KeyField } from './KeyField'

interface Props {
  providers: ProviderState[]
  models: ModelInfo[]
  problems: ProviderProblem[]
  /** Reload providers and models after a change. */
  onChanged: () => void
  toast: (text: string) => void
}

type Check = { state: 'checking' } | { state: 'ok'; count: number } | { state: 'error'; message: string; status: number }
type Tone = 'ok' | 'off' | 'err' | 'busy'

const plural = (n: number) => `${n} ${n === 1 ? 'model' : 'models'}`

/** A local server that simply isn't up (vs. one that answers with an error). */
const isDown = (c: { message: string; status: number }) =>
  c.status === 0 || c.status === 502 || c.status === 503 || c.status === 504 || /connect|refused|reach|running|timed? ?out|econn|network/i.test(c.message)

/** `Run \`lms server start\`` → text with <code> bits. */
function richText(text: string): ReactNode[] {
  return text.split(/`([^`]+)`/).map((part, i) => (i % 2 ? <code key={i}>{part}</code> : part))
}

export function ProvidersSection({ providers, models, problems, onChanged, toast }: Props) {
  const [checks, setChecks] = useState<Record<string, Check>>({})
  const countOf = (id: string) => models.filter((m) => m.provider === id).length
  const modelsRef = useRef(models)
  modelsRef.current = models

  const runTest = useCallback(
    async (id: string): Promise<Check> => {
      setChecks((c) => ({ ...c, [id]: { state: 'checking' } }))
      let result: Check
      try {
        const count = await testProvider(id)
        result = { state: 'ok', count }
        // It answers but its models aren't in the picker yet (just started): reload.
        if (count > 0 && !modelsRef.current.some((m) => m.provider === id)) onChanged()
      } catch (e) {
        const err = e as Error & { status?: number }
        result = { state: 'error', message: err.message || 'Failed', status: err.status ?? 500 }
      }
      setChecks((c) => ({ ...c, [id]: result }))
      return result
    },
    [onChanged],
  )

  // Local servers don't report problems when they're off, so ask them when the panel opens.
  useEffect(() => {
    for (const p of providers) {
      const meta = PROVIDERS.find((m) => m.id === p.id)
      const askable = p.local || (meta?.kind === 'custom' && p.baseUrl)
      if (askable && !modelsRef.current.some((m) => m.provider === p.id)) void runTest(p.id)
    }
  }, [providers.length > 0]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <motion.div className="provs" initial="hidden" animate="show" variants={{ show: { transition: { staggerChildren: 0.05, delayChildren: 0.18 } } }}>
      {PROVIDERS.map((meta) => {
        const state = providers.find((p) => p.id === meta.id)
        return (
          <ProviderCard
            key={meta.id}
            meta={meta}
            state={state}
            count={countOf(meta.id)}
            problem={problems.find((p) => p.provider === meta.id)}
            check={checks[meta.id]}
            onTest={() => runTest(meta.id)}
            onChanged={onChanged}
            toast={toast}
          />
        )
      })}
    </motion.div>
  )
}

function statusOf(meta: ProviderMeta, state: ProviderState | undefined, count: number, problem?: ProviderProblem, check?: Check) {
  const s = (tone: Tone, label: string, title?: string) => ({ tone, label, title: title ?? label })
  if (count > 0) return s('ok', `Connected · ${plural(count)}`)
  if (check?.state === 'checking') return s('busy', 'Checking…')
  // Local / custom servers get asked as soon as the panel opens.
  if (!check && state && meta.kind !== 'cloud' && (meta.kind === 'local' || state.baseUrl)) return s('busy', 'Checking…')
  if (meta.kind === 'cloud' && !state?.hasKey) return s('off', 'No key')
  if (meta.kind === 'custom' && !state?.baseUrl) return s('off', 'Not set up')
  const turnedAway = isLocalKeyMissing(meta.id, problem?.status ?? (check?.state === 'error' ? check.status : undefined))
  if (turnedAway && !state?.hasKey) return s('off', 'Needs key', `${meta.name} is running and asks for its API key`)
  if (turnedAway) return s('err', 'Key rejected', problem?.message ?? (check?.state === 'error' ? check.message : undefined))
  if (problem) return s('err', `Error: ${problem.message}`)
  if (check?.state === 'error') {
    if (meta.kind !== 'cloud' && isDown(check)) return s('off', 'Not running', check.message)
    return s('err', `Error: ${check.message}`)
  }
  if (check?.state === 'ok') return s('ok', `Connected · ${plural(check.count)}`)
  return s('off', meta.kind === 'local' ? 'Not running' : 'No models')
}

interface CardProps {
  meta: ProviderMeta
  state?: ProviderState
  count: number
  problem?: ProviderProblem
  check?: Check
  onTest: () => Promise<Check>
  onChanged: () => void
  toast: (text: string) => void
}

const cardVariants = {
  hidden: { opacity: 0, y: 14, scale: 0.98 },
  show: { opacity: 1, y: 0, scale: 1, transition: { type: 'spring', stiffness: 380, damping: 30 } },
} as const

function ProviderCard({ meta, state, count, problem, check, onTest, onChanged, toast }: CardProps) {
  const name = (meta.kind === 'custom' && state?.name) || meta.name
  const status = statusOf(meta, state, count, problem, check)
  const [keyOpen, setKeyOpen] = useState(false)
  const hasKey = Boolean(state?.hasKey)
  const testable = meta.kind === 'cloud' ? hasKey : meta.kind === 'local' || Boolean(state?.baseUrl)

  const save = async (opts: { url?: string; name?: string }, done: string) => {
    await setProvider(meta.id, opts)
    toast(done)
    onChanged()
    if (meta.kind !== 'cloud') void onTest()
  }

  return (
    <motion.div className={`prov prov--${status.tone}`} variants={cardVariants} style={{ '--dot': meta.color } as CSSProperties}>
      <div className="prov__head">
        <span className={`prov-dot ${status.tone === 'ok' ? 'prov-dot--live' : ''}`} />
        <span className="prov__name">{name}</span>
        {meta.kind === 'local' && <span className="prov__tag">local</span>}
        <StatusPill tone={status.tone} label={status.label} title={status.title} />
      </div>
      <p className="prov__help">{richText(meta.help)}</p>

        <>
          {meta.kind === 'custom' && (
            <InlineField
              label="Name"
              value={state?.name && state.name !== meta.name ? state.name : ''}
              placeholder="e.g. OpenRouter"
              onSave={(v) => save({ name: v }, v ? `Custom provider is now called ${v}` : 'Custom provider name reset')}
            />
          )}
          {meta.kind !== 'cloud' && (
            <InlineField
              label="URL"
              mono
              value={state?.baseUrl ?? meta.defaultUrl ?? ''}
              placeholder={meta.defaultUrl ?? 'https://…/v1'}
              defaultValue={meta.defaultUrl}
              onSave={(v) => save({ url: v }, v ? `${name} URL saved` : meta.defaultUrl ? `${name} URL reset to default` : `${name} URL cleared`)}
            />
          )}
          <div className="prov__actions">
            {(meta.kind !== 'local' || meta.keyEnv) && (
              <motion.button type="button" className={`pill-btn ${keyOpen ? 'pill-btn--on' : ''}`} onClick={() => setKeyOpen((o) => !o)} whileTap={{ scale: 0.95 }}>
                <KeyRound size={13} /> {hasKey ? 'Replace key' : meta.kind === 'custom' ? 'Add key (optional)' : 'Add key'}
              </motion.button>
            )}
            {testable && <TestButton check={check} onTest={onTest} />}
            {meta.keyUrl && !hasKey && <GetKey url={meta.keyUrl} />}
            {hasKey && (
              <RemoveButton
                onConfirm={async () => {
                  try {
                    await clearKey(meta.id)
                    toast(`${name} key removed`)
                    onChanged()
                  } catch (e) {
                    toast((e as Error).message)
                  }
                }}
              />
            )}
          </div>
          <AnimatePresence initial={false}>
            {keyOpen && (
              <motion.div
                className="prov__expand"
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ type: 'spring', stiffness: 380, damping: 34 }}
              >
                <KeyField
                  compact
                  autoFocus
                  provider={meta.id}
                  name={name}
                  placeholder={meta.keyPlaceholder}
                  onCancel={() => setKeyOpen(false)}
                  onSaved={() => {
                    setKeyOpen(false)
                    toast(`${name} connected`)
                    onChanged()
                  }}
                />
              </motion.div>
            )}
          </AnimatePresence>
        </>
    </motion.div>
  )
}

function StatusPill({ tone, label, title }: { tone: Tone; label: string; title: string }) {
  return (
    <motion.span layout className={`prov-pill prov-pill--${tone}`} title={title} transition={{ type: 'spring', stiffness: 500, damping: 34 }}>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={label}
          className="prov-pill__inner"
          initial={{ y: 10, opacity: 0, filter: 'blur(3px)' }}
          animate={{ y: 0, opacity: 1, filter: 'blur(0px)' }}
          exit={{ y: -10, opacity: 0, filter: 'blur(3px)' }}
          transition={{ duration: 0.2 }}
        >
          {tone === 'busy' ? <LoaderCircle size={11} className="spin" /> : <i className="prov-pill__led" />}
          <span className="prov-pill__label">{label}</span>
        </motion.span>
      </AnimatePresence>
    </motion.span>
  )
}

/** "Test" → spinner → ✓ N models / ✗ reason for a few seconds, then back. */
function TestButton({ check, onTest }: { check?: Check; onTest: () => Promise<Check> }) {
  const [result, setResult] = useState<Check | null>(null)
  const timer = useRef(0)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const busy = check?.state === 'checking'

  const run = async () => {
    if (busy) return
    setResult(null)
    window.clearTimeout(timer.current)
    const r = await onTest()
    setResult(r)
    timer.current = window.setTimeout(() => setResult(null), 3500)
  }

  const view = busy ? 'busy' : result ? result.state : 'idle'
  return (
    <motion.button
      type="button"
      layout
      className={`pill-btn test-btn test-btn--${view}`}
      onClick={run}
      disabled={busy}
      whileTap={{ scale: 0.95 }}
      title={result?.state === 'error' ? result.message : undefined}
      transition={{ type: 'spring', stiffness: 500, damping: 34 }}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={view}
          className="key-submit__inner"
          initial={{ scale: 0.6, opacity: 0, y: 6 }}
          animate={{ scale: 1, opacity: 1, y: 0 }}
          exit={{ scale: 0.6, opacity: 0, y: -6 }}
          transition={{ type: 'spring', stiffness: 520, damping: 28 }}
        >
          {view === 'busy' && (
            <>
              <LoaderCircle size={13} className="spin" /> Testing
            </>
          )}
          {view === 'idle' && (
            <>
              <Zap size={13} /> Test
            </>
          )}
          {result?.state === 'ok' && (
            <>
              <Check size={13} /> {plural(result.count)}
            </>
          )}
          {result?.state === 'error' && (
            <>
              <X size={13} /> <span className="test-btn__msg">{isDown(result) ? 'Not running' : result.message}</span>
            </>
          )}
        </motion.span>
      </AnimatePresence>
    </motion.button>
  )
}

function GetKey({ url }: { url: string }) {
  return (
    <button type="button" className="link-btn" onClick={() => void openExternal(url)}>
      Get a key <ExternalLink size={12} />
    </button>
  )
}

/** Two clicks, like deleting a chat. */
function RemoveButton({ onConfirm }: { onConfirm: () => void }) {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return
    const t = window.setTimeout(() => setArmed(false), 3000)
    return () => window.clearTimeout(t)
  }, [armed])
  return (
    <motion.button
      type="button"
      className={`prov-remove ${armed ? 'prov-remove--armed' : ''}`}
      onClick={() => (armed ? (setArmed(false), onConfirm()) : setArmed(true))}
      onMouseLeave={() => setArmed(false)}
      whileTap={{ scale: 0.94 }}
      title={armed ? 'Click again to remove the key' : 'Remove the key'}
    >
      <Trash2 size={13} />
      {armed ? 'Confirm' : 'Remove'}
    </motion.button>
  )
}

/** Text input that saves on blur or Enter; Escape puts the saved value back. */
function InlineField({
  label,
  value,
  placeholder,
  mono,
  defaultValue,
  onSave,
}: {
  label: string
  value: string
  placeholder?: string
  mono?: boolean
  /** Shows a reset button while the value differs from this. */
  defaultValue?: string
  onSave: (value: string) => Promise<void>
}) {
  const [draft, setDraft] = useState(value)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [scope, animate] = useAnimate<HTMLLabelElement>()
  useEffect(() => setDraft(value), [value])

  const commit = async (next: string) => {
    if (busy || next === value) return
    setBusy(true)
    setError('')
    try {
      await onSave(next)
    } catch (e) {
      setError((e as Error).message)
      animate(scope.current, { x: [0, -8, 7, -4, 3, 0] }, { duration: 0.35 })
    } finally {
      setBusy(false)
    }
  }

  const showReset = defaultValue !== undefined && value !== defaultValue && value !== ''
  return (
    <div className="prov-field">
      <label ref={scope} className={`prov-input ${error ? 'prov-input--error' : ''}`}>
        <span className="prov-input__label">{label}</span>
        <input
          value={draft}
          placeholder={placeholder}
          spellCheck={false}
          autoComplete="off"
          className={mono ? 'mono' : undefined}
          disabled={busy}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => void commit(draft.trim())}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void commit(draft.trim())
            } else if (e.key === 'Escape' && draft !== value) {
              e.stopPropagation()
              setDraft(value)
              setError('')
            }
          }}
        />
        <AnimatePresence initial={false} mode="popLayout">
          {busy ? (
            <motion.span key="busy" className="prov-input__icon" initial={{ scale: 0 }} animate={{ scale: 1 }} exit={{ scale: 0 }}>
              <LoaderCircle size={13} className="spin" />
            </motion.span>
          ) : (
            showReset && (
              <motion.button
                key="reset"
                type="button"
                className="prov-input__icon prov-input__reset"
                onClick={() => void commit('')}
                aria-label="Reset to default"
                title={`Reset to ${defaultValue}`}
                initial={{ scale: 0, rotate: 90 }}
                animate={{ scale: 1, rotate: 0 }}
                exit={{ scale: 0, rotate: 90 }}
                whileHover={{ rotate: -120 }}
              >
                <RotateCcw size={13} />
              </motion.button>
            )
          )}
        </AnimatePresence>
      </label>
      <AnimatePresence>
        {error && (
          <motion.p className="key-error" role="alert" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }}>
            {error}
          </motion.p>
        )}
      </AnimatePresence>
    </div>
  )
}

