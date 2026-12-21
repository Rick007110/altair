import { useEffect, useRef, useState } from 'react'
import { autoReloadOn, setAutoReload } from '../lib/autoReload'
import { AnimatePresence, motion } from 'motion/react'
import {
  Blocks,
  Check,
  Database,
  Ear,
  Feather,
  Gauge,
  FolderOpen,
  MessageSquareText,
  MonitorSmartphone,
  Palette,
  Plug,
  RefreshCw,
  SplitSquareHorizontal,
  ScrollText,
  Shapes,
  ShieldCheck,
  Sparkles,
  Thermometer,
  Trash,
  Volume2,
  TriangleAlert,
  Wrench,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react'
import type { ModelInfo, ProviderProblem, ProviderState, Settings } from '../lib/types'
import { isClaudeModel } from '../lib/providers'
import { ProvidersSection } from './ProvidersSection'
import { McpSettings } from './McpSettings'
import { EffortControl } from './EffortControl'
import { SearchKeyRow } from './SearchKey'
import { GitHubCard } from './GitHubCard'
import { SpeedSlider, TestVoice, VoiceHint, VoiceSelect } from './Speak'
import { USER_TOOLS as TOOLS, type Tool } from '../lib/tools'
import { checkForUpdate, installUpdate, useUpdates } from '../lib/updates'
import { openWhatsNew } from '../lib/changelog'
import { attachmentsUsage, recordingsUsage } from '../lib/api'
import { formatBytes } from '../lib/attachments'
import { CheckpointUsage } from './Changes'
import { NotificationsCard, ShortcutCard, ThemeCard } from './DesktopSettings'
import { BackupCard } from './BackupCard'
import type { RestoreHost } from '../lib/backup'
import './workspace.css'
import './settings.css'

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
  /** What backup and restore read and change. */
  backup: RestoreHost
  /** A reply is running. */
  replying: boolean
}

type CategoryId = 'assistant' | 'appearance' | 'providers' | 'tools' | 'workspace' | 'preview' | 'mcp' | 'updates' | 'data'

const CATEGORIES: { id: CategoryId; label: string; icon: LucideIcon; blurb: string }[] = [
  { id: 'assistant', label: 'Assistant', icon: MessageSquareText, blurb: 'Standing instructions, and how freely the AI answers.' },
  { id: 'appearance', label: 'Appearance', icon: Palette, blurb: 'How Altair and the replies look.' },
  { id: 'providers', label: 'Providers', icon: Plug, blurb: 'API keys and local model servers.' },
  { id: 'tools', label: 'Tools', icon: Wrench, blurb: 'What the AI may use while it answers.' },
  { id: 'workspace', label: 'Workspace', icon: FolderOpen, blurb: 'Files and commands in the chat’s folder.' },
  { id: 'preview', label: 'Preview', icon: MonitorSmartphone, blurb: 'The live page next to the chat, and its recordings.' },
  { id: 'mcp', label: 'MCP servers', icon: Blocks, blurb: 'Extra tools from MCP servers.' },
  { id: 'updates', label: 'Updates', icon: RefreshCw, blurb: 'Your version of Altair and what changed.' },
  { id: 'data', label: 'Data', icon: Database, blurb: 'What Altair keeps on this PC.' },
]

/** The page that was open last, so Settings reopens where you left it. */
let lastCategory: CategoryId = 'assistant'
/** The page Settings opens on next. */
export const nextSettingsPage = (id: CategoryId) => {
  lastCategory = id
}

export function SettingsPanel(props: Props) {
  const { settings, onChange, onClose } = props
  const [cat, setCat] = useState<CategoryId>(lastCategory)
  const pick = (id: CategoryId) => {
    lastCategory = id
    setCat(id)
  }
  const set = <K extends keyof Settings>(k: K, v: Settings[K]) => onChange({ ...settings, [k]: v })

  const dialog = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const tabs = useRef<(HTMLButtonElement | null)[]>([])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  useEffect(() => {
    body.current?.scrollTo({ top: 0 })
  }, [cat])

  // Keep Tab inside the dialog.
  const trapFocus = (e: React.KeyboardEvent) => {
    if (e.key !== 'Tab' || !dialog.current) return
    const items = dialog.current.querySelectorAll<HTMLElement>('button:not(:disabled), textarea, input:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])')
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

  // Arrow keys move through the categories, like any tab list.
  const onNavKey = (e: React.KeyboardEvent) => {
    const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0
    const jump = e.key === 'Home' ? 0 : e.key === 'End' ? CATEGORIES.length - 1 : -1
    if (!step && jump < 0) return
    e.preventDefault()
    const i = CATEGORIES.findIndex((c) => c.id === cat)
    const next = jump >= 0 ? jump : (i + step + CATEGORIES.length) % CATEGORIES.length
    pick(CATEGORIES[next].id)
    tabs.current[next]?.focus()
  }

  const current = CATEGORIES.find((c) => c.id === cat)!
  const toolsOff = !settings.tools.enabled

  return (
    <>
      <motion.div className="scrim settings-scrim" onClick={onClose} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} />
      <motion.div
        className="settings"
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        onKeyDown={trapFocus}
        initial={{ opacity: 0, scale: 0.96, y: 18, filter: 'blur(8px)' }}
        animate={{ opacity: 1, scale: 1, y: 0, filter: 'blur(0px)' }}
        exit={{ opacity: 0, scale: 0.97, y: 12, filter: 'blur(6px)' }}
        transition={{ type: 'spring', stiffness: 340, damping: 32 }}
      >
        <nav className="settings__nav">
          <h2>Settings</h2>
          <div className="settings__tabs" role="tablist" aria-orientation="vertical" aria-label="Categories" onKeyDown={onNavKey}>
            {CATEGORIES.map((c, i) => {
              const on = c.id === cat
              return (
                <button
                  key={c.id}
                  ref={(el) => {
                    tabs.current[i] = el
                  }}
                  type="button"
                  role="tab"
                  id={`set-tab-${c.id}`}
                  aria-selected={on}
                  aria-controls="set-page"
                  tabIndex={on ? 0 : -1}
                  className={`settings__tab ${on ? 'is-on' : ''}`}
                  onClick={() => pick(c.id)}
                >
                  {on && <motion.span layoutId="settings-tab-glow" className="settings__tab-glow" transition={{ type: 'spring', stiffness: 520, damping: 40 }} />}
                  <c.icon size={16} aria-hidden />
                  <span>{c.label}</span>
                  {toolsOff && (c.id === 'workspace' || c.id === 'preview') && <i className="settings__tab-dot" title="Tools are off" />}
                </button>
              )
            })}
          </div>
        </nav>

        <div className="settings__main">
          <header className="settings__head">
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.div
                key={cat}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              >
                <h3>{current.label}</h3>
                <p>{current.blurb}</p>
              </motion.div>
            </AnimatePresence>
            <button className="icon-btn" onClick={onClose} aria-label="Close" autoFocus>
              <X size={18} />
            </button>
          </header>

          <div className="settings__body" ref={body} id="set-page" role="tabpanel" aria-labelledby={`set-tab-${cat}`}>
            <AnimatePresence mode="wait" initial={false}>
              <motion.div
                key={cat}
                className="settings__page"
                initial="hidden"
                animate="show"
                exit={{ opacity: 0, x: -10, transition: { duration: 0.12 } }}
                variants={{ show: { transition: { staggerChildren: 0.05 } } }}
              >
                {cat === 'assistant' && <AssistantPage settings={settings} set={set} />}
                {cat === 'appearance' && <ThemeCard settings={settings} set={set} />}
                {cat === 'appearance' && (
                  <Card>
                    <Row icon={Sparkles} title="Background effects" help="Aurora, spotlight and grain. Off is calmer and lighter on the battery.">
                      <Switch on={settings.effects} label="Background effects" onToggle={() => set('effects', !settings.effects)} />
                    </Row>
                    <Row icon={Shapes} title="Diagrams, charts and widgets" help="Let replies draw diagrams, charts and small interactive widgets.">
                      <Switch on={settings.visuals} label="Diagrams, charts and widgets" onToggle={() => set('visuals', !settings.visuals)} />
                    </Row>
                  </Card>
                )}
                {cat === 'providers' && (
                  <>
                    <Card>
                      <Row
                        icon={Feather}
                        title="Light mode for local models"
                        help="Leaves out diagrams and the general tools for models on your own PC, so the first word comes much sooner. File tools still work when a chat has a folder."
                      >
                        <Switch on={settings.localLight} label="Light mode for local models" onToggle={() => set('localLight', !settings.localLight)} />
                      </Row>
                    </Card>
                    <Card>
                      <p className="field-help settings__note">Keys are checked with the provider, then stored in Windows Credential Manager on this PC.</p>
                      <ProvidersSection
                        providers={props.providers}
                        models={props.models}
                        problems={props.problems}
                        onChanged={props.onProvidersChanged}
                        toast={props.toast}
                      />
                    </Card>
                  </>
                )}
                {cat === 'tools' && <ToolsPage value={settings.tools} onChange={(t) => set('tools', t)} />}
                {cat === 'workspace' && <WorkspacePage value={settings.tools} onChange={(t) => set('tools', t)} />}
                {cat === 'preview' && <PreviewPage value={settings.tools} onChange={(t) => set('tools', t)} settings={settings} set={set} />}
                {cat === 'mcp' && (
                  <Card>
                    <McpSettings toast={props.toast} />
                  </Card>
                )}
                {cat === 'updates' && (
                  <Card>
                    <UpdatesRow />
                  </Card>
                )}
                {cat === 'data' && <DataPage chatCount={props.chatCount} onClearAll={props.onClearAll} backup={props.backup} replying={props.replying} />}
              </motion.div>
            </AnimatePresence>
          </div>
        </div>
      </motion.div>
    </>
  )
}

/* ---------- Building blocks ---------- */

const item = { hidden: { opacity: 0, y: 10 }, show: { opacity: 1, y: 0, transition: { type: 'spring', stiffness: 320, damping: 30 } } } as const

/** A group of settings on one surface. */
export function Card({ title, help, children }: { title?: string; help?: string; children: React.ReactNode }) {
  return (
    <motion.section className="set-card" variants={item}>
      {title && <h4 className="set-card__title">{title}</h4>}
      {help && <p className="field-help set-card__help">{help}</p>}
      {children}
    </motion.section>
  )
}

/** One setting: icon, name and help on the left, its control on the right. */
export function Row({ icon: Icon, title, help, children }: { icon?: LucideIcon; title: string; help?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="set-row">
      {Icon && (
        <span className="set-row__icon" aria-hidden>
          <Icon size={16} />
        </span>
      )}
      <div className="set-row__text">
        <div className="set-row__title">{title}</div>
        {help && <p className="set-row__help">{help}</p>}
      </div>
      <div className="set-row__control">{children}</div>
    </div>
  )
}

export function Switch({ on, label, onToggle, small }: { on: boolean; label: string; onToggle: () => void; small?: boolean }) {
  return (
    <button className={`switch ${on ? 'switch--on' : ''} ${small ? 'switch--sm' : ''}`} role="switch" aria-checked={on} aria-label={label} onClick={onToggle}>
      <motion.span layout className="switch__knob" transition={{ type: 'spring', stiffness: 700, damping: 30 }} />
    </button>
  )
}

/* ---------- Assistant ---------- */

function AssistantPage({ settings, set }: { settings: Settings; set: <K extends keyof Settings>(k: K, v: Settings[K]) => void }) {
  const pct = (settings.temperature / 2) * 100
  // Claude ignores temperature; it gets an effort level instead.
  const claude = isClaudeModel(settings.model)
  return (
    <>
      <Card>
        <label className="field-label" htmlFor="sys">
          System prompt
        </label>
        <p className="field-help">Give the assistant a personality or standing instructions.</p>
        <textarea
          id="sys"
          className="field"
          rows={7}
          value={settings.systemPrompt}
          placeholder="e.g. You are a helpful assistant who keeps answers short and has a sense of humor."
          onChange={(e) => set('systemPrompt', e.target.value)}
        />
      </Card>
      <Card>
        <Row
          icon={ScrollText}
          title="Summarize long chats"
          help="When a chat gets too long for the model, its oldest messages are summarized once and the summary goes along instead. Off: they are left out."
        >
          <Switch on={settings.summarize} label="Summarize long chats" onToggle={() => set('summarize', !settings.summarize)} />
        </Row>
      </Card>
      <Card>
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
                <motion.span key={settings.temperature} className="temp-val" initial={{ scale: 1.3, color: 'var(--a1)' }} animate={{ scale: 1, color: 'var(--text)' }}>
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
      </Card>
      <NotificationsCard settings={settings} set={set} />
      <ShortcutCard settings={settings} set={set} />
      <Card title="Reading aloud" help="The speaker button under a reply reads it with a voice from Windows: free, and nothing leaves your PC.">
        <Row icon={Volume2} title="Voice" help="Automatic picks one for the answer's language. A voice you choose reads answers in its own language.">
          <VoiceSelect value={settings.voice} onChange={(v) => set('voice', v)} />
        </Row>
        <Row icon={Gauge} title="Speed">
          <SpeedSlider value={settings.voiceRate} onChange={(v) => set('voiceRate', v)} />
        </Row>
        <Row icon={Ear} title="Try it" help="Reads one sentence.">
          <TestVoice voice={settings.voice} />
        </Row>
        <VoiceHint />
      </Card>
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

/* ---------- Tools ---------- */

type ToolsValue = Settings['tools']
type ToolsProps = { value: ToolsValue; onChange: (t: ToolsValue) => void }

const GENERAL = TOOLS.filter((t) => !t.workspace && !t.preview && !t.recording)
const IN_WORKSPACE = TOOLS.filter((t) => t.workspace)
const IN_PREVIEW = TOOLS.filter((t) => t.preview)
const IN_RECORDINGS = TOOLS.filter((t) => t.recording)

const toggleTool = (value: ToolsValue, name: string): ToolsValue => ({
  ...value,
  off: value.off.includes(name) ? value.off.filter((n) => n !== name) : [...value.off, name],
})

function ToolsPage({ value, onChange }: ToolsProps) {
  const count = TOOLS.filter((t) => !value.off.includes(t.name)).length
  return (
    <>
      <Card>
        <Row
          icon={Wrench}
          title="Let the AI use tools"
          help={
            value.enabled
              ? `${count} of ${TOOLS.length} tools are on. The AI shows you each call it makes.`
              : 'Off: the AI answers from what it knows, without checking anything.'
          }
        >
          <Switch on={value.enabled} label="Let the AI use tools" onToggle={() => onChange({ ...value, enabled: !value.enabled })} />
        </Row>
      </Card>
      <Card title="Always available" help="Click a tool to turn it on or off.">
        <ToolTiles tools={GENERAL} value={value} onChange={onChange} />
        {value.enabled && !value.off.includes('web_search') && (
          <div className="set-card__extra">
            <SearchKeyRow />
          </div>
        )}
      </Card>
    </>
  )
}

function WorkspacePage({ value, onChange }: ToolsProps) {
  return (
    <>
      <ToolsOffNote value={value} onChange={onChange} />
      <Card>
        <FileMode auto={!value.askWrites} onChange={(auto) => onChange({ ...value, askWrites: !auto })} />
      </Card>
      <Card title="Tools in the folder" help="Offered when the chat has a folder (pick one above the message box).">
        <ToolTiles tools={IN_WORKSPACE} value={value} onChange={onChange} />
      </Card>
      <Card title="GitHub" help="Push, pull and branches are in the Changes drawer. Only you can push: the AI has no tool for it.">
        <div className="set-card__extra">
          <GitHubCard />
        </div>
      </Card>
    </>
  )
}

function PreviewPage({ value, onChange, settings, set }: ToolsProps & { settings: Settings; set: <K extends keyof Settings>(k: K, v: Settings[K]) => void }) {
  const [reload, setReload] = useState(autoReloadOn)
  return (
    <>
      <ToolsOffNote value={value} onChange={onChange} />
      <Card>
        <Row
          icon={RefreshCw}
          title="Update the preview after changes"
          help="When the AI edits a file, or you undo or redo, the page updates: CSS and HTML in place without a reload, JavaScript with a reload. Sites with live reload update by themselves."
        >
          <Switch
            on={reload}
            label="Update the preview after changes"
            onToggle={() => {
              setAutoReload(!reload)
              setReload(!reload)
            }}
          />
        </Row>
        <Row
          icon={Wrench}
          title="Fix errors automatically"
          help="After a reply that changed files, Altair checks the open preview for new errors and asks the AI to fix them, at most twice per message. Off shows a button instead."
        >
          <Switch on={settings.autoFix} label="Fix errors automatically" onToggle={() => set('autoFix', !settings.autoFix)} />
        </Row>
        <Row icon={SplitSquareHorizontal} title="Before and after" help="Keeps a picture of the page from before and after each reply that changed it, so you can compare them.">
          <Switch on={settings.beforeAfter} label="Before and after" onToggle={() => set('beforeAfter', !settings.beforeAfter)} />
        </Row>
      </Card>
      <Card title="Tools in the preview" help="Offered while the chat’s preview is open. They never ask: they only act inside the local page.">
        <ToolTiles tools={IN_PREVIEW} value={value} onChange={onChange} />
      </Card>
      <Card title="Tools for recordings" help="Offered when the chat has a recording of the preview (the red dot in the preview’s toolbar).">
        <ToolTiles tools={IN_RECORDINGS} value={value} onChange={onChange} />
      </Card>
    </>
  )
}

/** Shown on the pages whose tools only work with the master switch on. */
function ToolsOffNote({ value, onChange }: ToolsProps) {
  return (
    <AnimatePresence initial={false}>
      {!value.enabled && (
        <motion.div key="off" className="swap" {...swap}>
          <div className="set-note">
            <TriangleAlert size={15} aria-hidden />
            <span>Tools are off, so the AI can’t use any of these.</span>
            <button type="button" className="pill-btn" onClick={() => onChange({ ...value, enabled: true })}>
              Turn tools on
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

/** Tools as tiles: click to turn one on or off. */
function ToolTiles({ tools, value, onChange }: { tools: Tool[]; value: ToolsValue; onChange: (t: ToolsValue) => void }) {
  return (
    <ul className={`tool-tiles ${value.enabled ? '' : 'is-disabled'}`}>
      {tools.map((t, i) => (
        <ToolTile key={t.name} tool={t} on={!value.off.includes(t.name)} index={i} disabled={!value.enabled} onToggle={() => onChange(toggleTool(value, t.name))} />
      ))}
    </ul>
  )
}

function ToolTile({ tool: t, on, index, disabled, onToggle }: { tool: Tool; on: boolean; index: number; disabled: boolean; onToggle: () => void }) {
  return (
    <motion.li
      initial={{ opacity: 0, y: 8, filter: 'blur(4px)' }}
      animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
      transition={{ type: 'spring', stiffness: 380, damping: 30, delay: 0.04 + index * 0.025 }}
    >
      <motion.button
        type="button"
        className={`tool-tile ${on ? 'is-on' : ''}`}
        style={{ '--tone': t.tone } as React.CSSProperties}
        aria-pressed={on}
        disabled={disabled}
        onClick={onToggle}
        whileTap={{ scale: 0.97 }}
      >
        <motion.span
          className="tool-tile__icon"
          initial={false}
          animate={{ scale: on ? 1 : 0.88, rotate: on ? 0 : -12 }}
          transition={{ type: 'spring', stiffness: 500, damping: 18 }}
          aria-hidden
        >
          <t.icon size={15} strokeWidth={2.2} />
        </motion.span>
        <span className="tool-tile__text">
          <span className="tool-tile__name">{t.title}</span>
          <span className="tool-tile__blurb">{t.blurb}</span>
        </span>
        <span className="tool-tile__check" aria-hidden>
          <AnimatePresence initial={false}>
            {on && (
              <motion.span key="c" initial={{ scale: 0, rotate: -45 }} animate={{ scale: 1, rotate: 0 }} exit={{ scale: 0 }} transition={{ type: 'spring', stiffness: 600, damping: 22 }}>
                <Check size={11} strokeWidth={3} />
              </motion.span>
            )}
          </AnimatePresence>
        </span>
      </motion.button>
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
    <div className="file-mode set-file-mode">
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

/* ---------- Updates ---------- */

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
      <div className="set-version">
        <span className="set-version__num">Altair {version || '…'}</span>
        <span className="field-help">{line}</span>
      </div>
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

/* ---------- Data ---------- */

function DataPage({ chatCount, onClearAll, backup, replying }: { chatCount: number; onClearAll: () => void; backup: RestoreHost; replying: boolean }) {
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

  return (
    <>
      <Card>
        <div className="set-stats">
          <Stat label={chatCount === 1 ? 'Conversation' : 'Conversations'} value={String(chatCount)} />
          <Stat label={usage?.count === 1 ? 'Attachment' : 'Attachments'} value={usage ? String(usage.count) : '…'} sub={usage && usage.count > 0 ? formatBytes(usage.bytes) : undefined} />
          <Stat
            label={recUsage?.count === 1 ? 'Recording' : 'Recordings'}
            value={recUsage ? String(recUsage.count) : '…'}
            sub={recUsage && recUsage.count > 0 ? formatBytes(recUsage.bytes) : undefined}
          />
        </div>
        <CheckpointUsage epoch={chatCount * 1000 + usageEpoch} />
      </Card>
      <BackupCard host={backup} busy={replying} />
      <Card title="Delete everything" help="Removes every conversation with its attachments, recordings and undo history. Files in your folders stay.">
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
      </Card>
    </>
  )
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="set-stat">
      <span className="set-stat__value">{value}</span>
      <span className="set-stat__label">{label}</span>
      {sub && <span className="set-stat__sub">{sub}</span>}
    </div>
  )
}
