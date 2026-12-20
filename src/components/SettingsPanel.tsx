import { useEffect, useRef, useState } from 'react'
import { autoReloadOn, setAutoReload } from '../lib/autoReload'
import { AnimatePresence, motion } from 'motion/react'
import { Clapperboard, Feather, FolderOpen, MonitorSmartphone, Plug, RefreshCw, Shapes, ShieldCheck, Sparkles, Thermometer, Trash, TriangleAlert, Wrench, X, Zap } from 'lucide-react'
import type { ModelInfo, ProviderProblem, ProviderState, Settings } from '../lib/types'
import { isClaudeModel } from '../lib/providers'
import { ProvidersSection } from './ProvidersSection'
import { McpSettings } from './McpSettings'
import { EffortControl } from './EffortControl'
import { SearchKeyRow } from './SearchKey'
import { USER_TOOLS as TOOLS, type Tool } from '../lib/tools'
import { checkForUpdate, installUpdate, useUpdates } from '../lib/updates'
import { openWhatsNew } from '../lib/changelog'
import { attachmentsUsage, recordingsUsage } from '../lib/api'
import { formatBytes } from '../lib/attachments'
import { CheckpointUsage } from './Changes'
import './workspace.css'

interface Props {
  settings: Settings
  onChange: (s: Settings) => void
  onClose: () => void
  onClearAll: () => void
  chatCount: number
  providers: ProviderState[]
  models: ModelInfo[]
  problems: ProviderProblem[]
  /** Reload providers and models after a change in the Providers section. */
  onProvidersChanged: () => void
  toast: (text: string) => void
}

export function SettingsPanel({
  settings,
  onChange,
  onClose,
  onClearAll,
  chatCount,
  providers,
  models,
  problems,
  onProvidersChanged,
  toast,
}: Props) {
  const [confirm, setConfirm] = useState(false)
  /** Attachment files kept on this PC; null until known (or when Rust can't say). */
  const [usage, setUsage] = useState<{ count: number; bytes: number } | null>(null)
  /** Screen recordings kept on this PC; null until known. */
  const [recUsage, setRecUsage] = useState<{ count: number; bytes: number } | null>(null)
  const [usageEpoch, setUsageEpoch] = useState(0)
  useEffect(() => {
    let live = true
    attachmentsUsage().then(
      (u) => live && setUsage(u),
      () => live && setUsage(null),
    )
    recordingsUsage().then(
      (u) => live && setRecUsage(u),
      () => live && setRecUsage(null),
    )
    return () => {
      live = false
    }
  }, [chatCount, usageEpoch])
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => onChange({ ...settings, [k]: v })

  const panel = useRef<HTMLElement>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  // Keep Tab inside the dialog.
  const trapFocus = (e: React.KeyboardEvent) => {
    if (e.key !== 'Tab' || !panel.current) return
    const items = panel.current.querySelectorAll<HTMLElement>('button:not(:disabled), textarea, input:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])')
    if (!items.length) return
    const first = items[0]
    const last = items[items.length - 1]
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }

  const pct = (settings.temperature / 2) * 100
  // Claude ignores temperature; it gets an effort level instead.
  const claude = isClaudeModel(settings.model)

  return (
    <>
      <motion.div className="scrim" onClick={onClose} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} />
      <motion.aside
        className="panel"
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        onKeyDown={trapFocus}
        initial={{ x: '105%' }}
        animate={{ x: 0 }}
        exit={{ x: '105%' }}
        transition={{ type: 'spring', stiffness: 320, damping: 34 }}
      >
        <div className="panel__head">
          <h2>Settings</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close" autoFocus>
            <X size={18} />
          </button>
        </div>

        <motion.div
          className="panel__body"
          initial="hidden"
          animate="show"
          variants={{ show: { transition: { staggerChildren: 0.06, delayChildren: 0.1 } } }}
        >
          <Section>
            <label className="field-label" htmlFor="sys">
              System prompt
            </label>
            <p className="field-help">Give the assistant a personality or standing instructions.</p>
            <textarea
              id="sys"
              className="field"
              rows={6}
              value={settings.systemPrompt}
              placeholder="e.g. You are a helpful assistant who keeps answers short and has a sense of humor."
              onChange={(e) => set('systemPrompt', e.target.value)}
            />
          </Section>

          <Section>
            {/* Temperature and Effort trade places when the model's provider changes. */}
            <AnimatePresence initial={false}>
              {claude ? (
                <motion.div key="effort" className="swap" {...swap}>
                  <EffortControl value={settings.effort} onChange={(v) => set('effort', v)} />
                </motion.div>
              ) : (
                <motion.div key="temp" className="swap" {...swap}>
                  <div className="field-row">
                    <label className="field-label" htmlFor="temp">
                      <Thermometer size={15} /> Temperature
                    </label>
                    <motion.span key={settings.temperature} className="temp-val" initial={{ scale: 1.3, color: '#7cdcff' }} animate={{ scale: 1, color: '#eaf0fa' }}>
                      {settings.temperature.toFixed(1)}
                    </motion.span>
                  </div>
                  <p className="field-help">Low = precise and predictable. High = creative and wild.</p>
                  <input
                    id="temp"
                    type="range"
                    className="range"
                    min={0}
                    max={2}
                    step={0.1}
                    value={settings.temperature}
                    style={{ '--pct': `${pct}%` } as React.CSSProperties}
                    onChange={(e) => set('temperature', Number(e.target.value))}
                  />
                  <div className="range-labels">
                    <span>Precise</span>
                    <span>Balanced</span>
                    <span>Chaos</span>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </Section>

          <Section>
            <div className="field-row">
              <div>
                <div className="field-label">
                  <Sparkles size={15} /> Background effects
                </div>
                <p className="field-help">Aurora, spotlight and grain. Off = calmer and lighter on the battery.</p>
              </div>
              <Switch on={settings.effects} label="Background effects" onToggle={() => set('effects', !settings.effects)} />
            </div>
          </Section>

          <Section>
            <div className="field-row">
              <div>
                <div className="field-label">
                  <Shapes size={15} /> Diagrams, charts and widgets
                </div>
                <p className="field-help">Let replies draw diagrams, charts and small interactive widgets.</p>
              </div>
              <Switch on={settings.visuals} label="Diagrams, charts and widgets" onToggle={() => set('visuals', !settings.visuals)} />
            </div>
          </Section>

          <Section>
            <ToolsSection value={settings.tools} onChange={(tools) => set('tools', tools)} />
          </Section>

          <Section>
            <McpSettings toast={toast} />
          </Section>

          <Section>
            <div className="field-row">
              <div>
                <div className="field-label">
                  <Feather size={15} /> Light mode for local models
                </div>
                <p className="field-help">Leaves out diagrams and the general tools for models on your own PC, so the first word comes much sooner. File tools still work when a chat has a folder.</p>
              </div>
              <Switch on={settings.localLight} label="Light mode for local models" onToggle={() => set('localLight', !settings.localLight)} />
            </div>
          </Section>

          <Section>
            <div className="field-label">
              <Plug size={15} /> Providers
            </div>
            <p className="field-help">
              Keys are checked with the provider, then stored in Windows Credential Manager on this PC.
            </p>
            <ProvidersSection providers={providers} models={models} problems={problems} onChanged={onProvidersChanged} toast={toast} />
          </Section>

          <Section>
            <UpdatesRow />
          </Section>

          <Section>
            <div className="field-label">Data</div>
            <p className="field-help">
              {chatCount} {chatCount === 1 ? 'conversation' : 'conversations'} saved on this PC
              {usage && usage.count > 0 ? (
                <>
                  , with {usage.count} {usage.count === 1 ? 'attachment' : 'attachments'} ({formatBytes(usage.bytes)})
                </>
              ) : null}
              {recUsage && recUsage.count > 0 ? (
                <>
                  {usage && usage.count > 0 ? ' and ' : ', with '}
                  {recUsage.count} screen {recUsage.count === 1 ? 'recording' : 'recordings'} ({formatBytes(recUsage.bytes)})
                </>
              ) : null}
              .
            </p>
            <CheckpointUsage epoch={chatCount * 1000 + usageEpoch} />
            <button
              className={`danger-btn ${confirm ? 'danger-btn--confirm' : ''}`}
              disabled={chatCount === 0}
              onClick={() => {
                if (!confirm) return setConfirm(true)
                onClearAll()
                setConfirm(false)
                // The files are deleted in the background; look again once that's had a moment.
                window.setTimeout(() => setUsageEpoch((n) => n + 1), 600)
              }}
              onMouseLeave={() => setConfirm(false)}
            >
              <Trash size={15} />
              {confirm ? 'Click again to delete everything' : 'Delete all conversations'}
            </button>
          </Section>
        </motion.div>
      </motion.aside>
    </>
  )
}

/** Collapse one control while the other grows in, with a blur in between. */
const swap = {
  initial: { height: 0, opacity: 0, filter: 'blur(8px)', y: 10 },
  animate: { height: 'auto', opacity: 1, filter: 'blur(0px)', y: 0 },
  exit: { height: 0, opacity: 0, filter: 'blur(8px)', y: -10 },
  transition: { type: 'spring', stiffness: 260, damping: 32 },
} as const

function Switch({ on, label, onToggle, small }: { on: boolean; label: string; onToggle: () => void; small?: boolean }) {
  return (
    <button className={`switch ${on ? 'switch--on' : ''} ${small ? 'switch--sm' : ''}`} role="switch" aria-checked={on} aria-label={label} onClick={onToggle}>
      <motion.span layout className="switch__knob" transition={{ type: 'spring', stiffness: 700, damping: 30 }} />
    </button>
  )
}

/** Reload the preview after the AI (or Undo/Redo) changes files. */
function AutoReload() {
  const [on, setOn] = useState(autoReloadOn)
  return (
    <div className="file-mode auto-reload">
      <div className="auto-reload__text">
        <div className="field-label">Update the preview after changes</div>
        <p className="field-help">When the AI edits a file, or you undo or redo, the page updates: CSS and HTML changes in place, without a reload; JavaScript with a reload. Sites with live reload update by themselves.</p>
      </div>
      <Switch
        on={on}
        label="Update the preview after changes"
        onToggle={() => {
          setAutoReload(!on)
          setOn(!on)
        }}
      />
    </div>
  )
}

/** Master switch plus one switch per tool; the list folds away when tools are off. */
function ToolsSection({ value, onChange }: { value: Settings['tools']; onChange: (t: Settings['tools']) => void }) {
  const toggle = (name: string) =>
    onChange({ ...value, off: value.off.includes(name) ? value.off.filter((n) => n !== name) : [...value.off, name] })
  const count = TOOLS.filter((t) => !value.off.includes(t.name)).length

  return (
    <>
      <div className="field-row">
        <div>
          <div className="field-label">
            <Wrench size={15} /> Let the AI use tools
          </div>
          <p className="field-help">
            {value.enabled
              ? `It can call ${count === TOOLS.length ? 'these' : `${count} of these`} while it answers, and shows you each call.`
              : 'Off: the AI answers from what it knows, without checking anything.'}
          </p>
        </div>
        <Switch on={value.enabled} label="Let the AI use tools" onToggle={() => onChange({ ...value, enabled: !value.enabled })} />
      </div>

      <AnimatePresence initial={false}>
        {value.enabled && (
          <motion.div key="tools" className="swap" {...swap}>
            <ul className="tool-opts">
              {GENERAL.map((t, i) => (
                <ToolOpt key={t.name} tool={t} on={!value.off.includes(t.name)} index={i} onToggle={() => toggle(t.name)} />
              ))}
            </ul>
            {!value.off.includes('web_search') && <SearchKeyRow />}

            <div className="tool-group">
              <FolderOpen size={13} aria-hidden />
              <span>In your workspace folder</span>
            </div>
            <p className="field-help tool-group__help">Offered when the chat has a folder (pick one above the message box).</p>
            <ul className="tool-opts tool-opts--ws">
              {IN_WORKSPACE.map((t, i) => (
                <ToolOpt key={t.name} tool={t} on={!value.off.includes(t.name)} index={GENERAL.length + i} onToggle={() => toggle(t.name)} />
              ))}
            </ul>

            <FileMode auto={!value.askWrites} onChange={(auto) => onChange({ ...value, askWrites: !auto })} />

            <div className="tool-group">
              <MonitorSmartphone size={13} aria-hidden />
              <span>In the preview</span>
            </div>
            <p className="field-help tool-group__help">Offered while the chat’s preview is open (Preview in the top bar). They never ask: they only act inside the local page.</p>
            <ul className="tool-opts tool-opts--ws">
              {IN_PREVIEW.map((t, i) => (
                <ToolOpt key={t.name} tool={t} on={!value.off.includes(t.name)} index={GENERAL.length + IN_WORKSPACE.length + i} onToggle={() => toggle(t.name)} />
              ))}
            </ul>

            <AutoReload />

            <div className="tool-group">
              <Clapperboard size={13} aria-hidden />
              <span>In screen recordings</span>
            </div>
            <p className="field-help tool-group__help">Offered when the chat has a recording of the preview (the red dot in the preview’s toolbar).</p>
            <ul className="tool-opts tool-opts--ws">
              {IN_RECORDINGS.map((t, i) => (
                <ToolOpt
                  key={t.name}
                  tool={t}
                  on={!value.off.includes(t.name)}
                  index={GENERAL.length + IN_WORKSPACE.length + IN_PREVIEW.length + i}
                  onToggle={() => toggle(t.name)}
                />
              ))}
            </ul>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  )
}

const GENERAL = TOOLS.filter((t) => !t.workspace && !t.preview && !t.recording)
const IN_WORKSPACE = TOOLS.filter((t) => t.workspace)
const IN_PREVIEW = TOOLS.filter((t) => t.preview)
const IN_RECORDINGS = TOOLS.filter((t) => t.recording)

function ToolOpt({ tool: t, on, index, onToggle }: { tool: Tool; on: boolean; index: number; onToggle: () => void }) {
  return (
    <motion.li
      className={`tool-opt ${on ? 'tool-opt--on' : ''}`}
      style={{ '--tone': t.tone } as React.CSSProperties}
      initial={{ opacity: 0, x: 18, filter: 'blur(6px)' }}
      animate={{ opacity: 1, x: 0, filter: 'blur(0px)' }}
      exit={{ opacity: 0, x: -12, filter: 'blur(6px)' }}
      transition={{ type: 'spring', stiffness: 380, damping: 30, delay: 0.05 + index * 0.04 }}
    >
      <motion.span
        className="tool-opt__icon"
        initial={false}
        animate={{ scale: on ? 1 : 0.88, rotate: on ? 0 : -12 }}
        transition={{ type: 'spring', stiffness: 500, damping: 18 }}
        aria-hidden
      >
        <t.icon size={15} strokeWidth={2.2} />
      </motion.span>
      <span className="tool-opt__text">
        <span className="tool-opt__name">{t.title}</span>
        <span className="tool-opt__blurb">{t.blurb}</span>
      </span>
      <Switch small on={on} label={t.title} onToggle={onToggle} />
    </motion.li>
  )
}

const MODES = [
  { auto: false, label: 'Ask before changes', icon: ShieldCheck },
  { auto: true, label: 'Auto', icon: Zap },
] as const

/** Ask (writes and edits show a card) or Auto (they just run). Commands always ask. */
function FileMode({ auto, onChange }: { auto: boolean; onChange: (auto: boolean) => void }) {
  const buttons = useRef<(HTMLButtonElement | null)[]>([])
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return
    e.preventDefault()
    const next = !auto
    onChange(next)
    buttons.current[next ? 1 : 0]?.focus()
  }
  return (
    <div className="file-mode">
      <div className="field-label" id="file-mode-label">
        File changes
      </div>
      <div className={`file-mode__seg ${auto ? 'file-mode__seg--auto' : ''}`} role="radiogroup" aria-labelledby="file-mode-label" onKeyDown={onKeyDown}>
        {MODES.map((m, i) => {
          const on = m.auto === auto
          return (
            <button
              key={m.label}
              ref={(el) => {
                buttons.current[i] = el
              }}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on ? 0 : -1}
              className={`file-mode__opt ${on ? 'file-mode__opt--on' : ''}`}
              onClick={() => onChange(m.auto)}
            >
              {on && <motion.span layoutId="file-mode-glow" className="file-mode__glow" transition={{ type: 'spring', stiffness: 520, damping: 38 }} />}
              <m.icon size={14} aria-hidden />
              <span>{m.label}</span>
            </button>
          )
        })}
      </div>
      <div className="file-mode__help" aria-live="polite">
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.p
            key={String(auto)}
            className={auto ? 'file-mode__warn' : undefined}
            initial={{ opacity: 0, y: 8, filter: 'blur(6px)' }}
            animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: -8, filter: 'blur(6px)' }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
          >
            {auto && <TriangleAlert size={13} aria-hidden />}
            {auto
              ? 'Auto lets the AI create and change files in the workspace folder without asking. Commands still always ask.'
              : 'Reading runs freely; each write or edit shows you the change first. Commands always ask.'}
          </motion.p>
        </AnimatePresence>
      </div>
    </div>
  )
}

function Section({ children }: { children: React.ReactNode }) {
  return (
    <motion.section
      className="panel__section"
      variants={{ hidden: { opacity: 0, x: 24 }, show: { opacity: 1, x: 0, transition: { type: 'spring', stiffness: 300, damping: 28 } } }}
    >
      {children}
    </motion.section>
  )
}

/** Version, "Check for updates", and the result. */
function UpdatesRow() {
  const { state, version } = useUpdates()
  const busy = state.kind === 'checking' || state.kind === 'downloading' || state.kind === 'installing'
  const line =
    state.kind === 'checking'
      ? 'Checking GitHub for a new version…'
      : state.kind === 'current'
        ? "You're on the latest version."
        : state.kind === 'available'
          ? `Altair ${state.version} is available.`
          : state.kind === 'downloading'
            ? `Downloading ${state.version}${state.progress === null ? '…' : ` · ${Math.round(state.progress * 100)}%`}`
            : state.kind === 'installing'
              ? 'Installing, Altair restarts in a moment…'
              : state.kind === 'error'
                ? state.message
                : 'Altair checks for updates by itself, a few seconds after it starts.'
  return (
    <>
      <div className="field-label">
        <RefreshCw size={15} /> Updates
      </div>
      <p className="field-help">
        Altair {version || '…'} · {line}
      </p>
      <div className="updates-actions">
        {state.kind === 'available' ? (
          <motion.button type="button" className="pill-btn pill-btn--on" onClick={() => void installUpdate()} whileTap={{ scale: 0.95 }}>
            Update to {state.version}
          </motion.button>
        ) : (
          <motion.button type="button" className="pill-btn" disabled={busy} onClick={() => void checkForUpdate()} whileTap={{ scale: 0.95 }}>
            <RefreshCw size={13} className={state.kind === 'checking' ? 'spin-icon' : ''} /> Check for updates
          </motion.button>
        )}
        <motion.button type="button" className="pill-btn" onClick={openWhatsNew} whileTap={{ scale: 0.95 }}>
          <Sparkles size={13} /> What's new
        </motion.button>
      </div>
    </>
  )
}
